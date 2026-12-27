const { it, mock } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const C = require("../../lib/protocol/converters");
const { publishSession } = require("../../spec/helpers/session-fixtures");
const { useServerFixture, receivedMessages } = require("../../spec/helpers/server-fixture");
const {
  installFileOperationsExecutor,
  installFilePlan,
} = require("../../spec/helpers/file-operations-executor");

const fixture = useServerFixture();

it("maps a text target through a preceding directory rename", async () => {
  installFileOperationsExecutor(fixture.manager);
  const sourceDirectory = path.join(fixture.tempDir, "source-directory");
  const targetDirectory = path.join(fixture.tempDir, "target-directory");
  const sourceFile = path.join(sourceDirectory, "nested", "file.txt");
  const targetFile = path.join(targetDirectory, "nested", "file.txt");
  fs.mkdirSync(path.dirname(sourceFile), { recursive: true });
  fs.writeFileSync(sourceFile, "before");
  // Arm the containing project before opening its file so the shared root
  // watcher covers descendants without Windows handles inside the moved tree.
  lumine.project.setPaths([fixture.tempDir]);
  await lumine.project.getWatcherPromise(fixture.tempDir);
  const editor = await lumine.workspace.open(sourceFile);
  await editor.getBuffer().getFileWatchStartPromise();
  mock.method(lumine.window, "confirm", async () => 0);

  const result = await fixture.manager.applyWorkspaceEditDetailed({
    documentChanges: [
      {
        kind: "rename",
        oldUri: C.pathToUri(sourceDirectory),
        newUri: C.pathToUri(targetDirectory),
      },
      {
        textDocument: { uri: C.pathToUri(targetFile), version: null },
        edits: [
          {
            range: { start: { line: 0, character: 0 }, end: { line: 0, character: 6 } },
            newText: "after",
          },
        ],
      },
    ],
  });

  assert.deepEqual(result, { applied: true });
  assert.equal(editor.getPath(), targetFile);
  assert.equal(editor.getText(), "after");
  assert.deepEqual(
    lumine.workspace.getTextEditors().filter((candidate) => candidate.getPath() === targetFile),
    [editor],
  );
});

it("validates a versioned rename target against its open source document", async () => {
  installFileOperationsExecutor(fixture.manager);
  const source = path.join(fixture.tempDir, "versioned-source.txt");
  const target = path.join(fixture.tempDir, "versioned-target.txt");
  fs.writeFileSync(source, "before");
  const editor = await lumine.workspace.open(source);
  fixture.manager.watchEditor(editor);
  const sourceUri = C.pathToUri(source);
  const targetUri = C.pathToUri(target);
  const document = { editor, uri: sourceUri, version: 7 };
  const session = { documents: new Map([[C.uriKey(sourceUri), document]]) };
  mock.method(lumine.window, "confirm", async () => 0);

  const result = await fixture.manager.applyWorkspaceEditDetailed(
    {
      documentChanges: [
        { kind: "rename", oldUri: sourceUri, newUri: targetUri },
        {
          textDocument: { uri: targetUri, version: 7 },
          edits: [
            {
              range: { start: { line: 0, character: 0 }, end: { line: 0, character: 6 } },
              newText: "after",
            },
          ],
        },
      ],
    },
    undefined,
    session,
  );

  assert.deepEqual(result, { applied: true });
  assert.equal(editor.getPath(), target);
  assert.equal(editor.getText(), "after");
});

