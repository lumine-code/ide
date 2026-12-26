const { describe, beforeEach, mock, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const specDirectory = require("node:path").resolve(__dirname, "../../spec");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const FIXTURE = path.join(specDirectory, "fixtures", "fake-server.js");
const MODULE = "node_modules/test-language-server/server.js";

describe("managed server selection through actual startup", () => {
  let manager, managed, adapter, scratch, configuredPath, bundledPath, candidates, leases;

  const writeInstallation = (version = "1.0.0") => {
    const directory = managed.directoryFor(adapter);
    const filename = path.join(directory, MODULE);
    fs.mkdirSync(path.dirname(filename), { recursive: true });
    fs.copyFileSync(FIXTURE, filename);
    fs.writeFileSync(
      managed.recordPath(adapter),
      JSON.stringify({
        version,
        source: "npm",
        installedAt: new Date().toISOString(),
        module: MODULE,
      }),
    );
    return filename;
  };

  beforeEach(() => {
    const Manager = require("../../lib/language-server-manager");
    const ManagedServers = require("../../lib/managed-servers");
    manager = new Manager();
    mock.method(manager, "reattachAll", async () => {});
    const getPathsResult = [];
    mock.method(lumine.project, "getPaths", () => getPathsResult);
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), "ide-managed-selection-"));
    managed = new ManagedServers(manager, { storageRoot: path.join(scratch, "servers") });
    manager.setManagedServers(managed);
    configuredPath = FIXTURE;
    leases = [];
    bundledPath = mock.fn(() => FIXTURE);
    const result = [FIXTURE];
    candidates = mock.fn(() => result);
    adapter = {
      id: "managed-selection",
      displayName: "Managed Selection",
      grammarScopes: ["source.managed-selection"],
      managedServer: {
        source: "npm",
        packages: ["test-language-server"],
        module: MODULE,
      },
      async resolveServer(context) {
        const selection = await context.resolver.select({
          kind: "node",
          configuredPath,
          managed: () => {
            const installed = context.getManagedServer();
            return installed ? { path: installed.modulePath, version: installed.version } : null;
          },
          bundledPath,
          candidates,
          names: [path.basename(process.execPath)],
          env: { PATH: path.dirname(process.execPath) },
          signal: context.signal,
        });
        return context.resolver.launch(selection, { args: ["{}"], signal: context.signal });
      },
    };
    manager.registerAdapter(adapter);
  });

  afterEach(async () => {
    await manager.deactivate();
    for (const lease of leases) await lease.release();
    fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  const start = async () => {
    const session = await manager.ensureSession(adapter, scratch);
    await session.ready;
    return session;
  };

  const failures = [
    {
      name: "unreadable install.json",
      prepare: () => {
        fs.mkdirSync(managed.directoryFor(adapter), { recursive: true });
        fs.writeFileSync(managed.recordPath(adapter), "{");
      },
      message: /damaged:.*install.json is missing or unreadable/,
    },
    {
      name: "missing managed payload",
      prepare: () => fs.unlinkSync(writeInstallation()),
      message: /damaged:.*module payload is missing or unusable/,
    },
    {
      name: "active installation lease without a target",
      prepare: async () => {
        leases.push(await managed.store.acquire(adapter.id));
        assert.equal(fs.existsSync(managed.directoryFor(adapter)), false);
      },
      message: /being changed or requires recovery/,
    },
  ];

  for (const failure of failures) {
    it(`starts the configured server despite ${failure.name}`, async () => {
      await failure.prepare();
      const read = mock.method(managed.store, "read");
      const session = await start();
      const messages = await session.request("test/getReceived");
      assert.equal(session.state, "running");
      const runtime = require("lumine").BufferedNodeProcess.getNodeExecArguments();
      assert.deepEqual(session.launch.args, [...runtime, FIXTURE, "{}"]);
      assert.equal(
        messages.some(({ method }) => method === "initialize"),
        true,
      );
      assert.equal(read.mock.callCount(), 0);
      assert.equal(bundledPath.mock.callCount(), 0);
      assert.equal(candidates.mock.callCount(), 0);
    });

    it(`preserves the healthy server when restart selects ${failure.name}`, async () => {
      const session = await start();
      await failure.prepare();
      configuredPath = "";
      const stop = mock.method(session, "stop");
      const read = mock.method(managed.store, "read");
      await assert.rejects(manager.restart(session), failure.message);
      assert.equal(stop.mock.callCount(), 0);
      assert.equal(session.state, "running");
      assert.equal(manager.sessionForRoute(adapter, scratch), session);
      assert.equal(read.mock.callCount(), 1);
      assert.equal(bundledPath.mock.callCount(), 0);
      assert.equal(candidates.mock.callCount(), 0);
      const messages = await session.request("test/getReceived");
      assert.equal(
        messages.some(({ method }) => method === "shutdown"),
        false,
      );
    });
  }

  it("keeps one installed value per snapshot and reads a changed record in a fresh context", () => {
    writeInstallation("1.0.0");
    const read = mock.method(managed.store, "read");
    const context = manager.adapterContext(adapter, scratch);
    const first = context.getManagedServer();
    writeInstallation("2.0.0");
    assert.equal(context.getManagedServer(), first);
    assert.equal(first.version, "1.0.0");
    assert.equal(read.mock.callCount(), 1);
    const current = manager.adapterContext(adapter, scratch).getManagedServer();
    assert.equal(current.version, "2.0.0");
    assert.equal(current.modulePath, path.join(managed.directoryFor(adapter), MODULE));
    assert.equal(read.mock.callCount(), 2);
  });

  it("keeps a missing installation in its snapshot and sees a new install in a fresh context", () => {
    const read = mock.method(managed.store, "read");
    const context = manager.adapterContext(adapter, scratch);
    assert.equal(context.getManagedServer(), null);
    writeInstallation("2.0.0");
    assert.equal(context.getManagedServer(), null);
    assert.equal(read.mock.callCount(), 1);
    assert.equal(manager.adapterContext(adapter, scratch).getManagedServer().version, "2.0.0");
    assert.equal(read.mock.callCount(), 2);
  });

  it("keeps one corruption error per snapshot and sees a repaired record in a fresh context", () => {
    failures[0].prepare();
    const read = mock.method(managed.store, "read");
    const context = manager.adapterContext(adapter, scratch);
    let error;
    try {
      context.getManagedServer();
    } catch (failure) {
      error = failure;
    }
    assert.match(error.message, failures[0].message);
    writeInstallation("2.0.0");
    assert.throws(() => context.getManagedServer(), error);
    assert.equal(read.mock.callCount(), 1);
    assert.equal(manager.adapterContext(adapter, scratch).getManagedServer().version, "2.0.0");
    assert.equal(read.mock.callCount(), 2);
  });
});
