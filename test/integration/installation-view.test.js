const { describe, beforeEach, mock, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Manager = require("../../lib/language-server-manager");
const ManagedServers = require("../../lib/managed-servers");
const ManagedServersView = require("../../lib/views/managed-servers-view");

describe("managed installation view", () => {
  let manager, managed, scratch, storageRoot, adapter, view;
  beforeEach(async () => {
    manager = new Manager();
    mock.method(manager, "reattachAll", async () => {});
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), "ide-installation-view-"));
    storageRoot = path.join(scratch, "language-servers");
    managed = new ManagedServers(manager, {
      storageRoot,
      fetchUrl: () => Promise.reject(new Error("Unexpected network request")),
    });
    manager.setManagedServers(managed);
    adapter = {
      id: "installation-view-test",
      displayName: "View Test Server",
      grammarScopes: ["source.installation-view-test"],
      resolveServer: async () => null,
      latestServerVersion: async () => "1.0.0",
      installServer: async ({ storagePath }) => {
        await fs.promises.writeFile(path.join(storagePath, "server.js"), "healthy server");
        return { module: "server.js", version: "1.0.0" };
      },
    };
    manager.registerAdapter(adapter);
    await managed.install(adapter.id);
  });
  afterEach(async () => {
    if (view && !view.destroyed) await view.destroy();
    await manager.deactivate();
    fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const show = async () => {
    view = new ManagedServersView({
      managedServers: managed,
      installServer: (id) => managed.install(id),
      updateServer: (id) => managed.update(id),
    });
    await view.listHost.show();
  };

  for (const damage of ["record", "payload"]) {
    it(`keeps a damaged ${damage} visible and removable through the actual list action`, async () => {
      const target = path.join(storageRoot, adapter.id);
      if (damage === "record") fs.writeFileSync(path.join(target, "install.json"), "{broken");
      else fs.rmSync(path.join(target, "server.js"));
      await show();
      const row = view.list.getItems().find((item) => item.id === adapter.id);
      assert.equal(row.entry.broken, true);
      assert.equal(row.state, "failed");
      assert.match(row.detail, /Reinstall or remove/);
      const commands = view.list.getAvailableActions().map((action) => action.command);
      assert.ok(commands.includes("ide:install-server"));
      assert.ok(commands.includes("ide:uninstall-server"));
      await view.list.runAction("ide:uninstall-server");
      assert.equal(fs.existsSync(target), false);
      assert.equal(managed.installFor(adapter), null);
      assert.equal(view.list.getItems()[0].entry.broken, undefined);
    });
  }

  it("repairs a damaged installation through the actual install action", async () => {
    const target = path.join(storageRoot, adapter.id);
    fs.writeFileSync(path.join(target, "install.json"), "{broken");
    await show();
    await view.list.runAction("ide:install-server");
    assert.equal(managed.installFor(adapter).version, "1.0.0");
    assert.equal(fs.readFileSync(path.join(target, "server.js"), "utf8"), "healthy server");
    assert.equal(view.list.getItems()[0].entry.broken, undefined);
  });

  it("keeps update and removal actions available for an installed server with no version", async () => {
    await manager.unregisterAdapter(adapter);
    adapter = {
      ...adapter,
      latestServerVersion: undefined,
      installServer: async ({ storagePath }) => {
        await fs.promises.writeFile(path.join(storagePath, "server.js"), "unversioned server");
        return { module: "server.js" };
      },
    };
    manager.registerAdapter(adapter);
    const record = await managed.install(adapter.id);
    assert.equal(record.version, null);
    await show();
    const row = view.list.getItems()[0];
    assert.equal(row.entry.hasInstall, true);
    assert.equal(row.entry.installed, null);
    assert.equal(row.state, null);
    assert.match(row.detail, /installed.*version unknown/);
    const commands = view.list.getAvailableActions().map((action) => action.command);
    assert.ok(commands.includes("ide:update-server"));
    assert.ok(commands.includes("ide:uninstall-server"));
    assert.ok(!commands.includes("ide:install-server"));
    await view.list.runAction("ide:uninstall-server");
    assert.equal(managed.installFor(adapter), null);
    assert.equal(fs.existsSync(path.join(storageRoot, adapter.id)), false);
  });

  it("does not update a destroyed list when a version lookup settles late", async () => {
    await show();
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    adapter.latestServerVersion = async () => {
      entered.resolve();
      return release.promise;
    };
    const checking = view.checkForUpdates();
    await entered.promise;
    await view.destroy();
    const items = mock.method(view.list, "setItems");
    const info = mock.method(view.list, "setInfoMessage");
    release.resolve("2.0.0");
    await checking;
    assert.equal(items.mock.callCount(), 0);
    assert.equal(info.mock.callCount(), 0);
  });

  it("updates progress without probing the disk or publishing duplicate rows", async (t) => {
    for (let index = 0; index < 19; index++)
      manager.registerAdapter({ ...adapter, id: `other-${index}`, displayName: `Other ${index}` });
    await show();
    const read = t.mock.method(managed.store, "read");
    const publish = t.mock.method(view.list, "setItems");
    for (const status of ["checking", "downloading", "downloading", "installing"])
      managed.setInstallationStatus(adapter.id, status);
    const during = [read.mock.callCount(), publish.mock.callCount()];
    const selected = view.list.getItems().find((item) => item.id === adapter.id);
    assert.equal(selected.state, "installing");
    managed.setInstallationStatus(adapter.id, null);
    assert.deepEqual([during, read.mock.callCount(), publish.mock.callCount()], [[0, 3], 1, 4]);
    assert.equal(view.list.getItems().find((item) => item.id === adapter.id).state, null);
  });

  it("keeps an absent server installable throughout staging instead of showing a lock error", async () => {
    await managed.uninstall(adapter.id);
    await show();
    const snapshots = [];
    const observe = view.list.onDidChangeItems(({ items }) => {
      snapshots.push([items[0].state, items[0].detail]);
    });
    try {
      await view.list.runAction("ide:install-server");
    } finally {
      observe.dispose();
    }
    assert.ok(snapshots.some(([state]) => state === "downloading"));
    assert.ok(snapshots.every(([, detail]) => !detail.includes("requires recovery")));
    assert.deepEqual(snapshots.at(-1), [null, "1.0.0 · installed"]);
  });

  it("rebinds other rows when a different adapter replaces a registration", async () => {
    const other = { ...adapter, id: "another", displayName: "Another" };
    manager.registerAdapter(other);
    await show();
    await manager.unregisterAdapter(other);
    const replacement = { ...other, displayName: "New" };
    manager.registerAdapter(replacement);
    managed.setInstallationStatus(adapter.id, "checking");
    const row = view.list.getItems().find((item) => item.id === replacement.id);
    assert.ok(row.entry.adapter === replacement, "Actions must use the current adapter");
    assert.equal(row.label, "New");
  });

  it("can open during staging and follow an external install failure without a false recovery warning", async () => {
    await managed.uninstall(adapter.id);
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    adapter.installServer = async () => {
      entered.resolve();
      return release.promise;
    };
    const installing = managed.install(adapter.id);
    await entered.promise;
    let staging;
    try {
      await show();
      staging = view.list.getItems()[0];
    } finally {
      release.reject(new Error("download failed"));
      await assert.rejects(installing, /download failed/);
    }
    const failed = view.list.getItems()[0];
    assert.deepEqual([staging.state, failed.state], ["downloading", "failed"]);
    for (const row of [staging, failed]) {
      assert.equal(row.entry.broken, undefined);
      assert.match(row.detail, /not installed/);
    }
  });

  it("cancels a version lookup on close and keeps the new opening intact", async (t) => {
    await show();
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    adapter.latestServerVersion = async ({ signal }) => {
      entered.resolve(signal);
      return release.promise;
    };
    const checking = view.checkForUpdates();
    const signal = await entered.promise;
    view.listHost.hide();
    await view.listHost.show({ query: "View" });
    const publish = t.mock.method(view.list, "setItems");
    release.resolve("2.0.0");
    await checking;
    assert.ok(signal.aborted);
    assert.equal(publish.mock.callCount(), 0);
    assert.equal(view.list.getQuery(), "View");
    assert.equal(view.list.getInfoMessage(), null);
    assert.equal(view.list.getItems()[0].entry.available, "1.0.0");
  });

  it("does not report or render a removal failure after its list is destroyed", async () => {
    await show();
    const release = Promise.withResolvers();
    mock.method(managed, "uninstall", () => release.promise);
    const entry = view.list.getItems()[0].entry;
    const removing = view.uninstall(entry);
    await view.destroy();
    const items = mock.method(view.list, "setItems");
    const info = mock.method(view.list, "setInfoMessage");
    const failure = mock.method(lumine.notifications, "addError", () => {});
    release.reject(new Error("The cancelled view no longer owns this failure"));
    await removing;
    assert.equal(failure.mock.callCount(), 0);
    assert.equal(items.mock.callCount(), 0);
    assert.equal(info.mock.callCount(), 0);
  });

  it("does not render an installation result after its list is destroyed", async () => {
    await show();
    const release = Promise.withResolvers();
    const work = mock.fn(() => release.promise);
    const installing = view.act(work, view.list.getItems()[0].entry);
    await view.destroy();
    const items = mock.method(view.list, "setItems");
    release.resolve({ version: "2.0.0" });
    await installing;
    assert.equal(items.mock.callCount(), 0);
  });

  it("suppresses a cancellation notification while leaving its healthy row available", async () => {
    await show();
    const uninstallResult = new DOMException("Cancelled", "AbortError");
    mock.method(managed, "uninstall", async () => {
      throw uninstallResult;
    });
    const failure = mock.method(lumine.notifications, "addError", () => {});
    await view.uninstall(view.list.getItems()[0].entry);
    assert.equal(failure.mock.callCount(), 0);
    assert.equal(view.list.getItems()[0].entry.installed, "1.0.0");
  });
});

