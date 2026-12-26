const { describe, it, beforeEach, afterEach, mock } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const LanguageServerManager = require("../../lib/language-server-manager");
const ServerSession = require("../../lib/server-session");
const { publishSession, failedSession } = require("../../spec/helpers/session-fixtures");
const useClock = require("../../spec/helpers/use-clock");

describe("LanguageServerManager automatic retries", () => {
  let manager;
  beforeEach(() => {
    manager = new LanguageServerManager();
  });
  afterEach(() => manager.deactivate());

  afterEach(() => lumine.config.unset("ide.restartLimit"));

  it("says so once when a server has exited more often than it may be restarted", () => {
    // Giving up was silent: the retries stopped, the status item read "failed",
    // and the reason sat unread in the log.
    lumine.config.set("ide.restartLimit", 2);
    const session = failedSession({ failureCount: 2 });
    publishSession(manager, session);
    const exhausted = [];
    manager.onDidExhaustRestarts((event) => exhausted.push(event.session));

    manager.scheduleRestart(session);
    // Every later exit reaches this again; the user is told once.
    manager.scheduleRestart(session);
    manager.scheduleRestart(session);

    assert.deepEqual(exhausted, [session]);
  });

  it("keeps quiet while it still has restarts left", () => {
    lumine.config.set("ide.restartLimit", 3);
    const session = failedSession();
    publishSession(manager, session);
    const exhausted = [];
    manager.onDidExhaustRestarts((event) => exhausted.push(event.session));
    manager.scheduleRestart(session);
    assert.deepEqual(exhausted, []);
    assert.equal(session.failureCount, 1);
  });

  it("gives up on a server that dies on every start", async (t) => {
    using clock = useClock(t);

    // The failure run used to live on the session, and a restart replaces the
    // session, so the run was never longer than one: the status bar read
    // "failed", the details read "restarted 1×", and the limit was never
    // reached however often the server died. Driven through the real restart,
    // since carrying the run across the replacements is the whole fix.
    lumine.config.set("ide.restartLimit", 3);
    mock.method(ServerSession.prototype, "start", async function () {
      // What a server that dies during the handshake leaves behind: a failed
      // session, and a rejection for whoever asked for the start.
      this.setState("failed", new Error("Server exited (1)"));
      throw new Error("Server exited (1)");
    });
    const launch = { command: "does-not-exist" };
    const adapter = {
      id: "test",
      displayName: "Test Language Server",
      grammarScopes: ["source.test"],
      resolveServer: async () => launch,
    };
    const rootPath = path.join(path.sep, "tmp", "project");
    const session = new ServerSession(manager, adapter, rootPath, launch);
    publishSession(manager, session);
    const exhausted = [];
    manager.onDidExhaustRestarts((event) => exhausted.push(event.session));

    manager.scheduleRestart(session);
    // Longer than the longest backoff, so each round is one whole retry.
    for (let round = 0; round < 5; round++) {
      clock.tick(30000);
      await globalThis.flushMicrotasks(50);
    }

    assert.equal(exhausted.length, 1);
    // Three restarts, each of which died again — which is what the user is
    // told, and what the details report about the server that is left.
    assert.equal(exhausted[0].failureCount, 3);
    assert.equal(exhausted[0].restartCount, 3);
    // And nothing keeps trying behind the notification.
    assert.equal(manager.controllerForSession(session).retryTimer, null);
    assert.equal(manager.controllerForSession(session).retrySource, null);
  });

  it("starts a fresh run for a restart somebody asked for", async () => {
    // The user acted — installed the binary, corrected a setting — and what
    // they fixed deserves the same patience the first start had.
    mock.method(ServerSession.prototype, "start", async function () {
      this.setState("running");
    });
    const launch = { command: "server" };
    const adapter = {
      id: "test",
      displayName: "Test Language Server",
      grammarScopes: ["source.test"],
      resolveServer: async () => launch,
    };
    const rootPath = path.join(path.sep, "tmp", "project");
    const key = manager.keyFor(adapter, rootPath);
    const session = new ServerSession(manager, adapter, rootPath, launch);
    session.restartCount = 4;
    session.failureCount = 2;
    publishSession(manager, session);

    const restarted = await manager.restart(session);
    assert.notEqual(restarted, null);

    const replacement = manager.sessions.get(key);
    assert.notEqual(replacement, session);
    // Still the same server as far as the details are concerned.
    assert.equal(replacement.restartCount, 5);
    assert.equal(replacement.failureCount, 0);
  });

  for (const [title, uptime, exhausted] of [
    ["gives a server that stayed up its retries back", 60000, false],
    ["holds a server that only just started to its remaining retries", 5000, true],
  ]) {
    it(title, (t) => {
      using clock = useClock(t);
      lumine.config.set("ide.restartLimit", 3);
      const session = failedSession({ failureCount: 3, runningSince: Date.now() });
      publishSession(manager, session);
      const notices = [];
      manager.onDidExhaustRestarts((event) => notices.push(event.session));
      clock.tick(uptime);
      manager.scheduleRestart(session);
      assert.deepEqual(notices, exhausted ? [session] : []);
      if (!exhausted) assert.equal(session.failureCount, 1);
    });
  }

  it("keeps one retry in flight for a session", () => {
    // A start that fails is reported by the exit handler and by the caller that
    // awaited it. Two timers for one session would double the servers with
    // every round.
    lumine.config.set("ide.restartLimit", 3);
    const session = failedSession();
    publishSession(manager, session);

    manager.scheduleRestart(session);
    const controller = manager.controllerForSession(session);
    const retryTimer = controller.retryTimer;
    manager.scheduleRestart(session);

    assert.notEqual(controller.retryTimer, null);
    assert.equal(controller.retryTimer, retryTimer);
    assert.equal(controller.retrySource, session);
    assert.equal(session.failureCount, 1);
  });

  it("drops a pending retry when the session is forgotten", (t) => {
    using clock = useClock(t);

    lumine.config.set("ide.restartLimit", 3);
    const session = failedSession();
    publishSession(manager, session);
    const controller = manager.controllerForSession(session);
    mock.method(controller, "restart", () => {});

    manager.scheduleRestart(session);
    manager.forget(session);
    clock.tick(30000);

    assert.equal(controller.restart.mock.callCount(), 0);
    assert.equal(controller.retryTimer, null);
    assert.equal(controller.retrySource, null);
  });

  it("declines to restart a server the adapter says is not installed", async () => {
    // `null` is the documented way for an adapter to say the binary is gone,
    // and attaching honours it by starting nothing. Restarting used to build a
    // session around no launch and start it, which failed deep inside with
    // "Cannot destructure property 'command' of 'this.launch'" — a message that
    // says nothing about the binary.
    const adapter = {
      id: "test",
      displayName: "Test Language Server",
      grammarScopes: ["source.test"],
      resolveServer: async () => null,
    };
    const session = {
      adapter,
      rootPath: path.join(path.sep, "tmp", "project"),
      state: "running",
      documents: new Map(),
      folders: new Set(),
      stop: mock.fn(async () => {}),
    };
    publishSession(manager, session);

    let result;
    let thrown = null;
    try {
      result = await manager.restart(session);
    } catch (error) {
      thrown = error;
    }

    assert.equal(thrown, null);
    assert.equal(result, null);
    assert.notEqual(session.stop.mock.callCount(), 0);
    // Forgotten, so the crash-retry loop stops rather than failing forever.
    assert.deepEqual(manager.keysFor(session), []);
    assert.ok(manager.getLog("test").includes("not available"));
  });
});