it("reattaches a renamed document before sending its following text change", async () => {
  const session = await fixture.startSession({
    capabilities: {
      textDocumentSync: 2,
      workspace: {
        fileOperations: {
          didRename: { filters: [{ scheme: "file", pattern: { glob: "**/*" } }] },
        },
      },
    },
  });
  const source = path.join(fixture.tempDir, "wire-source.txt");
  const target = path.join(fixture.tempDir, "wire-target.txt");
  fs.writeFileSync(source, "before");
  const editor = await lumine.workspace.open(source);
  await session.openEditor(editor);
  publishSession(fixture.manager, session);
  mock.method(fixture.manager, "attachEditor", (candidate) => session.openEditor(candidate));
  fixture.manager.watchEditor(editor);
  installFileOperationsExecutor(fixture.manager);
  mock.method(lumine.window, "confirm", async () => 0);
  const sourceUri = C.pathToUri(source);
  const targetUri = C.pathToUri(target);

  const result = await fixture.manager.applyWorkspaceEditDetailed(
    {
      documentChanges: [
        { kind: "rename", oldUri: sourceUri, newUri: targetUri },
        {
          textDocument: { uri: targetUri, version: 1 },
          edits: [
            {
              range: { start: { line: 0, character: 0 }, end: { line: 0, character: 6 } },
              newText: "after",
            },
          ],
        },
      ],
    },
    undefined,
    session,
  );
  const protocol = (await receivedMessages(session))
    .filter((message) =>
      [
        "workspace/didRenameFiles",
        "textDocument/didClose",
        "textDocument/didOpen",
        "textDocument/didChange",
      ].includes(message.method),
    )
    .slice(-4);

  assert.deepEqual(result, { applied: true });
  assert.deepEqual(
    protocol.map(({ method }) => method),
    [
      "workspace/didRenameFiles",
      "textDocument/didClose",
      "textDocument/didOpen",
      "textDocument/didChange",
    ],
  );
  assert.deepEqual(protocol[0].params.files, [{ oldUri: sourceUri, newUri: targetUri }]);
  assert.equal(protocol[1].params.textDocument.uri, sourceUri);
  assert.equal(protocol[2].params.textDocument.uri, targetUri);
  assert.equal(protocol[3].params.textDocument.uri, targetUri);
});

it("carries a version guard across a rename into another session", async () => {
  const sourceSession = await fixture.startSession(
    { capabilities: { textDocumentSync: 2 } },
    { id: "same-language" },
  );
  const competingSession = await fixture.startSession(
    { capabilities: { textDocumentSync: 2 } },
    { id: "other-language" },
  );
  const targetSession = await fixture.startSession(
    { capabilities: { textDocumentSync: 2 } },
    { id: "same-language" },
  );
  const source = path.join(fixture.tempDir, "root-a", "cross-root.txt");
  const target = path.join(fixture.tempDir, "root-b", "cross-root.txt");
  fs.mkdirSync(path.dirname(source), { recursive: true });
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(source, "before");
  const editor = await lumine.workspace.open(source);
  await sourceSession.openEditor(editor);
  publishSession(fixture.manager, sourceSession, path.dirname(source));
  publishSession(fixture.manager, competingSession, path.dirname(target));
  publishSession(fixture.manager, targetSession, path.dirname(target));
  mock.method(fixture.manager, "attachEditor", async (candidate) => {
    await Promise.all([
      competingSession.openEditor(candidate),
      targetSession.openEditor(candidate),
    ]);
    [...competingSession.documents.values()].find(
      (document) => document.editor === candidate,
    ).version = 9;
  });
  fixture.manager.watchEditor(editor);
  installFileOperationsExecutor(fixture.manager);
  mock.method(lumine.window, "confirm", async () => 0);
  const sourceUri = C.pathToUri(source);
  const targetUri = C.pathToUri(target);

  const result = await fixture.manager.applyWorkspaceEditDetailed(
    {
      documentChanges: [
        { kind: "rename", oldUri: sourceUri, newUri: targetUri },
        {
          textDocument: { uri: targetUri, version: 1 },
          edits: [
            {
              range: { start: { line: 0, character: 0 }, end: { line: 0, character: 6 } },
              newText: "after",
            },
          ],
        },
      ],
    },
    undefined,
    sourceSession,
  );
  const sourceChanges = (await receivedMessages(sourceSession)).filter(
    ({ method }) => method === "textDocument/didChange",
  );
  const targetChanges = (await receivedMessages(targetSession)).filter(
    ({ method }) => method === "textDocument/didChange",
  );

  assert.deepEqual(result, { applied: true });
  assert.deepEqual(sourceChanges, []);
  assert.equal(targetChanges.at(-1).params.textDocument.uri, targetUri);
});

