const { describe, it, beforeEach, mock, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const path = require("node:path");
const DocumentMap = require("../../lib/documents/document-map");
const ServerSession = require("../../lib/server-session");
const C = require("../../lib/protocol/converters");

describe("server document file identities", () => {
  const lower = C.pathToUri(path.resolve("document-identities", "source.ts"));
  const upper = C.pathToUri(path.resolve("document-identities", "Source.ts"));

  it("preserves file case unless the server explicitly ignores it", () => {
    for (const setting of [undefined, true]) {
      const map = new DocumentMap(setting, [[lower, "source"]]);
      assert.equal(map.get(upper), undefined);
    }
    const map = new DocumentMap(false, [[lower, "source"]]);
    assert.equal(map.get(upper), "source");
    assert.equal(map.has(C.uriKey(upper)), true);
    map.set(C.uriKey(upper), "replacement");
    assert.equal(map.size, 1);
    assert.equal(map.get(lower), "replacement");
    assert.equal(map.delete(upper), true);
    assert.equal(map.size, 0);
  });

  it("keeps untitled and notebook cell identities case-sensitive", () => {
    const map = new DocumentMap(false);
    const notebook = path.resolve("document-identities", "Notebook.ipynb");
    const cell = C.cellUri(notebook, "Cell");
    map.set("untitled:Source.ts", "untitled");
    map.set(cell, "cell");
    assert.equal(map.get("untitled:source.ts"), undefined);
    assert.equal(map.get(C.cellUri(notebook, "cell")), undefined);
    assert.equal(map.get(C.cellUri(notebook.toLowerCase(), "Cell")), undefined);
    assert.equal(map.get(cell), "cell");
  });
  it("resolves escaped cell URIs across both raw and normalized document lookups", () => {
    const map = new DocumentMap(false);
    const file = path.resolve("document-identities", "notes%20 #1.ipynb");
    const one = C.cellUri(file, "v%23");
    const two = C.cellUri(file, "v#");
    map.set(one, 1);
    map.set(C.uriKey(two), 2);
    assert.equal(map.get(C.uriKey(one)), 1);
    assert.equal(map.get(two), 2);
    const changes = map.observeIdentityChanges();
    map.delete(C.uriKey(one));
    assert.ok(changes.hasChanged(one));
    assert.ok(!changes.hasChanged(two));
    changes.dispose();
    assert.equal(map.size, 1);
    assert.equal(map.get(two), 2);
  });
});

describe("shared language-server document ownership", () => {
  let session, editors, first, second;
  const root = path.resolve("document-ownership");

  beforeEach(async () => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;
    editors = [];
    first = buildEditor("source.ts");
    second = buildEditor("Source.ts");
    const manager = {
      uriForEditor: (editor) => C.pathToUri(editor.getPath()),
      workspaceDocuments: { bindingFor: () => null },
      publishDiagnostics() {},
      didCloseDocument() {},
      dynamicOptions: () => null,
      dynamicSupport: () => false,
      log() {},
    };
    session = new ServerSession(manager, { caseSensitiveFileNames: false }, root, {});
    session.state = "running";
    session.capabilities = { textDocumentSync: 2 };
    const result = [];
    session.connection = {
      notify: mock.fn(async () => {}),
      request: mock.fn(async () => result),
    };
    mock.method(session, "scheduleDiagnostics", () => {});
    mock.method(session, "scheduleWorkspaceDiagnostics", () => {});
    mock.method(session, "requestWithProgress", (method, params) =>
      session.connection.request(method, params),
    );
  });

  afterEach(() => {
    session.documentSync.dispose();
    for (const editor of editors) editor.destroy();
  });

  function buildEditor(filename, buffer) {
    const editor = lumine.workspace.buildTextEditor(buffer ? { buffer } : {});
    if (!buffer) {
      editor.getBuffer().setPath(path.join(root, filename));
      editor.setText("const value = 1;\nvalue;");
    }
    editors.push(editor);
    return editor;
  }
  const uriFor = (editor) => C.pathToUri(editor.getPath());
  const messages = (method) =>
    globalThis.callArgs(session.connection.notify).filter(([name]) => name === method);
  const references = (editor, extra = {}) =>
    session.request(
      "textDocument/references",
      { textDocument: { uri: uriFor(editor) }, position: { line: 1, character: 1 } },
      extra,
    );

  for (const index of [0, 1]) {
    it(`keeps aliases open when owner ${index + 1} closes first`, async () => {
      await session.openEditor(first);
      await session.openEditor(second);
      assert.equal(session.documents.size, 1);
      assert.equal(messages("textDocument/didOpen").length, 1);
      const pair = [first, second];
      const survivor = pair[1 - index];
      pair[index].destroy();
      assert.equal(messages("textDocument/didClose").length, 0);
      survivor.setText("const value = 2;\nvalue;");
      await references(survivor);
      assert.equal(messages("textDocument/didChange").length, 1);
      assert.ok(
        session.connection.request.mock.calls.some((call) =>
          isDeepStrictEqual(call.arguments, [
            "textDocument/references",
            {
              textDocument: { uri: uriFor(first) },
              position: { line: 1, character: 1 },
            },
          ]),
        ),
      );
      survivor.destroy();
      assert.equal(session.documents.size, 0);
      assert.deepEqual(messages("textDocument/didClose"), [
        ["textDocument/didClose", { textDocument: { uri: uriFor(first) } }],
      ]);
    });
  }

  it("synchronizes a requesting alias's distinct buffer and preserves the caller parameters", async () => {
    await session.openEditor(first);
    second.setText("const value = 2;\nvalue;\nvalue;");
    await session.openEditor(second);
    assert.deepEqual(messages("textDocument/didChange").at(-1)[1].contentChanges, [
      { text: second.getText() },
    ]);
    await session.openEditor(first);
    await references(second);
    assert.deepEqual(messages("textDocument/didChange").at(-1)[1].contentChanges, [
      { text: second.getText() },
    ]);
    const params = { textDocument: { uri: uriFor(second) }, position: { line: 1, character: 1 } };
    await session.request("textDocument/references", params);
    assert.equal(params.textDocument.uri, uriFor(second));
    assert.equal(
      session.connection.request.mock.calls.at(-1).arguments[1].textDocument.uri,
      uriFor(first),
    );
    const snapshot = session.documentSync.requestDocumentSnapshots().get(uriFor(second));
    assert.equal(snapshot.uri, uriFor(first));
    assert.equal(snapshot.text, second.getText());
  });

  it("sends one change per shared-buffer edit and transfers ownership to the surviving split", async () => {
    const split = buildEditor("ignored", first.getBuffer());
    await session.openEditor(first);
    await session.openEditor(split);
    first.setText("changed");
    assert.equal(messages("textDocument/didChange").length, 1);
    split.destroy();
    assert.equal(messages("textDocument/didClose").length, 0);
    first.setText("changed again");
    assert.equal(messages("textDocument/didChange").length, 2);
    assert.equal(session.documents.get(uriFor(first)).editor, first);
    first.destroy();
    assert.equal(messages("textDocument/didClose").length, 1);
  });

  it("refuses a temporary document that aliases an already open file", async () => {
    await session.openEditor(first);
    await assert.rejects(
      session.documentSync.withTemporaryDocument(
        { uri: uriFor(second), text: "temporary", languageId: "typescript" },
        async () => "unreachable",
      ),
      { message: "Temporary language server URI is already open" },
    );
    assert.equal(messages("textDocument/didOpen").length, 1);
    assert.equal(messages("textDocument/didClose").length, 0);
  });

  it("rebuilds the projection after its opening owner closes during grammar readiness", async () => {
    const grammar = Promise.withResolvers();
    mock.method(first, "whenGrammarSettled", () => grammar.promise);
    session.adapter.getDocumentProjection = (editor) => ({
      text: editor.getText(),
      editor,
      isCurrent: () => !editor.isDestroyed(),
    });
    const opening = session.openEditor(first);
    const joining = session.openEditor(second);
    first.destroy();
    grammar.resolve(false);
    await Promise.all([opening, joining]);

    const document = session.documents.get(uriFor(second));
    assert.equal(document.editor, second);
    assert.equal(document.projection.editor, second);
    assert.equal(messages("textDocument/didOpen").length, 1);
    assert.equal(messages("textDocument/didClose").length, 0);
  });

  it("orders a save after the alias's full source replacement", async () => {
    session.capabilities.textDocumentSync = {
      openClose: true,
      change: 2,
      save: { includeText: true },
    };
    await session.openEditor(first);
    await session.openEditor(second);
    await session.openEditor(first);
    second.setText("const alias = 2;");
    const document = session.documents.get(uriFor(second));
    await session.documentSync.saveDocument(document, { includeText: true });
    const methods = globalThis.callArgs(session.connection.notify).map(([method]) => method);
    assert.deepEqual(methods, [
      "textDocument/didOpen",
      "textDocument/didChange",
      "textDocument/didSave",
    ]);
    assert.equal(messages("textDocument/didSave")[0][1].text, second.getText());
  });

  it("abandons a lookup whose distinct-buffer source changes during synchronization", async () => {
    await session.openEditor(first);
    await session.openEditor(second);
    const request = references(first);
    const abandoned = assert.rejects(
      request,
      (actualError) =>
        actualError != null && isDeepStrictEqual(actualError.code, "PROJECTION_STALE"),
    );
    second.setText("const other = 1;\nother;");
    await abandoned;
    assert.equal(session.connection.request.mock.callCount(), 0);
  });

  it("abandons an in-flight lookup when a different alias becomes the source", async () => {
    await session.openEditor(first);
    await session.openEditor(second);
    const reply = Promise.withResolvers();
    const started = Promise.withResolvers();
    session.connection.request.mock.mockImplementation(() => {
      started.resolve();
      return reply.promise;
    });
    const request = references(first);
    const abandoned = assert.rejects(
      request,
      (actualError) =>
        actualError != null && isDeepStrictEqual(actualError.code, "PROJECTION_STALE"),
    );
    await started.promise;
    second.setText("const other = 1;\nother;");
    reply.resolve([]);
    await abandoned;
  });
});
