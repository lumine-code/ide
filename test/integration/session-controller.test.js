const useClock = require("../../spec/helpers/use-clock");
const { describe, mock, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

describe("session controller physical process ownership", () => {
  let manager, Session, adapter, editors;
  const root = path.resolve("session-controller-project");
  const otherRoot = path.resolve("session-controller-other-project");
  const editorAt = (folder) => ({
    getPath: () => path.join(folder, "main.test"),
    getGrammar: () => ({ scopeName: "source.controller-test" }),
  });
  const childStarted = (session) => {
    session.process = { exitCode: null, signalCode: null, kill: mock.fn() };
    session.processExited = false;
  };
  const childExited = (session) => {
    session.processExited = true;
    if (session.process) session.process.exitCode = 0;
    manager.didExitProcess(session);
  };

  const waitingForExit = (session) =>
    globalThis.conditionPromise(
      () => manager.sessionExitWaiters.has(session),
      "the replacement to wait for process exit",
    );

  beforeEach(() => {
    const Manager = require("../../lib/language-server-manager");
    Session = require("../../lib/server-session");
    manager = new Manager();
    editors = [];
    const getPathsResult = [];
    mock.method(lumine.project, "getPaths", () => getPathsResult);
    mock.method(lumine.workspace, "getTextEditors", () => editors);
    mock.method(manager, "reattachAll", async () => {});
    mock.method(console, "error", () => {});
    mock.method(lumine.notifications, "addError", () => {});
    const result = { command: "test-server" };
    adapter = {
      id: "controller-test",
      displayName: "Controller Test",
      grammarScopes: ["source.controller-test"],
      resolveServer: mock.fn(async () => result),
    };
    manager.adapters.set(adapter.id, adapter);
    mock.method(Session.prototype, "stop", async function () {
      this.setState("stopped");
      childExited(this);
    });
  });
  afterEach(async () => {
    for (const session of manager.knownSessions()) childExited(session);
    await manager.deactivate();
  });

  it("waits for an obsolete starting replacement's physical exit after cleanup fails", async () => {
    const starting = Promise.withResolvers();
    const initializing = Promise.withResolvers();
    const stopping = Promise.withResolvers();
    const start = mock.method(Session.prototype, "start", function () {
      childStarted(this);
      if (start.mock.callCount() === 1) {
        starting.resolve(this);
        return initializing.promise;
      }
      this.setState("running");
      return Promise.resolve();
    });
    const original = await manager.ensureSession(adapter, root);
    await original.ready;

    const restarting = manager.restart(original);
    restarting.catch(() => {});
    const obsolete = await starting.promise;
    assert.equal(start.mock.callCount(), 2);
    obsolete.stop = mock.fn(() => {
      obsolete.setState("stopped");
      return stopping.promise;
    });
    const superseding = manager.restartAdapter(adapter);
    superseding.catch(() => {});
    assert.notEqual(obsolete.stop.mock.callCount(), 0);
    stopping.reject(new Error("obsolete child survived cleanup"));
    await waitingForExit(obsolete);

    assert.equal(adapter.resolveServer.mock.callCount(), 2);
    assert.equal(start.mock.callCount(), 2);
    assert.equal(manager.ownedSessions.has(obsolete), true);

    childExited(obsolete);
    initializing.resolve();
    await Promise.allSettled([restarting, superseding]);
    const replacement = await manager.ensureSession(adapter, root);
    await replacement.ready;
    assert.notEqual(replacement, obsolete);
    assert.equal(replacement.state, "running");
    assert.equal(start.mock.callCount(), 3);
    assert.equal(manager.ownedSessions.has(obsolete), false);
  });

  it("quarantines a failed first start for the same adapter without blocking another root", async () => {
    const editor = editorAt(root);
    editors = [editor];
    let failed;
    const start = mock.method(Session.prototype, "start", async function () {
      childStarted(this);
      if (start.mock.callCount() === 0) {
        failed = this;
        this.setState("failed", new Error("initialize failed"));
        this.stop = mock.fn(async () => {
          failed.setState("stopped");
          throw new Error("failed child survived cleanup");
        });
        throw new Error("initialize failed");
      }
      this.setState("running");
    });
    const cleanup = mock.method(manager, "stopSession");
    await manager.attachAdapter(adapter, editor);
    await cleanup.mock.calls.at(-1).result;
    assert.notEqual(failed.stop.mock.callCount(), 0);

    const attaching = manager.ensureSession(adapter, root, { editor });
    attaching.catch(() => {});
    await waitingForExit(failed);
    assert.equal(adapter.resolveServer.mock.callCount(), 1);
    assert.equal(start.mock.callCount(), 1);
    assert.equal(manager.ownedSessions.has(failed), true);

    const independent = await manager.ensureSession(adapter, otherRoot);
    await independent.ready;
    assert.equal(independent.rootPath, otherRoot);
    assert.equal(start.mock.callCount(), 2);
    assert.equal(failed.processExited, false);

    childExited(failed);
    const replacement = await attaching;
    await replacement.ready;
    assert.equal(replacement.rootPath, root);
    assert.notEqual(replacement, failed);
    assert.equal(start.mock.callCount(), 3);
  });

  it("releases a quarantined ensure when the window closes without waiting for child exit", async () => {
    let session;
    const start = mock.method(Session.prototype, "start", async function () {
      childStarted(this);
      this.setState("running");
    });
    session = await manager.ensureSession(adapter, root);
    await session.ready;
    session.stop = mock.fn(async () => {
      session.setState("stopped");
      throw new Error("child survived cleanup");
    });
    session.kill = mock.fn();
    await assert.rejects(manager.restart(session), { message: /child survived cleanup/ });

    const attaching = manager.ensureSession(adapter, root);
    await waitingForExit(session);
    assert.equal(start.mock.callCount(), 1);
    manager.killAllSessions();

    assert.equal(await attaching, null);
    assert.notEqual(session.kill.mock.callCount(), 0);
    assert.equal(session.processExited, false);
    assert.equal(manager.ownedSessions.has(session), true);
    assert.deepEqual(manager.allSessions(), []);
    childExited(session);
    assert.equal(manager.ownedSessions.has(session), false);
  });

  it("retries the current failure after an obsolete child fails during a manual restart", async (t) => {
    using clock = useClock(t);

    const resolving = Promise.withResolvers();
    const start = mock.method(Session.prototype, "start", async function () {
      childStarted(this);
      this.setState("running");
    });
    const original = await manager.ensureSession(adapter, root);
    await original.ready;
    const controller = manager.controllerForSession(original);
    const entered = Promise.withResolvers();
    adapter.resolveServer.mock.mockImplementation(() => {
      entered.resolve();
      return resolving.promise;
    });

    const restarting = manager.restart(original);
    await entered.promise;
    original.setState("failed", new Error("old generation crashed"));
    // Failure reports may still reference a child after its restart began.
    controller.lastFailedSession = original;
    manager.scheduleRestart(original);

    assert.equal(controller.retryTimer, null);
    assert.equal(controller.retrySource, null);
    assert.equal(original.failureCount, 0);
    resolving.resolve({ command: "replacement-server" });
    const replacement = await restarting;
    assert.equal(controller.lastFailedSession, null);

    // Late automatic requests from the old source cannot replace this child.
    assert.equal(await controller.restart({ retry: true, source: original }), replacement);
    assert.equal(start.mock.callCount(), 2);
    replacement.setState("failed", new Error("current generation crashed"));
    manager.scheduleRestart(replacement);

    assert.equal(controller.retrySource, replacement);
    assert.notEqual(controller.retryTimer, null);
    assert.equal(replacement.failureCount, 1);
    clock.tick(1000);
    const retriedSession = await controller.restartPromise;

    const retried = manager.sessionForRoute(adapter, root);
    assert.equal(retried, retriedSession);
    assert.notEqual(retried, replacement);
    assert.equal(retried.state, "running");
    assert.equal(start.mock.callCount(), 3);
    assert.equal(retried.failureCount, 1);
    assert.equal(controller.retryTimer, null);
    assert.equal(controller.retrySource, null);
  });

  it("does not start a child disconnected synchronously during its publication", async () => {
    const start = mock.method(Session.prototype, "start", async function () {
      childStarted(this);
      this.setState("running");
    });
    let published, disconnecting;
    const subscription = manager.onDidChangeSession(({ session, state }) => {
      if (state !== "starting" || published) return;
      published = session;
      disconnecting = manager.disconnect(session);
      disconnecting.catch(() => {});
    });

    const session = await manager.ensureSession(adapter, root);
    await disconnecting;

    assert.notEqual(published, undefined);
    assert.equal(session, null);
    assert.equal(start.mock.callCount(), 0);
    assert.equal(Session.prototype.stop.mock.callCount(), 1);
    assert.equal(published.state, "stopped");
    assert.deepEqual(manager.allSessions(), []);
    subscription.dispose();
  });

  it("joins a synchronous restart during publication without starting the superseded child", async () => {
    const started = [];
    mock.method(Session.prototype, "start", async function () {
      started.push(this);
      childStarted(this);
      this.setState("running");
    });
    let published, restarting;
    const subscription = manager.onDidChangeSession(({ session, state }) => {
      if (state !== "starting" || published) return;
      published = session;
      restarting = manager.restart(session);
      restarting.catch(() => {});
    });

    const session = await manager.ensureSession(adapter, root);
    const replacement = await restarting;

    assert.equal(session, replacement);
    assert.notEqual(replacement, published);
    assert.equal(replacement.state, "running");
    assert.deepEqual(started, [replacement]);
    assert.equal(published.state, "stopped");
    assert.equal(manager.sessionForRoute(adapter, root), replacement);
    assert.equal(Session.prototype.stop.mock.callCount(), 1);
    subscription.dispose();
  });

  it("retires an unstarted child when its initiating editor closes during publication", async () => {
    let destroyed = false;
    const editor = { ...editorAt(root), isDestroyed: () => destroyed };
    editors = [editor];
    const start = mock.method(Session.prototype, "start", async function () {
      childStarted(this);
      this.setState("running");
    });
    let published;
    const subscription = manager.onDidChangeSession(({ session, state }) => {
      if (state !== "starting" || published) return;
      published = session;
      destroyed = true;
    });

    const session = await manager.ensureSession(adapter, root, { editor });

    assert.equal(session, null);
    assert.equal(start.mock.callCount(), 0);
    assert.equal(Session.prototype.stop.mock.callCount(), 1);
    assert.equal(published.state, "stopped");
    assert.equal(manager.controllerForRoute(adapter, root), null);
    assert.equal(manager.controllers.size, 0);
    assert.deepEqual(manager.allSessions(), []);
    subscription.dispose();
  });

  it("cleans the protocol model when an adapter unregisters after its child already exited", async () => {
    mock.method(Session.prototype, "start", async function () {
      childStarted(this);
      this.setState("running");
    });
    const session = await manager.ensureSession(adapter, root);
    await session.ready;
    const dispose = mock.fn();
    session.connection = { dispose };
    session.documents.set("file:///controller-test/main.test", {
      uri: "file:///controller-test/main.test",
    });
    session.stop = mock.fn(async () => {
      session.connection.dispose();
      session.documents.clear();
      session.setState("stopped");
    });

    childExited(session);
    assert.equal(manager.ownedSessions.has(session), false);
    assert.equal(dispose.mock.callCount(), 0);

    await manager.unregisterAdapter(adapter);

    assert.equal(session.stop.mock.callCount(), 1);
    assert.equal(dispose.mock.callCount(), 1);
    assert.equal(session.documents.size, 0);
    assert.equal(session.state, "stopped");
    assert.equal(manager.controllers.size, 0);
    assert.deepEqual(manager.allSessions(), []);
  });
});
