const path = require("node:path");
const Manager = require("../lib/language-server-manager");
const Session = require("../lib/server-session");
const { publishSession } = require("./helpers/session-fixtures");
const flush = async () => {
  for (let tick = 0; tick < 100; tick++) await Promise.resolve();
};

describe("server resolution ownership", () => {
  let manager;
  const rootPath = path.resolve("resolver-lifecycle-project");
  beforeEach(() => {
    manager = new Manager();
    spyOn(manager, "reattachAll").and.resolveTo();
    spyOn(lumine.project, "getPaths").and.returnValue([]);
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
      installFor: jasmine.createSpy("read installation").and.returnValue(installed),
      dispose() {},
    };
    const initialize = jasmine.createSpy("initialize managed storage").and.callFake(() => {
      manager.setManagedServers(managed);
    });
    manager.setManagedServersInitializer(initialize);
    manager.registerAdapter(adapter);
    const context = manager.adapterContext(adapter, rootPath);

    expect(initialize).not.toHaveBeenCalled();
    expect(context.getManagedServer()).toBe(installed);
    expect(context.getManagedServer()).toBe(installed);
    expect(initialize).toHaveBeenCalledTimes(1);
    expect(managed.installFor).toHaveBeenCalledOnceWith(adapter);
  });
  it("starts a declarative stdio server and replaces it when its configured path changes", async () => {
    const configuredPathKey = "resolver-lifecycle.serverPath";
    const bundledModule = jasmine.createSpy("bundled entry").and.returnValue(__filename);
    const adapter = {
      id: "resolver-lifecycle",
      displayName: "Resolver Lifecycle",
      grammarScopes: ["source.resolver-lifecycle"],
      stdioServer: { configuredPathKey, bundledModule, args: ["--stdio"] },
    };
    manager.registerAdapter(adapter);
    spyOn(Session.prototype, "start").and.callFake(async function () {
      this.state = "running";
    });
    spyOn(Session.prototype, "stop").and.callFake(async function () {
      this.state = "stopped";
    });
    try {
      const bundled = await manager.ensureSession(adapter, rootPath);
      expect(bundled.launch).toEqual(
        jasmine.objectContaining({ command: process.execPath, cwd: rootPath, transport: "stdio" }),
      );
      expect(bundled.launch.args.slice(-2)).toEqual([__filename, "--stdio"]);
      expect(bundledModule).toHaveBeenCalledOnceWith();

      const restart = spyOn(manager, "restartAdapter").and.callThrough();
      lumine.config.set(configuredPathKey, process.execPath);
      expect(restart).toHaveBeenCalledOnceWith(adapter, { reportErrors: true });
      const [configured] = await restart.calls.mostRecent().returnValue;
      expect(configured.launch).toEqual({
        command: process.execPath,
        cwd: rootPath,
        transport: "stdio",
        args: ["--stdio"],
      });
      expect(bundledModule).toHaveBeenCalledTimes(1);
    } finally {
      await manager.unregisterAdapter(adapter);
      lumine.config.unset(configuredPathKey);
    }
  });
  it("rejects an invalid launch before stopping a healthy source", async () => {
    const adapter = adapterFor(async () => ({ command: "server", transport: "bad-transport" }));
    manager.registerAdapter(adapter);
    const stop = jasmine.createSpy("stop").and.resolveTo();
    const source = { adapter, rootPath, state: "running", stop };
    publishSession(manager, source);
    await expectAsync(manager.restart(source)).toBeRejectedWithError(/transport/);
    expect(stop).not.toHaveBeenCalled();
    expect(manager.sessionForRoute(adapter, rootPath)).toBe(source);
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
    spyOn(Session.prototype, "start").and.callFake(async function () {
      this.state = "running";
    });
    spyOn(Session.prototype, "stop").and.callFake(async function () {
      this.state = "stopped";
    });
    const original = manager.ensureSession(adapter, rootPath);
    await firstEntered;
    const restart = manager.restartAdapter(adapter);
    await flush();
    expect(firstContext.signal.aborted).toBe(true);
    expect(firstContext.getManagedServer).toThrowMatching((error) => error.name === "AbortError");
    await expectAsync(firstContext.resolver.findExecutables("anything")).toBeRejectedWith(
      jasmine.objectContaining({ name: "AbortError" }),
    );
    finish({ command: "old-server" });
    const [replacement] = await restart;
    expect(await original).toBe(replacement);
    expect(replacement.launch.command).toBe("new-server");
    expect(Session.prototype.start).toHaveBeenCalledTimes(1);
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
    expect((await outcome).name).toBe("AbortError");
    finish();
  });
});
