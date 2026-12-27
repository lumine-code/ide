const { pathKey } = require("../workspace/workspace-paths");
const { CompositeDisposable, Disposable } = require("lumine");
const {
  currentSource,
  savedCells: parseSavedCells,
  sameSource,
} = require("./notebook-diagnostic-source");
let converters;
const C = new Proxy(
  {},
  { get: (_target, name) => (converters ||= require("../protocol/converters"))[name] },
);

// Manual scans cover files the server has never opened. Keep their complete
// snapshot so stopping diagnostics can restore it without another scan. A
// registered adapter alone says nothing about whether its server analyzed a
// document: only an accepted report from a running, enabled session owns it.
module.exports = class ProjectDiagnostics {
  constructor(manager, adapterId, delegate) {
    this.manager = manager;
    this.adapterId = adapterId;
    this.delegate = delegate;
    this.messages = [];
    this.fileKeys = new Map();
    this.notebookSnapshots = new Map();
    this.notebookRecords = new Map();
    this.parsedNotebookSnapshots = new Map();
    this.disabledBuffers = new Map();
    this.hasSnapshot = false;
    this.disposed = false;
    this.refreshPending = null;
    this.subscriptions = new CompositeDisposable();
    const changed = ({ session, adapter } = {}) => {
      if ((session?.adapter || adapter)?.id === adapterId) this.scheduleRefresh();
    };
    this.subscriptions.add(
      manager.onDidPublishDiagnostics(changed),
      manager.onDidChangeSession(changed),
      manager.onDidChangeFeatures(changed),
      manager.onDidChangeAdapters(changed),
      manager.onDidChangeCapabilities(changed),
      manager.onDidChangeNotebook((event) => {
        if (!this.hasSnapshot || this.disposed) return;
        const file = event?.record?.filePath;
        const key = file ? pathKey(file) : null;
        this.invalidateChangedNotebooks(key ? [key] : null);
        this.scheduleRefresh(key);
      }),
      lumine.workspace.observeTextEditorBuffers((buffer, getEditor) => {
        const syncPath = () => {
          const editor = getEditor();
          const filePath =
            editor && editor.getGrammar() === lumine.grammars.nullGrammar ? editor.getPath() : null;
          if (filePath) this.disabledBuffers.set(buffer, pathKey(filePath));
          else this.disabledBuffers.delete(buffer);
        };
        const changed = () => {
          syncPath();
          this.scheduleRefresh();
        };
        syncPath();
        if (this.disabledBuffers.has(buffer)) this.scheduleRefresh();
        return new CompositeDisposable(
          buffer.onDidChangePath(changed),
          buffer.onDidChangeLanguageMode(changed),
          new Disposable(() => {
            this.disabledBuffers.delete(buffer);
            this.scheduleRefresh();
          }),
        );
      }),
    );
  }

  scheduleRefresh(key) {
    if (this.disposed || !this.hasSnapshot) return;
    // Notebook changes name their path. A project-wide event in the same
    // turn widens the pending check regardless of which event arrived first.
    if (this.refreshPending) {
      if (key) this.refreshPending.keys?.add(key);
      else this.refreshPending.keys = null;
      return;
    }
    const pending = { keys: key ? new Set([key]) : null };
    this.refreshPending = pending;
    // A close publishes its empty report before removing the synced document.
    // Refresh after that teardown, when the report can no longer hide a scan.
    Promise.resolve().then(() => {
      this.refreshPending = null;
      this.publish(undefined, pending.keys);
    });
  }

  setAllMessages(messages, options, notebookSnapshots = new Map()) {
    if (this.disposed) return;
    this.fileKeys.clear();
    this.messages = [...messages];
    this.notebookSnapshots = new Map(
      [...notebookSnapshots].map(([filePath, source]) => [pathKey(filePath), source]),
    );
    // Entries without a saved source still need comparison with the first
    // live cell snapshot observed after this scan.
    for (const message of this.messages) {
      if (message.location.cell == null) continue;
      const key = this.messageKey(message);
      if (!this.notebookSnapshots.has(key)) this.notebookSnapshots.set(key, undefined);
    }
    this.notebookRecords.clear();
    this.parsedNotebookSnapshots.clear();
    this.hasSnapshot = true;
    this.publish(options);
  }

  getMessages() {
    if (this.disposed) return [];
    this.invalidateChangedNotebooks();
    return [...this.messages];
  }

  messageKey(message) {
    const file = message.location.file;
    if (!this.fileKeys.has(file)) this.fileKeys.set(file, pathKey(file));
    return this.fileKeys.get(file);
  }

  notebookSnapshotCurrent(key, records) {
    if (
      records.some((record) =>
        record.cells.some(
          (cell) =>
            (record.primaryEditor?.(cell) ?? cell.editor)?.getGrammar?.() ===
            lumine.grammars.nullGrammar,
        ),
      )
    )
      return false;
    const source = this.notebookSnapshots.get(key);
    let savedCells;
    if (source !== undefined) {
      if (!this.parsedNotebookSnapshots.has(key))
        this.parsedNotebookSnapshots.set(key, parseSavedCells(source));
      savedCells = this.parsedNotebookSnapshots.get(key);
      if (!savedCells) return false;
    }
    for (const record of records) {
      const previous = this.notebookRecords.get(record);
      if (
        (savedCells && savedCells.length !== record.cells.length) ||
        (previous && previous.length !== record.cells.length)
      )
        return false;
      const cells = [];
      for (let index = 0; index < record.cells.length; index++) {
        const cell = record.cells[index],
          saved = savedCells?.[index],
          prior = previous?.[index];
        if (
          (saved && ((saved.id && saved.id !== cell.id) || saved.kind !== cell.kind)) ||
          (prior && (prior.id !== cell.id || prior.kind !== cell.kind))
        )
          return false;
        try {
          const textSource = currentSource(record, cell);
          if (
            typeof textSource !== "string" &&
            (!Number.isSafeInteger(textSource?.length) ||
              textSource.length < 0 ||
              typeof textSource.toString !== "function")
          )
            return false;
          if (
            (saved && !sameSource(saved.source, textSource)) ||
            (prior && !sameSource(prior.source, textSource))
          )
            return false;
          cells.push({ id: cell.id, kind: cell.kind, source: textSource });
        } catch {
          return false;
        }
      }
      this.notebookRecords.set(record, cells);
    }
    return true;
  }

  invalidateChangedNotebooks(keys) {
    if (!this.notebookSnapshots.size) return;
    const records = this.manager.notebookDocuments?.records;
    const registered = records instanceof Set ? records : new Set(records);
    // A close can accompany an event for a different path. Release the old
    // cell sources even when the new document has no findings in this scan.
    for (const record of this.notebookRecords.keys())
      if (record.disposed || !registered.has(record)) this.notebookRecords.delete(record);

    const recordsByPath = new Map();
    for (const key of keys ?? this.notebookSnapshots.keys())
      if (this.notebookSnapshots.has(key)) recordsByPath.set(key, []);
    if (!recordsByPath.size) return;
    for (const record of registered)
      if (!record.disposed) recordsByPath.get(pathKey(record.filePath))?.push(record);

    const invalid = new Set();
    for (const [key, records] of recordsByPath) {
      if (this.notebookSnapshotCurrent(key, records)) continue;
      invalid.add(key);
      this.notebookSnapshots.delete(key);
      this.parsedNotebookSnapshots.delete(key);
      for (const record of records) this.notebookRecords.delete(record);
    }
    if (invalid.size)
      this.messages = this.messages.filter((message) => !invalid.has(this.messageKey(message)));
  }

  coverage() {
    const covered = new Map();
    for (const entry of this.manager.allDiagnostics()) {
      const { session, uri } = entry;
      if (!Array.isArray(entry.diagnostics)) continue;
      if (session.adapter?.id !== this.adapterId || session.state !== "running") continue;
      if (this.manager.adapters.get(this.adapterId) !== session.adapter) continue;
      const document = session.documents?.get(C.uriKey(uri));
      const owner = document?.editor;
      const editor = owner?.isDestroyed?.()
        ? this.manager.editorForDiagnosticUri(session, uri)
        : owner;
      if (
        !editor ||
        editor.isDestroyed?.() ||
        !this.manager.featureEnabled(session.adapter, "diagnostics", editor)
      )
        continue;
      if (entry.version != null) {
        const versions = document.notebook
          ? [document.version, document.notebook.versionFor?.(session) ?? document.notebook.version]
          : [document.version];
        if (!versions.includes(entry.version)) continue;
      }
      const resolved = this.manager.resolveUri(uri);
      const filePath = resolved?.kind === "cell" ? resolved.notebookPath : resolved?.path;
      if (!filePath) continue;
      const cell = resolved.kind === "cell" ? resolved.cellIndex + 1 : null;
      if (resolved.kind === "cell" && resolved.cellIndex < 0) continue;
      const key = pathKey(filePath);
      if (!covered.has(key)) covered.set(key, new Set());
      covered.get(key).add(cell);
    }
    return covered;
  }

  publish(options, keys) {
    if (this.disposed || !this.hasSnapshot) return;
    this.invalidateChangedNotebooks(keys);
    const covered = this.coverage();
    const disabled = new Set(this.disabledBuffers.values());
    this.delegate.setAllMessages(
      this.messages.filter((message) => {
        const location = message.location;
        const key = this.messageKey(message);
        return !disabled.has(key) && !covered.get(key)?.has(location.cell ?? null);
      }),
      options,
    );
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.subscriptions.dispose();
    this.messages = [];
    this.fileKeys.clear();
    this.notebookSnapshots.clear();
    this.notebookRecords.clear();
    this.parsedNotebookSnapshots.clear();
    this.delegate = null;
    this.manager = null;
  }
};
