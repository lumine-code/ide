const { describe, it, mock } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const C = require("../../lib/protocol/converters");
const SymbolProvider = require("../../lib/providers/symbol-provider");
const { publishSession } = require("../../spec/helpers/session-fixtures");
const { useServerFixture, receivedMessages } = require("../../spec/helpers/server-fixture");

const fixture = useServerFixture();

it("synchronizes documents incrementally and closes them on detach", async () => {
  const filePath = path.join(fixture.tempDir, "example.js");
  fs.writeFileSync(filePath, "const one = 1;\n");
  const session = await fixture.startSession({ capabilities: { textDocumentSync: 2 } });
  const editor = await lumine.workspace.open(filePath);
  await session.openEditor(editor);
  editor.setTextInBufferRange(
    [
      [0, 6],
      [0, 9],
    ],
    "two",
  );
  session.detachEditor(editor);
  const received = await receivedMessages(session);
  const didOpen = received.find((message) => message.method === "textDocument/didOpen");
  assert.equal(didOpen.params.textDocument.version, 1);
  assert.equal(didOpen.params.textDocument.text, "const one = 1;\n");
  const didChange = received.find((message) => message.method === "textDocument/didChange");
  assert.equal(didChange.params.textDocument.version, 2);
  assert.deepEqual(didChange.params.contentChanges[0].range, {
    start: { line: 0, character: 6 },
    end: { line: 0, character: 9 },
  });
  assert.equal(didChange.params.contentChanges[0].text, "two");
  assert.equal(
    received.some((message) => message.method === "textDocument/didClose"),
    true,
  );
});

it("sends didOpen before a restored editor's first document-symbol request", async () => {
  const filePath = path.join(fixture.tempDir, "restored.js");
  fs.writeFileSync(filePath, "const restored = true;\n");
  const result = [
    {
      name: "restored",
      kind: 13,
      range: { start: { line: 0, character: 0 }, end: { line: 0, character: 22 } },
      selectionRange: { start: { line: 0, character: 6 }, end: { line: 0, character: 14 } },
    },
  ];
  const session = await fixture.startSession({
    capabilities: { documentSymbolProvider: true },
    responses: { "textDocument/documentSymbol": result },
  });
  session.ready = Promise.resolve();
  const editor = await lumine.workspace.open(filePath);
  session.adapter.grammarScopes = [editor.getGrammar().scopeName];
  fixture.manager.adapters.set(session.adapter.id, session.adapter);
  const rootPath = fixture.manager.rootForPath(filePath, session.adapter);
  publishSession(fixture.manager, session, rootPath);
  const provider = new SymbolProvider(fixture.manager);

  const symbols = await provider.getDocumentSymbols(editor, {
    sourceId: `ide:${session.adapter.id}`,
    signal: new AbortController().signal,
  });
  const received = await receivedMessages(session);
  const methods = received.map(({ method }) => method);

  assert.deepEqual(
    symbols.map(({ name }) => name),
    ["restored"],
  );
  assert.ok(
    methods.indexOf("textDocument/didOpen") < methods.indexOf("textDocument/documentSymbol"),
  );
  provider.destroy();
});

it("sends batched incremental changes in an order that reconstructs the document", async () => {
  const filePath = path.join(fixture.tempDir, "batched.js");
  const original = "one\nmiddle\nlast\n";
  fs.writeFileSync(filePath, original);
  const session = await fixture.startSession({ capabilities: { textDocumentSync: 2 } });
  const editor = await lumine.workspace.open(filePath);
  await session.openEditor(editor);

  // An external reload is applied as one transaction with multiple hunks.
  // The first hunk shifts the coordinates of the second one by a whole row.
  editor.transact(() => {
    editor.setTextInBufferRange(
      [
        [0, 3],
        [0, 3],
      ],
      "\ninserted",
    );
    editor.setTextInBufferRange(
      [
        [3, 0],
        [3, 4],
      ],
      "finished",
    );
  });

  const received = await receivedMessages(session);
  const didChange = received.find((message) => message.method === "textDocument/didChange");
  assert.equal(didChange.params.contentChanges.length, 2);

  // LSP servers apply contentChanges one after another. Replaying the wire
  // representation must therefore produce exactly the text in the editor.
  const mirror = await lumine.workspace.buildTextEditor();
  mirror.setText(original);
  for (const change of didChange.params.contentChanges) {
    const { start, end } = change.range;
    mirror.setTextInBufferRange(
      [
        [start.line, start.character],
        [end.line, end.character],
      ],
      change.text,
    );
  }
  assert.equal(mirror.getText(), editor.getText());
  mirror.destroy();
});

