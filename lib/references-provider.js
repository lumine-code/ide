const { CompositeDisposable, Disposable, Point, waitWithSignal } = require("lumine");
const C = require("./converters");
const combinedSignal = require("./combined-signal");
const observeEditorRequest = require("./observe-editor-request");

const REFERENCES_CAPABILITIES = {
  textDocument: { references: { dynamicRegistration: true } },
};

module.exports = class ReferencesProvider {
  #lookups = new Map();
  #highlights = new Map();

  static capabilities = REFERENCES_CAPABILITIES;
  constructor(manager) {
    this.manager = manager;
    manager.addCapabilityFragment(REFERENCES_CAPABILITIES);
    this.name = "Language Server";
    this.packageName = "ide";
    this.disposed = false;
  }
  get grammarScopes() {
    return this.manager.allGrammarScopes();
  }
  isEditorSupported(editor) {
    return !!this.manager.adapterForEditor(editor);
  }
  // Resolves to { symbolName, references: [{ path, range, name? }] }; null when
  // no session can serve references, and also when a newer request has
  // superseded this one or its source context changed. Genuine failures reject.
  async findReferences(editor, point, { signal: callerSignal, intent } = {}) {
    if (this.disposed || editor.isDestroyed?.() || callerSignal?.aborted) return null;
    const capturedPoint = Point.fromObject(point).copy();
    const requests = intent === "highlight" ? this.#highlights : this.#lookups;
    const previous = requests.get(editor);
    const controller = new AbortController();
    const signal = combinedSignal(controller.signal, callerSignal);
    const subscriptions = new CompositeDisposable();
    const cancellation = new Disposable(() => {
      controller.abort();
      subscriptions.dispose();
    });
    requests.set(editor, cancellation);
    try {
      previous?.dispose();
      if (signal.aborted || editor.isDestroyed?.()) return null;
      // Panel commands retain the position at invocation while the user moves
      // the cursor. Highlighting and unscoped lookups follow the cursor.
      subscriptions.add(observeEditorRequest(editor, controller, { cursor: intent !== "panel" }));
      signal.throwIfAborted();
      const all = await waitWithSignal(
        this.manager.activeSessionsForEditor(editor, { signal }),
        signal,
      );
      if (signal.aborted || editor.isDestroyed?.()) return null;
      const sessions = all.filter(
        (session) =>
          (session.state == null || session.state === "running") &&
          session.supports("textDocument/references", editor),
      );
      if (!sessions.length) return null;
      // A request belongs to the server generations that accepted it. Restarts
      // and failed transports retire that work even when its editor is unchanged.
      // Dispose these listeners with the editor listeners after every lookup.
      for (const session of sessions) {
        const subscription = session.onDidChangeState?.(({ state }) => {
          if (state !== "running") controller.abort();
        });
        if (subscription) subscriptions.add(subscription);
      }
      // Servers that both index the file report overlapping locations, so the
      // merged list is deduplicated by position.
      const seen = new Set();
      const references = [];
      signal.throwIfAborted();
      const responses = await waitWithSignal(
        Promise.all(
          sessions.map(async (session) =>
            session.request(
              "textDocument/references",
              {
                textDocument: { uri: this.manager.uriForEditor(editor) },
                position: C.pointToPosition(capturedPoint),
                context: { includeDeclaration: true },
              },
              { signal },
            ),
          ),
        ),
        signal,
      );
      if (signal.aborted) return null;
      for (const location of responses.flat()) {
        if (!location) continue;
        const resolved = this.manager.resolveUri(location.uri);
        // The references consumer identifies buffers and panel rows by path.
        // Giving it an untitled result would highlight every scratch buffer at
        // the same positions, because all of them share an undefined path.
        if (!resolved || resolved.kind === "untitled") continue;
        const range = C.rangeFromLsp(location.range);
        // A cell reference lands on its notebook, with the cell number carried
        // along; ranges stay cell-relative. Two cells share row numbers, so the
        // cell is part of the dedup key.
        const path = resolved.kind === "cell" ? resolved.notebookPath : resolved.path;
        const cell = resolved.kind === "cell" ? resolved.cellIndex + 1 : undefined;
        const key = `${path}:${cell ?? ""}:${range[0][0]}:${range[0][1]}:${range[1][0]}:${range[1][1]}`;
        if (seen.has(key)) continue;
        seen.add(key);
        references.push(
          cell === undefined
            ? { path, range, name: null }
            : { path, cell, uri: location.uri, range, name: null },
        );
      }
      return { symbolName: this.symbolNameAt(editor, capturedPoint), references };
    } catch (error) {
      // Ordinary source changes and stale replies abandon this lookup. A new
      // lookup must use its current sessions and projection instead of reusing points
      // captured before the edit or grammar reattachment.
      const abandoned = signal.aborted || error?.code === "PROJECTION_STALE";
      controller.abort();
      if (abandoned) return null;
      throw error;
    } finally {
      if (requests.get(editor) === cancellation) requests.delete(editor);
      subscriptions.dispose();
    }
  }
  symbolNameAt(editor, point) {
    const line = editor.getBuffer().lineForRow(point.row) || "";
    const before = /[\w$]+$/.exec(line.slice(0, point.column))?.[0] || "";
    const after = /^[\w$]+/.exec(line.slice(point.column))?.[0] || "";
    return before + after || null;
  }
  dispose() {
    this.disposed = true;
    const pending = new CompositeDisposable(
      ...this.#lookups.values(),
      ...this.#highlights.values(),
    );
    this.#lookups.clear();
    this.#highlights.clear();
    pending.dispose();
  }
};
