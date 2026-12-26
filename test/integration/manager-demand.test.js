const { describe, it, beforeEach, afterEach, mock } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const LanguageServerManager = require("../../lib/language-server-manager");
const ServerSession = require("../../lib/server-session");
const { publishRunningSession } = require("../../spec/helpers/session-fixtures");

describe("LanguageServerManager controller demand", () => {
  let manager;
  beforeEach(() => {
    manager = new LanguageServerManager();
  });
  afterEach(() => manager.deactivate());

  it("cancels a restart that is still resolving when the server is disconnected", async () => {
    const resolution = Promise.withResolvers();
    const adapter = {
      id: "test",
      displayName: "Test Language Server",
      grammarScopes: ["source.test"],
      resolveServer: () => resolution.promise,
    };
    const rootPath = path.join(path.sep, "tmp", "project");
    const session = publishRunningSession(manager, adapter, rootPath);
    const start = mock.method(ServerSession.prototype, "start", () => {});

    const restarting = manager.restart(session);
    await manager.disconnect(session);
    resolution.resolve({ command: "too-late" });

    assert.equal(await restarting, null);
    assert.equal(start.mock.callCount(), 0);
    assert.deepEqual(manager.allSessions(), []);
    assert.equal(manager.controllers.size, 0);
  });

  it("starts a previously unavailable controller after an adapter restart", async () => {
    let available = false;
    const adapter = {
      id: "test",
      displayName: "Test Language Server",
      grammarScopes: ["source.test"],
      restartKeyPaths: ["test.serverPath"],
      resolveServer: async () => (available ? { command: "server" } : null),
    };
    manager.registerAdapter(adapter);
    const rootPath = path.join(path.sep, "tmp", "project");
    assert.equal(await manager.ensureSession(adapter, rootPath), null);
    mock.method(ServerSession.prototype, "start", async function () {
      this.state = "running";
    });
    mock.method(ServerSession.prototype, "stop", async function () {
      this.state = "stopped";
    });
    available = true;

    await manager.restartAdapter(adapter);

    assert.equal(manager.sessionForRoute(adapter, rootPath)?.state, "running");
  });

  it("does not start a pending project controller after its last editor closes", async () => {
    const resolution = Promise.withResolvers();
    let open = true;
    const rootPath = lumine.project.getPaths()[0];
    await lumine.project.getWatcherPromise(rootPath);
    const filePath = path.join(rootPath, "pending.test");
    const editor = {
      getPath: () => filePath,
      getGrammar: () => ({ scopeName: "source.pending" }),
    };
    const adapter = {
      id: "test",
      displayName: "Test Language Server",
      grammarScopes: ["source.pending"],
      resolveServer: mock.fn(() => resolution.promise),
    };
    manager.adapters.set(adapter.id, adapter);
    mock.method(lumine.workspace, "getTextEditors", () => (open ? [editor] : []));
    const start = mock.method(ServerSession.prototype, "start", () => {});

    const starting = manager.ensureSession(adapter, rootPath, { filePath });
    await globalThis.flushMicrotasks(50);
    assert.notEqual(adapter.resolveServer.mock.callCount(), 0);
    open = false;
    manager.pruneUndemandedControllers();

    assert.equal(await starting, null);
    resolution.resolve({ command: "too-late" });
    await globalThis.flushMicrotasks(50);
    assert.equal(start.mock.callCount(), 0);
    assert.equal(manager.controllers.size, 0);
  });

  it("does not revive an unavailable project controller after its demand closes", async () => {
    let open = true;
    let resolves = 0;
    const rootPath = lumine.project.getPaths()[0];
    const filePath = path.join(rootPath, "main.test");
    const editor = {
      getPath: () => filePath,
      getGrammar: () => ({ scopeName: "source.unavailable" }),
    };
    const adapter = {
      id: "test",
      displayName: "Test Language Server",
      grammarScopes: ["source.unavailable"],
      resolveServer: async () => {
        resolves++;
        return null;
      },
    };
    manager.adapters.set(adapter.id, adapter);
    mock.method(lumine.workspace, "getTextEditors", () => (open ? [editor] : []));

    assert.equal(await manager.ensureSession(adapter, rootPath, { filePath }), null);
    assert.equal(manager.controllers.size, 1);
    open = false;
    await manager.restartAdapter(adapter);

    assert.equal(resolves, 1);
    assert.equal(manager.controllers.size, 0);
    assert.deepEqual(manager.allSessions(), []);
  });

  it("does not let a late resolver from an unregistered adapter replace its successor", async () => {
    const oldResolution = Promise.withResolvers();
    const oldAdapter = {
      id: "test",
      displayName: "Old Test",
      grammarScopes: ["source.test"],
      resolveServer: () => oldResolution.promise,
    };
    manager.registerAdapter(oldAdapter);
    const rootPath = path.join(path.sep, "tmp", "project");
    const oldEnsure = manager.ensureSession(oldAdapter, rootPath);
    await manager.unregisterAdapter(oldAdapter);

    const newAdapter = {
      id: "test",
      displayName: "New Test",
      grammarScopes: ["source.test"],
      resolveServer: async () => ({ command: "new-server" }),
    };
    manager.registerAdapter(newAdapter);
    mock.method(ServerSession.prototype, "start", async function () {
      this.state = "running";
    });
    mock.method(ServerSession.prototype, "stop", async function () {
      this.state = "stopped";
    });
    const current = await manager.ensureSession(newAdapter, rootPath);
    oldResolution.resolve({ command: "old-server" });

    assert.equal(await oldEnsure, null);
    assert.equal(manager.sessionForRoute(newAdapter, rootPath), current);
    assert.equal(manager.sessionForRoute(oldAdapter, rootPath), null);
    assert.equal(current.launch.command, "new-server");
  });
});
