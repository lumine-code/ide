const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const childProcess = require("node:child_process");
const { EventEmitter } = require("node:events");
const { PassThrough } = require("node:stream");
const { pipeline } = require("node:stream/promises");
const { setTimeout: sleep } = require("node:timers/promises");
const { setTimeout: schedule, clearTimeout: cancelTimer } = require("node:timers");
const { ZipFile } = require("yazl");

const deferred = () => {
  let resolve, reject;
  const promise = new Promise((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
};
const response = (body) => ({
  ok: true,
  status: 200,
  json: async () => body,
  text: async () => String(body),
  arrayBuffer: async () => Buffer.from(String(body)),
});

async function within(promise, description, timeout = 10000) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_resolve, reject) => {
        timer = schedule(() => reject(new Error(`Timed out waiting for ${description}.`)), timeout);
      }),
    ]);
  } finally {
    cancelTimer(timer);
  }
}

describe("Installation I/O ownership", () => {
  let scratch, owner, sources, managed, api, InstallApi;
  const createApi = (options) =>
    new InstallApi(managed, { id: "ide-fixture" }, { signal: owner.signal, ...options });

  beforeEach(() => {
    jasmine.useRealClock();
    // Earlier package lifecycle specs may discard both helpers and their
    // dependency modules. Always construct and spy on the current generation.
    InstallApi = require("../lib/install-api");
    const ServerReleaseSources = require("../lib/server-release-sources");
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), "ide-install-io-"));
    owner = new AbortController();
    sources = new ServerReleaseSources({ fetchUrl: async () => response("payload") });
    managed = {
      download: (...args) => sources.download(...args),
      verifyDigest: (...args) => sources.verifyDigest(...args),
      githubRelease: (...args) => sources.githubRelease(...args),
      githubReleases: (...args) => sources.githubReleases(...args),
      npmMetadata: (...args) => sources.npmMetadata(...args),
      toRelease: (...args) => sources.toRelease(...args),
      extract: (...args) => sources.extract(...args),
      remove: (target) => fs.promises.rm(target, { force: true }),
      setInstallationStatus: jasmine.createSpy("setInstallationStatus"),
    };
    api = createApi();
  });

  afterEach(() => {
    owner.abort();
    fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it("passes cancellation through release metadata and preserves source errors", async () => {
    const seen = [];
    sources.fetchUrl = async (url, init) => {
      seen.push({ url, init });
      return response({ tag_name: "v2.3.4", assets: [] });
    };
    expect((await api.githubReleaseByTag("example/server", "v2.3.4")).version).toBe("2.3.4");
    expect(seen[0].init.signal.aborted).toBe(false);
    expect(seen[0].init.headers.Accept).toBe("application/vnd.github+json");
    sources.fetchUrl = async () => ({ ok: false, status: 403 });
    await expectAsync(api.latestGithubRelease("example/server")).toBeRejectedWithError(/403/);
  });

  it("cancels metadata that ignores abort without waiting for response headers", async () => {
    const transfer = deferred();
    let signal;
    sources.fetchUrl = (_url, init) => {
      signal = init.signal;
      return transfer.promise;
    };
    const pending = api.npmPackageLatestVersion("server");
    owner.abort();
    await expectAsync(pending).toBeRejectedWith(owner.signal.reason);
    expect(signal.aborted).toBe(true);
    transfer.reject(new Error("late transport failure"));
    await Promise.resolve();
  });

  it("selects an explicit npm release channel without changing the default", async () => {
    const requests = [];
    sources.fetchUrl = async (url) => {
      requests.push(url);
      return response({ version: url.endsWith("/rc") ? "4.0.0-rc.2" : "3.5.0" });
    };
    expect(await api.npmPackageLatestVersion("graphql-language-service-cli", { tag: "rc" })).toBe(
      "4.0.0-rc.2",
    );
    expect(await api.npmPackageLatestVersion("graphql-language-service-cli")).toBe("3.5.0");
    expect(requests[0]).toMatch(/graphql-language-service-cli\/rc$/);
    expect(requests[1]).toMatch(/graphql-language-service-cli\/latest$/);
  });

  it("rejects invalid npm release channels before requesting metadata", async () => {
    sources.fetchUrl = jasmine.createSpy("fetch");
    for (const tag of ["", "../latest", "next tag", null, {}])
      await expectAsync(api.npmPackageLatestVersion("server", { tag })).toBeRejectedWithError(
        /dist-tag/,
      );
    expect(sources.fetchUrl).not.toHaveBeenCalled();
  });

  it("cancels a stalled download body and consumes its late rejection", async () => {
    const body = deferred();
    const entered = deferred();
    sources.fetchUrl = async () => ({
      ok: true,
      status: 200,
      arrayBuffer: () => {
        entered.resolve();
        return body.promise;
      },
    });
    const target = path.join(scratch, "late", "server");
    const pending = api.downloadFile("https://fixture/server", target);
    await entered.promise;
    owner.abort();
    await expectAsync(pending).toBeRejectedWith(owner.signal.reason);
    body.reject(new Error("late body failure"));
    await Promise.resolve();
    expect(fs.existsSync(path.dirname(target))).toBe(false);
  });

  it("never writes a late successful payload after its operation is cancelled", async () => {
    const transfer = deferred();
    managed.download = () => transfer.promise;
    const target = path.join(scratch, "late", "server");
    const pending = api.downloadFile("https://fixture/server", target);
    owner.abort();
    await expectAsync(pending).toBeRejectedWith(owner.signal.reason);
    transfer.resolve(Buffer.from("late bytes"));
    await Promise.resolve();
    await Promise.resolve();
    expect(fs.existsSync(path.dirname(target))).toBe(false);
  });

  it("combines a call's cancellation with the owner without expiring the owner", async () => {
    const call = new AbortController();
    const transfer = deferred();
    managed.download = () => transfer.promise;
    const target = path.join(scratch, "server");
    const pending = api.downloadFile("https://fixture/server", target, { signal: call.signal });
    call.abort();
    await expectAsync(pending).toBeRejectedWith(call.signal.reason);
    transfer.resolve(Buffer.from("late bytes"));
    expect(owner.signal.aborted).toBe(false);
    managed.download = async () => Buffer.from("current bytes");
    await api.downloadFile("https://fixture/server", target);
    expect(fs.readFileSync(target, "utf8")).toBe("current bytes");
  });

  it("expires synchronous reads, status updates, child jobs and borrowed resolution together", async () => {
    owner.abort();
    expect(api.signal).toBe(owner.signal);
    expect(() => api.setServerInstallationStatus("downloading")).toThrow(owner.signal.reason);
    expect(() => api.npmPackageInstalledVersion("server", scratch)).toThrow(owner.signal.reason);
    await expectAsync(
      api.npmInstallPackage("server", "1.0.0", path.join(scratch, "npm")),
    ).toBeRejectedWith(owner.signal.reason);
    await expectAsync(api.makeFileExecutable(path.join(scratch, "server"))).toBeRejectedWith(
      owner.signal.reason,
    );
    await expectAsync(
      api.verifyFileChecksum(path.join(scratch, "server"), "sha256:00"),
    ).toBeRejectedWith(owner.signal.reason);
    await expectAsync(api.resolver.select({ names: ["node"] })).toBeRejectedWith(
      owner.signal.reason,
    );
    expect(managed.setInstallationStatus).not.toHaveBeenCalled();
    expect(fs.readdirSync(scratch)).toEqual([]);
  });

  it("checks registration ownership again after a successful download", async () => {
    const transfer = deferred();
    let active = true;
    const reason = new DOMException("Adapter was removed.", "AbortError");
    api = new InstallApi(
      managed,
      { id: "ide-fixture" },
      {
        assertActive: () => {
          if (!active) throw reason;
        },
      },
    );
    managed.download = () => transfer.promise;
    const target = path.join(scratch, "late", "server");
    const pending = api.downloadFile("https://fixture/server", target);
    active = false;
    transfer.resolve(Buffer.from("late bytes"));
    await expectAsync(pending).toBeRejectedWith(reason);
    expect(fs.existsSync(path.dirname(target))).toBe(false);
  });

  it("does not write an npm project after cancellation during directory creation", async () => {
    const mkdir = fs.promises.mkdir;
    const target = path.join(scratch, "npm");
    const reason = new DOMException("Installation was cancelled.", "AbortError");
    spyOn(fs.promises, "mkdir").and.callFake(async (...args) => {
      await mkdir(...args);
      if (args[0] === target) owner.abort(reason);
    });
    const spawnNpm = jasmine.createSpy("spawn npm");
    api = createApi({ spawnNpm });
    await expectAsync(api.npmInstallPackage("server", "1.0.0", target)).toBeRejectedWith(reason);
    expect(fs.readdirSync(target)).toEqual([]);
    expect(spawnNpm).not.toHaveBeenCalled();
  });

  for (const closeBeforeVerification of [true, false]) {
    it(`waits for owned npm retirement with ${closeBeforeVerification ? "early" : "missing"} stdio close`, async () => {
      const started = deferred();
      const retirement = deferred();
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      const windows = process.platform === "win32";
      const spawnNpm = (_command, args, options) => {
        expect(args[1]).toBe(windows ? '"server@^1 || ^2"' : "server@^1 || ^2");
        expect(options.detached).toBe(!windows);
        started.resolve();
        return child;
      };
      const terminateProcess = jasmine
        .createSpy("terminateProcess")
        .and.returnValue(retirement.promise);
      api = createApi({ spawnNpm, terminateProcess });
      const pending = api.npmInstallPackage("server", "^1 || ^2", scratch);
      let settled = false;
      pending.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        },
      );
      await started.promise;
      owner.abort();
      if (closeBeforeVerification) child.emit("close", null, "SIGKILL");
      await sleep(0);
      expect(settled).toBe(false);
      expect(terminateProcess).toHaveBeenCalledOnceWith(child, {
        scope: windows ? "tree" : "group",
      });

      retirement.resolve({ exited: true, verified: true, error: null });
      await expectAsync(within(pending, "verified npm retirement")).toBeRejectedWith(
        owner.signal.reason,
      );
      expect(child.stdout.destroyed).toBe(true);
      expect(child.stderr.destroyed).toBe(true);
    });
  }

  for (const editorRestarts of [false, true]) {
    it(`retains the real lease after unverified npm retirement until ${editorRestarts ? "the owner exits" : "a retry proves it stopped"}`, async () => {
      const InstallationController = require("../lib/installation-controller");
      const InstallationStore = require("../lib/installation-store");
      const adapter = { id: "ide-fixture" };
      const store = new InstallationStore({ storageRoot: scratch });
      const controller = new InstallationController({
        assertActive() {},
        acquire: (...args) => store.acquire(...args),
        setStatus() {},
      });
      const started = deferred();
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      const sweepError = new Error("Could not verify the process tree");
      let verified = false;
      const pending = controller.run(
        adapter,
        async (operation, lease) => {
          const stage = await lease.createStage();
          const api = createApi({
            signal: operation.signal,
            assertActive: operation.assertActive,
            retainStaging: operation.retainStaging,
            spawnNpm() {
              started.resolve(stage);
              return child;
            },
            terminateProcess: async () => ({
              exited: true,
              verified,
              error: verified ? null : sweepError,
            }),
          });
          // An adapter that catches the failure still cannot publish this stage.
          await api.npmInstallPackage("server", "1.0.0", stage).catch(() => {});
          operation.assertActive();
        },
        { signal: owner.signal },
      );
      const worker = controller.queues.get(adapter.id);
      const retainedError = worker.catch((error) => error);
      const visibleError = pending.catch((error) => error);
      const stage = await started.promise;
      owner.abort();
      expect(await visibleError).toBe(owner.signal.reason);
      const error = await within(retainedError, "unverified npm retirement");
      expect(error.message).toMatch(/Staging is retained/);
      expect(error.cause).toBe(sweepError);
      expect(child.stdout.destroyed).toBe(true);
      expect(child.stderr.destroyed).toBe(true);
      expect(fs.existsSync(stage)).toBe(true);

      expect(await store.acquire(adapter.id, { wait: false })).toBeNull();
      if (editorRestarts) {
        controller.dispose();
        const nextEditor = new InstallationStore({
          storageRoot: scratch,
          isProcessAlive: () => false,
        });
        const recovered = await nextEditor.acquire(adapter.id, { wait: false });
        expect(recovered).not.toBeNull();
        expect(fs.existsSync(stage)).toBe(false);
        await recovered?.release();
        return;
      }

      const installAgain = jasmine.createSpy("install again").and.callFake(() => {
        expect(fs.existsSync(stage)).toBe(false);
      });
      await expectAsync(controller.run(adapter, installAgain)).toBeRejectedWith(error);
      expect(installAgain).not.toHaveBeenCalled();
      expect(fs.existsSync(stage)).toBe(true);

      verified = true;
      await controller.run(adapter, installAgain);
      expect(installAgain).toHaveBeenCalledTimes(1);
    });
  }

  it("keeps operation status on its captured owner callback", () => {
    const status = jasmine.createSpy("operation status");
    api = new InstallApi(
      managed,
      { id: "ide-fixture" },
      { signal: owner.signal, setStatus: status },
    );
    api.setServerInstallationStatus("installing");
    expect(status).toHaveBeenCalledWith("installing");
    expect(managed.setInstallationStatus).not.toHaveBeenCalled();
  });

  it("reports missing npm and a bounded diagnostic tail from failed npm processes", async () => {
    let missing = true;
    api = createApi({
      spawnNpm: () => {
        const child = new EventEmitter();
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        queueMicrotask(() => {
          if (missing)
            child.emit("error", Object.assign(new Error("not found"), { code: "ENOENT" }));
          else child.stderr.write(`${"x".repeat(70000)}\nDependency tree is incompatible.`);
          child.stdout.end();
          child.stderr.end();
          child.emit("close", 1, null);
        });
        return child;
      },
    });
    await expectAsync(api.npmInstallPackage("server", "1.0.0", scratch)).toBeRejectedWithError(
      /Could not find.*PATH/,
    );
    missing = false;
    const error = await api
      .npmInstallPackage("server", "1.0.0", scratch)
      .catch((failure) => failure);
    expect(error.message).toMatch(/npm could not install server@1\.0\.0/);
    expect(error.message).toMatch(/Dependency tree is incompatible\.$/);
    expect(error.message.length).toBeLessThan(66000);
  });

  it("preserves a semver range and a directory containing shell characters in Windows npm", async () => {
    if (process.platform !== "win32") return;
    const target = path.join(scratch, "npm tree & sources");
    const captured = path.join(target, "captured.txt");
    fs.mkdirSync(target);
    fs.writeFileSync(path.join(target, "npm.cmd"), `@echo off\r\n> "${captured}" echo %2\r\n`);
    const key = Object.keys(process.env).find((name) => name.toLowerCase() === "path") || "PATH";
    const previous = process.env[key];
    try {
      process.env[key] = `${target};${previous || ""}`;
      await api.npmInstallPackage("server", "^1 || >=2 <3", target);
      expect(fs.readFileSync(captured, "utf8").trim()).toBe('"server@^1 || >=2 <3"');
    } finally {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    }
  });

  it("kills an npm descendant with ignored stdio before it can write after cancellation", async () => {
    const ready = path.join(scratch, "descendant-ready");
    const late = path.join(scratch, "late-write");
    const trigger = path.join(scratch, "write-after-cancellation");
    const descendant = path.join(scratch, "descendant.cjs");
    const parent = path.join(scratch, "npm.cjs");
    fs.writeFileSync(
      descendant,
      [
        'const fs = require("node:fs");',
        'process.on("SIGTERM", () => {});',
        "fs.writeFileSync(process.argv[2], String(process.pid));",
        'const timer = setInterval(() => { if (fs.existsSync(process.argv[4])) { clearInterval(timer); fs.writeFileSync(process.argv[3], "late bytes"); } }, 10);',
      ].join("\n"),
    );
    fs.writeFileSync(
      parent,
      [
        'require("node:child_process").spawn(process.execPath, process.argv.slice(2), { stdio: "ignore", env: process.env });',
        "setInterval(() => {}, 1000);",
      ].join("\n"),
    );
    let child;
    api = createApi({
      spawnNpm: (_command, _args, options) => {
        child = childProcess.spawn(process.execPath, [parent, descendant, ready, late, trigger], {
          ...options,
          shell: false,
          env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
        });
        if (process.platform === "linux") {
          const stat = fs.readFileSync(`/proc/${child.pid}/stat`, "utf8");
          const group = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[2]);
          expect(group).toBe(child.pid);
        }
        return child;
      },
    });
    const pending = api.npmInstallPackage("server", "1.0.0", scratch);
    const polling = new AbortController();
    pending.catch(() => {});
    try {
      const marker = async () => {
        while (!fs.existsSync(ready)) await sleep(20, undefined, { signal: polling.signal });
      };
      await within(
        Promise.race([
          marker(),
          pending.then(() => {
            throw new Error("npm fixture exited before its descendant was ready.");
          }),
        ]),
        "npm descendant startup marker",
      );
      owner.abort();
      await expectAsync(within(pending, "cancelled npm process closure")).toBeRejectedWith(
        owner.signal.reason,
      );
      // Arm the write only after the helper releases staging: a write while
      // taskkill is still settling is not a write from an orphaned process.
      fs.writeFileSync(trigger, "write now");
      // Package VM globals can retain the runner's fake setTimeout binding.
      await sleep(500);
      expect(fs.existsSync(late)).toBe(false);
    } finally {
      polling.abort();
      // A surviving fixture descendant exits naturally once its trigger is
      // armed. Never target a PID from the ready file after the tree closed.
      fs.writeFileSync(trigger, "cleanup");
      owner.abort();
      if (child?.pid && child.exitCode === null && child.signalCode === null) {
        await require("lumine").terminateOwnedProcess(child, {
          scope: process.platform === "win32" ? "tree" : "group",
        });
      }
      await within(
        pending.catch(() => {}),
        "npm fixture cleanup",
      );
    }
  });

  it("cancels checksum sidecars and refuses all expired verification policies", async () => {
    const transfer = deferred();
    sources.fetchUrl = () => transfer.promise;
    const pending = sources.verify(
      Buffer.from("payload"),
      "https://fixture/server",
      "sha256-sidecar",
      { signal: owner.signal },
    );
    owner.abort();
    await expectAsync(pending).toBeRejectedWith(owner.signal.reason);
    transfer.resolve(response("0".repeat(64)));
    expect(() =>
      sources.verifyDigest(Buffer.from("payload"), "sha256:00", "server", { signal: owner.signal }),
    ).toThrow(owner.signal.reason);
    expect(() =>
      sources.verifyIntegrity(Buffer.from("payload"), "sha512-AA==", "server", {
        signal: owner.signal,
      }),
    ).toThrow(owner.signal.reason);
  });

  it("validates a verified payload before any filesystem operation", async () => {
    const payload = Buffer.from("payload");
    const digest = `sha256:${crypto.createHash("sha256").update(payload).digest("hex")}`;
    await expectAsync(
      api.downloadFile("https://fixture/server", path.join(scratch, "valid"), { digest }),
    ).toBeResolved();
    await expectAsync(
      api.downloadFile("https://fixture/server", path.join(scratch, "wrong", "server"), {
        digest: `sha256:${"0".repeat(64)}`,
      }),
    ).toBeRejectedWithError(/published checksum/);
    expect(fs.existsSync(path.join(scratch, "wrong"))).toBe(false);
  });

  it("rejects expired archive extraction before creating a destination", async () => {
    owner.abort();
    const target = path.join(scratch, "archive");
    for (const name of ["server.tar.gz", "server.tar.xz", "server.zip"])
      await expectAsync(
        sources.extract("absent", target, name, 0, { signal: owner.signal }),
      ).toBeRejectedWith(owner.signal.reason);
    expect(fs.existsSync(target)).toBe(false);
  });

  it("stops a ZIP before later entries and closes its current writer on cancellation", async () => {
    const archive = path.join(scratch, "server.zip");
    const zip = new ZipFile();
    zip.addBuffer(Buffer.alloc(1024, "a"), "first");
    zip.addBuffer(Buffer.from("later bytes"), "second");
    zip.end();
    await pipeline(zip.outputStream, fs.createWriteStream(archive));
    const write = fs.createWriteStream;
    let output;
    spyOn(fs, "createWriteStream").and.callFake((filename, options) => {
      const stream = write(filename, options);
      if (path.basename(filename) === "first") {
        output = stream;
        stream.once("finish", () => owner.abort());
      }
      return stream;
    });
    const target = path.join(scratch, "zip");
    const pending = sources.extract(archive, target, archive, 0, { signal: owner.signal });
    await expectAsync(pending).toBeRejected();
    expect(owner.signal.aborted).toBe(true);
    expect(output.closed).toBe(true);
    expect(fs.existsSync(path.join(target, "second"))).toBe(false);
  });

  it("removes decoded XZ staging and closes its writer when cancelled before unpacking", async () => {
    const archive = path.join(__dirname, "fixtures", "install-server.tar.xz");
    const write = fs.createWriteStream;
    let output;
    spyOn(fs, "createWriteStream").and.callFake((filename, options) => {
      const stream = write(filename, options);
      if (path.basename(filename) === "payload.tar") {
        output = stream;
        stream.once("finish", () => owner.abort());
      }
      return stream;
    });
    const target = path.join(scratch, "xz");
    await expectAsync(
      sources.extract(archive, target, archive, 0, { signal: owner.signal }),
    ).toBeRejected();
    expect(owner.signal.aborted).toBe(true);
    expect(output.closed).toBe(true);
    expect(fs.readdirSync(target)).toEqual([]);
  });

  it("lets a started tar file settle while refusing later entries on cancellation", async () => {
    const tar = require("tar");
    const source = path.join(scratch, "tar-source");
    const target = path.join(scratch, "tar");
    fs.mkdirSync(source);
    fs.mkdirSync(target);
    fs.writeFileSync(path.join(source, "first"), Buffer.alloc(65536, "a"));
    fs.writeFileSync(path.join(source, "second"), "later bytes");
    const archive = path.join(scratch, "server.tar.gz");
    tar.createSync({ file: archive, cwd: source, gzip: true }, ["first", "second"]);
    const aborted = Object.getOwnPropertyDescriptor(
      Object.getPrototypeOf(owner.signal),
      "aborted",
    ).get;
    // The first filter call accepts its entry, then revokes the real owner.
    // This observes tar's I/O boundary without replacing an ESM export.
    spyOnProperty(owner.signal, "aborted", "get").and.callFake(() => {
      const wasAborted = aborted.call(owner.signal);
      if (!wasAborted) owner.abort();
      return wasAborted;
    });
    await expectAsync(
      sources.extract(archive, target, archive, 0, { signal: owner.signal }),
    ).toBeRejected();
    expect(owner.signal.aborted).toBe(true);
    expect(fs.statSync(path.join(target, "first")).size).toBe(65536);
    expect(fs.existsSync(path.join(target, "second"))).toBe(false);
  });
  for (const suffix of ["tar.gz", "tar.xz"]) {
    it(`does not allocate extraction I/O when cancelled while loading ${suffix}`, async () => {
      const archive = path.join(scratch, `unopened.${suffix}`);
      const target = path.join(scratch, `cancelled-${suffix}`);
      const reason = new Error("Extraction dependency loading cancelled");
      const stat = spyOn(fs, "stat").and.callThrough();
      const pending = sources.extract(archive, target, archive, 0, { signal: owner.signal });
      owner.abort(reason);
      await expectAsync(pending).toBeRejectedWith(reason);
      expect(stat.calls.allArgs().some(([filename]) => filename === archive)).toBe(false);
      expect(fs.existsSync(target)).toBe(false);
    });
  }
});
