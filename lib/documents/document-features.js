const { CompositeDisposable, waitWithSignal } = require("lumine");
const C = require("../protocol/converters");
const combinedSignal = require("../combined-signal");

const pointArray = (point) => [point.row ?? point[0], point.column ?? point[1]];
const rangeArray = (range) => [
  pointArray(range.start ?? range[0]),
  pointArray(range.end ?? range[1]),
];
const comparePoints = (left, right) => left[0] - right[0] || left[1] - right[1];
const rangesEqual = (left, right) =>
  comparePoints(left[0], right[0]) === 0 && comparePoints(left[1], right[1]) === 0;
const rangeContains = (outer, inner) =>
  comparePoints(outer[0], inner[0]) <= 0 && comparePoints(inner[1], outer[1]) <= 0;
const pointInRange = (point, range) =>
  comparePoints(range[0], point) <= 0 && comparePoints(point, range[1]) < 0;
const REQUEST_FAILED = Symbol("request-failed");

const comparePositions = (a, b) => a.line - b.line || a.character - b.character;

// Learn the ordered, disjoint prefix as we search. No up-front sort or
// conversion of the whole response. Overlapping and unsorted links keep
// their original first-match order in the remaining linear scan.
function documentLinkAt(source, point) {
  const { links, orderedCount } = source;
  let low = 0;
  let high = orderedCount;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (comparePositions(links[mid].range.end, point) <= 0) low = mid + 1;
    else high = mid;
  }
  if (low < orderedCount && comparePositions(links[low].range.start, point) <= 0) return links[low];

  for (let i = orderedCount; i < links.length; i++) {
    const range = links[i]?.range;
    if (!range?.start || !range.end) continue;
    if (
      i === source.orderedCount &&
      comparePositions(range.start, range.end) < 0 &&
      (i === 0 || comparePositions(links[i - 1].range.end, range.start) <= 0)
    ) {
      source.orderedCount++;
    }
    if (comparePositions(range.start, point) <= 0 && comparePositions(point, range.end) < 0)
      return links[i];
  }
}

