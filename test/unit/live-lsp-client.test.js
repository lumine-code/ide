const assert = require("node:assert/strict");
const path = require("node:path");
const test = require("node:test");
const { LspTestClient } = require("../../spec/helpers/live-lsp-client");

const fixture = path.resolve(__dirname, "../../spec/fixtures/fake-server.js");

function launch(client, config = {}) {
  client.connect({ command: process.execPath, args: [fixture, JSON.stringify(config)] });
  client.connection.listen();
  return client.request("initialize", {});
}

function createClient(t, options) {
  const client = new LspTestClient({ displayName: "Fixture" }, __dirname, options);
  t.after(() => client.stop());
  return client;
}

test("writes document versions and reads the server's notifications in protocol order", async (t) => {
  const client = createClient(t);
  const event = { method: "test/ready", params: { count: 1 } };
  await launch(client, { onOpen: [{ jsonrpc: "2.0", ...event }] });
  const uri = "file:///test.txt";
  client.open(uri, "demo", "one");
  client.change(uri, "two", 7);
  client.closeDocument(uri);
  const messages = await client.request("test/getReceived");
  assert.deepEqual(client.messages(event.method), [event]);
  assert.deepEqual(
    messages.filter(({ method }) => method.startsWith("textDocument/")).map(({ params }) => params),
    [
      { textDocument: { uri, languageId: "demo", version: 1, text: "one" } },
      { textDocument: { uri, version: 7 }, contentChanges: [{ text: "two" }] },
      { textDocument: { uri } },
    ],
  );
});

test("shares a graceful shutdown, drains the child and can start a fresh session", async (t) => {
  const client = createClient(t);
  await launch(client, { exitDelay: 10 });
  const original = client.child;
  const kill = t.mock.method(original, "kill");
  const stop = client.stop();
  assert.equal(client.stop(), stop);
  assert.throws(() => client.connect({ command: process.execPath }), /previous server/);
  await stop;
  assert.equal(original.exitCode, 0);
  assert.equal(kill.mock.callCount(), 0);
  assert.equal(client.shutdownError, undefined);
  assert.equal(client.forcedStop, undefined);
  assert.equal(client.connection, null);
  const { serverInfo } = await launch(client, { serverInfo: { name: "replacement" } });
  assert.equal(serverInfo.name, "replacement");
  assert.notEqual(client.child, original);
  await client.stop();
  assert.equal(client.child.exitCode, 0);
});

test("waits for the closed pipes after a server ignores exit", async (t) => {
  const client = createClient(t, { exitTimeout: 40 });
  await launch(client, { ignoreExit: true });
  const kill = t.mock.method(client.child, "kill");
  let closed = false;
  client.child.once("close", () => {
    closed = true;
  });
  await client.stop();
  assert.equal(closed, true);
  assert.match(client.forcedStop, /server close/);
  assert.equal(kill.mock.callCount(), 1);
  assert.equal(client.connection, null);
});

test("settles requests if the server crashes before shutdown", async (t) => {
  const client = createClient(t);
  await launch(client);
  const kill = t.mock.method(client.child, "kill");
  await assert.rejects(client.request("test/crash"), /disposed|closed/i);
  await client.stop();
  assert.equal(client.child.exitCode, 1);
  assert.equal(kill.mock.callCount(), 0);
});

test("cleans up a spawn failure before it can affect the next connection", async (t) => {
  const client = createClient(t);
  client.connect({ command: path.join(__dirname, "nonexistent-test-server") });
  client.connection.listen();
  await client.stop();
  assert.match(client.stderr, /ENOENT/);
  await launch(client);
  assert.equal(client.child.exitCode, null);
});

test("reports the most recent stderr when a request times out", async (t) => {
  const client = createClient(t);
  await launch(client, { hang: ["test/hang"] });
  const response = client.request("test/hang", {}, 25);
  client.stderr = "observed after request";
  await assert.rejects(response, /Fixture test\/hang; stderr: observed after request timed out/);
});

test("clears every shutdown deadline before another generation can use the client", async (t) => {
  const client = createClient(t);
  const timeouts = new Set();
  const nativeTimeout = setTimeout;
  const nativeClear = clearTimeout;
  const set = t.mock.method(globalThis, "setTimeout", (...args) => {
    const timer = nativeTimeout(...args);
    timeouts.add(timer);
    return timer;
  });
  t.mock.method(globalThis, "clearTimeout", (timer) => {
    timeouts.delete(timer);
    nativeClear(timer);
  });
  const connection = { sendRequest: async () => null, sendNotification: async () => {} };
  await client.shutdown(connection, { pid: 1 }, Promise.resolve());
  assert.ok(set.mock.callCount() > 0);
  assert.equal(timeouts.size, 0);
});
