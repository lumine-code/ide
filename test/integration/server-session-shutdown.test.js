const { it, mock } = require("node:test");
const assert = require("node:assert/strict");
const { once } = require("node:events");
const path = require("node:path");
const ServerSession = require("../../lib/server-session");
const { useServerFixture } = require("../../spec/helpers/server-fixture");

const fixture = useServerFixture();

it("marks the session failed when the server dies", async () => {
  const session = await fixture.startSession();
  const failed = Promise.withResolvers();
  session.onDidChangeState(({ state }) => {
    if (state === "failed") failed.resolve();
  });
  session.request("test/crash").catch(() => {});
  await failed.promise;
  assert.equal(session.state, "failed");
});

it("reports a missing executable without an uncaught child-process error", async () => {
  const launch = { command: path.join(fixture.tempDir, "missing-language-server.exe") };
  const adapter = {
    id: "missing",
    displayName: "Missing Server",
    grammarScopes: ["source.js"],
  };
  const session = new ServerSession(fixture.manager, adapter, fixture.tempDir, launch);
  fixture.sessions.add(session);
  const states = [];
  session.onDidChangeState(({ state }) => states.push(state));

  await assert.rejects(session.start(), { message: /ENOENT/ });

  assert.equal(session.state, "stopped");
  assert.equal(states.filter((state) => state === "failed").length, 1);
  fixture.sessions.delete(session);
});

it("fails once on RPC close and rejects every pending request", async () => {
  const session = await fixture.startSession({
    hang: ["textDocument/hover", "textDocument/references"],
  });
  const restart = mock.method(fixture.manager, "scheduleRestart");
  const states = [];
  session.onDidChangeState(({ state }) => states.push(state));
  const exited = once(session.process, "exit");
  const requests = ["textDocument/hover", "textDocument/references"].map((method) =>
    assert.rejects(session.request(method, {})),
  );
  session.process.stdout.destroy();
  await Promise.all([...requests, exited]);
  assert.equal(session.state, "failed");
  assert.equal(states.filter((state) => state === "failed").length, 1);
  assert.equal(restart.mock.callCount(), 1);
  await session.stop();
});

it("accepts physical exit after a transport-failure kill returns false", async () => {
  const session = await fixture.startSession();
  mock.method(fixture.manager, "scheduleRestart", () => {});
  const child = session.process;
  const kill = child.kill.bind(child);
  mock.method(child, "kill", () => {
    setImmediate(() => kill("SIGKILL"));
    return false;
  });

  const exited = once(child, "exit");
  session.onConnectionClose();
  await exited;
  assert.equal(session.processExited, true);
  await session.stop();

  globalThis.assertCalledWith(child.kill, "SIGKILL");
  assert.equal(session.state, "stopped");
  assert.ok(!fixture.manager.getLog("fake").includes("could not be signaled with SIGKILL"));
  assert.ok(!fixture.manager.getLog("fake").includes("Could not deliver exit"));
});

it("reports a refused transport-failure kill only if the process stays alive", async () => {
  const session = await fixture.startSession({ ignoreExit: true });
  mock.method(fixture.manager, "scheduleRestart", () => {});
  const child = session.process;
  const kill = child.kill.bind(child);
  mock.method(child, "kill", () => false);

  session.onConnectionClose();

  assert.equal(session.state, "failed");
  assert.ok(!fixture.manager.getLog("fake").includes("could not be signaled with SIGKILL"));
  await globalThis.conditionPromise(
    () => fixture.manager.getLog("fake").includes("could not be signaled with SIGKILL"),
    "a refused kill to reach the server log",
  );
  assert.equal(session.processExited, false);
  child.kill.mock.mockImplementation(kill);
  const exited = once(child, "exit");
  session.kill();
  await exited;
  assert.equal(session.processExited, true);
  await session.stop();
});

it("lets the server exit on its own rather than killing it mid-frame", async () => {
  const session = await fixture.startSession();
  const child = session.process;
  await session.stop();
  assert.equal(session.state, "stopped");
  // `exit` was read and acted on: a killed process reports its signal here.
  assert.equal(child.exitCode, 0);
  assert.equal(child.signalCode, null);
});