module.exports = class DocumentFeatures {
  constructor(manager) {
    this.manager = manager;
    this.linkCaches = new WeakMap();
    this.lifetime = new AbortController();
    this.destroyed = false;
    this.colorLists = new Map();
    this.editorSubscriptions = new Map();
    const invalidate = () => {
      this.linkCaches = new WeakMap();
      const previous = this.lifetime;
      this.lifetime = new AbortController();
      previous.abort();
    };
    this.subscriptions = new CompositeDisposable(
      manager.onDidChangeSession(invalidate),
      manager.onDidChangeCapabilities(
        invalidate,
        "textDocument/documentLink",
        "textDocument/foldingRange",
        "textDocument/selectionRange",
        "textDocument/linkedEditingRange",
        "textDocument/documentColor",
        "textDocument/colorPresentation",
      ),
      manager.onDidChangeFeatures(invalidate),
    );
    const availability = manager.onDidChangeDocumentAvailability?.(({ editor }) =>
      this.invalidateDocument(editor),
    );
    if (availability) this.subscriptions.add(availability);
  }

  invalidateDocument(editor) {
    this.linkCaches.delete(editor);
    this.editorSubscriptions.get(editor)?.controller?.abort();
  }

  observeEditor(editor) {
    const invalidate = () => this.invalidateDocument(editor);
    const subscriptions = new CompositeDisposable(
      editor.getBuffer().onDidChangeText(invalidate),
      editor.onDidDestroy(() => {
        invalidate();
        subscriptions.dispose();
        this.editorSubscriptions.delete(editor);
      }),
    );
    for (const event of ["onDidChangePath", "onDidChangeGrammar"]) {
      const subscription = editor[event]?.(invalidate);
      if (subscription) subscriptions.add(subscription);
    }
    const state = { subscriptions };
    this.editorSubscriptions.set(editor, state);
    return state;
  }

  documentSignal(editor) {
    const state = this.editorSubscriptions.get(editor) ?? this.observeEditor(editor);
    if (!state.signal || state.signal.aborted) {
      state.controller = new AbortController();
      state.signal = combinedSignal(this.lifetime.signal, state.controller.signal);
    }
    return state.signal;
  }

  async documentLinks(editor, callerSignal) {
    if (this.destroyed || editor.isDestroyed?.() || callerSignal?.aborted) return null;
    // The pointer owns this wait and its RPC. A completed cache entry and
    // subsequent clicks belong to the document revision, across all callers.
    const { signal: documentSignal, isCurrent } = this.commandContext(editor);
    const signal = combinedSignal(documentSignal, callerSignal);
    const method = "textDocument/documentLink";
    const session = await waitWithSignal(
      this.manager.activeSessionForFeature(editor, method, undefined, { signal }),
      signal,
      () => null,
    );
    if (!session || signal.aborted || !isCurrent()) return null;
    const uri = this.manager.uriForEditor(editor);
    if (!uri) return null;
    const cached = this.linkCaches.get(editor);
    if (cached?.session === session && cached.uri === uri) return cached;
    let links;
    try {
      links = await waitWithSignal(
        session.request(method, { textDocument: { uri } }, { editor, signal }),
        signal,
      );
    } catch {
      return null;
    }
    if (signal.aborted || !isCurrent() || uri !== this.manager.uriForEditor(editor)) return null;
    const value = {
      session,
      uri,
      signal: documentSignal,
      isCurrent,
      links: Array.isArray(links) ? links : [],
      orderedCount: 0,
      canResolve: !!session.capabilityOptions(method, editor)?.resolveProvider,
    };
    this.linkCaches.set(editor, value);
    return value;
  }

  async documentLink(editor, wordRange, signal) {
    const source = await this.documentLinks(editor, signal);
    if (signal?.aborted || !source?.isCurrent()) return;
    const [line, character] = pointArray(wordRange.start ?? wordRange[0]);
    const link = documentLinkAt(source, { line, character });
    if (!link || (!link.target && !source.canResolve)) return;
    return {
      range: C.rangeFromLsp(link.range),
      callback: async () => {
        if (!source.isCurrent()) return false;
        const workspace = lumine.workspace;
        const { documentPane, documentItem, window } = workspace.resolveCommandContext(
          editor.getElement(),
        );
        const activation = documentPane && workspace.capturePaneActivation(documentPane);
        try {
          return await this.followDocumentLink(source, link, {
            documentPane,
            documentItem,
            window,
            activation,
          });
        } finally {
          activation?.dispose();
        }
      },
    };
  }

  async followDocumentLink({ session, canResolve, signal, isCurrent }, link, navigation) {
    if (!link.target && canResolve) {
      const resolved = await this.requestForCommand(
        session,
        "documentLink/resolve",
        link,
        isCurrent,
        signal,
      );
      if (resolved === REQUEST_FAILED) return false;
      link = resolved || link;
    }
    if (!isCurrent()) return false;
    if (!link.target) return false;
    const resolved = this.manager.resolveUri(link.target);
    if (resolved) {
      const params = { uri: link.target, takeFocus: true };
      const result =
        resolved.kind === "file" && navigation
          ? await this.manager.showDocument(params, { ...navigation, isCurrent })
          : await this.manager.showDocument(params);
      return result.success;
    }
    if (/^(?:https?|mailto):/i.test(link.target)) {
      try {
        await lumine.shell.openExternal(link.target);
        return true;
      } catch (error) {
        lumine.notifications.addWarning("Unable to open the language server link.", {
          detail: error.message,
          persistent: true,
        });
        return false;
      }
    }
    lumine.notifications.addWarning("The language server returned an unsupported link target.", {
      detail: link.target,
      persistent: true,
    });
    return false;
  }

  commandContext(editor, { selection = false } = {}) {
    const signal = this.documentSignal(editor);
    const currentSelections = selection && editor.captureSelectionState();
    return {
      signal,
      isCurrent: () =>
        !signal.aborted && !editor.isDestroyed?.() && (!currentSelections || currentSelections()),
    };
  }

  async sessionFor(editor, method, isCurrent = () => !this.destroyed) {
    const session = await this.manager.activeSessionForFeature(editor, method);
    if (!isCurrent()) return null;
    if (session) return session;
    lumine.notifications.addWarning("No language server for this file supports this operation.");
    return null;
  }

  async requestForCommand(session, method, params, isCurrent, signal) {
    try {
      return await waitWithSignal(session.request(method, params, { signal }), signal);
    } catch (error) {
      if (!isCurrent()) return REQUEST_FAILED;
      lumine.notifications.addWarning(`Language server request '${method}' failed.`, {
        detail: error.message,
        persistent: true,
      });
      return REQUEST_FAILED;
    }
  }

  async foldRanges(editor) {
    const { isCurrent } = this.commandContext(editor);
    const session = await this.sessionFor(editor, "textDocument/foldingRange", isCurrent);
    if (!session) return false;
    const result = await this.requestForCommand(
      session,
      "textDocument/foldingRange",
      { textDocument: { uri: this.manager.uriForEditor(editor) } },
      isCurrent,
    );
    if (result === REQUEST_FAILED || !isCurrent()) return false;
    for (const range of result || []) {
      if (!isCurrent()) return false;
      if (range?.startLine == null || range?.endLine == null) continue;
      editor.foldBufferRange([
        [range.startLine, range.startCharacter ?? Infinity],
        [range.endLine, range.endCharacter ?? Infinity],
      ]);
    }
    return true;
  }

  async expandSelectionRanges(editor) {
    const { isCurrent } = this.commandContext(editor, { selection: true });
    const session = await this.sessionFor(editor, "textDocument/selectionRange", isCurrent);
    if (!session) return false;
    const selections = editor.getSelectedBufferRanges().map(rangeArray);
    const positions = editor.getCursorBufferPositions().map(C.pointToPosition);
    const result = await this.requestForCommand(
      session,
      "textDocument/selectionRange",
      { textDocument: { uri: this.manager.uriForEditor(editor) }, positions },
      isCurrent,
    );
    if (result === REQUEST_FAILED || !isCurrent()) return false;
    const expanded = selections.map((current, index) => {
      let candidate = result?.[index];
      while (candidate) {
        const next = C.rangeFromLsp(candidate.range);
        if (rangeContains(next, current) && !rangesEqual(next, current)) return next;
        candidate = candidate.parent;
      }
      return current;
    });
    if (!expanded.some((range, index) => !rangesEqual(range, selections[index]))) return false;
    editor.setSelectedBufferRanges(expanded, { autoscroll: true });
    return true;
  }

  async selectLinkedRanges(editor) {
    const { isCurrent } = this.commandContext(editor, { selection: true });
    const session = await this.sessionFor(editor, "textDocument/linkedEditingRange", isCurrent);
    if (!session) return false;
    const result = await this.requestForCommand(
      session,
      "textDocument/linkedEditingRange",
      {
        textDocument: { uri: this.manager.uriForEditor(editor) },
        position: C.pointToPosition(editor.getCursorBufferPosition()),
      },
      isCurrent,
    );
    if (result === REQUEST_FAILED || !isCurrent()) return false;
    const ranges = (result?.ranges || []).map(C.rangeFromLsp);
    if (!ranges.length) return false;
    editor.setSelectedBufferRanges(ranges, { autoscroll: true });
    return true;
  }

  async colorPresentations(editor) {
    const window =
      lumine.workspace.getWindowForElement(editor.getElement()) ?? lumine.workspace.getMainWindow();
    const { isCurrent } = this.commandContext(editor, { selection: true });
    const session = await this.sessionFor(editor, "textDocument/documentColor", isCurrent);
    if (!session) return false;
    const uri = this.manager.uriForEditor(editor);
    const point = pointArray(editor.getCursorBufferPosition());
    const colors = await this.requestForCommand(
      session,
      "textDocument/documentColor",
      { textDocument: { uri } },
      isCurrent,
    );
    if (colors === REQUEST_FAILED || !isCurrent()) return false;
    const color = (colors || []).find((candidate) =>
      candidate?.range ? pointInRange(point, C.rangeFromLsp(candidate.range)) : false,
    );
    if (!color) {
      lumine.notifications.addInfo("No language-server color is under the cursor.");
      return false;
    }
    const presentations = await this.requestForCommand(
      session,
      "textDocument/colorPresentation",
      { textDocument: { uri }, color: color.color, range: color.range },
      isCurrent,
    );
    if (presentations === REQUEST_FAILED || !isCurrent()) return false;
    if (!presentations?.length) return false;
    await this.showColorPresentations({
      window,
      editor,
      session,
      uri,
      color,
      presentations,
      isCurrent,
    });
    return isCurrent();
  }

  getColorList(window = lumine.workspace.getMainWindow()) {
    if (this.colorLists.has(window)) return this.colorLists.get(window).host;
    const host = lumine.workspace.addSelectList(
      {
        items: [],
        emptyMessage: "No color presentations",
        supportsKeepOpen: false,
        getItemId: (item) => item.id,
        search: { getFilterText: (item) => item.presentation.label },
        renderItem: (item, { highlight }) => ({ primary: highlight(item.presentation.label) }),
        commands: {
          "ide:apply-color-presentation": {
            description: "Apply the selected language-server color presentation.",
            didDispatch: (event) => this.applyColorPresentation(event.detail.item),
          },
        },
        actions: [
          {
            command: "ide:apply-color-presentation",
            context: "item",
            primary: true,
            // Server edits refer to one document revision. Applying a choice
            // invalidates the other presentations captured for that revision.
            disposition: "complete",
            dispatch: "local",
          },
        ],
      },
      { className: "ide-color-presentations", crumb: "Color Presentations", window },
    );
    const lease = window.onWillDestroy(() => {
      this.colorLists.delete(window);
      lease.dispose();
      void host.destroy();
    });
    this.colorLists.set(window, { host, lease });
    if (window.isMain()) {
      this.colorListHost = host;
      this.colorList = host.getModel();
    }
    return host;
  }

  async showColorPresentations(context) {
    if (!context.isCurrent()) return;
    const host = this.getColorList(context.window);
    await host.getModel().update({
      items: context.presentations.map((presentation, index) => ({
        id: `${index}:${presentation.label}`,
        presentation,
        context,
      })),
    });
    if (context.isCurrent()) host.show();
  }

  applyColorPresentation(item) {
    const { context, presentation } = item;
    if (!context.isCurrent()) return false;
    const primary = presentation.textEdit || {
      range: context.color.range,
      newText: presentation.label,
    };
    return this.manager.applyWorkspaceEdit(
      {
        changes: {
          [context.uri]: [primary, ...(presentation.additionalTextEdits || [])],
        },
      },
      `Apply ${presentation.label}`,
      context.session,
    );
  }

  destroy() {
    this.destroyed = true;
    this.subscriptions.dispose();
    this.lifetime.abort();
    this.linkCaches = new WeakMap();
    for (const { subscriptions } of this.editorSubscriptions.values()) subscriptions.dispose();
    this.editorSubscriptions.clear();
    for (const { host, lease } of this.colorLists.values()) {
      lease.dispose();
      void host.destroy();
    }
    this.colorLists.clear();
    this.colorListHost = null;
    this.colorList = null;
  }
};

module.exports.rangeContains = rangeContains;
