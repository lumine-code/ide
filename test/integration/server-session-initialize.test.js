const { it, mock } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const C = require("../../lib/protocol/converters");
const {
  useServerFixture,
  FIXTURE,
  receivedMessages,
} = require("../../spec/helpers/server-fixture");
const { installFileOperationsExecutor } = require("../../spec/helpers/file-operations-executor");

const fixture = useServerFixture();

// A server-initiated request arrives on the same connection as its reply.
const clientReply = (session, id) =>
  globalThis.conditionPromise(
    async () =>
      (await receivedMessages(session)).find(
        (message) => message.id === id && Object.hasOwn(message, "result"),
      ),
    "client response " + id,
    undefined,
    25,
  );

it("advertises only utf-16 positions and implemented capabilities", async () => {
  const session = await fixture.startSession();
  const received = await receivedMessages(session);
  const initialize = received.find((message) => message.method === "initialize");
  assert.match(initialize.params.workDoneToken, /^ide-start-/);
  assert.deepEqual(initialize.params.capabilities.general.positionEncodings, ["utf-16"]);
  assert.equal(initialize.params.capabilities.textDocument.inlayHint, undefined);
  assert.equal(initialize.params.capabilities.textDocument.semanticTokens, undefined);
  assert.equal(initialize.params.capabilities.textDocument.codeLens, undefined);
  // Diagnostic tags are only sent by a server that saw them advertised, so
  // assert this over the real handshake rather than by reading the module.
  assert.deepEqual(initialize.params.capabilities.textDocument.publishDiagnostics.tagSupport, {
    valueSet: [1, 2],
  });
  assert.equal(initialize.params.capabilities.workspace.workspaceEdit.failureHandling, "abort");
  assert.equal(
    initialize.params.capabilities.workspace.workspaceEdit.resourceOperations,
    undefined,
  );
  assert.deepEqual(initialize.params.capabilities.textDocument.diagnostic, {
    dynamicRegistration: true,
    relatedDocumentSupport: true,
  });
  assert.equal(initialize.params.capabilities.textDocument.documentLink.tooltipSupport, true);
  assert.equal(initialize.params.capabilities.textDocument.colorProvider.dynamicRegistration, true);
  assert.deepEqual(initialize.params.capabilities.textDocument.foldingRange, {
    dynamicRegistration: true,
    lineFoldingOnly: false,
    rangeLimit: 5000,
  });
  assert.equal(
    initialize.params.capabilities.textDocument.selectionRange.dynamicRegistration,
    true,
  );
  assert.equal(
    initialize.params.capabilities.textDocument.linkedEditingRange.dynamicRegistration,
    true,
  );
  // Neither hierarchy has an implementation in the hub: both are advertised
  // on hierarchy-view's behalf, because an external package cannot
  // contribute a fragment of its own. A server that never saw these declares
  // no provider, so assert them over the real handshake too.
  assert.deepEqual(initialize.params.capabilities.textDocument.callHierarchy, {
    dynamicRegistration: true,
  });
  assert.deepEqual(initialize.params.capabilities.textDocument.typeHierarchy, {
    dynamicRegistration: true,
  });
  assert.deepEqual(initialize.params.capabilities.notebookDocument.synchronization, {
    dynamicRegistration: false,
  });
  assert.equal(initialize.params.capabilities.workspace.diagnostics.refreshSupport, true);
  assert.equal(
    initialize.params.capabilities.workspace.didChangeConfiguration.dynamicRegistration,
    true,
  );
});

it("merges registered capability fragments into the handshake", async () => {
  fixture.manager.addCapabilityFragment({
    textDocument: { hover: { contentFormat: ["markdown"] } },
  });
  const session = await fixture.startSession();
  const received = await receivedMessages(session);
  const initialize = received.find((message) => message.method === "initialize");
  assert.deepEqual(initialize.params.capabilities.textDocument.hover.contentFormat, ["markdown"]);
  assert.equal(initialize.params.capabilities.workspace.applyEdit, true);
});

it("advertises resource operations only while their executor is available", async () => {
  installFileOperationsExecutor(fixture.manager);
  const session = await fixture.startSession();
  const initialize = (await receivedMessages(session)).find(
    (message) => message.method === "initialize",
  );
  assert.deepEqual(initialize.params.capabilities.workspace.workspaceEdit.resourceOperations, [
    "create",
    "rename",
    "delete",
  ]);
});

it("returns the detailed resource failure to workspace/applyEdit", async () => {
  const session = await fixture.startSession();
  await session.request("test/notify", {
    jsonrpc: "2.0",
    id: 996,
    method: "workspace/applyEdit",
    params: {
      edit: {
        documentChanges: [
          { kind: "create", uri: C.pathToUri(path.join(fixture.tempDir, "from-server.js")) },
        ],
      },
    },
  });

  const response = await clientReply(session, 996);
  assert.deepEqual(response.result, {
    applied: false,
    failureReason: "File operation service is unavailable.",
    failedChange: 0,
  });
});

