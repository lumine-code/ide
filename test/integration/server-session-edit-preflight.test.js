const { it, mock } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const C = require("../../lib/protocol/converters");
const { useServerFixture } = require("../../spec/helpers/server-fixture");

const fixture = useServerFixture();

it("refuses a versioned workspace edit after the document changes", async () => {
  const filePath = path.join(fixture.tempDir, "stale-edit.js");
  fs.writeFileSync(filePath, "current\n");
  const editor = await lumine.workspace.open(filePath);
  const uri = C.pathToUri(filePath);
  const session = { documents: new Map([[C.uriKey(uri), { editor, uri, version: 2 }]]) };

  const applied = await fixture.manager.applyWorkspaceEdit(
    {
      documentChanges: [
        {
          textDocument: { uri, version: 1 },
          edits: [
            {
              range: {
                start: { line: 0, character: 0 },
                end: { line: 0, character: 7 },
              },
              newText: "stale",
            },
          ],
        },
      ],
    },
    "Stale edit",
    session,
  );

  assert.equal(applied, false);
  assert.equal(editor.getText(), "current\n");
});

it("preflights every workspace edit before applying the first one", async () => {
  const firstPath = path.join(fixture.tempDir, "first-edit.js");
  const stalePath = path.join(fixture.tempDir, "second-stale.js");
  fs.writeFileSync(firstPath, "first\n");
  fs.writeFileSync(stalePath, "second\n");
  const first = await lumine.workspace.open(firstPath);
  const stale = await lumine.workspace.open(stalePath);
  const firstUri = C.pathToUri(firstPath);
  const staleUri = C.pathToUri(stalePath);
  const session = {
    documents: new Map([
      [C.uriKey(firstUri), { editor: first, uri: firstUri, version: 1 }],
      [C.uriKey(staleUri), { editor: stale, uri: staleUri, version: 2 }],
    ]),
  };

  const applied = await fixture.manager.applyWorkspaceEdit(
    {
      documentChanges: [
        {
          textDocument: { uri: firstUri, version: 1 },
          edits: [
            {
              range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } },
              newText: "changed",
            },
          ],
        },
        {
          textDocument: { uri: staleUri, version: 1 },
          edits: [
            {
              range: { start: { line: 0, character: 0 }, end: { line: 0, character: 6 } },
              newText: "stale",
            },
          ],
        },
      ],
    },
    "Atomic preflight",
    session,
  );

  assert.equal(applied, false);
  assert.equal(first.getText(), "first\n");
  assert.equal(stale.getText(), "second\n");
});

it("reports a workspace edit as failed when its target cannot be resolved", async () => {
  const result = await fixture.manager.applyWorkspaceEditDetailed({
    changes: {
      "untitled:missing": [
        {
          range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
          newText: "lost",
        },
      ],
    },
  });
  assert.equal(result.applied, false);
});

it("omits failedChange for the unordered changes-map form", async () => {
  const result = await fixture.manager.applyWorkspaceEditDetailed({
    changes: {
      "untitled:missing": [
        {
          range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
          newText: "lost",
        },
      ],
    },
  });
  assert.equal(result.applied, false);
  assert.ok(result.failureReason.includes("Cannot resolve workspace edit target"));
  assert.equal(result.failedChange, undefined);
});

it("rejects a mixed edit before touching text when the file executor is unavailable", async () => {
  const filePath = path.join(fixture.tempDir, "untouched.js");
  fs.writeFileSync(filePath, "original\n");
  const editor = await lumine.workspace.open(filePath);
  const uri = C.pathToUri(filePath);
  const created = C.pathToUri(path.join(fixture.tempDir, "created.js"));

  const result = await fixture.manager.applyWorkspaceEditDetailed({
    documentChanges: [
      {
        textDocument: { uri, version: null },
        edits: [
          {
            range: { start: { line: 0, character: 0 }, end: { line: 0, character: 8 } },
            newText: "changed",
          },
        ],
      },
      { kind: "create", uri: created },
    ],
  });

  assert.deepEqual(result, {
    applied: false,
    failureReason: "File operation service is unavailable.",
    failedChange: 1,
  });
  assert.equal(editor.getText(), "original\n");
  assert.equal(fs.existsSync(C.uriToPath(created)), false);
});

