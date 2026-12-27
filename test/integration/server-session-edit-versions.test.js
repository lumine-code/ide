const { it, mock } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const C = require("../../lib/protocol/converters");
const { useServerFixture } = require("../../spec/helpers/server-fixture");
const {
  installFileOperationsExecutor,
  installFilePlan,
} = require("../../spec/helpers/file-operations-executor");

const fixture = useServerFixture();

it("stops a prepared edit if the file operation service disappears", async () => {
  installFileOperationsExecutor(fixture.manager);
  const source = path.join(fixture.tempDir, "service-source.js");
  const target = path.join(fixture.tempDir, "service-target.js");
  fs.writeFileSync(source, "source\n");
  mock.method(lumine.window, "confirm", async () => {
    fixture.manager.setFileOperationsExecutor(null);
    return 0;
  });

  const result = await fixture.manager.applyWorkspaceEditDetailed({
    documentChanges: [{ kind: "rename", oldUri: C.pathToUri(source), newUri: C.pathToUri(target) }],
  });

  assert.deepEqual(result, {
    applied: false,
    failureReason: "File operation service became unavailable.",
    failedChange: 0,
  });
  assert.equal(fs.existsSync(source), true);
  assert.equal(fs.existsSync(target), false);
});

it("rechecks a versioned text step after an awaited file operation", async () => {
  const { promise: executing, resolve: markExecuting } = Promise.withResolvers();
  const { promise: gate, resolve: releaseExecution } = Promise.withResolvers();
  const plan = {
    describe: () => [{ status: "apply" }],
    executeNext: mock.fn(async () => {
      markExecuting();
      await gate;
      return { status: "skipped", effects: [] };
    }),
    dispose: mock.fn(),
  };
  installFilePlan(fixture.manager, plan);
  const filePath = path.join(fixture.tempDir, "version-during-resource.js");
  fs.writeFileSync(filePath, "current\n");
  const editor = await lumine.workspace.open(filePath);
  const uri = C.pathToUri(filePath);
  const document = { editor, uri, version: 1 };
  const session = { documents: new Map([[C.uriKey(uri), document]]) };

  const applying = fixture.manager.applyWorkspaceEditDetailed(
    {
      documentChanges: [
        { kind: "create", uri: C.pathToUri(path.join(fixture.tempDir, "unrelated.js")) },
        {
          textDocument: { uri, version: 1 },
          edits: [
            {
              range: { start: { line: 0, character: 0 }, end: { line: 0, character: 7 } },
              newText: "stale",
            },
          ],
        },
      ],
    },
    undefined,
    session,
  );
  await executing;
  document.version = 2;
  releaseExecution();

  assert.deepEqual(await applying, {
    applied: false,
    failureReason: `Refusing a stale workspace edit for '${uri}': document version changed`,
    failedChange: 1,
  });
  assert.equal(editor.getText(), "current\n");
  assert.notEqual(plan.dispose.mock.callCount(), 0);
});

it("reports the stale documentChanges index after confirmation", async () => {
  installFileOperationsExecutor(fixture.manager);
  const filePath = path.join(fixture.tempDir, "version-during-confirm.js");
  const renamedPath = path.join(fixture.tempDir, "renamed-during-confirm.js");
  fs.writeFileSync(filePath, "current\n");
  const editor = await lumine.workspace.open(filePath);
  const uri = C.pathToUri(filePath);
  const document = { editor, uri, version: 1 };
  const session = { documents: new Map([[C.uriKey(uri), document]]) };
  mock.method(lumine.window, "confirm", async () => {
    document.version = 2;
    return 0;
  });

  const result = await fixture.manager.applyWorkspaceEditDetailed(
    {
      documentChanges: [
        {
          textDocument: { uri, version: 1 },
          edits: [],
        },
        { kind: "rename", oldUri: uri, newUri: C.pathToUri(renamedPath) },
      ],
    },
    undefined,
    session,
  );

  assert.deepEqual(result, {
    applied: false,
    failureReason: "A document changed while the workspace edit was waiting.",
    failedChange: 0,
  });
  assert.equal(fs.existsSync(filePath), true);
  assert.equal(fs.existsSync(renamedPath), false);
});

it("detects an edit while the renamed buffer watcher is stabilizing", async () => {
  installFileOperationsExecutor(fixture.manager);
  const source = path.join(fixture.tempDir, "watch-gate-source.txt");
  const target = path.join(fixture.tempDir, "watch-gate-target.txt");
  fs.writeFileSync(source, "before");
  const editor = await lumine.workspace.open(source);
  fixture.manager.watchEditor(editor);
  const sourceUri = C.pathToUri(source);
  const targetUri = C.pathToUri(target);
  const document = { editor, uri: sourceUri, version: 1 };
  const session = { documents: new Map([[C.uriKey(sourceUri), document]]) };
  const { promise: gateEntered, resolve: enterGate } = Promise.withResolvers();
  const { promise: gate, resolve: releaseGate } = Promise.withResolvers();
  mock.method(editor.getBuffer(), "getFileWatchStartPromise", () => {
    enterGate();
    return gate;
  });
  mock.method(lumine.window, "confirm", async () => 0);

  const applying = fixture.manager.applyWorkspaceEditDetailed(
    {
      documentChanges: [
        { kind: "rename", oldUri: sourceUri, newUri: targetUri },
        {
          textDocument: { uri: targetUri, version: 1 },
          edits: [
            {
              range: { start: { line: 0, character: 0 }, end: { line: 0, character: 6 } },
              newText: "server",
            },
          ],
        },
      ],
    },
    undefined,
    session,
  );
  await gateEntered;
  editor.setText("user");
  releaseGate();

  assert.deepEqual(await applying, {
    applied: false,
    failureReason: `Refusing a stale workspace edit for '${targetUri}': document version changed`,
    failedChange: 1,
  });
  assert.equal(editor.getText(), "user");
  assert.equal(editor.getPath(), target);
});

it("rechecks an overwrite target immediately before the resource step", async () => {
  const executor = installFileOperationsExecutor(fixture.manager);
  const target = path.join(fixture.tempDir, "late-open-target.txt");
  const source = path.join(fixture.tempDir, "late-open-source.txt");
  const targetUri = C.pathToUri(target);
  fs.writeFileSync(source, "source");
  mock.method(lumine.window, "confirm", async () => 0);

  const result = await fixture.manager.applyWorkspaceEditDetailed({
    documentChanges: [
      { kind: "create", uri: targetUri },
      {
        textDocument: { uri: targetUri, version: null },
        edits: [
          {
            range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
            newText: "open target",
          },
        ],
      },
      {
        kind: "rename",
        oldUri: C.pathToUri(source),
        newUri: targetUri,
        options: { overwrite: true },
      },
    ],
  });

  assert.equal(result.applied, false);
  assert.ok(result.failureReason.includes("while it is open in the workspace"));
  assert.equal(result.failedChange, 2);
  assert.equal(executor.plans[0].executeNext.mock.callCount(), 1);
  assert.equal(fs.readFileSync(source, "utf8"), "source");
  assert.equal(fs.readFileSync(target, "utf8"), "");
});
