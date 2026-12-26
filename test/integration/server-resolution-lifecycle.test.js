const { describe, beforeEach, mock, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const path = require("node:path");
const Manager = require("../../lib/language-server-manager");
const Session = require("../../lib/server-session");
const { publishSession } = require("../../spec/helpers/session-fixtures");
const flush = async () => {
  for (let tick = 0; tick < 100; tick++) await Promise.resolve();
};

describe("server resolution ownership", () => {
  let manager;
  const rootPath = path.resolve("resolver-lifecycle-project");
  beforeEach(() => {
    manager = new Manager();
    mock.method(manager, "reattachAll", async () => {});
    const getPathsResult = [];
    mock.method(lumine.project, "getPaths", () => getPathsResult);
  });
  afterEach(async () => manager.deactivate());
  const adapterFor = (resolveServer) => ({
    id: "resolver-lifecycle",
    displayName: "Resolver Lifecycle",
    grammarScopes: ["source.resolver-lifecycle"],
    resolveServer,
  });
  it("initializes managed storage only when a resolution reads its installation", () => {
    const adapter = adapterFor(async () => null);
    adapter.installServer = async () => ({});
    const installed = { version: "1.0.0" };
    const managed = {
      installFor: mock.fn(() => installed),
      dispose() {},
    };
    const initialize = mock.fn(() => {
      manager.setManagedServers(managed);
    });
    manager.setManagedServersInitializer(initialize);
    manager.registerAdapter(adapter);
    const context = manager.adapterContext(adapter, rootPath);

    assert.equal(initialize.mock.callCount(), 0);
    assert.equal(context.getManagedServer(), installed);
    assert.equal(context.getManagedServer(), installed);
    assert.equal(initialize.mock.callCount(), 1);
    assert.deepEqual(
      managed.installFor.mock.calls.map((call) => call.arguments),
      [[adapter]],
    );
  });
  it("starts a declarative stdio server and replaces it when its configured path changes", async () => {
    const configuredPathKey = "resolver-lifecycle.serverPath";
    const bundledModule = mock.fn(() => __filename);
    const adapter = {
      id: "resolver-lifecycle",
      displayName: "Resolver Lifecycle",
      grammarScopes: ["source.resolver-lifecycle"],
      stdioServer: { configuredPathKey, bundledModule, args: ["--stdio"] },
    };
    manager.registerAdapter(adapter);
    mock.method(Session.prototype, "start", async function () {
      this.state = "running";
    });
    mock.method(Session.prototype, "stop", async function () {
      this.state = "stopped";
    });
    try {
      const bundled = await manager.ensureSession(adapter, rootPath);
      assert.partialDeepStrictEqual(bundled.launch, {
        command: process.execPath,
        cwd: rootPath,
        transport: "stdio",
      });
      assert.deepEqual(bundled.launch.args.slice(-2), [__filename, "--stdio"]);
      assert.deepEqual(
        bundledModule.mock.calls.map((call) => call.arguments),
        [[]],
      );

      const restart = mock.method(manager, "restartAdapter");
      lumine.config.set(configuredPathKey, process.execPath);
      assert.deepEqual(
        restart.mock.calls.map((call) => call.arguments),
        [[adapter, { reportErrors: true }]],
      );
      const [configured] = await restart.mock.calls.at(-1).result;
      assert.deepEqual(configured.launch, {
        command: process.execPath,
        cwd: rootPath,
        transport: "stdio",
        args: ["--stdio"],
      });
      assert.equal(bundledModule.mock.callCount(), 1);
    } finally {
      await manager.unregisterAdapter(adapter);
      lumine.config.unset(configuredPathKey);
    }
  });
  it("rejects an invalid launch before stopping a healthy source", async () => {
    const adapter = adapterFor(async () => ({ command: "server", transport: "bad-transport" }));
    manager.registerAdapter(adapter);
    const stop = mock.fn(async () => {});
    const source = { adapter, rootPath, state: "running", stop };
    publishSession(manager, source);
    await assert.rejects(manager.restart(source), { message: /transport/ });
    assert.equal(stop.mock.callCount(), 0);
    assert.equal(manager.sessionForRoute(adapter, rootPath), source);
  });
  it("aborts a superseded probe context while completing the newest generation", async () => {
    let firstContext, finish;
    let entered;
    const firstEntered = new Promise((resolve) => (entered = resolve));
    let calls = 0;
    const adapter = adapterFor((context) => {
      if (calls++ === 0) {
        firstContext = context;
        entered();
        return new Promise((resolve) => (finish = resolve));
      }
      return { command: "new-server" };
    });
    manager.registerAdapter(adapter);
    mock.method(Session.prototype, "start", async function () {
      this.state = "running";
    });
    mock.method(Session.prototype, "stop", async function () {
      this.state = "stopped";
    });
    const original = manager.ensureSession(adapter, rootPath);
    await firstEntered;
    const restart = manager.restartAdapter(adapter);
    await flush();
    assert.equal(firstContext.signal.aborted, true);
    assert.throws(firstContext.getManagedServer, (error) => error.name === "AbortError");
    await assert.rejects(
      firstContext.resolver.findExecutables("anything"),
      (actualError) => actualError != null && isDeepStrictEqual(actualError.name, "AbortError"),
    );
    finish({ command: "old-server" });
    const [replacement] = await restart;
    assert.equal(await original, replacement);
    assert.equal(replacement.launch.command, "new-server");
    assert.equal(Session.prototype.start.mock.callCount(), 1);
  });
  it("cancels a borrowed resolver when the manager lifetime ends", async () => {
    let entered, finish;
    const started = new Promise((resolve) => (entered = resolve));
    const pending = manager.serverResolver.select({
      configuredPath: process.execPath,
      validate: () => {
        entered();
        return new Promise((resolve) => (finish = resolve));
      },
    });
    await started;
    const outcome = pending.catch((error) => error);
    await manager.deactivate();
    assert.equal((await outcome).name, "AbortError");
    finish();
  });
});