it("rejects text for a missing path after a skipped delete", async () => {
  const missing = path.join(fixture.tempDir, "already-missing.txt");
  const plan = {
    describe: () => [{ status: "skip" }],
    executeNext: mock.fn(),
    dispose: mock.fn(),
  };
  installFilePlan(fixture.manager, plan);

  const result = await fixture.manager.applyWorkspaceEditDetailed({
    documentChanges: [
      {
        kind: "delete",
        uri: C.pathToUri(missing),
        options: { ignoreIfNotExists: true },
      },
      {
        textDocument: { uri: C.pathToUri(missing), version: null },
        edits: [
          {
            range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
            newText: "must not be created",
          },
        ],
      },
    ],
  });

  assert.equal(result.applied, false);
  assert.ok(result.failureReason.includes("will no longer exist"));
  assert.equal(result.failedChange, 1);
  assert.equal(plan.executeNext.mock.callCount(), 0);
  assert.equal(fs.existsSync(missing), false);
  assert.equal(
    lumine.workspace.getTextEditors().some((editor) => editor.getPath() === missing),
    false,
  );
});

it("refuses to overwrite a path that already has an open buffer", async () => {
  const executor = installFileOperationsExecutor(fixture.manager);
  const source = path.join(fixture.tempDir, "overwrite-source.txt");
  const target = path.join(fixture.tempDir, "overwrite-target.txt");
  fs.writeFileSync(source, "source");
  fs.writeFileSync(target, "target");
  await lumine.workspace.open(target);

  const result = await fixture.manager.applyWorkspaceEditDetailed({
    documentChanges: [
      {
        kind: "rename",
        oldUri: C.pathToUri(source),
        newUri: C.pathToUri(target),
        options: { overwrite: true },
      },
    ],
  });

  assert.equal(result.applied, false);
  assert.ok(result.failureReason.includes("while it is open in the workspace"));
  assert.equal(result.failedChange, 0);
  assert.equal(executor.plans[0].executeNext.mock.callCount(), 0);
  assert.equal(fs.readFileSync(source, "utf8"), "source");
  assert.equal(fs.readFileSync(target, "utf8"), "target");
});

it("refuses a new resource target already held by an unsaved buffer", async () => {
  const executor = installFileOperationsExecutor(fixture.manager);
  const source = path.join(fixture.tempDir, "unsaved-target-source.txt");
  const target = path.join(fixture.tempDir, "unsaved-target.txt");
  fs.writeFileSync(source, "source");
  await lumine.workspace.open(target);

  const createResult = await fixture.manager.applyWorkspaceEditDetailed({
    documentChanges: [{ kind: "create", uri: C.pathToUri(target) }],
  });
  const renameResult = await fixture.manager.applyWorkspaceEditDetailed({
    documentChanges: [{ kind: "rename", oldUri: C.pathToUri(source), newUri: C.pathToUri(target) }],
  });

  assert.equal(createResult.failedChange, 0);
  assert.equal(renameResult.failedChange, 0);
  assert.ok(createResult.failureReason.includes("while it is open in the workspace"));
  assert.ok(renameResult.failureReason.includes("while it is open in the workspace"));
  assert.equal(
    executor.plans.every((plan) => plan.executeNext.mock.callCount() === 0),
    true,
  );
  assert.equal(fs.existsSync(target), false);
  assert.equal(fs.readFileSync(source, "utf8"), "source");
});

it("retargets a confirmed rename without exposing the executor's private path", async () => {
  const source = path.join(fixture.tempDir, "private-rename-source.txt");
  const target = path.join(fixture.tempDir, "private-rename-target.txt");
  const recovery = path.join(fixture.tempDir, ".lumine-move-private");
  fs.writeFileSync(source, "source");
  const editor = await lumine.workspace.open(source);
  fixture.manager.watchEditor(editor);
  const reattach = mock.method(fixture.manager, "reattachEditor");
  const plan = {
    describe: () => [{ status: "apply" }],
    executeNext: mock.fn(async () => {
      fs.renameSync(source, recovery);
      fs.renameSync(recovery, target);
      return {
        status: "applied",
        effects: [{ kind: "rename", oldPath: source, newPath: target, isDirectory: false }],
      };
    }),
    dispose() {},
  };
  installFilePlan(fixture.manager, plan);
  mock.method(lumine.window, "confirm", async () => 0);

  assert.equal(
    await fixture.manager.applyWorkspaceEdit({
      documentChanges: [
        { kind: "rename", oldUri: C.pathToUri(source), newUri: C.pathToUri(target) },
      ],
    }),
    true,
  );
  assert.equal(editor.getPath(), target);
  assert.equal(reattach.mock.callCount(), 1);
});

