const { describe, it, beforeEach, afterEach, mock } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const LanguageServerManager = require("../../lib/language-server-manager");
const C = require("../../lib/protocol/converters");
const { publishSession } = require("../../spec/helpers/session-fixtures");

const lspRange = (row, start, end) => ({
  start: { line: row, character: start },
  end: { line: row, character: end },
});

describe("LanguageServerManager file operations", () => {
  let manager;
  beforeEach(async () => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;
    manager = new LanguageServerManager();
  });
  afterEach(() => manager.deactivate());

  it("routes watched-file events through registered watchers", () => {
    const notifications = [];
    const session = {
      state: "running",
      adapter: { grammarScopes: [] },
      notify: (method, params) => notifications.push({ method, params }),
    };
    manager.registerCapabilities(session, [
      {
        id: "watch-1",
        method: "workspace/didChangeWatchedFiles",
        registerOptions: { watchers: [{ globPattern: "**/*.ts", kind: 5 }] },
      },
    ]);
    const tsPath = path.join("C:", "project", "a.ts");
    const pyPath = path.join("C:", "project", "b.py");
    manager.fileOperations.routeEvents([
      { action: "created", path: tsPath },
      { action: "updated", path: tsPath },
      { action: "created", path: pyPath },
      { action: "deleted", path: path.join("C:", "project", "old.ts") },
    ]);
    assert.equal(notifications.length, 1);
    const changes = notifications[0].params.changes;
    // kind 5 = create | delete: the "updated" event and the .py file are filtered out.
    assert.deepEqual(
      changes.map((change) => change.type),
      [1, 3],
    );

    manager.unregisterCapabilities(session, [{ id: "watch-1" }]);
    manager.registerCapabilities(session, [
      {
        id: "watch-2",
        method: "workspace/didChangeWatchedFiles",
        registerOptions: { watchers: [{ globPattern: "**/*.ts" }] },
      },
    ]);
    manager.fileOperations.routeEvents([{ action: "updated", path: tsPath }]);
    assert.deepEqual(notifications.at(-1).params.changes, [{ uri: C.pathToUri(tsPath), type: 2 }]);
  });

  it("routes file operations through the server's static filters", () => {
    const notifications = [];
    const markdownFilter = {
      scheme: "file",
      pattern: {
        glob: "**/*.{md,markdown}",
        matches: "file",
        options: { ignoreCase: true },
      },
    };
    const session = {
      state: "running",
      adapter: { grammarScopes: [] },
      capabilities: {
        workspace: {
          fileOperations: {
            didCreate: { filters: [markdownFilter] },
            didDelete: { filters: [markdownFilter] },
          },
        },
      },
      notify: (method, params) => notifications.push({ method, params }),
    };
    publishSession(manager, session);
    const root = path.join("C:", "project");
    manager.fileOperations.routeEvents([
      { action: "created", path: path.join(root, "New.MD") },
      { action: "created", path: path.join(root, "ignored.txt") },
      { action: "deleted", path: path.join(root, "old.markdown") },
    ]);

    assert.deepEqual(
      notifications.map(({ method }) => method),
      ["workspace/didCreateFiles", "workspace/didDeleteFiles"],
    );
    assert.deepEqual(notifications[0].params.files, [
      { uri: C.pathToUri(path.join(root, "New.MD")) },
    ]);
    assert.deepEqual(notifications[1].params.files, [
      { uri: C.pathToUri(path.join(root, "old.markdown")) },
    ]);
    manager.sessions.clear();
  });

  it("advertises exactly the file operations it routes", () => {
    assert.deepEqual(manager.buildClientCapabilities().workspace.fileOperations, {
      dynamicRegistration: false,
      willCreate: true,
      willRename: true,
      willDelete: true,
      didCreate: true,
      didRename: true,
      didDelete: true,
    });
  });

  it("routes awaitable tree-view file operations through matching server filters", async () => {
    const requests = [];
    const notifications = [];
    const filter = { scheme: "file", pattern: { glob: "**/*.ts", matches: "file" } };
    const session = {
      state: "running",
      adapter: { grammarScopes: [] },
      capabilities: {
        workspace: {
          fileOperations: {
            willRename: { filters: [filter] },
            didRename: { filters: [filter] },
          },
        },
      },
      request: async (method, params) => {
        requests.push({ method, params });
        return { changes: {} };
      },
      notify: (method, params) => notifications.push({ method, params }),
    };
    publishSession(manager, session);
    mock.method(manager.workspaceEdits, "applyWorkspaceEdits", async () => true);
    const payload = {
      files: [
        {
          oldPath: path.join("C:", "project", "before.ts"),
          newPath: path.join("C:", "project", "after.ts"),
          isDirectory: false,
        },
      ],
    };

    assert.equal(await manager.willRenameFiles(payload), true);
    manager.didRenameFiles(payload);

    assert.equal(requests[0].method, "workspace/willRenameFiles");
    assert.equal(requests[0].params.files[0].oldUri, C.pathToUri(payload.files[0].oldPath));
    assert.equal(manager.workspaceEdits.applyWorkspaceEdits.mock.callCount(), 1);
    const [edits, label, options] =
      manager.workspaceEdits.applyWorkspaceEdits.mock.calls.at(-1).arguments;
    assert.deepEqual(edits[0].edit, { changes: {} });
    assert.equal(edits[0].session, session);
    assert.equal(label, "Prepare file rename");
    assert.equal(typeof options.signal.addEventListener, "function");
    assert.equal(typeof options.beforeMutation, "function");
    assert.equal(notifications[0].method, "workspace/didRenameFiles");
    manager.sessions.clear();
  });

  it("suppresses duplicate project events for every running server", () => {
    const notifications = [];
    const filter = { pattern: { glob: "**/*.ts" } };
    for (const id of ["one", "two"]) {
      publishSession(manager, {
        state: "running",
        adapter: { grammarScopes: [] },
        capabilities: { workspace: { fileOperations: { didCreate: { filters: [filter] } } } },
        notify: (method) => notifications.push({ id, method }),
      });
    }
    const filePath = path.join("C:", "project", "new.ts");

    manager.didCreateFiles({
      paths: [filePath],
      entries: [{ path: filePath, isDirectory: false }],
    });
    manager.fileOperations.routeEvents([{ action: "created", path: filePath }]);

    assert.deepEqual(notifications, [
      { id: "one", method: "workspace/didCreateFiles" },
      { id: "two", method: "workspace/didCreateFiles" },
    ]);
    manager.sessions.clear();
  });

  it("does not apply one server's preparation when another server rejects", async () => {
    const filter = { pattern: { glob: "**/*.ts" } };
    const filePath = path.join("C:", "project", "file.ts");
    let text = "original";
    const edit = {
      changes: {
        [C.pathToUri(filePath)]: [
          {
            range: { start: { line: 0, character: 0 }, end: { line: 0, character: 8 } },
            newText: "prepared",
          },
        ],
      },
    };
    publishSession(manager, {
      state: "running",
      adapter: { grammarScopes: [] },
      capabilities: { workspace: { fileOperations: { willDelete: { filters: [filter] } } } },
      request: async () => edit,
    });
    publishSession(manager, {
      state: "running",
      adapter: { displayName: "Second", grammarScopes: [] },
      capabilities: { workspace: { fileOperations: { willDelete: { filters: [filter] } } } },
      request: async () => {
        throw new Error("not ready");
      },
    });
    mock.method(manager.workspaceEdits, "applyWorkspaceEdits", async () => {
      text = "prepared";
      return true;
    });

    assert.equal(await manager.willDeleteFiles({ paths: [filePath] }), false);

    assert.equal(text, "original");
    assert.equal(manager.workspaceEdits.applyWorkspaceEdits.mock.callCount(), 0);
    manager.sessions.clear();
  });

  it("applies non-overlapping preparations from two servers in one transaction", async () => {
    const filter = { pattern: { glob: "**/*.ts" } };
    const filePath = path.join("C:", "project", "file.ts");
    const uri = C.pathToUri(filePath);
    const editor = await lumine.workspace.buildTextEditor();
    editor.setText("one two");
    mock.method(manager.workspaceEdits, "editorForWorkspaceEdit", async () => editor);
    const responses = [
      { changes: { [uri]: [{ range: lspRange(0, 0, 3), newText: "ONE" }] } },
      { changes: { [uri]: [{ range: lspRange(0, 4, 7), newText: "TWO" }] } },
    ];
    responses.forEach((edit) =>
      publishSession(manager, {
        state: "running",
        adapter: { grammarScopes: [] },
        capabilities: { workspace: { fileOperations: { willRename: { filters: [filter] } } } },
        request: async () => edit,
      }),
    );

    const applied = await manager.willRenameFiles({
      files: [{ oldPath: filePath, newPath: path.join("C:", "project", "next.ts") }],
    });

    assert.equal(applied, true);
    assert.equal(editor.getText(), "ONE TWO");
    editor.destroy();
    manager.sessions.clear();
  });

  it("cancels a tree-view operation when a server preparation fails", async () => {
    const filePath = path.join("C:", "project", "file.ts");
    const session = {
      state: "running",
      adapter: { displayName: "TypeScript", grammarScopes: [] },
      capabilities: {
        workspace: {
          fileOperations: {
            willDelete: { filters: [{ pattern: { glob: "**/*.ts" } }] },
          },
        },
      },
      request: async () => {
        throw new Error("index unavailable");
      },
    };
    publishSession(manager, session);

    assert.equal(await manager.willDeleteFiles({ paths: [filePath] }), false);

    manager.sessions.clear();
  });
});
