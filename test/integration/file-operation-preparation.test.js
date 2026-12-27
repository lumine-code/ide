const useClock = require("../../spec/helpers/use-clock");
const { describe, beforeEach, afterEach, mock, it } = require("node:test");
const assert = require("node:assert/strict");
const { setImmediate } = require("node:timers/promises");
const fs = require("fs");
const os = require("os");
const path = require("path");
const Manager = require("../../lib/language-server-manager");
const C = require("../../lib/protocol/converters");
const { publishSession } = require("../../spec/helpers/session-fixtures");

describe("Staged file operation preparations", () => {
  let manager, directory, editors;

  beforeEach(async () => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;
    manager = new Manager();
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "ide-file-preparation-"));
    editors = [];
  });
  afterEach(async () => {
    await manager.deactivate();
    for (const editor of editors) editor.destroy();
    await lumine.fileWatchClient.settlePendingTeardown();
    lumine.config.unset("ide.fileOperationPreparationTimeout");
    // Native file deletion can finish after its watcher releases the handle
    // on Windows. Keep cleanup strict while allowing that release to settle.
    await fs.promises.rm(directory, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    });
  });

  const file = (name, text = "original\n") => {
    const filePath = path.join(directory, name);
    fs.writeFileSync(filePath, text);
    return filePath;
  };
  const open = async (name, text) => {
    const editor = await lumine.workspace.open(file(name, text));
    editors.push(editor);
    return editor;
  };
  const editFor = (filePath) => ({
    changes: {
      [C.pathToUri(filePath)]: [
        {
          range: { start: { line: 0, character: 0 }, end: { line: 0, character: 8 } },
          newText: "prepared",
        },
      ],
    },
  });
  const payload = (signal) => ({
    files: [
      { oldPath: path.join(directory, "before.test"), newPath: path.join(directory, "after.test") },
    ],
    paths: [path.join(directory, "before.test")],
    signal,
  });
  const sessionFor = (request, editor) => {
    const uri = editor && C.pathToUri(editor.getPath());
    const session = {
      state: "running",
      adapter: { id: `fake-${manager.sessions.size}`, grammarScopes: [] },
      documents: new Map(uri ? [[C.uriKey(uri), { editor, uri, version: 1 }]] : []),
      capabilities: {
        workspace: {
          fileOperations: Object.fromEntries(
            ["willCreate", "willRename", "willDelete"].map((name) => [
              name,
              { filters: [{ pattern: { glob: "**/*" } }] },
            ]),
          ),
        },
      },
      request: mock.fn(request),
    };
    publishSession(manager, session, directory);
    return session;
  };

  const pendingSession = (editor) => {
    const sent = Promise.withResolvers();
    const reply = Promise.withResolvers();
    const session = sessionFor((_method, _params, { signal }) => {
      sent.resolve(signal);
      return reply.promise;
    }, editor);
    return {
      session,
      sent: sent.promise,
      respond(edit) {
        reply.resolve(edit);
        return reply.promise;
      },
    };
  };

  it("stages raw edits without opening targets or preflighting until commit", async () => {
    const target = file("closed.test");
    const notebookPath = path.join(directory, "virtual.ipynb");
    manager.workspaceDocuments.bindUri({
      uri: C.cellUri(notebookPath, "cell"),
      cellId: "cell",
      record: { filePath: notebookPath, cellIndexOf: () => 0 },
    });
    sessionFor(async () => editFor(target));
    const preflight = mock.method(manager.workspaceEdits, "preflightWorkspaceEdit");
    const workspaceOpen = mock.method(lumine.workspace, "open");

    const stage = await manager.prepareRenameFiles(payload());
    assert.equal(stage.hasEdits(), true);
    assert.equal(preflight.mock.callCount(), 0);
    assert.equal(workspaceOpen.mock.callCount(), 0);
    stage.dispose();
    assert.equal(await stage.commit(), false);
    assert.equal(preflight.mock.callCount(), 0);
    assert.equal(workspaceOpen.mock.callCount(), 0);
    assert.equal(fs.readFileSync(target, "utf8"), "original\n");
  });

  it("commits multi-buffer edits once without invalidating its own snapshots", async () => {
    const first = await open("first.test");
    const second = await open("second.test");
    sessionFor(async () => ({
      changes: { ...editFor(first.getPath()).changes, ...editFor(second.getPath()).changes },
    }));
    const stage = await manager.prepareRenameFiles(payload());
    assert.equal(first.getText(), "original\n");
    assert.equal(second.getText(), "original\n");
    const apply = mock.method(manager.workspaceEdits, "applyWorkspaceEdits");

    let reentered;
    const committed = stage.commit({
      isCurrent: () => {
        reentered ??= stage.commit();
        return true;
      },
    });
    assert.equal(stage.commit(), committed);
    assert.equal(await committed, true);
    assert.equal(reentered, committed);
    assert.equal(first.getText(), "prepared\n");
    assert.equal(second.getText(), "prepared\n");
    assert.equal(apply.mock.callCount(), 1);
    assert.equal(manager.fileOperations.preparations.size, 0);
  });

  it("keeps every closed reference target alive until a multi-file commit finishes", async () => {
    lumine.config.set("core.allowPendingPaneItems", true);
    const firstPath = file("closed-first.test");
    const secondPath = file("closed-second.test");
    sessionFor(async () => ({
      changes: { ...editFor(firstPath).changes, ...editFor(secondPath).changes },
    }));
    const stage = await manager.prepareRenameFiles(payload());

    assert.equal(await stage.commit(), true);
    const opened = lumine.workspace.getTextEditors();
    for (const target of [firstPath, secondPath]) {
      const editor = opened.find((item) => item.getPath() === target);
      assert.notEqual(editor, undefined);
      assert.equal(editor?.getText(), "prepared\n");
      if (editor) editors.push(editor);
    }
  });

  it("abandons an ignored cancellation immediately and discards the late reply", async () => {
    const target = file("cancelled.test");
    const request = pendingSession();
    const controller = new AbortController();
    const warning = mock.method(lumine.notifications, "addWarning", () => {});
    const apply = mock.method(manager.workspaceEdits, "applyWorkspaceEdits");
    const pending = manager.prepareRenameFiles(payload(controller.signal));

    const signal = await request.sent;
    assert.equal(signal.aborted, false);
    controller.abort();
    assert.equal(await pending, false);
    assert.equal(signal.aborted, true);
    await request.respond(editFor(target));
    assert.equal(fs.readFileSync(target, "utf8"), "original\n");
    assert.equal(apply.mock.callCount(), 0);
    assert.equal(warning.mock.callCount(), 0);
    assert.equal(manager.fileOperations.preparations.size, 0);
  });

  it("rejects a relevant buffer changed and reverted while the server was preparing", async () => {
    const editor = await open("changed-during-request.test");
    const reply = Promise.withResolvers();
    sessionFor(() => reply.promise, editor);
    const pending = manager.prepareRenameFiles(payload());
    editor.setText("changed\n");
    editor.setText("original\n");
    reply.resolve(editFor(editor.getPath()));

    assert.equal(await pending, false);
    assert.equal(editor.getText(), "original\n");
  });

  it("consumes a rejection returned by a request that synchronously cancels", async () => {
    const controller = new AbortController();
    sessionFor(() => {
      controller.abort();
      return Promise.reject(new Error("Cancelled request"));
    });

    assert.equal(await manager.prepareRenameFiles(payload(controller.signal)), false);
    // Leave the rejection unhandled by the test. Node reports an unobserved
    // rejection at the turn boundary if the preparation failed to consume it.
    await setImmediate();
    assert.equal(manager.fileOperations.preparations.size, 0);
  });

  it("keeps an oversized timeout inside the timer's supported range", async (t) => {
    using clock = useClock(t);

    const schedule = t.mock.fn(window.setTimeout);
    window.setTimeout = schedule;
    lumine.config.set("ide.fileOperationPreparationTimeout", 1000000000);
    sessionFor(() => new Promise(() => {}));
    const pending = manager.prepareRenameFiles(payload());
    const delay = schedule.mock.calls.at(-1).arguments[1];
    assert.ok(delay >= 1000);
    assert.ok(delay <= 3600000);
    clock.tick(delay);

    assert.equal(await pending, false);
  });

  it("rejects a relevant buffer changed between preparation and commit", async () => {
    const editor = await open("changed-after-response.test");
    sessionFor(async () => editFor(editor.getPath()), editor);
    const stage = await manager.prepareRenameFiles(payload());
    const warning = mock.method(lumine.notifications, "addWarning", () => {});
    editor.setText("new value\n");

    assert.equal(await stage.commit(), false);
    assert.equal(editor.getText(), "new value\n");
    assert.equal(warning.mock.callCount(), 1);
    assert.ok(warning.mock.calls.at(-1).arguments[1].detail.includes("changed"));
  });

  it("does not cancel when an unrelated buffer changes", async () => {
    const target = await open("target.test");
    const other = await open("unrelated.test");
    sessionFor(async () => editFor(target.getPath()), target);
    const stage = await manager.prepareRenameFiles(payload());
    other.setText("unrelated change\n");

    assert.equal(await stage.commit(), true);
    assert.equal(target.getText(), "prepared\n");
    assert.equal(other.getText(), "unrelated change\n");
  });

  it("rejects a target moved away and back to the staged path", async () => {
    const editor = await open("moved.test");
    const original = editor.getPath();
    sessionFor(async () => editFor(original), editor);
    const stage = await manager.prepareRenameFiles(payload());
    editor.getBuffer().setPath(path.join(directory, "temporary.test"));
    editor.getBuffer().setPath(original);
    assert.equal(await stage.commit(), false);
    assert.equal(editor.getText(), "original\n");
  });

  it("rejects a replaced document generation even when its version is unchanged", async () => {
    const editor = await open("generation.test");
    const session = sessionFor(async () => editFor(editor.getPath()), editor);
    const stage = await manager.prepareRenameFiles(payload());
    const key = C.uriKey(C.pathToUri(editor.getPath()));
    session.documents.set(key, { ...session.documents.get(key) });

    assert.equal(await stage.commit(), false);
    assert.equal(editor.getText(), "original\n");
  });

  it("checks cancellation after an awaited editor acquisition before touching text", async () => {
    const target = file("late-open.test");
    sessionFor(async () => editFor(target));
    const stage = await manager.prepareRenameFiles(payload());
    const acquisition = Promise.withResolvers();
    const acquiring = Promise.withResolvers();
    mock.method(manager.workspaceEdits, "editorForWorkspaceEdit", () => {
      acquiring.resolve();
      return acquisition.promise;
    });
    const editor = lumine.workspace.buildTextEditor();
    editor.setText("original\n");
    editors.push(editor);
    const revision = editor.getBuffer().getTextRevision();
    const committed = stage.commit();
    await acquiring.promise;
    stage.dispose();
    acquisition.resolve(editor);

    assert.equal(await committed, false);
    assert.equal(editor.getBuffer().getTextRevision(), revision);
    assert.equal(editor.getText(), "original\n");
  });

  it("checks caller path guards after an awaited inspection", async () => {
    const target = file("path-guard.test");
    sessionFor(async () => editFor(target));
    const inspection = Promise.withResolvers();
    const inspecting = Promise.withResolvers();
    manager.setFileOperationsExecutor({
      inspect() {
        inspecting.resolve();
        return inspection.promise;
      },
    });
    const stage = await manager.prepareRenameFiles(payload());
    let current = true;
    const warning = mock.method(lumine.notifications, "addWarning", () => {});
    const workspaceOpen = mock.method(lumine.workspace, "open");
    const committed = stage.commit({ isCurrent: () => current });
    await inspecting.promise;
    current = false;
    inspection.resolve([{ path: target, status: "file" }]);

    assert.equal(await committed, false);
    assert.equal(workspaceOpen.mock.callCount(), 0);
    assert.equal(fs.readFileSync(target, "utf8"), "original\n");
    assert.equal(warning.mock.callCount(), 1);
    assert.ok(warning.mock.calls.at(-1).arguments[1].detail.includes("guard changed"));
  });

  it("keeps cancellation with an Error reason quiet immediately before text mutation", async () => {
    const editor = await open("cancel-before-mutation.test");
    const controller = new AbortController();
    const revision = editor.getBuffer().getTextRevision();
    const session = sessionFor(async () => editFor(editor.getPath()), editor);
    session.restoreDocumentText = (text) => {
      controller.abort(new Error("User cancelled"));
      return text;
    };
    const warning = mock.method(lumine.notifications, "addWarning", () => {});
    const error = mock.method(lumine.notifications, "addError", () => {});
    const stage = await manager.prepareRenameFiles(payload(controller.signal));

    assert.equal(await stage.commit(), false);
    assert.equal(editor.getText(), "original\n");
    assert.equal(editor.getBuffer().getTextRevision(), revision);
    assert.equal(warning.mock.callCount(), 0);
    assert.equal(error.mock.callCount(), 0);
  });

  it("rechecks cancellation after restoring text in a mixed resource preparation", async () => {
    const editor = await open("cancel-mixed-preparation.test");
    const controller = new AbortController();
    const uri = C.pathToUri(editor.getPath());
    const revision = editor.getBuffer().getTextRevision();
    const session = sessionFor(
      async () => ({
        documentChanges: [
          { kind: "create", uri: C.pathToUri(path.join(directory, "already-created.test")) },
          { textDocument: { uri }, edits: editFor(editor.getPath()).changes[uri] },
          { kind: "create", uri: C.pathToUri(path.join(directory, "after-cancellation.test")) },
        ],
      }),
      editor,
    );
    session.restoreDocumentText = (text) => {
      controller.abort(new Error("User cancelled"));
      return text;
    };
    const result = { status: "skipped", effects: [] };
    const plan = {
      describe: () => [{ status: "skip" }, { status: "apply" }],
      executeNext: mock.fn(async () => result),
      dispose: mock.fn(),
    };
    manager.setFileOperationsExecutor({ prepare: async () => ({ status: "ready", plan }) });
    const error = mock.method(lumine.notifications, "addError", () => {});
    const stage = await manager.prepareRenameFiles(payload(controller.signal));

    assert.equal(await stage.commit(), false);
    assert.equal(editor.getText(), "original\n");
    assert.equal(editor.getBuffer().getTextRevision(), revision);
    assert.equal(error.mock.callCount(), 0);
    assert.equal(controller.signal.aborted, true);
    // Only the skipped resource before the cancelled text edit reached the executor.
    assert.equal(plan.executeNext.mock.callCount(), 1);
    assert.equal(plan.dispose.mock.callCount(), 1);
  });

  for (const kind of ["Create", "Rename", "Delete"]) {
    for (const stalled of ["first", "second"]) {
      it(`bounds the whole ${kind.toLowerCase()} preparation while the ${stalled} server stalls`, async (t) => {
        lumine.config.set("ide.fileOperationPreparationTimeout", 1);
        const editor = await open(`timeout-${kind}-${stalled}.test`);

        using clock = useClock(t);
        const revision = editor.getBuffer().getTextRevision();
        const first = pendingSession(editor);
        const second = pendingSession(editor);
        const warning = mock.method(lumine.notifications, "addWarning", () => {});
        const pending = manager[`will${kind}Files`](payload());
        const signal = await first.sent;
        clock.tick(600);
        if (stalled === "second") {
          first.respond(editFor(editor.getPath()));
          assert.equal(await second.sent, signal);
        }
        assert.equal(signal.aborted, false);
        clock.tick(400);

        assert.equal(await pending, false);
        assert.equal(signal.aborted, true);
        assert.equal(warning.mock.callCount(), 1);
        assert.ok(
          warning.mock.calls.at(-1).arguments[1].detail.includes("timed out after 1 second"),
        );
        const late = stalled === "first" ? first : second;
        await late.respond(editFor(editor.getPath()));
        assert.equal(second.session.request.mock.callCount(), stalled === "first" ? 0 : 1);
        assert.equal(manager.fileOperations.preparations.size, 0);
        assert.equal(warning.mock.callCount(), 1);
        assert.equal(editor.getBuffer().getTextRevision(), revision);
        assert.equal(editor.getText(), "original\n");
      });
    }
  }

  it("invalidates an outstanding preparation when the manager deactivates", async () => {
    const editor = await open("deactivated.test");
    const revision = editor.getBuffer().getTextRevision();
    const request = pendingSession(editor);
    const pending = manager.prepareRenameFiles(payload());
    const signal = await request.sent;
    await manager.deactivate();

    assert.equal(await pending, false);
    assert.equal(signal.aborted, true);
    await request.respond(editFor(editor.getPath()));
    assert.equal(editor.getBuffer().getTextRevision(), revision);
    assert.equal(editor.getText(), "original\n");
  });
});
