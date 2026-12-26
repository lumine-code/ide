const { it, mock } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const ServerSession = require("../../lib/server-session");

const { publishSession } = require("../../spec/helpers/session-fixtures");
const {
  useServerFixture,
  FIXTURE,
  receivedMessages,
} = require("../../spec/helpers/server-fixture");

const fixture = useServerFixture();

const createControlledBatch = () => {
  const net = require("node:net");
  const token = require("node:crypto").randomUUID();
  const batch = path.join(fixture.tempDir, "owned-server.cmd");
  fs.writeFileSync(batch, `@echo off\r\n"${process.execPath}" "${FIXTURE}" %*\r\n`);

  const launch = (addressFile, { port = 0, ignoreExit = false } = {}) => ({
    command: batch,
    args: [JSON.stringify({ control: { addressFile, port, token }, ignoreExit })],
    env: { ELECTRON_RUN_AS_NODE: "1" },
  });
  const close = async (addressFile) => {
    if (!fs.existsSync(addressFile)) return;
    const port = Number(fs.readFileSync(addressFile, "utf8"));
    // The control token only releases this test's server. The launcher PID
    // may no longer be valid on the failing path.
    await new Promise((resolve) => {
      const socket = net.connect(port, "127.0.0.1", () => socket.end(token));
      socket.once("error", resolve);
      socket.once("close", resolve);
      socket.setTimeout(1000, () => socket.destroy());
    });
  };
  return { launch, close };
};

it("starts and stops an IPC server through the same lifecycle", async () => {
  const session = await fixture.startSession({ transport: "ipc" });

  const messages = await receivedMessages(session);
  assert.equal(
    messages.some(({ method }) => method === "initialize"),
    true,
  );
  await session.stop();

  assert.equal(session.state, "stopped");
  assert.equal(session.process.exitCode, 0);
  assert.equal(session.process.signalCode, null);
});

it("prepares Windows batch servers through cmd.exe with escaped arguments", () => {
  const prepared = ServerSession.prepareServerSpawn(
    "C:\\tools\\server.cmd",
    ["plain", "value & whoami", "%PATH%"],
    { shell: false },
    "win32",
  );
  assert.ok(prepared.command.toLowerCase().includes("cmd"));
  assert.deepEqual(prepared.args.slice(0, 3), ["/d", "/s", "/c"]);
  assert.ok(prepared.args[3].includes("^&"));
  assert.ok(prepared.args[3].includes("^%"));
  assert.equal(prepared.options.windowsVerbatimArguments, true);
  assert.equal(prepared.options.shell, false);
});

it("restarts a Windows .cmd server whose launcher exited gracefully", async (t) => {
  if (process.platform !== "win32") return t.skip("Requires Windows");
  const batch = path.join(fixture.tempDir, "fake-server.cmd");
  fs.writeFileSync(batch, `@echo off\r\n"${process.execPath}" "${FIXTURE}" %*\r\n`);
  const launch = {
    command: batch,
    args: [JSON.stringify({})],
    env: { ELECTRON_RUN_AS_NODE: "1" },
  };
  const session = new ServerSession(
    fixture.manager,
    {
      id: "batch",
      displayName: "Batch Server",
      grammarScopes: ["source.js"],
      resolveServer: () => launch,
    },
    fixture.tempDir,
    launch,
  );
  fixture.sessions.add(session);
  publishSession(fixture.manager, session);

  await session.start();

  assert.equal(
    (await receivedMessages(session)).some(({ method }) => method === "initialize"),
    true,
  );
  const replacement = await fixture.manager.restart(session);
  assert.equal(replacement?.state, "running");
  assert.equal(session.process.exitCode, 0);
  assert.ok(fixture.manager.getLog("batch").includes("before its process tree could be verified"));
  await replacement.stop();
});

it(
  "restarts a Windows .cmd server after its descendant releases the listening port",
  { timeout: 15_000 },
  async (t) => {
    if (process.platform !== "win32") return t.skip("Requires Windows");
    const batch = createControlledBatch();
    const addressFile = path.join(fixture.tempDir, "first-port");
    const replacementAddressFile = path.join(fixture.tempDir, "replacement-port");
    let next = batch.launch(addressFile, { ignoreExit: true });
    const adapter = {
      id: "owned-batch",
      displayName: "Owned Batch Server",
      grammarScopes: ["source.js"],
      resolveServer: () => next,
    };
    const session = new ServerSession(fixture.manager, adapter, fixture.tempDir, next);
    fixture.sessions.add(session);
    publishSession(fixture.manager, session);
    mock.method(fixture.manager, "scheduleRestart", () => {});

    try {
      await session.start();
      const port = Number(fs.readFileSync(addressFile, "utf8"));
      next = batch.launch(replacementAddressFile, { port });

      const replacement = await fixture.manager.restart(session);

      assert.equal(replacement?.state, "running");
      assert.equal(Number(fs.readFileSync(replacementAddressFile, "utf8")), port);
      assert.equal(
        (await receivedMessages(replacement)).some(({ method }) => method === "initialize"),
        true,
      );
      await replacement.stop();
    } finally {
      await batch.close(addressFile);
    }
  },
);