it("shares one stop operation with concurrent and reentrant callers", async () => {
  const session = await fixture.startSession();
  const states = [];
  let reentrant;
  session.onDidChangeState(({ state }) => {
    states.push(state);
    if (state === "stopping") reentrant = session.stop();
  });
  const request = mock.method(session.connection, "request");
  const notify = mock.method(session.connection, "notify");

  const first = session.stop();
  const concurrent = session.stop();

  assert.equal(reentrant, first);
  assert.equal(concurrent, first);
  await first;
  assert.equal(session.stop(), first);
  assert.equal(globalThis.callArgs(request).filter(([method]) => method === "shutdown").length, 1);
  assert.equal(globalThis.callArgs(notify).filter(([method]) => method === "exit").length, 1);
  assert.deepEqual(states, ["stopping", "stopped"]);
});

it("finishes cleanup and reaches stopped when one disposer fails", async () => {
  const session = await fixture.startSession();
  let documentDisposed = false;
  session.documents.set("synthetic", {
    subscriptions: { dispose: () => (documentDisposed = true) },
  });
  const dispose = session.connection.dispose.bind(session.connection);
  mock.method(session.connection, "dispose", () => {
    dispose();
    throw new Error("dispose failed");
  });

  await assert.rejects(session.stop(), { message: "dispose failed" });

  assert.equal(session.state, "stopped");
  assert.equal(documentDisposed, true);
  assert.equal(session.documents.size, 0);
  // afterEach must not await the deliberately rejected shared stop again.
  fixture.sessions.delete(session);
});

it("can stop in the startup turn before spawning a child process", async () => {
  const session = fixture.createSession();
  const spawn = mock.method(require("node:child_process"), "spawn", () => {
    throw new Error("Unexpected spawn");
  });

  session.ready = session.start();
  await Promise.all([session.ready, session.stop()]);

  assert.equal(spawn.mock.callCount(), 0);
  assert.equal(session.state, "stopped");
});

it("does not let a stopped startup become running or send delayed settings", async () => {
  const { promise: awaitingSettings, resolve: settingsStarted } = Promise.withResolvers();
  const settings = new Promise(() => {});
  const session = fixture.createSession(
    {},
    {
      getSettings() {
        settingsStarted();
        return settings;
      },
    },
  );
  const states = [];
  session.onDidChangeState(({ state }) => states.push(state));
  const starting = session.start();
  await awaitingSettings;
  const request = mock.method(session.connection, "request");
  const notify = mock.method(session.connection, "notify");

  const stopping = session.stop();
  session.notify("test/afterStop", {});
  await Promise.all([starting, stopping]);

  assert.equal(session.state, "stopped");
  assert.deepEqual(states, ["stopping", "stopped"]);
  assert.equal(
    globalThis.callArgs(request).some(([method]) => method === "shutdown"),
    false,
  );
  assert.equal(
    globalThis.callArgs(notify).some(([method]) => method === "workspace/didChangeConfiguration"),
    false,
  );
  assert.equal(
    globalThis.callArgs(notify).some(([method]) => method === "test/afterStop"),
    false,
  );
  await assert.rejects(session.request("test/getReceived"), {
    message: "Language server is not running",
  });
});

it("cancels a startup blocked in initialization options", async () => {
  const { promise: awaitingHook, resolve: hookStarted } = Promise.withResolvers();
  const session = fixture.createSession(
    {},
    {
      getInitializationOptions() {
        hookStarted();
        return new Promise(() => {});
      },
    },
  );
  const starting = session.start();
  await awaitingHook;

  const stopping = session.stop();
  await Promise.all([starting, stopping]);

  assert.equal(session.state, "stopped");
});

it("cleans up a server that never answers initialize", async () => {
  const { setTimeout: nativeSetTimeout } = require("node:timers");
  mock.method(global, "setTimeout", (callback, timeout, ...args) =>
    nativeSetTimeout(callback, timeout === 60_000 ? 50 : timeout, ...args),
  );
  const session = fixture.createSession({ hang: ["initialize"] });
  await assert.rejects(session.start(), { message: /initialize timed out/ });
  assert.equal(session.state, "stopped");
  assert.equal(session.processExited, true);
  assert.equal(session.connection.disposed, true);
});

it("allows a server with a one-second exit interceptor to leave naturally", async () => {
  const session = await fixture.startSession({ exitDelay: 1100 });
  const child = session.process;

  await session.stop();

  assert.equal(child.exitCode, 0);
  assert.equal(child.signalCode, null);
});

