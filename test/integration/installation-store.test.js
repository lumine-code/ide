const { describe, beforeEach, afterEach, it, mock } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { spawn } = require("node:child_process");
const { setTimeout: delay } = require("node:timers/promises");
const InstallationStore = require("../../lib/installation/installation-store");

describe("InstallationStore", () => {
  let scratch, storageRoot, store, leases, children;
  const record = (version = "1.0", payload = { binary: "server" }) => ({
    version,
    source: "adapter",
    installedAt: new Date().toISOString(),
    ...payload,
  });
  const payloadAt = (directory, version = "1.0", payload = { binary: "server" }) => {
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(
      path.join(directory, "install.json"),
      JSON.stringify(record(version, payload)),
    );
    for (const relative of [payload.binary, payload.module].filter(Boolean)) {
      const filename = path.join(directory, relative);
      fs.mkdirSync(path.dirname(filename), { recursive: true });
      fs.writeFileSync(filename, version);
    }
  };
  const acquire = async (options = {}, selectedStore = store) => {
    const lease = await selectedStore.acquire("ide-test", options);
    if (lease) leases.push(lease);
    return lease;
  };
  const childOwner = (body, { retirementFailures = 0 } = {}) => {
    const modulePath = require.resolve("../../lib/installation/installation-store");
    const source = `
      const fs = require('node:fs');
      const path = require('node:path');
      const Store = require(${JSON.stringify(modulePath)});
      (async () => {
        let renameFailures = 0;
        const fileSystem = {...fs,promises:{...fs.promises,rename:async (from,to) => {
          if (renameFailures < ${retirementFailures} &&
              ['.released-','.retired-'].some(prefix => path.basename(to).startsWith(prefix))) {
            renameFailures++;
            throw Object.assign(new Error('Lock directory is busy'),{code:'EPERM'});
          }
          return fs.promises.rename(from,to);
        }}};
        const store = new Store({storageRoot:${JSON.stringify(storageRoot)},pollInterval:5,fileSystem});
        const lease = await store.acquire('ide-test');
        ${body}
      })().catch(error => { process.send({error:error.stack}); process.exitCode = 1; });
    `;
    const child = spawn(process.execPath, ["-e", source], {
      windowsHide: true,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    });
    children.push(child);
    return child;
  };
  const message = (child) =>
    new Promise((resolve, reject) => {
      const received = (value) => {
        cleanup();
        if (value.error) reject(new Error(value.error));
        else resolve(value);
      };
      const closed = (code) => {
        cleanup();
        reject(new Error(`Installation fixture exited before its message (${code})`));
      };
      const cleanup = () => {
        child.off("message", received);
        child.off("close", closed);
      };
      child.on("message", received);
      child.on("close", closed);
    });
  const stopChild = (child) =>
    new Promise((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) return resolve();
      child.once("close", resolve);
      child.kill();
    });

  beforeEach(() => {
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), "ide-installation-store-"));
    storageRoot = path.join(scratch, "servers");
    store = new InstallationStore({ storageRoot, pollInterval: 5 });
    leases = [];
    children = [];
  });
  afterEach(async () => {
    for (const child of children) await stopChild(child);
    for (const lease of leases) await lease.release();
    if (
      path.dirname(scratch) !== path.resolve(os.tmpdir()) ||
      !path.basename(scratch).startsWith("ide-installation-store-")
    )
      throw new Error("Refusing to remove an unexpected installation store test path");
    fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it("distinguishes absent installations from missing and malformed records", () => {
    assert.equal(store.read("ide-test"), null);
    const target = store.directoryFor("ide-test");
    fs.mkdirSync(target, { recursive: true });
    assert.throws(() => store.read("ide-test"), {
      message: /damaged:.*install.json.*Reinstall or remove/,
    });
    fs.writeFileSync(path.join(target, "install.json"), "{");
    assert.throws(() => store.read("ide-test"), { message: /damaged:.*install.json/ });
  });

  it("checks every named payload and required record field", () => {
    const target = store.directoryFor("ide-test");
    payloadAt(target, "1.0", { binary: "server", module: "entry.js" });
    assert.equal(store.read("ide-test").version, "1.0");
    fs.unlinkSync(path.join(target, "entry.js"));
    assert.throws(() => store.read("ide-test"), {
      message: /module payload is missing or unusable/,
    });
    for (const invalid of [
      [],
      null,
      {},
      record("", { binary: "server" }),
      { ...record(), installedAt: "unknown" },
    ]) {
      fs.writeFileSync(path.join(target, "install.json"), JSON.stringify(invalid));
      assert.throws(() => store.read("ide-test"), { message: /managed installation.*damaged/ });
    }
  });

  it("requires an explicit adapter capability for payload-free installations", () => {
    payloadAt(store.directoryFor("ide-test"), "1.0", {});
    assert.throws(() => store.read("ide-test"), { message: /names no server payload/ });
    assert.equal(store.read("ide-test", { allowEmptyPayload: true }).version, "1.0");
  });

  it("accepts an explicitly unversioned adapter record without accepting a missing version", async () => {
    const lease = await acquire();
    await lease.createStage();
    payloadAt(lease.stagePath);
    const installed = await lease.replace(record(null));
    assert.equal(installed.version, null);
    assert.equal(store.read("ide-test").version, null);
    const missingVersion = record();
    delete missingVersion.version;
    fs.writeFileSync(path.join(lease.targetPath, "install.json"), JSON.stringify(missingVersion));
    assert.throws(() => store.read("ide-test"), { message: /invalid version/ });
  });

  it("lets only the operation owning a verified lease inspect its absent install", async () => {
    const lease = await acquire();
    assert.throws(() => store.read("ide-test"), { message: /being changed/ });
    assert.equal(store.read("ide-test", { lease }), null);
    const another = new InstallationStore({ storageRoot });
    assert.throws(() => another.read("ide-test", { lease }), { message: /own lease/ });
    await lease.release();
    assert.throws(() => store.read("ide-test", { lease }), { message: /no longer owned/ });
  });

  it("refuses path traversal, absolute paths and links to another installation", () => {
    const target = store.directoryFor("ide-test");
    payloadAt(target);
    for (const binary of [
      "../server",
      "..\\server",
      "C:\\outside\\server",
      path.join(scratch, "server"),
    ]) {
      fs.writeFileSync(
        path.join(target, "install.json"),
        JSON.stringify(record("1.0", { binary })),
      );
      assert.throws(() => store.read("ide-test"), { message: /contained relative path|escapes/ });
    }
    const outside = path.join(scratch, "outside");
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, "server"), "outside");
    fs.symlinkSync(
      outside,
      path.join(target, "linked"),
      process.platform === "win32" ? "junction" : "dir",
    );
    fs.writeFileSync(
      path.join(target, "install.json"),
      JSON.stringify(record("1.0", { binary: "linked/server" })),
    );
    assert.throws(() => store.read("ide-test"), { message: /payload is missing or unusable/ });
    assert.throws(() => store.directoryFor("../ide-test"), { message: /valid adapter ID/ });
  });

  it("validates the complete stage before moving the previous installation", async () => {
    payloadAt(store.directoryFor("ide-test"));
    const lease = await acquire();
    await lease.createStage();
    const validate = mock.fn();
    await assert.rejects(lease.replace(record("2.0"), { validate }), {
      message: /payload is missing/,
    });
    assert.equal(validate.mock.callCount(), 0);
    assert.equal(store.read("ide-test").version, "1.0");
    payloadAt(lease.stagePath, "2.0");
    const outside = path.join(scratch, "outside");
    fs.mkdirSync(outside);
    fs.symlinkSync(
      outside,
      path.join(lease.stagePath, "escape"),
      process.platform === "win32" ? "junction" : "dir",
    );
    await assert.rejects(lease.replace(record("2.0"), { validate }), { message: /link outside/ });
    assert.equal(store.read("ide-test").version, "1.0");
  });

  it("atomically installs a validated stage and removes the old backup", async () => {
    payloadAt(store.directoryFor("ide-test"));
    const lease = await acquire();
    await lease.createStage();
    payloadAt(lease.stagePath, "2.0");
    const replaced = await lease.replace(record("2.0"), {
      validate: async (staged) => {
        assert.equal(staged.version, "2.0");
        assert.equal(store.read("ide-test").version, "1.0");
      },
    });
    assert.equal(replaced.version, "2.0");
    assert.equal(fs.existsSync(lease.backupPath), false);
    assert.equal(fs.existsSync(lease.stagePath), false);
  });

  it("serializes same-process windows and aborts a waiting acquisition", async () => {
    const first = await acquire();
    await first.createStage();
    const secondStore = new InstallationStore({ storageRoot, pollInterval: 5 });
    const controller = new AbortController();
    const waiting = secondStore.acquire("ide-test", { signal: controller.signal });
    controller.abort(new Error("Window closed"));
    await assert.rejects(waiting, { message: /Window closed/ });
    assert.equal(await secondStore.acquire("ide-test", { wait: false }), null);
    assert.equal(fs.existsSync(first.stagePath), true);
    await first.release();
    const second = await acquire({}, secondStore);
    assert.notEqual(second.token, first.token);
    await second.createStage();
    assert.notEqual(second.stagePath, first.stagePath);
  });

  it("refuses mutations after the owning lease has been released", async () => {
    const lease = await acquire();
    await lease.release();
    await assert.rejects(lease.createStage(), { message: /no longer owned/ });
    await assert.rejects(lease.replace(record()), { message: /no longer owned/ });
    await assert.rejects(lease.uninstall(), { message: /no longer owned/ });
    await assert.rejects(lease.recover(), { message: /no longer owned/ });
  });

  it("sweeps without waiting behind a live lease and preserves unowned legacy files", async () => {
    const lease = await acquire();
    await lease.createStage();
    for (const name of [".stage-ide-test-1-1", ".backup-ide-test-1-1"])
      fs.mkdirSync(path.join(storageRoot, name));
    await store.sweep();
    assert.equal(fs.existsSync(lease.stagePath), true);
    assert.equal(fs.existsSync(path.join(storageRoot, ".stage-ide-test-1-1")), true);
    assert.equal(fs.existsSync(path.join(storageRoot, ".backup-ide-test-1-1")), true);
  });

  it("enforces the lease across a real second process", async () => {
    const child = childOwner(
      `await lease.createStage(); process.send({stage:lease.stagePath}); process.on('message', async () => { await lease.release(); process.disconnect(); });`,
    );
    const ready = await message(child);
    assert.equal(await store.acquire("ide-test", { wait: false }), null);
    await store.sweep();
    assert.equal(fs.existsSync(ready.stage), true);
    const waiting = acquire();
    child.send("release");
    const acquired = await waiting;
    assert.ok(acquired);
    assert.equal(fs.existsSync(ready.stage), false);
  });

  it("recovers only a conclusively dead process's stage", async () => {
    const child = childOwner(
      `await lease.createStage(); process.send({stage:lease.stagePath}); process.on('message', () => {});`,
    );
    const ready = await message(child);
    await stopChild(child);
    await store.sweep();
    assert.equal(fs.existsSync(ready.stage), false);
    assert.equal(store.read("ide-test"), null);
  });

  it("restores the previous install after a process dies between renames", async () => {
    payloadAt(store.directoryFor("ide-test"));
    const child = childOwner(
      `await lease.createStage(); lease.transaction.operation='replace'; lease.transaction.phase='prepared'; await lease.writeTransaction(); await fs.promises.rename(lease.targetPath,lease.backupPath); process.send({backup:lease.backupPath}); process.on('message', () => {});`,
    );
    const ready = await message(child);
    assert.equal(fs.existsSync(ready.backup), true);
    assert.throws(() => store.read("ide-test"), { message: /being changed or requires recovery/ });
    await stopChild(child);
    await store.sweep();
    assert.equal(store.read("ide-test").version, "1.0");
    assert.equal(fs.existsSync(ready.backup), false);
  });

  it("keeps a successfully swapped install after a crash before the commit journal", async () => {
    payloadAt(store.directoryFor("ide-test"));
    const child = childOwner(
      `await lease.createStage(); fs.writeFileSync(require('node:path').join(lease.stagePath,'server'),'2.0'); fs.writeFileSync(require('node:path').join(lease.stagePath,'install.json'),JSON.stringify(${JSON.stringify(record("2.0"))})); lease.transaction.operation='replace'; lease.transaction.phase='prepared'; await lease.writeTransaction(); await fs.promises.rename(lease.targetPath,lease.backupPath); await fs.promises.rename(lease.stagePath,lease.targetPath); process.send({backup:lease.backupPath}); process.on('message', () => {});`,
    );
    const ready = await message(child);
    await stopChild(child);
    await store.sweep();
    assert.equal(store.read("ide-test").version, "2.0");
    assert.equal(fs.existsSync(ready.backup), false);
  });

  it("rolls back a failed swap without changing the previous install", async () => {
    payloadAt(store.directoryFor("ide-test"));
    const injected = {
      ...fs,
      promises: {
        ...fs.promises,
        rename: async (from, to) => {
          if (path.basename(from) === "stage" && to === store.directoryFor("ide-test"))
            throw new Error("New payload is locked");
          return fs.promises.rename(from, to);
        },
      },
    };
    const lease = await acquire({}, new InstallationStore({ storageRoot, fileSystem: injected }));
    await lease.createStage();
    payloadAt(lease.stagePath, "2.0");
    await assert.rejects(lease.replace(record("2.0")), { message: /New payload is locked/ });
    assert.equal(store.read("ide-test").version, "1.0");
    assert.equal(fs.existsSync(lease.backupPath), false);
  });

  it("preserves and later recovers the backup when rollback also fails", async () => {
    payloadAt(store.directoryFor("ide-test"));
    const injected = {
      ...fs,
      promises: {
        ...fs.promises,
        rename: async (from, to) => {
          if (
            ["stage", "backup"].includes(path.basename(from)) &&
            to === store.directoryFor("ide-test")
          )
            throw new Error("Installation is locked");
          return fs.promises.rename(from, to);
        },
      },
    };
    const lease = await acquire({}, new InstallationStore({ storageRoot, fileSystem: injected }));
    await lease.createStage();
    payloadAt(lease.stagePath, "2.0");
    await assert.rejects(lease.replace(record("2.0")), { message: /backup is preserved/ });
    assert.equal(fs.existsSync(lease.backupPath), true);
    await lease.release();
    await store.sweep();
    assert.equal(store.read("ide-test").version, "1.0");
    assert.equal(fs.existsSync(lease.backupPath), false);
  });

  it("does not restore a committed uninstall when backup cleanup fails", async () => {
    payloadAt(store.directoryFor("ide-test"));
    const injected = {
      ...fs,
      promises: {
        ...fs.promises,
        rm: async (filename, options) => {
          if (path.basename(filename) === "backup") throw new Error("Backup is locked");
          return fs.promises.rm(filename, options);
        },
      },
    };
    const lease = await acquire({}, new InstallationStore({ storageRoot, fileSystem: injected }));
    await assert.rejects(lease.uninstall(), { message: /Backup is locked/ });
    assert.equal(store.read("ide-test"), null);
    await lease.release();
    await store.sweep();
    assert.equal(store.read("ide-test"), null);
    assert.equal(fs.existsSync(lease.backupPath), false);
  });

  it("does not reclaim an owner whose liveness cannot be determined", async () => {
    const lease = await acquire();
    const unknown = new InstallationStore({ storageRoot, isProcessAlive: () => undefined });
    assert.equal(await unknown.acquire("ide-test", { wait: false }), null);
    await lease.release();
    await delay(1);
  });

  async function abandonedLock() {
    await store.prepare();
    const lockPath = path.join(store.locksRoot, "ide-test");
    const observed = {
      format: 1,
      adapterId: "ide-test",
      token: randomUUID(),
      pid: 1,
      host: store.host,
    };
    fs.mkdirSync(lockPath);
    fs.writeFileSync(path.join(lockPath, "owner.json"), JSON.stringify(observed));
    return { lockPath, observed };
  }

  for (const code of ["EPERM", "EACCES", "EBUSY"]) {
    it(`preserves a competing recovery marker when Windows reports ${code} for its hard link`, async () => {
      const { lockPath, observed } = await abandonedLock();
      const marker = path.join(lockPath, "reaper.json");
      const competing = { token: randomUUID(), pid: 2, host: store.host };
      fs.writeFileSync(marker, JSON.stringify(competing));
      const recovering = new InstallationStore({
        storageRoot,
        isProcessAlive: (pid) => pid !== observed.pid,
        fileSystem: {
          ...fs,
          promises: {
            ...fs.promises,
            link: async () => {
              throw Object.assign(new Error("Recovery marker already exists"), { code });
            },
          },
        },
      });

      assert.equal(await recovering.reclaim(lockPath, observed), false);
      assert.deepEqual(JSON.parse(fs.readFileSync(marker, "utf8")), competing);
      assert.deepEqual(store.readOwner(lockPath), observed);
    });
  }

  it("retries a temporarily blocked recovery claim without a marker", async () => {
    const { lockPath, observed } = await abandonedLock();
    let attempts = 0;
    const recovering = new InstallationStore({
      storageRoot,
      isProcessAlive: () => false,
      fileSystem: {
        ...fs,
        promises: {
          ...fs.promises,
          link: async (from, to) => {
            if (attempts++ === 0)
              throw Object.assign(new Error("Lock directory is busy"), { code: "EPERM" });
            return fs.promises.link(from, to);
          },
        },
      },
    });

    assert.equal(await recovering.reclaim(lockPath, observed), true);
    assert.equal(attempts, 2);
    assert.equal(fs.existsSync(lockPath), false);
    assert.deepEqual(fs.readdirSync(store.locksRoot), []);
  });

  it("does not claim a replacement lock after its first recovery link is blocked", async () => {
    const { lockPath, observed } = await abandonedLock();
    const replacement = { ...observed, token: randomUUID() };
    let attempts = 0;
    const recovering = new InstallationStore({
      storageRoot,
      isProcessAlive: () => false,
      fileSystem: {
        ...fs,
        promises: {
          ...fs.promises,
          link: async () => {
            attempts++;
            fs.writeFileSync(path.join(lockPath, "owner.json"), JSON.stringify(replacement));
            throw Object.assign(new Error("Lock directory is being replaced"), { code: "EPERM" });
          },
        },
      },
    });

    assert.equal(await recovering.reclaim(lockPath, observed), false);
    assert.equal(attempts, 1);
    assert.deepEqual(store.readOwner(lockPath), replacement);
    assert.equal(fs.existsSync(path.join(lockPath, "reaper.json")), false);
  });

  it("bounds recovery claim retries and preserves ownership on persistent failure", async () => {
    const { lockPath, observed } = await abandonedLock();
    const denied = Object.assign(new Error("Recovery claim is denied"), { code: "EPERM" });
    let attempts = 0;
    const recovering = new InstallationStore({
      storageRoot,
      isProcessAlive: () => false,
      fileSystem: {
        ...fs,
        promises: {
          ...fs.promises,
          link: async () => {
            attempts++;
            throw denied;
          },
        },
      },
    });

    await assert.rejects(recovering.reclaim(lockPath, observed), (actualError) =>
      isDeepStrictEqual(actualError, denied),
    );
    assert.equal(attempts, 11);
    assert.deepEqual(store.readOwner(lockPath), observed);
    assert.deepEqual(fs.readdirSync(store.locksRoot), ["ide-test"]);
  });

  it("retries a busy lock retirement without admitting a contender or honoring cancellation", async () => {
    let renameFailures = 0;
    const injected = {
      ...fs,
      promises: {
        ...fs.promises,
        rename: async (from, to) => {
          if (path.basename(to).startsWith(".released-") && renameFailures < 2) {
            renameFailures++;
            throw Object.assign(new Error("Lock directory is busy"), { code: "EPERM" });
          }
          return fs.promises.rename(from, to);
        },
      },
    };
    const controller = new AbortController();
    const lease = await acquire(
      { signal: controller.signal },
      new InstallationStore({ storageRoot, fileSystem: injected }),
    );
    let successor;
    const waiting = acquire().then((owned) => (successor = owned));
    controller.abort(new Error("Installation cancelled"));
    const released = lease.release();
    await delay(10);
    assert.equal(successor, undefined);
    assert.equal(lease.active, true);
    assert.equal(store.readOwner(lease.lockPath).token, lease.token);
    await released;
    assert.equal(renameFailures, 2);
    assert.equal(lease.active, false);
    assert.notEqual((await waiting).token, lease.token);
  });

  it("bounds retirement retries and preserves the owned live lock on persistent failure", async () => {
    let blocked = true;
    let attempts = 0;
    const denied = Object.assign(new Error("Lock directory is busy"), { code: "EACCES" });
    const injected = {
      ...fs,
      promises: {
        ...fs.promises,
        rename: async (from, to) => {
          if (blocked && path.basename(to).startsWith(".released-")) {
            attempts++;
            throw denied;
          }
          return fs.promises.rename(from, to);
        },
      },
    };
    const lease = await acquire({}, new InstallationStore({ storageRoot, fileSystem: injected }));
    try {
      await assert.rejects(lease.release(), (actualError) =>
        isDeepStrictEqual(actualError, denied),
      );
      assert.equal(attempts, 11);
      assert.equal(lease.active, true);
      assert.equal(store.readOwner(lease.lockPath).token, lease.token);
      assert.equal(await acquire({ wait: false }), null);
    } finally {
      blocked = false;
    }
    await lease.release();
    assert.equal(lease.active, false);
  });

  it("never retires a different lock generation after a failed rename", async () => {
    let attempts = 0;
    const successorToken = randomUUID();
    const injected = {
      ...fs,
      promises: {
        ...fs.promises,
        rename: async (from, to) => {
          if (path.basename(to).startsWith(".released-") && attempts++ === 0) {
            const owner = store.readOwner(from);
            fs.writeFileSync(
              path.join(from, "owner.json"),
              JSON.stringify({ ...owner, token: successorToken }),
            );
            throw Object.assign(new Error("Lock directory is busy"), { code: "EBUSY" });
          }
          return fs.promises.rename(from, to);
        },
      },
    };
    const lease = await acquire({}, new InstallationStore({ storageRoot, fileSystem: injected }));
    try {
      await assert.rejects(lease.release(), { message: /no longer owned/ });
      assert.equal(attempts, 1);
      assert.equal(store.readOwner(lease.lockPath).token, successorToken);
      assert.equal(lease.active, true);
    } finally {
      fs.writeFileSync(path.join(lease.lockPath, "owner.json"), JSON.stringify(lease.owner));
    }
  });

  for (const changed of ["owner", "liveness", "reaper"]) {
    it(`revalidates ${changed} before retrying an orphaned lock retirement`, async () => {
      const lease = await acquire();
      const replacement = randomUUID();
      let alive = false;
      let attempts = 0;
      const marker = path.join(lease.lockPath, "reaper.json");
      const injected = {
        ...fs,
        promises: {
          ...fs.promises,
          rename: async (from, to) => {
            if (path.basename(to).startsWith(".retired-")) {
              attempts++;
              if (changed === "owner")
                fs.writeFileSync(
                  path.join(from, "owner.json"),
                  JSON.stringify({ ...lease.owner, token: replacement }),
                );
              else if (changed === "liveness") alive = true;
              else {
                const reaper = JSON.parse(fs.readFileSync(marker, "utf8"));
                fs.writeFileSync(marker, JSON.stringify({ ...reaper, token: replacement }));
              }
              throw Object.assign(new Error("Lock directory is busy"), { code: "EPERM" });
            }
            return fs.promises.rename(from, to);
          },
        },
      };
      const recovering = new InstallationStore({
        storageRoot,
        fileSystem: injected,
        isProcessAlive: () => alive,
      });
      try {
        assert.equal(await recovering.acquire("ide-test", { wait: false }), null);
        assert.equal(attempts, 1);
        assert.equal(
          store.readOwner(lease.lockPath).token,
          changed === "owner" ? replacement : lease.token,
        );
        if (changed === "reaper")
          assert.equal(JSON.parse(fs.readFileSync(marker, "utf8")).token, replacement);
        else assert.equal(fs.existsSync(marker), false);
      } finally {
        fs.writeFileSync(path.join(lease.lockPath, "owner.json"), JSON.stringify(lease.owner));
      }
    });
  }

  for (const retirementFailures of [0, 2]) {
    it(`serializes competing processes that reclaim the same orphaned lock${retirementFailures ? " despite temporary retirement failures" : ""}`, async () => {
      const abandoned = childOwner(
        `await lease.createStage(); process.send({stage:lease.stagePath}); process.on('message', () => {});`,
      );
      await message(abandoned);
      await stopChild(abandoned);
      const activity = path.join(scratch, "activity.jsonl");
      const workers = Array.from({ length: 3 }, () =>
        childOwner(
          `
      fs.appendFileSync(${JSON.stringify(activity)},JSON.stringify({event:'start',token:lease.token})+'\\n');
      await new Promise(resolve => setTimeout(resolve,20));
      fs.appendFileSync(${JSON.stringify(activity)},JSON.stringify({event:'end',token:lease.token})+'\\n');
      await lease.release(); process.send({released:true,renameFailures}); process.disconnect();
    `,
          { retirementFailures },
        ),
      );
      const replies = await Promise.all(workers.map(message));
      assert.deepEqual(
        replies.map(({ renameFailures }) => renameFailures),
        Array(3).fill(retirementFailures),
      );
      const events = fs
        .readFileSync(activity, "utf8")
        .trim()
        .split(/\r?\n/)
        .map((line) => JSON.parse(line));
      assert.equal(events.length, 6);
      for (let index = 0; index < events.length; index += 2) {
        assert.equal(events[index].event, "start");
        assert.deepEqual(events[index + 1], { event: "end", token: events[index].token });
      }
      assert.equal(new Set(events.map(({ token }) => token)).size, 3);
      assert.equal(fs.existsSync(path.join(store.locksRoot, "ide-test")), false);
    });
  }

  it("releases a live lock when its own abandoned stage cannot yet be removed", async () => {
    let locked = true;
    const injected = {
      ...fs,
      promises: {
        ...fs.promises,
        rm: async (filename, options) => {
          if (locked && filename.startsWith(path.join(storageRoot, ".transactions")))
            throw new Error("Stage is locked");
          return fs.promises.rm(filename, options);
        },
      },
    };
    const lease = await acquire({}, new InstallationStore({ storageRoot, fileSystem: injected }));
    await lease.createStage();
    await assert.rejects(lease.release(), { message: /Stage is locked/ });
    assert.equal(lease.active, false);
    locked = false;
    await store.sweep();
    assert.equal(fs.existsSync(lease.stagePath), false);
  });

  it("refuses cancellation during validation before the previous install moves", async () => {
    payloadAt(store.directoryFor("ide-test"));
    const controller = new AbortController();
    const lease = await acquire({ signal: controller.signal });
    await lease.createStage();
    payloadAt(lease.stagePath, "2.0");
    await assert.rejects(
      lease.replace(record("2.0"), {
        validate: async () => {
          controller.abort(new Error("Installation cancelled"));
        },
      }),
      { message: /Installation cancelled/ },
    );
    assert.equal(store.read("ide-test").version, "1.0");
    await lease.release();
    assert.equal(fs.existsSync(lease.stagePath), false);
  });

  it("rolls back when cancellation arrives between the two replacement renames", async () => {
    payloadAt(store.directoryFor("ide-test"));
    const controller = new AbortController();
    const injected = {
      ...fs,
      promises: {
        ...fs.promises,
        rename: async (from, to) => {
          await fs.promises.rename(from, to);
          if (from === store.directoryFor("ide-test") && path.basename(to) === "backup")
            controller.abort(new Error("Installation cancelled during swap"));
        },
      },
    };
    const lease = await acquire(
      { signal: controller.signal },
      new InstallationStore({ storageRoot, fileSystem: injected }),
    );
    await lease.createStage();
    payloadAt(lease.stagePath, "2.0");
    await assert.rejects(lease.replace(record("2.0")), { message: /cancelled during swap/ });
    assert.equal(store.read("ide-test").version, "1.0");
    await lease.release();
    assert.equal(fs.existsSync(lease.backupPath), false);
  });

  it("finishes the commit when cancellation arrives after the new target is visible", async () => {
    payloadAt(store.directoryFor("ide-test"));
    const controller = new AbortController();
    const injected = {
      ...fs,
      promises: {
        ...fs.promises,
        rename: async (from, to) => {
          await fs.promises.rename(from, to);
          if (path.basename(from) === "stage" && to === store.directoryFor("ide-test"))
            controller.abort(new Error("Window closed after commit"));
        },
      },
    };
    const lease = await acquire(
      { signal: controller.signal },
      new InstallationStore({ storageRoot, fileSystem: injected }),
    );
    await lease.createStage();
    payloadAt(lease.stagePath, "2.0");
    assert.equal((await lease.replace(record("2.0"))).version, "2.0");
    assert.equal(fs.existsSync(lease.backupPath), false);
    await lease.release();
    assert.equal(store.read("ide-test").version, "2.0");
  });

  it("finishes a linearized uninstall despite cancellation during its rename", async () => {
    payloadAt(store.directoryFor("ide-test"));
    const controller = new AbortController();
    const injected = {
      ...fs,
      promises: {
        ...fs.promises,
        rename: async (from, to) => {
          await fs.promises.rename(from, to);
          if (from === store.directoryFor("ide-test") && path.basename(to) === "backup")
            controller.abort(new Error("Window closed during uninstall"));
        },
      },
    };
    const lease = await acquire(
      { signal: controller.signal },
      new InstallationStore({ storageRoot, fileSystem: injected }),
    );
    assert.equal(await lease.uninstall(), true);
    assert.equal(store.read("ide-test"), null);
    assert.equal(fs.existsSync(lease.backupPath), false);
    await lease.release();
  });
});
