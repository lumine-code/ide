const { describe, beforeEach, mock, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const Manager = require("../../lib/language-server-manager");
const ManagedServers = require("../../lib/managed-servers");

const flush = async () => {
  for (let tick = 0; tick < 100; tick++) await Promise.resolve();
};
const outcome = (promise) =>
  promise.then(
    (value) => ({ value }),
    (error) => ({ error }),
  );
// Abandoned work must settle promptly. Successful installations include real
// disk transactions and use the test runner's normal timeout.
const promptly = async (promise) => {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("An abandoned operation did not settle")), 1000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
};
const response = (buffer) => ({
  ok: true,
  status: 200,
  arrayBuffer: async () =>
    buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength),
});

describe("managed installation ownership", () => {
  let manager, managed, scratch, storageRoot, requests;
  const payloadPath = (id = "installation-test") => path.join(storageRoot, id, "server.js");
  const writePayload = async ({ storagePath, version }) => {
    await fs.promises.writeFile(path.join(storagePath, "server.js"), version || "unversioned");
    return { module: "server.js", version: version || "1.0.0" };
  };
  const register = (installServer = writePayload, id = "installation-test") => {
    const adapter = {
      id,
      displayName: `Server ${id}`,
      grammarScopes: [`source.${id}`],
      resolveServer: async () => null,
      installServer,
    };
    manager.registerAdapter(adapter);
    return adapter;
  };
  const transientPaths = () => {
    if (!fs.existsSync(storageRoot)) return [];
    const paths = fs.readdirSync(storageRoot).filter((name) => /^\.(stage|backup)-/.test(name));
    const transactions = path.join(storageRoot, ".transactions");
    if (fs.existsSync(transactions))
      for (const adapterId of fs.readdirSync(transactions)) {
        const directory = path.join(transactions, adapterId);
        for (const token of fs.readdirSync(directory))
          paths.push(path.join(".transactions", adapterId, token));
      }
    return paths;
  };

  beforeEach(() => {
    manager = new Manager();
    mock.method(manager, "reattachAll", async () => {});
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), "ide-installation-lifecycle-"));
    storageRoot = path.join(scratch, "language-servers");
    requests = [];
    managed = new ManagedServers(manager, {
      storageRoot,
      fetchUrl: async (url, options) => {
        requests.push({ url, options });
        return response(Buffer.from("downloaded server"));
      },
    });
    manager.setManagedServers(managed);
  });
  afterEach(async () => {
    await manager.deactivate();
    fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it("queues uninstall behind the same adapter's in-progress installation", async () => {
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    register(async (context) => {
      entered.resolve();
      await release.promise;
      return writePayload(context);
    });
    const install = outcome(managed.install("installation-test", { version: "1.0.0" }));
    await entered.promise;
    let removed = false;
    const uninstall = outcome(managed.uninstall("installation-test").then(() => (removed = true)));
    await flush();
    assert.equal(removed, false);
    release.resolve();
    assert.equal((await install).error, undefined);
    assert.equal((await uninstall).error, undefined);
    assert.equal(fs.existsSync(payloadPath()), false);
    assert.equal(managed.installationStatus("installation-test"), null);
    assert.deepEqual(transientPaths(), []);
  });

  it("serializes concurrent versions and keeps the last requested version", async () => {
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const versions = [];
    register(async (context) => {
      versions.push(context.version);
      if (context.version === "1.0.0") {
        entered.resolve();
        await release.promise;
      }
      return writePayload(context);
    });
    const first = outcome(managed.install("installation-test", { version: "1.0.0" }));
    await entered.promise;
    const second = outcome(managed.install("installation-test", { version: "2.0.0" }));
    await flush();
    assert.deepEqual(versions, ["1.0.0"]);
    release.resolve();
    assert.equal((await first).error, undefined);
    assert.equal((await second).error, undefined);
    assert.deepEqual(versions, ["1.0.0", "2.0.0"]);
    assert.equal(fs.readFileSync(payloadPath(), "utf8"), "2.0.0");
    assert.deepEqual(transientPaths(), []);
  });

  it("does not block a different adapter behind a stuck installation hook", async () => {
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    register(async (context) => {
      entered.resolve();
      await release.promise;
      return writePayload(context);
    });
    register(writePayload, "independent-test");
    const first = outcome(managed.install("installation-test", { version: "1.0.0" }));
    await entered.promise;
    try {
      // The unrelated hook stays blocked until this installation has committed.
      await managed.install("independent-test", { version: "2.0.0" });
      assert.equal(fs.readFileSync(payloadPath("independent-test"), "utf8"), "2.0.0");
      assert.equal(fs.existsSync(payloadPath()), false);
    } finally {
      release.resolve();
      await first;
    }
  });

  it("checks an update against the installation left by its queued predecessor", async () => {
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const versions = [];
    const adapter = register(async (context) => {
      versions.push(context.version);
      if (context.version === "1.0.0") {
        entered.resolve();
        await release.promise;
      }
      return writePayload(context);
    });
    adapter.latestServerVersion = mock.fn(async () => "2.0.0");
    const install = outcome(managed.install(adapter.id, { version: "1.0.0" }));
    await entered.promise;
    const update = outcome(managed.update(adapter.id));
    await flush();
    assert.equal(adapter.latestServerVersion.mock.callCount(), 0);
    release.resolve();
    assert.equal((await install).error, undefined);
    assert.equal((await update).value.version, "2.0.0");
    assert.deepEqual(versions, ["1.0.0", "2.0.0"]);
    assert.equal(fs.readFileSync(payloadPath(), "utf8"), "2.0.0");
  });

  it("installs a genuinely missing server when update owns its first installation lease", async () => {
    const adapter = register();
    adapter.latestServerVersion = async () => "2.0.0";
    assert.equal(managed.installFor(adapter), null);
    const record = await managed.update(adapter.id);
    assert.equal(record.version, "2.0.0");
    assert.equal(fs.readFileSync(payloadPath(), "utf8"), "2.0.0");
    assert.equal(managed.installFor(adapter).version, "2.0.0");
    assert.equal(managed.installationStatus(adapter.id), null);
    assert.deepEqual(transientPaths(), []);
  });

  it("reports release cleanup failure and keeps the installation queue reusable", async () => {
    const adapter = register();
    const remove = fs.promises.rm;
    let failed = false;
    mock.method(fs.promises, "rm", (filename, options) => {
      if (!failed && path.basename(filename).startsWith(`.released-${adapter.id}-`)) {
        failed = true;
        return Promise.reject(new Error("Released lock cleanup failed"));
      }
      return remove(filename, options);
    });
    await assert.rejects(managed.install(adapter.id, { version: "1.0.0" }), {
      message: /Released lock cleanup failed/,
    });
    assert.equal(failed, true);
    assert.equal(managed.installationStatus(adapter.id), "failed");
    assert.equal(fs.readFileSync(payloadPath(), "utf8"), "1.0.0");
    const next = await managed.install(adapter.id, { version: "2.0.0" });
    assert.equal(next.version, "2.0.0");
    assert.equal(managed.installationStatus(adapter.id), null);
    assert.equal(fs.readFileSync(payloadPath(), "utf8"), "2.0.0");
    assert.deepEqual(transientPaths(), []);
  });

  it("expires a completed hook's API signal without replacing its successful result", async () => {
    let api, signal;
    const adapter = register(async (context) => {
      api = context.api;
      signal = context.signal;
      assert.equal(api.signal.aborted, false);
      return writePayload(context);
    });
    const record = await managed.install(adapter.id, { version: "1.0.0" });
    assert.equal(record.version, "1.0.0");
    await conditionPromise(() => api.signal.aborted && signal.aborted);
    assert.equal(api.signal.reason.name, "AbortError");
    assert.throws(
      () => api.setServerInstallationStatus("failed"),
      (error) => error.name === "AbortError",
    );
    assert.equal(managed.installationStatus(adapter.id), null);
    assert.equal(managed.installFor(adapter).version, "1.0.0");
  });

  it("continues the queue after an invalid staged installation fails validation", async () => {
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const adapter = register(async (context) => {
      if (context.version === "1.0.0") {
        entered.resolve();
        await release.promise;
        return { version: "1.0.0", module: "missing.js" };
      }
      return writePayload(context);
    });
    const first = outcome(managed.install(adapter.id, { version: "1.0.0" }));
    await entered.promise;
    const second = outcome(managed.install(adapter.id, { version: "2.0.0" }));
    release.resolve();
    assert.match((await first).error.message, /missing\.js/);
    assert.equal((await second).error, undefined);
    assert.equal(fs.readFileSync(payloadPath(), "utf8"), "2.0.0");
    assert.deepEqual(transientPaths(), []);
  });

  it("cancels a stuck update lookup without changing a healthy installation", async () => {
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    let api;
    const adapter = register();
    await managed.install(adapter.id, { version: "1.0.0" });
    adapter.latestServerVersion = async (capabilities) => {
      api = capabilities;
      entered.resolve();
      await release.promise;
      return "2.0.0";
    };
    const caller = new AbortController();
    const update = outcome(managed.update(adapter.id, { signal: caller.signal }));
    await entered.promise;
    caller.abort();
    try {
      assert.equal((await promptly(update)).error?.name, "AbortError");
      assert.equal(api.signal.aborted, true);
      assert.equal(fs.readFileSync(payloadPath(), "utf8"), "1.0.0");
      assert.equal(managed.installFor(adapter).version, "1.0.0");
    } finally {
      release.resolve();
      await update;
    }
    await flush();
    assert.equal(fs.readFileSync(payloadPath(), "utf8"), "1.0.0");
  });

  it("cancels a queued caller without entering its hook or disrupting its predecessor", async () => {
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const versions = [];
    register(async (context) => {
      versions.push(context.version);
      entered.resolve();
      await release.promise;
      return writePayload(context);
    });
    const first = outcome(managed.install("installation-test", { version: "1.0.0" }));
    await entered.promise;
    const caller = new AbortController();
    const second = outcome(
      managed.install("installation-test", { version: "2.0.0", signal: caller.signal }),
    );
    caller.abort();
    try {
      assert.equal((await promptly(second)).error?.name, "AbortError");
      assert.deepEqual(versions, ["1.0.0"]);
    } finally {
      release.resolve();
      await first;
      await second;
    }
    assert.equal(fs.readFileSync(payloadPath(), "utf8"), "1.0.0");
    assert.deepEqual(transientPaths(), []);
  });

  it("cancels a stuck hook and expires its download and status capabilities", async () => {
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const finished = Promise.withResolvers();
    const lateErrors = [];
    let hookContext;
    const events = [];
    managed.onDidChangeInstallation((event) => events.push(event));
    register(async (context) => {
      hookContext = context;
      entered.resolve();
      await release.promise;
      try {
        context.api.setServerInstallationStatus("installing");
      } catch (error) {
        lateErrors.push(error);
      }
      try {
        await context.api.downloadFile(
          "https://fixture.test/late",
          path.join(context.storagePath, "server.js"),
        );
      } catch (error) {
        lateErrors.push(error);
      }
      finished.resolve();
      return { module: "server.js", version: "1.0.0" };
    });
    const caller = new AbortController();
    const install = outcome(managed.install("installation-test", { signal: caller.signal }));
    await entered.promise;
    caller.abort();
    try {
      assert.equal((await promptly(install)).error?.name, "AbortError");
      assert.equal(hookContext.signal.aborted, true);
      assert.equal(hookContext.api.signal.aborted, true);
      const settledEvents = events.slice();
      release.resolve();
      await promptly(finished.promise);
      await conditionPromise(() => transientPaths().length === 0);
      assert.deepEqual(
        lateErrors.map((error) => error.name),
        ["AbortError", "AbortError"],
      );
      assert.deepEqual(events, settledEvents);
      assert.deepEqual(requests, []);
      assert.equal(fs.existsSync(payloadPath()), false);
    } finally {
      release.resolve();
      await install;
    }
  });

  it("cancels a stuck descriptor download without writing its late response", async () => {
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const payload = Buffer.from("native server");
    const adapter = {
      id: "installation-test",
      displayName: "Release Server",
      grammarScopes: ["source.installation-test"],
      resolveServer: async () => null,
      managedServer: {
        source: "github-release",
        repository: "fixture/server",
        displayName: "Release Server",
        assetType: "binary",
        assetFor: () => "server.exe",
        checksum: "sha256-sidecar",
        binary: "server.exe",
      },
    };
    manager.registerAdapter(adapter);
    managed.fetchUrl = async (url, options) => {
      requests.push({ url, options });
      entered.resolve(options);
      await release.promise;
      return response(payload);
    };
    const caller = new AbortController();
    const install = outcome(
      managed.install(adapter.id, { version: "1.0.0", signal: caller.signal }),
    );
    const fetchOptions = await entered.promise;
    caller.abort();
    try {
      assert.equal((await promptly(install)).error?.name, "AbortError");
      assert.equal(fetchOptions.signal.aborted, true);
      await conditionPromise(() => transientPaths().length === 0);
      assert.deepEqual(transientPaths(), []);
      release.resolve();
      await flush();
      assert.equal(requests.length, 1);
      assert.equal(fs.existsSync(path.join(storageRoot, adapter.id)), false);
      assert.deepEqual(transientPaths(), []);
    } finally {
      release.resolve();
      await install;
    }
  });

  it("retires an unregistered adapter's queued and active operations", async () => {
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const versions = [];
    const adapter = register(async (context) => {
      versions.push(context.version);
      entered.resolve();
      await release.promise;
      return { module: "server.js", version: context.version };
    });
    const first = outcome(managed.install(adapter.id, { version: "1.0.0" }));
    await entered.promise;
    const queued = outcome(managed.install(adapter.id, { version: "2.0.0" }));
    await manager.unregisterAdapter(adapter);
    try {
      assert.equal((await promptly(first)).error?.name, "AbortError");
      assert.equal((await promptly(queued)).error?.name, "AbortError");
      assert.deepEqual(versions, ["1.0.0"]);
      assert.equal(managed.installationStatus(adapter.id), null);
    } finally {
      release.resolve();
      await Promise.all([first, queued]);
    }
    await conditionPromise(() => transientPaths().length === 0);
  });

  it("lets a replacement adapter install without receiving the old hook's late effects", async () => {
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    let oldApi;
    const retired = register(async ({ api, storagePath }) => {
      oldApi = api;
      entered.resolve();
      await release.promise;
      await fs.promises.writeFile(path.join(storagePath, "server.js"), "retired server");
      return { module: "server.js", version: "old" };
    });
    const old = outcome(managed.install(retired.id));
    await entered.promise;
    await manager.unregisterAdapter(retired);
    const replacement = register(mock.fn(writePayload));
    const next = outcome(managed.install(replacement.id, { version: "2.0.0" }));
    try {
      assert.equal((await promptly(old)).error?.name, "AbortError");
      const events = [];
      managed.onDidChangeInstallation((event) => events.push(event));
      assert.throws(
        () => oldApi.setServerInstallationStatus("failed"),
        (error) => error.name === "AbortError",
      );
      assert.equal(replacement.installServer.mock.callCount(), 0);
      release.resolve();
      assert.equal((await next).error, undefined);
      assert.equal(replacement.installServer.mock.callCount(), 1);
      const settledEvents = events.slice();
      await conditionPromise(() => transientPaths().length === 0);
      await flush();
      assert.equal(fs.readFileSync(payloadPath(), "utf8"), "2.0.0");
      assert.equal(managed.installFor(replacement).version, "2.0.0");
      assert.deepEqual(events, settledEvents);
      assert.deepEqual(transientPaths(), []);
    } finally {
      release.resolve();
      await Promise.all([old, next]);
    }
  });

  it("aborts outstanding hooks and removes their staging when the manager deactivates", async () => {
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    let context;
    register(async (next) => {
      context = next;
      entered.resolve();
      await release.promise;
      return { module: "server.js", version: "1.0.0" };
    });
    const install = outcome(managed.install("installation-test"));
    await entered.promise;
    try {
      await promptly(manager.deactivate());
      assert.equal((await promptly(install)).error?.name, "AbortError");
      assert.equal(context.signal.aborted, true);
      assert.equal(fs.existsSync(payloadPath()), false);
      await assert.rejects(managed.install("installation-test"));
    } finally {
      release.resolve();
      await install;
    }
    await conditionPromise(() => transientPaths().length === 0);
  });

  it("can dispose repeatedly while cancelling both active and queued work", async () => {
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    register(async () => {
      entered.resolve();
      await release.promise;
      return { module: "server.js", version: "1.0.0" };
    });
    const active = outcome(managed.install("installation-test"));
    await entered.promise;
    const queued = outcome(managed.uninstall("installation-test"));
    try {
      await promptly(Promise.all([managed.dispose(), managed.dispose()]));
      assert.equal((await promptly(active)).error?.name, "AbortError");
      assert.equal((await promptly(queued)).error?.name, "AbortError");
    } finally {
      release.resolve();
      await Promise.all([active, queued]);
    }
    await conditionPromise(() => transientPaths().length === 0);
  });

  it("keeps a healthy installation when stopping its sessions fails during replacement", async () => {
    const adapter = register();
    await managed.install(adapter.id, { version: "1.0.0" });
    const stopSessionsResult = new Error("The server could not stop");
    mock.method(managed, "stopSessions", async () => {
      throw stopSessionsResult;
    });
    const reattach = mock.method(manager, "scheduleReattachAll", () => {});
    manager.reattachAll.mock.resetCalls();
    await assert.rejects(managed.install(adapter.id, { version: "2.0.0" }), {
      message: /could not stop/,
    });
    assert.equal(fs.readFileSync(payloadPath(), "utf8"), "1.0.0");
    assert.equal(managed.installFor(adapter).version, "1.0.0");
    assert.equal(manager.reattachAll.mock.callCount(), 0);
    assert.equal(reattach.mock.callCount(), 1);
    assert.deepEqual(transientPaths(), []);
  });

  it("keeps a healthy installation when stopping its sessions fails during uninstall", async () => {
    const adapter = register();
    await managed.install(adapter.id, { version: "1.0.0" });
    const stopSessionsResult = new Error("The server could not stop");
    mock.method(managed, "stopSessions", async () => {
      throw stopSessionsResult;
    });
    const reattach = mock.method(manager, "scheduleReattachAll", () => {});
    manager.reattachAll.mock.resetCalls();
    await assert.rejects(managed.uninstall(adapter.id), { message: /could not stop/ });
    assert.equal(fs.readFileSync(payloadPath(), "utf8"), "1.0.0");
    assert.equal(managed.installFor(adapter).version, "1.0.0");
    assert.equal(manager.reattachAll.mock.callCount(), 0);
    assert.equal(reattach.mock.callCount(), 1);
  });

  it("schedules reattachment after a failed swap restores the old installation", async () => {
    const adapter = register();
    await managed.install(adapter.id, { version: "1.0.0" });
    const target = path.join(storageRoot, adapter.id);
    const rename = fs.promises.rename;
    mock.method(fs.promises, "rename", (from, to) => {
      if (path.basename(from) === "stage" && to === target)
        return Promise.reject(new Error("Staged replacement failed"));
      return rename(from, to);
    });
    const reattach = mock.method(manager, "scheduleReattachAll", () => {});
    manager.reattachAll.mock.resetCalls();
    await assert.rejects(managed.install(adapter.id, { version: "2.0.0" }), {
      message: /Staged replacement failed/,
    });
    assert.equal(fs.readFileSync(payloadPath(), "utf8"), "1.0.0");
    assert.equal(managed.installFor(adapter).version, "1.0.0");
    assert.equal(reattach.mock.callCount(), 1);
    assert.equal(manager.reattachAll.mock.callCount(), 0);
    assert.deepEqual(transientPaths(), []);
  });

  it("reports a missing managed payload rather than silently falling back", async () => {
    const adapter = register();
    await managed.install(adapter.id, { version: "1.0.0" });
    fs.rmSync(payloadPath());
    assert.throws(() => managed.installFor(adapter), { message: /installation-test.*server\.js/i });
    const context = manager.adapterContext(adapter, scratch);
    assert.throws(context.getManagedServer, { message: /reinstall|install again/i });
  });

  it("reports a corrupt install record and preserves it for recovery", async () => {
    const adapter = register();
    await managed.install(adapter.id, { version: "1.0.0" });
    const recordPath = path.join(storageRoot, adapter.id, "install.json");
    fs.writeFileSync(recordPath, "{unreadable record");
    assert.throws(() => managed.installFor(adapter), {
      message: /installation-test.*install\.json/i,
    });
    assert.equal(fs.readFileSync(recordPath, "utf8"), "{unreadable record");
    assert.equal(fs.readFileSync(payloadPath(), "utf8"), "1.0.0");
  });

  it("verifies a custom hook download before committing its install record", async () => {
    const payload = Buffer.from("downloaded server");
    const digest = `sha256:${crypto.createHash("sha256").update(payload).digest("hex")}`;
    const adapter = register(async ({ api, storagePath, version }) => {
      await api.downloadFile("https://fixture.test/server", path.join(storagePath, "server.js"), {
        digest,
      });
      return { module: "server.js", version };
    });
    const record = await managed.install(adapter.id, { version: "1.0.0" });
    assert.equal(record.version, "1.0.0");
    assert.deepEqual(fs.readFileSync(payloadPath()), payload);
    assert.equal(requests.length, 1);
    assert.notEqual(requests[0].options.signal, undefined);
    assert.deepEqual(transientPaths(), []);
  });
});
