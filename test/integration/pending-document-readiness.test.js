const { describe, beforeEach, mock, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { Point } = require("lumine");
const Manager = require("../../lib/language-server-manager");
const ServerSession = require("../../lib/server-session");
const C = require("../../lib/converters");
const ContextHelpProvider = require("../../lib/context-help-provider");
const ReferencesProvider = require("../../lib/references-provider");
const requestForDocument = require("../../lib/document-request");
const { publishSession } = require("../../spec/helpers/session-fixtures");

const deferred = () => {
  let resolve;
  const promise = new Promise((done) => (resolve = done));
  return { promise, resolve };
};

describe("Pending editor document readiness", () => {
  let manager, session, editor, editors, ready, adapter;
  const root = path.resolve("pending-document-readiness");
  const filePath = path.join(root, "preview.ts");

  beforeEach(async () => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;
    manager = new Manager();
    editors = [];
    editor = buildEditor(filePath);
    ready = deferred();
    adapter = {
      id: "pending-readiness",
      displayName: "Pending Readiness",
      grammarScopes: [editor.getGrammar().scopeName, "source.other"],
      languageId: "typescript",
      languageIdForScope: () => "typescript",
      caseSensitiveFileNames: false,
      resolveServer: async () => null,
    };
    manager.adapters.set(adapter.id, adapter);
    session = new ServerSession(manager, adapter, root, {});
    session.ready = ready.promise;
    session.capabilities = { textDocumentSync: 2 };
    session.connection = { notify: mock.fn(async () => {}) };
    mock.method(session, "scheduleDiagnostics", () => {});
    mock.method(session, "stop", async () => {
      session.documentSync.dispose();
      session.state = "stopped";
    });
    publishSession(manager, session);
    mock.method(manager, "sessionsForEditor", (item) => (item.isDestroyed() ? [] : [session]));
    mock.method(session, "openEditor");
  });

  afterEach(async () => {
    await manager.deactivate();
    for (const item of editors) item.destroy();
  });

  function buildEditor(filename) {
    const item = lumine.workspace.buildTextEditor();
    item.getBuffer().setPath(filename);
    item.setText("const value = 1;\nvalue;");
    editors.push(item);
    return item;
  }

  function finishStartup() {
    session.state = "running";
    ready.resolve();
  }

  it("exposes the ready attachment while a different session is still starting", async () => {
    const slow = deferred();
    const starting = { adapter: { id: "slow" }, state: "starting", ready: slow.promise };
    const result = [starting, session];
    manager.sessionsForEditor.mock.mockImplementation(() => result);
    const controller = new AbortController();
    const [first, second] = manager.sessionsForEditorWhenReady(editor, {
      signal: controller.signal,
    });
    finishStartup();
    assert.equal(await second, session);
    controller.abort();
    assert.equal(await first, null);
    slow.resolve();
  });

  it("releases cancelled provider waits while preserving a live request on the same session", async () => {
    const help = new ContextHelpProvider(manager);
    const references = new ReferencesProvider(manager);
    const hoverController = new AbortController();
    const documentController = new AbortController();
    const liveController = new AbortController();
    const abortReason = new Error("cancelled document request");
    const point = new Point(0, 0);
    const answer = { contents: { kind: "plaintext", value: "ready help" } };
    const retired = new Map();
    const availability = "did-change-document-availability";
    session.capabilities.hoverProvider = true;
    mock.method(session, "request", async () => answer);

    const hover = help
      .getHelp(editor, point, { signal: hoverController.signal })
      .then((result) => retired.set("hover", result));
    const reference = references
      .findReferences(editor, point)
      .then((result) => retired.set("references", result));
    const document = requestForDocument(
      manager,
      editor,
      {
        adapterId: adapter.id,
        method: "workspace/executeCommand",
        signal: documentController.signal,
      },
      () => true,
    ).then(
      (result) => retired.set("document", result),
      (error) => retired.set("document", error),
    );
    const live = help.getHelp(editor, point, { signal: liveController.signal });
    assert.equal(manager.emitter.listenerCountForEventName(availability), 5);

    hoverController.abort();
    references.dispose();
    documentController.abort(abortReason);
    await flushMicrotasks();

    assert.equal(retired.get("hover"), null);
    assert.equal(retired.get("references"), null);
    assert.equal(retired.get("document"), abortReason);
    assert.equal(manager.emitter.listenerCountForEventName(availability), 1);
    assert.equal(session.openEditor.mock.callCount(), 0);

    finishStartup();
    const [result] = await Promise.all([live, hover, reference, document]);

    assert.equal(result.contents.value, "ready help");
    assert.deepEqual(
      session.openEditor.mock.calls.map((call) => call.arguments),
      [[editor]],
    );
    assert.equal(session.connection.notify.mock.callCount(), 1);
    assert.equal(session.connection.notify.mock.calls[0].arguments[0], "textDocument/didOpen");
    assert.deepEqual(
      session.request.mock.calls.map((call) => call.arguments),
      [
        [
          "textDocument/hover",
          {
            textDocument: { uri: manager.uriForEditor(editor) },
            position: { line: 0, character: 0 },
          },
          { signal: liveController.signal },
        ],
      ],
    );
    assert.equal(manager.emitter.listenerCountForEventName(availability), 0);
  });

  it("abandons a closed preview during startup and opens a later preview at the same URI", async () => {
    const request = manager.activeSessionsForEditor(editor);
    editor.destroy();
    finishStartup();

    assert.deepEqual(await request, []);
    assert.equal(session.openEditor.mock.callCount(), 0);
    assert.equal(session.documents.size, 0);

    const replacement = buildEditor(filePath);
    assert.deepEqual(await manager.activeSessionsForEditor(replacement), [session]);
    assert.equal(
      session.documents.get(C.uriKey(manager.uriForEditor(replacement))).editor,
      replacement,
    );
    assert.deepEqual(
      session.connection.notify.mock.calls.map((call) => call.arguments),
      [
        [
          "textDocument/didOpen",
          {
            textDocument: {
              uri: manager.uriForEditor(replacement),
              languageId: "typescript",
              version: 1,
              text: replacement.getText(),
            },
          },
        ],
      ],
    );
  });

  it("does not attach a different URI after startup finishes", async () => {
    const request = manager.activeSessionsForEditor(editor);
    editor.getBuffer().setPath(path.join(root, "other.ts"));
    finishStartup();

    assert.deepEqual(await request, []);
    assert.equal(session.openEditor.mock.callCount(), 0);
    assert.equal(session.documents.size, 0);
  });

  it("does not attach a different grammar after startup finishes", async () => {
    const request = manager.activeSessionsForEditor(editor);
    const getGrammarResult = { scopeName: "source.other" };
    mock.method(editor, "getGrammar", () => getGrammarResult);
    finishStartup();

    assert.deepEqual(await request, []);
    assert.equal(session.openEditor.mock.callCount(), 0);
    assert.equal(session.documents.size, 0);
  });

  it("does not expose an attachment retired while its didOpen write was pending", async () => {
    const write = deferred();
    const writing = deferred();
    session.connection.notify.mock.mockImplementation(() => {
      writing.resolve();
      return write.promise;
    });
    finishStartup();
    const request = manager.activeSessionsForEditor(editor);
    await writing.promise;
    editor.destroy();
    write.resolve();

    assert.deepEqual(await request, []);
    assert.equal(session.documents.size, 0);
  });

  it("does not expose an alias whose distinct buffer lost source ownership while opening", async () => {
    const alias = buildEditor(path.join(root, "Preview.ts"));
    const first = manager.activeSessionsForEditor(editor);
    const second = manager.activeSessionsForEditor(alias);
    finishStartup();

    assert.deepEqual(await first, []);
    assert.deepEqual(await second, [session]);
    assert.equal(session.documents.size, 1);
    assert.equal(session.documents.values().next().value.editor, alias);
  });
});