it("keeps an open editor's logical path after executor-private deletion", async () => {
  const source = path.join(fixture.tempDir, "private-delete-source.txt");
  const recovery = path.join(fixture.tempDir, ".lumine-delete-private");
  fs.writeFileSync(source, "source");
  const editor = await lumine.workspace.open(source);
  fixture.manager.watchEditor(editor);
  const reattach = mock.method(fixture.manager, "reattachEditor");
  const plan = {
    describe: () => [{ status: "apply" }],
    executeNext: mock.fn(async () => {
      fs.renameSync(source, recovery);
      fs.rmSync(recovery);
      return {
        status: "applied",
        effects: [{ kind: "delete", path: source, isDirectory: false }],
      };
    }),
    dispose() {},
  };
  installFilePlan(fixture.manager, plan);
  mock.method(lumine.window, "confirm", async () => 0);

  assert.equal(
    await fixture.manager.applyWorkspaceEdit({
      documentChanges: [{ kind: "delete", uri: C.pathToUri(source) }],
    }),
    true,
  );
  assert.equal(editor.getPath(), source);
  assert.equal(reattach.mock.callCount(), 0);
});

it("keeps an editor path after a private move rolls back without effects", async () => {
  const source = path.join(fixture.tempDir, "rolled-back-source.txt");
  const recovery = path.join(fixture.tempDir, ".lumine-move-rolled-back");
  const target = `${source}.new`;
  fs.writeFileSync(source, "source");
  const editor = await lumine.workspace.open(source);
  fixture.manager.watchEditor(editor);
  const reattach = mock.method(fixture.manager, "reattachEditor");
  const plan = {
    describe: () => [{ status: "apply" }],
    executeNext: mock.fn(async () => {
      fs.renameSync(source, recovery);
      fs.renameSync(recovery, source);
      return { status: "failed", reason: "copy failed and rolled back", effects: [] };
    }),
    dispose() {},
  };
  installFilePlan(fixture.manager, plan);
  mock.method(lumine.window, "confirm", async () => 0);

  let completeMove;
  const beginMove = lumine.workspace.beginFileMove.bind(lumine.workspace);
  mock.method(lumine.workspace, "beginFileMove", (...args) => {
    const transaction = beginMove(...args);
    completeMove = mock.method(transaction, "complete");
    return transaction;
  });

  const result = await fixture.manager.applyWorkspaceEditDetailed({
    documentChanges: [{ kind: "rename", oldUri: C.pathToUri(source), newUri: C.pathToUri(target) }],
  });

  assert.equal(completeMove.mock.callCount(), 1);
  const completionErrors = await completeMove.mock.calls.at(-1).result.then(
    () => [],
    (error) =>
      Array.from(error.errors || [error])
        .slice(0, 4)
        .map((failure) => ({
          message: failure.message?.slice(0, 1024),
          errors: Array.from(failure.errors || [])
            .slice(0, 4)
            .map(({ name, message, code }) => ({
              name,
              message: message?.slice(0, 1024),
              code,
            })),
        })),
  );
  assert.deepEqual(completionErrors, []);
  assert.equal(result.applied, false);
  assert.equal(result.failedChange, 0);
  assert.equal(result.failureReason, "copy failed and rolled back");
  assert.equal(editor.getPath(), source);
  assert.equal(reattach.mock.callCount(), 0);
  assert.equal(plan.executeNext.mock.callCount(), 1);
  assert.equal(fs.readFileSync(source, "utf8"), "source");
  assert.equal(fs.existsSync(recovery), false);
  assert.equal(fs.existsSync(target), false);
});
