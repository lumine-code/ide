const { describe, it, beforeEach, afterEach, mock } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const LanguageServerManager = require("../../lib/language-server-manager");
const ServerSession = require("../../lib/server-session");
const C = require("../../lib/protocol/converters");
const { publishRunningSession } = require("../../spec/helpers/session-fixtures");
const useClock = require("../../spec/helpers/use-clock");

describe("LanguageServerManager concurrent replacements", () => {
  let manager;
  beforeEach(() => {
    manager = new LanguageServerManager();
  });
  afterEach(() => manager.deactivate());

  it("actively cancels a starting replacement when a newer generation arrives", async () => {
    const hangingStart = Promise.withResolvers();
    let firstReplacement;
    let starts = 0;
    const adapter = {
      id: "test",
      displayName: "Test Language Server",
      grammarScopes: ["source.test"],
      resolveServer: async () => ({ command: `server-${starts + 1}` }),
    };
    const rootPath = path.join(path.sep, "tmp", "project");
    const session = publishRunningSession(manager, adapter, rootPath);
    mock.method(ServerSession.prototype, "start", function () {
      starts++;
      if (starts === 1) {
        firstReplacement = this;
        return hangingStart.promise;
      }
      this.state = "running";
      return Promise.resolve();
    });
    const stop = mock.method(ServerSession.prototype, "stop", function () {
      this.state = "stopped";
      if (this === firstReplacement) hangingStart.resolve();
      return Promise.resolve();
    });
    mock.method(manager, "reattachAll", async () => {});

    const restarting = manager.restart(session);
    await globalThis.flushMicrotasks(50);
    assert.equal(starts, 1);
    const controller = manager.controllerForSession(firstReplacement);
    const joined = controller.restart({ force: true });

    assert.equal(joined, restarting);
    globalThis.assertCalledWith(stop);
    assert.equal(firstReplacement.state, "stopped");
    const replacement = await restarting;
    assert.equal(starts, 2);
    assert.notEqual(replacement, firstReplacement);
    assert.equal(replacement.state, "running");
  });

  it("discards a resolved launch when a newer restart generation exists", async () => {
    const firstResolution = Promise.withResolvers();
    let calls = 0;
    const adapter = {
      id: "test",
      displayName: "Test Language Server",
      grammarScopes: ["source.restart-generation"],
      resolveServer: () => (++calls === 1 ? firstResolution.promise : { command: "new-server" }),
    };
    const rootPath = path.join(path.sep, "tmp", "project");
    mock.method(manager, "reattachAll", async () => {});
    manager.registerAdapter(adapter);
    const session = publishRunningSession(manager, adapter, rootPath);
    mock.method(ServerSession.prototype, "start", async function () {
      this.state = "running";
    });
    mock.method(ServerSession.prototype, "stop", async function () {
      this.state = "stopped";
    });

    const restarting = manager.restartAdapter(adapter);
    // The first resolver must have entered before a later generation can
    // supersede its pending result; observation readiness precedes that entry.
    await globalThis.flushMicrotasks(50);
    const joined = manager.restartAdapter(adapter);
    assert.equal(joined, restarting);
    firstResolution.resolve({ command: "stale-server" });

    const [replacement] = await restarting;
    assert.equal(calls, 2);
    assert.equal(session.stop.mock.callCount(), 1);
    assert.equal(replacement.launch.command, "new-server");
    assert.equal(ServerSession.prototype.start.mock.callCount(), 1);
  });

  it("continues with the latest generation when an obsolete stop rejects", async () => {
    const stopping = Promise.withResolvers();
    let version = "first";
    const adapter = {
      id: "test",
      displayName: "Test Language Server",
      grammarScopes: ["source.stop-generation"],
      resolveServer: mock.fn(async () => ({
        command: `${version}-server`,
      })),
    };
    manager.registerAdapter(adapter);
    const rootPath = path.join(path.sep, "tmp", "project");
    const session = publishRunningSession(manager, adapter, rootPath, {
      processExited: true,
      process: { exitCode: null, signalCode: null },
      stop: mock.fn(() => stopping.promise),
    });
    mock.method(ServerSession.prototype, "start", async function () {
      this.state = "running";
    });
    mock.method(ServerSession.prototype, "stop", async function () {
      this.state = "stopped";
    });
    mock.method(manager, "reattachAll", async () => {});

    const restarting = manager.restartAdapter(adapter);
    await globalThis.flushMicrotasks(50);
    assert.notEqual(session.stop.mock.callCount(), 0);
    version = "latest";
    const joined = manager.restartAdapter(adapter);
    assert.equal(joined, restarting);
    stopping.reject(new Error("obsolete stop failure"));

    const [replacement] = await restarting;
    assert.equal(adapter.resolveServer.mock.callCount(), 2);
    assert.equal(session.stop.mock.callCount(), 1);
    assert.equal(replacement.launch.command, "latest-server");
    assert.equal(replacement.state, "running");
  });

  it("does not start a newer generation when the old process may still be alive", async () => {
    const stopping = Promise.withResolvers();
    let version = "first";
    const adapter = {
      id: "test",
      displayName: "Test Language Server",
      grammarScopes: ["source.live-stop-generation"],
      resolveServer: mock.fn(async () => ({
        command: `${version}-server`,
      })),
    };
    manager.registerAdapter(adapter);
    const rootPath = path.join(path.sep, "tmp", "project");
    const session = publishRunningSession(manager, adapter, rootPath, {
      processExited: false,
      process: { exitCode: null, signalCode: null },
      stop: mock.fn(() => stopping.promise),
    });
    const start = mock.method(ServerSession.prototype, "start", async function () {
      this.state = "running";
    });
    mock.method(manager, "reattachAll", async () => {});

    const restarting = manager.restartAdapter(adapter);
    await globalThis.flushMicrotasks(50);
    version = "latest";
    assert.equal(manager.restartAdapter(adapter), restarting);
    session.state = "stopped";
    stopping.reject(new Error("old process is still alive"));

    await assert.rejects(restarting, { message: /old process is still alive/ });
    assert.equal(adapter.resolveServer.mock.callCount(), 1);
    assert.equal(start.mock.callCount(), 0);
    assert.deepEqual(manager.allSessions(), []);
    const controller = manager.controllerForSession(session);
    assert.equal(controller.blockedByLiveStop, session);
    controller.explicitDemand = false;
    manager.pruneUndemandedControllers();
    assert.equal(manager.controllerForRoute(adapter, rootPath), controller);

    const filePath = path.join(rootPath, "reopened.test");
    const editor = {
      getPath: () => filePath,
      getGrammar: () => ({ scopeName: "source.live-stop-generation" }),
    };
    const getTextEditorsResult = [editor];
    mock.method(lumine.workspace, "getTextEditors", () => getTextEditorsResult);

    version = "after-exit";
    const finalRestart = manager.restartAdapter(adapter);
    const attaching = manager.ensureSession(adapter, rootPath, { filePath });
    await globalThis.flushMicrotasks(50);
    assert.equal(adapter.resolveServer.mock.callCount(), 1);
    assert.equal(start.mock.callCount(), 0);
    assert.equal(manager.controllerForRoute(adapter, rootPath), controller);

    session.processExited = true;
    manager.didExitProcess(session);
    const [replacement] = await finalRestart;
    assert.equal(await attaching, replacement);
    assert.equal(adapter.resolveServer.mock.callCount(), 2);
    assert.equal(start.mock.callCount(), 1);
    assert.equal(replacement.launch.command, "after-exit-server");
  });

  it("re-preflights when the controller root changes during resolution", async () => {
    const firstResolution = Promise.withResolvers();
    const rootA = path.join(path.sep, "tmp", "a");
    const rootB = path.join(path.sep, "tmp", "b");
    const contexts = [];
    const adapter = {
      id: "test",
      displayName: "Test Language Server",
      grammarScopes: ["source.test"],
      resolveServer: (context) => {
        contexts.push(context.rootPath);
        return contexts.length === 1
          ? firstResolution.promise
          : { command: "server-from-current-root" };
      },
    };
    const session = publishRunningSession(manager, adapter, rootA, {
      folders: new Set([rootA, rootB]),
    });
    const controller = manager.controllerForSession(session);
    mock.method(ServerSession.prototype, "start", async function () {
      this.state = "running";
    });
    mock.method(ServerSession.prototype, "stop", async function () {
      this.state = "stopped";
    });
    mock.method(manager, "reattachAll", async () => {});

    const restarting = manager.restart(session);
    await globalThis.flushMicrotasks(50);
    manager.unbindController(controller, rootA);
    controller.rootPath = rootB;
    session.rootPath = rootB;
    controller.structureChanged();
    await globalThis.flushMicrotasks(50);

    const replacement = await restarting;
    firstResolution.resolve({ command: "stale-root" });
    assert.deepEqual(contexts, [rootA, rootB]);
    assert.equal(session.stop.mock.callCount(), 1);
    assert.equal(replacement.rootPath, rootB);
    assert.deepEqual(
      replacement.startup.workspaceFolders.map(({ uri }) => uri),
      [C.pathToUri(rootB)],
    );
  });

  it("does not let an automatic retry downgrade a configuration restart", async (t) => {
    using clock = useClock(t);

    const resolution = Promise.withResolvers();
    const adapter = {
      id: "test",
      displayName: "Test Language Server",
      grammarScopes: ["source.test"],
      resolveServer: () => resolution.promise,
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

    const restarting = manager.restart(session);
    await globalThis.flushMicrotasks(50);
    manager.scheduleRestart(session);
    clock.tick(1000);
    await globalThis.flushMicrotasks(50);
    const controller = manager.controllerForSession(session);
    assert.equal(controller.desiredRetry, false);
    resolution.resolve({ command: "configured-server" });

    const replacement = await restarting;
    assert.equal(replacement.failureCount, 0);
    assert.equal(replacement.launch.command, "configured-server");
  });

  it("ignores an old retry timer after a healthy manual replacement is running", async (t) => {
    using clock = useClock(t);

    const resolution = Promise.withResolvers();
    const adapter = {
      id: "test",
      displayName: "Test Language Server",
      grammarScopes: ["source.test"],
      resolveServer: mock.fn(() => resolution.promise),
    };
    const rootPath = path.join(path.sep, "tmp", "project");
    const session = publishRunningSession(manager, adapter, rootPath);
    const start = mock.method(ServerSession.prototype, "start", async function () {
      this.state = "running";
    });
    const stop = mock.method(ServerSession.prototype, "stop", async function () {
      this.state = "stopped";
    });
    mock.method(manager, "reattachAll", async () => {});

    const restarting = manager.restart(session);
    await globalThis.flushMicrotasks(50);
    manager.scheduleRestart(session);
    resolution.resolve({ command: "healthy-server" });
    const replacement = await restarting;
    await globalThis.flushMicrotasks(50);
    assert.equal(manager.controllerForSession(replacement).restartPromise, null);

    clock.tick(1000);
    await globalThis.flushMicrotasks(50);

    assert.equal(manager.sessionForRoute(adapter, rootPath), replacement);
    assert.equal(replacement.state, "running");
    assert.equal(adapter.resolveServer.mock.callCount(), 1);
    assert.equal(start.mock.callCount(), 1);
    assert.equal(stop.mock.callCount(), 0);
    assert.equal(manager.controllerForSession(session).retryTimer, null);
    assert.equal(manager.controllerForSession(session).retrySource, null);
  });
});
