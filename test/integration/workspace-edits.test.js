const { describe, beforeEach, mock, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const LanguageServerManager = require("../../lib/language-server-manager");
const C = require("../../lib/converters");

const deferred = () => {
  let resolve;
  const promise = new Promise((complete) => (resolve = complete));
  return { promise, resolve };
};

describe("Workspace edit target lifetimes", () => {
  let manager, tempDir, editors, filePlan;

  const openTarget = async (name = "target.js") => {
    const filePath = path.join(tempDir, name);
    fs.writeFileSync(filePath, "original\n");
    const editor = await lumine.workspace.open(filePath);
    editors.push(editor);
    const uri = C.pathToUri(filePath);
    const document = { editor, uri, version: 1 };
    const session = { state: "running", documents: new Map([[C.uriKey(uri), document]]) };
    return { filePath, editor, uri, document, session };
  };

  const textChange = (uri, version = null) => ({
    textDocument: { uri, version },
    edits: [
      {
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 8 } },
        newText: "server",
      },
    ],
  });

  const deleteChange = () => ({
    kind: "delete",
    uri: C.pathToUri(path.join(tempDir, "unrelated.txt")),
  });

  beforeEach(async () => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;

    manager = new LanguageServerManager();
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ide-workspace-lifetimes-"));
    editors = [];
    fs.writeFileSync(path.join(tempDir, "unrelated.txt"), "unrelated");
    const result = {
      status: "skipped",
      effects: [],
    };
    filePlan = {
      describe: () => [{ status: "apply" }],
      executeNext: mock.fn(async () => result),
      dispose: mock.fn(),
    };
    const result2 = { status: "ready", plan: filePlan };
    manager.setFileOperationsExecutor({
      prepare: mock.fn(async () => result2),
    });
  });

  afterEach(async () => {
    await manager.deactivate();
    for (const editor of editors) {
      if (!editor.isDestroyed()) editor.destroy();
    }
    await lumine.fileWatchClient.settlePendingTeardown();
    // Windows can finish deleting a watched file after its handle closes.
    // Retry only fixture removal, and still fail if cleanup cannot complete.
    await fs.promises.rm(tempDir, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    });
  });

  it("collapses the recovery paths left by a file edit when there are several", async () => {
    const cleanupPaths = [path.join(tempDir, ".recovery-1"), path.join(tempDir, ".recovery-2")];
    const result2 = { status: "applied", effects: [], cleanupPaths };
    filePlan.executeNext.mock.mockImplementation(async () => result2);
    mock.method(lumine.window, "confirm", async () => 0);
    const warning = mock.method(lumine.notifications, "addWarning", () => {});

    const result = await manager.applyWorkspaceEditDetailed({ documentChanges: [deleteChange()] });

    assert.equal(result.applied, true);
    assert.deepEqual(
      warning.mock.calls.map((call) => call.arguments),
      [
        [
          "A file operation left recovery paths",
          {
            detail: cleanupPaths.join("\n"),
            detailCollapsed: true,
            dismissable: true,
          },
        ],
      ],
    );
  });

  for (const replace of [false, true]) {
    it(`refuses a ${replace ? "replaced" : "closed"} document generation after confirmation`, async () => {
      const { editor, uri, document, session } = await openTarget();
      mock.method(lumine.window, "confirm", async () => {
        if (replace) session.documents.set(C.uriKey(uri), { ...document });
        else session.documents.delete(C.uriKey(uri));
        return 0;
      });

      const result = await manager.applyWorkspaceEditDetailed(
        { documentChanges: [textChange(uri, 1), deleteChange()] },
        "Server operation",
        session,
      );

      assert.equal(result.applied, false);
      assert.equal(result.failedChange, 0);
      assert.equal(editor.getText(), "original\n");
      assert.equal(filePlan.executeNext.mock.callCount(), 0);
      assert.notEqual(filePlan.dispose.mock.callCount(), 0);
    });
  }

  for (const restore of [false, true]) {
    it(`refuses an unversioned target retargeted${restore ? " and restored" : ""} while confirmation is open`, async () => {
      const { editor, uri, filePath } = await openTarget();
      const newPath = path.join(tempDir, "different.js");
      const mutate = mock.method(editor, "setTextInBufferRange");
      mock.method(lumine.window, "confirm", async () => {
        const buffer = editor.getBuffer();
        buffer.setPath(newPath);
        if (restore) buffer.setPath(filePath);
        return 0;
      });

      const result = await manager.applyWorkspaceEditDetailed({
        documentChanges: [textChange(uri), deleteChange()],
      });

      assert.equal(result.applied, false);
      assert.equal(result.failedChange, 0, JSON.stringify(result));
      assert.equal(editor.getPath(), restore ? filePath : newPath);
      assert.equal(editor.getText(), "original\n");
      assert.equal(mutate.mock.callCount(), 0);
      assert.equal(filePlan.executeNext.mock.callCount(), 0);
      assert.notEqual(filePlan.dispose.mock.callCount(), 0);
    });
  }

  for (const roundTrip of [false, true]) {
    const description = roundTrip
      ? "refuses text edits after an unrelated path round trip during a rename"
      : "applies text edits after a single planned rename";
    it(description, async () => {
      const { editor, filePath, uri } = await openTarget();
      const destination = path.join(tempDir, "renamed.js");
      const destinationUri = C.pathToUri(destination);
      mock.method(lumine.window, "confirm", async () => 0);
      mock.method(manager.fileOperations, "executeStep", async (_plan, _step, options) => {
        options.beforeMutation();
        const buffer = editor.getBuffer();
        if (roundTrip) {
          buffer.setPath(path.join(tempDir, "elsewhere.js"));
          buffer.setPath(filePath);
        }
        buffer.setPath(destination);
        return {
          status: "applied",
          effects: [{ kind: "rename", oldPath: filePath, newPath: destination }],
        };
      });

      const result = await manager.applyWorkspaceEditDetailed({
        documentChanges: [
          { kind: "rename", oldUri: uri, newUri: destinationUri },
          textChange(destinationUri),
        ],
      });

      assert.equal(result.applied, !roundTrip, JSON.stringify(result));
      if (roundTrip) assert.equal(result.failedChange, 1);
      assert.equal(editor.getPath(), destination);
      assert.equal(editor.getText(), roundTrip ? "original\n" : "server\n");
    });
  }

  it("refuses an unversioned target destroyed while confirmation is open", async () => {
    const { editor, uri } = await openTarget();
    const mutate = mock.method(editor, "setTextInBufferRange");
    mock.method(lumine.window, "confirm", async () => {
      editor.destroy();
      return 0;
    });

    const result = await manager.applyWorkspaceEditDetailed({
      documentChanges: [textChange(uri), deleteChange()],
    });

    assert.equal(result.applied, false);
    assert.equal(result.failedChange, 0);
    assert.equal(mutate.mock.callCount(), 0);
    assert.equal(filePlan.executeNext.mock.callCount(), 0);
    assert.notEqual(filePlan.dispose.mock.callCount(), 0);
  });

  for (const revert of [false, true]) {
    it(`refuses an unversioned target changed${revert ? " and reverted" : ""} during confirmation`, async () => {
      const { editor, uri } = await openTarget();
      mock.method(lumine.window, "confirm", async () => {
        editor.setText("user\n");
        if (revert) editor.setText("original\n");
        return 0;
      });

      const result = await manager.applyWorkspaceEditDetailed({
        documentChanges: [textChange(uri), deleteChange()],
      });

      assert.equal(result.applied, false);
      assert.equal(result.failedChange, 0);
      assert.equal(editor.getText(), revert ? "original\n" : "user\n");
      assert.equal(filePlan.executeNext.mock.callCount(), 0);
      assert.notEqual(filePlan.dispose.mock.callCount(), 0);
    });
  }

  it("advances a shared snapshot across text batches without enumerating the workspace", async () => {
    const { editor, uri, document, session } = await openTarget();
    const split = editor.copy();
    editors.push(split);
    lumine.workspace.getActivePane().splitRight({ items: [split] });
    assert.equal(split.getBuffer(), editor.getBuffer());
    document.editor = split;
    const scan = mock.method(lumine.workspace, "getTextEditors");

    const result = await manager.applyWorkspaceEditDetailed(
      {
        documentChanges: [
          textChange(uri),
          {
            textDocument: { uri, version: null },
            edits: [
              {
                range: { start: { line: 0, character: 0 }, end: { line: 0, character: 6 } },
                newText: "finished",
              },
            ],
          },
        ],
      },
      undefined,
      session,
    );

    assert.equal(result.applied, true);
    assert.equal(editor.getText(), "finished\n");
    assert.equal(split.getText(), "finished\n");
    assert.equal(scan.mock.callCount(), 0);
  });

  it("refuses an edit when restoring server text retargets the source editor", async () => {
    const { editor, uri, session } = await openTarget();
    const destination = path.join(tempDir, "retargeted.js");
    session.restoreDocumentText = (text) => {
      editor.getBuffer().setPath(destination);
      return text;
    };

    const result = await manager.applyWorkspaceEditDetailed(
      { documentChanges: [textChange(uri)] },
      undefined,
      session,
    );

    assert.equal(result.applied, false);
    assert.equal(result.failedChange, 0);
    assert.equal(editor.getPath(), destination);
    assert.equal(editor.getText(), "original\n");
  });

  it("deduplicates equivalent file-operation edits from multiple servers", async () => {
    const { editor, uri } = await openTarget();
    const proposal = (range) => ({ edit: { changes: { [uri]: [{ range, newText: "prefix " }] } } });
    const start = { line: 0, character: 0 };
    const end = { character: 0, line: 0 };

    const applied = await manager.workspaceEdits.applyWorkspaceEdits([
      proposal({ start, end: start }),
      proposal({ start: end, end }),
    ]);

    assert.equal(applied, true);
    assert.equal(editor.getText(), "prefix original\n");
  });

  it("rejects a rebound unmounted notebook cell before asking for the replacement editor", async () => {
    const notebookPath = path.join(tempDir, "virtual.ipynb");
    const uri = C.cellUri(notebookPath, "cell");
    const ensure = mock.fn();
    const record = { filePath: notebookPath, cellIndexOf: () => 0 };
    manager.workspaceDocuments.bindUri({ uri, cellId: "cell", record });
    const entered = deferred();
    const prepared = deferred();
    manager.setFileOperationsExecutor({
      prepare: () => {
        entered.resolve();
        return prepared.promise;
      },
    });

    const applying = manager.applyWorkspaceEditDetailed({
      documentChanges: [textChange(uri), deleteChange()],
    });
    await entered.promise;
    manager.workspaceDocuments.bindUri({
      uri,
      cellId: "cell",
      record: { ...record, ensureEditorForCell: ensure },
    });
    prepared.resolve({ status: "ready", plan: filePlan });

    const result = await applying;
    assert.equal(result.applied, false);
    assert.equal(result.failedChange, 0);
    assert.equal(ensure.mock.callCount(), 0);
    assert.equal(filePlan.executeNext.mock.callCount(), 0);
  });

  for (const replace of [false, true]) {
    it(`refuses a cell binding ${replace ? "replaced" : "removed"} while its editor stays alive`, async () => {
      const editor = lumine.workspace.buildTextEditor();
      editors.push(editor);
      editor.setText("original\n");
      const notebookPath = path.join(tempDir, "notebook.ipynb");
      const uri = C.cellUri(notebookPath, "cell");
      const record = { filePath: notebookPath, cellIndexOf: () => 0 };
      const binding = { editor, uri, cellId: "cell", record };
      manager.workspaceDocuments.bind(editor, binding);
      mock.method(lumine.window, "confirm", async () => {
        if (replace) manager.workspaceDocuments.bind(editor, { ...binding, record: { ...record } });
        else manager.workspaceDocuments.unbind(editor);
        return 0;
      });

      const result = await manager.applyWorkspaceEditDetailed({
        documentChanges: [textChange(uri), deleteChange()],
      });

      assert.equal(result.applied, false);
      assert.equal(result.failedChange, 0);
      assert.equal(editor.isDestroyed(), false);
      assert.equal(editor.getText(), "original\n");
      assert.equal(filePlan.executeNext.mock.callCount(), 0);
      assert.notEqual(filePlan.dispose.mock.callCount(), 0);
    });
  }

  for (const replaceDocument of [false, true]) {
    it(`captures ${replaceDocument ? "document generations" : "unversioned buffer revisions"} before file preparation waits`, async () => {
      const { editor, uri, document, session } = await openTarget();
      const preparation = deferred();
      const entered = deferred();
      manager.setFileOperationsExecutor({
        prepare: async () => {
          entered.resolve();
          await preparation.promise;
          return { status: "ready", plan: filePlan };
        },
      });
      mock.method(lumine.window, "confirm", async () => 0);
      const applying = manager.applyWorkspaceEditDetailed(
        { documentChanges: [textChange(uri, replaceDocument ? 1 : null), deleteChange()] },
        "Server operation",
        replaceDocument ? session : null,
      );
      await entered.promise;
      if (replaceDocument) session.documents.set(C.uriKey(uri), { ...document });
      else {
        editor.setText("user\n");
        editor.setText("original\n");
      }
      preparation.resolve();

      const result = await applying;

      assert.equal(result.applied, false);
      assert.equal(result.failedChange, 0);
      assert.equal(editor.getText(), "original\n");
      assert.equal(filePlan.executeNext.mock.callCount(), 0);
      assert.notEqual(filePlan.dispose.mock.callCount(), 0);
    });
  }

  it("disposes a waiting plan and prevents mutation when the manager deactivates", async () => {
    const { editor, uri } = await openTarget();
    const confirmation = deferred();
    const entered = deferred();
    const mutate = mock.method(editor, "setTextInBufferRange");
    mock.method(lumine.window, "confirm", () => {
      entered.resolve();
      return confirmation.promise;
    });
    const applying = manager.applyWorkspaceEditDetailed({
      documentChanges: [textChange(uri), deleteChange()],
    });
    await entered.promise;

    await manager.deactivate();
    confirmation.resolve(0);
    const result = await applying;

    assert.equal(result.applied, false);
    assert.equal(editor.getText(), "original\n");
    assert.equal(mutate.mock.callCount(), 0);
    assert.equal(filePlan.executeNext.mock.callCount(), 0);
    assert.notEqual(filePlan.dispose.mock.callCount(), 0);
  });

  it("refuses a resource-only mutation after its source session stops", async () => {
    const session = { state: "running", documents: new Map() };
    mock.method(lumine.window, "confirm", async () => {
      session.state = "stopped";
      return 0;
    });

    const result = await manager.applyWorkspaceEditDetailed(
      { documentChanges: [deleteChange()] },
      "Server operation",
      session,
    );

    assert.equal(result.applied, false);
    assert.equal(filePlan.executeNext.mock.callCount(), 0);
    assert.notEqual(filePlan.dispose.mock.callCount(), 0);
  });

  for (const [method, label] of [
    ["deactivate", "deactivation"],
    ["killAllSessions", "window teardown"],
  ]) {
    it(`cancels executor validation before filesystem mutation on ${label}`, async () => {
      const filePath = path.join(tempDir, "unrelated.txt");
      const validation = deferred();
      const entered = deferred();
      filePlan.executeNext.mock.mockImplementation(async ({ signal } = {}) => {
        entered.resolve();
        await validation.promise;
        signal?.throwIfAborted();
        fs.unlinkSync(filePath);
        return { status: "applied", effects: [{ kind: "delete", path: filePath }] };
      });
      mock.method(lumine.window, "confirm", async () => 0);
      const applying = manager.applyWorkspaceEditDetailed({ documentChanges: [deleteChange()] });
      await entered.promise;

      await manager[method]();
      validation.resolve();
      const result = await applying;

      assert.equal(result.applied, false);
      assert.equal(fs.existsSync(filePath), true);
      assert.notEqual(filePlan.dispose.mock.callCount(), 0);
    });
  }

  it("cancels executor validation when its source session stops", async () => {
    const filePath = path.join(tempDir, "unrelated.txt");
    const validation = deferred();
    const entered = deferred();
    let stateChanged;
    const dispose = mock.fn();
    const session = {
      state: "running",
      documents: new Map(),
      onDidChangeState: (callback) => {
        stateChanged = callback;
        return { dispose };
      },
    };
    filePlan.executeNext.mock.mockImplementation(async ({ signal } = {}) => {
      entered.resolve();
      await validation.promise;
      signal?.throwIfAborted();
      fs.unlinkSync(filePath);
      return { status: "applied", effects: [{ kind: "delete", path: filePath }] };
    });
    mock.method(lumine.window, "confirm", async () => 0);
    const applying = manager.applyWorkspaceEditDetailed(
      { documentChanges: [deleteChange()] },
      "Server operation",
      session,
    );
    await entered.promise;
    session.state = "stopped";
    stateChanged({ state: "stopped" });
    validation.resolve();

    const result = await applying;

    assert.equal(result.applied, false);
    assert.equal(fs.existsSync(filePath), true);
    assert.notEqual(dispose.mock.callCount(), 0);
    assert.notEqual(filePlan.dispose.mock.callCount(), 0);
  });

  it("rechecks a rename target opened during the executor's path inspection", async () => {
    const source = path.join(tempDir, "unrelated.txt");
    const target = path.join(tempDir, "late-open-target.js");
    const inspection = deferred();
    const entered = deferred();
    manager.setFileOperationsExecutor({
      prepare: async () => ({ status: "ready", plan: filePlan }),
      inspect: async (paths) => {
        entered.resolve();
        await inspection.promise;
        return paths.map((filePath) => ({ path: filePath, status: "file" }));
      },
    });
    mock.method(lumine.window, "confirm", async () => 0);
    const applying = manager.applyWorkspaceEditDetailed({
      documentChanges: [
        { kind: "rename", oldUri: C.pathToUri(source), newUri: C.pathToUri(target) },
      ],
    });
    await entered.promise;
    const editor = await lumine.workspace.open(target);
    editors.push(editor);
    editor.setText("unsaved target\n");
    inspection.resolve();

    const result = await applying;

    assert.equal(result.applied, false);
    assert.equal(result.failedChange, 0);
    assert.ok(result.failureReason.includes("while it is open in the workspace"));
    assert.equal(editor.getText(), "unsaved target\n");
    assert.equal(filePlan.executeNext.mock.callCount(), 0);
    assert.notEqual(filePlan.dispose.mock.callCount(), 0);
    assert.equal(fs.readFileSync(source, "utf8"), "unrelated");
  });

  it("rechecks document generation after an awaited file step", async () => {
    const { editor, uri, document, session } = await openTarget();
    const execution = deferred();
    const entered = deferred();
    filePlan.executeNext.mock.mockImplementation(async () => {
      entered.resolve();
      await execution.promise;
      return { status: "skipped", effects: [] };
    });
    mock.method(lumine.window, "confirm", async () => 0);
    const applying = manager.applyWorkspaceEditDetailed(
      { documentChanges: [deleteChange(), textChange(uri, 1)] },
      "Server operation",
      session,
    );
    await entered.promise;
    session.documents.set(C.uriKey(uri), { ...document });
    execution.resolve();

    const result = await applying;

    assert.equal(result.applied, false);
    assert.equal(result.failedChange, 1);
    assert.equal(editor.getText(), "original\n");
    assert.equal(filePlan.executeNext.mock.callCount(), 1);
    assert.notEqual(filePlan.dispose.mock.callCount(), 0);
  });

  for (const [name, invalidEdit] of [
    ["missing range", { newText: "invalid" }],
    [
      "non-text replacement",
      {
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 8 } },
        newText: 12,
      },
    ],
    [
      "negative position",
      {
        range: { start: { line: 0, character: -1 }, end: { line: 0, character: 8 } },
        newText: "invalid",
      },
    ],
    [
      "reversed range",
      {
        range: { start: { line: 0, character: 8 }, end: { line: 0, character: 0 } },
        newText: "invalid",
      },
    ],
  ]) {
    it(`prevalidates a later ${name} before modifying any document`, async () => {
      const first = await openTarget("first.js");
      const second = await openTarget("second.js");
      const mutate = mock.method(first.editor, "setTextInBufferRange");

      const result = await manager.applyWorkspaceEditDetailed({
        documentChanges: [
          textChange(first.uri),
          { textDocument: { uri: second.uri, version: null }, edits: [invalidEdit] },
        ],
      });

      assert.equal(result.applied, false);
      assert.equal(result.failedChange, 1);
      assert.equal(first.editor.getText(), "original\n");
      assert.equal(second.editor.getText(), "original\n");
      assert.equal(mutate.mock.callCount(), 0);
    });
  }

  it("consumes a prepared plan once and refuses a second application", async () => {
    const { editor, uri } = await openTarget();
    const mutate = mock.method(editor, "setTextInBufferRange");
    const edits = manager.workspaceEdits;
    const plan = await edits.preflightWorkspaceEdit([textChange(uri)], null);

    assert.equal((await edits.applyWorkspaceEditPlanDetailed(plan)).applied, true);
    const appliedText = editor.getText();
    const replay = await edits.applyWorkspaceEditPlanDetailed(plan);

    assert.equal(replay.applied, false);
    assert.equal(editor.getText(), appliedText);
    assert.equal(mutate.mock.callCount(), 1);
  });

  for (const replace of [false, true]) {
    it(`preserves array order for same-position insertions${replace ? " followed by a replacement" : ""}`, async () => {
      const { editor, uri } = await openTarget();
      const insertion = { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } };
      const edits = [
        { range: insertion, newText: "first " },
        { range: insertion, newText: "second " },
      ];
      if (replace) edits.push(textChange(uri).edits[0]);

      const result = await manager.applyWorkspaceEditDetailed({
        documentChanges: [{ textDocument: { uri, version: null }, edits }],
      });

      assert.equal(result.applied, true);
      assert.equal(editor.getText(), `first second ${replace ? "server" : "original"}\n`);
    });
  }
});
