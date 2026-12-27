const { it, mock } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const C = require("../../lib/protocol/converters");
const { useServerFixture } = require("../../spec/helpers/server-fixture");
const { installFilePlan } = require("../../spec/helpers/file-operations-executor");

const fixture = useServerFixture();

it("publishes durable executor effects to every interested session", async () => {
  const source = path.join(fixture.tempDir, "effect-source.js");
  const target = path.join(fixture.tempDir, "effect-target.js");
  const cleanup = path.join(fixture.tempDir, ".effect-recovery");
  const result = {
    status: "applied",
    effects: [{ kind: "rename", oldPath: source, newPath: target, isDirectory: false }],
    cleanupPaths: [cleanup],
  };
  const plan = {
    describe: () => [{ status: "apply" }],
    executeNext: mock.fn(async () => result),
    dispose() {},
  };
  installFilePlan(fixture.manager, plan);
  const didRename = mock.method(fixture.manager.fileOperations, "didRenameFiles", () => {});
  const warning = mock.method(lumine.notifications, "addWarning", () => {});
  const session = { documents: new Map() };
  mock.method(lumine.window, "confirm", async () => 0);

  assert.equal(
    await fixture.manager.applyWorkspaceEdit(
      {
        documentChanges: [
          { kind: "rename", oldUri: C.pathToUri(source), newUri: C.pathToUri(target) },
        ],
      },
      undefined,
      session,
    ),
    true,
  );
  globalThis.assertCalledWith(didRename, {
    files: [{ oldPath: source, newPath: target, isDirectory: false }],
  });
  globalThis.assertCalledWith(warning, "A file operation left recovery paths", {
    detail: cleanup,
    dismissable: true,
  });
});

it("publishes lifecycle effects once and gates private watcher events", async () => {
  const source = path.join(fixture.tempDir, "lifecycle-source.txt");
  const target = path.join(fixture.tempDir, "lifecycle-target.txt");
  const internal = path.join(fixture.tempDir, ".lifecycle-target.txt.lumine-copy-1-test");
  const external = path.join(fixture.tempDir, "external.txt");
  fs.writeFileSync(source, "source");
  let willListener;
  let didListener;
  const executor = {
    onWillExecuteStep(listener) {
      willListener = listener;
      return { dispose: () => (willListener = null) };
    },
    onDidExecuteStep(listener) {
      didListener = listener;
      return { dispose: () => (didListener = null) };
    },
    async prepare(operations) {
      const plan = {
        describe: () => [{ status: "apply" }],
        async executeNext() {
          const lifecycle = { id: 1, operationIndex: 0, operation: operations[0] };
          willListener(lifecycle);
          fs.renameSync(source, target);
          fixture.manager.fileOperations.routeEvents([
            { action: "created", path: internal },
            { action: "deleted", path: source },
            { action: "updated", path: external },
          ]);
          const result = {
            status: "applied",
            effects: [{ kind: "rename", oldPath: source, newPath: target, isDirectory: false }],
          };
          await didListener({
            ...lifecycle,
            result,
            eventTrace: {
              internalRoots: [{ path: internal, recursive: false }],
              coveredRoots: [
                { path: source, recursive: false },
                { path: target, recursive: false },
              ],
            },
          });
          return result;
        },
        dispose() {},
      };
      return { status: "ready", plan };
    },
  };
  fixture.manager.setFileOperationsExecutor(executor);
  const publish = mock.method(fixture.manager.fileOperations, "publishEffects");
  const watched = mock.method(fixture.manager.fileOperations, "notifyWatchedFiles");
  const deliver = mock.method(fixture.manager.fileOperations, "deliverEvents");
  mock.method(lumine.window, "confirm", async () => 0);

  assert.equal(
    await fixture.manager.applyWorkspaceEdit({
      documentChanges: [
        { kind: "rename", oldUri: C.pathToUri(source), newUri: C.pathToUri(target) },
      ],
    }),
    true,
  );
  assert.equal(publish.mock.callCount(), 1);
  globalThis.assertCalledWith(
    publish,
    [{ kind: "rename", oldPath: source, newPath: target, isDirectory: false }],
    { suppressProjectEvents: false },
  );
  assert.deepEqual(watched.mock.calls[0].arguments[0], [
    { action: "deleted", path: source },
    { action: "created", path: target },
  ]);
  assert.deepEqual(globalThis.callArgs(deliver), [[[{ action: "updated", path: external }]]]);

  fixture.manager.fileOperations.routeEvents([{ action: "created", path: internal }]);
  assert.equal(deliver.mock.callCount(), 1);
});