it("sends full text when the server wants full sync", async () => {
  const filePath = path.join(fixture.tempDir, "full.js");
  fs.writeFileSync(filePath, "start\n");
  const session = await fixture.startSession({ capabilities: { textDocumentSync: 1 } });
  const editor = await lumine.workspace.open(filePath);
  await session.openEditor(editor);
  editor.setText("replaced\n");
  const received = await receivedMessages(session);
  const didChange = received.find((message) => message.method === "textDocument/didChange");
  assert.deepEqual(didChange.params.contentChanges, [{ text: "replaced\n" }]);
});

it("sends no document notifications when the server opts out of synchronization", async () => {
  const filePath = path.join(fixture.tempDir, "unsynced.js");
  fs.writeFileSync(filePath, "start\n");
  const session = await fixture.startSession({
    capabilities: { textDocumentSync: { openClose: false, change: 0, save: false } },
  });
  const editor = await lumine.workspace.open(filePath);

  await session.openEditor(editor);
  editor.setText("changed\n");
  await editor.save();
  session.detachEditor(editor);

  const methods = (await receivedMessages(session)).map(({ method }) => method);
  assert.ok(!methods.includes("textDocument/didOpen"));
  assert.ok(!methods.includes("textDocument/didChange"));
  assert.ok(!methods.includes("textDocument/didSave"));
  assert.ok(!methods.includes("textDocument/didClose"));
});

it("honors granular open, change, close and save options", async () => {
  const filePath = path.join(fixture.tempDir, "granular.js");
  fs.writeFileSync(filePath, "start\n");
  const session = await fixture.startSession({
    capabilities: {
      textDocumentSync: { openClose: true, change: 2, save: { includeText: false } },
    },
  });
  const editor = await lumine.workspace.open(filePath);

  await session.openEditor(editor);
  editor.setText("changed\n");
  await editor.save();
  session.detachEditor(editor);

  const received = await receivedMessages(session);
  assert.equal(
    received.some(({ method }) => method === "textDocument/didOpen"),
    true,
  );
  assert.equal(
    received.some(({ method }) => method === "textDocument/didChange"),
    true,
  );
  const save = received.find(({ method }) => method === "textDocument/didSave");
  assert.deepEqual(save.params, { textDocument: { uri: C.pathToUri(filePath) } });
  assert.equal(
    received.some(({ method }) => method === "textDocument/didClose"),
    true,
  );
});

it("includes transformed text on save only when the server requests it", async () => {
  const filePath = path.join(fixture.tempDir, "save-text.js");
  fs.writeFileSync(filePath, "secret\n");
  const session = await fixture.startSession(
    {
      capabilities: {
        textDocumentSync: { openClose: true, change: 2, save: { includeText: true } },
      },
    },
    { transformDocumentText: (text) => text.replaceAll("secret", "hidden") },
  );
  const editor = await lumine.workspace.open(filePath);

  await session.openEditor(editor);
  await editor.save();
  const save = await globalThis.conditionPromise(
    async () =>
      (await receivedMessages(session)).find(({ method }) => method === "textDocument/didSave"),
    "transformed document save",
  );
  assert.equal(save.params.text, "hidden\n");
});

