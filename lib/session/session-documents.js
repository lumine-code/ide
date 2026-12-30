const { CompositeDisposable, Disposable, waitWithSignal } = require("lumine");
const C = require("../protocol/converters");
const Projections = require("../documents/document-projections");
const { languageIdForEditor } = require("../language-ids");
const DocumentMap = require("../documents/document-map");
const observeEditorRequest = require("../documents/observe-editor-request");
const Budget = require("../documents/document-budget");
const { prepareMessage } = require("../protocol/message-budget");
const { sameSource } = require("../diagnostics/notebook-diagnostic-source");

const MAX_INCREMENTAL_CHANGES = 1024;
// Leave space for the document envelope and each range's JSON fields.
const MAX_INCREMENTAL_TEXT = Budget.transportTextLimit(
  undefined,
  65536 + MAX_INCREMENTAL_CHANGES * 1024,
);

function captureSource(editor) {
  return editor.getBuffer?.()?.getTextSnapshot?.() ?? editor.getText();
}

function notebookCell({ notebook, cellId }) {
  return notebook?.cellForId
    ? notebook.cellForId(cellId)
    : notebook?.cells?.find((item) => item.id === cellId);
}

function incrementalChanges(changes, deferText = false) {
  // TextBuffer ranges refer to the document before the transaction. LSP
  // applies changes sequentially, so send the highest range first.
  const result = [];
  for (let i = changes.length - 1; i >= 0; i--) {
    const change = changes[i];
    result.push({
      range: C.rangeToLsp(change.oldRange),
      rangeLength: change.oldTextSource?.length ?? change.oldText?.length,
      text: deferText ? (change.newTextSource ?? change.newText) : change.newText,
    });
  }
  return result;
}

function queueIncrementalChanges(document, changes) {
  // An outstanding projection can coalesce many individually valid pastes.
  // Keep only the inserted snapshots until we know their ranges can be used.
  const pending = (document.pendingProjectionChanges ??= { batches: [], count: 0, units: 0 });
  pending.count += changes.length;
  if (pending.count > MAX_INCREMENTAL_CHANGES) {
    document.pendingProjectionChanges = null;
    return;
  }
  const edits = incrementalChanges(changes, true);
  for (const edit of edits) pending.units += edit.text.length;
  if (pending.units > Math.min(Budget.textLimit(), MAX_INCREMENTAL_TEXT)) {
    document.pendingProjectionChanges = null;
    return;
  }
  pending.batches.push({ version: document.version, changes: edits });
}