it("pushes workspace configuration after the handshake", async () => {
  const session = await fixture.startSession({}, { getSettings: () => ({ example: { size: 2 } }) });
  const received = await globalThis.conditionPromise(async () => {
    const messages = await receivedMessages(session);
    if (messages.some((message) => message.method === "workspace/didChangeConfiguration"))
      return messages;
  }, "initial workspace settings");
  const initialized = received.findIndex((message) => message.method === "initialized");
  const configured = received.findIndex(
    (message) => message.method === "workspace/didChangeConfiguration",
  );
  assert.ok(initialized > -1);
  assert.ok(configured > initialized);
  assert.deepEqual(received[configured].params.settings, { example: { size: 2 } });
});

it("lets a server pull its initial settings and still pushes later changes", async () => {
  let settings = { example: { enabled: false } };
  const session = fixture.createSession({}, { getSettings: () => settings });
  session.launch.pullsInitialSettings = true;
  await session.start();
  await session.request("test/notify", {
    jsonrpc: "2.0",
    id: 707,
    method: "workspace/configuration",
    params: { items: [{ section: "example.enabled" }] },
  });
  assert.deepEqual((await clientReply(session, 707)).result, [false]);
  const pushes = async () =>
    (await receivedMessages(session))
      .filter((message) => message.method === "workspace/didChangeConfiguration")
      .map((message) => message.params.settings);
  assert.deepEqual(await pushes(), []);
  settings = { example: { enabled: true } };
  await session.pushSettings();
  assert.deepEqual(await pushes(), [settings]);
});

it("sends initial settings when the client cannot serve configuration requests", async () => {
  const session = fixture.createSession({}, { getSettings: () => ({ example: 7 }) });
  session.launch.pullsInitialSettings = true;
  fixture.manager.addCapabilityFragment({ workspace: { configuration: false } });
  await session.start();
  const received = await receivedMessages(session);
  const initialize = received.find(({ method }) => method === "initialize");
  assert.equal(initialize.params.capabilities.workspace.configuration, false);
  const configured = received.find(({ method }) => method === "workspace/didChangeConfiguration");
  assert.deepEqual(configured.params.settings, { example: 7 });
});

it("answers configuration pulls from one session-bound adapter settings snapshot", async () => {
  const result2 = {
    example: { enabled: false, size: 2 },
  };
  const getSettings = mock.fn(() => result2);
  const session = await fixture.startSession({}, { getSettings });
  getSettings.mock.resetCalls();
  await session.request("test/notify", {
    jsonrpc: "2.0",
    id: 708,
    method: "workspace/configuration",
    params: {
      items: [
        { section: "example" },
        { section: "example.enabled" },
        { section: "editor.tabLength" },
        { section: "example.constructor" },
      ],
    },
  });
  const response = await clientReply(session, 708);
  assert.deepEqual(response.result, [{ enabled: false, size: 2 }, false, null, null]);
  assert.deepEqual(globalThis.callArgs(getSettings), [
    [
      {
        rootPath: fixture.tempDir,
        rootUri: C.pathToUri(fixture.tempDir),
        launch: session.launch,
        session,
        resolver: fixture.manager.serverResolver,
      },
    ],
  ]);
});

it("normalizes async configuration override misses to null", async () => {
  const getWorkspaceConfiguration = mock.fn(async () => undefined);
  const session = await fixture.startSession({}, { getWorkspaceConfiguration });
  await session.request("test/notify", {
    jsonrpc: "2.0",
    id: 709,
    method: "workspace/configuration",
    params: { items: [{ section: "editor.tabLength", scopeUri: "file:///sample" }] },
  });
  const response = await clientReply(session, 709);
  assert.deepEqual(response.result, [null]);
  assert.deepEqual(globalThis.callArgs(getWorkspaceConfiguration), [
    ["editor.tabLength", "file:///sample", session.configurationContext()],
  ]);
});

it("sends adapter notifications after initialized and initial settings", async () => {
  let context;
  const session = await fixture.startSession(
    {},
    {
      getSettings: () => ({ css: { validate: true } }),
      getInitializedNotifications: (value) => {
        context = value;
        return [{ method: "css/customDataChanged", params: { paths: ["custom.json"] } }];
      },
    },
  );
  assert.equal(context.rootPath, fixture.tempDir);
  assert.equal(context.rootUri, C.pathToUri(fixture.tempDir));
  assert.equal(context.session, session);
  const methods = (await receivedMessages(session)).map(({ method }) => method);
  assert.ok(methods.indexOf("initialized") < methods.indexOf("workspace/didChangeConfiguration"));
  assert.ok(
    methods.indexOf("workspace/didChangeConfiguration") < methods.indexOf("css/customDataChanged"),
  );
});

