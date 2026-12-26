const { describe, beforeEach, mock, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const WorkspaceDocuments = require("../../lib/workspace-documents");
const WorkspaceFileOperations = require("../../lib/workspace-file-operations");
const C = require("../../lib/converters");

const deferred = () => {
  let resolve;
  const promise = new Promise((complete) => (resolve = complete));
  return { promise, resolve };
};

const editorStub = () => ({
  getPath: () => undefined,
  getGrammar: () => ({ fileTypes: ["py"] }),
  isDestroyed: () => false,
});

const bindingFor = (editor, name = "first") => {
  const filePath = path.resolve("coordination-fixture", `${name}.ipynb`);
  return {
    editor,
    uri: C.cellUri(filePath, "cell"),
    cellId: "cell",
    record: { filePath, cellIndexOf: () => 0 },
  };
};

describe("Workspace document binding ownership", () => {
  let documents;

  beforeEach(() => {
    documents = new WorkspaceDocuments({ reattachEditor: mock.fn() });
  });

  afterEach(() => documents.dispose());

  it("removes the previous URI when the same editor changes document identity", () => {
    const editor = editorStub();
    const first = bindingFor(editor, "first");
    const second = bindingFor(editor, "second");
    documents.bind(editor, first);
    documents.bind(editor, second);

    assert.equal(documents.resolveUri(first.uri), null);
    assert.equal(documents.bindingFor(editor), second);
    assert.equal(documents.resolveUri(second.uri).record, second.record);
  });

  it("preserves a newer URI binding when an older editor is unbound", () => {
    const oldEditor = editorStub();
    const newEditor = editorStub();
    const oldBinding = bindingFor(oldEditor);
    const newBinding = { ...oldBinding, editor: newEditor, record: { ...oldBinding.record } };
    documents.bind(oldEditor, oldBinding);
    documents.bind(newEditor, newBinding);
    documents.unbind(oldEditor);

    assert.equal(documents.bindingFor(oldEditor), null);
    assert.equal(documents.bindingForUri(newBinding.uri), newBinding);
    assert.equal(documents.resolveUri(newBinding.uri).editor, newEditor);
  });

  it("keeps the primary editor's URI when a secondary view is unbound", () => {
    const primary = editorStub();
    const secondary = editorStub();
    const binding = bindingFor(primary);
    documents.bind(primary, binding);
    documents.bind(secondary, binding);
    documents.unbind(secondary);

    assert.equal(documents.bindingFor(primary), binding);
    assert.equal(documents.bindingFor(secondary), null);
    assert.equal(documents.resolveUri(binding.uri)?.editor, primary);
  });

  it("resolves a surviving secondary view after the primary editor is unbound", () => {
    const primary = editorStub();
    const secondary = editorStub();
    const binding = bindingFor(primary);
    documents.bind(primary, binding);
    documents.bind(secondary, binding);
    documents.unbind(primary);

    assert.equal(documents.bindingFor(primary), null);
    assert.equal(documents.bindingFor(secondary), binding);
    assert.equal(documents.resolveUri(binding.uri)?.editor, secondary);
    assert.equal(documents.uriForEditor(secondary), binding.uri);
  });

  it("does not let an old editorless notebook record remove its replacement", () => {
    const oldBinding = bindingFor(null);
    const newBinding = { ...oldBinding, record: { ...oldBinding.record } };
    documents.bindUri(oldBinding);
    documents.bindUri(newBinding);
    documents.unbindUri(oldBinding.uri, oldBinding.record);

    assert.equal(documents.bindingForUri(newBinding.uri), newBinding);
    assert.equal(documents.resolveUri(newBinding.uri).record, newBinding.record);
  });

  it("ignores editor and URI registrations after disposal", () => {
    const editor = editorStub();
    const binding = bindingFor(editor);
    documents.dispose();
    documents.bind(editor, binding);
    documents.bindUri(bindingFor(null, "late"));

    assert.equal(documents.bindingFor(editor), null);
    assert.equal(documents.resolveUri(binding.uri), null);
    assert.deepEqual([...documents.externalBindings()], []);
  });
});

describe("Workspace file-operation lifecycle coordination", () => {
  let operations, documents, host, session;
  const filePath = path.resolve("coordination-fixture", "main.js");

  const lifecycleExecutor = () => {
    const will = new Set();
    const did = new Set();
    return {
      will,
      did,
      onWillExecuteStep(callback) {
        will.add(callback);
        return { dispose: () => will.delete(callback) };
      },
      onDidExecuteStep(callback) {
        did.add(callback);
        return { dispose: () => did.delete(callback) };
      },
      emitWill(event) {
        for (const callback of will) callback(event);
      },
      async emitDid(event) {
        await Promise.all([...did].map((callback) => callback(event)));
      },
    };
  };

  beforeEach(() => {
    documents = {
      snapshotsForOperation: () => [],
      suppressPathChanges: mock.fn(),
      releasePaths: mock.fn(),
      pathsAfterEffects: () => new Map(),
      stabilizePaths: async () => {},
      reattachPaths: mock.fn(async () => {}),
    };
    session = {
      state: "running",
      adapter: { fileWatchers: [{ globPattern: "**/*.js" }] },
      capabilities: {
        workspace: {
          fileOperations: { didCreate: { filters: [{ pattern: { glob: "**/*.js" } }] } },
        },
      },
      notify: mock.fn(),
    };
    host = {
      sessions: () => [session],
      dynamicCapabilities: () => new Map(),
      foldersFor: () => [path.dirname(filePath)],
      globMatches: () => true,
      invalidateScopes: mock.fn(),
      log: mock.fn(),
    };
    operations = new WorkspaceFileOperations({ documents, host });
  });

  afterEach(() => operations.dispose());

  it("does not publish or rebuild lifecycle state after disposal during watcher stabilization", async () => {
    const stabilization = deferred();
    const entered = deferred();
    documents.stabilizePaths = async () => {
      entered.resolve();
      await stabilization.promise;
    };
    const executor = lifecycleExecutor();
    operations.setExecutor(executor);
    executor.emitWill({ id: 1, operation: { kind: "create", path: filePath } });
    const finishing = executor.emitDid({
      id: 1,
      result: { status: "applied", effects: [{ kind: "create", path: filePath }] },
      eventTrace: { internalRoots: [{ path: path.resolve("coordination-fixture", ".private") }] },
    });
    await entered.promise;
    operations.dispose();
    stabilization.resolve();
    await finishing;

    assert.equal(session.notify.mock.callCount(), 0);
    assert.equal(operations.executionGates.size, 0);
    assert.deepEqual(operations.completedGates, []);
    assert.deepEqual(operations.internalRoots, []);
    assert.equal(documents.reattachPaths.mock.callCount(), 0);
  });

  it("keeps identical step IDs from different executor generations independent", async () => {
    const first = lifecycleExecutor();
    const second = lifecycleExecutor();
    operations.setExecutor(first);
    first.emitWill({ id: 1, operation: { kind: "create", path: filePath } });
    operations.setExecutor(second);
    second.emitWill({ id: 1, operation: { kind: "create", path: filePath } });

    assert.equal(operations.executionGates.size, 2);
    assert.equal(first.will.size, 1);
    await first.emitDid({ id: 1, result: { status: "skipped", effects: [] } });

    assert.equal(operations.executionGates.size, 1);
    assert.equal(first.will.size, 0);
    assert.equal(first.did.size, 0);
    assert.equal(second.will.size, 1);
    await second.emitDid({ id: 1, result: { status: "skipped", effects: [] } });
    assert.equal(operations.executionGates.size, 0);
  });

  for (const beforeWill of [false, true]) {
    it(`settles a retiring executor's own step when its did listener is detached ${beforeWill ? "before" : "after"} the will event`, async () => {
      const earlier = lifecycleExecutor();
      const newer = lifecycleExecutor();
      const operation = { kind: "create", path: filePath };
      const result = { status: "applied", effects: [operation] };
      const entered = deferred();
      const mayFinish = deferred();
      const effects = mock.method(operations, "publishEffects");
      const executeNext = mock.fn(async () => {
        if (!beforeWill) newer.emitWill({ id: 1, operation });
        entered.resolve();
        await mayFinish.promise;
        if (beforeWill) newer.emitWill({ id: 1, operation });
        await newer.emitDid({ id: 1, result });
        return result;
      });
      operations.setExecutor(newer);
      const pending = operations.executeStep(
        { fileOperationsExecutor: newer, filePlan: { executeNext } },
        { operation },
      );
      try {
        await entered.promise;
        operations.setExecutor(earlier);
        assert.equal(newer.will.size, 1);
        assert.equal(earlier.will.size, 1);
        // The retiring provider can detach its listeners while its plan is running.
        newer.did.clear();
        if (!beforeWill) newer.will.clear();
      } finally {
        mayFinish.resolve();
      }

      await assert.rejects(pending, { message: "File operation service became unavailable." });
      assert.equal(executeNext.mock.callCount(), 1);
      assert.deepEqual(
        effects.mock.calls.map((call) => call.arguments),
        [[result.effects, { suppressProjectEvents: false }]],
      );
      const token = documents.suppressPathChanges.mock.calls.at(-1).arguments[1];
      assert.deepEqual(
        documents.reattachPaths.mock.calls.map((call) => call.arguments),
        [[token]],
      );
      assert.deepEqual(
        documents.releasePaths.mock.calls.map((call) => call.arguments),
        [[token]],
      );
      assert.equal(operations.executionGates.size, 0);
      assert.deepEqual(operations.executionRequests, []);
      assert.equal(newer.will.size, 0);
      assert.equal(operations.executor, earlier);
    });
  }

  it("refuses to submit a captured step if its executor changes during the mutation guard", async () => {
    const older = lifecycleExecutor();
    const newer = lifecycleExecutor();
    const executeNext = mock.fn();
    operations.setExecutor(older);
    const request = operations.executeStep(
      { fileOperationsExecutor: older, filePlan: { executeNext } },
      { operation: { kind: "create", path: filePath } },
      { beforeMutation: () => operations.setExecutor(newer) },
    );

    await assert.rejects(request, { message: "File operation service became unavailable." });
    assert.equal(executeNext.mock.callCount(), 0);
    assert.deepEqual(operations.executionRequests, []);
    assert.equal(operations.executionGates.size, 0);
  });

  it("ignores a lifecycle callback captured before another listener disposes it", () => {
    const executor = lifecycleExecutor();
    operations.setExecutor(executor);
    const captured = [...executor.will][0];
    operations.dispose();
    captured({ id: 1, operation: { kind: "create", path: filePath } });

    assert.equal(operations.executionGates.size, 0);
    assert.equal(documents.suppressPathChanges.mock.callCount(), 0);
  });

  it("attributes reverse-order concurrent completions to their requesting plans", async () => {
    const executor = lifecycleExecutor();
    operations.setExecutor(executor);
    const firstOperation = { kind: "create", path: filePath };
    const secondOperation = {
      kind: "create",
      path: path.resolve("coordination-fixture", "second.js"),
    };
    documents.snapshotsForOperation = (operation) => [{ operation }];
    documents.pathsAfterEffects = (_effects, snapshots) => {
      if (snapshots[0].operation === firstOperation) throw new Error("first coordination failed");
      return new Map();
    };
    const firstCompletion = deferred();
    const secondCompletion = deferred();
    const stepPlan = (id, operation, completion) => ({
      async executeNext() {
        executor.emitWill({ id, operation });
        await completion.promise;
        const result = { status: "skipped", effects: [] };
        await executor.emitDid({ id, result });
        return result;
      },
    });
    const first = operations.executeStep(
      {
        fileOperationsExecutor: executor,
        filePlan: stepPlan(1, firstOperation, firstCompletion),
      },
      { operation: firstOperation },
    );
    const second = operations.executeStep(
      {
        fileOperationsExecutor: executor,
        filePlan: stepPlan(2, secondOperation, secondCompletion),
      },
      { operation: secondOperation },
    );
    secondCompletion.resolve();
    await assert.deepEqual(await second, { status: "skipped", effects: [] });
    firstCompletion.resolve();
    await assert.rejects(first, { message: "first coordination failed" });
    assert.deepEqual(operations.executionRequests, []);
    assert.equal(operations.executionGates.size, 0);
  });

  it("does not associate a reentrant guard's unrelated step with the requesting plan", async () => {
    const executor = lifecycleExecutor();
    operations.setExecutor(executor);
    const ownOperation = { kind: "create", path: filePath };
    const externalOperation = {
      kind: "create",
      path: path.resolve("coordination-fixture", "other.js"),
    };
    documents.snapshotsForOperation = (operation) => [{ operation }];
    documents.pathsAfterEffects = (_effects, snapshots) => {
      if (snapshots[0].operation === externalOperation)
        throw new Error("external coordination failed");
      return new Map();
    };
    mock.method(console, "error", () => {});
    const stepPlan = (id, operation) => ({
      async executeNext() {
        executor.emitWill({ id, operation });
        const result = { status: "skipped", effects: [] };
        await executor.emitDid({ id, result });
        return result;
      },
    });
    let external;
    const own = operations.executeStep(
      { fileOperationsExecutor: executor, filePlan: stepPlan(2, ownOperation) },
      { operation: ownOperation },
      { beforeMutation: () => (external = stepPlan(1, externalOperation).executeNext()) },
    );

    await assert.deepEqual(await own, { status: "skipped", effects: [] });
    await external;
    assert.deepEqual(operations.executionRequests, []);
    assert.equal(operations.executionGates.size, 0);
  });
});
