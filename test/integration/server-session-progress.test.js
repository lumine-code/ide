const { it, mock } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const C = require("../../lib/protocol/converters");
const createBusySignal = require("../../spec/helpers/busy-signal");
const { useServerFixture, receivedMessages } = require("../../spec/helpers/server-fixture");

const fixture = useServerFixture();

it("routes $/progress to the busy provider", async () => {
  const session = await fixture.startSession();
  const busy = createBusySignal();
  fixture.manager.setBusySignal(busy);
  await session.request("test/notify", {
    jsonrpc: "2.0",
    method: "$/progress",
    params: { token: "t1", value: { kind: "begin", title: "Indexing" } },
  });
  await globalThis.conditionPromise(() => busy.titles.length > 0);
  assert.deepEqual(busy.titles, ["Fake Server: Indexing"]);
  await session.request("test/notify", {
    jsonrpc: "2.0",
    method: "$/progress",
    params: { token: "t1", value: { kind: "end" } },
  });
  await globalThis.conditionPromise(() => busy.titles.length === 0);
  assert.equal(busy.created, 1);
});

it("tracks a slow startup and clears it when startup is stopped", async () => {
  const busy = createBusySignal();
  fixture.manager.setBusySignal(busy);
  const { promise: waiting, resolve: entered } = Promise.withResolvers();
  const session = fixture.createSession(
    {},
    {
      getInitializationOptions() {
        entered();
        return new Promise(() => {});
      },
    },
  );
  const starting = session.start();
  await waiting;
  await globalThis.conditionPromise(() => busy.titles.length > 0);
  assert.deepEqual(busy.titles, ["Fake Server: Starting"]);
  await session.stop();
  await starting;
  assert.deepEqual(busy.titles, []);
  assert.equal(session.clientProgressTokens.size, 0);
});

it("supplies distinct supported request tokens without changing caller parameters", async () => {
  const session = await fixture.startSession({
    capabilities: { hoverProvider: { workDoneProgress: true } },
  });
  const params = {
    textDocument: { uri: C.pathToUri(path.join(fixture.tempDir, "hover.js")) },
    position: { line: 0, character: 0 },
  };
  await Promise.all([
    session.request("textDocument/hover", params),
    session.request("textDocument/hover", params),
  ]);
  const requests = (await receivedMessages(session)).filter(
    ({ method }) => method === "textDocument/hover",
  );
  assert.equal(requests.length, 2);
  assert.match(requests[0].params.workDoneToken, /^ide-request-/);
  assert.notEqual(requests[1].params.workDoneToken, requests[0].params.workDoneToken);
  assert.equal(params.workDoneToken, undefined);
  assert.equal(session.clientProgressTokens.size, 0);
});

it("retires initialization progress while continuing slow client setup", async () => {
  const busy = createBusySignal();
  fixture.manager.setBusySignal(busy);
  const { promise: waiting, resolve: entered } = Promise.withResolvers();
  const { promise: settings, resolve: release } = Promise.withResolvers();
  const session = fixture.createSession(
    {},
    {
      getSettings() {
        entered();
        return settings;
      },
    },
  );
  const starting = session.start();
  await waiting;
  const received = await session.connection.request("test/getReceived");
  const token = received.find(({ method }) => method === "initialize").params.workDoneToken;
  assert.equal(session.clientProgressTokens.has(token), false);
  assert.equal(session.retiredProgressTokens.has(token), true);
  await session.connection.request("test/notify", {
    jsonrpc: "2.0",
    method: "$/progress",
    params: { token, value: { kind: "begin", title: "Expired initialize progress" } },
  });
  await globalThis.conditionPromise(() => busy.titles.length > 0);
  assert.deepEqual(busy.titles, ["Fake Server: Starting"]);
  release({});
  await starting;
  assert.deepEqual(busy.titles, []);
});

it("keeps fast requests silent and does not send unsupported progress tokens", async () => {
  const session = await fixture.startSession({ capabilities: { hoverProvider: true } });
  const busy = createBusySignal();
  fixture.manager.setBusySignal(busy);
  await session.request("textDocument/hover", {});
  await globalThis.timeoutPromise(450);
  const request = (await receivedMessages(session)).find(
    ({ method }) => method === "textDocument/hover",
  );
  assert.equal(request.params.workDoneToken, undefined);
  assert.equal(busy.created, 0);
});

it("uses dynamically registered command progress and excludes on-type formatting tokens", async () => {
  const session = await fixture.startSession({
    capabilities: {
      documentOnTypeFormattingProvider: { firstTriggerCharacter: ";", workDoneProgress: true },
    },
  });
  await session.request("test/notify", {
    jsonrpc: "2.0",
    id: 979,
    method: "client/registerCapability",
    params: {
      registrations: [
        {
          id: "command-progress",
          method: "workspace/executeCommand",
          registerOptions: { commands: ["test.command"], workDoneProgress: true },
        },
      ],
    },
  });
  await globalThis.conditionPromise(() =>
    fixture.manager.dynamicOptions(session, "workspace/executeCommand"),
  );
  await session.request("workspace/executeCommand", { command: "test.command" });
  await session.request("textDocument/onTypeFormatting", {
    textDocument: { uri: C.pathToUri(path.join(fixture.tempDir, "typed.js")) },
    position: { line: 0, character: 0 },
    ch: ";",
    options: { tabSize: 2, insertSpaces: true },
  });
  const received = await receivedMessages(session);
  assert.match(
    received.find(({ method }) => method === "workspace/executeCommand").params.workDoneToken,
    /^ide-request-/,
  );
  assert.equal(
    received.find(({ method }) => method === "textDocument/onTypeFormatting").params.workDoneToken,
    undefined,
  );
});

