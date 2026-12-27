const { describe, beforeEach, mock, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const specDirectory = require("node:path").resolve(__dirname, "../../spec");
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
    // Earlier package lifecycle specs may discard both helpers and their
    // dependency modules. Always construct and spy on the current generation.
    InstallApi = require("../../lib/installation/install-api");
    const ServerReleaseSources = require("../../lib/installation/server-release-sources");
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
      setInstallationStatus: mock.fn(),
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
    assert.equal((await api.githubReleaseByTag("example/server", "v2.3.4")).version, "2.3.4");
    assert.equal(seen[0].init.signal.aborted, false);
    assert.equal(seen[0].init.headers.Accept, "application/vnd.github+json");
    sources.fetchUrl = async () => ({ ok: false, status: 403 });
    await assert.rejects(api.latestGithubRelease("example/server"), { message: /403/ });
  });

  it("cancels metadata that ignores abort without waiting for response headers", async () => {
    const transfer = Promise.withResolvers();
    let signal;
    sources.fetchUrl = (_url, init) => {
      signal = init.signal;
      return transfer.promise;
    };
    const pending = api.npmPackageLatestVersion("server");
    owner.abort();
    await assert.rejects(pending, (actualError) =>
      isDeepStrictEqual(actualError, owner.signal.reason),
    );
    assert.equal(signal.aborted, true);
    transfer.reject(new Error("late transport failure"));
    await Promise.resolve();
  });

  it("selects an explicit npm release channel without changing the default", async () => {
    const requests = [];
    sources.fetchUrl = async (url) => {
      requests.push(url);
      return response({ version: url.endsWith("/rc") ? "4.0.0-rc.2" : "3.5.0" });
    };
    assert.equal(
      await api.npmPackageLatestVersion("graphql-language-service-cli", { tag: "rc" }),
      "4.0.0-rc.2",
    );
    assert.equal(await api.npmPackageLatestVersion("graphql-language-service-cli"), "3.5.0");
    assert.match(requests[0], /graphql-language-service-cli\/rc$/);
    assert.match(requests[1], /graphql-language-service-cli\/latest$/);
  });

  it("rejects invalid npm release channels before requesting metadata", async () => {
    sources.fetchUrl = mock.fn();
    for (const tag of ["", "../latest", "next tag", null, {}])
      await assert.rejects(api.npmPackageLatestVersion("server", { tag }), { message: /dist-tag/ });
    assert.equal(sources.fetchUrl.mock.callCount(), 0);
  });

  function streamingResponse(source) {
    return {
      status: 200,
      ok: true,
      body: new ReadableStream(source),
      arrayBuffer() {
        throw new Error("The installer buffered a streamed response.");
      },
    };
  }

  it("publishes verified chunks atomically and rechecks the file without reading it all", async (t) => {
    const target = path.join(scratch, "server");
    const payload = Buffer.alloc(512 * 1024, 17);
    const digest = "sha512:" + crypto.createHash("sha512").update(payload).digest("hex");
    fs.writeFileSync(target, "previous");
    const first = Promise.withResolvers();
    let stream;
    const response = streamingResponse({
      start(controller) {
        stream = controller;
        controller.enqueue(payload.subarray(0, 100000));
      },
      pull() {
        first.resolve();
      },
    });
    sources.fetchUrl = async () => response;
    const pending = api.downloadFile("https://fixture/server", target, { digest });
    await Promise.race([first.promise, pending]);
    assert.equal(fs.readFileSync(target, "utf8"), "previous");
    stream.enqueue(payload.subarray(100000));
    stream.close();
    assert.equal(await pending, target);
    assert.deepEqual(fs.readFileSync(target), payload);
    assert.deepEqual(fs.readdirSync(scratch), ["server"]);
    const readFile = fs.promises.readFile;
    t.mock.method(fs.promises, "readFile", (file, ...args) => {
      assert.notEqual(file, target);
      return readFile(file, ...args);
    });
    await api.verifyFileChecksum(target, digest);
  });

  it("cancels a stalled web stream, closes its writer and leaves an earlier file intact", async (t) => {
    const target = path.join(scratch, "server");
    fs.writeFileSync(target, "previous");
    const accepted = Promise.withResolvers();
    const cancel = t.mock.fn();
    const response = streamingResponse({
      start(controller) {
        controller.enqueue(Buffer.from("unfinished"));
      },
      pull() {
        accepted.resolve();
      },
      cancel: () => cancel(),
    });
    sources.fetchUrl = async () => response;
    const pending = api.downloadFile("https://fixture/server", target);
    await Promise.race([accepted.promise, pending]);
    owner.abort();
    await assert.rejects(pending, (error) => error === owner.signal.reason);
    assert.equal(cancel.mock.callCount(), 1);
    assert.equal(fs.readFileSync(target, "utf8"), "previous");
    assert.deepEqual(fs.readdirSync(scratch), ["server"]);
  });

  it("discards a partial transfer and verifies only the retried body", async () => {
    let attempts = 0;
    sources.fetchPolicy = { attempts: 2, delay: () => {} };
    sources.fetchUrl = async () => {
      if (++attempts > 1) return new Response("good bytes");
      return streamingResponse({
        start(controller) {
          controller.enqueue(Buffer.from("partial"));
        },
        pull(controller) {
          controller.error(Object.assign(new Error("reset"), { code: "ECONNRESET" }));
        },
      });
    };
    const target = path.join(scratch, "server");
    const digest = "sha256:" + crypto.createHash("sha256").update("good bytes").digest("hex");
    await api.downloadFile("https://fixture/server", target, { digest });
    assert.equal(attempts, 2);
    assert.equal(fs.readFileSync(target, "utf8"), "good bytes");
    assert.deepEqual(fs.readdirSync(scratch), ["server"]);
  });

  it("keeps the previous file and skips extraction after a streamed checksum mismatch", async (t) => {
    const target = path.join(scratch, "server");
    fs.writeFileSync(target, "previous");
    sources.fetchUrl = async () => new Response("bad bytes");
    const digest = "sha256:" + "0".repeat(64);
    const extract = t.mock.method(managed, "extract");
    for (const [file, type] of [
      [target, "uncompressed"],
      [path.join(scratch, "missing", "server"), "zip"],
    ]) {
      await assert.rejects(
        api.downloadFile("https://fixture/tool", file, { type, digest }),
        /published checksum/,
      );
    }
    assert.equal(extract.mock.callCount(), 0);
    assert.equal(fs.readFileSync(target, "utf8"), "previous");
    assert.deepEqual(fs.readdirSync(scratch), ["server"]);
  });

  it("cancels a stalled download body and consumes its late rejection", async () => {
    const body = Promise.withResolvers();
    const entered = Promise.withResolvers();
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
    await assert.rejects(pending, (actualError) =>
      isDeepStrictEqual(actualError, owner.signal.reason),
    );
    body.reject(new Error("late body failure"));
    await Promise.resolve();
    assert.equal(fs.existsSync(path.dirname(target)), false);
  });

  it("never writes a late successful payload after its operation is cancelled", async () => {
    const transfer = Promise.withResolvers();
    managed.download = () => transfer.promise;
    const target = path.join(scratch, "late", "server");
    const pending = api.downloadFile("https://fixture/server", target);
    owner.abort();
    await assert.rejects(pending, (actualError) =>
      isDeepStrictEqual(actualError, owner.signal.reason),
    );
    transfer.resolve(Buffer.from("late bytes"));
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(fs.existsSync(path.dirname(target)), false);
  });

  it("combines a call's cancellation with the owner without expiring the owner", async () => {
    const call = new AbortController();
    const transfer = Promise.withResolvers();
    managed.download = () => transfer.promise;
    const target = path.join(scratch, "server");
    const pending = api.downloadFile("https://fixture/server", target, { signal: call.signal });
    call.abort();
    await assert.rejects(pending, (actualError) =>
      isDeepStrictEqual(actualError, call.signal.reason),
    );
    transfer.resolve(Buffer.from("late bytes"));
    assert.equal(owner.signal.aborted, false);
    managed.download = async () => Buffer.from("current bytes");
    await api.downloadFile("https://fixture/server", target);
    assert.equal(fs.readFileSync(target, "utf8"), "current bytes");
  });

  it("expires synchronous reads, status updates, child jobs and borrowed resolution together", async () => {
    owner.abort();
    assert.equal(api.signal, owner.signal);
    assert.throws(() => api.setServerInstallationStatus("downloading"), owner.signal.reason);
    assert.throws(() => api.npmPackageInstalledVersion("server", scratch), owner.signal.reason);
    await assert.rejects(
      api.npmInstallPackage("server", "1.0.0", path.join(scratch, "npm")),
      (actualError) => isDeepStrictEqual(actualError, owner.signal.reason),
    );
    await assert.rejects(api.makeFileExecutable(path.join(scratch, "server")), (actualError) =>
      isDeepStrictEqual(actualError, owner.signal.reason),
    );
    await assert.rejects(
      api.verifyFileChecksum(path.join(scratch, "server"), "sha256:00"),
      (actualError) => isDeepStrictEqual(actualError, owner.signal.reason),
    );
    await assert.rejects(api.resolver.select({ names: ["node"] }), (actualError) =>
      isDeepStrictEqual(actualError, owner.signal.reason),
    );
    assert.equal(managed.setInstallationStatus.mock.callCount(), 0);
    assert.deepEqual(fs.readdirSync(scratch), []);
  });

  it("checks registration ownership again after a successful download", async () => {
    const transfer = Promise.withResolvers();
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
    await assert.rejects(pending, (actualError) => isDeepStrictEqual(actualError, reason));
    assert.equal(fs.existsSync(path.dirname(target)), false);
  });

  it("does not write an npm project after cancellation during directory creation", async () => {
    const mkdir = fs.promises.mkdir;
    const target = path.join(scratch, "npm");
    const reason = new DOMException("Installation was cancelled.", "AbortError");
    mock.method(fs.promises, "mkdir", async (...args) => {
      await mkdir(...args);
      if (args[0] === target) owner.abort(reason);
    });
    const spawnNpm = mock.fn();
    api = createApi({ spawnNpm });
    await assert.rejects(api.npmInstallPackage("server", "1.0.0", target), (actualError) =>
      isDeepStrictEqual(actualError, reason),
    );
    assert.deepEqual(fs.readdirSync(target), []);
    assert.equal(spawnNpm.mock.callCount(), 0);
  });

  for (const closeBeforeVerification of [true, false]) {
    it(`waits for owned npm retirement with ${closeBeforeVerification ? "early" : "missing"} stdio close`, async () => {
      const started = Promise.withResolvers();
      const retirement = Promise.withResolvers();
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      const windows = process.platform === "win32";
      const spawnNpm = (_command, args, options) => {
        assert.equal(args[1], windows ? '"server@^1 || ^2"' : "server@^1 || ^2");
        assert.equal(options.detached, !windows);
        started.resolve();
        return child;
      };
      const terminateProcess = mock.fn(() => retirement.promise);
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
      assert.equal(settled, false);
      assert.deepEqual(globalThis.callArgs(terminateProcess), [
        [
          child,
          {
            scope: windows ? "tree" : "group",
          },
        ],
      ]);

      retirement.resolve({ exited: true, verified: true, error: null });
      await assert.rejects(within(pending, "verified npm retirement"), (actualError) =>
        isDeepStrictEqual(actualError, owner.signal.reason),
      );
      assert.equal(child.stdout.destroyed, true);
      assert.equal(child.stderr.destroyed, true);
    });
  }

  for (const editorRestarts of [false, true]) {
    it(`retains the real lease after unverified npm retirement until ${editorRestarts ? "the owner exits" : "a retry proves it stopped"}`, async () => {
      const InstallationController = require("../../lib/installation/installation-controller");
      const InstallationStore = require("../../lib/installation/installation-store");
      const adapter = { id: "ide-fixture" };
      const store = new InstallationStore({ storageRoot: scratch });
      const controller = new InstallationController({
        assertActive() {},
        acquire: (...args) => store.acquire(...args),
        setStatus() {},
      });
      const started = Promise.withResolvers();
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
      assert.equal(await visibleError, owner.signal.reason);
      const error = await within(retainedError, "unverified npm retirement");
      assert.match(error.message, /Staging is retained/);
      assert.equal(error.cause, sweepError);
      assert.equal(child.stdout.destroyed, true);
      assert.equal(child.stderr.destroyed, true);
      assert.equal(fs.existsSync(stage), true);

      assert.equal(await store.acquire(adapter.id, { wait: false }), null);
      if (editorRestarts) {
        controller.dispose();
        const nextEditor = new InstallationStore({
          storageRoot: scratch,
          isProcessAlive: () => false,
        });
        const recovered = await nextEditor.acquire(adapter.id, { wait: false });
        assert.notEqual(recovered, null);
        assert.equal(fs.existsSync(stage), false);
        await recovered?.release();
        return;
      }

      const installAgain = mock.fn(() => {
        assert.equal(fs.existsSync(stage), false);
      });
      await assert.rejects(controller.run(adapter, installAgain), (actualError) =>
        isDeepStrictEqual(actualError, error),
      );
      assert.equal(installAgain.mock.callCount(), 0);
      assert.equal(fs.existsSync(stage), true);

      verified = true;
      await controller.run(adapter, installAgain);
      assert.equal(installAgain.mock.callCount(), 1);
    });
  }

  it("keeps operation status on its captured owner callback", () => {
    const status = mock.fn();
    api = new InstallApi(
      managed,
      { id: "ide-fixture" },
      { signal: owner.signal, setStatus: status },
    );
    api.setServerInstallationStatus("installing");
    globalThis.assertCalledWith(status, "installing");
    assert.equal(managed.setInstallationStatus.mock.callCount(), 0);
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
    await assert.rejects(api.npmInstallPackage("server", "1.0.0", scratch), {
      message: /Could not find.*PATH/,
    });
    missing = false;
    const error = await api
      .npmInstallPackage("server", "1.0.0", scratch)
      .catch((failure) => failure);
    assert.match(error.message, /npm could not install server@1\.0\.0/);
    assert.match(error.message, /Dependency tree is incompatible\.$/);
    assert.ok(error.message.length < 66000);
  });

  it("preserves a semver range and a directory containing shell characters in Windows npm", async (t) => {
    if (process.platform !== "win32") return t.skip("Requires Windows");
    const target = path.join(scratch, "npm tree & sources");
    const captured = path.join(target, "captured.txt");
    fs.mkdirSync(target);
    fs.writeFileSync(path.join(target, "npm.cmd"), `@echo off\r\n> "${captured}" echo %2\r\n`);
    const key = Object.keys(process.env).find((name) => name.toLowerCase() === "path") || "PATH";
    const previous = process.env[key];
    try {
      process.env[key] = `${target};${previous || ""}`;
      await api.npmInstallPackage("server", "^1 || >=2 <3", target);
      assert.equal(fs.readFileSync(captured, "utf8").trim(), '"server@^1 || >=2 <3"');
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
          assert.equal(group, child.pid);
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
      await assert.rejects(within(pending, "cancelled npm process closure"), (actualError) =>
        isDeepStrictEqual(actualError, owner.signal.reason),
      );
      // Arm the write only after the helper releases staging: a write while
      // taskkill is still settling is not a write from an orphaned process.
      fs.writeFileSync(trigger, "write now");
      // Package VM globals can retain the runner's fake setTimeout binding.
      await sleep(500);
      assert.equal(fs.existsSync(late), false);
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
    const transfer = Promise.withResolvers();
    sources.fetchUrl = () => transfer.promise;
    const pending = sources.verify(
      Buffer.from("payload"),
      "https://fixture/server",
      "sha256-sidecar",
      { signal: owner.signal },
    );
    owner.abort();
    await assert.rejects(pending, (actualError) =>
      isDeepStrictEqual(actualError, owner.signal.reason),
    );
    transfer.resolve(response("0".repeat(64)));
    assert.throws(
      () =>
        sources.verifyDigest(Buffer.from("payload"), "sha256:00", "server", {
          signal: owner.signal,
        }),
      owner.signal.reason,
    );
    assert.throws(
      () =>
        sources.verifyIntegrity(Buffer.from("payload"), "sha512-AA==", "server", {
          signal: owner.signal,
        }),
      owner.signal.reason,
    );
  });

  it("validates a verified payload before any filesystem operation", async () => {
    const payload = Buffer.from("payload");
    const digest = `sha256:${crypto.createHash("sha256").update(payload).digest("hex")}`;
    await assert.doesNotReject(
      api.downloadFile("https://fixture/server", path.join(scratch, "valid"), { digest }),
    );
    await assert.rejects(
      api.downloadFile("https://fixture/server", path.join(scratch, "wrong", "server"), {
        digest: `sha256:${"0".repeat(64)}`,
      }),
      { message: /published checksum/ },
    );
    assert.equal(fs.existsSync(path.join(scratch, "wrong")), false);
  });

  it("rejects expired archive extraction before creating a destination", async () => {
    owner.abort();
    const target = path.join(scratch, "archive");
    for (const name of ["server.tar.gz", "server.tar.xz", "server.zip"])
      await assert.rejects(
        sources.extract("absent", target, name, 0, { signal: owner.signal }),
        (actualError) => isDeepStrictEqual(actualError, owner.signal.reason),
      );
    assert.equal(fs.existsSync(target), false);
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
    mock.method(fs, "createWriteStream", (filename, options) => {
      const stream = write(filename, options);
      if (path.basename(filename) === "first") {
        output = stream;
        stream.once("finish", () => owner.abort());
      }
      return stream;
    });
    const target = path.join(scratch, "zip");
    const pending = sources.extract(archive, target, archive, 0, { signal: owner.signal });
    await assert.rejects(pending);
    assert.equal(owner.signal.aborted, true);
    assert.equal(output.closed, true);
    assert.equal(fs.existsSync(path.join(target, "second")), false);
  });

  it("removes decoded XZ staging and closes its writer when cancelled before unpacking", async () => {
    const archive = path.join(specDirectory, "fixtures", "install-server.tar.xz");
    const write = fs.createWriteStream;
    let output;
    mock.method(fs, "createWriteStream", (filename, options) => {
      const stream = write(filename, options);
      if (path.basename(filename) === "payload.tar") {
        output = stream;
        stream.once("finish", () => owner.abort());
      }
      return stream;
    });
    const target = path.join(scratch, "xz");
    await assert.rejects(sources.extract(archive, target, archive, 0, { signal: owner.signal }));
    assert.equal(owner.signal.aborted, true);
    assert.equal(output.closed, true);
    assert.deepEqual(fs.readdirSync(target), []);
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
    mock.getter(owner.signal, "aborted", () => {
      const wasAborted = aborted.call(owner.signal);
      if (!wasAborted) owner.abort();
      return wasAborted;
    });
    await assert.rejects(sources.extract(archive, target, archive, 0, { signal: owner.signal }));
    assert.equal(owner.signal.aborted, true);
    assert.equal(fs.statSync(path.join(target, "first")).size, 65536);
    assert.equal(fs.existsSync(path.join(target, "second")), false);
  });
  for (const suffix of ["tar.gz", "tar.xz"]) {
    it(`does not allocate extraction I/O when cancelled while loading ${suffix}`, async () => {
      const archive = path.join(scratch, `unopened.${suffix}`);
      const target = path.join(scratch, `cancelled-${suffix}`);
      const reason = new Error("Extraction dependency loading cancelled");
      const stat = mock.method(fs, "stat");
      const pending = sources.extract(archive, target, archive, 0, { signal: owner.signal });
      owner.abort(reason);
      await assert.rejects(pending, (actualError) => isDeepStrictEqual(actualError, reason));
      assert.equal(
        globalThis.callArgs(stat).some(([filename]) => filename === archive),
        false,
      );
      assert.equal(fs.existsSync(target), false);
    });
  }
});