describe("installation notifications across package lifetimes", () => {
  let main, managed, scratch;
  beforeEach(async () => {
    await lumine.packages.activatePackage("ide");
    main = lumine.packages.getActivePackage("ide").mainModule;
    const CurrentManagedServers = require("../../lib/managed-servers");
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), "ide-installation-notifications-"));
    managed = new CurrentManagedServers(main.manager, {
      storageRoot: path.join(scratch, "servers"),
    });
    main.managedServers = managed;
    main.manager.setManagedServers(managed);
  });
  afterEach(async () => {
    await lumine.packages.deactivatePackage("ide");
    fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const installWithGate = () => {
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    let stage;
    main.provideIde().registerAdapter({
      id: "notification-lifetime-test",
      displayName: "Notification Test Server",
      grammarScopes: ["source.notification-lifetime-test"],
      resolveServer: async () => null,
      installServer: async ({ storagePath }) => {
        stage = storagePath;
        entered.resolve();
        await release.promise;
        await fs.promises.writeFile(path.join(storagePath, "server.js"), "retired server");
        return { module: "server.js", version: "1.0.0" };
      },
    });
    return { entered, release, cleaned: () => !fs.existsSync(stage) };
  };

  it("links each installation or update result to its own temporary progress", async (t) => {
    const id = "notification-lifetime-test";
    t.mock.method(managed, "install", async () => ({ version: "1.0.0" }));
    t.mock.method(managed, "update", async () => ({ version: "1.0.0", upToDate: true }));
    const offset = lumine.notifications.getNotifications().length;
    await main.installServer(id);
    await main.updateServer(id);
    managed.update.mock.mockImplementation(async () => {
      throw new Error("Download failed");
    });
    await assert.rejects(main.updateServer(id), /Download failed/);
    const notices = lumine.notifications
      .getNotifications()
      .slice(offset)
      .filter((notice) => notice.getMessage().includes(id));
    assert.equal(notices.length, 6);
    const sequences = new Set();
    for (const index of [0, 2, 4]) {
      const progress = notices[index];
      const result = notices[index + 1];
      const { sequence } = progress.getOptions();
      assert.equal(typeof sequence, "symbol");
      assert.equal(result.getOptions().sequence, sequence);
      assert.equal(progress.isDismissed(), true);
      assert.equal(result.isDismissed(), false);
      sequences.add(sequence);
    }
    assert.equal(sequences.size, 3);
  });

  it("does not report success or failure when the caller cancels installation", async () => {
    const gate = installWithGate();
    const success = mock.method(lumine.notifications, "addSuccess", () => {});
    const failure = mock.method(lumine.notifications, "addError", () => {});
    const caller = new AbortController();
    const install = main
      .provideIde()
      .installServer("notification-lifetime-test", { signal: caller.signal })
      .catch((error) => error);
    await gate.entered.promise;
    caller.abort();
    assert.equal((await install).name, "AbortError");
    gate.release.resolve();
    await conditionPromise(gate.cleaned);
    assert.equal(success.mock.callCount(), 0);
    assert.equal(failure.mock.callCount(), 0);
  });

  it("does not report an old installation after the package is reactivated", async () => {
    const gate = installWithGate();
    const success = mock.method(lumine.notifications, "addSuccess", () => {});
    const failure = mock.method(lumine.notifications, "addError", () => {});
    const install = main
      .provideIde()
      .installServer("notification-lifetime-test")
      .catch((error) => error);
    await gate.entered.promise;
    await lumine.packages.deactivatePackage("ide");
    assert.equal((await install).name, "AbortError");
    await lumine.packages.activatePackage("ide");
    main = lumine.packages.getActivePackage("ide").mainModule;
    gate.release.resolve();
    await conditionPromise(gate.cleaned);
    assert.equal(success.mock.callCount(), 0);
    assert.equal(failure.mock.callCount(), 0);
    assert.equal(main.manager.adapters.has("notification-lifetime-test"), false);
  });
});
