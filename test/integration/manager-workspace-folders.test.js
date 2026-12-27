const { describe, it, beforeEach, afterEach, mock } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const LanguageServerManager = require("../../lib/language-server-manager");
const C = require("../../lib/protocol/converters");
const { publishSession } = require("../../spec/helpers/session-fixtures");

describe("LanguageServerManager multi-root servers", () => {
  let manager, adapter, notifications;
  const rootA = path.join(path.sep, "tmp", "a");
  const rootB = path.join(path.sep, "tmp", "b");
  const MULTI_ROOT = {
    workspace: { workspaceFolders: { supported: true, changeNotifications: true } },
  };
  const sessionAt = (rootPath, capabilities) => {
    const session = {
      adapter,
      rootPath,
      state: "running",
      capabilities,
      documents: new Map(),
      folders: new Set([rootPath]),
      ready: Promise.resolve(),
      notify: (method, params) => notifications.push({ method, params }),
      stop: mock.fn(),
    };
    publishSession(manager, session);
    return session;
  };

  beforeEach(async () => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;
    manager = new LanguageServerManager();
    notifications = [];
    adapter = { id: "test", displayName: "Test", grammarScopes: ["source.test"] };
  });
  afterEach(() => manager.deactivate());

  it("routes a descendant of the filesystem root to that project", () => {
    const projectRoot = path.parse(path.resolve("project")).root;
    const getPathsResult = [projectRoot];
    mock.method(lumine.project, "getPaths", () => getPathsResult);
    assert.equal(
      manager.rootForPath(path.join(projectRoot, "child", "file.test"), adapter),
      projectRoot,
    );
  });

  if (process.platform === "win32") {
    it("uses one route for case aliases of a Windows project", () => {
      const projectRoot = path.resolve("Project");
      const getPathsResult = [projectRoot];
      mock.method(lumine.project, "getPaths", () => getPathsResult);
      assert.equal(
        manager.rootForPath(path.join(projectRoot.toLowerCase(), "child", "file.test"), adapter),
        projectRoot,
      );
      assert.equal(
        manager.keyFor(adapter, projectRoot.toLowerCase()),
        manager.keyFor(adapter, projectRoot),
      );
    });
  }

  it("hands a second folder to a server that declares multi-root support", async () => {
    const first = sessionAt(rootA, MULTI_ROOT);
    const adopted = await manager.adoptFolder(adapter, rootB);
    // No second process: the running server is told about the folder.
    assert.equal(adopted, first);
    assert.equal(manager.sessions.get(manager.keyFor(adapter, rootB)), first);
    assert.equal(first.folders.has(rootB), true);
    assert.equal(notifications[0].method, "workspace/didChangeWorkspaceFolders");
    assert.deepEqual(
      notifications[0].params.event.added.map((f) => f.name),
      [path.basename(rootB)],
    );
    assert.deepEqual(
      manager.workspaceFolders(first).map(({ uri }) => uri),
      [C.pathToUri(rootA), C.pathToUri(rootB)],
    );
    // Two keys, one server — everything that walks the sessions must see one.
    assert.equal(manager.allSessions().length, 1);
  });

  it("adopts folders after dynamic registration and stops after it is withdrawn", async () => {
    const first = sessionAt(rootA, {});
    const method = "workspace/didChangeWorkspaceFolders";
    const registration = { id: "dynamic-folders", method };
    manager.registerCapabilities(first, [registration]);
    assert.equal(await manager.adoptFolder(adapter, rootB), first);
    assert.deepEqual(
      notifications.map((entry) => entry.method),
      [method],
    );
    manager.unregisterCapabilities(first, [registration]);
    assert.equal(await manager.adoptFolder(adapter, path.join(path.sep, "tmp", "c")), null);
    assert.equal(notifications.length, 1);
  });

  it("withdraws a static workspace folder change notification by its ID", () => {
    const first = sessionAt(rootA, {
      workspace: { workspaceFolders: { supported: true, changeNotifications: "static-folders" } },
    });
    assert.equal(manager.acceptsFolders(first), true);
    manager.unregisterCapabilities(first, [
      { id: "static-folders", method: "workspace/didChangeWorkspaceFolders" },
    ]);
    assert.equal(manager.acceptsFolders(first), false);
  });

  it("splits adopted folders when a replacement loses multi-root support", async () => {
    const session = sessionAt(rootA, MULTI_ROOT);
    await manager.adoptFolder(adapter, rootB);
    const controller = manager.controllerForSession(session);
    session.capabilities = {};

    manager.splitUnsupportedFolders(controller, session);

    assert.deepEqual([...session.folders], [rootA]);
    assert.equal(manager.controllerForRoute(adapter, rootA), controller);
    assert.notEqual(manager.controllerForRoute(adapter, rootB), controller);
    assert.equal(manager.sessions.has(manager.keyFor(adapter, rootB)), false);
  });

  it("cancels a pending controller displaced by multi-root adoption", async () => {
    const resolution = Promise.withResolvers();
    adapter.resolveServer = mock.fn(() => resolution.promise);
    const shared = sessionAt(rootA, MULTI_ROOT);
    const sharedController = manager.controllerForSession(shared);
    const displaced = manager.createController(adapter, rootB);
    displaced.explicitDemand = true;
    const hiddenRestart = displaced.restart({ force: true });

    await manager.adoptFolder(adapter, rootB);

    assert.equal(displaced.cancelled, true);
    assert.equal(manager.controllers.has(displaced), false);
    assert.equal(manager.controllerForRoute(adapter, rootB), sharedController);
    assert.equal(await hiddenRestart, null);
    resolution.resolve({ command: "too-late" });
    await globalThis.flushMicrotasks(50);
    assert.deepEqual(manager.allSessions(), [shared]);
  });

  it("starts a separate server when the running one cannot take folders", async () => {
    // No `workspaceFolders` capability: this server resolves its configuration
    // from the single root it was started with.
    sessionAt(rootA, {});
    const adopted = await manager.adoptFolder(adapter, rootB);
    assert.equal(adopted, null);
    assert.equal(manager.sessions.has(manager.keyFor(adapter, rootB)), false);
    assert.deepEqual(notifications, []);
  });

  it("refuses to adopt when the server takes the list only at initialize", async () => {
    sessionAt(rootA, { workspace: { workspaceFolders: { supported: true } } });
    assert.equal(await manager.adoptFolder(adapter, rootB), null);
  });

  it("offers the folder to a running server before resolving a new one", async () => {
    const root = lumine.project.getPaths()[0];
    const editor = await lumine.workspace.open(path.join(root, "x.test"));
    const result = Promise.resolve(null);
    adapter = {
      id: "adopt",
      displayName: "Adopt",
      grammarScopes: [editor.getGrammar().scopeName],
      resolveServer: mock.fn(() => result),
    };
    manager.adapters.set(adapter.id, adapter);
    const existing = sessionAt(rootA, MULTI_ROOT);
    existing.openEditor = mock.fn();

    await manager.attachAdapter(adapter, editor);
    // The attach path has to go through the adoption, not just be able to.
    assert.equal(adapter.resolveServer.mock.callCount(), 0);
    assert.equal(existing.folders.has(root), true);
    globalThis.assertCalledWith(existing.openEditor, editor);
    editor.destroy();
  });

  it("keeps a shared server when only one of its folders leaves the project", async () => {
    const session = sessionAt(rootA, MULTI_ROOT);
    await manager.adoptFolder(adapter, rootB);
    notifications.length = 0;
    const getPathsResult = [rootA];
    mock.method(lumine.project, "getPaths", () => getPathsResult);

    manager.reconcileProjects();
    assert.equal(session.stop.mock.callCount(), 0);
    assert.equal(manager.sessions.has(manager.keyFor(adapter, rootB)), false);
    assert.deepEqual([...session.folders], [rootA]);
    assert.deepEqual(
      notifications[0].params.event.removed.map((f) => f.name),
      [path.basename(rootB)],
    );
  });

  it("stops a shared server once its last folder leaves the project", async () => {
    const session = sessionAt(rootA, MULTI_ROOT);
    await manager.adoptFolder(adapter, rootB);
    const getPathsResult = [];
    mock.method(lumine.project, "getPaths", () => getPathsResult);

    manager.reconcileProjects();
    assert.notEqual(session.stop.mock.callCount(), 0);
    assert.equal(manager.sessions.size, 0);
  });
});

describe("LanguageServerManager workspace folder notifications", () => {
  let manager;
  beforeEach(async () => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;
    manager = new LanguageServerManager();
  });
  afterEach(() => manager.deactivate());

  it("notifies running sessions about workspace folder changes", async () => {
    const notifications = [];
    const session = {
      state: "running",
      adapter: { sessionScope: "workspace", grammarScopes: [] },
      capabilities: { workspace: { workspaceFolders: { changeNotifications: true } } },
      notify: (method, params) => notifications.push({ method, params }),
      stop: () => {},
    };
    publishSession(manager, session);
    manager.knownRoots = [];
    session.announcedProjectRoots = new Set();
    await manager.projectPathsChanged();
    const roots = lumine.project.getPaths();
    if (roots.length) {
      assert.equal(notifications[0].method, "workspace/didChangeWorkspaceFolders");
      assert.equal(notifications[0].params.event.added.length, roots.length);
    }
    assert.deepEqual(manager.knownRoots, roots);
    manager.sessions.clear();
  });
});
