const { describe, beforeEach, mock, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const LanguageServerManager = require("../../lib/language-server-manager");
const SessionDocuments = require("../../lib/session/session-documents");

describe("language server attachment across None", () => {
  let editor, manager, documents, session, adapter, grammar;
  const uri = "file:///none-attachment/source.test";

  beforeEach(async () => {
    const pack = await lumine.packages.activatePackage("language-text");
    await pack.resourceLoadPromise;
    editor = lumine.workspace.buildTextEditor();
    editor.setText("example");
    grammar = editor.getGrammar();
    mock.method(editor, "whenGrammarSettled", async () => true);
    adapter = { id: "test", grammarScopes: [grammar.scopeName] };
    manager = new LanguageServerManager();
    manager.adapters.set(adapter.id, adapter);
    manager._workspaceDocuments = { uriForEditor: () => uri, bindingFor: () => null };
    session = {
      adapter,
      state: "running",
      ready: Promise.resolve(),
      capabilities: { textDocumentSync: 2 },
      diagnosticTimers: new Map(),
      connection: { notify: mock.fn(async () => {}) },
      manager,
      supports: () => false,
      scheduleDiagnostics() {},
      scheduleWorkspaceDiagnostics() {},
      clearDiagnosticReportsForUri() {},
      notify(method, params) {
        return this.connection.notify(method, params);
      },
    };
    documents = new SessionDocuments(session);
    session.documents = documents.items;
    session.openEditor = (item) => documents.openEditor(item);
    session.detachEditor = (item) => documents.detachEditor(item);
    mock.method(manager, "rootForEditor", () => "/project");
    mock.method(manager, "ensureSession", async () => session);
    mock.method(manager, "sessionForRoute", () => session);
    const allSessionsResult = [session];
    mock.method(manager, "allSessions", () => allSessionsResult);
    mock.method(manager, "withdrawSelectionDiagnostics", () => {});
    mock.method(manager, "didCloseDocument", () => {});
    mock.method(manager, "forget", () => {});
    mock.method(manager, "stopSession", async () => {});
    mock.method(manager, "reportStartFailure", () => {});
    mock.method(manager, "attachEditor", (item) =>
      item.getGrammar() === lumine.grammars.nullGrammar
        ? Promise.resolve()
        : manager.attachAdapter(adapter, item),
    );
    manager.watchEditor(editor);
  });

  afterEach(() => {
    for (const subscription of manager.editorSubscriptions.values()) subscription.dispose();
    documents.dispose();
    manager.subscriptions.dispose();
    editor.destroy();
  });

  it("does not stop a resumed session when its old projection is cancelled", async () => {
    const projecting = Promise.withResolvers();
    const projection = Promise.withResolvers();
    adapter.getDocumentProjection = mock.fn(() => ({ text: "fresh", isCurrent: () => true }));
    adapter.getDocumentProjection.mock.mockImplementationOnce((_editor, { signal }) => {
      projecting.resolve(signal);
      return projection.promise;
    });
    const previous = manager.attachAdapter(adapter, editor);
    const signal = await projecting.promise;
    assert.equal(adapter.getDocumentProjection.mock.callCount(), 1);
    editor.setGrammar(lumine.grammars.nullGrammar);
    editor.setGrammar(grammar);
    assert.equal(signal.aborted, true);
    await previous;
    await manager.attachEditor.mock.calls.at(-1).result;
    const current = documents.items.get(uri);
    assert.equal(current.projection.text, "fresh");
    projection.resolve({ text: "obsolete", isCurrent: () => true });
    await documents.waitForDocumentSync(current);
    assert.equal(documents.items.get(uri), current);
    assert.equal(manager.forget.mock.callCount(), 0);
    assert.equal(manager.stopSession.mock.callCount(), 0);
    assert.equal(manager.reportStartFailure.mock.callCount(), 0);
    assert.equal(current.projection.text, "fresh");
    assert.equal(
      globalThis
        .callArgs(session.connection.notify)
        .filter(([method]) => method === "textDocument/didOpen").length,
      1,
    );
  });

  it("does not discover roots or start a server for an initial None attachment", async () => {
    editor.setGrammar(lumine.grammars.nullGrammar);
    manager.rootForEditor.mock.resetCalls();
    manager.ensureSession.mock.resetCalls();
    await manager.attachAdapter(adapter, editor);
    assert.equal(manager.rootForEditor.mock.callCount(), 0);
    assert.equal(manager.ensureSession.mock.callCount(), 0);
    assert.equal(session.connection.notify.mock.callCount(), 0);
  });

  it("retires a readiness request on None even if the same grammar returns before startup", async () => {
    const startup = Promise.withResolvers();
    session.ready = startup.promise;
    mock.method(manager, "sessionsForEditor", (item) =>
      item.getGrammar() === lumine.grammars.nullGrammar ? [] : [session],
    );
    const previous = manager.activeSessionsForEditor(editor);
    editor.setGrammar(lumine.grammars.nullGrammar);
    editor.setGrammar(grammar);
    const resumed = manager.activeSessionsForEditor(editor);

    // Cancellation must release the first caller while startup is still blocked.
    assert.deepEqual(await previous, []);
    assert.equal(session.connection.notify.mock.callCount(), 0);
    startup.resolve();
    assert.deepEqual(await resumed, [session]);
    await manager.attachEditor.mock.calls.at(-1).result;
    assert.equal(
      globalThis
        .callArgs(session.connection.notify)
        .filter(([method]) => method === "textDocument/didOpen").length,
      1,
    );
  });
});
