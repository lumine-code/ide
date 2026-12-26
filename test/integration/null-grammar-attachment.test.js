const { describe, beforeEach, mock, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const LanguageServerManager = require("../../lib/language-server-manager");
const SessionDocuments = require("../../lib/session-documents");

describe("language server attachment across None", () => {
  let editor, manager, documents, session, adapter, grammar;
  const uri = "file:///none-attachment/source.test";
  const settle = async () => {
    for (let index = 0; index < 40; index++) await Promise.resolve();
  };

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
    let finishPrevious;
    adapter.getDocumentProjection = mock.fn(
      (
        (values) => () =>
          values.shift()
      )([
        new Promise((resolve) => (finishPrevious = resolve)),
        {
          text: "fresh",
          isCurrent: () => true,
        },
      ]),
    );
    const previous = manager.attachAdapter(adapter, editor);
    await settle();
    assert.equal(adapter.getDocumentProjection.mock.callCount(), 1);
    editor.setGrammar(lumine.grammars.nullGrammar);
    editor.setGrammar(grammar);
    await settle();
    await previous;
    finishPrevious({ text: "obsolete", isCurrent: () => true });
    await settle();
    assert.equal(manager.forget.mock.callCount(), 0);
    assert.equal(manager.stopSession.mock.callCount(), 0);
    assert.equal(manager.reportStartFailure.mock.callCount(), 0);
    assert.equal([...documents.items.values()][0].projection.text, "fresh");
    assert.equal(
      session.connection.notify.mock.calls
        .map((call) => call.arguments)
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
    let finishStartup;
    session.ready = new Promise((resolve) => (finishStartup = resolve));
    mock.method(manager, "sessionsForEditor", (item) =>
      item.getGrammar() === lumine.grammars.nullGrammar ? [] : [session],
    );
    let previousSettled = false;
    const previous = manager.activeSessionsForEditor(editor).then((sessions) => {
      previousSettled = true;
      return sessions;
    });
    editor.setGrammar(lumine.grammars.nullGrammar);
    editor.setGrammar(grammar);
    const resumed = manager.activeSessionsForEditor(editor);
    await settle();
    assert.equal(previousSettled, true);
    finishStartup();
    assert.deepEqual(await previous, []);
    assert.deepEqual(await resumed, [session]);
    assert.equal(
      session.connection.notify.mock.calls
        .map((call) => call.arguments)
        .filter(([method]) => method === "textDocument/didOpen").length,
      1,
    );
  });
});