it("waits for physical process exit after the hard-kill fallback", async () => {
  const session = await fixture.startSession({ ignoreExit: true });
  const child = session.process;
  let exited = false;
  child.once("exit", () => (exited = true));

  await session.stop();

  assert.equal(exited, true);
  assert.equal(child.exitCode != null || child.signalCode != null, true);
});

it("bounds a hanging exit notification and still completes cleanup", async () => {
  const session = await fixture.startSession();
  const notify = session.connection.notify.bind(session.connection);
  mock.method(session.connection, "notify", (method, ...args) =>
    method === "exit" ? new Promise(() => {}) : notify(method, ...args),
  );

  let failure;
  try {
    await session.stop();
  } catch (error) {
    failure = error;
  }

  assert.match(failure.message, /Timed out after 1000ms/);
  assert.equal(failure.exitNotificationTimedOut, true);
  assert.equal(session.state, "stopped");
  assert.equal(session.process.exitCode != null || session.process.signalCode != null, true);
  fixture.sessions.delete(session);
});

it("rejects after a bounded wait when SIGKILL is refused", async () => {
  const session = await fixture.startSession({ ignoreExit: true });
  fixture.manager.ownedSessions.add(session);
  const child = session.process;
  const kill = child.kill.bind(child);
  mock.method(child, "kill", () => false);

  await assert.rejects(session.stop(), { message: /could not be signaled with SIGKILL/ });

  assert.equal(session.state, "stopped");
  assert.equal(fixture.manager.ownedSessions.has(session), true);
  const exited = once(child, "exit");
  child.kill.mock.mockImplementation(kill);
  session.kill();
  await exited;
  assert.equal(child.kill.mock.callCount(), 2);
  assert.deepEqual(child.kill.mock.calls.at(-1).arguments, ["SIGKILL"]);
  assert.equal(session.processExited, true);
  assert.equal(fixture.manager.ownedSessions.has(session), false);
  fixture.sessions.delete(session);
});

it("hard-kills even when connection and socket disposal fail", () => {
  const adapter = { id: "fake", displayName: "Fake Server" };
  const session = new ServerSession(fixture.manager, adapter, fixture.tempDir, {});
  let connectionDisposed = false;
  let socketDestroyed = false;
  let signal;
  session.connection = {
    dispose() {
      connectionDisposed = true;
      throw new Error("connection dispose failed");
    },
  };
  session.socket = {
    destroy() {
      socketDestroyed = true;
      throw new Error("socket destroy failed");
    },
  };
  const child = new (require("node:events"))();
  child.pid = 1;
  child.kill = (value) => {
    signal = value;
    child.signalCode = value;
    child.emit("exit", null, value);
    return true;
  };
  session.process = child;

  assert.doesNotThrow(() => session.kill());

  assert.equal(connectionDisposed, true);
  assert.equal(socketDestroyed, true);
  assert.equal(signal, "SIGKILL");
  assert.equal(session.state, "stopped");
});

// `shutdown` is a request like any other, and a server that accepts it and
// never answers would hold the promise open with nothing to time it out.
// `stop()` runs on the unload path, where the main process is waiting on the
// reply before it may reload or close the window — so this used to be a window
// that never came back.
it("stops a server that never answers shutdown", async () => {
  const session = await fixture.startSession();
  const child = session.process;
  const request = session.connection.request.bind(session.connection);
  mock.method(session.connection, "request", (method, ...args) =>
    method === "shutdown" ? new Promise(() => {}) : request(method, ...args),
  );

  await session.stop();

  assert.equal(session.state, "stopped");
  assert.equal(child.exitCode != null || child.signalCode != null, true);
});

// The report this guards: `exit` is written to a server that is already gone,
// the write fails a tick later, and an unheard stream error takes down the
// renderer with "Uncaught Error: write EPIPE".
it("stops a server whose pipe is already broken without raising", async () => {
  const session = await fixture.startSession();
  const child = session.process;
  const exited = once(child, "exit");
  session.request("test/crash").catch(() => {});
  await exited;
  const notify = mock.method(session.connection, "notify");
  await session.stop();
  assert.equal(session.state, "stopped");
  assert.equal(notify.mock.callCount(), 0);
  assert.ok(!fixture.manager.getLog("fake").includes("Could not deliver exit"));
});