it("shows slow silent requests and cancels them through the operation", async () => {
  const session = await fixture.startSession({ hang: ["textDocument/hover"] });
  const busy = createBusySignal();
  fixture.manager.setBusySignal(busy);
  const pending = session.request("textDocument/hover", {}).catch((error) => error);
  await globalThis.conditionPromise(() => busy.titles.length > 0);
  assert.ok(busy.titles[0].includes("Fake Server: Loading hover"));
  assert.equal(typeof busy.entries()[0].options.onDidClick, "function");
  busy.entries()[0].options.onDidClick();
  const error = await pending;
  assert.equal(error.name, "AbortError");
  assert.deepEqual(busy.titles, []);
  assert.equal(
    (await receivedMessages(session)).some(({ method }) => method === "$/cancelRequest"),
    true,
  );
});

it("uses reported progress in the request fallback and rejects late progress after abort", async () => {
  const session = await fixture.startSession({
    capabilities: { hoverProvider: { workDoneProgress: true } },
    hang: ["textDocument/hover"],
    requestProgress: {
      "textDocument/hover": [
        { kind: "begin", title: "Resolving imports", percentage: 0 },
        { kind: "report", message: "3 files", percentage: 50 },
      ],
    },
  });
  const busy = createBusySignal();
  fixture.manager.setBusySignal(busy);
  const controller = new AbortController();
  const pending = session
    .request("textDocument/hover", {}, { signal: controller.signal })
    .catch(() => {});
  await globalThis.conditionPromise(() => busy.titles.length > 0);
  assert.equal(busy.created, 1);
  assert.ok(busy.titles[0].includes("Resolving imports (3 files)"));
  assert.ok(busy.titles[0].includes("50%"));
  const request = (await receivedMessages(session)).find(
    ({ method }) => method === "textDocument/hover",
  );
  controller.abort();
  await pending;
  await session.request("test/notify", {
    jsonrpc: "2.0",
    method: "$/progress",
    params: {
      token: request.params.workDoneToken,
      value: { kind: "begin", title: "Late progress" },
    },
  });
  assert.deepEqual(busy.titles, []);
  assert.equal(session.clientProgressTokens.size, 0);
});

it("keeps persistent diagnostic subscriptions quiet until the server reports work", async () => {
  const session = await fixture.startSession({
    capabilities: { diagnosticProvider: { workspaceDiagnostics: true, workDoneProgress: true } },
    hang: ["workspace/diagnostic"],
  });
  const busy = createBusySignal();
  fixture.manager.setBusySignal(busy);
  const controller = new AbortController();
  const pending = session
    .request("workspace/diagnostic", { previousResultIds: [] }, { signal: controller.signal })
    .catch(() => {});
  await globalThis.conditionPromise(async () =>
    (await receivedMessages(session)).some(({ method }) => method === "workspace/diagnostic"),
  );
  await globalThis.timeoutPromise(450);
  assert.equal(busy.created, 0);
  const request = (await receivedMessages(session)).find(
    ({ method }) => method === "workspace/diagnostic",
  );
  await session.request("test/notify", {
    jsonrpc: "2.0",
    method: "$/progress",
    params: {
      token: request.params.workDoneToken,
      value: { kind: "begin", title: "Analyzing workspace" },
    },
  });
  await globalThis.conditionPromise(() => busy.titles.length > 0);
  controller.abort();
  await pending;
  assert.deepEqual(busy.titles, []);
});

it("clears pending request indicators immediately on stop", async () => {
  const session = await fixture.startSession({ hang: ["textDocument/hover"] });
  const busy = createBusySignal();
  fixture.manager.setBusySignal(busy);
  const pending = session.request("textDocument/hover", {}).catch(() => {});
  await globalThis.conditionPromise(() => busy.titles.length > 0);
  const { promise: shutdownGate, resolve: releaseShutdown } = Promise.withResolvers();
  const request = session.connection.request.bind(session.connection);
  mock.method(session.connection, "request", async (method, ...args) => {
    if (method === "shutdown") await shutdownGate;
    return request(method, ...args);
  });
  const stopping = session.stop();
  assert.deepEqual(busy.titles, []);
  await session.connection.request("test/notify", {
    jsonrpc: "2.0",
    method: "$/progress",
    params: { token: "during-shutdown", value: { kind: "begin", title: "Late work" } },
  });
  assert.deepEqual(busy.titles, []);
  releaseShutdown();
  await stopping;
  await pending;
});
