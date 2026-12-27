const { it, mock } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const C = require("../../lib/protocol/converters");
const { useServerFixture } = require("../../spec/helpers/server-fixture");
const { installFileOperationsExecutor } = require("../../spec/helpers/file-operations-executor");

const fixture = useServerFixture();

it("honors overwrite and ignore options for workspace file operations", async () => {
  const executor = installFileOperationsExecutor(fixture.manager);
  const confirm = mock.method(lumine.window, "confirm", async () => 0);
  const created = path.join(fixture.tempDir, "created.txt");
  fs.writeFileSync(created, "old");
  assert.equal(
    await fixture.manager.applyWorkspaceEdit({
      documentChanges: [
        {
          kind: "create",
          uri: C.pathToUri(created),
          options: { overwrite: true, ignoreIfExists: true },
        },
      ],
    }),
    true,
  );
  assert.equal(fs.readFileSync(created, "utf8"), "");

  const source = path.join(fixture.tempDir, "source.txt");
  const target = path.join(fixture.tempDir, "target.txt");
  fs.writeFileSync(source, "source");
  fs.writeFileSync(target, "target");
  assert.equal(
    await fixture.manager.applyWorkspaceEdit({
      documentChanges: [
        {
          kind: "rename",
          oldUri: C.pathToUri(source),
          newUri: C.pathToUri(target),
          options: { overwrite: true, ignoreIfExists: true },
        },
      ],
    }),
    true,
  );
  assert.equal(fs.existsSync(source), false);
  assert.equal(fs.readFileSync(target, "utf8"), "source");

  const ignored = path.join(fixture.tempDir, "ignored.txt");
  fs.writeFileSync(ignored, "ignored");
  assert.equal(
    await fixture.manager.applyWorkspaceEdit({
      documentChanges: [
        {
          kind: "rename",
          oldUri: C.pathToUri(target),
          newUri: C.pathToUri(ignored),
          options: { ignoreIfExists: true },
        },
      ],
    }),
    true,
  );
  assert.equal(fs.readFileSync(target, "utf8"), "source");
  assert.equal(fs.readFileSync(ignored, "utf8"), "ignored");
  assert.equal(confirm.mock.callCount(), 2);
  assert.ok(confirm.mock.calls[0].arguments[0].detail.includes(created));
  assert.deepEqual(
    globalThis.callArgs(executor.prepare).flatMap(([operations]) => operations),
    [
      {
        kind: "create",
        path: created,
        options: { overwrite: true, ignoreIfExists: true },
      },
      {
        kind: "rename",
        oldPath: source,
        newPath: target,
        options: { overwrite: true, ignoreIfExists: true },
      },
      {
        kind: "rename",
        oldPath: target,
        newPath: ignored,
        options: { ignoreIfExists: true },
      },
    ],
  );
});

it("deletes an empty directory without requiring recursive deletion", async () => {
  installFileOperationsExecutor(fixture.manager);
  const directory = path.join(fixture.tempDir, "empty-directory");
  fs.mkdirSync(directory);
  mock.method(lumine.window, "confirm", async () => 0);

  const result = await fixture.manager.applyWorkspaceEditDetailed({
    documentChanges: [{ kind: "delete", uri: C.pathToUri(directory) }],
  });

  assert.deepEqual(result, { applied: true });
  assert.equal(fs.existsSync(directory), false);
});

it("applies text edits after creating their target", async () => {
  installFileOperationsExecutor(fixture.manager);
  const filePath = path.join(fixture.tempDir, "created-and-edited.txt");
  const uri = C.pathToUri(filePath);
  const applied = await fixture.manager.applyWorkspaceEdit({
    documentChanges: [
      { kind: "create", uri },
      {
        textDocument: { uri, version: null },
        edits: [
          {
            range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
            newText: "created",
          },
        ],
      },
    ],
  });
  const editor = lumine.workspace.getTextEditors().find((item) => item.getPath() === filePath);
  assert.equal(applied, true);
  assert.equal(editor.getText(), "created");
});

