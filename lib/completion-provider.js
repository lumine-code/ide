const C = require("./protocol/converters");
const { CompositeDisposable, waitWithSignal } = require("lumine");
const combinedSignal = require("./combined-signal");
const observeEditorRequest = require("./documents/observe-editor-request");
const { canExecute } = require("./servers/server-commands");
const { languageIdForEditor } = require("./language-ids");
const providerCharacters = require("./providers/provider-characters");
const prepareMembers = require("./providers/member-completions");
const Budget = require("./documents/document-budget");
const { usesOriginalText } = require("./documents/document-projections");

const DOCUMENTATION_FIELDS = ["description", "descriptionMarkdown", "descriptionCodeBlockRenderer"];
const AUTOMATIC_REQUEST_INTERVAL_MS = 50;
const MEMBER_DOCUMENTATION_DELAY_MS = 75;
const compareSuggestions = (a, b) => a.sortText.localeCompare(b.sortText);

async function waitForMemberSelection(signal) {
  let scheduled, timer;
  try {
    await waitWithSignal(
      Promise.all([
        new Promise((resolve) => {
          scheduled = lumine.views.afterNextPaint(resolve);
        }),
        new Promise((resolve) => {
          timer = setTimeout(resolve, MEMBER_DOCUMENTATION_DELAY_MS);
        }),
      ]),
      signal,
      () => undefined,
    );
  } finally {
    clearTimeout(timer);
    scheduled?.dispose();
  }
}

function extendsPrefix(cache, snapshot, inserted) {
  const { offset, snapshot: previous } = cache;
  const suffix = previous.length - offset;
  return (
    offset >= 0 &&
    suffix >= 0 &&
    snapshot.length === previous.length + inserted.length &&
    snapshot.slice(offset, offset + inserted.length) === inserted &&
    previous.commonPrefixLength(snapshot, offset) === offset &&
    previous.commonSuffixLength(snapshot, suffix) === suffix
  );
}

// Only the same member access can reuse earlier results. Changes elsewhere
// in the document (even those preserving its length) invalidate the list.
function canRefineMembers(session, cache, editor, prefix, preview = false) {
  if (
    !cache.snapshot ||
    prefix.length <= cache.prefix.length ||
    !/^[\p{ID_Continue}$]+$/u.test(prefix)
  )
    return false;
  if (cache.projection) {
    const { projection, syncPromise, wireProjection } = cache.document;
    // A newer projection can already be installed while the previous
    // didChange is in flight. Both must preserve the original text. Only
    // preview names here; the snapshot check below still guards the receiver.
    const pending =
      preview && syncPromise && usesOriginalText(projection) && usesOriginalText(wireProjection);
    if (
      !pending &&
      (!session.canRenewCompletionResponse(cache.result, editor, cache.uri, projection) ||
        !projection.ownsPosition?.([cache.row, cache.wordStart + prefix.length]))
    )
      return false;
  } else if (cache.document.projection) return false;
  return extendsPrefix(
    cache,
    editor.getBuffer().getTextSnapshot(),
    prefix.slice(cache.prefix.length),
  );
}

// Keep this callback independent of the cached snapshot and both result lists.
function memberOwner(provider, session, ticket, revision) {
  return (raw) => {
    const members = provider.cache?.entries.get(session)?.members;
    return (
      members?.preview === ticket &&
      members.sources.get(raw) === ticket &&
      raw._lspSession === session &&
      raw.detailsAreInformational === true &&
      session.isResponseCurrent?.(raw._lspItem) !== false &&
      provider.currentMemberSession(session, members.sources, revision)
    );
  };
}

// Autocomplete compares the rendering callback along with the Markdown. Keep
// it stable across refreshed lists and resolves from the same adapter.
const renderers = new WeakMap();
let documentation;
function rendererFor(adapter) {
  documentation ??= require("./documentation-code-block");
  if (!adapter?.getDocumentationCodeBlockProjection)
    return documentation.renderDocumentationCodeBlock;
  if (!renderers.has(adapter))
    renderers.set(adapter, documentation.createDocumentationCodeBlockRenderer(adapter));
  return renderers.get(adapter);
}

const COMPLETION_CAPABILITIES = {
  textDocument: {
    completion: {
      dynamicRegistration: true,
      contextSupport: true,
      completionItem: {
        snippetSupport: true,
        insertTextModeSupport: { valueSet: [1, 2] },
        documentationFormat: ["markdown", "plaintext"],
        deprecatedSupport: true,
        // `CompletionItemTag.Deprecated` — the 3.15 replacement for the
        // `deprecated` boolean above, which servers still send in its place.
        tagSupport: { valueSet: [1] },
        preselectSupport: true,
        insertReplaceSupport: true,
        labelDetailsSupport: true,
        commitCharactersSupport: true,
        resolveSupport: {
          properties: ["documentation", "detail", "additionalTextEdits", "command", "labelDetails"],
        },
      },
      completionItemKind: { valueSet: Array.from({ length: 25 }, (_, i) => i + 1) },
      completionList: {
        itemDefaults: [
          "editRange",
          "insertTextFormat",
          "insertTextMode",
          "data",
          "commitCharacters",
        ],
      },
    },
  },
};

