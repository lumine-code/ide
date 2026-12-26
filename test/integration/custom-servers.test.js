const { describe, beforeEach, afterEach, it, mock } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const fs = require("fs");
const os = require("os");
const path = require("path");
const LanguageServerManager = require("../../lib/language-server-manager");
const CustomServers = require("../../lib/custom-servers");
const { workspaceConfiguration } = require("../../lib/workspace-configuration");

describe("CustomServers", () => {
  let manager, filePath, customServers;

  const write = (value) => fs.writeFileSync(filePath, JSON.stringify(value));

  beforeEach(() => {
    manager = new LanguageServerManager();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "language-servers-"));
    filePath = path.join(dir, "language-servers.json");
    customServers = new CustomServers(manager, filePath);
  });

  afterEach(async () => {
    customServers.dispose();
    await manager.deactivate();
  });

  it("registers valid entries as config adapters", async () => {
    write({
      gopls: { command: "gopls", args: ["serve"], scopes: ["source.go"], settings: { a: 1 } },
    });
    customServers.load();
    const adapter = manager.adapters.get("config:gopls");
    assert.equal(adapter.displayName, "gopls");
    assert.deepEqual(adapter.grammarScopes, ["source.go"]);
    const launch = await adapter.resolveServer({ rootPath: "root" });
    assert.deepEqual(launch.args, ["serve"]);
    assert.equal(launch.cwd, "root");
    assert.equal(launch.transport, "stdio");
    assert.deepEqual(adapter.getSettings(), { a: 1 });
    assert.deepEqual(await workspaceConfiguration(adapter, [{ section: "a" }], {}), [1]);
  });

  it("skips entries without command or scopes", () => {
    write({ broken: { args: [] }, alsoBroken: { command: "x", scopes: [] } });
    customServers.load();
    assert.equal(manager.adapters.size, 0);
  });

  it("keeps registrations when the file has a parse error", () => {
    write({ gopls: { command: "gopls", scopes: ["source.go"] } });
    customServers.load();
    fs.writeFileSync(filePath, "{ not json");
    customServers.load();
    assert.equal(manager.adapters.has("config:gopls"), true);
  });

  it("re-registers only changed entries on reload", () => {
    write({
      gopls: { command: "gopls", scopes: ["source.go"] },
      stable: { command: "stable-ls", scopes: ["source.stable"] },
    });
    customServers.load();
    const before = manager.adapters.get("config:stable");
    write({
      gopls: { command: "gopls", args: ["-v"], scopes: ["source.go"] },
      stable: { command: "stable-ls", scopes: ["source.stable"] },
    });
    customServers.load();
    assert.equal(manager.adapters.get("config:stable"), before);
    assert.equal(manager.adapters.has("config:gopls"), true);
    write({ stable: { command: "stable-ls", scopes: ["source.stable"] } });
    customServers.load();
    assert.equal(manager.adapters.has("config:gopls"), false);
    assert.equal(manager.adapters.get("config:stable"), before);
  });

  if (process.platform === "win32") {
    describe("Windows command lookup", () => {
      let directory, previousPath, previousExtensions;

      const resolve = (command, signal) =>
        customServers
          .buildAdapter("fixture", { command, scopes: ["source.fixture"] })
          .resolveServer({ rootPath: directory, signal });

      beforeEach(() => {
        directory = path.dirname(filePath);
        previousPath = process.env.PATH;
        previousExtensions = process.env.PATHEXT;
        process.env.PATH = directory;
        process.env.PATHEXT = ".BAT;.EXE;.CMD";
      });

      afterEach(() => {
        if (previousPath === undefined) delete process.env.PATH;
        else process.env.PATH = previousPath;
        if (previousExtensions === undefined) delete process.env.PATHEXT;
        else process.env.PATHEXT = previousExtensions;
      });

      it("preserves PATHEXT, paths, and fallback without synchronous PATH probes", async () => {
        const command = "custom-fixture";
        const wrapper = path.join(directory, command + ".BAT");
        const executable = path.join(directory, command + ".EXE");
        fs.writeFileSync(wrapper, "@echo off\n");
        fs.writeFileSync(executable, "");
        const statSync = mock.method(fs, "statSync");
        const stat = mock.method(fs.promises, "stat");

        assert.equal((await resolve(command)).command, wrapper);
        const relative = path.relative(process.cwd(), directory);
        process.env.PATH = relative;
        assert.equal((await resolve(command)).command, path.join(relative, command + ".BAT"));
        assert.equal((await resolve("absent-fixture")).command, "absent-fixture");

        const probes = stat.mock.callCount();
        assert.equal((await resolve(executable)).command, executable);
        assert.equal((await resolve("tools\\fixture.cmd")).command, "tools\\fixture.cmd");
        assert.equal(stat.mock.callCount(), probes);
        assert.equal(
          statSync.mock.calls
            .map((call) => call.arguments)
            .some(
              ([file]) =>
                typeof file === "string" && path.dirname(path.resolve(file)) === directory,
            ),
          false,
        );
      });

      it("does not start another PATH probe after an abort during a failed lookup", async () => {
        const reading = Promise.withResolvers();
        reading.promise.catch(() => {});
        const stat = mock.method(fs.promises, "stat", () => reading.promise);
        const controller = new AbortController();
        const failure = new Error("Server resolution superseded");
        const result = resolve("custom-fixture", controller.signal);
        assert.deepEqual(
          stat.mock.calls.map((call) => call.arguments),
          [[path.join(directory, "custom-fixture")]],
        );

        controller.abort(failure);
        reading.reject(new Error("Candidate missing"));
        await assert.rejects(result, (actualError) => isDeepStrictEqual(actualError, failure));
        await assert.rejects(resolve("tools\\fixture.cmd", controller.signal), (actualError) =>
          isDeepStrictEqual(actualError, failure),
        );
        assert.equal(stat.mock.callCount(), 1);
      });
    });
  }

  it("disposes a watcher whose activation finishes after disposal", async () => {
    const watcher = {
      path: filePath,
      dispose: mock.fn(),
      onDidChange() {},
      onDidInvalidate() {},
      onDidError() {},
    };
    let resolveWatch;
    watcher.ready = new Promise((resolve) => {
      resolveWatch = resolve;
    });
    mock.method(lumine.fileWatchClient, "watchFile", () => watcher);

    const activation = customServers.activate();
    customServers.dispose();
    resolveWatch();
    await activation;

    assert.notEqual(watcher.dispose.mock.callCount(), 0);
  });

  it("stops waiting for watcher readiness when activation is aborted", async () => {
    const watcher = {
      path: filePath,
      dispose() {},
      onDidChange() {},
      onDidInvalidate() {},
      onDidError() {},
      ready: new Promise(() => {}),
    };
    mock.method(lumine.fileWatchClient, "watchFile", () => watcher);
    const controller = new AbortController();

    const activation = customServers.activate({ signal: controller.signal });
    controller.abort(new Error("cancelled"));

    await assert.rejects(activation, { message: "cancelled" });
  });

  it("observes an abort that happens while the watcher is being created", async () => {
    const watcher = {
      path: filePath,
      dispose() {},
      onDidChange() {},
      onDidInvalidate() {},
      onDidError() {},
      ready: new Promise(() => {}),
    };
    const controller = new AbortController();
    mock.method(lumine.fileWatchClient, "watchFile", () => {
      controller.abort(new Error("cancelled during watch"));
      return watcher;
    });

    await assert.rejects(customServers.activate({ signal: controller.signal }), {
      message: "cancelled during watch",
    });
  });
});
