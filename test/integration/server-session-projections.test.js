const { it, mock } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const C = require("../../lib/protocol/converters");
const { useServerFixture, receivedMessages } = require("../../spec/helpers/server-fixture");

const fixture = useServerFixture();

it("transforms synchronized text and switches incremental servers to full changes", async () => {
  const filePath = path.join(fixture.tempDir, "transformed.js");
  fs.writeFileSync(filePath, "visible secret\n");
  const session = await fixture.startSession(
    { capabilities: { textDocumentSync: 2 } },
    { transformDocumentText: (text) => text.replaceAll("secret", "hidden") },
  );
  const editor = await lumine.workspace.open(filePath);
  await session.openEditor(editor);
  editor.setText("changed secret\n");
  await session.request("textDocument/completion", {
    textDocument: { uri: C.pathToUri(filePath) },
    position: { line: 0, character: 0 },
  });

  const received = await receivedMessages(session);
  const didOpen = received.find((message) => message.method === "textDocument/didOpen");
  const didChange = received.find((message) => message.method === "textDocument/didChange");
  assert.equal(didOpen.params.textDocument.text, "visible hidden\n");
  assert.deepEqual(didChange.params.contentChanges, [{ text: "changed hidden\n" }]);
});

it("waits for grammar settlement before opening a transformed document", async () => {
  const filePath = path.join(fixture.tempDir, "waiting.js");
  fs.writeFileSync(filePath, "visible secret\n");
  const session = await fixture.startSession(
    { capabilities: { textDocumentSync: 2 } },
    { transformDocumentText: (text) => text.replaceAll("secret", "hidden") },
  );
  const editor = await lumine.workspace.open(filePath);
  const { promise: grammar, resolve: settle } = Promise.withResolvers();
  mock.method(editor, "whenGrammarSettled", () => grammar);
  const opening = session.openEditor(editor);

  assert.equal(
    (await receivedMessages(session)).some(({ method }) => method === "textDocument/didOpen"),
    false,
  );
  settle(true);
  await opening;
  const opened = (await receivedMessages(session)).find(
    ({ method }) => method === "textDocument/didOpen",
  );
  assert.equal(opened.params.textDocument.text, "visible hidden\n");
});

it("withdraws a failed initial projection and can reopen after grammar recovery", async () => {
  const filePath = path.join(fixture.tempDir, "failed-projection.js");
  fs.writeFileSync(filePath, "visible secret\n");
  const session = await fixture.startSession(
    { capabilities: { textDocumentSync: 2 } },
    { transformDocumentText: (text) => text.replaceAll("secret", "hidden") },
  );
  const editor = await lumine.workspace.open(filePath);
  mock.method(editor, "whenGrammarSettled", async () => false);
  await session.openEditor(editor);
  const uri = C.pathToUri(filePath);
  const params = { textDocument: { uri }, position: { line: 0, character: 0 } };
  await assert.rejects(session.request("textDocument/completion", params), {
    message: "Language server document is closed",
  });
  assert.equal(
    (await receivedMessages(session)).some(({ method }) => method === "textDocument/didOpen"),
    false,
  );
  assert.equal(session.documents.has(C.uriKey(uri)), false);
  editor.whenGrammarSettled.mock.mockImplementation(async () => true);
  await session.openEditor(editor);
  await session.request("textDocument/completion", params);
  assert.equal(session.documents.has(C.uriKey(uri)), true);
});

it("does not query a stale projection after grammar settlement fails during editing", async () => {
  const filePath = path.join(fixture.tempDir, "failed-change-projection.js");
  fs.writeFileSync(filePath, "visible secret\n");
  const session = await fixture.startSession(
    { capabilities: { textDocumentSync: 2 } },
    { transformDocumentText: (text) => text.replaceAll("secret", "hidden") },
  );
  const editor = await lumine.workspace.open(filePath);
  await session.openEditor(editor);
  mock.method(editor, "whenGrammarSettled", async () => false);
  const uri = C.pathToUri(filePath);
  editor.setText("latest secret\n");
  await assert.rejects(
    session.request("textDocument/completion", {
      textDocument: { uri },
      position: { line: 0, character: 0 },
    }),
    { message: "Language server document is closed" },
  );
  const received = await receivedMessages(session);
  assert.equal(
    received.some(({ method }) => method === "textDocument/didChange"),
    false,
  );
  assert.equal(
    received.some(({ method }) => method === "textDocument/completion"),
    false,
  );
  assert.equal(
    received.some(({ method }) => method === "textDocument/didClose"),
    true,
  );
});