module.exports = class CompletionProvider {
  static capabilities = COMPLETION_CAPABILITIES;
  constructor(manager, { activateSuggestionList, toggleSignatureHelp } = {}) {
    this.manager = manager;
    this.activateSuggestionList = activateSuggestionList;
    this.toggleSignatureHelp = toggleSignatureHelp;
    manager.addCapabilityFragment(COMPLETION_CAPABILITIES);
    this.scopeSelector = ".source, .text";
    this.inclusionPriority = 2;
    this.suggestionPriority = 2;
    this.excludeLowerPriority = false;
    // Let autocomplete score and rank: a server sends the whole visible scope
    // and expects the client to narrow it, and its ranking understands
    // subsequence matches that a prefix test cannot.
    this.filterSuggestions = true;
    this.cache = null;
    this.abortController = null;
    this.cacheSubscription = null;
    this.disposed = false;
    this.remoteRequestTimes = new WeakMap();
  }
  // The characters every running server wants completion asked for on, which
  // `autocomplete` reads to open the list even where it otherwise would not —
  // `.` in TypeScript is the archetype. Computed on every read, never
  // snapshotted: sessions start and stop as projects and grammars change, and
  // a server only advertises its trigger characters once it is running.
  get triggerCharacters() {
    return providerCharacters(this.manager, "textDocument/completion", "triggerCharacters");
  }
  // Completions from every server serving the editor are merged: a type
  // checker and a linter each contribute their own, and the user wants both.
  async getSuggestions(request) {
    const { editor, bufferPosition } = request;
    if (this.disposed || request.signal?.aborted || editor.isDestroyed?.()) return [];
    if (!Budget.editorAvailable(editor)) {
      this.clearCache();
      return [];
    }
    if (this.abortController && !this.abortController.signal.aborted) this.abortController.abort();
    this.requestSubscriptions?.dispose();
    this.resolveController?.abort();
    if (this.cache && this.cache.editor !== editor) this.clearCache();
    const controller = (this.abortController = new AbortController());
    const signal = combinedSignal(request.signal, controller.signal);
    const subscriptions = observeEditorRequest(editor, controller);
    this.requestSubscriptions = subscriptions;
    try {
      if (signal.aborted) return [];
      return await waitWithSignal(
        this.suggestionsForRequest(
          {
            ...request,
            bufferPosition: { row: bufferPosition.row, column: bufferPosition.column },
            prefix: request.prefix || "",
          },
          signal,
        ),
        signal,
        () => [],
      );
    } finally {
      subscriptions.dispose();
      if (this.abortController === controller) this.abortController = null;
      if (this.requestSubscriptions === subscriptions) this.requestSubscriptions = null;
    }
  }

  async suggestionsForRequest(request, signal) {
    const { editor, bufferPosition, prefix, publishSuggestions } = request;
    if (signal.aborted || editor.isDestroyed?.()) return [];
    const triggerCharacter =
      request.triggerKind === undefined
        ? editor.getTextInBufferRange([
            [bufferPosition.row, Math.max(0, bufferPosition.column - 1)],
            bufferPosition,
          ])
        : request.triggerCharacter;
    const query = {
      ...request,
      triggerCharacter,
      row: bufferPosition.row,
      wordStart: bufferPosition.column - prefix.length,
    };
    const projected = this.projectedMemberRequest(query, signal);
    if (projected) {
      const local = await projected;
      if (signal.aborted) return [];
      if (local) return local;
    }
    const readiness = this.manager.sessionsForEditorWhenReady
      ? this.manager.sessionsForEditorWhenReady(editor, { signal }, { feature: "autocomplete" })
      : await this.manager.activeSessionsForEditor(editor);
    if (signal.aborted || editor.isDestroyed?.()) return [];
    const groups = new Array(readiness.length);
    const active = new Set();
    let pending = readiness.length;
    let publicationPending = false;
    const combine = () => {
      const lists = groups.filter(Boolean);
      return lists.length === 1 ? lists[0].slice() : lists.flat().sort(compareSuggestions);
    };
    await Promise.all(
      readiness.map(async (ready, index) => {
        try {
          const session = await ready;
          if (signal.aborted || !session?.supports("textDocument/completion", editor)) return;
          active.add(session);
          const items = await this.suggestionsForSession(session, query, signal);
          // A selection can resolve before the next server replies. Its cache
          // entry changes, but the popup tracks this request's rows by identity.
          if (items.length && !signal.aborted)
            groups[index] = publishSuggestions && pending > 1 ? items.slice() : items;
        } catch {
          // Startup and document attachment can fail independently per server.
        } finally {
          pending--;
          if (groups[index] && pending && publishSuggestions && !publicationPending) {
            publicationPending = true;
            queueMicrotask(() => {
              publicationPending = false;
              if (pending && !signal.aborted) publishSuggestions(combine());
            });
          }
        }
      }),
    );
    if (signal.aborted) return [];
    for (const session of this.cache?.entries.keys() || [])
      if (!active.has(session)) this.cache.entries.delete(session);
    return combine();
  }

  // A verified, local member list needs the latest projection and caret
  // ownership, but no server reply. Never hold up another completion source
  // or skip its initial attachment while waiting for that projection.
  projectedMemberRequest(query, signal) {
    if (query.activatedManually || !query.prefix || this.cache?.entries.size !== 1) return null;
    const [[session, cached]] = this.cache.entries;
    const { document, members, uri, options } = cached;
    if (
      !members?.refine ||
      !cached.projection ||
      !document.projectionReady ||
      !document.wireOpen ||
      document.openPending ||
      document.notebook ||
      document.editor !== query.editor ||
      !usesOriginalText(document.wireProjection) ||
      cached.row !== query.row ||
      cached.wordStart !== query.wordStart ||
      options?.triggerCharacters?.includes(query.triggerCharacter)
    )
      return null;
    const { editor, prefix } = query;
    const revision = editor.getBuffer().getTextRevision();
    const current = () => {
      if (signal.aborted || this.cache?.entries.get(session) !== cached) return false;
      const sessions = this.manager.sessionsForEditor(editor);
      return (
        this.currentMemberSession(session, members.sources, revision, sessions) &&
        sessions.every(
          (other) =>
            other === session ||
            (other.state === "running" &&
              other.documents.get(uri)?.editor === editor &&
              !other.supports("textDocument/completion", editor)),
        )
      );
    };
    if (!current()) return null;
    return waitWithSignal(document.projectionReady, signal, () => false).then(
      (ready) => {
        if (!ready || !current() || !canRefineMembers(session, cached, editor, prefix)) return null;
        const items = this.refineMembers(session, cached, editor, prefix);
        return current() ? items : null;
      },
      () => null,
    );
  }

  async suggestionsForSession(session, query, signal) {
    const { editor, bufferPosition, row, wordStart, prefix, activatedManually, triggerCharacter } =
      query;
    const uri = this.manager.uriForEditor(editor);
    const options = session.capabilityOptions("textDocument/completion", editor);
    const cached = this.cache?.entries.get(session);
    const sameWord =
      !!cached &&
      cached.uri === uri &&
      cached.options === options &&
      cached.row === row &&
      cached.wordStart === wordStart &&
      prefix.startsWith(cached.prefix);
    const triggered = !activatedManually && options?.triggerCharacters?.includes(triggerCharacter);
    if (!activatedManually && !triggered && sameWord && !cached.isIncomplete && !cached.members) {
      if (cached.projection?.isCurrent() !== false) return this.filterCached(cached, prefix);
      const renewed = await this.renewIdentityCache(cached, editor, session, prefix, signal);
      if (signal.aborted) return [];
      if (renewed) {
        this.cache.entries.set(session, renewed);
        return renewed.items;
      }
    }
    if (
      !activatedManually &&
      !triggered &&
      sameWord &&
      ((cached.isIncomplete && query.refineSuggestions) || cached.members?.refine) &&
      cached.document
    ) {
      const { document } = cached;
      const live = () =>
        !this.disposed &&
        !signal.aborted &&
        session.state === "running" &&
        session.documents.get(uri) === document &&
        document.editor === editor &&
        !editor.isDestroyed?.();
      if (live() && canRefineMembers(session, cached, editor, prefix)) {
        if (cached.members?.refine) {
          const local = this.refineMembers(session, cached, editor, prefix);
          if (!live() || this.cache?.entries.get(session) !== cached) return [];
          if (local) return local;
          // A server-specific matcher may have declined an ambiguous prefix.
          // A generic preview could briefly show a word the server excludes.
        } else {
          query.refineSuggestions?.(
            (item) => live() && item._lspSession === session && !item._lspItem?.command,
          );
        }
      }
      if (signal.aborted) return [];
    }
    if (!activatedManually && !triggered)
      await this.waitForAutomaticRequest(editor, session, signal);
    if (signal.aborted) return [];
    const times = this.remoteRequestTimes.get(editor) || new WeakMap();
    this.remoteRequestTimes.set(editor, times);
    times.set(session, performance.now());
    const context = triggered
      ? { triggerKind: 2, triggerCharacter }
      : { triggerKind: !activatedManually && sameWord && cached.isIncomplete ? 3 : 1 };
    let result, projection, items;
    try {
      result = await session.request(
        "textDocument/completion",
        { textDocument: { uri }, position: C.pointToPosition(bufferPosition), context },
        { signal, editor },
      );
      if (signal.aborted || !Budget.editorAvailable(editor)) return [];
      projection = session.responseProjection?.(result);
      items = this.suggestionsFromResponse(session, result, editor, uri, projection);
    } catch {
      // A failure belongs to one server. Its next request should try again.
      if (!signal.aborted) this.cache?.entries.delete(session);
      return [];
    }
    const cache = this.cacheForEditor(editor);
    const isIncomplete = !Array.isArray(result) && result?.isIncomplete === true;
    const memberList =
      ((isIncomplete && query.refineSuggestions) || session.adapter?.prepareMemberCompletions) &&
      wordStart > 0 &&
      (!projection || projection.isIdentity);
    const buffer =
      memberList || (projection?.isIdentity && !isIncomplete) ? editor.getBuffer?.() : null;
    const snapshot = buffer?.getTextSnapshot?.();
    const offset = buffer?.characterIndexForPosition?.(bufferPosition);
    const member =
      memberList && snapshot?.charCodeAt?.(offset - prefix.length - 1) === ".".charCodeAt(0);
    const document = member ? session.documents?.get(uri) : null;
    const raw = Array.isArray(result) ? result : result?.items;
    const sameSource =
      !projection ||
      (snapshot &&
        (!isIncomplete || member) &&
        projection.isIdentity &&
        projection.source === projection.text &&
        projection.source === editor.getText?.());
    const members =
      sameSource && document?.editor === editor && raw?.length === items.length
        ? prepareMembers(items, session, uri, C.pointToPosition(bufferPosition), prefix)
        : null;
    if (signal.aborted || this.cache !== cache) return [];
    cache.entries.set(session, {
      uri,
      options,
      row,
      wordStart,
      prefix,
      isIncomplete,
      items,
      result: projection ? result : undefined,
      projection,
      offset,
      document,
      members,
      snapshot:
        snapshot?.commonPrefixLength &&
        snapshot.commonSuffixLength &&
        (!isIncomplete || member) &&
        sameSource
          ? snapshot
          : null,
    });
    return items;
  }

  currentMemberSession(session, sources, revision, sessions) {
    const editor = this.cache?.editor;
    const entry = this.cache?.entries.get(session);
    return (
      !this.disposed &&
      entry?.members?.sources === sources &&
      session.state === "running" &&
      session.documents.get(entry.uri) === entry.document &&
      entry.document.editor === editor &&
      (entry.projection
        ? usesOriginalText(entry.document.projection)
        : !entry.document.projection) &&
      Budget.editorAvailable(editor) &&
      editor.getBuffer().getTextRevision() === revision &&
      this.manager.uriForEditor(editor) === entry.uri &&
      (sessions ?? this.manager.sessionsForEditor(editor)).includes(session) &&
      session.supports("textDocument/completion", editor) &&
      session.capabilityOptions("textDocument/completion", editor) === entry.options
    );
  }

  getSuggestionPreview({ editor, bufferPosition, prefix, previous }) {
    const session = previous?._lspSession;
    const entry = this.cache?.entries.get(session);
    const sources = entry?.members?.sources;
    if (
      !sources?.has(previous) ||
      this.cache.editor !== editor ||
      typeof prefix !== "string" ||
      entry.row !== bufferPosition.row ||
      entry.wordStart + prefix.length !== bufferPosition.column ||
      entry.options?.triggerCharacters?.includes(prefix.at(-1))
    )
      return null;
    const revision = editor.getBuffer().getTextRevision();
    if (
      !this.currentMemberSession(session, sources, revision) ||
      !canRefineMembers(session, entry, editor, prefix, true)
    )
      return null;
    try {
      const refined = entry.members.refine(prefix);
      if (!refined || !this.currentMemberSession(session, sources, revision)) return null;
      const items = refined.map(({ label, kind, sortText }) => {
        const row = {
          text: label,
          displayText: label,
          type: C.completionKind(kind),
          sortText: sortText ?? label,
          _lspSession: session,
        };
        sources.set(row, null);
        return row;
      });
      // Repeating a request at the same text revision must not match an
      // authoritative row that predates this preview.
      const ticket = (entry.members.preview = Symbol());
      return {
        items: items.sort(compareSuggestions),
        owns: memberOwner(this, session, ticket, revision),
      };
    } catch {
      return null;
    }
  }

  refineMembers(session, cache, editor, prefix) {
    // Keep the original dot list as the base, including after Backspace.
    // Only the adapter knows its server's filtering and opaque resolve data.
    const { document, members, uri } = cache;
    const ticket = members.preview;
    const projection = document.projection;
    try {
      const refined = members.refine(prefix);
      if (!refined) return null;
      if (projection && !session.rememberCompletionResponse(refined, editor, uri, projection))
        return null;
      const suggestions = this.suggestionsFromResponse(session, refined, editor, uri, projection);
      if (suggestions.length !== refined.length) return null;
      for (const item of suggestions) {
        item.detailsAreInformational = true;
        members.sources.set(item, ticket);
      }
      return suggestions;
    } catch {
      // The server remains authoritative if local refinement is unavailable.
      return null;
    }
  }

  suggestionsFromResponse(session, result, editor, uri, projection) {
    const items = Array.isArray(result) ? result : result?.items || [];
    const defaults = Array.isArray(result) ? null : result?.itemDefaults;
    const consumeSuffix = Boolean(lumine.config.get("autocomplete.consumeSuffix"));
    // Only repeated labels need a full comparison of edits and opaque server
    // data. Preserve their order even when overloads are interleaved.
    const labels = new Set();
    const repeated = new Set();
    for (const { label } of items) {
      if (labels.has(label)) repeated.add(label);
      else labels.add(label);
    }
    const seen = new Map();
    const suggestions = [];
    for (const item of items) {
      const complete = this.applyDefaults(item, defaults);
      const mappedItem = projection
        ? session.mapCompletionItem(complete, editor, uri, projection, null, result)
        : complete;
      if (!mappedItem) continue;
      const suggestion = this.toSuggestion(session, mappedItem, consumeSuffix);
      // Retain the server's relevance order for equally good client matches.
      suggestion.sortText = item.sortText ?? item.label;
      if (!repeated.has(item.label)) {
        suggestions.push(suggestion);
        continue;
      }
      // Resolve data and commands belong to this session's own items.
      const identity = JSON.stringify([
        suggestion.displayText,
        suggestion.displayTextDetail,
        suggestion.text,
        suggestion.snippet,
        suggestion.textEdit,
        suggestion.additionalTextEdits,
        item.kind,
        item.detail,
        item.labelDetails,
        item.filterText,
        item.insertTextMode,
        item.commitCharacters,
        item.data,
        item.command,
      ]);
      const previous = seen.get(identity);
      if (previous) {
        if (!previous.description && suggestion.description) {
          previous.description = suggestion.description;
          previous.descriptionMarkdown = suggestion.descriptionMarkdown;
          previous.descriptionCodeBlockRenderer = suggestion.descriptionCodeBlockRenderer;
        }
      } else {
        seen.set(identity, suggestion);
        suggestions.push(suggestion);
      }
    }
    // Prefix growth only moves edit coordinates, never the server's ranking.
    return suggestions.sort(compareSuggestions);
  }

  cacheForEditor(editor) {
    if (this.cache?.editor === editor) return this.cache;
    this.clearCache();
    const cache = (this.cache = { editor, entries: new Map() });
    const retireCache = () => {
      if (this.cache === cache) this.clearCache();
    };
    this.cacheSubscription = new CompositeDisposable();
    for (const event of ["onDidChangeGrammar", "onDidChangePath", "onDidDestroy"]) {
      const subscription = editor[event]?.(retireCache);
      if (subscription) this.cacheSubscription.add(subscription);
    }
    const budgetChanged = () => {
      if (!Budget.canSynchronizeEditor(editor)) retireCache();
    };
    const sizeChanges = editor.getBuffer?.()?.onDidChangeText?.(budgetChanged);
    if (sizeChanges) this.cacheSubscription.add(sizeChanges);
    this.cacheSubscription.add(lumine.config.onDidChange(Budget.SETTING, budgetChanged));
    return cache;
  }

  clearCache() {
    this.cache = null;
    this.resolveController?.abort();
    this.cacheSubscription?.dispose();
    this.cacheSubscription = null;
  }

  async waitForAutomaticRequest(editor, session, signal) {
    // A slow or newly started server gets its own slot. A complete cache hit,
    // a server trigger character and an explicit invocation bypass this gate.
    const remaining =
      (this.remoteRequestTimes.get(editor)?.get(session) ?? -Infinity) +
      AUTOMATIC_REQUEST_INTERVAL_MS -
      performance.now();
    if (remaining <= 0 || signal.aborted) return;
    let timer;
    try {
      await waitWithSignal(
        new Promise((resolve) => (timer = setTimeout(resolve, remaining))),
        signal,
        () => undefined,
      );
    } finally {
      clearTimeout(timer);
    }
  }

  // A projection's generation expires on every edit. An unchanged transport
  // can still reuse a complete list when the only edit extended this prefix.
  async renewIdentityCache(cache, editor, session, prefix, signal) {
    const growth = prefix.length - cache.prefix.length;
    const previous = cache.projection;
    if (
      growth <= 0 ||
      previous?.isIdentity !== true ||
      previous.text !== previous.source ||
      !Number.isInteger(cache.offset)
    )
      return null;
    const { offset, snapshot } = cache;
    const inserted = prefix.slice(cache.prefix.length);
    const next = snapshot && editor.getBuffer?.()?.getTextSnapshot?.();
    // Compare the unchanged sides of the caret using shared immutable pieces.
    // Rebuilding a large source string here can stall every subsequent key.
    if (next && !extendsPrefix(cache, next, inserted)) return null;
    const source = editor.getText?.();
    if (
      !next &&
      source !== previous.source.slice(0, offset) + inserted + previous.source.slice(offset)
    )
      return null;
    let projection;
    try {
      projection = await session.currentDocumentProjection(editor);
    } catch {
      return null;
    }
    const position = { row: cache.row, column: cache.wordStart + cache.prefix.length };
    if (
      signal.aborted ||
      projection?.isIdentity !== true ||
      projection.source !== source ||
      projection.text !== source ||
      !session.canRenewCompletionResponse(cache.result, editor, cache.uri, projection) ||
      (projection.ownsPosition &&
        !projection.ownsPosition([position.row, position.column + growth]))
    )
      return null;
    const items = [];
    const consumeSuffix = Boolean(lumine.config.get("autocomplete.consumeSuffix"));
    for (const suggestion of cache.items) {
      const item = session.renewCompletionItem(
        suggestion._lspItem,
        editor,
        cache.uri,
        projection,
        position,
        growth,
        cache.result,
      );
      if (!item) return null;
      const renewed = { ...suggestion, _lspItem: item };
      this.applyEdits(renewed, item, consumeSuffix);
      items.push(renewed);
    }
    if (
      signal.aborted ||
      !session.canRenewCompletionResponse(cache.result, editor, cache.uri, projection)
    )
      return null;
    const result = {};
    session.rememberCompletionResponse(result, editor, cache.uri, projection);
    return { ...cache, items, prefix, offset: offset + growth, snapshot: next, projection, result };
  }
  // Narrowing is autocomplete's job now, so this only re-anchors. Filtering
  // here as well would reject subsequence matches (`sfn` for `setFontName`)
  // before the scorer ever saw them.
  filterCached(cache, prefix) {
    // The cached edits were computed at the column the request was made from.
    // The user has typed since, so every replaced span has to grow by the same
    // number of characters; otherwise accepting `console` after typing `con`
    // replaces only `co` and leaves the tail behind as `consolen`.
    // Resolve may supply the first edit for an otherwise plain suggestion.
    cache.growth = prefix.length - cache.prefix.length;
    if (!cache.growth) return cache.items;
    return cache.items.map((suggestion) => this.reanchor(suggestion, cache));
  }
  // Returns a copy whose edit range ends `growth` characters later. The cached
  // suggestion itself is left alone so a later, shorter prefix re-anchors from
  // the original range rather than compounding.
  reanchor(suggestion, cache) {
    const { growth, row } = cache;
    const { textEdit, additionalTextEdits } = suggestion;
    if (!growth || (!textEdit && !additionalTextEdits?.length)) return suggestion;
    const anchored = { ...suggestion, _lspSource: suggestion };
    if (textEdit) {
      const [start, end] = textEdit.range;
      anchored.textEdit = {
        range: [start, [end[0], end[1] + growth]],
        newText: textEdit.newText,
      };
    }
    if (additionalTextEdits?.length) {
      const column = cache.wordStart + cache.prefix.length;
      anchored.additionalTextEdits = additionalTextEdits.map((edit) => {
        const [start, end] = edit.range;
        if (start[0] !== row || start[1] < column) return edit;
        return {
          range: [[row, start[1] + growth], end[0] === row ? [row, end[1] + growth] : end],
          newText: edit.newText,
        };
      });
    }
    return anchored;
  }
  applyDefaults(item, defaults) {
    if (!defaults) return item;
    const merged = { ...item };
    if (merged.insertTextFormat == null && defaults.insertTextFormat != null)
      merged.insertTextFormat = defaults.insertTextFormat;
    if (merged.insertTextMode == null && defaults.insertTextMode != null)
      merged.insertTextMode = defaults.insertTextMode;
    if (merged.data == null && defaults.data != null) merged.data = defaults.data;
    if (merged.commitCharacters == null && defaults.commitCharacters != null)
      merged.commitCharacters = defaults.commitCharacters;
    if (!merged.textEdit && defaults.editRange) {
      const newText = merged.textEditText ?? merged.insertText ?? merged.label;
      merged.textEdit = defaults.editRange.start
        ? { range: defaults.editRange, newText }
        : { insert: defaults.editRange.insert, replace: defaults.editRange.replace, newText };
    }
    return merged;
  }
  toSuggestion(session, item, consumeSuffix = lumine.config.get("autocomplete.consumeSuffix")) {
    const documentation = item.documentation;
    const documentationText =
      typeof documentation === "string" ? documentation : documentation?.value;
    const suggestion = {
      displayText: item.label,
      // `labelDetails.detail` is a signature glued to the label; `.description`
      // is the source module, which reads like every other right label.
      displayTextDetail: item.labelDetails?.detail,
      text: item.insertText || item.label,
      type: C.completionKind(item.kind),
      leftLabel: item.detail,
      rightLabel: item.labelDetails?.description,
      description: documentationText,
      // Characters that accept this item when typed. Honoured only when the
      // user turns `autocomplete.commitCharacters` on.
      commitCharacters: item.commitCharacters,
      // What the server wants matched against, which is not always the label.
      filterText: item.filterText,
      preselect: item.preselect,
      // Whether the inserted text should be re-indented to its new
      // surroundings, or left exactly as the server wrote it.
      insertTextMode: item.insertTextMode,
      // A deprecated symbol is struck through rather than hidden: it still
      // exists and still compiles, and the user needs to see which of the two
      // overloads in front of them is the one on the way out. `tags` is the
      // 3.15 form; `deprecated` is the boolean it replaced, and servers still
      // send either.
      className: item.tags?.includes(1) || item.deprecated === true ? "ide-strike" : undefined,
      _lspItem: item,
      _lspSession: session,
    };
    // The plain `description` stays set alongside it: anything reading the
    // suggestion as text still gets the source, and the popup falls back to it
    // if the markdown ever fails to render.
    if (documentation?.kind === "markdown" && documentationText) {
      suggestion.descriptionMarkdown = documentationText;
      suggestion.descriptionCodeBlockRenderer = rendererFor(session.adapter);
    }
    if (item.insertTextFormat === 2) {
      suggestion.snippet = item.insertText || item.textEdit?.newText || item.label;
      delete suggestion.text;
    }
    this.applyEdits(suggestion, item, consumeSuffix);
    return suggestion;
  }
  applyEdits(suggestion, item, consumeSuffix) {
    // An InsertReplaceEdit offers two ranges: `insert` stops at the cursor,
    // `replace` covers the whole identifier being edited. Honour the user's
    // consume-suffix preference rather than always taking the shorter one,
    // which duplicated the tail (`console` + accept → `consolesole`).
    const edit = item.textEdit;
    const editRange =
      edit?.range ||
      (consumeSuffix ? edit?.replace || edit?.insert : edit?.insert) ||
      edit?.replace;
    if (editRange)
      suggestion.textEdit = { range: C.rangeFromLsp(editRange), newText: edit.newText };
    suggestion.additionalTextEdits = item.additionalTextEdits?.map((edit) => ({
      range: C.rangeFromLsp(edit.range),
      newText: edit.newText,
    }));
  }
  async getSuggestionDetailsOnSelect(suggestion, { signal } = {}) {
    if (this.disposed || signal?.aborted) return null;
    this.resolveController?.abort();
    if (suggestion._lspSession?.isResponseCurrent?.(suggestion._lspItem) === false) return null;
    const editor = this.cache?.editor;
    const provider = suggestion._lspSession?.capabilityOptions("textDocument/completion", editor);
    if (!provider?.resolveProvider || suggestion._resolved) return suggestion;
    // Selection moves once per arrow key, so without a cancel the backlog of
    // resolves queues up behind the next completion request.
    const controller = (this.resolveController = new AbortController());
    signal = combinedSignal(signal, controller.signal);
    try {
      const session = suggestion._lspSession;
      let current;
      // The first Markdown render can block several keystrokes. Let the
      // popup paint and the selection settle before requesting optional docs.
      if (suggestion.detailsAreInformational && editor) {
        const owner = this.cache.entries.get(session);
        if (!owner?.document) return suggestion;
        const buffer = editor.getBuffer();
        const revision = buffer.getTextRevision();
        current = () =>
          this.cache?.entries.get(session) === owner &&
          !editor.isDestroyed() &&
          editor.getBuffer() === buffer &&
          buffer.getTextRevision() === revision &&
          session.state === "running" &&
          session.documents.get(owner.uri) === owner.document &&
          owner.document.editor === editor &&
          session.isResponseCurrent?.(suggestion._lspItem) !== false;
        await waitForMemberSelection(signal);
        if (signal.aborted || this.disposed || !current()) return suggestion;
      }
      const item = await session.request("completionItem/resolve", suggestion._lspItem, { signal });
      if (signal.aborted || this.disposed || current?.() === false) return suggestion;
      if (!item) return null;
      const projection = session.responseProjection?.(item);
      const mappedItem =
        projection && editor
          ? session.mapCompletionItem(
              item,
              editor,
              this.manager.uriForEditor(editor),
              projection,
              suggestion._lspItem,
            )
          : { ...suggestion._lspItem, ...this.defined(item) };
      if (!mappedItem) return null;
      const mappedSuggestion = this.toSuggestion(suggestion._lspSession, mappedItem);
      // Resolve uses the server's original edit coordinates. Store those in
      // the cache and keep the active prefix range on the displayed copy.
      const source = suggestion._lspSource ?? suggestion;
      const detailed = {
        ...source,
        // A server may answer with only the fields it filled in; spreading
        // those blanks over the original would wipe `additionalTextEdits` and
        // the labels that came with the initial item.
        ...this.defined(mappedSuggestion),
        // Resolve fills only the selected item. Its full signature belongs in
        // that item's documentation, never in a new column on visited rows.
        leftLabel: suggestion.leftLabel,
        _resolved: true,
      };
      // Omitted documentation preserves the original item. An explicit new
      // document replaces every representation, including an older Markdown
      // rendering callback when the server now supplies plain text or nothing.
      const documentationSource = Object.hasOwn(item, "documentation") ? mappedSuggestion : source;
      for (const key of DOCUMENTATION_FIELDS) detailed[key] = documentationSource[key];
      if (typeof mappedItem.detail === "string" && mappedItem.detail !== suggestion.leftLabel)
        this.addResolvedDetail(detailed, mappedItem.detail, mappedItem.documentation, editor);
      // Swap the resolved item into the cache: the next keystroke filters the
      // cached list, and without this it would hand back the unresolved object
      // and re-request detail that has already been fetched.
      const cache = this.cache?.entries.get(session);
      cache?.members?.rememberDetails?.(source, detailed);
      const index = cache?.items.indexOf(source);
      if (index >= 0) {
        cache.items[index] = detailed;
        return this.reanchor(detailed, cache);
      }
      return detailed;
    } catch {
      return suggestion;
    } finally {
      if (this.resolveController === controller) this.resolveController = null;
    }
  }
  addResolvedDetail(suggestion, detail, documentation, editor) {
    if (!detail) return;
    const description = suggestion.description;
    const markdown =
      suggestion.descriptionMarkdown ?? (documentation?.kind === "markdown" ? "" : null);
    suggestion.description = [detail, description].filter(Boolean).join("\n\n");
    if (markdown != null) {
      let language = editor
        ? languageIdForEditor(suggestion._lspSession.adapter || {}, editor)
        : "";
      // A JavaScript completion can describe TypeScript types.
      if (["javascript", "javascriptreact", "typescriptreact"].includes(language))
        language = "typescript";
      // A literal signature can itself contain Markdown fences (for example a
      // template literal). Use a longer fence so all of it remains code.
      const fence = "`".repeat(
        Math.max(3, ...Array.from(detail.matchAll(/`+/g), ([run]) => run.length + 1)),
      );
      suggestion.descriptionMarkdown = [`${fence}${language}\n${detail}\n${fence}`, markdown]
        .filter(Boolean)
        .join("\n\n");
      suggestion.descriptionCodeBlockRenderer = rendererFor(suggestion._lspSession.adapter);
    }
  }
  defined(suggestion) {
    return Object.fromEntries(
      Object.entries(suggestion).filter(([, value]) => value !== undefined),
    );
  }
  onDidInsertSuggestion({ editor, suggestion }) {
    if (this.disposed) return;
    const command = suggestion._lspItem?.command;
    if (!command) return;
    // Servers ask for this one after inserting a member or an import, expecting
    // the client to reopen the list. Sending it on to the server would only
    // produce a "command not found" that nobody sees.
    if (command.command === "editor.action.triggerSuggest") {
      this.activateSuggestionList?.(editor)?.catch?.((error) =>
        console.error("Unable to reopen completion suggestions", error),
      );
      return;
    }
    if (command.command === "editor.action.triggerParameterHints") {
      this.toggleSignatureHelp?.(editor)?.catch?.((error) =>
        console.error("Unable to toggle signature help", error),
      );
      return;
    }
    if (suggestion._lspSession && !canExecute(suggestion._lspSession, command.command, editor))
      return;
    suggestion._lspSession
      ?.request("workspace/executeCommand", {
        command: command.command,
        arguments: command.arguments,
      })
      // A command the server declared and then failed is worth surfacing;
      // swallowing it left auto-import failures invisible.
      .catch((error) =>
        lumine.notifications.addWarning("Language server command failed", {
          detail: `Command: ${command.command}\n\n${error.message}`,
          persistent: true,
        }),
      );
  }
  dispose() {
    this.disposed = true;
    this.abortController?.abort();
    this.resolveController?.abort();
    this.requestSubscriptions?.dispose();
    this.cacheSubscription?.dispose();
    this.abortController = null;
    this.resolveController = null;
    this.requestSubscriptions = null;
    this.cacheSubscription = null;
    this.cache = null;
  }
};