it("maps a file preflight failure back to the original documentChanges index", async () => {
  const resourceFailure = {
    status: "failed",
    failedOperation: 1,
    reason: "second resource failed",
  };
  fixture.manager.setFileOperationsExecutor({
    prepare: async () => resourceFailure,
  });
  const textPath = path.join(fixture.tempDir, "index-map.js");
  fs.writeFileSync(textPath, "text\n");

  const result = await fixture.manager.applyWorkspaceEditDetailed({
    documentChanges: [
      { kind: "create", uri: C.pathToUri(path.join(fixture.tempDir, "first.js")) },
      {
        textDocument: { uri: C.pathToUri(textPath), version: null },
        edits: [],
      },
      { kind: "delete", uri: C.pathToUri(path.join(fixture.tempDir, "missing.js")) },
    ],
  });

  assert.deepEqual(result, {
    applied: false,
    failureReason: "second resource failed",
    failedChange: 2,
  });
});

it("disposes a file plan whose opaque description is invalid", async () => {
  const dispose = mock.fn();
  const invalidPlan = {
    status: "ready",
    plan: {
      describe: () => [null],
      executeNext: mock.fn(),
      dispose,
    },
  };
  fixture.manager.setFileOperationsExecutor({
    prepare: async () => invalidPlan,
  });

  const result = await fixture.manager.applyWorkspaceEditDetailed({
    documentChanges: [
      { kind: "create", uri: C.pathToUri(path.join(fixture.tempDir, "invalid-plan.txt")) },
    ],
  });

  assert.deepEqual(result, {
    applied: false,
    failureReason: "File operation service returned an invalid plan description.",
    failedChange: 0,
  });
  assert.notEqual(dispose.mock.callCount(), 0);
});

it("reports an earlier invalid text change before a later resource failure", async () => {
  const resourceFailure = {
    status: "failed",
    failedOperation: 0,
    reason: "later resource failed",
  };
  const prepare = mock.fn(async () => resourceFailure);
  fixture.manager.setFileOperationsExecutor({ prepare });

  const result = await fixture.manager.applyWorkspaceEditDetailed({
    documentChanges: [
      { textDocument: { uri: C.pathToUri(path.join(fixture.tempDir, "invalid.txt")) } },
      { kind: "delete", uri: C.pathToUri(path.join(fixture.tempDir, "missing.txt")) },
    ],
  });

  assert.deepEqual(result, {
    applied: false,
    failureReason: "Invalid TextDocumentEdit",
    failedChange: 0,
  });
  assert.notEqual(prepare.mock.callCount(), 0);
});

it("reports an earlier missing text path before a later resource failure", async () => {
  const missingText = path.join(fixture.tempDir, "missing-before-resource.txt");
  const resourceFailure = {
    status: "failed",
    failedOperation: 0,
    reason: "later resource failed",
  };

  fixture.manager.setFileOperationsExecutor({
    inspect: async () => [{ path: missingText, status: "missing" }],
    prepare: async () => resourceFailure,
  });

  const result = await fixture.manager.applyWorkspaceEditDetailed({
    documentChanges: [
      { textDocument: { uri: C.pathToUri(missingText), version: null }, edits: [] },
      { kind: "delete", uri: C.pathToUri(path.join(fixture.tempDir, "also-missing.txt")) },
    ],
  });

  assert.ok(result.failureReason.includes("does not exist"));
  assert.equal(result.failedChange, 0);
});

for (const [title, createFirst] of [
  ["reports an earlier stale text change before a later resource failure", false],
  ["prevalidates stale text untouched by an earlier resource operation", true],
]) {
  it(title, async () => {
    const filePath = path.join(
      fixture.tempDir,
      createFirst ? "unrelated-stale.txt" : "already-stale.txt",
    );
    fs.writeFileSync(filePath, "stale");
    const editor = await lumine.workspace.open(filePath);
    const uri = C.pathToUri(filePath);
    const document = { editor, uri, version: 2 };
    const session = { documents: new Map([[C.uriKey(uri), document]]) };
    const prepare = mock.fn(async () => ({
      status: "failed",
      failedOperation: createFirst ? 1 : 0,
      reason: createFirst ? "last resource failed" : "later resource failed",
    }));
    fixture.manager.setFileOperationsExecutor({ prepare });
    const documentChanges = [
      { textDocument: { uri, version: 1 }, edits: [] },
      { kind: "delete", uri: C.pathToUri(path.join(fixture.tempDir, "missing.txt")) },
    ];
    if (createFirst)
      documentChanges.unshift({
        kind: "create",
        uri: C.pathToUri(path.join(fixture.tempDir, "created-first.txt")),
      });
    const result = await fixture.manager.applyWorkspaceEditDetailed(
      { documentChanges },
      undefined,
      session,
    );
    assert.deepEqual(result, {
      applied: false,
      failureReason: `Refusing a stale workspace edit for '${uri}': document version changed`,
      failedChange: createFirst ? 1 : 0,
    });
    assert.notEqual(prepare.mock.callCount(), 0);
  });
}
