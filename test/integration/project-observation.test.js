const useClock = require("../../spec/helpers/use-clock");
const { describe, beforeEach, mock, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { setImmediate } = require("node:timers/promises");
const path = require("path");
const LanguageServerManager = require("../../lib/language-server-manager");
const ServerSession = require("../../lib/server-session");
const C = require("../../lib/protocol/converters");

describe("project observation before language server scans", () => {
  let manager, adapter, roots, directories, watches, start, restart, restarting, notify;
  const rootA = path.resolve("observation-project-a");
  const rootB = path.resolve("observation-project-b");
  const rootC = path.resolve("observation-project-c");
  const watch = (root) => {
    const pending = Promise.withResolvers();
    pending.requested = Promise.withResolvers();
    pending.handle = { path: root };
    watches.set(root, pending);
    directories.set(root, { getPath: () => root });
    return pending;
  };
  const ready = (root) => watches.get(root).resolve(watches.get(root).handle);
  const requested = (root) => watches.get(root).requested.promise;
  const begin = () => manager.ensureSession(adapter, rootA);
  const expectRecovery = async (session) => {
    await restarting.promise;
    await restart.mock.calls[0].result;
    assert.deepEqual(globalThis.callArgs(restart), [[session]]);
  };
  const afterGrace = async (clock) => {
    const starting = begin();
    await requested(rootA);
    clock.tick(5000);
    const session = await starting;
    await session.ready;
    return session;
  };
  beforeEach(() => {
    roots = [rootA];
    directories = new Map();
    watches = new Map();
    watch(rootA);
    watch(rootB);
    watch(rootC);
    mock.method(lumine.project, "getPaths", () => roots);
    mock.method(lumine.project, "getDirectories", () => roots.map((root) => directories.get(root)));
    mock.method(lumine.project, "getWatcherPromise", (root) => {
      const pending = watches.get(root);
      pending.requested.resolve();
      return pending.promise;
    });
    manager = new LanguageServerManager();
    manager.knownRoots = [...roots];
    const result = { command: "unused-test-server" };
    adapter = {
      id: "observed",
      displayName: "Observed",
      grammarScopes: ["source.observation-test"],
      resolveServer: mock.fn(async () => result),
    };
    manager.adapters.set(adapter.id, adapter);
    start = mock.method(ServerSession.prototype, "start", async function () {
      this.capabilities = {
        workspace: { workspaceFolders: { supported: true, changeNotifications: true } },
      };
      this.setState("running");
    });
    mock.method(ServerSession.prototype, "stop", async function () {
      this.state = "stopped";
    });
    notify = mock.method(ServerSession.prototype, "notify", () => {});
    restarting = Promise.withResolvers();
    restart = mock.method(manager, "restart", (...args) => {
      restarting.resolve();
      return LanguageServerManager.prototype.restart.apply(manager, args);
    });
  });
  afterEach(async () => manager.deactivate());

  it("observes many workspace roots in a batch and rejects a replaced directory", async () => {
    adapter.sessionScope = "workspace";
    roots = Array.from({ length: 64 }, (_, index) => path.resolve(`project-${index}`));
    for (const root of roots) watch(root);
    const pending = manager.awaitProjectWatching(
      { adapter, waitForChange: async (_, __, ready) => ({ stale: false, value: await ready }) },
      roots,
      1,
      1,
    );
    const replaced = roots.at(-1);
    directories.set(replaced, { getPath: () => replaced });
    for (const root of roots) ready(root);
    const result = await pending;
    assert.equal(result.stale, true);
    assert.deepEqual(
      result.observations.map((record) => record.root),
      roots,
    );
    assert.equal(lumine.project.getWatcherPromise.mock.callCount(), roots.length);
    assert.ok(lumine.project.getDirectories.mock.callCount() < roots.length);
  });

  it("keeps overlapping ancestors and descendants in project order across root changes", () => {
    const child = path.join(rootA, "nested");
    const nested = path.join(child, "deeper");
    const file = path.join(nested, "file.test");
    roots = [rootB, nested, rootA, rootA + "-sibling"];
    assert.deepEqual(manager.projectRootsForFolders([child]), [nested, rootA]);
    assert.equal(manager.rootForPath(file, adapter), nested);
    roots[1] = rootC;
    assert.equal(manager.rootForPath(file, adapter), rootA);
    roots = [rootB, child];
    assert.equal(manager.rootForPath(file, adapter), child);
  });

  it("waits before resolving or starting and ignores unrelated project roots", async () => {
    roots = [rootA, rootB];
    const starting = begin();
    await requested(rootA);
    assert.equal(adapter.resolveServer.mock.callCount(), 0);
    assert.equal(start.mock.callCount(), 0);
    assert.deepEqual(globalThis.callArgs(lumine.project.getWatcherPromise), [[rootA]]);
    ready(rootA);
    const session = await starting;
    await session.ready;
    assert.equal(start.mock.callCount(), 1);
    assert.equal(restart.mock.callCount(), 0);
  });

  it("lets rejected watches settle without rejecting server startup", async () => {
    const starting = begin();
    watches.get(rootA).reject(new Error("watch limit"));
    const session = await starting;
    await session.ready;
    assert.equal(start.mock.callCount(), 1);
    assert.equal(restart.mock.callCount(), 0);
  });

  it("bounds the initial grace to five seconds", async (t) => {
    using clock = useClock(t);

    const starting = begin();
    await requested(rootA);
    clock.tick(4999);
    // Let a premature deadline propagate through startup before checking the boundary.
    await setImmediate();
    assert.equal(start.mock.callCount(), 0);
    clock.tick(1);
    const session = await starting;
    await session.ready;
    assert.equal(start.mock.callCount(), 1);
    assert.equal(restart.mock.callCount(), 0);
  });

  it("cancels a pending wait without waiting for the watch or deadline", async () => {
    const starting = begin();
    await requested(rootA);
    manager.cancelController(manager.controllerForRoute(adapter, rootA));
    assert.equal(await starting, null);
    ready(rootA);
    await setImmediate();
    assert.equal(start.mock.callCount(), 0);
    assert.equal(restart.mock.callCount(), 0);
  });

  it("restarts one degraded generation once when its watches later become ready", async (t) => {
    using clock = useClock(t);

    adapter.sessionScope = "workspace";
    roots = [rootA, rootB];
    const session = await afterGrace(clock);
    ready(rootA);
    ready(rootB);
    await expectRecovery(session);
    assert.equal(start.mock.callCount(), 2);
  });

  it("does not restart if readiness arrived before the delayed server resolution finished", async (t) => {
    using clock = useClock(t);

    const resolved = Promise.withResolvers();
    const resolving = Promise.withResolvers();
    adapter.resolveServer.mock.mockImplementation(() => {
      resolving.resolve();
      return resolved.promise;
    });
    const starting = begin();
    await requested(rootA);
    clock.tick(5000);
    await resolving.promise;
    ready(rootA);
    await setImmediate();
    resolved.resolve({ command: "unused-test-server" });
    const session = await starting;
    await session.ready;
    assert.equal(restart.mock.callCount(), 0);
  });

  it("keeps late recovery when an unrelated advertised folder leaves during startup settlement", async (t) => {
    using clock = useClock(t);

    adapter.sessionScope = "workspace";
    roots = [rootA, rootB, rootC];
    manager.knownRoots = [...roots];
    ready(rootA);
    ready(rootC);
    const session = await afterGrace(clock);
    const settling = Promise.withResolvers();
    const waiting = Promise.withResolvers();
    session.ready = {
      then(resolve, reject) {
        waiting.resolve();
        return settling.promise.then(resolve, reject);
      },
    };
    ready(rootB);
    await waiting.promise;
    roots = [rootA, rootB];
    await manager.projectPathsChanged();
    settling.resolve();
    await expectRecovery(session);
  });

  // Late watch callbacks are detached. Check for an unwanted restart only
  // after their promise chains have settled, without advancing the fake clock.
  it("does not recover a removed root or a canceled session", async (t) => {
    using clock = useClock(t);

    await afterGrace(clock);
    roots = [];
    await manager.projectPathsChanged();
    ready(rootA);
    await setImmediate();
    assert.equal(restart.mock.callCount(), 0);
  });

  it("does not restart when a timed-out watch ultimately fails", async (t) => {
    using clock = useClock(t);

    await afterGrace(clock);
    watches.get(rootA).reject(new Error("watch unavailable"));
    await setImmediate();
    assert.equal(restart.mock.callCount(), 0);
  });

  it("does not revive a canceled degraded session when its watch becomes ready", async (t) => {
    using clock = useClock(t);

    const session = await afterGrace(clock);
    manager.cancelController(manager.controllerForSession(session));
    ready(rootA);
    await setImmediate();
    assert.equal(restart.mock.callCount(), 0);
  });

  it("ignores a late ready from a replaced watch at the same path", async (t) => {
    using clock = useClock(t);

    await afterGrace(clock);
    const oldWatch = watches.get(rootA);
    const directory = directories.get(rootA);
    watch(rootA);
    directories.set(rootA, directory);
    ready(rootA);
    oldWatch.resolve(oldWatch.handle);
    await setImmediate();
    assert.equal(restart.mock.callCount(), 0);
  });

  it("waits before announcing new workspace folders without restarting on ordinary readiness", async () => {
    adapter.sessionScope = "workspace";
    ready(rootA);
    const session = await begin();
    await session.ready;
    roots = [rootA, rootB];
    const announcing = manager.projectPathsChanged();
    await requested(rootB);
    assert.equal(notify.mock.callCount(), 0);
    assert.deepEqual(
      manager.workspaceFolders(session).map((folder) => folder.uri),
      [C.pathToUri(rootA)],
    );
    ready(rootB);
    await announcing;
    assert.deepEqual(globalThis.callArgs(notify), [
      [
        "workspace/didChangeWorkspaceFolders",
        {
          event: { added: [manager.folderOf(rootB)], removed: [] },
        },
      ],
    ]);
    assert.equal(restart.mock.callCount(), 0);
    assert.deepEqual(
      manager.workspaceFolders(session).map((folder) => folder.uri),
      [C.pathToUri(rootA), C.pathToUri(rootB)],
    );
  });

  it("coalesces rapid folder changes against the last advertised root set", async () => {
    adapter.sessionScope = "workspace";
    ready(rootA);
    const session = await begin();
    await session.ready;
    roots = [rootA, rootB];
    const first = manager.projectPathsChanged();
    await requested(rootB);
    roots = [rootA, rootB, rootC];
    const second = manager.projectPathsChanged();
    ready(rootB);
    ready(rootC);
    await Promise.all([first, second]);
    assert.equal(notify.mock.callCount(), 1);
    assert.deepEqual(
      notify.mock.calls.at(-1).arguments[1].event.added.map((folder) => folder.uri),
      [C.pathToUri(rootB), C.pathToUri(rootC)],
    );
    assert.equal(restart.mock.callCount(), 0);
  });

  it("does not announce a folder removed while its watch was pending", async () => {
    adapter.sessionScope = "workspace";
    ready(rootA);
    const session = await begin();
    await session.ready;
    roots = [rootA, rootB];
    const first = manager.projectPathsChanged();
    await requested(rootB);
    roots = [rootA];
    await manager.projectPathsChanged();
    ready(rootB);
    await first;
    assert.equal(notify.mock.callCount(), 0);
    assert.equal(restart.mock.callCount(), 0);
  });

  it("recovers once after announcing a folder whose readiness exceeded the grace", async (t) => {
    using clock = useClock(t);

    adapter.sessionScope = "workspace";
    ready(rootA);
    const session = await begin();
    await session.ready;
    roots = [rootA, rootB];
    const announcing = manager.projectPathsChanged();
    await requested(rootB);
    clock.tick(5000);
    await announcing;
    assert.equal(notify.mock.callCount(), 1);
    ready(rootB);
    await expectRecovery(session);
  });

  it("waits for a newly adopted root before routing it to a multi-root server", async () => {
    ready(rootA);
    const session = await begin();
    await session.ready;
    roots = [rootA, rootB];
    const adopting = manager.adoptFolder(adapter, rootB);
    await requested(rootB);
    assert.equal(session.folders.has(rootB), false);
    assert.equal(notify.mock.callCount(), 0);
    ready(rootB);
    assert.equal(await adopting, session);
    assert.equal(session.folders.has(rootB), true);
    assert.equal(notify.mock.callCount(), 1);
    assert.equal(restart.mock.callCount(), 0);
  });

  it("routes files by directory and keeps each session when its project path is removed", async () => {
    adapter.sessionScope = "file-directory";
    const child = path.join(rootA, "sources");
    const firstFile = path.join(rootA, "a.test");
    const secondFile = path.join(child, "b.test");
    const observe = mock.method(lumine.fileWatchClient, "watchDirectory", () => ({
      ready: Promise.resolve(),
      onDidChange() {},
      onDidInvalidate() {},
      onDidError() {},
      dispose() {},
    }));
    ready(rootA);
    assert.equal(manager.rootForPath(firstFile, adapter), rootA);
    assert.equal(manager.rootForPath(secondFile, adapter), child);
    assert.equal(manager.rootForPath(path.join(child, "c.test"), adapter), child);
    const first = await manager.ensureSession(adapter, rootA);
    const second = await manager.ensureSession(adapter, child);
    await Promise.all([first.ready, second.ready]);
    assert.notEqual(second, first);
    assert.deepEqual(manager.workspaceFolders(first), [manager.folderOf(rootA)]);
    assert.deepEqual(manager.workspaceFolders(second), [manager.folderOf(child)]);
    assert.equal(observe.mock.callCount(), 0);

    roots = [];
    await manager.projectPathsChanged();
    assert.equal(manager.sessionForRoute(adapter, rootA), first);
    assert.equal(manager.sessionForRoute(adapter, child), second);
    assert.deepEqual(globalThis.callArgs(observe), [
      [rootA, { recursive: false }],
      [child, { recursive: false }],
    ]);
    assert.equal(notify.mock.callCount(), 0);
  });

  it("arms and disposes shallow observation for a file directory outside any project", async () => {
    adapter.sessionScope = "file-directory";
    const ready = Promise.withResolvers();
    const watcher = {
      ready: ready.promise,
      onDidChange: mock.fn(),
      onDidInvalidate() {},
      onDidError() {},
      dispose: mock.fn(),
    };
    const watching = Promise.withResolvers();
    mock.method(lumine.fileWatchClient, "watchDirectory", () => {
      watching.resolve();
      return watcher;
    });
    const starting = manager.ensureSession(adapter, rootB);
    await watching.promise;
    assert.deepEqual(globalThis.callArgs(lumine.fileWatchClient.watchDirectory), [
      [
        rootB,
        {
          recursive: false,
        },
      ],
    ]);
    assert.equal(start.mock.callCount(), 0);
    ready.resolve();
    const session = await starting;
    await session.ready;

    const events = [{ path: path.join(rootB, "a.test"), action: "created" }];
    mock.method(manager.fileOperations, "routeEvents", () => {});
    watcher.onDidChange.mock.calls.at(-1).arguments[0](events);
    assert.deepEqual(globalThis.callArgs(manager.fileOperations.routeEvents), [[events]]);
    await manager.reclaim(session);
    assert.equal(watcher.dispose.mock.callCount(), 1);
  });
});