it("sends one didSave notification for a buffer shared by two editors", async () => {
  const filePath = path.join(fixture.tempDir, "shared-save.js");
  fs.writeFileSync(filePath, "start\n");
  const session = await fixture.startSession({
    capabilities: {
      textDocumentSync: { openClose: true, change: 2, save: { includeText: true } },
    },
  });
  const editor = await lumine.workspace.open(filePath);
  const split = lumine.workspace.buildTextEditor({ buffer: editor.getBuffer() });
  try {
    await session.openEditor(editor);
    await session.openEditor(split);
    editor.setText("changed\n");
    await editor.save();

    const saves = (await receivedMessages(session)).filter(
      ({ method }) => method === "textDocument/didSave",
    );
    assert.deepEqual(
      saves.map(({ params }) => params),
      [{ textDocument: { uri: C.pathToUri(filePath) }, text: "changed\n" }],
    );
  } finally {
    split.destroy();
  }
});

describe("notebook documents", () => {
  it("forwards the notebook lifecycle notifications verbatim", async () => {
    const session = await fixture.startSession();
    const notebook = { uri: "file:///C:/proj/nb.ipynb", notebookType: "jupyter-notebook" };
    const cells = [{ uri: "vscode-notebook-cell:///C:/proj/nb.ipynb#c1", languageId: "python" }];

    session.openNotebook({ ...notebook, version: 1, cells: [] }, cells);
    session.changeNotebook({ uri: notebook.uri, version: 2 }, { cells: { textContent: [] } });
    session.saveNotebook({ uri: notebook.uri });
    session.closeNotebook({ uri: notebook.uri }, [{ uri: cells[0].uri }]);

    const received = await receivedMessages(session);
    const methods = received.map((message) => message.method);
    assert.ok(methods.includes("notebookDocument/didOpen"));
    assert.ok(methods.includes("notebookDocument/didChange"));
    assert.ok(methods.includes("notebookDocument/didSave"));
    assert.ok(methods.includes("notebookDocument/didClose"));
    const open = received.find((message) => message.method === "notebookDocument/didOpen");
    assert.equal(open.params.notebookDocument.notebookType, "jupyter-notebook");
    assert.deepEqual(open.params.cellTextDocuments, cells);
    const change = received.find((message) => message.method === "notebookDocument/didChange");
    assert.equal(change.params.notebookDocument.version, 2);

    await session.stop();
    // After stop the notify is a quiet no-op, never a throw.
    assert.doesNotThrow(() => session.saveNotebook({ uri: notebook.uri }));
  });

  it("adopts a cell as a document without ever opening it as a text document", async () => {
    const session = await fixture.startSession();
    const record = { cellVersion: () => 7 };
    const editor = { getRootScopeDescriptor: () => null };
    const uri = C.cellUri("C:\\proj\\nb.ipynb", "c1");

    session.adoptNotebookCell({ record, cellId: "c1", editor, uri });

    const document = session.documents.get(C.uriKey(uri));
    assert.notEqual(document, undefined);
    assert.equal(document.version, 7);
    const received = await receivedMessages(session);
    assert.equal(
      received.some(
        (message) =>
          message.method === "textDocument/didOpen" &&
          message.params.textDocument.uri.startsWith("vscode-notebook-cell:"),
      ),
      false,
    );

    // detachEditor must not route a notebook cell through textDocument/didClose.
    session.detachEditor(editor);
    assert.equal(session.documents.get(C.uriKey(uri)), document);

    const published = [];
    const subscription = fixture.manager.onDidPublishDiagnostics((params) =>
      published.push(params),
    );
    mock.method(fixture.manager, "didCloseDocument");
    session.releaseNotebookCell(uri);

    assert.equal(session.documents.has(C.uriKey(uri)), false);
    assert.equal(published.length, 1);
    assert.equal(published[0].uri, uri);
    assert.deepEqual(published[0].diagnostics, []);
    globalThis.assertCalledWith(fixture.manager.didCloseDocument, session);
    const received2 = await receivedMessages(session);
    assert.equal(
      received2.some((message) => message.method === "textDocument/didClose"),
      false,
    );
    subscription.dispose();
  });
});
