const C = require("../protocol/converters");
const path = require("path");
const { CompositeDisposable, Emitter, waitWithSignal } = require("lumine");
const combinedSignal = require("../combined-signal");
const {
  DocumentSymbolChunks,
  VERSION: SYMBOL_CHUNKS_VERSION,
} = require("../documents/document-symbol-chunks");

const SYMBOL_CAPABILITIES = {
  experimental: { lumineDocumentSymbolChunks: SYMBOL_CHUNKS_VERSION },
  workspace: {
    symbol: {
      dynamicRegistration: true,
      symbolKind: { valueSet: Array.from({ length: 26 }, (_, i) => i + 1) },
      resolveSupport: { properties: ["location.range"] },
    },
  },
  textDocument: {
    documentSymbol: {
      dynamicRegistration: true,
      hierarchicalDocumentSymbolSupport: true,
      symbolKind: { valueSet: Array.from({ length: 26 }, (_, i) => i + 1) },
    },
    declaration: { dynamicRegistration: true, linkSupport: true },
    definition: { dynamicRegistration: true, linkSupport: true },
    references: { dynamicRegistration: true },
  },
};

module.exports = class LspSymbolProvider {
  static capabilities = SYMBOL_CAPABILITIES;
  constructor(manager) {
    this.manager = manager;
    manager.addCapabilityFragment(SYMBOL_CAPABILITIES);
    this.name = "Language Server";
    this.packageName = "ide";
    this.emitter = new Emitter();
    this.pendingInvalidations = new Set();
    this.lifetime = new AbortController();
    this.invalidationScheduled = false;
    this.destroyed = false;
    this.subscriptions = new CompositeDisposable(
      manager.onDidChangeSession(({ session }) => {
        this.invalidateWorkspaceSymbols();
        this.invalidateEditors(manager.editorsForSession(session));
      }),
      manager.onDidChangeAdapters(({ adapter }) => {
        this.invalidateEditors(manager.editorsForAdapter(adapter));
      }),
      manager.onDidChangeFeatures(({ adapter }) => {
        this.invalidateWorkspaceSymbols();
        this.invalidateEditors(manager.editorsForAdapter(adapter));
      }, "symbols"),
      manager.onDidChangeCapabilities(() => this.invalidateWorkspaceSymbols(), "workspace/symbol"),
      manager.onDidChangeCapabilities(({ session }) => {
        if (session.state !== "running") return;
        this.invalidateEditors(manager.editorsForSession(session));
      }, "textDocument/documentSymbol"),
      manager.onDidChangeNotebook(({ record }) => {
        this.invalidateWorkspaceSymbols();
        this.invalidateEditors(
          [...(record?.routedEditors?.values() || [])].flatMap((editors) => [...editors]),
        );
      }),
      lumine.project.onDidChangePaths(() => this.invalidateWorkspaceSymbols()),
    );
    const availability = manager.onDidChangeDocumentAvailability?.(({ editor }) =>
      this.invalidateEditors([editor]),
    );
    if (availability) this.subscriptions.add(availability);
  }
  invalidateWorkspaceSymbols() {
    if (this.workspaceInvalidationScheduled) return;
    this.workspaceInvalidationScheduled = true;
    queueMicrotask(() => {
      this.workspaceInvalidationScheduled = false;
      if (!this.destroyed) this.emitter.emit("did-invalidate-workspace-symbols");
    });
  }
  onDidInvalidateWorkspaceSymbols(callback) {
    return this.emitter.on("did-invalidate-workspace-symbols", callback);
  }
  invalidateEditors(editors) {
    for (const editor of editors || []) this.pendingInvalidations.add(editor);
    if (!this.pendingInvalidations.size || this.invalidationScheduled) return;
    this.invalidationScheduled = true;
    queueMicrotask(() => {
      this.invalidationScheduled = false;
      if (this.destroyed) return;
      const pending = [...this.pendingInvalidations];
      this.pendingInvalidations.clear();
      for (const editor of pending) {
        this.emitter.emit("did-invalidate-document-symbols", { editor });
      }
    });
  }
  onDidInvalidateDocumentSymbols(callback) {
    return this.emitter.on("did-invalidate-document-symbols", callback);
  }
  destroy() {
    if (!this.subscriptions) return;
    this.destroyed = true;
    this.lifetime.abort();
    this.pendingInvalidations.clear();
    this.subscriptions.dispose();
    this.subscriptions = null;
    this.emitter.dispose();
  }
  async sessionFor(editor, method, signal) {
    const sessions = await this.manager.activeSessionsForEditor(editor, { signal });
    return sessions.find((session) => session.supports(method, editor)) || null;
  }
  ownsDocumentSymbols(adapter, editor) {
    const scopes = adapter.documentSymbolScopes ?? adapter.grammarScopes;
    return scopes.includes(editor?.getGrammar?.()?.scopeName);
  }
  getDocumentSymbolSources(editor, { signal } = {}) {
    signal?.throwIfAborted();
    if (this.destroyed || !editor || editor.isDestroyed?.()) return [];
    const availability = this.manager.documentAvailabilityForEditor?.(editor);
    const sessions = this.manager.sessionsForEditor(editor);
    const budgetLimited = ["size-limit", "transport-limit"].includes(availability?.reason);
    const adapters = budgetLimited
      ? this.manager.selectAdapters(this.manager.matchingAdaptersForEditor(editor))
      : this.manager.adaptersForEditor(editor);
    return adapters
      .filter((adapter) => this.ownsDocumentSymbols(adapter, editor))
      .map((adapter) => {
        const session = sessions.find((candidate) => candidate.adapter === adapter);
        let state = "unavailable";
        let message = "This language server is not running.";
        if (budgetLimited) {
          message =
            availability.reason === "transport-limit"
              ? "Notebook group exceeds the language-server transport budget."
              : "Document exceeds the language-server synchronization budget.";
        } else if (!this.manager.featureEnabled(adapter, "symbols", editor)) {
          message = "Document symbols are disabled for this language server.";
        } else if (session?.state === "starting") {
          state = "starting";
          message = "This language server is starting.";
        } else if (session?.state === "running") {
          if (session.supports("textDocument/documentSymbol", editor)) {
            state = "ready";
            message = undefined;
          } else {
            message = "This language server does not provide document symbols.";
          }
        }
        return {
          id: `ide:${adapter.id}`,
          name: adapter.displayName,
          shortLabel: "LS",
          score: 1,
          state,
          ...(message ? { message } : {}),
        };
      });
  }
  async canProvideDefinitions(editor, { signal } = {}) {
    signal = combinedSignal(this.lifetime.signal, signal);
    if (signal.aborted) return false;
    const session = await waitWithSignal(
      this.sessionFor(editor, "textDocument/definition", signal),
      signal,
      () => null,
    );
    return !!session;
  }
  async withRequestOptions(options, callback) {
    if (this.destroyed) return null;
    const controller = options.timeoutMs > 0 ? new AbortController() : null;
    const signal = combinedSignal(
      combinedSignal(this.lifetime.signal, options.signal),
      controller?.signal,
    );
    const timer = controller
      ? setTimeout(() => controller.abort(new Error("Symbol request timed out")), options.timeoutMs)
      : null;
    try {
      signal.throwIfAborted();
      return await waitWithSignal(callback({ signal }), signal);
    } catch (error) {
      // Source and target projections can expire independently of the hub's
      // editor signal. Abandon that lookup without publishing stale symbols.
      if (error?.code === "PROJECTION_STALE") return null;
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }
  getDocumentSymbols(editor, options = {}) {
    return this.withRequestOptions(options, async ({ signal }) => {
      if (
        this.destroyed ||
        typeof options.sourceId !== "string" ||
        !options.sourceId.startsWith("ide:")
      )
        return null;
      const adapterId = options.sourceId.slice("ide:".length);
      if (!adapterId || !editor || editor.isDestroyed?.()) return null;
      const adapter = this.manager
        .adaptersForEditor(editor)
        .find((candidate) => candidate.id === adapterId);
      if (!adapter || !this.ownsDocumentSymbols(adapter, editor)) return null;
      const sessions = await this.manager.activeSessionsForEditor(editor, { adapterId, signal });
      const session = sessions.find(
        (candidate) =>
          candidate.adapter === adapter &&
          candidate.supports("textDocument/documentSymbol", editor),
      );
      signal.throwIfAborted();
      if (!session || !this.ownsDocumentSymbols(adapter, editor)) return null;
      const uri = this.manager.uriForEditor(editor);
      if (
        session.capabilities?.experimental?.lumineDocumentSymbolChunks === SYMBOL_CHUNKS_VERSION &&
        !session.adapter.getDocumentProjection &&
        !session.adapter.transformDocumentText
      ) {
        const chunks = new DocumentSymbolChunks(this.resolveResultUri(uri), C.symbolKind);
        const result = await session.request(
          "textDocument/documentSymbol",
          { textDocument: { uri } },
          {
            signal,
            onPartialResult: (packet) => {
              signal.throwIfAborted();
              chunks.accept(packet);
            },
          },
        );
        signal.throwIfAborted();
        if (result === null) return chunks.symbols;
        if (chunks.symbols.length)
          throw new Error("Document symbols mixed partial and final results");
        return this.convert(result, uri, { signal });
      }
      const result = await session.request(
        "textDocument/documentSymbol",
        { textDocument: { uri } },
        { signal },
      );
      signal.throwIfAborted();
      return this.convert(result, uri, { signal });
    });
  }
  getDefinitions(editor, options = {}) {
    const params = this.positionParams(editor, options.range);
    return this.withRequestOptions(options, async ({ signal }) => {
      const session = await this.sessionFor(editor, "textDocument/definition", signal);
      signal.throwIfAborted();
      if (!session) return null;
      const result = await session.request("textDocument/definition", params, { signal });
      signal.throwIfAborted();
      return this.locations(result);
    });
  }
  positionParams(editor, range) {
    const point =
      range?.start ||
      (range?.[0] && { row: range[0][0], column: range[0][1] }) ||
      editor.getLastCursor().getBufferPosition();
    return {
      textDocument: { uri: this.manager.uriForEditor(editor) },
      position: C.pointToPosition(point),
    };
  }
  workspaceSessions(paths) {
    const intersects = (folder, root) => {
      const within = (parent, child) => {
        const relative = path.relative(parent, child);
        return (
          !relative ||
          (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative))
        );
      };
      return within(folder, root) || within(root, folder);
    };
    return this.manager.allSessions().filter((session) => {
      const folders = this.manager.foldersFor(session);
      return paths.some((root) => folders.some((folder) => intersects(folder, root)));
    });
  }
  searchWorkspaceSymbols(query, options = {}) {
    return this.withRequestOptions(options, ({ signal }) =>
      this.searchActiveWorkspaceSymbols(query, { ...options, signal }),
    );
  }
  async searchActiveWorkspaceSymbols(
    query,
    { paths = lumine.project.getPaths(), signal, deferLocations, onSymbols, onStatus } = {},
  ) {
    signal?.throwIfAborted();
    const relevant = this.workspaceSessions(paths).filter((session) =>
      this.manager.featureEnabledForAdapter(session.adapter, "symbols"),
    );
    const sessions = relevant.filter(
      (session) =>
        session.state === "running" && session.supports("workspace/symbol", undefined, null),
    );
    if (!sessions.length) {
      onStatus?.({
        state: relevant.some((session) => session.state === "starting")
          ? "starting"
          : "unavailable",
      });
      return [];
    }
    const batches = new Map();
    const locations = new Map();
    const collect = () => {
      const seen = new Set();
      const output = [];
      for (const session of sessions) {
        const batch = batches.get(session);
        if (!batch) continue;
        const { symbols, keys } = batch;
        for (let i = 0; i < symbols.length; i++) {
          const key = keys[i];
          if (key !== undefined) {
            if (seen.has(key)) continue;
            seen.add(key);
          }
          output.push(symbols[i]);
        }
      }
      return output;
    };
    const results = await Promise.allSettled(
      sessions.map(async (session) => {
        const customSearch = session.adapter.searchWorkspaceSymbols;
        const items = customSearch
          ? await session.adapter.searchWorkspaceSymbols(query, { session, signal })
          : await session.request("workspace/symbol", { query }, { signal });
        signal?.throwIfAborted();
        if (session.state !== "running" || !this.manager.allSessions().includes(session))
          throw new Error("Language server session changed during symbol search");
        const canResolve =
          !customSearch && session.capabilityOptions("workspace/symbol")?.resolveProvider;
        const converted = await this.convert(items, undefined, {
          signal,
          resolveLocation: canResolve
            ? (item, options) => this.resolveWorkspaceLocation(session, paths, item, options)
            : null,
        });
        const symbols = deferLocations
          ? converted
          : await this.resolveWorkspaceBatch(converted, signal);
        const keys = await this.workspaceSymbolKeys(symbols, locations, signal);
        signal?.throwIfAborted();
        if (session.state !== "running" || !this.manager.allSessions().includes(session))
          throw new Error("Language server session changed during symbol search");
        batches.set(session, { symbols, keys });
        onSymbols?.(collect());
      }),
    );
    signal?.throwIfAborted();
    const failures = results.filter((result) => result.status === "rejected");
    for (let index = 0; index < results.length; index++)
      if (results[index].status === "rejected")
        this.manager.log(sessions[index], results[index].reason);
    onStatus?.({
      state: failures.length
        ? failures.length === sessions.length
          ? "error"
          : "partial"
        : "ready",
    });
    return collect();
  }
  // Results arrive out of order. Compute each row's identity once, while
  // keeping publication in session order and each consumer's array separate.
  async workspaceSymbolKeys(symbols, locations, signal) {
    const keys = new Array(symbols.length);
    let sliceStarted = performance.now();
    for (let i = 0; i < symbols.length; i++) {
      if (i % 64 === 0) {
        if (performance.now() - sliceStarted >= 4) {
          await new Promise((resolve) => setImmediate(resolve));
          sliceStarted = performance.now();
        }
        signal?.throwIfAborted();
      }
      const symbol = symbols[i];
      // URI-only rows may be distinct overloads in the same file.
      if (symbol.resolveLocation) continue;
      const location = symbol.uri || symbol.path;
      if (!locations.has(location))
        locations.set(location, C.uriKey(symbol.uri || C.pathToUri(symbol.path)));
      keys[i] = JSON.stringify([
        locations.get(location),
        symbol.cell,
        symbol.name,
        symbol.tag,
        symbol.position,
        symbol.context,
      ]);
    }
    return keys;
  }
  async resolveWorkspaceLocation(session, paths, item, options = {}) {
    return this.withRequestOptions(options, async ({ signal }) => {
      const current = () =>
        !this.destroyed &&
        session.state === "running" &&
        this.workspaceSessions(paths).includes(session) &&
        this.manager.featureEnabledForAdapter(session.adapter, "symbols") &&
        session.capabilityOptions("workspace/symbol")?.resolveProvider === true;
      if (!current()) return null;
      const resolved = await session.request("workspaceSymbol/resolve", item, { signal });
      signal?.throwIfAborted();
      if (!resolved || !current()) return null;
      return (await this.convert([resolved], undefined, { signal }))[0] ?? null;
    });
  }
  async resolveWorkspaceBatch(symbols, signal) {
    if (!symbols.some(({ resolveLocation }) => resolveLocation)) return symbols;
    // Older service consumers need complete locations. Limit the number of
    // simultaneous requests while retaining the search order.
    const result = [];
    for (let index = 0; index < symbols.length; index += 8) {
      signal?.throwIfAborted();
      const batch = await Promise.all(
        symbols.slice(index, index + 8).map(async (symbol) => {
          if (!symbol.resolveLocation) return symbol;
          try {
            return await symbol.resolveLocation({ signal });
          } catch {
            signal?.throwIfAborted();
            return null;
          }
        }),
      );
      result.push(...batch.filter(Boolean));
    }
    return result;
  }
  // What a result URI names on this side of the wire. A cell resolves to its
  // notebook's path with a 1-based cell number; positions stay cell-relative,
  // which is what the notebook's own reveal takes.
  resolveResultUri(uri, resolved = this.manager.resolveUri(uri)) {
    if (resolved?.kind === "cell")
      return { path: resolved.notebookPath, cell: resolved.cellIndex + 1, uri };
    return { path: resolved?.kind === "file" ? resolved.path : null };
  }
  locations(items) {
    return (Array.isArray(items) ? items : items ? [items] : []).flatMap((item) => {
      const location = item.targetUri
        ? { uri: item.targetUri, range: item.targetSelectionRange || item.targetRange }
        : item;
      // Cross-document navigation uses file paths in the symbol consumer.
      // A pathless result would jump inside whichever editor is active.
      if (this.manager.resolveUri(location.uri)?.kind === "untitled") return [];
      const target = this.resolveResultUri(location.uri);
      if (!target.path || !location.range?.start) return [];
      return [
        {
          name: target.path?.split(/[\\/]/).pop() || "Result",
          ...target,
          position: C.positionToPoint(location.range.start),
          range: C.rangeFromLsp(location.range),
        },
      ];
    });
  }
  async convert(items, defaultUri, { signal, resolveLocation } = {}) {
    const output = [];
    const targets = new Map();
    const targetFor = (uri) => {
      if (!targets.has(uri)) {
        const resolved = this.manager.resolveUri(uri);
        targets.set(uri, { kind: resolved?.kind, target: this.resolveResultUri(uri, resolved) });
      }
      return targets.get(uri);
    };
    const stack = [{ items: items || [], next: 0, containerName: undefined }];
    let checked = 0;
    let sliceStarted = performance.now();
    signal?.throwIfAborted();
    while (stack.length) {
      if (++checked % 64 === 0) {
        signal?.throwIfAborted();
        if (performance.now() - sliceStarted >= 4) {
          await new Promise((resolve) => setImmediate(resolve));
          signal?.throwIfAborted();
          sliceStarted = performance.now();
        }
      }
      const frame = stack.at(-1);
      if (frame.next === frame.items.length) {
        stack.pop();
        continue;
      }
      const item = frame.items[frame.next++];
      const navigationRange = item.selectionRange || item.location?.range || item.range;
      const structuralRange = item.range || item.location?.range || item.selectionRange;
      const location = item.location || { uri: defaultUri, range: navigationRange };
      if ((!navigationRange?.start || !structuralRange?.end) && !(resolveLocation && location?.uri))
        continue;
      const { kind, target } = targetFor(location.uri);
      if (!defaultUri && (kind === "untitled" || !target.path)) continue;
      const geometry =
        navigationRange?.start && structuralRange?.end
          ? {
              position: C.positionToPoint(navigationRange.start),
              range: C.rangeFromLsp(structuralRange),
            }
          : { resolveLocation: (options) => resolveLocation(item, options) };
      output.push({
        name: item.name,
        tag: C.symbolKind(item.kind),
        ...target,
        ...geometry,
        context: item.containerName || frame.containerName,
      });
      if (item.children?.length)
        stack.push({ items: item.children, next: 0, containerName: item.name });
    }
    signal?.throwIfAborted();
    return output;
  }
};