// Each session generation owns its wire documents and synchronization tasks.
// Workspace routing decides which editors belong here; this component owns
// their subscriptions, protocol order, projections and retirement.
module.exports = class SessionDocuments {
  constructor(session) {
    this.session = session;
    this.items = this.documentMap();
    this.projectedDocuments = new Set();
    this.temporaryDocumentUris = new Set();
    this.temporaryDocuments = new Map();
    this.temporaryDocumentQueue = null;
    this.disposed = false;
  }
  documentMap(entries) {
    return new DocumentMap(this.session.adapter.caseSensitiveFileNames, entries);
  }
  transformDocumentText(text, editor, uri) {
    return this.session.adapter.transformDocumentText?.(text, { editor, uri }) ?? text;
  }
  needsDocumentTransform(editor) {
    return (
      !!(
        this.session.adapter.getDocumentProjection || this.session.adapter.transformDocumentText
      ) && this.session.adapter.needsDocumentTransform?.(editor) !== false
    );
  }
  async prepareDocumentProjection(document) {
    if (!this.isCurrentDocument(document)) return false;
    if (!this.needsDocumentTransform(document.editor)) {
      if (document.projection) this.session.markDiagnosticDocumentChanged?.(document.uri);
      document.projection = null;
      this.projectedDocuments.delete(document);
      return this.isCurrentDocument(document);
    }
    if (!document.syncAbortController || document.syncAbortController.signal.aborted)
      document.syncAbortController = new AbortController();
    while (this.isCurrentDocument(document)) {
      if (!(await this.waitForDocumentGrammar(document))) return false;
      const version = document.version;
      const editor = document.editor;
      if (this.session.adapter.getDocumentProjection) {
        let projection;
        const controller = document.syncAbortController;
        const grammarSubscription = editor.onDidChangeGrammar(() => controller.abort());
        try {
          projection = await waitWithSignal(
            this.session.adapter.getDocumentProjection(editor, {
              uri: document.uri,
              signal: controller.signal,
            }),
            controller.signal,
            () => null,
          );
        } catch (error) {
          if (controller.signal.aborted) {
            if (!editor.isDestroyed?.() && !Budget.editorAvailable(editor)) return false;
            throw error;
          }
          if (editor !== document.editor || version !== document.version) continue;
          if (this.isCurrentDocument(document)) this.closeDocument(document.uri);
          throw error;
        } finally {
          grammarSubscription.dispose();
        }
        if (controller.signal.aborted) {
          if (!editor.isDestroyed?.() && !Budget.editorAvailable(editor)) return false;
          throw controller.signal.reason;
        }
        if (!this.isCurrentDocument(document)) return false;
        if (
          !projection ||
          typeof projection.text !== "string" ||
          typeof projection.isCurrent !== "function"
        ) {
          this.closeDocument(document.uri);
          throw new Error("Language server document projection is unavailable");
        }
        if (version !== document.version || editor !== document.editor || !projection.isCurrent())
          continue;
        this.validateDocumentText(document, projection.text);
        if (document.projection !== projection)
          this.session.markDiagnosticDocumentChanged?.(document.uri);
        document.projection = projection;
        this.projectedDocuments.add(document);
      }
      if (version === document.version) return true;
    }
    return false;
  }
  documentText(document, source) {
    if (document.temporary) return Budget.assertTextBudget(document.text);
    if (document.projection) {
      if (!document.projection.isCurrent()) throw new Projections.StaleProjectionError();
      return this.validateDocumentText(document, document.projection.text);
    }
    return this.validateDocumentText(
      document,
      this.transformDocumentText(
        source ?? this.sourceText(document),
        document.editor,
        document.uri,
      ),
    );
  }
  validateDocumentText(document, text) {
    const rejectedEditor = document.editor;
    try {
      return Budget.assertTextBudget(text, rejectedEditor);
    } catch (error) {
      if (error.code === "IDE_DOCUMENT_SIZE_LIMIT") {
        // A transformed payload may exceed the source's size. Keep a metadata
        // rejection until its revision or budget changes, and retire it through
        // the ordinary provider/notebook availability lifecycle.
        if (!document.notebook) {
          const remaining = [...(document.editors?.keys() || [])].filter(
            (editor) => editor !== rejectedEditor && Budget.editorAvailable(editor),
          );
          if (document.wireOpen && remaining.length) this.releaseEditor(document, rejectedEditor);
          else {
            this.closeDocument(document.uri, document);
            for (const editor of remaining)
              this.openEditor(editor).catch((error) =>
                this.session.manager.log(this.session, error.message),
              );
          }
        }
        if (rejectedEditor) this.session.manager.refreshDocumentAvailability?.(rejectedEditor);
      }
      throw error;
    }
  }
  sourceText(document) {
    if (document.temporary) return Budget.assertTextBudget(document.text);
    if (document.editor) {
      Budget.assertEditorBudget(document.editor);
      return document.editor.getText();
    }
    const cell = notebookCell(document);
    return Budget.assertTextBudget(
      (cell && document.notebook.cellText?.(cell)) ?? cell?.text ?? "",
    );
  }
  requestDocumentSnapshots() {
    const snapshots = this.documentMap();
    for (const document of [...this.items.values(), ...this.temporaryDocuments.values()]) {
      if (document.editor && !Budget.editorAvailable(document.editor)) continue;
      const version = document.version;
      const editor = document.editor;
      const readSource = () => (editor ? captureSource(editor) : this.sourceText(document));
      const source = readSource();
      const text = this.documentText(document, typeof source === "string" ? source : undefined);
      snapshots.set(
        C.uriKey(document.uri),
        Object.freeze({
          uri: document.uri,
          text,
          version,
          isCurrent: () =>
            this.isCurrentDocument(document) &&
            document.version === version &&
            document.editor === editor &&
            sameSource(source, readSource()) &&
            (!document.projection || document.projection.isCurrent()),
        }),
      );
    }
    return snapshots;
  }
  async currentDocumentProjection(editor) {
    const uri = this.session.manager.uriForEditor(editor);
    const document = uri && this.items.get(C.uriKey(uri));
    if (!document) return null;
    await this.waitForDocumentSync(document);
    if (!this.isCurrentDocument(document)) return null;
    if (this.needsDocumentTransform(editor) && !document.projection?.isCurrent?.()) {
      if (!(await this.prepareDocumentProjection(document))) return null;
    }
    return document.projection ?? null;
  }
  async projectionForEdits(editor, uri) {
    Budget.assertEditorBudget(editor);
    if (editor.isDestroyed?.() || editor.getGrammar?.() === lumine.grammars.nullGrammar)
      throw new Projections.StaleProjectionError();
    const controller = new AbortController();
    const subscriptions = observeEditorRequest(editor, controller);
    const current = () =>
      !controller.signal.aborted &&
      !editor.isDestroyed?.() &&
      Budget.canSynchronizeEditor(editor) &&
      editor.getGrammar?.() !== lumine.grammars.nullGrammar;
    try {
      const needed =
        this.needsDocumentTransform(editor) && this.session.adapter.getDocumentProjection;
      if (!current()) throw new Projections.StaleProjectionError();
      if (!needed) return null;
      const document = this.items.get(C.uriKey(uri));
      let projection;
      if (document) {
        projection = await waitWithSignal(
          this.currentDocumentProjection(editor),
          controller.signal,
          () => null,
        );
      } else {
        const settled = await waitWithSignal(
          editor.whenGrammarSettled?.(),
          controller.signal,
          () => null,
        );
        if (!current()) throw new Projections.StaleProjectionError();
        if (settled === false)
          throw new Error("Language server document projection is unavailable");
        projection = await waitWithSignal(
          this.session.adapter.getDocumentProjection(editor, { uri, signal: controller.signal }),
          controller.signal,
          () => null,
        );
      }
      if (!current()) throw new Projections.StaleProjectionError();
      if (!projection?.isCurrent?.() || !current())
        throw new Error("Language server document projection is unavailable");
      return projection;
    } finally {
      subscriptions.dispose();
    }
  }
  async withTemporaryDocument(item, callback, { signal } = {}) {
    const previous = this.temporaryDocumentQueue;
    const queued = (async () => {
      await previous;
      return this.openTemporaryDocument(item, callback, { signal });
    })();
    const tail = queued.then(
      () => {},
      () => {},
    );
    this.temporaryDocumentQueue = tail;
    try {
      return await queued;
    } finally {
      if (this.temporaryDocumentQueue === tail) this.temporaryDocumentQueue = null;
    }
  }
  isTemporaryDocumentUri(uri) {
    return this.temporaryDocumentUris.has(this.temporaryDocumentKey(uri));
  }
  isCurrentDocument(document) {
    return (
      !!document &&
      !this.disposed &&
      this.session.state === "running" &&
      (document.temporary
        ? this.temporaryDocuments.get(this.temporaryDocumentKey(document.uri))
        : this.items.get(C.uriKey(document.uri))) === document &&
      !document.editor?.isDestroyed?.() &&
      (!document.editor || Budget.canSynchronizeEditor(document.editor)) &&
      document.editor?.getGrammar?.() !== lumine.grammars.nullGrammar &&
      !document.notebook?.disposed &&
      (!document.notebook?.cells || !!notebookCell(document))
    );
  }
  restoreDocumentText(text, editor, uri) {
    return this.session.adapter.restoreDocumentText?.(text, { editor, uri }) ?? text;
  }
  textDocumentSyncOptions() {
    const declared = this.session.capabilities.textDocumentSync;
    if (typeof declared === "number") {
      return {
        openClose: declared !== 0,
        change: declared,
        save: false,
        includeText: false,
      };
    }
    const save = declared && typeof declared === "object" ? declared.save : false;
    return {
      openClose: !!declared?.openClose,
      change: declared?.change ?? 0,
      save: save === true || !!(save && typeof save === "object"),
      includeText: !!(save && typeof save === "object" && save.includeText),
    };
  }
  async openEditor(editor) {
    if (this.disposed || this.session.state !== "running" || editor.isDestroyed?.()) return;
    if (!Budget.editorAvailable(editor)) return;
    // A cell editor is synced through the notebookDocument notifications; a
    // misrouted call here would double-open it as a plain text document.
    if (this.session.manager.workspaceDocuments.bindingFor(editor)) return;
    const uri = this.session.manager.uriForEditor(editor);
    if (!uri) return;
    const key = C.uriKey(uri);
    const existing = this.items.get(key);
    // A feature request can join the manager's ordinary attachment while the
    // didOpen frame is still being written. Merely seeing the document in the
    // map is not enough: requests about it must remain ordered after didOpen.
    if (existing) {
      if (this.isCurrentDocument(existing)) {
        this.retainEditor(existing, editor);
        this.useEditor(existing, editor);
        return this.waitForDocumentSync(existing);
      }
      this.closeDocument(uri, existing);
    }
    const sync = this.textDocumentSyncOptions();
    const document = {
      editor,
      uri,
      source: captureSource(editor),
      version: 1,
      wireOpen: false,
      openPending: true,
      editors: new Map(),
      bufferWatches: new Map(),
      subscriptions: new CompositeDisposable(),
    };
    if (this.needsDocumentTransform(editor)) document.syncAbortController = new AbortController();
    this.items.set(key, document);
    this.session.markDiagnosticDocumentChanged?.(uri);
    this.retainEditor(document, editor);
    document.openPromise = (async () => {
      if (!(await this.prepareDocumentProjection(document))) return;
      if (!this.isCurrentDocument(document) || !sync.openClose) return;
      const text = this.documentText(document);
      // An adapter transform can synchronously close or replace this editor.
      if (!this.isCurrentDocument(document)) return;
      const params = prepareMessage({
        jsonrpc: "2.0",
        method: "textDocument/didOpen",
        params: {
          textDocument: {
            uri,
            languageId: languageIdForEditor(this.session.adapter, document.editor),
            version: 1,
            text,
          },
        },
      }).value.params;
      document.wireOpen = true;
      document.wireProjection = document.projection;
      document.wireSourceVersion = document.version;
      await this.session.connection.notify("textDocument/didOpen", params);
    })()
      .catch((error) => {
        if (error.code === "IDE_MESSAGE_SIZE_LIMIT") this.closeDocument(document.uri, document);
        throw error;
      })
      .finally(() => {
        document.openPending = false;
      });
    this.session.scheduleDiagnostics(document, 0);
    await document.openPromise;
  }
  retainEditor(document, editor) {
    if (!Budget.editorAvailable(editor)) return;
    if (document.editors.has(editor)) return;
    if (document.editor.getBuffer() !== editor.getBuffer())
      document.source = captureSource(document.editor);
    const sync = this.textDocumentSyncOptions();
    const subscriptions = new CompositeDisposable();
    document.editors.set(editor, subscriptions);
    document.subscriptions.add(subscriptions);
    const buffer = editor.getBuffer();
    const watch = this.watchBuffer(document, buffer, sync);
    watch.editors.add(editor);
    subscriptions.add(
      new Disposable(() => {
        watch.editors.delete(editor);
        if (watch.editors.size) return;
        document.bufferWatches.delete(buffer);
        watch.subscription.dispose();
      }),
    );
    if (sync.save)
      subscriptions.add(
        editor.onDidSave(() => {
          if (document.editor !== editor && document.editor.getBuffer() === editor.getBuffer())
            return;
          this.useEditor(document, editor);
          this.saveDocument(document, sync).catch((error) =>
            this.session.manager.log(
              this.session,
              `Unable to synchronize saved document: ${error.message}`,
            ),
          );
        }),
      );
    subscriptions.add(
      editor.onDidChangeGrammar(() => {
        if (editor.getGrammar?.() === lumine.grammars.nullGrammar)
          this.releaseEditor(document, editor);
      }),
      editor.onDidDestroy(() => this.releaseEditor(document, editor)),
    );
  }
  watchBuffer(document, buffer, sync) {
    // Split views share one stream of edits. An alias can have its own buffer
    // and must become the document source before sending a full replacement.
    const previous = document.bufferWatches.get(buffer);
    if (previous) return previous;
    const editors = new Set();
    const subscription = buffer.onDidChangeText((event) => {
      let source = document.editor;
      if (!editors.has(source) || !Budget.editorAvailable(source)) {
        source = null;
        for (const candidate of editors) {
          if (Budget.editorAvailable(candidate)) source ??= candidate;
          else this.releaseEditor(document, candidate);
        }
      }
      if (!source || sync.change === 0) return;
      if (source === document.editor) this.changeDocument(document, event);
      else this.useEditor(document, source, true);
    });
    const watch = { editors, subscription };
    document.bufferWatches.set(buffer, watch);
    return watch;
  }
  useEditor(document, editor, changed = false) {
    if (!Budget.editorAvailable(editor)) return;
    if (document.editor === editor || !document.editors.has(editor) || editor.isDestroyed?.())
      return;
    const source = captureSource(editor);
    const previousBuffer = document.editor.getBuffer();
    const bufferChanged = previousBuffer !== editor.getBuffer();
    const sourceChanged = changed || (bufferChanged && !sameSource(document.source, source));
    const transformed = this.needsDocumentTransform(editor) || !!document.projection;
    document.editor = editor;
    document.source = source;
    if (sourceChanged || transformed) {
      this.session.markDiagnosticDocumentChanged?.(document.uri);
      document.projection = null;
      this.projectedDocuments.delete(document);
      // Ranges from another buffer or projection require a fresh snapshot.
      this.changeDocument(document, { changes: [] }, true);
    }
    if (!bufferChanged) return;
    this.retireBufferDiagnostics(document, previousBuffer);
    if (!sourceChanged && !transformed) this.session.scheduleDiagnostics(document, 0);
  }
  retireBufferDiagnostics(document, buffer) {
    // Equal text can keep its wire version, but the retired buffer's report
    // cannot satisfy an "unchanged" response for the replacement buffer.
    document.diagnosticAbortController?.abort();
    document.diagnosticResultIds?.clear();
    delete document.diagnosticResultId;
    this.session.retirePendingBufferDiagnostics?.(document);
    return this.session.manager.retireBufferDiagnostics?.(this.session, document, buffer);
  }
  editorForUri(document, uri) {
    if (!uri || !document.editors) return document.editor;
    const key = C.uriKey(uri);
    const matches = (editor) =>
      !editor.isDestroyed?.() && C.uriKey(this.session.manager.uriForEditor(editor)) === key;
    if (matches(document.editor)) return document.editor;
    return [...document.editors.keys()].find(matches) ?? document.editor;
  }
  releaseEditor(document, editor) {
    const subscriptions = document.editors?.get(editor);
    if (!subscriptions) return;
    subscriptions.dispose();
    document.subscriptions.remove(subscriptions);
    document.editors.delete(editor);
    if (!document.editors.size) {
      this.closeDocument(document.uri, document);
      return;
    }
    if (document.editor === editor) {
      const replacement = [...document.editors.keys()].find((item) => Budget.editorAvailable(item));
      if (replacement) this.useEditor(document, replacement);
      else this.closeDocument(document.uri, document);
    }
  }
  async waitForDocumentSync(document, signal) {
    signal?.throwIfAborted();
    const synchronized = (async () => {
      await document.openPromise;
      while (this.isCurrentDocument(document)) {
        while (document.syncPromise) await document.syncPromise;
        if (document.projection?.isCurrent() !== false) break;
        this.queueProjectionRefresh(document);
      }
    })();
    return waitWithSignal(synchronized, signal);
  }
  queueProjectionRefresh(document) {
    if (document.syncPromise) return;
    // A grammar or query generation can invalidate a projection without a
    // text edit. Refresh mappings before requests; only changed wire text
    // needs a new LSP version and a full document update.
    const pending = (async () => {
      const version = document.version;
      const previous = document.wireProjection;
      if (!(await this.prepareDocumentProjection(document)) || !this.isCurrentDocument(document))
        return;
      if (version !== document.version) return;
      if (previous?.text === document.projection?.text)
        document.wireProjection = document.projection;
      else {
        document.version++;
        this.session.markDiagnosticDocumentChanged?.(document.uri);
        document.pendingProjectionChanges = null;
        document.changePending = true;
      }
    })().finally(() => {
      if (document.syncPromise !== pending) return;
      document.syncPromise = null;
      if (document.changePending && this.isCurrentDocument(document))
        this.queueDocumentChanges(document);
    });
    document.syncPromise = pending;
  }
  detachEditor(editor) {
    // Notebook cell documents are owned by the notebook module; routing one
    // through closeDocument would emit a protocol-violating textDocument/didClose.
    for (const document of [...this.items.values()])
      if (!document.notebook) this.releaseEditor(document, editor);
  }
  closeDocument(uri, expected) {
    const doc = this.items.get(C.uriKey(uri));
    if (!doc || (expected && doc !== expected)) return;
    if (doc.notebook) return this.releaseNotebookCell(uri);
    doc.syncAbortController?.abort();
    doc.projection = null;
    doc.wireProjection = null;
    doc.pendingProjectionChanges = null;
    doc.source = null;
    this.projectedDocuments.delete(doc);
    doc.subscriptions.dispose();
    doc.editors?.clear();
    const key = C.uriKey(doc.uri);
    clearTimeout(this.session.diagnosticTimers.get(key));
    this.session.diagnosticTimers.delete(key);
    // Dynamic pull providers are not reflected in ServerCapabilities. Clear
    // their last report on close just as we do for a static provider, while
    // deliberately bypassing the feature switch: a hidden stored report must
    // not survive the document that owned it.
    const retiredDiagnostics = this.retireBufferDiagnostics(doc, doc.editor?.getBuffer?.());
    if (!retiredDiagnostics && this.session.supports("textDocument/diagnostic", doc.editor, null)) {
      this.session.clearDiagnosticReportsForUri(doc.uri);
      this.session.manager.publishDiagnostics(
        this.session,
        {
          uri: doc.uri,
          version: doc.version,
          diagnostics: [],
        },
        true,
      );
    }
    this.items.delete(C.uriKey(uri));
    this.session.markDiagnosticDocumentChanged?.(uri);
    // Closed under the spelling it was opened with, whoever asked for it.
    if (doc.wireOpen)
      this.session.notify("textDocument/didClose", { textDocument: { uri: doc.uri } });
    if (!this.items.size && this.session.state === "running")
      this.session.manager.didCloseDocument(this.session);
  }
  // NotebookDocuments owns cell notifications; adopting a cell only retains
  // its session, projection and diagnostics. The version always follows the
  // counter the notebook stamped on the wire.
  adoptNotebookCell({ record, cellId, editor, uri }) {
    if (this.disposed || this.session.state !== "running") return;
    const key = C.uriKey(uri);
    const existing = this.items.get(key);
    if (existing) {
      // Adopted before etch built the cell's editor; the arrival still counts.
      if (existing.notebook === record && editor) existing.editor = editor;
      return;
    }
    const document = {
      editor,
      uri,
      notebook: record,
      cellId,
      subscriptions: new CompositeDisposable(),
      get version() {
        return record.cellVersion(cellId);
      },
    };
    this.items.set(key, document);
    this.session.markDiagnosticDocumentChanged?.(uri);
  }
  releaseNotebookCell(uri) {
    const key = C.uriKey(uri);
    const document = this.items.get(key);
    if (!document?.notebook) return;
    document.syncAbortController?.abort();
    document.projection = null;
    this.projectedDocuments.delete(document);
    document.subscriptions.dispose();
    clearTimeout(this.session.diagnosticTimers.get(key));
    this.session.diagnosticTimers.delete(key);
    // Unconditionally, unlike closeDocument's pull-only clear: a push server
    // never clears a closing cell on its own, and a stale diagnostic against a
    // cell that no longer exists has no editor left to correct it.
    this.session.clearDiagnosticReportsForUri(document.uri);
    this.session.manager.publishDiagnostics(
      this.session,
      { uri: document.uri, diagnostics: [] },
      true,
    );
    this.items.delete(key);
    if (!this.items.size && this.session.state === "running")
      this.session.manager.didCloseDocument(this.session);
  }
  async openTemporaryDocument(item, callback, { signal } = {}) {
    Budget.assertTextBudget(item.text);
    if (this.disposed || this.session.state !== "running")
      throw new Error("Language server is not running");
    const key = this.temporaryDocumentKey(item.uri);
    if (
      this.temporaryDocuments.has(key) ||
      (key === this.items.key(item.uri) && this.items.has(key))
    )
      throw new Error("Temporary language server URI is already open");
    this.temporaryDocumentUris.add(key);
    signal?.throwIfAborted();
    const document = {
      uri: item.uri,
      text: item.text,
      version: 1,
      temporary: true,
      wireOpen: false,
      subscriptions: new CompositeDisposable(),
    };
    this.temporaryDocuments.set(key, document);
    try {
      document.openPromise = this.session.connection.notify("textDocument/didOpen", {
        textDocument: { ...item, version: 1 },
      });
      await document.openPromise;
      document.wireOpen = true;
      signal?.throwIfAborted();
      if (!this.isCurrentDocument(document))
        throw new Error("Temporary language server document is no longer open");
      return await callback(item.uri);
    } finally {
      if (this.temporaryDocuments.get(key) === document) {
        document.subscriptions.dispose();
        this.temporaryDocuments.delete(key);
        if (document.wireOpen && this.session.state === "running")
          await this.session.connection.notify("textDocument/didClose", {
            textDocument: { uri: item.uri },
          });
        if (!this.items.size && this.session.state === "running")
          this.session.manager.didCloseDocument(this.session);
      }
    }
  }
  temporaryDocumentKey(uri) {
    try {
      const parsed = new URL(uri);
      return this.items.key(uri) + parsed.search + parsed.hash;
    } catch {
      return this.items.key(uri);
    }
  }
  async waitForDocumentGrammar(document) {
    while (this.isCurrentDocument(document)) {
      const version = document.version;
      const editor = document.editor;
      let settled;
      try {
        settled = await editor.whenGrammarSettled?.({
          signal: document.syncAbortController.signal,
        });
      } catch (error) {
        if (
          this.isCurrentDocument(document) &&
          (editor !== document.editor || version !== document.version)
        )
          continue;
        throw error;
      }
      if (!this.isCurrentDocument(document)) return false;
      if (editor !== document.editor || version !== document.version) continue;
      if (settled === false) {
        // A failed parse cannot supply a trustworthy projection. Withdraw the
        // document so the next request can reopen it after grammar recovery.
        this.closeDocument(document.uri);
        return false;
      }
      if (document.version === version) return true;
    }
    return false;
  }
  changeDocument(document, event, full = false) {
    if (!this.isCurrentDocument(document)) {
      if (document.editor && !Budget.editorAvailable(document.editor))
        this.closeDocument(document.uri, document);
      return;
    }
    if (document.notebook) return;
    this.session.markDiagnosticDocumentChanged?.(document.uri);
    if (event.changes.length > MAX_INCREMENTAL_CHANGES) full = true;
    // Keep the source available for alias handoff even if this editor closes.
    // A native snapshot shares the buffer's immutable tree and copies no text.
    document.source = captureSource(document.editor);
    const sync = this.textDocumentSyncOptions().change;
    if (sync === 0) return;
    document.version++;
    // A queued replacement owns the wire until the new source is written.
    // Subsequent edits must join it so their ranges use the right baseline.
    if (
      full ||
      !document.wireOpen ||
      document.syncPromise ||
      this.needsDocumentTransform(document.editor) ||
      document.projection
    ) {
      if (full) document.pendingProjectionChanges = null;
      else if (sync === 2 && document.wireOpen) queueIncrementalChanges(document, event.changes);
      document.changePending = true;
      this.queueDocumentChanges(document);
      return;
    }
    const contentChanges =
      sync === 1 ? [{ text: this.documentText(document) }] : incrementalChanges(event.changes);
    this.session.notify("textDocument/didChange", {
      textDocument: { uri: document.uri, version: document.version },
      contentChanges,
    });
    this.session.scheduleDiagnostics(document);
    this.session.scheduleWorkspaceDiagnostics();
  }
  // Replacements and grammar-backed transforms share a synchronization task.
  // Original ranges remain incremental across consecutive source snapshots or
  // identity projections. A transition or transformed snapshot needs full text.
  queueDocumentChanges(document) {
    if (document.syncPromise) return;
    const owner = document.editor;
    const pending = this.synchronizeDocumentChanges(document)
      .catch((error) => {
        if (document.editor === owner) document.changePending = false;
        if (error.code === "IDE_DOCUMENT_SIZE_LIMIT") return;
        this.session.manager.log(this.session, `Unable to synchronize document: ${error.message}`);
      })
      .finally(() => {
        if (document.syncPromise !== pending) return;
        document.projectionReady = null;
        document.syncPromise = null;
        if (document.changePending && this.isCurrentDocument(document))
          this.queueDocumentChanges(document);
      });
    document.syncPromise = pending;
  }
  async synchronizeDocumentChanges(document) {
    await document.openPromise;
    while (document.changePending && this.isCurrentDocument(document)) {
      // Local consumers can join this read without waiting for the subsequent
      // write. RPCs still wait for the full syncPromise, including didChange.
      document.projectionReady = this.prepareDocumentProjection(document);
      if (!(await document.projectionReady)) {
        document.changePending = false;
        return;
      }
      const version = document.version;
      const projection = document.projection;
      const wireProjection = document.wireProjection;
      const unapplied = document.pendingProjectionChanges?.batches || [];
      document.pendingProjectionChanges = null;
      const wireUsesOriginalText =
        (!wireProjection && !projection && !this.session.adapter.transformDocumentText) ||
        (Projections.usesOriginalText(wireProjection) && Projections.usesOriginalText(projection));
      const useOriginalRanges =
        this.textDocumentSyncOptions().change === 2 &&
        wireUsesOriginalText &&
        unapplied.length > 0 &&
        unapplied.length === version - document.wireSourceVersion &&
        unapplied.every((entry, index) => entry.version === document.wireSourceVersion + index + 1);
      let contentChanges;
      if (useOriginalRanges) {
        contentChanges = unapplied.flatMap((entry) => entry.changes);
        for (const change of contentChanges) change.text = change.text.toString();
      } else {
        contentChanges = [{ text: this.documentText(document) }];
        // A transform may synchronously edit or close its source. Let the new
        // revision keep its pending write and discard this obsolete frame.
        if (document.version !== version) continue;
        if (!this.isCurrentDocument(document)) return;
      }
      document.changePending = false;
      await this.session.connection.notify("textDocument/didChange", {
        textDocument: { uri: document.uri, version },
        contentChanges,
      });
      if (!this.isCurrentDocument(document)) return;
      document.wireProjection = projection;
      document.wireSourceVersion = version;
      this.session.scheduleDiagnostics(document);
      this.session.scheduleWorkspaceDiagnostics();
    }
  }
  async saveDocument(document, sync) {
    if (!this.isCurrentDocument(document) || document.notebook) return;
    const transformed = this.needsDocumentTransform(document.editor) || document.projection;
    if (document.openPending || document.syncPromise || transformed)
      await this.waitForDocumentSync(document);
    if (transformed) {
      if (!(await this.prepareDocumentProjection(document))) return;
    }
    if (!this.isCurrentDocument(document)) return;
    const params = { textDocument: { uri: document.uri } };
    if (sync.includeText) {
      params.text = this.documentText(document);
      if (!this.isCurrentDocument(document)) return;
    }
    this.session.notify("textDocument/didSave", params);
  }
  dispose() {
    this.disposed = true;
    let failure;
    for (const document of [...this.items.values(), ...this.temporaryDocuments.values()]) {
      try {
        document.syncAbortController?.abort();
        document.subscriptions.dispose();
        document.editors?.clear();
      } catch (error) {
        failure ||= error;
      }
    }
    this.items.clear();
    this.temporaryDocuments.clear();
    this.temporaryDocumentUris.clear();
    this.projectedDocuments.clear();
    this.temporaryDocumentQueue = null;
    if (failure) throw failure;
  }
};