it("resolves initialization tools through the actual controller startup context", async () => {
  let resolutionContext, initializationContext;
  const adapter = {
    id: "initialization-resolver",
    displayName: "Initialization Resolver",
    grammarScopes: ["source.js"],
    async resolveServer(context) {
      resolutionContext = context;
      return context.resolver.nodeEntry(FIXTURE, [JSON.stringify({})], {
        cwd: fixture.tempDir,
        signal: context.signal,
      });
    },
    async getInitializationOptions(context) {
      initializationContext = context;
      const sdk = await context.resolver.select({ configuredPath: process.execPath });
      return { sdk: sdk.path };
    },
  };
  fixture.manager.registerAdapter(adapter);
  const session = await fixture.manager.ensureSession(adapter, fixture.tempDir);
  fixture.sessions.add(session);
  await session.ready;
  const initialize = (await receivedMessages(session)).find(
    ({ method }) => method === "initialize",
  );

  assert.equal(initializationContext.rootPath, fixture.tempDir);
  assert.equal(initializationContext.rootUri, C.pathToUri(fixture.tempDir));
  assert.equal(initializationContext.launch, session.launch);
  assert.equal(initializationContext.resolver, resolutionContext.resolver);
  assert.deepEqual(initialize.params.initializationOptions, { sdk: process.execPath });
});

it("resolves initialization tools when a session starts without a preflight snapshot", async () => {
  let initializationContext;
  const session = await fixture.startSession(
    {},
    {
      async getInitializationOptions(context) {
        initializationContext = context;
        const sdk = await context.resolver.select({ configuredPath: process.execPath });
        return { sdk: sdk.path };
      },
    },
  );
  const initialize = (await receivedMessages(session)).find(
    ({ method }) => method === "initialize",
  );

  assert.equal(initializationContext.resolver, fixture.manager.serverResolver);
  assert.equal(initializationContext.session, session);
  assert.equal(initializationContext.launch, session.launch);
  assert.deepEqual(initialize.params.initializationOptions, { sdk: process.execPath });
});

it("uses a preflight startup snapshot without repeating adapter hooks", async () => {
  const initialization = mock.fn();
  const settings = mock.fn();
  const workspaceFolders = [{ uri: "file:///preflight", name: "preflight" }];
  const session = await fixture.startSession(
    {},
    { getInitializationOptions: initialization, getSettings: settings },
    {
      workspaceFolders,
      initializationOptions: { preflight: true },
      settings: { fake: { preflight: true } },
    },
  );

  const received = await receivedMessages(session);
  const initialize = received.find(({ method }) => method === "initialize");
  const configured = received.find(({ method }) => method === "workspace/didChangeConfiguration");
  assert.deepEqual(initialize.params.workspaceFolders, workspaceFolders);
  assert.deepEqual(initialize.params.initializationOptions, { preflight: true });
  assert.deepEqual(configured.params.settings, { fake: { preflight: true } });
  assert.equal(initialization.mock.callCount(), 0);
  assert.equal(settings.mock.callCount(), 0);
  const result = { fake: { dynamic: true } };
  settings.mock.mockImplementation(() => result);
  await session.pushSettings();
  assert.equal(settings.mock.callCount(), 1);
});

it("answers a server that asks for the current workspace folders", async () => {
  const session = await fixture.startSession();
  const initialized = (await receivedMessages(session)).find(
    (message) => message.method === "initialize",
  );
  await session.request("test/notify", {
    jsonrpc: "2.0",
    id: 706,
    method: "workspace/workspaceFolders",
  });
  const response = await clientReply(session, 706);
  assert.deepEqual(response.result, initialized.params.workspaceFolders);
});

it("routes server-specific requests and notifications through adapter hooks", async () => {
  const filePath = path.join(fixture.tempDir, "custom.js");
  fs.writeFileSync(filePath, "const custom = true;\n");
  const requests = [];
  const notifications = [];
  let requestSession;
  let notificationSession;
  const session = await fixture.startSession(
    {
      capabilities: { textDocumentSync: 2 },
      onOpen: [
        { jsonrpc: "2.0", id: 707, method: "fake/customRequest", params: { value: 1 } },
        { jsonrpc: "2.0", method: "fake/customNotification", params: { value: 2 } },
      ],
    },
    {
      handleServerRequest(method, params, context) {
        requests.push({ method, params });
        requestSession = context.session;
        return { accepted: true };
      },
      handleServerNotification(method, params, context) {
        notifications.push({ method, params });
        notificationSession = context.session;
      },
    },
  );
  const editor = await lumine.workspace.open(filePath);
  await session.openEditor(editor);
  await globalThis.conditionPromise(() => requests.length === 1 && notifications.length === 1);

  assert.deepEqual(requests, [{ method: "fake/customRequest", params: { value: 1 } }]);
  assert.deepEqual(notifications, [{ method: "fake/customNotification", params: { value: 2 } }]);
  assert.equal(requestSession, session);
  assert.equal(notificationSession, session);
  assert.equal((await clientReply(session, 707)).result.accepted, true);
});

it("refuses servers that pick an unsupported position encoding", async () => {
  const session = fixture.createSession({ capabilities: { positionEncoding: "utf-8" } });
  await assert.rejects(session.start(), { message: /position encoding 'utf-8'/ });
});
