const { describe, it, beforeEach, afterEach, mock } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const LanguageServerManager = require("../../lib/language-server-manager");
const ServerSession = require("../../lib/server-session");
const C = require("../../lib/protocol/converters");
const { publishSession } = require("../../spec/helpers/session-fixtures");
const useClock = require("../../spec/helpers/use-clock");

describe("LanguageServerManager session lifetime", () => {
  let manager;
  const sessionAt = (
    rootPath,
    adapter = { id: "test", displayName: "Test", grammarScopes: ["source.test"] },
  ) => {
    const session = {
      adapter,
      rootPath,
      state: "running",
      documents: new Map(),
      folders: new Set([rootPath]),
      stop: mock.fn(async () => {
        session.state = "stopped";
      }),
    };
    publishSession(manager, session);
    return session;
  };

  beforeEach(async () => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;
    manager = new LanguageServerManager();
  });
  afterEach(() => manager.deactivate());

  it("reclaims a session rooted outside the project once its last editor closes", (t) => {
    using clock = useClock(t);

    // What opening a lone file with no project folder produces: the root is
    // the file's own directory, so nothing will ever ask for this session
    // again.
    const session = sessionAt(path.join(path.sep, "tmp", "loose"));
    manager.didCloseDocument(session);
    clock.tick(1000);
    assert.notEqual(session.stop.mock.callCount(), 0);
    assert.equal(manager.sessions.size, 0);
  });

  it("reclaims one that cannot be stopped without rejecting at nobody", async (t) => {
    using clock = useClock(t);

    // The reclaim runs from a timer, so a rejection here reaches no caller and
    // would be reported to the user as an unhandled one instead.
    mock.method(console, "error", () => {});
    const reclaim = mock.method(manager, "reclaim");
    const session = sessionAt(path.join(path.sep, "tmp", "loose"));
    session.stop.mock.mockImplementation(async () => {
      throw new Error("broken pipe");
    });

    manager.didCloseDocument(session);
    clock.tick(1000);
    await reclaim.mock.calls.at(-1).result;

    assert.notEqual(session.stop.mock.callCount(), 0);
    assert.equal(manager.sessions.size, 0);
    assert.notEqual(console.error.mock.callCount(), 0);
  });

  it("keeps a session rooted at a project path warm", (t) => {
    using clock = useClock(t);

    const [root] = lumine.project.getPaths();
    assert.notEqual(root, undefined);
    const session = sessionAt(root);
    manager.didCloseDocument(session);
    clock.tick(1000);
    // Reopening a file in the project must not pay for another server start.
    assert.equal(session.stop.mock.callCount(), 0);
    assert.equal(manager.sessions.size, 1);
  });

  it("keeps a session whose documents came back before the grace period", (t) => {
    using clock = useClock(t);

    const session = sessionAt(path.join(path.sep, "tmp", "loose"));
    manager.didCloseDocument(session);
    // A save under a new name closes and reopens the document.
    session.documents.set("file:///tmp/loose/a.test", {});
    clock.tick(1000);
    assert.equal(session.stop.mock.callCount(), 0);
  });

  it("gives an editor a new server when its root leaves the project", async () => {
    const editor = await lumine.workspace.open(path.join(lumine.project.getPaths()[0], "a.test"));
    mock.method(manager, "reattachEditor", () => {});
    mock.method(manager, "attachEditor", () => {});

    // The session serving it was stopped by reconcileProjects when the root
    // went away, leaving the still-open editor with nothing.
    manager.rerouteEditorsToTheirRoots();
    globalThis.assertCalledWith(manager.attachEditor, editor);
    editor.destroy();
  });

  it("moves an editor onto the session of the root it just gained", async () => {
    const filePath = path.join(lumine.project.getPaths()[0], "b.test");
    const editor = await lumine.workspace.open(filePath);
    // Attached to a session keyed to its own directory, as it would be when
    // opened before any project folder existed.
    const loose = sessionAt(path.dirname(filePath));
    loose.documents.set(C.uriKey(require("url").pathToFileURL(filePath).href), {});
    mock.method(manager, "reattachEditor", () => {});

    manager.rerouteEditorsToTheirRoots();
    globalThis.assertCalledWith(manager.reattachEditor, editor);
    editor.destroy();
  });

  it("leaves an editor alone when its root did not change", async () => {
    const filePath = path.join(lumine.project.getPaths()[0], "c.test");
    const editor = await lumine.workspace.open(filePath);
    const adapter = {
      id: "test",
      displayName: "Test",
      grammarScopes: [editor.getGrammar().scopeName],
      resolveServer: async () => null,
    };
    manager.registerAdapter(adapter);
    const root = lumine.project.getPaths()[0];
    const session = sessionAt(root, adapter);
    session.documents.set(C.uriKey(require("url").pathToFileURL(filePath).href), {});
    mock.method(manager, "reattachEditor", () => {});
    mock.method(manager, "attachEditor", () => {});

    // Already on the right session: no didClose/didOpen churn for every open
    // editor each time a folder is added.
    manager.rerouteEditorsToTheirRoots();
    assert.equal(manager.reattachEditor.mock.callCount(), 0);
    assert.equal(manager.attachEditor.mock.callCount(), 0);
    editor.destroy();
  });

  it("reroutes editors whenever the project paths change", () => {
    mock.method(manager, "rerouteEditorsToTheirRoots", () => {});
    manager.knownRoots = [];
    manager.projectPathsChanged();
    assert.notEqual(manager.rerouteEditorsToTheirRoots.mock.callCount(), 0);
  });

  it("keeps one session for a workspace-scoped adapter however the roots move", () => {
    const adapter = {
      id: "ws",
      displayName: "Workspace",
      grammarScopes: ["source.test"],
      sessionScope: "workspace",
      resolveServer: async () => null,
    };
    const [root] = lumine.project.getPaths();
    const other = path.join(path.sep, "tmp", "other");
    // The identity of a window-wide server must not depend on which root
    // happens to sort first, or removing a folder silently starts a second one.
    assert.equal(manager.keyFor(adapter, root), manager.keyFor(adapter, other));
    assert.notEqual(
      manager.keyFor({ ...adapter, sessionScope: undefined }, root),
      manager.keyFor({ ...adapter, sessionScope: undefined }, other),
    );
  });

  it("keeps a workspace-scoped session warm although its own root left", (t) => {
    using clock = useClock(t);

    const session = sessionAt(path.join(path.sep, "tmp", "gone"));
    session.adapter.sessionScope = "workspace";
    assert.ok(lumine.project.getPaths().length > 0);
    manager.didCloseDocument(session);
    clock.tick(1000);
    // It still answers for the roots that remain.
    assert.equal(session.stop.mock.callCount(), 0);
  });

  it("drops pending checks when the package deactivates", async () => {
    const session = sessionAt(path.join(path.sep, "tmp", "loose"));
    const controller = manager.controllerForSession(session);
    manager.didCloseDocument(session);
    assert.notEqual(controller.idleTimer, null);
    await manager.deactivate();
    assert.equal(controller.idleTimer, null);
  });

  it("cancels a pending first resolution when its project root is removed", async () => {
    const resolution = Promise.withResolvers();
    const [root] = lumine.project.getPaths();
    const adapter = {
      id: "pending",
      displayName: "Pending",
      grammarScopes: ["source.pending-never-open"],
      resolveServer: () => resolution.promise,
    };
    manager.registerAdapter(adapter);
    manager.knownRoots = [root];
    const starting = manager.ensureSession(adapter, root);
    const start = mock.method(ServerSession.prototype, "start", () => {});
    const getPathsResult = [];
    mock.method(lumine.project, "getPaths", () => getPathsResult);

    manager.projectPathsChanged();
    resolution.resolve({ command: "too-late" });

    assert.equal(await starting, null);
    assert.equal(start.mock.callCount(), 0);
    assert.equal(manager.controllers.size, 0);
  });

  it("keeps a pending resolution when an unrelated project root changes", async () => {
    const resolution = Promise.withResolvers();
    const root = path.join(path.sep, "tmp", "kept");
    const other = path.join(path.sep, "tmp", "other");
    const adapter = {
      id: "pending",
      displayName: "Pending",
      grammarScopes: ["source.pending-never-open"],
      resolveServer: () => resolution.promise,
    };
    manager.registerAdapter(adapter);
    manager.knownRoots = [root];
    const getPathsResult = [root, other];
    mock.method(lumine.project, "getPaths", () => getPathsResult);
    mock.method(ServerSession.prototype, "start", async function () {
      this.state = "running";
    });
    const starting = manager.ensureSession(adapter, root);

    manager.projectPathsChanged();
    resolution.resolve({ command: "server" });

    const session = await starting;
    assert.notEqual(session, null);
    assert.equal(session.rootPath, root);
    assert.equal(manager.sessionForRoute(adapter, root), session);
  });
});
