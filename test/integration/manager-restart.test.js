const { describe, it, beforeEach, afterEach, mock } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const LanguageServerManager = require("../../lib/language-server-manager");
const ServerSession = require("../../lib/server-session");
const { publishRunningSession } = require("../../spec/helpers/session-fixtures");

describe("LanguageServerManager replacement preflight", () => {
  let manager;
  beforeEach(() => {
    manager = new LanguageServerManager();
  });
  afterEach(() => manager.deactivate());

  it("shares one restart operation for concurrent callers", async () => {
    const resolution = Promise.withResolvers();
    const adapter = {
      id: "test",
      displayName: "Test Language Server",
      grammarScopes: ["source.test"],
      resolveServer: mock.fn(() => resolution.promise),
    };
    const rootPath = path.join(path.sep, "tmp", "project");
    const session = publishRunningSession(manager, adapter, rootPath);
    mock.method(ServerSession.prototype, "start", async function () {
      this.state = "running";
    });
    mock.method(ServerSession.prototype, "stop", async function () {
      this.state = "stopped";
    });
    mock.method(manager, "reattachAll", async () => {});

    const first = manager.restart(session);
    const concurrent = manager.restart(session);
    assert.equal(concurrent, first);
    await globalThis.flushMicrotasks(50);
    assert.equal(adapter.resolveServer.mock.callCount(), 1);
    resolution.resolve({ command: "server" });

    const replacement = await first;
    assert.notEqual(replacement, session);
    assert.equal(session.stop.mock.callCount(), 1);
    assert.equal(ServerSession.prototype.start.mock.callCount(), 1);
    assert.notEqual(manager.restart(session), first);
    assert.equal(await manager.restart(session), null);
  });

  it("restarts after exit delivery times out once the old process has exited", async () => {
    const adapter = {
      id: "test",
      displayName: "Test Language Server",
      grammarScopes: ["source.test"],
      resolveServer: async () => ({ command: "server" }),
    };
    manager.registerAdapter(adapter);
    const rootPath = path.join(path.sep, "tmp", "project");
    const timeout = Object.assign(new Error("Timed out after 1000ms"), {
      exitNotificationTimedOut: true,
    });
    const session = publishRunningSession(manager, adapter, rootPath, {
      processExited: true,
      process: { exitCode: 0, signalCode: null },
      stop: mock.fn(async () => {
        throw timeout;
      }),
    });
    mock.method(ServerSession.prototype, "start", async function () {
      this.state = "running";
    });
    mock.method(ServerSession.prototype, "stop", async function () {
      this.state = "stopped";
    });
    mock.method(manager, "reattachAll", async () => {});
    const notification = mock.method(lumine.notifications, "addError", () => {});

    const [replacement] = await manager.restartAdapter(adapter, { reportErrors: true });
    await globalThis.flushMicrotasks(50);

    assert.notEqual(replacement, session);
    assert.equal(replacement.state, "running");
    assert.equal(notification.mock.callCount(), 0);
    assert.ok(
      manager
        .getLog("test")
        .includes("Exit notification timed out; continuing restart after process exit"),
    );
  });

  it("keeps the healthy server when preparing its replacement fails", async () => {
    const adapter = {
      id: "test",
      displayName: "Test Language Server",
      grammarScopes: ["source.test"],
      resolveServer: async () => {
        throw new Error("bad configured path");
      },
    };
    const rootPath = path.join(path.sep, "tmp", "project");
    const session = publishRunningSession(manager, adapter, rootPath, { stop: mock.fn() });

    await assert.rejects(manager.restart(session), { message: /bad configured path/ });
    assert.equal(session.stop.mock.callCount(), 0);
    assert.equal(manager.sessionForRoute(adapter, rootPath), session);
  });

  it("cleans up a replacement whose start rejects before surfacing the error", async () => {
    const adapter = {
      id: "test",
      displayName: "Test Language Server",
      grammarScopes: ["source.test"],
      resolveServer: async () => ({ command: "server" }),
    };
    const rootPath = path.join(path.sep, "tmp", "project");
    const session = publishRunningSession(manager, adapter, rootPath);
    const startResult = new Error("initialize failed");
    mock.method(ServerSession.prototype, "start", async () => {
      throw startResult;
    });
    const stop = mock.method(ServerSession.prototype, "stop", async function () {
      this.state = "stopped";
    });

    await assert.rejects(manager.restart(session), { message: /initialize failed/ });

    assert.equal(stop.mock.callCount(), 1);
    assert.equal(stop.mock.calls.at(-1).this.state, "stopped");
    assert.deepEqual(manager.allSessions(), []);
  });

  it("preflights initialization options and settings before stopping the old server", async () => {
    const order = [];
    const adapter = {
      id: "test",
      displayName: "Test Language Server",
      grammarScopes: ["source.test"],
      resolveServer: async () => {
        order.push("resolve");
        return { command: "server" };
      },
      getInitializationOptions: async () => {
        order.push("initializationOptions");
        return { mode: "new" };
      },
      getSettings: async () => {
        order.push("settings");
        throw new Error("invalid settings");
      },
    };
    const rootPath = path.join(path.sep, "tmp", "project");
    const session = publishRunningSession(manager, adapter, rootPath, {
      stop: mock.fn(async () => order.push("stop")),
    });

    await assert.rejects(manager.restart(session), { message: /invalid settings/ });

    assert.deepEqual(order, ["resolve", "initializationOptions", "settings"]);
    assert.equal(session.stop.mock.callCount(), 0);
    assert.equal(manager.sessionForRoute(adapter, rootPath), session);
  });

  it("does not reattach an adapter whose restart round failed", async () => {
    const restartFailure = new Error("restart preflight failed");
    const adapter = {
      id: "test",
      displayName: "Test Language Server",
      grammarScopes: ["source.restart-failure"],
      resolveServer: mock.fn(async () => {
        throw restartFailure;
      }),
    };
    manager.registerAdapter(adapter);
    const rootPath = path.join(path.sep, "tmp", "project");
    const session = publishRunningSession(manager, adapter, rootPath, { stop: mock.fn() });
    const reattach = mock.method(manager, "reattachAll", async () => {});
    const notification = mock.method(lumine.notifications, "addError", () => {});

    const restarting = manager.restartAdapter(adapter, { reportErrors: true });
    await assert.rejects(restarting, { message: /restart preflight failed/ });
    await globalThis.flushMicrotasks(50);

    assert.equal(adapter.resolveServer.mock.callCount(), 1);
    assert.equal(session.stop.mock.callCount(), 0);
    assert.equal(reattach.mock.callCount(), 0);
    assert.equal(notification.mock.callCount(), 1);
  });
});
