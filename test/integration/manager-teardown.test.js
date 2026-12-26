const { describe, it, beforeEach, afterEach, mock } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const LanguageServerManager = require("../../lib/language-server-manager");
const ServerSession = require("../../lib/server-session");
const { publishSession } = require("../../spec/helpers/session-fixtures");

describe("LanguageServerManager teardown", () => {
  let manager;
  const add = (key, session) =>
    publishSession(
      manager,
      session,
      session.rootPath || path.resolve(key.slice(key.indexOf(":") + 1)),
    );
  const stubSession = (id) => ({
    adapter: { id, displayName: `${id} Server` },
    stop: mock.fn(),
    kill: mock.fn(),
  });

  beforeEach(() => {
    manager = new LanguageServerManager();
    // Activated for real here: the unload teardown is one of its subscriptions.
    manager.activate();
    // Reported per failure, and two of these tests cause one on purpose.
    mock.method(console, "error", () => {});
  });

  // Every test above leaves the manager torn down already; this is for the ones
  // that stop at `will-destroy`, which does not touch the subscriptions.
  afterEach(() => manager.deactivate());

  it("stops every session and empties the map", async () => {
    const first = add("a:/project", stubSession("a"));
    const second = add("b:/project", stubSession("b"));

    await manager.deactivate();

    assert.notEqual(first.stop.mock.callCount(), 0);
    assert.notEqual(second.stop.mock.callCount(), 0);
    assert.equal(manager.sessions.size, 0);
  });

  it("finishes tearing down when one session cannot be stopped", async () => {
    // A server whose pipe is already gone, and — as the package's own doubles
    // used to be — an entry that is not a session at all. Either one used to
    // reject the whole `Promise.all`, which left the map full and the manager
    // half torn down while core logged the failure and moved on.
    const result = Promise.reject(new Error("broken pipe"));
    const rejecting = add("a:/project", {
      adapter: { id: "a" },
      stop: mock.fn(() => result),
    });
    const foreign = { adapter: { id: "b" } };
    manager.sessions.set("b:/project", foreign);
    const healthy = add("c:/project", stubSession("c"));

    await manager.deactivate();

    assert.notEqual(rejecting.stop.mock.callCount(), 0);
    assert.notEqual(healthy.stop.mock.callCount(), 0);
    assert.equal(foreign.stop, undefined);
    assert.equal(manager.sessions.size, 0);
    assert.notEqual(console.error.mock.callCount(), 0);
  });

  it("drops an adapter's sessions even when one of them refuses to stop", async () => {
    // The path an ide-* package takes when it deactivates. Nothing awaits the
    // disposable it drops, so a rejection would only ever be an unhandled one.
    const adapter = {
      id: "test",
      displayName: "Test",
      grammarScopes: ["source.test"],
      resolveServer: async () => null,
    };
    manager.registerAdapter(adapter);
    const result = Promise.reject(new Error("broken pipe"));
    const rejecting = add("test:/a", {
      adapter,
      stop: mock.fn(() => result),
    });
    const healthy = add("test:/b", { adapter, stop: mock.fn() });

    await manager.unregisterAdapter(adapter);

    assert.notEqual(rejecting.stop.mock.callCount(), 0);
    assert.notEqual(healthy.stop.mock.callCount(), 0);
    assert.equal(manager.sessions.size, 0);
    assert.notEqual(console.error.mock.callCount(), 0);
  });

  it("kills the servers when the window goes away without deactivating", () => {
    // An orderly unload deactivates first, which stops the sessions properly and
    // leaves this nothing to do. What it covers is the teardown that never got
    // there — a crashed renderer being reloaded — where a server that outlives
    // its stdin would be orphaned.
    const session = add("a:/project", stubSession("a"));

    lumine.emitter.emit("will-destroy");

    assert.notEqual(session.kill.mock.callCount(), 0);
    assert.equal(session.stop.mock.callCount(), 0);
    assert.equal(manager.sessions.size, 0);
  });

  it("keeps a failing kill from stranding the rest", () => {
    const failing = add("a:/project", {
      adapter: { id: "a" },
      kill: mock.fn(() => {
        throw new Error("already gone");
      }),
    });
    const healthy = add("b:/project", stubSession("b"));

    lumine.emitter.emit("will-destroy");

    assert.notEqual(failing.kill.mock.callCount(), 0);
    assert.notEqual(healthy.kill.mock.callCount(), 0);
    assert.equal(manager.sessions.size, 0);
    assert.notEqual(console.error.mock.callCount(), 0);
  });

  it("does not kill anything a close already stopped", async () => {
    // Both paths run on a window close: `deactivate` first, from
    // `prepareToUnloadEditorWindow`, and `will-destroy` as the window goes. The
    // second must not undo the graceful shutdown the first performed.
    const session = add("a:/project", stubSession("a"));
    const fallback = mock.method(manager, "killAllSessions");

    await manager.deactivate();
    lumine.emitter.emit("will-destroy");

    assert.notEqual(session.stop.mock.callCount(), 0);
    assert.equal(session.kill.mock.callCount(), 0);
    assert.equal(fallback.mock.callCount(), 0);
  });

  it("keeps the window fallback until a pending graceful stop finishes", async () => {
    const stopped = Promise.withResolvers();
    const session = add("a:/project", {
      ...stubSession("a"),
      process: { exitCode: null, signalCode: null },
      processExited: false,
    });
    session.stop.mock.mockImplementation(() => stopped.promise);
    session.kill.mock.mockImplementation(() => {
      session.processExited = true;
      manager.didExitProcess(session);
    });

    const deactivating = manager.deactivate();
    try {
      assert.equal(session.stop.mock.callCount(), 1);
      assert.equal(session.kill.mock.callCount(), 0);

      // The editor may stop awaiting deactivation before the server has left.
      lumine.emitter.emit("will-destroy");
      lumine.emitter.emit("will-destroy");

      assert.equal(session.kill.mock.callCount(), 1);
      assert.equal(manager.sessions.size, 0);
    } finally {
      stopped.resolve();
      await deactivating;
    }

    assert.equal(session.stop.mock.callCount(), 1);
    assert.equal(session.kill.mock.callCount(), 1);
  });

  it("keeps ownership of a logically stopped live child until its real exit", async () => {
    const session = {
      adapter: { id: "live" },
      state: "running",
      processExited: false,
      process: { exitCode: null, signalCode: null },
      stop: mock.fn(async () => {
        session.state = "stopped";
        manager.didChangeSession(session);
        throw new Error("kill did not terminate child");
      }),
      kill: mock.fn(),
    };
    add("live:/project", session);

    await manager.deactivate();

    assert.notEqual(session.stop.mock.callCount(), 0);
    assert.notEqual(session.kill.mock.callCount(), 0);
    assert.equal(manager.ownedSessions.has(session), true);
    session.processExited = true;
    manager.didExitProcess(session);
    assert.equal(manager.ownedSessions.has(session), false);
  });

  it("cancels a resolving restart before the window teardown kills its source", async () => {
    const resolution = Promise.withResolvers();
    const adapter = {
      id: "a",
      displayName: "A Server",
      resolveServer: () => resolution.promise,
    };
    const rootPath = path.join(path.sep, "tmp", "project");
    const session = add("a:/project", {
      adapter,
      rootPath,
      state: "running",
      documents: new Map(),
      folders: new Set([rootPath]),
      restartCount: 0,
      failureCount: 0,
      stop: mock.fn(),
      kill: mock.fn(),
    });
    const start = mock.method(ServerSession.prototype, "start", () => {});
    const restarting = manager.restart(session);

    lumine.emitter.emit("will-destroy");
    resolution.resolve({ command: "too-late" });

    assert.equal(await restarting, null);
    assert.notEqual(session.kill.mock.callCount(), 0);
    assert.equal(start.mock.callCount(), 0);
    assert.equal(manager.controllers.size, 0);
  });
});
