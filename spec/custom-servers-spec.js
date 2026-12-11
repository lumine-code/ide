const fs = require("fs");
const os = require("os");
const path = require("path");
const LanguageServerManager = require("../lib/language-server-manager");
const CustomServers = require("../lib/custom-servers");
const { workspaceConfiguration } = require("../lib/workspace-configuration");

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
    expect(adapter.displayName).toBe("gopls");
    expect(adapter.grammarScopes).toEqual(["source.go"]);
    const launch = await adapter.resolveServer({ rootPath: "root" });
    expect(launch.args).toEqual(["serve"]);
    expect(launch.cwd).toBe("root");
    expect(launch.transport).toBe("stdio");
    expect(adapter.getSettings()).toEqual({ a: 1 });
    expect(await workspaceConfiguration(adapter, [{ section: "a" }], {})).toEqual([1]);
  });

  it("skips entries without command or scopes", () => {
    write({ broken: { args: [] }, alsoBroken: { command: "x", scopes: [] } });
    customServers.load();
    expect(manager.adapters.size).toBe(0);
  });

  it("keeps registrations when the file has a parse error", () => {
    write({ gopls: { command: "gopls", scopes: ["source.go"] } });
    customServers.load();
    fs.writeFileSync(filePath, "{ not json");
    customServers.load();
    expect(manager.adapters.has("config:gopls")).toBe(true);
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
    expect(manager.adapters.get("config:stable")).toBe(before);
    expect(manager.adapters.has("config:gopls")).toBe(true);
    write({ stable: { command: "stable-ls", scopes: ["source.stable"] } });
    customServers.load();
    expect(manager.adapters.has("config:gopls")).toBe(false);
    expect(manager.adapters.get("config:stable")).toBe(before);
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
        const statSync = spyOn(fs, "statSync").and.callThrough();
        const stat = spyOn(fs.promises, "stat").and.callThrough();

        expect((await resolve(command)).command).toBe(wrapper);
        const relative = path.relative(process.cwd(), directory);
        process.env.PATH = relative;
        expect((await resolve(command)).command).toBe(path.join(relative, command + ".BAT"));
        expect((await resolve("absent-fixture")).command).toBe("absent-fixture");

        const probes = stat.calls.count();
        expect((await resolve(executable)).command).toBe(executable);
        expect((await resolve("tools\\fixture.cmd")).command).toBe("tools\\fixture.cmd");
        expect(stat.calls.count()).toBe(probes);
        expect(
          statSync.calls
            .allArgs()
            .some(
              ([file]) =>
                typeof file === "string" && path.dirname(path.resolve(file)) === directory,
            ),
        ).toBeFalse();
      });

      it("does not start another PATH probe after an abort during a failed lookup", async () => {
        const reading = Promise.withResolvers();
        reading.promise.catch(() => {});
        const stat = spyOn(fs.promises, "stat").and.returnValue(reading.promise);
        const controller = new AbortController();
        const failure = new Error("Server resolution superseded");
        const result = resolve("custom-fixture", controller.signal);
        expect(stat).toHaveBeenCalledOnceWith(path.join(directory, "custom-fixture"));

        controller.abort(failure);
        reading.reject(new Error("Candidate missing"));
        await expectAsync(result).toBeRejectedWith(failure);
        await expectAsync(resolve("tools\\fixture.cmd", controller.signal)).toBeRejectedWith(
          failure,
        );
        expect(stat).toHaveBeenCalledTimes(1);
      });
    });
  }

  it("disposes a watcher whose activation finishes after disposal", async () => {
    const watcher = {
      path: filePath,
      dispose: jasmine.createSpy("dispose"),
      onDidChange() {},
      onDidInvalidate() {},
      onDidError() {},
    };
    let resolveWatch;
    watcher.ready = new Promise((resolve) => {
      resolveWatch = resolve;
    });
    spyOn(lumine.fileWatchClient, "watchFile").and.returnValue(watcher);

    const activation = customServers.activate();
    customServers.dispose();
    resolveWatch();
    await activation;

    expect(watcher.dispose).toHaveBeenCalled();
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
    spyOn(lumine.fileWatchClient, "watchFile").and.returnValue(watcher);
    const controller = new AbortController();

    const activation = customServers.activate({ signal: controller.signal });
    controller.abort(new Error("cancelled"));

    await expectAsync(activation).toBeRejectedWithError("cancelled");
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
    spyOn(lumine.fileWatchClient, "watchFile").and.callFake(() => {
      controller.abort(new Error("cancelled during watch"));
      return watcher;
    });

    await expectAsync(customServers.activate({ signal: controller.signal })).toBeRejectedWithError(
      "cancelled during watch",
    );
  });
});