it("rejects text for a missing target before a later create", async () => {
  const executor = installFileOperationsExecutor(fixture.manager);
  const filePath = path.join(fixture.tempDir, "edited-before-create.txt");
  const uri = C.pathToUri(filePath);

  const result = await fixture.manager.applyWorkspaceEditDetailed({
    documentChanges: [
      {
        textDocument: { uri, version: null },
        edits: [
          {
            range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
            newText: "must not be staged",
          },
        ],
      },
      { kind: "create", uri },
    ],
  });

  assert.equal(result.applied, false);
  assert.ok(result.failureReason.includes("does not exist"));
  assert.equal(result.failedChange, 0);
  assert.equal(executor.plans[0].executeNext.mock.callCount(), 0);
  assert.equal(fs.existsSync(filePath), false);
  assert.equal(
    lumine.workspace.getTextEditors().some((editor) => editor.getPath() === filePath),
    false,
  );
});

it("opens a rename target only after the source has moved", async () => {
  installFileOperationsExecutor(fixture.manager);
  const source = path.join(fixture.tempDir, "rename-source.txt");
  const target = path.join(fixture.tempDir, "rename-target.txt");
  fs.writeFileSync(source, "source text");
  const targetUri = C.pathToUri(target);
  mock.method(lumine.window, "confirm", async () => 0);
  const applied = await fixture.manager.applyWorkspaceEdit({
    documentChanges: [
      { kind: "rename", oldUri: C.pathToUri(source), newUri: targetUri },
      {
        textDocument: { uri: targetUri, version: null },
        edits: [
          {
            range: { start: { line: 0, character: 0 }, end: { line: 0, character: 6 } },
            newText: "updated",
          },
        ],
      },
    ],
  });
  const editor = lumine.workspace.getTextEditors().find((item) => item.getPath() === target);
  assert.equal(applied, true);
  assert.equal(editor.getText(), "updated text");
});

it("retargets an open buffer after the executor renames its file", async () => {
  installFileOperationsExecutor(fixture.manager);
  const source = path.join(fixture.tempDir, "open-source.txt");
  const target = path.join(fixture.tempDir, "open-target.txt");
  fs.writeFileSync(source, "open text");
  const editor = await lumine.workspace.open(source);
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
  assert.deepEqual(
    lumine.workspace.getTextEditors().filter((item) => item.getPath() === target),
    [editor],
  );
});

it("interleaves prepared resource steps with text edits in documentChanges order", async () => {
  const executor = installFileOperationsExecutor(fixture.manager);
  const created = path.join(fixture.tempDir, "ordered-created.txt");
  const renamed = path.join(fixture.tempDir, "ordered-renamed.txt");
  const createdUri = C.pathToUri(created);
  const renamedUri = C.pathToUri(renamed);
  mock.method(lumine.window, "confirm", async () => 0);

  const applied = await fixture.manager.applyWorkspaceEdit({
    documentChanges: [
      { kind: "create", uri: createdUri },
      {
        textDocument: { uri: createdUri, version: null },
        edits: [
          {
            range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
            newText: "one",
          },
        ],
      },
      { kind: "rename", oldUri: createdUri, newUri: renamedUri },
      {
        textDocument: { uri: renamedUri, version: null },
        edits: [
          {
            range: { start: { line: 0, character: 3 }, end: { line: 0, character: 3 } },
            newText: " two",
          },
        ],
      },
    ],
  });

  const editor = lumine.workspace.getTextEditors().find((item) => item.getPath() === renamed);
  assert.equal(applied, true);
  assert.equal(editor.getText(), "one two");
  assert.deepEqual(
    executor.prepare.mock.calls.at(-1).arguments[0].map(({ kind }) => kind),
    ["create", "rename"],
  );
  assert.notEqual(executor.plans[0].dispose.mock.callCount(), 0);
});
