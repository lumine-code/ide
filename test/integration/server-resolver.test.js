const { describe, beforeEach, afterEach, it, mock } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  createServerResolver,
  mergeEnvironment,
  resolveAdapterServer,
  validateServerLaunch,
} = require("../../lib/server-resolver");

describe("shared language server resolution", () => {
  let directory, resolver;
  const file = (name, mode = 0o755) => {
    const filename = path.join(directory, name);
    fs.mkdirSync(path.dirname(filename), { recursive: true });
    fs.writeFileSync(filename, "// server fixture\n", { mode });
    fs.chmodSync(filename, mode);
    return filename;
  };
  const withAsyncProbes = (probes) =>
    createServerResolver({ fileSystem: { ...fs, promises: { ...fs.promises, ...probes } } });
  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "ide-resolver-"));
    resolver = createServerResolver();
  });
  afterEach(() => {
    if (
      path.dirname(directory) !== path.resolve(os.tmpdir()) ||
      !path.basename(directory).startsWith("ide-resolver-")
    )
      throw new Error("Refusing to remove an unexpected resolver test path");
    fs.rmSync(directory, { recursive: true, force: true });
  });

  it("selects an explicit server before evaluating other candidate sources", async () => {
    const configuredPath = file("configured");
    const managed = mock.fn(() => {
      throw new Error("corrupt install record");
    });
    const bundledPath = mock.fn();
    const candidates = mock.fn();
    const selected = await resolver.select({
      configuredPath,
      managed,
      bundledPath,
      candidates,
    });
    assert.deepEqual(selected, { path: configuredPath, kind: "executable", source: "configured" });
    assert.equal(bundledPath.mock.callCount(), 0);
    assert.equal(managed.mock.callCount(), 0);
    assert.equal(candidates.mock.callCount(), 0);
  });
  it("keeps broken explicit and managed selections authoritative", async () => {
    const result = file("bundled.js");
    const bundledPath = mock.fn(() => result);
    for (const chosen of [
      { configuredPath: path.join(directory, "missing") },
      { managed: () => ({ path: path.join(directory, "missing") }) },
    ])
      await assert.rejects(resolver.select({ ...chosen, kind: "node", bundledPath }), {
        message: /server path:.*ENOENT/,
      });
    assert.equal(bundledPath.mock.callCount(), 0);
  });
  it("attaches installation version only to the selected managed generation", async () => {
    const managedPath = file("managed.js"),
      bundledPath = file("bundled.js");
    const managed = await resolver.select({
      kind: "node",
      managed: () => ({ path: managedPath, version: "2.0" }),
      bundledPath,
    });
    assert.equal(managed.source, "managed");
    assert.equal((await resolver.launch(managed)).version, "2.0");
    const bundled = await resolver.select({ kind: "node", managed: () => null, bundledPath });
    assert.equal(bundled.source, "bundled");
    assert.equal((await resolver.launch(bundled)).version, undefined);
  });
  it("rejects an invalid explicit path before reading a corrupt managed installation", async () => {
    const managed = mock.fn(() => {
      throw new Error("damaged install.json");
    });
    await assert.rejects(
      resolver.select({ configuredPath: path.join(directory, "missing"), managed }),
      { message: /configured server path:.*ENOENT/ },
    );
    assert.equal(managed.mock.callCount(), 0);
  });
  it("preserves the selected managed failure without evaluating bundled or discovered sources", async () => {
    const failure = new Error("damaged managed installation");
    const bundledPath = mock.fn(),
      candidates = mock.fn();
    await assert.rejects(
      resolver.select({
        managed: () => {
          throw failure;
        },
        bundledPath,
        candidates,
      }),
      (actualError) => isDeepStrictEqual(actualError, failure),
    );
    assert.equal(bundledPath.mock.callCount(), 0);
    assert.equal(candidates.mock.callCount(), 0);
  });
  it("accepts an asynchronous managed lookup with its path and version from one result", async () => {
    const controller = new AbortController();
    const managed = mock.fn(async ({ signal }) => {
      assert.equal(signal, controller.signal);
      return { path: file("managed-async.js"), version: "3.2.1" };
    });
    const selected = await resolver.select({ kind: "node", signal: controller.signal, managed });
    assert.equal(selected.version, "3.2.1");
    assert.equal(selected.source, "managed");
    assert.equal(managed.mock.callCount(), 1);
  });
  it("refuses malformed managed candidates instead of falling back to the bundled server", async () => {
    const bundledPath = mock.fn();
    for (const candidate of [false, [], {}, { path: "" }, { path: file("managed"), version: 123 }])
      await assert.rejects(resolver.select({ managed: () => candidate, bundledPath }), TypeError);
    assert.equal(bundledPath.mock.callCount(), 0);
  });
  it("cancels a stalled managed lookup and consumes its late rejection", async () => {
    const controller = new AbortController();
    let reject, entered;
    const started = new Promise((resolve) => (entered = resolve));
    const pending = resolver.select({
      signal: controller.signal,
      managed: ({ signal }) => {
        assert.equal(signal, controller.signal);
        entered();
        return new Promise((_resolve, fail) => (reject = fail));
      },
    });
    await started;
    controller.abort(new DOMException("cancelled managed lookup", "AbortError"));
    await assert.rejects(pending, { message: /cancelled managed lookup/ });
    reject(new Error("late lookup failure"));
    await flushMicrotasks();
  });
  it("rejects directories and relative configured files", async () => {
    await assert.rejects(resolver.select({ configuredPath: directory }), {
      message: /must name a file/,
    });
    await assert.rejects(resolver.select({ configuredPath: "relative-server" }), {
      message: /absolute/,
    });
    assert.equal(
      (await resolver.select({ configuredPath: directory, kind: "directory" })).kind,
      "directory",
    );
  });
  it("classifies configured JavaScript as a readable Node entry", async () => {
    const entry = file("server.mjs", 0o644);
    const selected = await resolver.select({ configuredPath: entry, configuredKind: "auto" });
    const args = ["--stdio"];
    const launched = await resolver.launch(selected, {
      args,
      cwd: directory,
      env: { ELECTRON_RUN_AS_NODE: "0", FLAG: "yes" },
    });
    args.push("later");
    assert.equal(launched.command, process.execPath);
    assert.deepEqual(launched.args, [entry, "--stdio"]);
    assert.deepEqual(launched.env, { FLAG: "yes", ELECTRON_RUN_AS_NODE: "1" });
  });
  it("builds IPC Node launches with the module as the fork target", async () => {
    const entry = file("ipc.cjs");
    const launch = await resolver.nodeEntry(entry, ["argument"], { transport: "ipc" });
    assert.equal(launch.command, entry);
    assert.deepEqual(launch.args, ["argument"]);
    assert.equal(launch.env.ELECTRON_RUN_AS_NODE, "1");
  });
  it("keeps the native launch environment absent when there are no overrides", async () => {
    const selected = await resolver.select({ configuredPath: file("native") });
    assert.deepEqual(await resolver.launch(selected), { command: selected.path, args: [] });
    await assert.rejects(resolver.launch(selected, { transport: "ipc" }), {
      message: /IPC transport requires a Node entry/,
    });
  });
  it("continues discovered candidates after an adapter-specific runtime check fails", async () => {
    const bad = file("bad-runtime"),
      good = file("good-runtime");
    const validate = mock.fn(async (filename) => {
      if (filename === bad) throw new Error("wrong runtime");
      return { major: 21 };
    });
    const selected = await resolver.select({ candidates: async () => [bad, good], validate });
    assert.deepEqual(selected, {
      path: good,
      kind: "executable",
      source: "discovered",
      data: { major: 21 },
    });
    await assert.rejects(resolver.select({ configuredPath: bad, candidates: [good], validate }), {
      message: /wrong runtime/,
    });
  });
  it("skips missing paths and directory entries during discovery", async () => {
    assert.equal(
      await resolver.select({ candidates: [path.join(directory, "missing"), directory] }),
      null,
    );
  });
  it("accepts a discovered SDK candidate without probing PATH", async () => {
    const preferred = file(path.join("sdk", "server.exe"));
    const pathEntry = file(path.join("path", "server.exe"));
    const stat = mock.fn(fs.promises.stat);
    const api = withAsyncProbes({ stat });
    const env = { PATH: path.dirname(pathEntry) };

    assert.deepEqual(await api.select({ candidates: [preferred], names: ["server.exe"], env }), {
      path: preferred,
      kind: "executable",
      source: "discovered",
    });
    assert.deepEqual(
      stat.mock.calls.map((call) => call.arguments),
      [[preferred]],
    );
    await assert.rejects(api.select({ candidates: [preferred], names: ["bin/server.exe"], env }), {
      message: /PATH command must be a nonempty basename/,
    });
  });
  it("only probes as much PATH as needed after each rejected candidate", async () => {
    const preferred = file(path.join("sdk", "server.exe"));
    const first = file(path.join("first", "server.exe"));
    const second = file(path.join("second", "server.exe"));
    const later = file(path.join("later", "server.exe"));
    const stat = mock.fn(fs.promises.stat);
    const api = withAsyncProbes({ stat });
    const validate = mock.fn((filename) => {
      if (filename === preferred || filename === first) throw new Error("unsupported runtime");
    });
    const env = {
      PATH: [first, second, later].map((filename) => path.dirname(filename)).join(path.delimiter),
    };

    assert.deepEqual(
      await api.select({
        candidates: [preferred, preferred],
        names: ["server.exe", "other.exe"],
        env,
        validate,
      }),
      { path: second, kind: "executable", source: "discovered" },
    );
    assert.deepEqual(
      validate.mock.calls.map((call) => call.arguments).map(([filename]) => filename),
      [preferred, first, second],
    );
    assert.deepEqual(
      stat.mock.calls.map((call) => call.arguments),
      [[preferred], [first], [first], [second], [second]],
    );
  });
  it("preserves PATH order and validates executable files", async () => {
    const first = file(path.join("first", "language-server"));
    const second = file(path.join("second", "language-server"));
    const env = {
      PATH: [path.dirname(first), path.dirname(second), path.dirname(first)].join(path.delimiter),
    };
    assert.deepEqual(await resolver.findExecutables("language-server", { env }), [first, second]);
  });
  it("resolves relative PATH entries against the explicit discovery directory", async () => {
    const command = file(path.join("bin", "language-server"));
    assert.deepEqual(
      await resolver.findExecutables("language-server", { env: { PATH: "bin" }, cwd: directory }),
      [command],
    );
  });

  for (const [operation, heldProbe] of [
    ["select", "stat"],
    ["findExecutables", "access"],
  ]) {
    it(`aborts ${operation} during a held PATH ${heldProbe} without starting another probe`, async () => {
      const first = file(path.join("first", "server.exe"));
      const second = file(path.join("second", "server.exe"));
      const entered = Promise.withResolvers();
      const held = Promise.withResolvers();
      const result = { isFile: () => true };
      const stat = mock.fn(async () => result);
      const access = mock.fn(async () => {});
      const probe = heldProbe === "stat" ? stat : access;
      probe.mock.mockImplementation(() => {
        entered.resolve();
        return held.promise;
      });
      const api = withAsyncProbes({ stat, access });
      const controller = new AbortController();
      const cancelled = new DOMException("PATH lookup superseded", "AbortError");
      const options = {
        env: {
          PATH: [first, second].map((candidate) => path.dirname(candidate)).join(path.delimiter),
        },
        signal: controller.signal,
      };
      const pending =
        operation === "select"
          ? api.select({ ...options, names: ["server.exe"] })
          : api.findExecutables("server.exe", options);
      await entered.promise;
      controller.abort(cancelled);
      await assert.rejects(pending, (actualError) => isDeepStrictEqual(actualError, cancelled));
      held.reject(new Error("late PATH failure"));
      await flushMicrotasks();
      assert.deepEqual(
        stat.mock.calls.map((call) => call.arguments),
        [[first]],
      );
      if (heldProbe === "stat") assert.equal(access.mock.callCount(), 0);
      else
        assert.deepEqual(
          access.mock.calls.map((call) => call.arguments),
          [[first, fs.constants.X_OK]],
        );
    });
  }

  describe("declarative native stdio selection", () => {
    const configuredPathKey = "fixture.nativeServerPath";
    const args = ["server", "--literal=two words"];
    let adapter, context, stat, configuredPath;
    beforeEach(() => {
      adapter = {
        stdioServer: {
          configuredPathKey,
          executableNames: ["absent", "fixture-language-server"],
          args,
          onMissingServer: mock.fn(),
        },
      };
      stat = mock.fn(fs.promises.stat);
      context = {
        rootPath: directory,
        env: { PATH: "bin" },
        resolver: withAsyncProbes({ stat }),
        getManagedServer: mock.fn(() => null),
      };
      configuredPath = "";
      const get = lumine.config.get.bind(lumine.config);
      mock.method(lumine.config, "get", (key, ...args) =>
        key === configuredPathKey ? configuredPath : get(key, ...args),
      );
    });

    it("keeps a configured file native and leaves managed and PATH lookup lazy", async () => {
      const command = file("configured.js");
      configuredPath = command;
      assert.deepEqual(await resolveAdapterServer(adapter, context), {
        command,
        args,
        cwd: directory,
        transport: "stdio",
      });
      assert.equal(context.getManagedServer.mock.callCount(), 0);
      assert.deepEqual(
        stat.mock.calls.map((call) => call.arguments),
        [[command]],
      );
      assert.equal(adapter.stdioServer.onMissingServer.mock.callCount(), 0);
    });

    it("uses the managed binary and version ahead of PATH", async () => {
      const binaryPath = file("managed-server.exe");
      const result = {
        binaryPath,
        modulePath: "wrong.js",
        version: "2.0",
      };
      context.getManagedServer.mock.mockImplementation(() => result);
      assert.deepEqual(await resolveAdapterServer(adapter, context), {
        command: binaryPath,
        args,
        cwd: directory,
        transport: "stdio",
        version: "2.0",
      });
      assert.deepEqual(
        context.getManagedServer.mock.calls.map((call) => call.arguments),
        [[]],
      );
      assert.deepEqual(
        stat.mock.calls.map((call) => call.arguments),
        [[binaryPath]],
      );
    });

    it("resolves the declared PATH names with the supplied environment and project cwd", async () => {
      const command = file(path.join("bin", "fixture-language-server"));
      assert.deepEqual(await resolveAdapterServer(adapter, context), {
        command,
        args,
        cwd: directory,
        transport: "stdio",
      });
      assert.deepEqual(
        context.getManagedServer.mock.calls.map((call) => call.arguments),
        [[]],
      );
      assert.equal(adapter.stdioServer.onMissingServer.mock.callCount(), 0);
    });

    it("reports confirmed absence and propagates authoritative resolution failures", async () => {
      const { onMissingServer } = adapter.stdioServer;
      assert.equal(await resolveAdapterServer(adapter, context), null);
      assert.deepEqual(
        onMissingServer.mock.calls.map((call) => call.arguments),
        [[]],
      );
      stat.mock.resetCalls();
      context.getManagedServer.mock.resetCalls();

      const missing = path.join(directory, "missing.exe");
      configuredPath = missing;
      await assert.rejects(resolveAdapterServer(adapter, context), {
        message: /configured server path/,
      });
      assert.equal(context.getManagedServer.mock.callCount(), 0);

      configuredPath = "";
      context.getManagedServer.mock.mockImplementation(() => {
        throw new Error("corrupt installation");
      });
      await assert.rejects(resolveAdapterServer(adapter, context), {
        message: "corrupt installation",
      });
      assert.deepEqual(
        stat.mock.calls.map((call) => call.arguments),
        [[missing]],
      );
      assert.equal(onMissingServer.mock.callCount(), 1);
    });

    it("drops an absence result when its startup attempt is superseded", async () => {
      const controller = new AbortController();
      const cancelled = new DOMException("startup superseded", "AbortError");
      let finish;
      const selected = new Promise((resolve) => (finish = resolve));
      const resolving = resolveAdapterServer(adapter, {
        ...context,
        signal: controller.signal,
        resolver: { select: () => selected },
      });
      finish(null);
      controller.abort(cancelled);
      await assert.rejects(resolving, (actualError) => isDeepStrictEqual(actualError, cancelled));
      assert.equal(adapter.stdioServer.onMissingServer.mock.callCount(), 0);
    });
  });
  it("uses Windows PATH names, quoted directories, native suffixes and case deduplication", async () => {
    const files = new Set([
      "c:\\first\\server.exe",
      "c:\\first\\server.exe.exe",
      "c:\\second\\server.exe",
      "c:\\first\\shim.cmd",
    ]);
    const exists = (filename) => {
      if (!files.has(filename.toLowerCase()))
        throw Object.assign(new Error("missing"), { code: "ENOENT" });
      return { isFile: () => true, isDirectory: () => false };
    };
    const api = createServerResolver({
      platform: "win32",
      cwd: "C:\\",
      fileSystem: {
        constants: fs.constants,
        promises: {
          stat: async (p) => exists(p),
          access: async (p) => {
            exists(p);
          },
        },
      },
    });
    assert.deepEqual(
      await api.findExecutables("server", {
        env: { PATH: "C:\\ignored", Path: '"C:\\First";C:\\Second;c:\\FIRST' },
      }),
      ["C:\\First\\server.exe", "C:\\Second\\server.exe"],
    );
    assert.deepEqual(await api.findExecutables("server.exe", { env: { Path: "C:\\First" } }), [
      "C:\\First\\server.exe",
    ]);
    assert.deepEqual(await api.findExecutables("shim", { env: { Path: "C:\\First" } }), []);
    assert.deepEqual(await api.findExecutables("shim.cmd", { env: { Path: "C:\\First" } }), []);
    assert.deepEqual(
      await api.findExecutables("shim.cmd", {
        env: { Path: "C:\\First" },
        allowShellWrapper: true,
      }),
      ["C:\\First\\shim.cmd"],
    );
    await assert.rejects(api.validateFile("C:\\First\\shim.cmd"), { message: /shell wrapper/ });
    assert.equal(
      await api.validateFile("C:\\First\\shim.cmd", { allowShellWrapper: true }),
      "C:\\First\\shim.cmd",
    );

    const configuredPathKey = "fixture.serverPath";
    const wrapper = "C:\\First\\shim.cmd";
    const get = lumine.config.get.bind(lumine.config);
    mock.method(lumine.config, "get", (key, ...args) =>
      key === configuredPathKey ? wrapper : get(key, ...args),
    );
    const stdioServer = {
      configuredPathKey,
      bundledModule: mock.fn(),
      args: ["--stdio"],
    };
    const context = {
      resolver: api,
      rootPath: "C:\\Project With Spaces",
      getManagedServer: mock.fn(),
    };
    await assert.rejects(resolveAdapterServer({ stdioServer }, context), {
      message: /shell wrapper/,
    });
    stdioServer.allowShellWrapper = true;
    assert.deepEqual(await resolveAdapterServer({ stdioServer }, context), {
      command: wrapper,
      args: ["--stdio"],
      cwd: context.rootPath,
      transport: "stdio",
    });
    assert.equal(context.getManagedServer.mock.callCount(), 0);
    assert.equal(stdioServer.bundledModule.mock.callCount(), 0);
  });
  it("preserves filesystem failure context and code for companion validation", async () => {
    try {
      await resolver.validateFile(path.join(directory, "missing-sdk"), {
        kind: "file",
        label: "TypeScript SDK",
      });
      assert.fail("expected failure");
    } catch (error) {
      assert.ok(error.message.includes("TypeScript SDK"));
      assert.equal(error.code, "ENOENT");
      assert.equal(error.cause.code, "ENOENT");
    }
  });
  it("cancels a stuck validator and consumes its later rejection", async () => {
    const controller = new AbortController();
    resolver = createServerResolver({ signal: controller.signal });
    let reject, entered;
    const started = new Promise((resolve) => (entered = resolve));
    const pending = resolver.select({
      configuredPath: file("probe"),
      validate: (_path, { signal }) => {
        assert.equal(signal, controller.signal);
        entered();
        return new Promise((_resolve, fail) => (reject = fail));
      },
    });
    await started;
    controller.abort(new DOMException("obsolete probe", "AbortError"));
    await assert.rejects(pending, { message: /obsolete probe/ });
    reject(new Error("late failed probe"));
    await flushMicrotasks();
  });
  it("checks a capability lifetime before doing filesystem work", async () => {
    let active = true;
    resolver = createServerResolver({
      assertActive: () => {
        if (!active) throw new DOMException("retired", "AbortError");
      },
    });
    const command = file("server");
    active = false;
    await assert.rejects(resolver.select({ configuredPath: command }), { message: /retired/ });
  });
  it("cancels selection when either the resolver lifetime or operation signal ends", async () => {
    for (const cancelled of ["lifetime", "operation"]) {
      const lifetime = new AbortController();
      const operation = new AbortController();
      const api = createServerResolver({ signal: lifetime.signal });
      let entered;
      const started = new Promise((resolve) => (entered = resolve));
      const pending = api.select({
        configuredPath: file(`combined-${cancelled}`),
        signal: operation.signal,
        validate: (_path, { signal }) => {
          assert.equal(signal.aborted, false);
          entered();
          return new Promise(() => {});
        },
      });
      await started;
      (cancelled === "lifetime" ? lifetime : operation).abort(
        new DOMException(`cancelled ${cancelled}`, "AbortError"),
      );
      await assert.rejects(pending, { message: `cancelled ${cancelled}` });
    }
  });
  it("preserves cancellation when a synchronous selection hook aborts and throws", async () => {
    const configuredPath = file("probe");
    for (const hook of ["validate", "managed", "bundledPath", "candidates"]) {
      const controller = new AbortController();
      const options = {
        signal: controller.signal,
        [hook]: () => {
          controller.abort(new DOMException("cancelled hook", "AbortError"));
          throw new Error("obsolete hook failure");
        },
        ...(hook === "validate" ? { configuredPath } : {}),
      };
      await assert.rejects(resolver.select(options), { message: /cancelled hook/ });
    }
  });
});

describe("server launch boundary", () => {
  it("rejects malformed transport, arguments and environment before spawning", () => {
    for (const value of [
      { command: " " },
      { command: "server", transport: "unknown" },
      { command: "server", args: [1] },
      { command: "server", env: { VALUE: 1 } },
      { command: "server", args: ["nul\0byte"] },
      { command: "server", transport: "socket", port: 0 },
    ])
      assert.throws(() => validateServerLaunch(value), TypeError);
    assert.ok(
      validateServerLaunch({
        command: "server",
        env: { REMOVE: undefined },
        transport: "socket",
        port: 1234,
      }),
    );
  });
  it("merges Windows environment overrides and removals by case-insensitive identity", () => {
    assert.deepEqual(
      mergeEnvironment(
        { Path: "old", ELECTRON_RUN_AS_NODE: "0", CLIENT_PORT: "123" },
        { PATH: "new", electron_run_as_node: "1", client_port: undefined },
        "win32",
      ),
      { PATH: "new", electron_run_as_node: "1" },
    );
    assert.deepEqual(
      mergeEnvironment({ Path: "old", PATH: "old-posix" }, { PATH: "new" }, "linux"),
      {
        Path: "old",
        PATH: "new",
      },
    );
  });
});