it(
  "keeps ownership when the Windows launcher exits but taskkill cannot verify the tree",
  { timeout: 15_000 },
  async (t) => {
    if (process.platform !== "win32") return t.skip("Requires Windows");
    const batch = createControlledBatch();
    const addressFile = path.join(fixture.tempDir, "owned-port");
    const session = new ServerSession(
      fixture.manager,
      { id: "owned-batch", displayName: "Owned Batch Server", grammarScopes: ["source.js"] },
      fixture.tempDir,
      batch.launch(addressFile, { ignoreExit: true }),
    );
    fixture.sessions.add(session);
    publishSession(fixture.manager, session);
    await session.start();

    const childProcess = require("node:child_process");
    const spawn = childProcess.spawn;
    const helper = new (require("node:events"))();
    helper.kill = mock.fn();
    const { promise: sweeping, resolve: sweepStarted } = Promise.withResolvers();
    mock.method(childProcess, "spawn", (command, args, options) => {
      if (command !== "taskkill") return spawn(command, args, options);
      sweepStarted(args);
      return helper;
    });
    const stopping = session.stop();
    stopping.catch(() => {});

    try {
      assert.deepEqual(await sweeping, ["/PID", String(session.process.pid), "/T", "/F"]);
      await batch.close(addressFile);
      await globalThis.conditionPromise(() => session.processExited);

      assert.equal(fixture.manager.ownedSessions.has(session), true);
      assert.equal(fixture.manager.sessionPhysicallyExited(session), false);
      helper.emit("error", new Error("taskkill helper unavailable"));
      await assert.rejects(stopping, { message: /taskkill helper unavailable/ });
      assert.equal(fixture.manager.ownedSessions.has(session), true);
      assert.equal(fixture.manager.sessionPhysicallyExited(session), false);
    } finally {
      await batch.close(addressFile);
      helper.emit("close", null, null);
      await stopping.catch(() => {});
      // This test itself closed the known fixture through its control port.
      fixture.manager.didExitProcess(session);
      fixture.sessions.delete(session);
    }
  },
);

it("retries a refused socket until the spawned server starts listening", async () => {
  const EventEmitter = require("events");
  const net = require("net");
  let attempts = 0;
  mock.method(net, "connect", () => {
    attempts++;
    const socket = new EventEmitter();
    socket.destroy = mock.fn();
    if (attempts === 1) {
      const error = Object.assign(new Error("not ready"), { code: "ECONNREFUSED" });
      queueMicrotask(() => socket.emit("error", error));
    } else {
      queueMicrotask(() => socket.emit("connect"));
    }
    return socket;
  });
  const session = fixture.createSession();

  const socket = await session.connectSocket("127.0.0.1", 2087);

  assert.equal(attempts, 2);
  assert.equal(socket, session.socket);
  session.socket = null;
});

it("cancels a socket connection that is still opening", async () => {
  const EventEmitter = require("events");
  const ChildProcess = require("child_process");
  const net = require("net");
  const child = new EventEmitter();
  child.exitCode = null;
  child.signalCode = null;
  child.stderr = new EventEmitter();
  child.stdin = {
    end() {
      queueMicrotask(() => {
        child.exitCode = 0;
        child.emit("exit", 0, null);
      });
    },
  };
  child.kill = () => {
    child.signalCode = "SIGKILL";
    child.emit("exit", null, "SIGKILL");
    return true;
  };
  const socket = new EventEmitter();
  socket.destroyed = false;
  socket.destroy = () => {
    if (socket.destroyed) return;
    socket.destroyed = true;
    queueMicrotask(() => socket.emit("close"));
  };
  mock.method(ChildProcess, "spawn", () => child);
  mock.method(net, "connect", () => socket);
  const session = fixture.createSession({ transport: "socket" });

  const starting = session.start();
  await new Promise((resolve) => setImmediate(resolve));
  const stopping = session.stop();
  await Promise.all([starting, stopping]);

  assert.equal(socket.destroyed, true);
  assert.equal(session.connection, undefined);
  assert.equal(session.state, "stopped");
});