it("cancels a waiting request without cancelling the document's shared synchronization", async () => {
  const filePath = path.join(fixture.tempDir, "cancelled-projection.js");
  fs.writeFileSync(filePath, "visible secret\n");
  const session = await fixture.startSession(
    { capabilities: { textDocumentSync: 2 } },
    { transformDocumentText: (text) => text.replaceAll("secret", "hidden") },
  );
  const editor = await lumine.workspace.open(filePath);
  const { promise: grammar, resolve: settle } = Promise.withResolvers();
  mock.method(editor, "whenGrammarSettled", () => grammar);
  const opening = session.openEditor(editor);
  const uri = C.pathToUri(filePath);
  const controller = new AbortController();
  const params = { textDocument: { uri }, position: { line: 0, character: 0 } };
  const request = session.request("textDocument/completion", params, {
    signal: controller.signal,
  });
  const rejected = assert.rejects(request);
  controller.abort();
  await rejected;
  assert.equal(session.documents.get(C.uriKey(uri)).syncAbortController.signal.aborted, false);
  assert.equal(
    (await receivedMessages(session)).some(({ method }) => method === "textDocument/completion"),
    false,
  );
  settle(true);
  await opening;
  await session.request("textDocument/completion", params);
  assert.equal(
    (await receivedMessages(session)).filter(({ method }) => method === "textDocument/completion")
      .length,
    1,
  );
});

it("combines edits during parsing and synchronizes them before a document request", async () => {
  const filePath = path.join(fixture.tempDir, "queued.js");
  fs.writeFileSync(filePath, "visible secret\n");
  const session = await fixture.startSession(
    { capabilities: { textDocumentSync: 2 }, responses: { "textDocument/completion": [] } },
    { transformDocumentText: (text) => text.replaceAll("secret", "hidden") },
  );
  const editor = await lumine.workspace.open(filePath);
  await session.openEditor(editor);
  const { promise: grammar, resolve: settle } = Promise.withResolvers();
  mock.method(editor, "whenGrammarSettled", () => grammar);
  editor.setText("first secret\n");
  editor.setText("latest secret\n");
  const completion = session.request("textDocument/completion", {
    textDocument: { uri: C.pathToUri(filePath) },
    position: { line: 0, character: 0 },
  });
  const before = await receivedMessages(session);
  assert.equal(
    before.some(({ method }) => method === "textDocument/didChange"),
    false,
  );
  assert.equal(
    before.some(({ method }) => method === "textDocument/completion"),
    false,
  );
  settle(true);
  await completion;

  const received = await receivedMessages(session);
  const changes = received.filter(({ method }) => method === "textDocument/didChange");
  assert.equal(changes.length, 1);
  assert.equal(changes[0].params.textDocument.version, 3);
  assert.deepEqual(changes[0].params.contentChanges, [{ text: "latest hidden\n" }]);
  const methods = received.map(({ method }) => method);
  assert.ok(methods.indexOf("textDocument/didChange") < methods.indexOf("textDocument/completion"));
});

it("abandons a queued projection and request when its document closes", async () => {
  const filePath = path.join(fixture.tempDir, "closed-projection.js");
  fs.writeFileSync(filePath, "visible secret\n");
  const session = await fixture.startSession(
    { capabilities: { textDocumentSync: 2 } },
    { transformDocumentText: (text) => text.replaceAll("secret", "hidden") },
  );
  const editor = await lumine.workspace.open(filePath);
  await session.openEditor(editor);
  const { promise: grammar, resolve: settle } = Promise.withResolvers();
  mock.method(editor, "whenGrammarSettled", () => grammar);
  editor.setText("latest secret\n");
  const completion = session.request("textDocument/completion", {
    textDocument: { uri: C.pathToUri(filePath) },
    position: { line: 0, character: 0 },
  });
  const uri = C.pathToUri(filePath);
  const synchronization = session.documents.get(C.uriKey(uri)).syncPromise;
  session.closeDocument(uri);
  settle(true);
  await synchronization;
  await assert.rejects(completion, { message: "Language server document is closed" });

  const received = await receivedMessages(session);
  assert.equal(
    received.some(({ method }) => method === "textDocument/didChange"),
    false,
  );
  assert.equal(
    received.some(({ method }) => method === "textDocument/completion"),
    false,
  );
  assert.equal(
    received.some(({ method }) => method === "textDocument/didClose"),
    true,
  );
});

it("does not wait for a grammar when the adapter synchronizes unchanged text", async () => {
  const filePath = path.join(fixture.tempDir, "plain.js");
  fs.writeFileSync(filePath, "plain\n");
  const session = await fixture.startSession({ capabilities: { textDocumentSync: 2 } });
  const editor = await lumine.workspace.open(filePath);
  const whenGrammarSettledResult = new Promise(() => {});
  mock.method(editor, "whenGrammarSettled", () => whenGrammarSettledResult);
  await session.openEditor(editor);
  editor.setText("changed\n");
  assert.equal(editor.whenGrammarSettled.mock.callCount(), 0);
  assert.equal(
    (await receivedMessages(session)).some(({ method }) => method === "textDocument/didChange"),
    true,
  );
});

it("restores transformed text before applying a server workspace edit", async () => {
  const filePath = path.join(fixture.tempDir, "restored.js");
  fs.writeFileSync(filePath, "original\n");
  const session = await fixture.startSession(
    {},
    { restoreDocumentText: (text) => text.replaceAll("hidden", "secret") },
  );
  const editor = await lumine.workspace.open(filePath);
  await fixture.manager.applyWorkspaceEdit(
    {
      changes: {
        [require("url").pathToFileURL(filePath).href]: [
          {
            range: {
              start: { line: 0, character: 0 },
              end: { line: 0, character: 8 },
            },
            newText: "hidden",
          },
        ],
      },
    },
    "Restore transformed text",
    session,
  );
  assert.equal(editor.getText(), "secret\n");
});