it("returns a lifecycle coordination failure after a durable step", async () => {
  let willListener;
  let didListener;
  const target = path.join(fixture.tempDir, "lifecycle-error.txt");
  const executor = {
    onWillExecuteStep(listener) {
      willListener = listener;
      return { dispose() {} };
    },
    onDidExecuteStep(listener) {
      didListener = listener;
      return { dispose() {} };
    },
    async prepare(operations) {
      return {
        status: "ready",
        plan: {
          describe: () => [{ status: "apply" }],
          async executeNext() {
            const lifecycle = { id: 9, operationIndex: 0, operation: operations[0] };
            const result = {
              status: "applied",
              effects: [{ kind: "create", path: target, isDirectory: false }],
            };
            willListener(lifecycle);
            await didListener({
              ...lifecycle,
              result,
              eventTrace: { internalRoots: [], coveredRoots: [{ path: target }] },
            });
            return result;
          },
          dispose() {},
        },
      };
    },
  };
  fixture.manager.setFileOperationsExecutor(executor);
  mock.method(fixture.manager.workspaceDocuments, "pathsAfterEffects", () => {
    throw new Error("retarget failed");
  });

  const result = await fixture.manager.applyWorkspaceEditDetailed({
    documentChanges: [{ kind: "create", uri: C.pathToUri(target) }],
  });

  assert.deepEqual(result, {
    applied: false,
    failureReason: "retarget failed",
    failedChange: 0,
  });
});

it("finishes an active lifecycle gate after its service is removed", async () => {
  const source = path.join(fixture.tempDir, "removed-service-source.txt");
  const target = path.join(fixture.tempDir, "removed-service-target.txt");
  const internal = path.join(fixture.tempDir, ".removed-service.lumine-move-1-test");
  fs.writeFileSync(source, "source");
  let willListener;
  let didListener;
  const executor = {
    onWillExecuteStep(listener) {
      willListener = listener;
      return { dispose: () => (willListener = null) };
    },
    onDidExecuteStep(listener) {
      didListener = listener;
      return { dispose: () => (didListener = null) };
    },
    async prepare(operations) {
      return {
        status: "ready",
        plan: {
          describe: () => [{ status: "apply" }],
          async executeNext() {
            const lifecycle = { id: 21, operationIndex: 0, operation: operations[0] };
            willListener(lifecycle);
            fixture.manager.fileOperations.routeEvents([{ action: "created", path: internal }]);
            fixture.manager.setFileOperationsExecutor(null);
            fs.renameSync(source, target);
            fs.writeFileSync(internal, "recovery");
            const result = {
              status: "applied",
              effects: [{ kind: "rename", oldPath: source, newPath: target, isDirectory: false }],
              cleanupPaths: [internal],
            };
            await didListener({
              ...lifecycle,
              result,
              eventTrace: {
                internalRoots: [{ path: internal, recursive: false }],
                coveredRoots: [
                  { path: source, recursive: false },
                  { path: target, recursive: false },
                ],
              },
            });
            return result;
          },
          dispose() {},
        },
      };
    },
  };
  fixture.manager.setFileOperationsExecutor(executor);
  const publish = mock.method(fixture.manager.fileOperations, "publishEffects");
  const deliver = mock.method(fixture.manager.fileOperations, "deliverEvents");
  mock.method(lumine.window, "confirm", async () => 0);

  const result = await fixture.manager.applyWorkspaceEditDetailed({
    documentChanges: [{ kind: "rename", oldUri: C.pathToUri(source), newUri: C.pathToUri(target) }],
  });

  assert.deepEqual(result, {
    applied: false,
    failureReason: `File operation service became unavailable.\n\nRecovery paths:\n${internal}`,
    failedChange: 0,
  });
  assert.equal(publish.mock.callCount(), 1);
  assert.equal(deliver.mock.callCount(), 0);
  assert.equal(fs.existsSync(source), false);
  assert.equal(fs.readFileSync(target, "utf8"), "source");
});

it("applies covered roots only to each gate's own event window", async () => {
  const first = path.join(fixture.tempDir, "first-gate");
  const second = path.join(fixture.tempDir, "second-gate");
  const child = path.join(first, "child.ts");
  const deliver = mock.method(fixture.manager.fileOperations, "deliverEvents");
  fixture.manager.fileOperations.beginGate({
    id: "first",
    operation: { kind: "create", path: first },
  });
  fixture.manager.fileOperations.beginGate({
    id: "second",
    operation: { kind: "create", path: second },
  });
  fixture.manager.fileOperations.routeEvents([
    { action: "created", path: first },
    { action: "updated", path: child },
  ]);

  await fixture.manager.fileOperations.finishGate({
    id: "first",
    result: { status: "applied", effects: [{ kind: "create", path: first }] },
    eventTrace: { internalRoots: [], coveredRoots: [{ path: first, recursive: true }] },
  });
  fixture.manager.fileOperations.routeEvents([{ action: "created", path: first }]);
  await fixture.manager.fileOperations.finishGate({
    id: "second",
    result: { status: "skipped", effects: [] },
    eventTrace: { internalRoots: [], coveredRoots: [{ path: second, recursive: true }] },
  });

  assert.deepEqual(globalThis.callArgs(deliver), [
    [
      [
        { action: "updated", path: child },
        { action: "created", path: first },
      ],
    ],
  ]);
});
