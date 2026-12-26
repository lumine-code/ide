const { describe, mock, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const specDirectory = require("node:path").resolve(__dirname, "../../spec");
const fs = require("fs");
const os = require("os");
const path = require("path");
const LanguageServerManager = require("../../lib/language-server-manager");
const ServerSession = require("../../lib/server-session");
const SymbolProvider = require("../../lib/symbol-provider");
const C = require("../../lib/converters");
const { DOCUMENT_LIMIT, WORKSPACE_LIMIT } = require("../../lib/diagnostic-budget");
const { publishSession } = require("../../spec/helpers/session-fixtures");

const FIXTURE = path.join(specDirectory, "fixtures", "fake-server.js");

const inspectFileOperationPaths = async (paths) =>
  Object.freeze(
    paths.map((filePath) => {
      let status = "missing";
      try {
        status = fs.lstatSync(filePath).isDirectory() ? "directory" : "file";
      } catch (error) {
        if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
      }
      return Object.freeze({ path: filePath, status });
    }),
  );

const until = async (condition, timeout = 5000) => {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (await condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("Timed out waiting for condition");
};

const renameFixturePath = async (source, target, isDirectory) => {
  for (let attempt = 0; ; attempt++) {
    try {
      await fs.promises.rename(source, target);
      return;
    } catch (error) {
      // Windows can briefly deny a directory rename while a watcher or scanner
      // inspects it. The fixture still requires the real rename to succeed.
      if (process.platform !== "win32" || !isDirectory || error.code !== "EPERM" || attempt === 5)
        throw error;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
};

const createBusySignal = () => {
  const providers = [];
  return {
    providers,
    get titles() {
      return providers.flatMap((provider) => [...provider.titles]);
    },
    create() {
      const provider = {
        titles: new Set(),
        options: null,
        add(title, options) {
          this.titles.add(title);
          this.options = options;
        },
        changeTitle(title, oldTitle) {
          this.titles.delete(oldTitle);
          this.titles.add(title);
        },
        dispose() {
          this.titles.clear();
        },
      };
      providers.push(provider);
      return provider;
    },
  };
};

describe("ServerSession against a fake server", () => {
  let manager, tempDir, sessions;

  const createSession = (config = {}, adapterExtras = {}, startup = null) => {
    const ipc = config.transport === "ipc";
    const launch = {
      command: ipc ? FIXTURE : process.execPath,
      args: ipc ? [JSON.stringify(config)] : [FIXTURE, JSON.stringify(config)],
      env: { ELECTRON_RUN_AS_NODE: "1" },
      transport: config.transport || "stdio",
    };
    const adapter = {
      id: "fake",
      displayName: "Fake Server",
      grammarScopes: ["source.js"],
      resolveServer: () => launch,
      ...adapterExtras,
    };
    const session = new ServerSession(manager, adapter, tempDir, launch, startup);
    sessions.push(session);
    return session;
  };

  const startSession = async (config = {}, adapterExtras = {}, startup = null) => {
    const session = createSession(config, adapterExtras, startup);
    await session.start();
    return session;
  };

  const receivedMessages = (session) => session.request("test/getReceived");

  const createControlledBatch = () => {
    const net = require("node:net");
    const token = require("node:crypto").randomUUID();
    const batch = path.join(tempDir, "owned-server.cmd");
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

  const installFileOperationsExecutor = () => {
    const executor = {
      plans: [],
      inspect: mock.fn(inspectFileOperationPaths),
      prepare: mock.fn(async (operations) => {
        const virtual = new Map();
        const keyFor = (filePath) =>
          process.platform === "win32"
            ? path.resolve(filePath).toLowerCase()
            : path.resolve(filePath);
        const exists = (filePath) => {
          const key = keyFor(filePath);
          return virtual.has(key) ? virtual.get(key) : fs.existsSync(filePath);
        };
        const setExists = (filePath, value) => virtual.set(keyFor(filePath), value);
        const descriptions = operations.map((operation) => {
          if (operation.kind === "create") {
            const skip =
              exists(operation.path) &&
              !operation.options?.overwrite &&
              operation.options?.ignoreIfExists;
            if (!skip) setExists(operation.path, true);
            return Object.freeze({ status: skip ? "skip" : "apply" });
          }
          if (operation.kind === "rename") {
            const skip =
              exists(operation.newPath) &&
              !operation.options?.overwrite &&
              operation.options?.ignoreIfExists;
            if (!skip) {
              setExists(operation.oldPath, false);
              setExists(operation.newPath, true);
            }
            return Object.freeze({ status: skip ? "skip" : "apply" });
          }
          const skip = !exists(operation.path) && operation.options?.ignoreIfNotExists;
          if (!skip) setExists(operation.path, false);
          return Object.freeze({ status: skip ? "skip" : "apply" });
        });
        let index = 0;
        const executeNext = mock.fn(async () => {
          const operationIndex = index++;
          const operation = operations[operationIndex];
          if (descriptions[operationIndex].status === "skip") {
            return { status: "skipped", effects: [] };
          }
          if (operation.kind === "create") {
            if (fs.existsSync(operation.path) && !operation.options?.overwrite) {
              if (operation.options?.ignoreIfExists) return { status: "skipped", effects: [] };
              return { status: "failed", reason: "target exists", effects: [] };
            }
            fs.mkdirSync(path.dirname(operation.path), { recursive: true });
            fs.writeFileSync(operation.path, "");
            return {
              status: "applied",
              effects: [{ kind: "create", path: operation.path, isDirectory: false }],
            };
          }
          if (operation.kind === "rename") {
            if (fs.existsSync(operation.newPath)) {
              if (!operation.options?.overwrite) {
                if (operation.options?.ignoreIfExists) return { status: "skipped", effects: [] };
                return { status: "failed", reason: "target exists", effects: [] };
              }
              fs.rmSync(operation.newPath, { recursive: true, force: true });
            }
            const isDirectory = fs.statSync(operation.oldPath).isDirectory();
            await renameFixturePath(operation.oldPath, operation.newPath, isDirectory);
            return {
              status: "applied",
              effects: [
                {
                  kind: "rename",
                  oldPath: operation.oldPath,
                  newPath: operation.newPath,
                  isDirectory,
                },
              ],
            };
          }
          if (operation.kind === "delete") {
            if (!fs.existsSync(operation.path)) {
              if (operation.options?.ignoreIfNotExists) return { status: "skipped", effects: [] };
              return { status: "failed", reason: "target is missing", effects: [] };
            }
            const isDirectory = fs.statSync(operation.path).isDirectory();
            if (isDirectory && !operation.options?.recursive) fs.rmdirSync(operation.path);
            else fs.rmSync(operation.path, { recursive: true, force: false });
            return {
              status: "applied",
              effects: [{ kind: "delete", path: operation.path, isDirectory }],
            };
          }
          return { status: "failed", reason: "unknown operation", effects: [] };
        });
        const plan = {
          describe: () => Object.freeze(descriptions),
          executeNext,
          dispose: mock.fn(),
        };
        executor.plans.push(plan);
        return { status: "ready", plan };
      }),
    };
    manager.setFileOperationsExecutor(executor);
    return executor;
  };

  beforeEach(async () => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;
    // Real timers and Date.now: these specs wait on child-process I/O.

    manager = new LanguageServerManager();
    sessions = [];
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ide-"));
  });

  afterEach(async () => {
    for (const session of sessions) await session.stop();
    await manager.deactivate();
  });

  it("advertises only utf-16 positions and implemented capabilities", async () => {
    const session = await startSession();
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
    assert.equal(
      initialize.params.capabilities.textDocument.colorProvider.dynamicRegistration,
      true,
    );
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
    manager.addCapabilityFragment({ textDocument: { hover: { contentFormat: ["markdown"] } } });
    const session = await startSession();
    const received = await receivedMessages(session);
    const initialize = received.find((message) => message.method === "initialize");
    assert.deepEqual(initialize.params.capabilities.textDocument.hover.contentFormat, ["markdown"]);
    assert.equal(initialize.params.capabilities.workspace.applyEdit, true);
  });

  it("advertises resource operations only while their executor is available", async () => {
    installFileOperationsExecutor();
    const session = await startSession();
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
    const session = await startSession();
    await session.request("test/notify", {
      jsonrpc: "2.0",
      id: 996,
      method: "workspace/applyEdit",
      params: {
        edit: {
          documentChanges: [
            { kind: "create", uri: C.pathToUri(path.join(tempDir, "from-server.js")) },
          ],
        },
      },
    });

    await until(async () => (await receivedMessages(session)).some(({ id }) => id === 996));
    const response = (await receivedMessages(session)).find(({ id }) => id === 996);
    assert.deepEqual(response.result, {
      applied: false,
      failureReason: "File operation service is unavailable.",
      failedChange: 0,
    });
  });

  it("pushes workspace configuration after the handshake", async () => {
    const session = await startSession({}, { getSettings: () => ({ example: { size: 2 } }) });
    await until(async () =>
      (await receivedMessages(session)).some(
        (message) => message.method === "workspace/didChangeConfiguration",
      ),
    );
    const received = await receivedMessages(session);
    const initialized = received.findIndex((message) => message.method === "initialized");
    const configured = received.findIndex(
      (message) => message.method === "workspace/didChangeConfiguration",
    );
    assert.ok(initialized > -1);
    assert.ok(configured > initialized);
    assert.deepEqual(received[configured].params.settings, { example: { size: 2 } });
  });

  it("answers configuration pulls from one session-bound adapter settings snapshot", async () => {
    const result2 = {
      example: { enabled: false, size: 2 },
    };
    const getSettings = mock.fn(() => result2);
    const session = await startSession({}, { getSettings });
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
    await until(async () =>
      (await receivedMessages(session)).some(
        (message) => message.id === 708 && Object.hasOwn(message, "result"),
      ),
    );
    const response = (await receivedMessages(session)).find((message) => message.id === 708);
    assert.deepEqual(response.result, [{ enabled: false, size: 2 }, false, null, null]);
    assert.deepEqual(
      getSettings.mock.calls.map((call) => call.arguments),
      [
        [
          {
            rootPath: tempDir,
            rootUri: C.pathToUri(tempDir),
            launch: session.launch,
            session,
            resolver: manager.serverResolver,
          },
        ],
      ],
    );
  });

  it("normalizes async configuration override misses to null", async () => {
    const getWorkspaceConfiguration = mock.fn(async () => undefined);
    const session = await startSession({}, { getWorkspaceConfiguration });
    await session.request("test/notify", {
      jsonrpc: "2.0",
      id: 709,
      method: "workspace/configuration",
      params: { items: [{ section: "editor.tabLength", scopeUri: "file:///sample" }] },
    });
    await until(async () =>
      (await receivedMessages(session)).some(
        (message) => message.id === 709 && Object.hasOwn(message, "result"),
      ),
    );
    const response = (await receivedMessages(session)).find((message) => message.id === 709);
    assert.deepEqual(response.result, [null]);
    assert.deepEqual(
      getWorkspaceConfiguration.mock.calls.map((call) => call.arguments),
      [["editor.tabLength", "file:///sample", session.configurationContext()]],
    );
  });

  it("sends adapter notifications after initialized and initial settings", async () => {
    let context;
    const session = await startSession(
      {},
      {
        getSettings: () => ({ css: { validate: true } }),
        getInitializedNotifications: (value) => {
          context = value;
          return [{ method: "css/customDataChanged", params: { paths: ["custom.json"] } }];
        },
      },
    );
    assert.equal(context.rootPath, tempDir);
    assert.equal(context.rootUri, C.pathToUri(tempDir));
    assert.equal(context.session, session);
    const methods = (await receivedMessages(session)).map(({ method }) => method);
    assert.ok(methods.indexOf("initialized") < methods.indexOf("workspace/didChangeConfiguration"));
    assert.ok(
      methods.indexOf("workspace/didChangeConfiguration") <
        methods.indexOf("css/customDataChanged"),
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
          cwd: tempDir,
          signal: context.signal,
        });
      },
      async getInitializationOptions(context) {
        initializationContext = context;
        const sdk = await context.resolver.select({ configuredPath: process.execPath });
        return { sdk: sdk.path };
      },
    };
    manager.registerAdapter(adapter);
    const session = await manager.ensureSession(adapter, tempDir);
    sessions.push(session);
    await session.ready;
    const initialize = (await receivedMessages(session)).find(
      ({ method }) => method === "initialize",
    );

    assert.equal(initializationContext.rootPath, tempDir);
    assert.equal(initializationContext.rootUri, C.pathToUri(tempDir));
    assert.equal(initializationContext.launch, session.launch);
    assert.equal(initializationContext.resolver, resolutionContext.resolver);
    assert.deepEqual(initialize.params.initializationOptions, { sdk: process.execPath });
  });

  it("resolves initialization tools when a session starts without a preflight snapshot", async () => {
    let initializationContext;
    const session = await startSession(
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

    assert.equal(initializationContext.resolver, manager.serverResolver);
    assert.equal(initializationContext.session, session);
    assert.equal(initializationContext.launch, session.launch);
    assert.deepEqual(initialize.params.initializationOptions, { sdk: process.execPath });
  });

  it("uses a preflight startup snapshot without repeating adapter hooks", async () => {
    const initialization = mock.fn();
    const settings = mock.fn();
    const workspaceFolders = [{ uri: "file:///preflight", name: "preflight" }];
    const session = await startSession(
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
    const session = await startSession();
    const initialized = (await receivedMessages(session)).find(
      (message) => message.method === "initialize",
    );
    await session.request("test/notify", {
      jsonrpc: "2.0",
      id: 706,
      method: "workspace/workspaceFolders",
    });
    await until(async () =>
      (await receivedMessages(session)).some(
        (message) => message.id === 706 && Object.hasOwn(message, "result"),
      ),
    );
    const response = (await receivedMessages(session)).find(
      (message) => message.id === 706 && Object.hasOwn(message, "result"),
    );
    assert.deepEqual(response.result, initialized.params.workspaceFolders);
  });

  it("routes server-specific requests and notifications through adapter hooks", async () => {
    const filePath = path.join(tempDir, "custom.js");
    fs.writeFileSync(filePath, "const custom = true;\n");
    const requests = [];
    const notifications = [];
    let requestSession;
    let notificationSession;
    const session = await startSession(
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
    await until(() => requests.length === 1 && notifications.length === 1);

    assert.deepEqual(requests, [{ method: "fake/customRequest", params: { value: 1 } }]);
    assert.deepEqual(notifications, [{ method: "fake/customNotification", params: { value: 2 } }]);
    assert.equal(requestSession, session);
    assert.equal(notificationSession, session);
    await until(async () =>
      (await receivedMessages(session)).some(
        (message) => message.id === 707 && message.result?.accepted === true,
      ),
    );
  });

  it("refuses servers that pick an unsupported position encoding", async () => {
    const launch = {
      command: process.execPath,
      args: [FIXTURE, JSON.stringify({ capabilities: { positionEncoding: "utf-8" } })],
      env: { ELECTRON_RUN_AS_NODE: "1" },
    };
    const adapter = {
      id: "fake",
      displayName: "Fake Server",
      grammarScopes: ["source.js"],
      resolveServer: () => launch,
    };
    const session = new ServerSession(manager, adapter, tempDir, launch);
    sessions.push(session);
    await assert.rejects(session.start(), { message: /position encoding 'utf-8'/ });
  });

  it("synchronizes documents incrementally and closes them on detach", async () => {
    const filePath = path.join(tempDir, "example.js");
    fs.writeFileSync(filePath, "const one = 1;\n");
    const session = await startSession({ capabilities: { textDocumentSync: 2 } });
    const editor = await lumine.workspace.open(filePath);
    await session.openEditor(editor);
    editor.setTextInBufferRange(
      [
        [0, 6],
        [0, 9],
      ],
      "two",
    );
    session.detachEditor(editor);
    const received = await receivedMessages(session);
    const didOpen = received.find((message) => message.method === "textDocument/didOpen");
    assert.equal(didOpen.params.textDocument.version, 1);
    assert.equal(didOpen.params.textDocument.text, "const one = 1;\n");
    const didChange = received.find((message) => message.method === "textDocument/didChange");
    assert.equal(didChange.params.textDocument.version, 2);
    assert.deepEqual(didChange.params.contentChanges[0].range, {
      start: { line: 0, character: 6 },
      end: { line: 0, character: 9 },
    });
    assert.equal(didChange.params.contentChanges[0].text, "two");
    assert.equal(
      received.some((message) => message.method === "textDocument/didClose"),
      true,
    );
  });

  it("sends didOpen before a restored editor's first document-symbol request", async () => {
    const filePath = path.join(tempDir, "restored.js");
    fs.writeFileSync(filePath, "const restored = true;\n");
    const result = [
      {
        name: "restored",
        kind: 13,
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 22 } },
        selectionRange: { start: { line: 0, character: 6 }, end: { line: 0, character: 14 } },
      },
    ];
    const session = await startSession({
      capabilities: { documentSymbolProvider: true },
      responses: { "textDocument/documentSymbol": result },
    });
    session.ready = Promise.resolve();
    const editor = await lumine.workspace.open(filePath);
    session.adapter.grammarScopes = [editor.getGrammar().scopeName];
    manager.adapters.set(session.adapter.id, session.adapter);
    const rootPath = manager.rootForPath(filePath, session.adapter);
    publishSession(manager, session, rootPath);
    const provider = new SymbolProvider(manager);

    const symbols = await provider.getDocumentSymbols(editor, {
      sourceId: `ide:${session.adapter.id}`,
      signal: new AbortController().signal,
    });
    const received = await receivedMessages(session);
    const methods = received.map(({ method }) => method);

    assert.deepEqual(
      symbols.map(({ name }) => name),
      ["restored"],
    );
    assert.ok(
      methods.indexOf("textDocument/didOpen") < methods.indexOf("textDocument/documentSymbol"),
    );
    provider.destroy();
  });

  it("sends batched incremental changes in an order that reconstructs the document", async () => {
    const filePath = path.join(tempDir, "batched.js");
    const original = "one\nmiddle\nlast\n";
    fs.writeFileSync(filePath, original);
    const session = await startSession({ capabilities: { textDocumentSync: 2 } });
    const editor = await lumine.workspace.open(filePath);
    await session.openEditor(editor);

    // An external reload is applied as one transaction with multiple hunks.
    // The first hunk shifts the coordinates of the second one by a whole row.
    editor.transact(() => {
      editor.setTextInBufferRange(
        [
          [0, 3],
          [0, 3],
        ],
        "\ninserted",
      );
      editor.setTextInBufferRange(
        [
          [3, 0],
          [3, 4],
        ],
        "finished",
      );
    });

    const received = await receivedMessages(session);
    const didChange = received.find((message) => message.method === "textDocument/didChange");
    assert.equal(didChange.params.contentChanges.length, 2);

    // LSP servers apply contentChanges one after another. Replaying the wire
    // representation must therefore produce exactly the text in the editor.
    const mirror = await lumine.workspace.buildTextEditor();
    mirror.setText(original);
    for (const change of didChange.params.contentChanges) {
      const { start, end } = change.range;
      mirror.setTextInBufferRange(
        [
          [start.line, start.character],
          [end.line, end.character],
        ],
        change.text,
      );
    }
    assert.equal(mirror.getText(), editor.getText());
    mirror.destroy();
  });

  it("sends full text when the server wants full sync", async () => {
    const filePath = path.join(tempDir, "full.js");
    fs.writeFileSync(filePath, "start\n");
    const session = await startSession({ capabilities: { textDocumentSync: 1 } });
    const editor = await lumine.workspace.open(filePath);
    await session.openEditor(editor);
    editor.setText("replaced\n");
    const received = await receivedMessages(session);
    const didChange = received.find((message) => message.method === "textDocument/didChange");
    assert.deepEqual(didChange.params.contentChanges, [{ text: "replaced\n" }]);
  });

  it("sends no document notifications when the server opts out of synchronization", async () => {
    const filePath = path.join(tempDir, "unsynced.js");
    fs.writeFileSync(filePath, "start\n");
    const session = await startSession({
      capabilities: { textDocumentSync: { openClose: false, change: 0, save: false } },
    });
    const editor = await lumine.workspace.open(filePath);

    await session.openEditor(editor);
    editor.setText("changed\n");
    await editor.save();
    session.detachEditor(editor);

    const methods = (await receivedMessages(session)).map(({ method }) => method);
    assert.ok(!methods.includes("textDocument/didOpen"));
    assert.ok(!methods.includes("textDocument/didChange"));
    assert.ok(!methods.includes("textDocument/didSave"));
    assert.ok(!methods.includes("textDocument/didClose"));
  });

  it("honors granular open, change, close and save options", async () => {
    const filePath = path.join(tempDir, "granular.js");
    fs.writeFileSync(filePath, "start\n");
    const session = await startSession({
      capabilities: {
        textDocumentSync: { openClose: true, change: 2, save: { includeText: false } },
      },
    });
    const editor = await lumine.workspace.open(filePath);

    await session.openEditor(editor);
    editor.setText("changed\n");
    await editor.save();
    session.detachEditor(editor);

    const received = await receivedMessages(session);
    assert.equal(
      received.some(({ method }) => method === "textDocument/didOpen"),
      true,
    );
    assert.equal(
      received.some(({ method }) => method === "textDocument/didChange"),
      true,
    );
    const save = received.find(({ method }) => method === "textDocument/didSave");
    assert.deepEqual(save.params, { textDocument: { uri: C.pathToUri(filePath) } });
    assert.equal(
      received.some(({ method }) => method === "textDocument/didClose"),
      true,
    );
  });

  it("includes transformed text on save only when the server requests it", async () => {
    const filePath = path.join(tempDir, "save-text.js");
    fs.writeFileSync(filePath, "secret\n");
    const session = await startSession(
      {
        capabilities: {
          textDocumentSync: { openClose: true, change: 2, save: { includeText: true } },
        },
      },
      { transformDocumentText: (text) => text.replaceAll("secret", "hidden") },
    );
    const editor = await lumine.workspace.open(filePath);

    await session.openEditor(editor);
    await editor.save();
    await until(async () =>
      (await receivedMessages(session)).some(({ method }) => method === "textDocument/didSave"),
    );

    const save = (await receivedMessages(session)).find(
      ({ method }) => method === "textDocument/didSave",
    );
    assert.equal(save.params.text, "hidden\n");
  });

  it("sends one didSave notification for a buffer shared by two editors", async () => {
    const filePath = path.join(tempDir, "shared-save.js");
    fs.writeFileSync(filePath, "start\n");
    const session = await startSession({
      capabilities: {
        textDocumentSync: { openClose: true, change: 2, save: { includeText: true } },
      },
    });
    const editor = await lumine.workspace.open(filePath);
    const split = lumine.workspace.buildTextEditor({ buffer: editor.getBuffer() });
    try {
      await session.openEditor(editor);
      await session.openEditor(split);
      editor.setText("changed\n");
      await editor.save();

      const saves = (await receivedMessages(session)).filter(
        ({ method }) => method === "textDocument/didSave",
      );
      assert.deepEqual(
        saves.map(({ params }) => params),
        [{ textDocument: { uri: C.pathToUri(filePath) }, text: "changed\n" }],
      );
    } finally {
      split.destroy();
    }
  });

  it("pulls, refreshes, and clears diagnostics for a pull-only server", async () => {
    const filePath = path.join(tempDir, "diagnostic.js");
    const uri = require("url").pathToFileURL(filePath).href;
    fs.writeFileSync(filePath, "const broken = ;\n");
    const diagnostic = {
      range: {
        start: { line: 0, character: 15 },
        end: { line: 0, character: 16 },
      },
      severity: 1,
      message: "Expression expected.",
    };
    const session = await startSession({
      capabilities: { textDocumentSync: 2, diagnosticProvider: { identifier: "fake" } },
      responseSequences: {
        "textDocument/diagnostic": [
          { kind: "full", resultId: "one", items: [diagnostic] },
          { kind: "unchanged", resultId: "one" },
          { kind: "full", resultId: "two", items: [] },
        ],
      },
    });
    const editor = await lumine.workspace.open(filePath);
    await session.openEditor(editor);

    await until(() => manager.diagnosticsFor(session, uri).length === 1);
    let received = await receivedMessages(session);
    let requests = received.filter((message) => message.method === "textDocument/diagnostic");
    assert.equal(requests.length, 1);
    assert.equal(requests[0].params.identifier, "fake");

    await session.request("test/notify", {
      jsonrpc: "2.0",
      id: 997,
      method: "workspace/diagnostic/refresh",
    });
    await until(
      async () =>
        (await receivedMessages(session)).filter(
          (message) => message.method === "textDocument/diagnostic",
        ).length > 1,
    );
    received = await receivedMessages(session);
    requests = received.filter((message) => message.method === "textDocument/diagnostic");
    assert.equal(requests.at(-1).params.previousResultId, "one");
    assert.deepEqual(manager.diagnosticsFor(session, uri), [diagnostic]);

    editor.setText("const fixed = true;\n");
    await until(async () => {
      const messages = await receivedMessages(session);
      return messages.filter(({ method }) => method === "textDocument/diagnostic").length > 2;
    });
    await until(() => manager.diagnosticsFor(session, uri).length === 0);

    session.detachEditor(editor);
    assert.deepEqual(manager.diagnosticsFor(session, uri), []);
  });

  it("pulls workspace diagnostics with previous result ids", async () => {
    const uri = C.pathToUri(path.join(tempDir, "workspace-error.js"));
    const diagnostic = {
      range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
      message: "workspace error",
    };
    const session = await startSession({
      capabilities: {
        diagnosticProvider: { identifier: "workspace", workspaceDiagnostics: true },
      },
      responseSequences: {
        "workspace/diagnostic": [
          { items: [{ uri, version: null, kind: "full", resultId: "w1", items: [diagnostic] }] },
          { items: [{ uri, version: null, kind: "unchanged", resultId: "w2" }] },
        ],
      },
    });
    await until(() => manager.diagnosticsFor(session, uri).length === 1);

    session.refreshDiagnostics();
    await until(async () => {
      const received = await receivedMessages(session);
      return received.filter(({ method }) => method === "workspace/diagnostic").length >= 2;
    });

    const requests = (await receivedMessages(session)).filter(
      ({ method }) => method === "workspace/diagnostic",
    );
    assert.equal(requests[0].params.identifier, "workspace");
    assert.deepEqual(requests[0].params.previousResultIds, []);
    assert.deepEqual(requests[1].params.previousResultIds, [{ uri, value: "w1" }]);
    assert.deepEqual(manager.diagnosticsFor(session, uri), [diagnostic]);
    assert.deepEqual(session.previousWorkspaceDiagnosticResultIds(), [{ uri, value: "w2" }]);
  });

  it("keeps truncated pull diagnostics and their result ID until the server replaces them", async () => {
    const filePath = path.join(tempDir, "truncated-pull.js");
    const uri = C.pathToUri(filePath);
    fs.writeFileSync(filePath, "const broken = ;\n");
    const items = [
      ...Array(DOCUMENT_LIMIT).fill({ message: "hint", severity: 4 }),
      { message: "error" },
    ];
    const session = await startSession({
      capabilities: { textDocumentSync: 2, diagnosticProvider: {} },
      responseSequences: {
        "textDocument/diagnostic": [
          { kind: "full", resultId: "full", items },
          { kind: "unchanged", resultId: "same" },
          { kind: "full", resultId: "clear", items: [] },
        ],
      },
    });
    manager.adapters.set(session.adapter.id, session.adapter);
    const editor = await lumine.workspace.open(filePath);
    await session.openEditor(editor);
    const entry = () => manager.diagnostics.get(session)?.get(C.uriKey(uri));
    const document = session.documents.get(C.uriKey(uri));
    await until(() => entry()?.omittedCount === 1);
    assert.equal(entry().diagnostics.length, DOCUMENT_LIMIT);
    assert.deepEqual(entry().diagnostics.at(-1), { message: "error" });
    const initial = entry();

    await session.pullDiagnostics(document);
    assert.equal(entry(), initial);
    assert.equal(document.diagnosticResultId, "same");

    await session.pullDiagnostics(document);
    assert.deepEqual(entry().diagnostics, []);
    assert.equal(entry().omittedCount, 0);
    const requests = (await receivedMessages(session)).filter(
      ({ method }) => method === "textDocument/diagnostic",
    );
    assert.deepEqual(
      requests.map(({ params }) => params.previousResultId),
      [undefined, "full", "same"],
    );
  });

  it("retries cancelled diagnostics unless the server declines another request", async () => {
    const filePath = path.join(tempDir, "retry.js");
    const uri = C.pathToUri(filePath);
    fs.writeFileSync(filePath, "const value = 1;\n");
    const session = await startSession({
      capabilities: { textDocumentSync: 2, diagnosticProvider: { identifier: "retry" } },
      errorSequencesByIdentifier: {
        "textDocument/diagnostic": {
          retry: [
            { code: -32802, message: "Loading project" },
            null,
            { code: -32802, message: "No retry", data: { retriggerRequest: false } },
          ],
        },
      },
      responses: { "textDocument/diagnostic": { kind: "full", resultId: "first", items: [] } },
    });
    const editor = await lumine.workspace.open(filePath);
    await session.openEditor(editor);
    const document = session.documents.get(uri);
    await until(() => document.diagnosticResultId === "first");
    await session.pullDiagnostics(document);
    const requests = (await receivedMessages(session)).filter(
      ({ method }) => method === "textDocument/diagnostic",
    );
    assert.deepEqual(
      requests.map(({ params }) => params.previousResultId),
      [undefined, undefined, "first"],
    );
  });

  it("retries workspace diagnostics with a fresh token and already accepted partial result IDs", async () => {
    const uri = C.pathToUri(path.join(tempDir, "retry-workspace.js"));
    const session = await startSession({
      capabilities: { diagnosticProvider: { identifier: "retry", workspaceDiagnostics: true } },
      errorSequencesByIdentifier: {
        "workspace/diagnostic": { retry: [{ code: -32802, message: "Loading project" }, null] },
      },
      workspaceDiagnosticPartialsByIdentifier: {
        retry: [
          { items: [{ uri, version: null, kind: "full", resultId: "partial", items: [] }] },
          null,
        ],
      },
      responses: { "workspace/diagnostic": { items: [] } },
    });
    await until(async () => {
      const requests = (await receivedMessages(session)).filter(
        ({ method }) => method === "workspace/diagnostic",
      );
      return requests.length === 2 && !session.workspaceDiagnosticPromise;
    });
    const requests = (await receivedMessages(session)).filter(
      ({ method }) => method === "workspace/diagnostic",
    );
    assert.deepEqual(requests[0].params.previousResultIds, []);
    assert.deepEqual(requests[1].params.previousResultIds, [{ uri, value: "partial" }]);
    assert.notEqual(requests[1].params.partialResultToken, requests[0].params.partialResultToken);
  });

  it("bounds previous workspace diagnostic IDs without evicting accepted results", async () => {
    const session = await startSession({
      responses: { "workspace/diagnostic": { items: [] } },
    });
    session.capabilities.diagnosticProvider = { workspaceDiagnostics: true };
    const ids = session.workspaceDiagnosticState().resultIds;
    for (let index = 0; index < 17_000; index++) {
      const uri = `file:///workspace/${index}.js`;
      ids.set(uri, { uri, value: `report-${index}` });
    }
    await session.pullWorkspaceDiagnostics();
    const request = (await receivedMessages(session)).find(
      ({ method }) => method === "workspace/diagnostic",
    );
    assert.ok(request.params.previousResultIds.length > 16_000);
    assert.ok(request.params.previousResultIds.length < ids.size);
    assert.equal(ids.size, 17_000);
    assert.equal(session.connection.disposed, false);
  });

  it("publishes partial workspace diagnostic reports through the same funnel", async () => {
    const uri = C.pathToUri(path.join(tempDir, "partial-error.js"));
    const diagnostic = {
      range: { start: { line: 1, character: 0 }, end: { line: 1, character: 1 } },
      message: "partial error",
    };
    const session = await startSession({
      capabilities: { diagnosticProvider: { workspaceDiagnostics: true } },
      workspaceDiagnosticPartial: {
        items: [{ uri, version: null, kind: "full", resultId: "partial", items: [diagnostic] }],
      },
      responses: { "workspace/diagnostic": { items: [] } },
    });

    await until(() => manager.diagnosticsFor(session, uri).length === 1);

    assert.deepEqual(manager.diagnosticsFor(session, uri), [diagnostic]);
    assert.deepEqual(session.previousWorkspaceDiagnosticResultIds(), [{ uri, value: "partial" }]);
  });

  it("starts workspace diagnostics from a dynamic diagnostic registration", async () => {
    const uri = C.pathToUri(path.join(tempDir, "dynamic-workspace-error.js"));
    const session = await startSession({
      responses: {
        "workspace/diagnostic": {
          items: [{ uri, version: null, kind: "full", resultId: "dynamic", items: [] }],
        },
      },
    });
    await session.request("test/notify", {
      jsonrpc: "2.0",
      id: 991,
      method: "client/registerCapability",
      params: {
        registrations: [
          {
            id: "dynamic-diagnostics",
            method: "textDocument/diagnostic",
            registerOptions: {
              identifier: "dynamic-workspace",
              workspaceDiagnostics: true,
            },
          },
        ],
      },
    });

    await until(async () =>
      (await receivedMessages(session)).some(
        ({ method, params }) =>
          method === "workspace/diagnostic" && params.identifier === "dynamic-workspace",
      ),
    );
    assert.deepEqual(session.previousWorkspaceDiagnosticResultIds(), [{ uri, value: "dynamic" }]);
  });

  it("uses a dynamic diagnostic identifier and clears its report when the document closes", async () => {
    const filePath = path.join(tempDir, "dynamic-document-error.js");
    const uri = C.pathToUri(filePath);
    fs.writeFileSync(filePath, "bad();\n");
    const diagnostic = {
      range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } },
      message: "bad call",
    };
    const session = await startSession({
      capabilities: { textDocumentSync: 2 },
      responses: {
        "textDocument/diagnostic": { kind: "full", resultId: "dynamic-1", items: [diagnostic] },
      },
    });
    const editor = await lumine.workspace.open(filePath);
    await session.openEditor(editor);
    await session.request("test/notify", {
      jsonrpc: "2.0",
      id: 992,
      method: "client/registerCapability",
      params: {
        registrations: [
          {
            id: "dynamic-document-diagnostics",
            method: "textDocument/diagnostic",
            registerOptions: { identifier: "dynamic-document" },
          },
        ],
      },
    });

    await until(() => manager.diagnosticsFor(session, uri).length === 1);
    const pull = (await receivedMessages(session)).find(
      ({ method, params }) =>
        method === "textDocument/diagnostic" && params.identifier === "dynamic-document",
    );
    assert.notEqual(pull, undefined);

    editor.destroy();
    assert.deepEqual(manager.diagnosticsFor(session, uri), []);
  });

  it("does not reuse diagnostic result ids after a dynamic provider is replaced", async () => {
    const filePath = path.join(tempDir, "dynamic-provider-change.js");
    const uri = C.pathToUri(filePath);
    fs.writeFileSync(filePath, "bad();\n");
    const session = await startSession({
      capabilities: { textDocumentSync: 2 },
      responseSequences: {
        "textDocument/diagnostic": [
          { kind: "full", resultId: "provider-one-result", items: [] },
          { kind: "full", resultId: "provider-two-result", items: [] },
        ],
      },
    });
    const editor = await lumine.workspace.open(filePath);
    await session.openEditor(editor);
    const registration = (id, identifier) => ({
      jsonrpc: "2.0",
      id,
      method: "client/registerCapability",
      params: {
        registrations: [
          {
            id: `diagnostics-${identifier}`,
            method: "textDocument/diagnostic",
            registerOptions: { identifier },
          },
        ],
      },
    });
    await session.request("test/notify", registration(993, "provider-one"));
    await until(() =>
      [...session.documents.values()].some(
        (document) => document.diagnosticResultId === "provider-one-result",
      ),
    );
    session.workspaceDiagnosticResultIds.set("old", { uri: "file:///old", value: "old" });
    const pushed = {
      range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } },
      message: "pushed independently",
    };
    manager.publishDiagnostics(session, { uri, diagnostics: [pushed] });

    await session.request("test/notify", {
      jsonrpc: "2.0",
      id: 994,
      method: "client/unregisterCapability",
      params: {
        unregisterations: [{ id: "diagnostics-provider-one", method: "textDocument/diagnostic" }],
      },
    });
    assert.deepEqual(manager.diagnosticsFor(session, uri), [pushed]);
    await session.request("test/notify", registration(995, "provider-two"));

    await until(async () =>
      (await receivedMessages(session)).some(
        ({ method, params }) =>
          method === "textDocument/diagnostic" && params.identifier === "provider-two",
      ),
    );
    const second = (await receivedMessages(session)).find(
      ({ method, params }) =>
        method === "textDocument/diagnostic" && params.identifier === "provider-two",
    );
    assert.equal(second.params.previousResultId, undefined);
    assert.equal(session.workspaceDiagnosticResultIds.size, 0);
  });

  it("pulls workspace diagnostics when they are enabled in any grammar scope", async () => {
    const adapter = {
      id: "ide-a",
      displayName: "Scoped",
      grammarScopes: ["source.js"],
      resolveServer: async () => null,
    };
    const session = new ServerSession(manager, adapter, tempDir, {});
    session.state = "running";
    session.capabilities = { diagnosticProvider: { workspaceDiagnostics: true } };
    lumine.config.set("ide-a.features.diagnostics", false);
    lumine.config.set("ide-a.features.diagnostics", true, { scopeSelector: ".source.js" });

    assert.equal(session.supportsWorkspaceDiagnostics(), true);
    const selectGrammarAsyncResult = { scopeName: "source.js" };
    mock.method(lumine.grammars, "selectGrammarAsync", async () => selectGrammarAsyncResult);
    assert.equal(await manager.featureEnabledForPath(adapter, "diagnostics", "unopened.js"), true);

    lumine.config.unset("ide-a.features.diagnostics", { scopeSelector: ".source.js" });
    lumine.config.unset("ide-a.features.diagnostics");
  });

  it("keeps document and workspace diagnostic result ids in separate streams", async () => {
    const uri = C.pathToUri(path.join(tempDir, "separate-result-ids.js"));
    const session = createSession();
    session.state = "running";
    session.publishDiagnosticReport(uri, { kind: "full", resultId: "document-1", items: [] });
    assert.deepEqual(session.previousWorkspaceDiagnosticResultIds(), []);

    await session.processWorkspaceDiagnosticItems([
      { uri, version: null, kind: "full", resultId: "workspace-1", items: [] },
    ]);

    assert.deepEqual(session.previousWorkspaceDiagnosticResultIds(), [
      { uri, value: "workspace-1" },
    ]);

    session.workspaceDiagnosticResultIds.clear();
    session.documents.set(C.uriKey(uri), { uri, version: 2, subscriptions: { dispose() {} } });
    await session.processWorkspaceDiagnosticItems([
      { uri, version: 1, kind: "full", resultId: "stale-workspace", items: [] },
    ]);
    assert.deepEqual(session.previousWorkspaceDiagnosticResultIds(), []);
  });

  it("holds one workspace budget across partial batches, providers and unchanged refreshes", async () => {
    const session = createSession();
    session.state = "running";
    manager.adapters.set(session.adapter.id, session.adapter);
    const report = (index, size = DOCUMENT_LIMIT) => ({
      uri: C.pathToUri(path.join(tempDir, `workspace-budget-${index}.js`)),
      kind: "full",
      resultId: `workspace-${index}`,
      items: Array(size).fill({ message: `diagnostic ${index}` }),
    });
    const reports = Array.from({ length: WORKSPACE_LIMIT / DOCUMENT_LIMIT }, (_, index) =>
      report(index),
    );
    const first = reports[0];
    const overflow = report("overflow");
    const entry = (uri) => manager.diagnostics.get(session)?.get(C.uriKey(uri));
    await session.processWorkspaceDiagnosticItems(reports.slice(0, 1));
    await session.processWorkspaceDiagnosticItems(reports.slice(1), "dynamic:other");
    await session.processWorkspaceDiagnosticItems([overflow]);
    assert.equal(session.workspaceDiagnosticItemCount, WORKSPACE_LIMIT);
    assert.deepEqual(entry(overflow.uri).diagnostics, []);
    assert.equal(entry(overflow.uri).omittedCount, DOCUMENT_LIMIT);
    assert.ok(
      session.previousWorkspaceDiagnosticResultIds("static").some((item) =>
        isDeepStrictEqual(item, {
          uri: overflow.uri,
          value: overflow.resultId,
        }),
      ),
    );

    // At capacity, a full replacement can reuse its own slots and free the rest.
    await session.processWorkspaceDiagnosticItems([{ ...first, items: [{ message: "new" }] }]);
    assert.deepEqual(entry(first.uri).diagnostics, [{ message: "new" }]);
    assert.equal(session.workspaceDiagnosticItemCount, WORKSPACE_LIMIT - DOCUMENT_LIMIT + 1);
    const unchanged = { uri: overflow.uri, kind: "unchanged", resultId: "still-overflow" };
    const admitted = entry(overflow.uri);
    await session.processWorkspaceDiagnosticItems([unchanged]);
    await session.processWorkspaceDiagnosticItems([overflow], "static", () => false);
    assert.equal(entry(overflow.uri), admitted);
    assert.ok(
      session.previousWorkspaceDiagnosticResultIds("static").some((item) =>
        isDeepStrictEqual(item, {
          uri: overflow.uri,
          value: unchanged.resultId,
        }),
      ),
    );

    session.clearDiagnosticReportsForUri(first.uri);
    await session.processWorkspaceDiagnosticItems([overflow]);
    assert.equal(entry(overflow.uri).diagnostics.length, DOCUMENT_LIMIT);
    assert.equal(entry(overflow.uri).omittedCount, 0);
    assert.equal(session.workspaceDiagnosticItemCount, WORKSPACE_LIMIT);
    session.resetDiagnosticPullState(["other"]);
    assert.equal(session.workspaceDiagnosticItemCount, DOCUMENT_LIMIT);
    assert.deepEqual(session.previousWorkspaceDiagnosticResultIds(), [
      { uri: overflow.uri, value: overflow.resultId },
    ]);
  });

  it("yields during workspace bursts while preserving ordered result IDs", async () => {
    const session = createSession();
    session.state = "running";
    const reports = Array.from({ length: 10000 }, (_, index) => ({
      uri: C.pathToUri(path.join(tempDir, `workspace-${index}.js`)),
      version: null,
      kind: "full",
      resultId: `result-${index}`,
      items: [],
    }));
    let observedCount;
    const heartbeat = new Promise((resolve) =>
      setImmediate(() => {
        observedCount = session.diagnosticReports.size;
        resolve();
      }),
    );
    const first = session.processWorkspaceDiagnosticItems(reports);
    const next = session.processWorkspaceDiagnosticItems([
      { uri: reports[0].uri, version: null, kind: "unchanged", resultId: "latest" },
    ]);
    await heartbeat;
    assert.ok(observedCount < reports.length);
    await Promise.all([first, next]);
    assert.equal(session.previousWorkspaceDiagnosticResultIds().length, reports.length);
    assert.equal(
      session.workspaceDiagnosticStates.get("static").resultIds.get(C.uriKey(reports[0].uri)).value,
      "latest",
    );
  });

  it("abandons remaining workspace slices after diagnostic teardown", async () => {
    const session = createSession();
    session.state = "running";
    const reports = Array.from({ length: 10000 }, (_, index) => ({
      uri: C.pathToUri(path.join(tempDir, `retired-${index}.js`)),
      kind: "full",
      resultId: `retired-${index}`,
      items: [],
    }));
    const pending = session.processWorkspaceDiagnosticItems(reports);
    session.disposeDiagnosticPullState();
    manager.clearDiagnosticsForSession(session);
    await pending;
    assert.equal(session.diagnosticReports.size, 0);
    assert.deepEqual(session.previousWorkspaceDiagnosticResultIds(), []);
    assert.deepEqual(manager.allDiagnostics(), []);
  });

  it("stores accepted reports before a feature switch cancels a workspace slice", async () => {
    const session = createSession();
    session.state = "running";
    const reports = Array.from({ length: 10000 }, (_, index) => ({
      uri: C.pathToUri(path.join(tempDir, `cancel-switch-${index}.js`)),
      kind: "full",
      resultId: `switch-${index}`,
      items: [{ message: `error-${index}` }],
    }));
    let enabled = true;
    const pending = session.processWorkspaceDiagnosticItems(reports, "static", () => enabled);
    enabled = false;
    await pending;
    const accepted = session.previousWorkspaceDiagnosticResultIds();
    assert.ok(accepted.length > 0);
    assert.ok(accepted.length < reports.length);
    for (const { uri } of accepted) assert.equal(manager.diagnosticsFor(session, uri).length, 1);
    enabled = true;
    await session.processWorkspaceDiagnosticItems(
      accepted.map(({ uri, value }) => ({
        uri,
        kind: "unchanged",
        resultId: value,
      })),
      "static",
      () => enabled,
    );
    assert.deepEqual(manager.diagnosticsFor(session, reports[0].uri), [{ message: "error-0" }]);
  });

  it("does not pull diagnostics while the adapter feature is disabled", async () => {
    const filePath = path.join(tempDir, "quiet.js");
    fs.writeFileSync(filePath, "const fine = true;\n");
    const session = await startSession(
      {
        capabilities: { textDocumentSync: 2, diagnosticProvider: {} },
        responses: {
          "textDocument/diagnostic": { kind: "full", items: [] },
        },
      },
      { features: { diagnostics: false } },
    );
    const editor = await lumine.workspace.open(filePath);
    await session.openEditor(editor);
    await new Promise((resolve) => setTimeout(resolve, 250));

    const received = await receivedMessages(session);
    assert.equal(
      received.some(({ method }) => method === "textDocument/diagnostic"),
      false,
    );
  });

  it("transforms synchronized text and switches incremental servers to full changes", async () => {
    const filePath = path.join(tempDir, "transformed.js");
    fs.writeFileSync(filePath, "visible secret\n");
    const session = await startSession(
      { capabilities: { textDocumentSync: 2 } },
      { transformDocumentText: (text) => text.replaceAll("secret", "hidden") },
    );
    const editor = await lumine.workspace.open(filePath);
    await session.openEditor(editor);
    editor.setText("changed secret\n");
    await session.request("textDocument/completion", {
      textDocument: { uri: C.pathToUri(filePath) },
      position: { line: 0, character: 0 },
    });

    const received = await receivedMessages(session);
    const didOpen = received.find((message) => message.method === "textDocument/didOpen");
    const didChange = received.find((message) => message.method === "textDocument/didChange");
    assert.equal(didOpen.params.textDocument.text, "visible hidden\n");
    assert.deepEqual(didChange.params.contentChanges, [{ text: "changed hidden\n" }]);
  });

  it("waits for grammar settlement before opening a transformed document", async () => {
    const filePath = path.join(tempDir, "waiting.js");
    fs.writeFileSync(filePath, "visible secret\n");
    const session = await startSession(
      { capabilities: { textDocumentSync: 2 } },
      { transformDocumentText: (text) => text.replaceAll("secret", "hidden") },
    );
    const editor = await lumine.workspace.open(filePath);
    let settle;
    const grammar = new Promise((resolve) => (settle = resolve));
    mock.method(editor, "whenGrammarSettled", () => grammar);
    const opening = session.openEditor(editor);

    assert.equal(
      (await receivedMessages(session)).some(({ method }) => method === "textDocument/didOpen"),
      false,
    );
    settle(true);
    await opening;
    const opened = (await receivedMessages(session)).find(
      ({ method }) => method === "textDocument/didOpen",
    );
    assert.equal(opened.params.textDocument.text, "visible hidden\n");
  });

  it("withdraws a failed initial projection and can reopen after grammar recovery", async () => {
    const filePath = path.join(tempDir, "failed-projection.js");
    fs.writeFileSync(filePath, "visible secret\n");
    const session = await startSession(
      { capabilities: { textDocumentSync: 2 } },
      { transformDocumentText: (text) => text.replaceAll("secret", "hidden") },
    );
    const editor = await lumine.workspace.open(filePath);
    mock.method(editor, "whenGrammarSettled", async () => false);
    await session.openEditor(editor);
    const uri = C.pathToUri(filePath);
    const params = { textDocument: { uri }, position: { line: 0, character: 0 } };
    await assert.rejects(session.request("textDocument/completion", params), {
      message: "Language server document is closed",
    });
    assert.equal(
      (await receivedMessages(session)).some(({ method }) => method === "textDocument/didOpen"),
      false,
    );
    assert.equal(session.documents.has(C.uriKey(uri)), false);
    editor.whenGrammarSettled.mock.mockImplementation(async () => true);
    await session.openEditor(editor);
    await session.request("textDocument/completion", params);
    assert.equal(session.documents.has(C.uriKey(uri)), true);
  });

  it("does not query a stale projection after grammar settlement fails during editing", async () => {
    const filePath = path.join(tempDir, "failed-change-projection.js");
    fs.writeFileSync(filePath, "visible secret\n");
    const session = await startSession(
      { capabilities: { textDocumentSync: 2 } },
      { transformDocumentText: (text) => text.replaceAll("secret", "hidden") },
    );
    const editor = await lumine.workspace.open(filePath);
    await session.openEditor(editor);
    mock.method(editor, "whenGrammarSettled", async () => false);
    const uri = C.pathToUri(filePath);
    editor.setText("latest secret\n");
    await assert.rejects(
      session.request("textDocument/completion", {
        textDocument: { uri },
        position: { line: 0, character: 0 },
      }),
      { message: "Language server document is closed" },
    );
    const received = await receivedMessages(session);
    assert.equal(
      received.some(({ method }) => method === "textDocument/didChange"),
      false,
    );
    assert.equal(
      received.some(({ method }) => method === "textDocument/completion"),
      false,
    );
    assert.equal(
      received.some(({ method }) => method === "textDocument/didClose"),
      true,
    );
  });

  it("cancels a waiting request without cancelling the document's shared synchronization", async () => {
    const filePath = path.join(tempDir, "cancelled-projection.js");
    fs.writeFileSync(filePath, "visible secret\n");
    const session = await startSession(
      { capabilities: { textDocumentSync: 2 } },
      { transformDocumentText: (text) => text.replaceAll("secret", "hidden") },
    );
    const editor = await lumine.workspace.open(filePath);
    let settle;
    const grammar = new Promise((resolve) => (settle = resolve));
    mock.method(editor, "whenGrammarSettled", () => grammar);
    const opening = session.openEditor(editor);
    const uri = C.pathToUri(filePath);
    const controller = new AbortController();
    const params = { textDocument: { uri }, position: { line: 0, character: 0 } };
    const request = session.request("textDocument/completion", params, {
      signal: controller.signal,
    });
    const rejected = assert.rejects(request);
    controller.abort();
    await rejected;
    assert.equal(session.documents.get(C.uriKey(uri)).syncAbortController.signal.aborted, false);
    assert.equal(
      (await receivedMessages(session)).some(({ method }) => method === "textDocument/completion"),
      false,
    );
    settle(true);
    await opening;
    await session.request("textDocument/completion", params);
    assert.equal(
      (await receivedMessages(session)).filter(({ method }) => method === "textDocument/completion")
        .length,
      1,
    );
  });

  it("combines edits during parsing and synchronizes them before a document request", async () => {
    const filePath = path.join(tempDir, "queued.js");
    fs.writeFileSync(filePath, "visible secret\n");
    const session = await startSession(
      { capabilities: { textDocumentSync: 2 }, responses: { "textDocument/completion": [] } },
      { transformDocumentText: (text) => text.replaceAll("secret", "hidden") },
    );
    const editor = await lumine.workspace.open(filePath);
    await session.openEditor(editor);
    let settle;
    const grammar = new Promise((resolve) => (settle = resolve));
    mock.method(editor, "whenGrammarSettled", () => grammar);
    editor.setText("first secret\n");
    editor.setText("latest secret\n");
    const completion = session.request("textDocument/completion", {
      textDocument: { uri: C.pathToUri(filePath) },
      position: { line: 0, character: 0 },
    });
    const before = await receivedMessages(session);
    assert.equal(
      before.some(({ method }) => method === "textDocument/didChange"),
      false,
    );
    assert.equal(
      before.some(({ method }) => method === "textDocument/completion"),
      false,
    );
    settle(true);
    await completion;

    const received = await receivedMessages(session);
    const changes = received.filter(({ method }) => method === "textDocument/didChange");
    assert.equal(changes.length, 1);
    assert.equal(changes[0].params.textDocument.version, 3);
    assert.deepEqual(changes[0].params.contentChanges, [{ text: "latest hidden\n" }]);
    const methods = received.map(({ method }) => method);
    assert.ok(
      methods.indexOf("textDocument/didChange") < methods.indexOf("textDocument/completion"),
    );
  });

  it("abandons a queued projection and request when its document closes", async () => {
    const filePath = path.join(tempDir, "closed-projection.js");
    fs.writeFileSync(filePath, "visible secret\n");
    const session = await startSession(
      { capabilities: { textDocumentSync: 2 } },
      { transformDocumentText: (text) => text.replaceAll("secret", "hidden") },
    );
    const editor = await lumine.workspace.open(filePath);
    await session.openEditor(editor);
    let settle;
    const grammar = new Promise((resolve) => (settle = resolve));
    mock.method(editor, "whenGrammarSettled", () => grammar);
    editor.setText("latest secret\n");
    const completion = session.request("textDocument/completion", {
      textDocument: { uri: C.pathToUri(filePath) },
      position: { line: 0, character: 0 },
    });
    const uri = C.pathToUri(filePath);
    const synchronization = session.documents.get(C.uriKey(uri)).syncPromise;
    session.closeDocument(uri);
    settle(true);
    await synchronization;
    await assert.rejects(completion, { message: "Language server document is closed" });

    const received = await receivedMessages(session);
    assert.equal(
      received.some(({ method }) => method === "textDocument/didChange"),
      false,
    );
    assert.equal(
      received.some(({ method }) => method === "textDocument/completion"),
      false,
    );
    assert.equal(
      received.some(({ method }) => method === "textDocument/didClose"),
      true,
    );
  });

  it("does not wait for a grammar when the adapter synchronizes unchanged text", async () => {
    const filePath = path.join(tempDir, "plain.js");
    fs.writeFileSync(filePath, "plain\n");
    const session = await startSession({ capabilities: { textDocumentSync: 2 } });
    const editor = await lumine.workspace.open(filePath);
    const whenGrammarSettledResult = new Promise(() => {});
    mock.method(editor, "whenGrammarSettled", () => whenGrammarSettledResult);
    await session.openEditor(editor);
    editor.setText("changed\n");
    assert.equal(editor.whenGrammarSettled.mock.callCount(), 0);
    assert.equal(
      (await receivedMessages(session)).some(({ method }) => method === "textDocument/didChange"),
      true,
    );
  });

  it("restores transformed text before applying a server workspace edit", async () => {
    const filePath = path.join(tempDir, "restored.js");
    fs.writeFileSync(filePath, "original\n");
    const session = await startSession(
      {},
      { restoreDocumentText: (text) => text.replaceAll("hidden", "secret") },
    );
    const editor = await lumine.workspace.open(filePath);
    await manager.applyWorkspaceEdit(
      {
        changes: {
          [require("url").pathToFileURL(filePath).href]: [
            {
              range: {
                start: { line: 0, character: 0 },
                end: { line: 0, character: 8 },
              },
              newText: "hidden",
            },
          ],
        },
      },
      "Restore transformed text",
      session,
    );
    assert.equal(editor.getText(), "secret\n");
  });

  it("refuses a versioned workspace edit after the document changes", async () => {
    const filePath = path.join(tempDir, "stale-edit.js");
    fs.writeFileSync(filePath, "current\n");
    const editor = await lumine.workspace.open(filePath);
    const uri = C.pathToUri(filePath);
    const session = { documents: new Map([[C.uriKey(uri), { editor, uri, version: 2 }]]) };

    const applied = await manager.applyWorkspaceEdit(
      {
        documentChanges: [
          {
            textDocument: { uri, version: 1 },
            edits: [
              {
                range: {
                  start: { line: 0, character: 0 },
                  end: { line: 0, character: 7 },
                },
                newText: "stale",
              },
            ],
          },
        ],
      },
      "Stale edit",
      session,
    );

    assert.equal(applied, false);
    assert.equal(editor.getText(), "current\n");
  });

  it("preflights every workspace edit before applying the first one", async () => {
    const firstPath = path.join(tempDir, "first-edit.js");
    const stalePath = path.join(tempDir, "second-stale.js");
    fs.writeFileSync(firstPath, "first\n");
    fs.writeFileSync(stalePath, "second\n");
    const first = await lumine.workspace.open(firstPath);
    const stale = await lumine.workspace.open(stalePath);
    const firstUri = C.pathToUri(firstPath);
    const staleUri = C.pathToUri(stalePath);
    const session = {
      documents: new Map([
        [C.uriKey(firstUri), { editor: first, uri: firstUri, version: 1 }],
        [C.uriKey(staleUri), { editor: stale, uri: staleUri, version: 2 }],
      ]),
    };

    const applied = await manager.applyWorkspaceEdit(
      {
        documentChanges: [
          {
            textDocument: { uri: firstUri, version: 1 },
            edits: [
              {
                range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } },
                newText: "changed",
              },
            ],
          },
          {
            textDocument: { uri: staleUri, version: 1 },
            edits: [
              {
                range: { start: { line: 0, character: 0 }, end: { line: 0, character: 6 } },
                newText: "stale",
              },
            ],
          },
        ],
      },
      "Atomic preflight",
      session,
    );

    assert.equal(applied, false);
    assert.equal(first.getText(), "first\n");
    assert.equal(stale.getText(), "second\n");
  });

  it("reports a workspace edit as failed when its target cannot be resolved", async () => {
    const result = await manager.applyWorkspaceEditDetailed({
      changes: {
        "untitled:missing": [
          {
            range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
            newText: "lost",
          },
        ],
      },
    });
    assert.equal(result.applied, false);
  });

  it("omits failedChange for the unordered changes-map form", async () => {
    const result = await manager.applyWorkspaceEditDetailed({
      changes: {
        "untitled:missing": [
          {
            range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
            newText: "lost",
          },
        ],
      },
    });
    assert.equal(result.applied, false);
    assert.ok(result.failureReason.includes("Cannot resolve workspace edit target"));
    assert.equal(result.failedChange, undefined);
  });

  it("rejects a mixed edit before touching text when the file executor is unavailable", async () => {
    const filePath = path.join(tempDir, "untouched.js");
    fs.writeFileSync(filePath, "original\n");
    const editor = await lumine.workspace.open(filePath);
    const uri = C.pathToUri(filePath);
    const created = C.pathToUri(path.join(tempDir, "created.js"));

    const result = await manager.applyWorkspaceEditDetailed({
      documentChanges: [
        {
          textDocument: { uri, version: null },
          edits: [
            {
              range: { start: { line: 0, character: 0 }, end: { line: 0, character: 8 } },
              newText: "changed",
            },
          ],
        },
        { kind: "create", uri: created },
      ],
    });

    assert.deepEqual(result, {
      applied: false,
      failureReason: "File operation service is unavailable.",
      failedChange: 1,
    });
    assert.equal(editor.getText(), "original\n");
    assert.equal(fs.existsSync(C.uriToPath(created)), false);
  });

  it("maps a file preflight failure back to the original documentChanges index", async () => {
    const result2 = {
      status: "failed",
      failedOperation: 1,
      reason: "second resource failed",
    };
    manager.setFileOperationsExecutor({
      prepare: mock.fn(async () => result2),
    });
    const textPath = path.join(tempDir, "index-map.js");
    fs.writeFileSync(textPath, "text\n");

    const result = await manager.applyWorkspaceEditDetailed({
      documentChanges: [
        { kind: "create", uri: C.pathToUri(path.join(tempDir, "first.js")) },
        {
          textDocument: { uri: C.pathToUri(textPath), version: null },
          edits: [],
        },
        { kind: "delete", uri: C.pathToUri(path.join(tempDir, "missing.js")) },
      ],
    });

    assert.deepEqual(result, {
      applied: false,
      failureReason: "second resource failed",
      failedChange: 2,
    });
  });

  it("disposes a file plan whose opaque description is invalid", async () => {
    const dispose = mock.fn();
    const result2 = {
      status: "ready",
      plan: {
        describe: () => [null],
        executeNext: mock.fn(),
        dispose,
      },
    };
    manager.setFileOperationsExecutor({
      prepare: mock.fn(async () => result2),
    });

    const result = await manager.applyWorkspaceEditDetailed({
      documentChanges: [
        { kind: "create", uri: C.pathToUri(path.join(tempDir, "invalid-plan.txt")) },
      ],
    });

    assert.deepEqual(result, {
      applied: false,
      failureReason: "File operation service returned an invalid plan description.",
      failedChange: 0,
    });
    assert.notEqual(dispose.mock.callCount(), 0);
  });

  it("reports an earlier invalid text change before a later resource failure", async () => {
    const result2 = {
      status: "failed",
      failedOperation: 0,
      reason: "later resource failed",
    };
    const prepare = mock.fn(async () => result2);
    manager.setFileOperationsExecutor({ prepare });

    const result = await manager.applyWorkspaceEditDetailed({
      documentChanges: [
        { textDocument: { uri: C.pathToUri(path.join(tempDir, "invalid.txt")) } },
        { kind: "delete", uri: C.pathToUri(path.join(tempDir, "missing.txt")) },
      ],
    });

    assert.deepEqual(result, {
      applied: false,
      failureReason: "Invalid TextDocumentEdit",
      failedChange: 0,
    });
    assert.notEqual(prepare.mock.callCount(), 0);
  });

  it("reports an earlier missing text path before a later resource failure", async () => {
    const missingText = path.join(tempDir, "missing-before-resource.txt");
    const result3 = {
      status: "failed",
      failedOperation: 0,
      reason: "later resource failed",
    };
    const result2 = [{ path: missingText, status: "missing" }];
    manager.setFileOperationsExecutor({
      inspect: mock.fn(async () => result2),
      prepare: mock.fn(async () => result3),
    });

    const result = await manager.applyWorkspaceEditDetailed({
      documentChanges: [
        { textDocument: { uri: C.pathToUri(missingText), version: null }, edits: [] },
        { kind: "delete", uri: C.pathToUri(path.join(tempDir, "also-missing.txt")) },
      ],
    });

    assert.ok(result.failureReason.includes("does not exist"));
    assert.equal(result.failedChange, 0);
  });

  it("reports an earlier stale text change before a later resource failure", async () => {
    const filePath = path.join(tempDir, "already-stale.txt");
    fs.writeFileSync(filePath, "stale");
    const editor = await lumine.workspace.open(filePath);
    const uri = C.pathToUri(filePath);
    const document = { editor, uri, version: 2 };
    const session = { documents: new Map([[C.uriKey(uri), document]]) };
    const result2 = {
      status: "failed",
      failedOperation: 0,
      reason: "later resource failed",
    };
    const prepare = mock.fn(async () => result2);
    manager.setFileOperationsExecutor({ prepare });

    const result = await manager.applyWorkspaceEditDetailed(
      {
        documentChanges: [
          { textDocument: { uri, version: 1 }, edits: [] },
          { kind: "delete", uri: C.pathToUri(path.join(tempDir, "missing.txt")) },
        ],
      },
      undefined,
      session,
    );

    assert.deepEqual(result, {
      applied: false,
      failureReason: `Refusing a stale workspace edit for '${uri}': document version changed`,
      failedChange: 0,
    });
    assert.notEqual(prepare.mock.callCount(), 0);
  });

  it("prevalidates stale text untouched by an earlier resource operation", async () => {
    const filePath = path.join(tempDir, "unrelated-stale.txt");
    fs.writeFileSync(filePath, "stale");
    const editor = await lumine.workspace.open(filePath);
    const uri = C.pathToUri(filePath);
    const document = { editor, uri, version: 2 };
    const session = { documents: new Map([[C.uriKey(uri), document]]) };
    const result2 = {
      status: "failed",
      failedOperation: 1,
      reason: "last resource failed",
    };
    manager.setFileOperationsExecutor({
      prepare: mock.fn(async () => result2),
    });

    const result = await manager.applyWorkspaceEditDetailed(
      {
        documentChanges: [
          { kind: "create", uri: C.pathToUri(path.join(tempDir, "created-first.txt")) },
          { textDocument: { uri, version: 1 }, edits: [] },
          { kind: "delete", uri: C.pathToUri(path.join(tempDir, "missing-last.txt")) },
        ],
      },
      undefined,
      session,
    );

    assert.ok(result.failureReason.includes("stale workspace edit"));
    assert.equal(result.failedChange, 1);
  });

  it("stops a prepared edit if the file operation service disappears", async () => {
    installFileOperationsExecutor();
    const source = path.join(tempDir, "service-source.js");
    const target = path.join(tempDir, "service-target.js");
    fs.writeFileSync(source, "source\n");
    mock.method(lumine.window, "confirm", async () => {
      manager.setFileOperationsExecutor(null);
      return 0;
    });

    const result = await manager.applyWorkspaceEditDetailed({
      documentChanges: [
        { kind: "rename", oldUri: C.pathToUri(source), newUri: C.pathToUri(target) },
      ],
    });

    assert.deepEqual(result, {
      applied: false,
      failureReason: "File operation service became unavailable.",
      failedChange: 0,
    });
    assert.equal(fs.existsSync(source), true);
    assert.equal(fs.existsSync(target), false);
  });

  it("rechecks a versioned text step after an awaited file operation", async () => {
    let releaseExecution;
    let markExecuting;
    const executing = new Promise((resolve) => (markExecuting = resolve));
    const gate = new Promise((resolve) => (releaseExecution = resolve));
    const plan = {
      describe: () => [{ status: "apply" }],
      executeNext: mock.fn(async () => {
        markExecuting();
        await gate;
        return { status: "skipped", effects: [] };
      }),
      dispose: mock.fn(),
    };
    const result = { status: "ready", plan };
    manager.setFileOperationsExecutor({
      inspect: inspectFileOperationPaths,
      prepare: mock.fn(async () => result),
    });
    const filePath = path.join(tempDir, "version-during-resource.js");
    fs.writeFileSync(filePath, "current\n");
    const editor = await lumine.workspace.open(filePath);
    const uri = C.pathToUri(filePath);
    const document = { editor, uri, version: 1 };
    const session = { documents: new Map([[C.uriKey(uri), document]]) };

    const applying = manager.applyWorkspaceEditDetailed(
      {
        documentChanges: [
          { kind: "create", uri: C.pathToUri(path.join(tempDir, "unrelated.js")) },
          {
            textDocument: { uri, version: 1 },
            edits: [
              {
                range: { start: { line: 0, character: 0 }, end: { line: 0, character: 7 } },
                newText: "stale",
              },
            ],
          },
        ],
      },
      undefined,
      session,
    );
    await executing;
    document.version = 2;
    releaseExecution();

    assert.deepEqual(await applying, {
      applied: false,
      failureReason: `Refusing a stale workspace edit for '${uri}': document version changed`,
      failedChange: 1,
    });
    assert.equal(editor.getText(), "current\n");
    assert.notEqual(plan.dispose.mock.callCount(), 0);
  });

  it("reports the stale documentChanges index after confirmation", async () => {
    installFileOperationsExecutor();
    const filePath = path.join(tempDir, "version-during-confirm.js");
    const renamedPath = path.join(tempDir, "renamed-during-confirm.js");
    fs.writeFileSync(filePath, "current\n");
    const editor = await lumine.workspace.open(filePath);
    const uri = C.pathToUri(filePath);
    const document = { editor, uri, version: 1 };
    const session = { documents: new Map([[C.uriKey(uri), document]]) };
    mock.method(lumine.window, "confirm", async () => {
      document.version = 2;
      return 0;
    });

    const result = await manager.applyWorkspaceEditDetailed(
      {
        documentChanges: [
          {
            textDocument: { uri, version: 1 },
            edits: [],
          },
          { kind: "rename", oldUri: uri, newUri: C.pathToUri(renamedPath) },
        ],
      },
      undefined,
      session,
    );

    assert.deepEqual(result, {
      applied: false,
      failureReason: "A document changed while the workspace edit was waiting.",
      failedChange: 0,
    });
    assert.equal(fs.existsSync(filePath), true);
    assert.equal(fs.existsSync(renamedPath), false);
  });

  it("detects an edit while the renamed buffer watcher is stabilizing", async () => {
    installFileOperationsExecutor();
    const source = path.join(tempDir, "watch-gate-source.txt");
    const target = path.join(tempDir, "watch-gate-target.txt");
    fs.writeFileSync(source, "before");
    const editor = await lumine.workspace.open(source);
    manager.watchEditor(editor);
    const sourceUri = C.pathToUri(source);
    const targetUri = C.pathToUri(target);
    const document = { editor, uri: sourceUri, version: 1 };
    const session = { documents: new Map([[C.uriKey(sourceUri), document]]) };
    let enterGate;
    let releaseGate;
    const gateEntered = new Promise((resolve) => (enterGate = resolve));
    const gate = new Promise((resolve) => (releaseGate = resolve));
    mock.method(editor.getBuffer(), "getFileWatchStartPromise", () => {
      enterGate();
      return gate;
    });
    mock.method(lumine.window, "confirm", async () => 0);

    const applying = manager.applyWorkspaceEditDetailed(
      {
        documentChanges: [
          { kind: "rename", oldUri: sourceUri, newUri: targetUri },
          {
            textDocument: { uri: targetUri, version: 1 },
            edits: [
              {
                range: { start: { line: 0, character: 0 }, end: { line: 0, character: 6 } },
                newText: "server",
              },
            ],
          },
        ],
      },
      undefined,
      session,
    );
    await gateEntered;
    editor.setText("user");
    releaseGate();

    assert.deepEqual(await applying, {
      applied: false,
      failureReason: `Refusing a stale workspace edit for '${targetUri}': document version changed`,
      failedChange: 1,
    });
    assert.equal(editor.getText(), "user");
    assert.equal(editor.getPath(), target);
  });

  it("publishes durable executor effects to every interested session", async () => {
    const source = path.join(tempDir, "effect-source.js");
    const target = path.join(tempDir, "effect-target.js");
    const cleanup = path.join(tempDir, ".effect-recovery");
    const result = {
      status: "applied",
      effects: [{ kind: "rename", oldPath: source, newPath: target, isDirectory: false }],
      cleanupPaths: [cleanup],
    };
    const plan = {
      describe: () => [{ status: "apply" }],
      executeNext: mock.fn(async () => result),
      dispose() {},
    };
    const result2 = { status: "ready", plan };
    manager.setFileOperationsExecutor({
      inspect: inspectFileOperationPaths,
      prepare: mock.fn(async () => result2),
    });
    const didRename = mock.method(manager.fileOperations, "didRenameFiles", () => {});
    const warning = mock.method(lumine.notifications, "addWarning", () => {});
    const session = { documents: new Map() };
    mock.method(lumine.window, "confirm", async () => 0);

    assert.equal(
      await manager.applyWorkspaceEdit(
        {
          documentChanges: [
            { kind: "rename", oldUri: C.pathToUri(source), newUri: C.pathToUri(target) },
          ],
        },
        undefined,
        session,
      ),
      true,
    );
    assert.ok(
      didRename.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, [
          {
            files: [{ oldPath: source, newPath: target, isDirectory: false }],
          },
        ]),
      ),
    );
    assert.ok(
      warning.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, [
          "A file operation left recovery paths",
          {
            detail: cleanup,
            dismissable: true,
          },
        ]),
      ),
    );
  });

  it("publishes lifecycle effects once and gates private watcher events", async () => {
    const source = path.join(tempDir, "lifecycle-source.txt");
    const target = path.join(tempDir, "lifecycle-target.txt");
    const internal = path.join(tempDir, ".lifecycle-target.txt.lumine-copy-1-test");
    const external = path.join(tempDir, "external.txt");
    fs.writeFileSync(source, "source");
    let willListener;
    let didListener;
    const executor = {
      onWillExecuteStep(listener) {
        willListener = listener;
        return { dispose: () => (willListener = null) };
      },
      onDidExecuteStep(listener) {
        didListener = listener;
        return { dispose: () => (didListener = null) };
      },
      async prepare(operations) {
        const plan = {
          describe: () => [{ status: "apply" }],
          async executeNext() {
            const lifecycle = { id: 1, operationIndex: 0, operation: operations[0] };
            willListener(lifecycle);
            fs.renameSync(source, target);
            manager.fileOperations.routeEvents([
              { action: "created", path: internal },
              { action: "deleted", path: source },
              { action: "updated", path: external },
            ]);
            const result = {
              status: "applied",
              effects: [{ kind: "rename", oldPath: source, newPath: target, isDirectory: false }],
            };
            await didListener({
              ...lifecycle,
              result,
              eventTrace: {
                internalRoots: [{ path: internal, recursive: false }],
                coveredRoots: [
                  { path: source, recursive: false },
                  { path: target, recursive: false },
                ],
              },
            });
            return result;
          },
          dispose() {},
        };
        return { status: "ready", plan };
      },
    };
    manager.setFileOperationsExecutor(executor);
    const publish = mock.method(manager.fileOperations, "publishEffects");
    const watched = mock.method(manager.fileOperations, "notifyWatchedFiles");
    const deliver = mock.method(manager.fileOperations, "deliverEvents");
    mock.method(lumine.window, "confirm", async () => 0);

    assert.equal(
      await manager.applyWorkspaceEdit({
        documentChanges: [
          { kind: "rename", oldUri: C.pathToUri(source), newUri: C.pathToUri(target) },
        ],
      }),
      true,
    );
    assert.equal(publish.mock.callCount(), 1);
    assert.ok(
      publish.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, [
          [{ kind: "rename", oldPath: source, newPath: target, isDirectory: false }],
          { suppressProjectEvents: false },
        ]),
      ),
    );
    assert.deepEqual(watched.mock.calls[0].arguments[0], [
      { action: "deleted", path: source },
      { action: "created", path: target },
    ]);
    assert.deepEqual(
      deliver.mock.calls.map((call) => call.arguments),
      [[[{ action: "updated", path: external }]]],
    );

    manager.fileOperations.routeEvents([{ action: "created", path: internal }]);
    assert.equal(deliver.mock.callCount(), 1);
  });

  it("returns a lifecycle coordination failure after a durable step", async () => {
    let willListener;
    let didListener;
    const target = path.join(tempDir, "lifecycle-error.txt");
    const executor = {
      onWillExecuteStep(listener) {
        willListener = listener;
        return { dispose() {} };
      },
      onDidExecuteStep(listener) {
        didListener = listener;
        return { dispose() {} };
      },
      async prepare(operations) {
        return {
          status: "ready",
          plan: {
            describe: () => [{ status: "apply" }],
            async executeNext() {
              const lifecycle = { id: 9, operationIndex: 0, operation: operations[0] };
              const result = {
                status: "applied",
                effects: [{ kind: "create", path: target, isDirectory: false }],
              };
              willListener(lifecycle);
              await didListener({
                ...lifecycle,
                result,
                eventTrace: { internalRoots: [], coveredRoots: [{ path: target }] },
              });
              return result;
            },
            dispose() {},
          },
        };
      },
    };
    manager.setFileOperationsExecutor(executor);
    mock.method(manager.workspaceDocuments, "pathsAfterEffects", () => {
      throw new Error("retarget failed");
    });

    const result = await manager.applyWorkspaceEditDetailed({
      documentChanges: [{ kind: "create", uri: C.pathToUri(target) }],
    });

    assert.deepEqual(result, {
      applied: false,
      failureReason: "retarget failed",
      failedChange: 0,
    });
  });

  it("finishes an active lifecycle gate after its service is removed", async () => {
    const source = path.join(tempDir, "removed-service-source.txt");
    const target = path.join(tempDir, "removed-service-target.txt");
    const internal = path.join(tempDir, ".removed-service.lumine-move-1-test");
    fs.writeFileSync(source, "source");
    let willListener;
    let didListener;
    const executor = {
      onWillExecuteStep(listener) {
        willListener = listener;
        return { dispose: () => (willListener = null) };
      },
      onDidExecuteStep(listener) {
        didListener = listener;
        return { dispose: () => (didListener = null) };
      },
      async prepare(operations) {
        return {
          status: "ready",
          plan: {
            describe: () => [{ status: "apply" }],
            async executeNext() {
              const lifecycle = { id: 21, operationIndex: 0, operation: operations[0] };
              willListener(lifecycle);
              manager.fileOperations.routeEvents([{ action: "created", path: internal }]);
              manager.setFileOperationsExecutor(null);
              fs.renameSync(source, target);
              fs.writeFileSync(internal, "recovery");
              const result = {
                status: "applied",
                effects: [{ kind: "rename", oldPath: source, newPath: target, isDirectory: false }],
                cleanupPaths: [internal],
              };
              await didListener({
                ...lifecycle,
                result,
                eventTrace: {
                  internalRoots: [{ path: internal, recursive: false }],
                  coveredRoots: [
                    { path: source, recursive: false },
                    { path: target, recursive: false },
                  ],
                },
              });
              return result;
            },
            dispose() {},
          },
        };
      },
    };
    manager.setFileOperationsExecutor(executor);
    const publish = mock.method(manager.fileOperations, "publishEffects");
    const deliver = mock.method(manager.fileOperations, "deliverEvents");
    mock.method(lumine.window, "confirm", async () => 0);

    const result = await manager.applyWorkspaceEditDetailed({
      documentChanges: [
        { kind: "rename", oldUri: C.pathToUri(source), newUri: C.pathToUri(target) },
      ],
    });

    assert.deepEqual(result, {
      applied: false,
      failureReason: `File operation service became unavailable.\n\nRecovery paths:\n${internal}`,
      failedChange: 0,
    });
    assert.equal(publish.mock.callCount(), 1);
    assert.equal(deliver.mock.callCount(), 0);
    assert.equal(fs.existsSync(source), false);
    assert.equal(fs.readFileSync(target, "utf8"), "source");
  });

  it("applies covered roots only to each gate's own event window", async () => {
    const first = path.join(tempDir, "first-gate");
    const second = path.join(tempDir, "second-gate");
    const child = path.join(first, "child.ts");
    const deliver = mock.method(manager.fileOperations, "deliverEvents");
    manager.fileOperations.beginGate({
      id: "first",
      operation: { kind: "create", path: first },
    });
    manager.fileOperations.beginGate({
      id: "second",
      operation: { kind: "create", path: second },
    });
    manager.fileOperations.routeEvents([
      { action: "created", path: first },
      { action: "updated", path: child },
    ]);

    await manager.fileOperations.finishGate({
      id: "first",
      result: { status: "applied", effects: [{ kind: "create", path: first }] },
      eventTrace: { internalRoots: [], coveredRoots: [{ path: first, recursive: true }] },
    });
    manager.fileOperations.routeEvents([{ action: "created", path: first }]);
    await manager.fileOperations.finishGate({
      id: "second",
      result: { status: "skipped", effects: [] },
      eventTrace: { internalRoots: [], coveredRoots: [{ path: second, recursive: true }] },
    });

    assert.deepEqual(
      deliver.mock.calls.map((call) => call.arguments),
      [
        [
          [
            { action: "updated", path: child },
            { action: "created", path: first },
          ],
        ],
      ],
    );
  });

  it("honors overwrite and ignore options for workspace file operations", async () => {
    const executor = installFileOperationsExecutor();
    const confirm = mock.method(lumine.window, "confirm", async () => 0);
    const created = path.join(tempDir, "created.txt");
    fs.writeFileSync(created, "old");
    assert.equal(
      await manager.applyWorkspaceEdit({
        documentChanges: [
          {
            kind: "create",
            uri: C.pathToUri(created),
            options: { overwrite: true, ignoreIfExists: true },
          },
        ],
      }),
      true,
    );
    assert.equal(fs.readFileSync(created, "utf8"), "");

    const source = path.join(tempDir, "source.txt");
    const target = path.join(tempDir, "target.txt");
    fs.writeFileSync(source, "source");
    fs.writeFileSync(target, "target");
    assert.equal(
      await manager.applyWorkspaceEdit({
        documentChanges: [
          {
            kind: "rename",
            oldUri: C.pathToUri(source),
            newUri: C.pathToUri(target),
            options: { overwrite: true, ignoreIfExists: true },
          },
        ],
      }),
      true,
    );
    assert.equal(fs.existsSync(source), false);
    assert.equal(fs.readFileSync(target, "utf8"), "source");

    const ignored = path.join(tempDir, "ignored.txt");
    fs.writeFileSync(ignored, "ignored");
    assert.equal(
      await manager.applyWorkspaceEdit({
        documentChanges: [
          {
            kind: "rename",
            oldUri: C.pathToUri(target),
            newUri: C.pathToUri(ignored),
            options: { ignoreIfExists: true },
          },
        ],
      }),
      true,
    );
    assert.equal(fs.readFileSync(target, "utf8"), "source");
    assert.equal(fs.readFileSync(ignored, "utf8"), "ignored");
    assert.equal(confirm.mock.callCount(), 2);
    assert.ok(confirm.mock.calls[0].arguments[0].detail.includes(created));
    assert.deepEqual(
      executor.prepare.mock.calls
        .map((call) => call.arguments)
        .flatMap(([operations]) => operations),
      [
        {
          kind: "create",
          path: created,
          options: { overwrite: true, ignoreIfExists: true },
        },
        {
          kind: "rename",
          oldPath: source,
          newPath: target,
          options: { overwrite: true, ignoreIfExists: true },
        },
        {
          kind: "rename",
          oldPath: target,
          newPath: ignored,
          options: { ignoreIfExists: true },
        },
      ],
    );
  });

  it("deletes an empty directory without requiring recursive deletion", async () => {
    installFileOperationsExecutor();
    const directory = path.join(tempDir, "empty-directory");
    fs.mkdirSync(directory);
    mock.method(lumine.window, "confirm", async () => 0);

    const result = await manager.applyWorkspaceEditDetailed({
      documentChanges: [{ kind: "delete", uri: C.pathToUri(directory) }],
    });

    assert.deepEqual(result, { applied: true });
    assert.equal(fs.existsSync(directory), false);
  });

  it("applies text edits after creating their target", async () => {
    installFileOperationsExecutor();
    const filePath = path.join(tempDir, "created-and-edited.txt");
    const uri = C.pathToUri(filePath);
    const applied = await manager.applyWorkspaceEdit({
      documentChanges: [
        { kind: "create", uri },
        {
          textDocument: { uri, version: null },
          edits: [
            {
              range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
              newText: "created",
            },
          ],
        },
      ],
    });
    const editor = lumine.workspace.getTextEditors().find((item) => item.getPath() === filePath);
    assert.equal(applied, true);
    assert.equal(editor.getText(), "created");
  });

  it("rejects text for a missing target before a later create", async () => {
    const executor = installFileOperationsExecutor();
    const filePath = path.join(tempDir, "edited-before-create.txt");
    const uri = C.pathToUri(filePath);

    const result = await manager.applyWorkspaceEditDetailed({
      documentChanges: [
        {
          textDocument: { uri, version: null },
          edits: [
            {
              range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
              newText: "must not be staged",
            },
          ],
        },
        { kind: "create", uri },
      ],
    });

    assert.equal(result.applied, false);
    assert.ok(result.failureReason.includes("does not exist"));
    assert.equal(result.failedChange, 0);
    assert.equal(executor.plans[0].executeNext.mock.callCount(), 0);
    assert.equal(fs.existsSync(filePath), false);
    assert.equal(
      lumine.workspace.getTextEditors().some((editor) => editor.getPath() === filePath),
      false,
    );
  });

  it("opens a rename target only after the source has moved", async () => {
    installFileOperationsExecutor();
    const source = path.join(tempDir, "rename-source.txt");
    const target = path.join(tempDir, "rename-target.txt");
    fs.writeFileSync(source, "source text");
    const targetUri = C.pathToUri(target);
    mock.method(lumine.window, "confirm", async () => 0);
    const applied = await manager.applyWorkspaceEdit({
      documentChanges: [
        { kind: "rename", oldUri: C.pathToUri(source), newUri: targetUri },
        {
          textDocument: { uri: targetUri, version: null },
          edits: [
            {
              range: { start: { line: 0, character: 0 }, end: { line: 0, character: 6 } },
              newText: "updated",
            },
          ],
        },
      ],
    });
    const editor = lumine.workspace.getTextEditors().find((item) => item.getPath() === target);
    assert.equal(applied, true);
    assert.equal(editor.getText(), "updated text");
  });

  it("retargets an open buffer after the executor renames its file", async () => {
    installFileOperationsExecutor();
    const source = path.join(tempDir, "open-source.txt");
    const target = path.join(tempDir, "open-target.txt");
    fs.writeFileSync(source, "open text");
    const editor = await lumine.workspace.open(source);
    mock.method(lumine.window, "confirm", async () => 0);

    assert.equal(
      await manager.applyWorkspaceEdit({
        documentChanges: [
          { kind: "rename", oldUri: C.pathToUri(source), newUri: C.pathToUri(target) },
        ],
      }),
      true,
    );
    assert.equal(editor.getPath(), target);
    assert.deepEqual(
      lumine.workspace.getTextEditors().filter((item) => item.getPath() === target),
      [editor],
    );
  });

  it("interleaves prepared resource steps with text edits in documentChanges order", async () => {
    const executor = installFileOperationsExecutor();
    const created = path.join(tempDir, "ordered-created.txt");
    const renamed = path.join(tempDir, "ordered-renamed.txt");
    const createdUri = C.pathToUri(created);
    const renamedUri = C.pathToUri(renamed);
    mock.method(lumine.window, "confirm", async () => 0);

    const applied = await manager.applyWorkspaceEdit({
      documentChanges: [
        { kind: "create", uri: createdUri },
        {
          textDocument: { uri: createdUri, version: null },
          edits: [
            {
              range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
              newText: "one",
            },
          ],
        },
        { kind: "rename", oldUri: createdUri, newUri: renamedUri },
        {
          textDocument: { uri: renamedUri, version: null },
          edits: [
            {
              range: { start: { line: 0, character: 3 }, end: { line: 0, character: 3 } },
              newText: " two",
            },
          ],
        },
      ],
    });

    const editor = lumine.workspace.getTextEditors().find((item) => item.getPath() === renamed);
    assert.equal(applied, true);
    assert.equal(editor.getText(), "one two");
    assert.deepEqual(
      executor.prepare.mock.calls.at(-1).arguments[0].map(({ kind }) => kind),
      ["create", "rename"],
    );
    assert.notEqual(executor.plans[0].dispose.mock.callCount(), 0);
  });

  it("maps a text target through a preceding directory rename", async () => {
    installFileOperationsExecutor();
    const sourceDirectory = path.join(tempDir, "source-directory");
    const targetDirectory = path.join(tempDir, "target-directory");
    const sourceFile = path.join(sourceDirectory, "nested", "file.txt");
    const targetFile = path.join(targetDirectory, "nested", "file.txt");
    fs.mkdirSync(path.dirname(sourceFile), { recursive: true });
    fs.writeFileSync(sourceFile, "before");
    // Arm the containing project before opening its file so the shared root
    // watcher covers descendants without Windows handles inside the moved tree.
    lumine.project.setPaths([tempDir]);
    await lumine.project.getWatcherPromise(tempDir);
    const editor = await lumine.workspace.open(sourceFile);
    await editor.getBuffer().getFileWatchStartPromise();
    mock.method(lumine.window, "confirm", async () => 0);

    const result = await manager.applyWorkspaceEditDetailed({
      documentChanges: [
        {
          kind: "rename",
          oldUri: C.pathToUri(sourceDirectory),
          newUri: C.pathToUri(targetDirectory),
        },
        {
          textDocument: { uri: C.pathToUri(targetFile), version: null },
          edits: [
            {
              range: { start: { line: 0, character: 0 }, end: { line: 0, character: 6 } },
              newText: "after",
            },
          ],
        },
      ],
    });

    assert.deepEqual(result, { applied: true });
    assert.equal(editor.getPath(), targetFile);
    assert.equal(editor.getText(), "after");
    assert.deepEqual(
      lumine.workspace.getTextEditors().filter((candidate) => candidate.getPath() === targetFile),
      [editor],
    );
  });

  it("validates a versioned rename target against its open source document", async () => {
    installFileOperationsExecutor();
    const source = path.join(tempDir, "versioned-source.txt");
    const target = path.join(tempDir, "versioned-target.txt");
    fs.writeFileSync(source, "before");
    const editor = await lumine.workspace.open(source);
    manager.watchEditor(editor);
    const sourceUri = C.pathToUri(source);
    const targetUri = C.pathToUri(target);
    const document = { editor, uri: sourceUri, version: 7 };
    const session = { documents: new Map([[C.uriKey(sourceUri), document]]) };
    mock.method(lumine.window, "confirm", async () => 0);

    const result = await manager.applyWorkspaceEditDetailed(
      {
        documentChanges: [
          { kind: "rename", oldUri: sourceUri, newUri: targetUri },
          {
            textDocument: { uri: targetUri, version: 7 },
            edits: [
              {
                range: { start: { line: 0, character: 0 }, end: { line: 0, character: 6 } },
                newText: "after",
              },
            ],
          },
        ],
      },
      undefined,
      session,
    );

    assert.deepEqual(result, { applied: true });
    assert.equal(editor.getPath(), target);
    assert.equal(editor.getText(), "after");
  });

  it("reattaches a renamed document before sending its following text change", async () => {
    const session = await startSession({
      capabilities: {
        textDocumentSync: 2,
        workspace: {
          fileOperations: {
            didRename: { filters: [{ scheme: "file", pattern: { glob: "**/*" } }] },
          },
        },
      },
    });
    const source = path.join(tempDir, "wire-source.txt");
    const target = path.join(tempDir, "wire-target.txt");
    fs.writeFileSync(source, "before");
    const editor = await lumine.workspace.open(source);
    await session.openEditor(editor);
    publishSession(manager, session);
    mock.method(manager, "attachEditor", (candidate) => session.openEditor(candidate));
    manager.watchEditor(editor);
    installFileOperationsExecutor();
    mock.method(lumine.window, "confirm", async () => 0);
    const sourceUri = C.pathToUri(source);
    const targetUri = C.pathToUri(target);

    const result = await manager.applyWorkspaceEditDetailed(
      {
        documentChanges: [
          { kind: "rename", oldUri: sourceUri, newUri: targetUri },
          {
            textDocument: { uri: targetUri, version: 1 },
            edits: [
              {
                range: { start: { line: 0, character: 0 }, end: { line: 0, character: 6 } },
                newText: "after",
              },
            ],
          },
        ],
      },
      undefined,
      session,
    );
    const protocol = (await receivedMessages(session))
      .filter((message) =>
        [
          "workspace/didRenameFiles",
          "textDocument/didClose",
          "textDocument/didOpen",
          "textDocument/didChange",
        ].includes(message.method),
      )
      .slice(-4);

    assert.deepEqual(result, { applied: true });
    assert.deepEqual(
      protocol.map(({ method }) => method),
      [
        "workspace/didRenameFiles",
        "textDocument/didClose",
        "textDocument/didOpen",
        "textDocument/didChange",
      ],
    );
    assert.deepEqual(protocol[0].params.files, [{ oldUri: sourceUri, newUri: targetUri }]);
    assert.equal(protocol[1].params.textDocument.uri, sourceUri);
    assert.equal(protocol[2].params.textDocument.uri, targetUri);
    assert.equal(protocol[3].params.textDocument.uri, targetUri);
  });

  it("carries a version guard across a rename into another session", async () => {
    const sourceSession = await startSession(
      { capabilities: { textDocumentSync: 2 } },
      { id: "same-language" },
    );
    const competingSession = await startSession(
      { capabilities: { textDocumentSync: 2 } },
      { id: "other-language" },
    );
    const targetSession = await startSession(
      { capabilities: { textDocumentSync: 2 } },
      { id: "same-language" },
    );
    const source = path.join(tempDir, "root-a", "cross-root.txt");
    const target = path.join(tempDir, "root-b", "cross-root.txt");
    fs.mkdirSync(path.dirname(source), { recursive: true });
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(source, "before");
    const editor = await lumine.workspace.open(source);
    await sourceSession.openEditor(editor);
    publishSession(manager, sourceSession, path.dirname(source));
    publishSession(manager, competingSession, path.dirname(target));
    publishSession(manager, targetSession, path.dirname(target));
    mock.method(manager, "attachEditor", async (candidate) => {
      await Promise.all([
        competingSession.openEditor(candidate),
        targetSession.openEditor(candidate),
      ]);
      [...competingSession.documents.values()].find(
        (document) => document.editor === candidate,
      ).version = 9;
    });
    manager.watchEditor(editor);
    installFileOperationsExecutor();
    mock.method(lumine.window, "confirm", async () => 0);
    const sourceUri = C.pathToUri(source);
    const targetUri = C.pathToUri(target);

    const result = await manager.applyWorkspaceEditDetailed(
      {
        documentChanges: [
          { kind: "rename", oldUri: sourceUri, newUri: targetUri },
          {
            textDocument: { uri: targetUri, version: 1 },
            edits: [
              {
                range: { start: { line: 0, character: 0 }, end: { line: 0, character: 6 } },
                newText: "after",
              },
            ],
          },
        ],
      },
      undefined,
      sourceSession,
    );
    const sourceChanges = (await receivedMessages(sourceSession)).filter(
      ({ method }) => method === "textDocument/didChange",
    );
    const targetChanges = (await receivedMessages(targetSession)).filter(
      ({ method }) => method === "textDocument/didChange",
    );

    assert.deepEqual(result, { applied: true });
    assert.deepEqual(sourceChanges, []);
    assert.equal(targetChanges.at(-1).params.textDocument.uri, targetUri);
  });

  it("rejects text for a missing path after a skipped delete", async () => {
    const missing = path.join(tempDir, "already-missing.txt");
    const plan = {
      describe: () => [{ status: "skip" }],
      executeNext: mock.fn(),
      dispose: mock.fn(),
    };
    const result2 = { status: "ready", plan };
    manager.setFileOperationsExecutor({
      inspect: inspectFileOperationPaths,
      prepare: mock.fn(async () => result2),
    });

    const result = await manager.applyWorkspaceEditDetailed({
      documentChanges: [
        {
          kind: "delete",
          uri: C.pathToUri(missing),
          options: { ignoreIfNotExists: true },
        },
        {
          textDocument: { uri: C.pathToUri(missing), version: null },
          edits: [
            {
              range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
              newText: "must not be created",
            },
          ],
        },
      ],
    });

    assert.equal(result.applied, false);
    assert.ok(result.failureReason.includes("will no longer exist"));
    assert.equal(result.failedChange, 1);
    assert.equal(plan.executeNext.mock.callCount(), 0);
    assert.equal(fs.existsSync(missing), false);
    assert.equal(
      lumine.workspace.getTextEditors().some((editor) => editor.getPath() === missing),
      false,
    );
  });

  it("refuses to overwrite a path that already has an open buffer", async () => {
    const executor = installFileOperationsExecutor();
    const source = path.join(tempDir, "overwrite-source.txt");
    const target = path.join(tempDir, "overwrite-target.txt");
    fs.writeFileSync(source, "source");
    fs.writeFileSync(target, "target");
    await lumine.workspace.open(target);

    const result = await manager.applyWorkspaceEditDetailed({
      documentChanges: [
        {
          kind: "rename",
          oldUri: C.pathToUri(source),
          newUri: C.pathToUri(target),
          options: { overwrite: true },
        },
      ],
    });

    assert.equal(result.applied, false);
    assert.ok(result.failureReason.includes("while it is open in the workspace"));
    assert.equal(result.failedChange, 0);
    assert.equal(executor.plans[0].executeNext.mock.callCount(), 0);
    assert.equal(fs.readFileSync(source, "utf8"), "source");
    assert.equal(fs.readFileSync(target, "utf8"), "target");
  });

  it("refuses a new resource target already held by an unsaved buffer", async () => {
    const executor = installFileOperationsExecutor();
    const source = path.join(tempDir, "unsaved-target-source.txt");
    const target = path.join(tempDir, "unsaved-target.txt");
    fs.writeFileSync(source, "source");
    await lumine.workspace.open(target);

    const createResult = await manager.applyWorkspaceEditDetailed({
      documentChanges: [{ kind: "create", uri: C.pathToUri(target) }],
    });
    const renameResult = await manager.applyWorkspaceEditDetailed({
      documentChanges: [
        { kind: "rename", oldUri: C.pathToUri(source), newUri: C.pathToUri(target) },
      ],
    });

    assert.equal(createResult.failedChange, 0);
    assert.equal(renameResult.failedChange, 0);
    assert.ok(createResult.failureReason.includes("while it is open in the workspace"));
    assert.ok(renameResult.failureReason.includes("while it is open in the workspace"));
    assert.equal(
      executor.plans.every((plan) => plan.executeNext.mock.callCount() === 0),
      true,
    );
    assert.equal(fs.existsSync(target), false);
    assert.equal(fs.readFileSync(source, "utf8"), "source");
  });

  it("retargets a confirmed rename without exposing the executor's private path", async () => {
    const source = path.join(tempDir, "private-rename-source.txt");
    const target = path.join(tempDir, "private-rename-target.txt");
    const recovery = path.join(tempDir, ".lumine-move-private");
    fs.writeFileSync(source, "source");
    const editor = await lumine.workspace.open(source);
    manager.watchEditor(editor);
    const reattach = mock.method(manager, "reattachEditor");
    const plan = {
      describe: () => [{ status: "apply" }],
      executeNext: mock.fn(async () => {
        fs.renameSync(source, recovery);
        fs.renameSync(recovery, target);
        return {
          status: "applied",
          effects: [{ kind: "rename", oldPath: source, newPath: target, isDirectory: false }],
        };
      }),
      dispose() {},
    };
    const result = { status: "ready", plan };
    manager.setFileOperationsExecutor({
      inspect: inspectFileOperationPaths,
      prepare: mock.fn(async () => result),
    });
    mock.method(lumine.window, "confirm", async () => 0);

    assert.equal(
      await manager.applyWorkspaceEdit({
        documentChanges: [
          { kind: "rename", oldUri: C.pathToUri(source), newUri: C.pathToUri(target) },
        ],
      }),
      true,
    );
    assert.equal(editor.getPath(), target);
    assert.equal(reattach.mock.callCount(), 1);
  });

  it("keeps an open editor's logical path after executor-private deletion", async () => {
    const source = path.join(tempDir, "private-delete-source.txt");
    const recovery = path.join(tempDir, ".lumine-delete-private");
    fs.writeFileSync(source, "source");
    const editor = await lumine.workspace.open(source);
    manager.watchEditor(editor);
    const reattach = mock.method(manager, "reattachEditor");
    const plan = {
      describe: () => [{ status: "apply" }],
      executeNext: mock.fn(async () => {
        fs.renameSync(source, recovery);
        fs.rmSync(recovery);
        return {
          status: "applied",
          effects: [{ kind: "delete", path: source, isDirectory: false }],
        };
      }),
      dispose() {},
    };
    const result = { status: "ready", plan };
    manager.setFileOperationsExecutor({
      inspect: inspectFileOperationPaths,
      prepare: mock.fn(async () => result),
    });
    mock.method(lumine.window, "confirm", async () => 0);

    assert.equal(
      await manager.applyWorkspaceEdit({
        documentChanges: [{ kind: "delete", uri: C.pathToUri(source) }],
      }),
      true,
    );
    assert.equal(editor.getPath(), source);
    assert.equal(reattach.mock.callCount(), 0);
  });

  it("keeps an editor path after a private move rolls back without effects", async () => {
    const source = path.join(tempDir, "rolled-back-source.txt");
    const recovery = path.join(tempDir, ".lumine-move-rolled-back");
    const target = `${source}.new`;
    fs.writeFileSync(source, "source");
    const editor = await lumine.workspace.open(source);
    manager.watchEditor(editor);
    const reattach = mock.method(manager, "reattachEditor");
    const plan = {
      describe: () => [{ status: "apply" }],
      executeNext: mock.fn(async () => {
        fs.renameSync(source, recovery);
        fs.renameSync(recovery, source);
        return { status: "failed", reason: "copy failed and rolled back", effects: [] };
      }),
      dispose() {},
    };
    const result2 = { status: "ready", plan };
    manager.setFileOperationsExecutor({
      inspect: inspectFileOperationPaths,
      prepare: mock.fn(async () => result2),
    });
    mock.method(lumine.window, "confirm", async () => 0);

    let completeMove;
    const beginMove = lumine.workspace.beginFileMove.bind(lumine.workspace);
    mock.method(lumine.workspace, "beginFileMove", (...args) => {
      const transaction = beginMove(...args);
      completeMove = mock.method(transaction, "complete");
      return transaction;
    });

    const result = await manager.applyWorkspaceEditDetailed({
      documentChanges: [
        { kind: "rename", oldUri: C.pathToUri(source), newUri: C.pathToUri(target) },
      ],
    });

    assert.equal(completeMove.mock.callCount(), 1);
    const completionErrors = await completeMove.mock.calls.at(-1).result.then(
      () => [],
      (error) =>
        Array.from(error.errors || [error])
          .slice(0, 4)
          .map((failure) => ({
            message: failure.message?.slice(0, 1024),
            errors: Array.from(failure.errors || [])
              .slice(0, 4)
              .map(({ name, message, code }) => ({
                name,
                message: message?.slice(0, 1024),
                code,
              })),
          })),
    );
    assert.deepEqual(completionErrors, []);
    assert.equal(result.applied, false);
    assert.equal(result.failedChange, 0);
    assert.equal(result.failureReason, "copy failed and rolled back");
    assert.equal(editor.getPath(), source);
    assert.equal(reattach.mock.callCount(), 0);
    assert.equal(plan.executeNext.mock.callCount(), 1);
    assert.equal(fs.readFileSync(source, "utf8"), "source");
    assert.equal(fs.existsSync(recovery), false);
    assert.equal(fs.existsSync(target), false);
  });

  it("rechecks an overwrite target immediately before the resource step", async () => {
    const executor = installFileOperationsExecutor();
    const target = path.join(tempDir, "late-open-target.txt");
    const source = path.join(tempDir, "late-open-source.txt");
    const targetUri = C.pathToUri(target);
    fs.writeFileSync(source, "source");
    mock.method(lumine.window, "confirm", async () => 0);

    const result = await manager.applyWorkspaceEditDetailed({
      documentChanges: [
        { kind: "create", uri: targetUri },
        {
          textDocument: { uri: targetUri, version: null },
          edits: [
            {
              range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
              newText: "open target",
            },
          ],
        },
        {
          kind: "rename",
          oldUri: C.pathToUri(source),
          newUri: targetUri,
          options: { overwrite: true },
        },
      ],
    });

    assert.equal(result.applied, false);
    assert.ok(result.failureReason.includes("while it is open in the workspace"));
    assert.equal(result.failedChange, 2);
    assert.equal(executor.plans[0].executeNext.mock.callCount(), 1);
    assert.equal(fs.readFileSync(source, "utf8"), "source");
    assert.equal(fs.readFileSync(target, "utf8"), "");
  });

  it("hands a pulled diagnostic report to the adapter with the editor it belongs to", async () => {
    const filePath = path.join(tempDir, "filtered.js");
    fs.writeFileSync(filePath, "one\n");
    const contexts = [];
    const session = await startSession(
      {
        capabilities: { textDocumentSync: 2, diagnosticProvider: {} },
        responses: {
          "textDocument/diagnostic": {
            kind: "full",
            items: [{ message: "dropped", code: 521 }, { message: "kept" }],
          },
        },
      },
      {
        transformDiagnostics: (diagnostics, context) => {
          contexts.push(context);
          return diagnostics.filter(({ code }) => code !== 521);
        },
      },
    );
    const editor = await lumine.workspace.open(filePath);
    await session.openEditor(editor);
    await new Promise((resolve) => setTimeout(resolve, 250));

    assert.deepEqual(manager.diagnosticsFor(session, session.documents.values().next().value.uri), [
      { message: "kept" },
    ]);
    assert.equal(contexts[0].editor, editor);
    assert.equal(contexts[0].session, session);
    assert.ok(contexts[0].uri.includes("filtered.js"));
  });

  it("keeps adapter replacements within the admitted diagnostic slots", async () => {
    const uri = C.pathToUri(path.join(tempDir, "transformed-diagnostics.js"));
    const session = await startSession(
      {},
      {
        transformDiagnostics(items) {
          items.push({ message: "error replacing a hint", severity: 1 });
          return items;
        },
      },
    );
    assert.equal(
      manager.publishDiagnostics(session, { uri, diagnostics: [{ message: "hint", severity: 4 }] }),
      true,
    );
    const entry = manager.diagnostics.get(session).get(C.uriKey(uri));
    assert.deepEqual(entry.diagnostics, [{ message: "error replacing a hint", severity: 1 }]);
    assert.equal(entry.omittedCount, 1);
  });

  it("routes $/progress to the busy provider", async () => {
    const session = await startSession();
    const busy = createBusySignal();
    manager.setBusySignal(busy);
    await session.request("test/notify", {
      jsonrpc: "2.0",
      method: "$/progress",
      params: { token: "t1", value: { kind: "begin", title: "Indexing" } },
    });
    await until(() => busy.titles.length > 0);
    assert.deepEqual(busy.titles, ["Fake Server: Indexing"]);
    await session.request("test/notify", {
      jsonrpc: "2.0",
      method: "$/progress",
      params: { token: "t1", value: { kind: "end" } },
    });
    await until(() => busy.titles.length === 0);
    assert.equal(busy.providers.length, 1);
  });

  it("tracks a slow startup and clears it when startup is stopped", async () => {
    const busy = createBusySignal();
    manager.setBusySignal(busy);
    let entered;
    const waiting = new Promise((resolve) => (entered = resolve));
    const session = createSession(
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
    await until(() => busy.titles.length > 0);
    assert.deepEqual(busy.titles, ["Fake Server: Starting"]);
    await session.stop();
    await starting;
    assert.deepEqual(busy.titles, []);
    assert.equal(session.clientProgressTokens.size, 0);
  });

  it("supplies distinct supported request tokens without changing caller parameters", async () => {
    const session = await startSession({
      capabilities: { hoverProvider: { workDoneProgress: true } },
    });
    const params = {
      textDocument: { uri: C.pathToUri(path.join(tempDir, "hover.js")) },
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
    manager.setBusySignal(busy);
    let entered, release;
    const waiting = new Promise((resolve) => (entered = resolve));
    const settings = new Promise((resolve) => (release = resolve));
    const session = createSession(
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
    await until(() => busy.titles.length > 0);
    assert.deepEqual(busy.titles, ["Fake Server: Starting"]);
    release({});
    await starting;
    assert.deepEqual(busy.titles, []);
  });

  it("keeps fast requests silent and does not send unsupported progress tokens", async () => {
    const session = await startSession({ capabilities: { hoverProvider: true } });
    const busy = createBusySignal();
    manager.setBusySignal(busy);
    await session.request("textDocument/hover", {});
    await new Promise((resolve) => setTimeout(resolve, 450));
    const request = (await receivedMessages(session)).find(
      ({ method }) => method === "textDocument/hover",
    );
    assert.equal(request.params.workDoneToken, undefined);
    assert.equal(busy.providers.length, 0);
  });

  it("uses dynamically registered command progress and excludes on-type formatting tokens", async () => {
    const session = await startSession({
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
    await until(() => manager.dynamicOptions(session, "workspace/executeCommand"));
    await session.request("workspace/executeCommand", { command: "test.command" });
    await session.request("textDocument/onTypeFormatting", {
      textDocument: { uri: C.pathToUri(path.join(tempDir, "typed.js")) },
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
      received.find(({ method }) => method === "textDocument/onTypeFormatting").params
        .workDoneToken,
      undefined,
    );
  });

  it("shows slow silent requests and cancels them through the operation", async () => {
    const session = await startSession({ hang: ["textDocument/hover"] });
    const busy = createBusySignal();
    manager.setBusySignal(busy);
    const pending = session.request("textDocument/hover", {}).catch((error) => error);
    await until(() => busy.titles.length > 0);
    assert.ok(busy.titles[0].includes("Fake Server: Loading hover"));
    assert.ok(typeof busy.providers[0].options.onDidClick === "function");
    busy.providers[0].options.onDidClick();
    const error = await pending;
    assert.equal(error.name, "AbortError");
    assert.deepEqual(busy.titles, []);
    assert.equal(
      (await receivedMessages(session)).some(({ method }) => method === "$/cancelRequest"),
      true,
    );
  });

  it("uses reported progress in the request fallback and rejects late progress after abort", async () => {
    const session = await startSession({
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
    manager.setBusySignal(busy);
    const controller = new AbortController();
    const pending = session
      .request("textDocument/hover", {}, { signal: controller.signal })
      .catch(() => {});
    await until(() => busy.titles.length > 0);
    assert.equal(busy.providers.length, 1);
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
    const session = await startSession({
      capabilities: { diagnosticProvider: { workspaceDiagnostics: true, workDoneProgress: true } },
      hang: ["workspace/diagnostic"],
    });
    const busy = createBusySignal();
    manager.setBusySignal(busy);
    const controller = new AbortController();
    const pending = session
      .request("workspace/diagnostic", { previousResultIds: [] }, { signal: controller.signal })
      .catch(() => {});
    await until(async () =>
      (await receivedMessages(session)).some(({ method }) => method === "workspace/diagnostic"),
    );
    await new Promise((resolve) => setTimeout(resolve, 450));
    assert.equal(busy.providers.length, 0);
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
    await until(() => busy.titles.length > 0);
    controller.abort();
    await pending;
    assert.deepEqual(busy.titles, []);
  });

  it("clears pending request indicators immediately on stop", async () => {
    const session = await startSession({ hang: ["textDocument/hover"] });
    const busy = createBusySignal();
    manager.setBusySignal(busy);
    const pending = session.request("textDocument/hover", {}).catch(() => {});
    await until(() => busy.titles.length > 0);
    let releaseShutdown;
    const shutdownGate = new Promise((resolve) => (releaseShutdown = resolve));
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

  it("honors dynamic registrations in supports()", async () => {
    const session = await startSession({ capabilities: { hoverProvider: true } });
    await session.request("test/notify", {
      jsonrpc: "2.0",
      id: 999,
      method: "client/registerCapability",
      params: {
        registrations: [
          {
            id: "reg-1",
            method: "textDocument/formatting",
            registerOptions: { documentSelector: [{ language: "python" }] },
          },
        ],
      },
    });
    await until(() => manager.dynamicCapabilities.has(session));
    const pythonEditor = {
      getGrammar: () => ({ scopeName: "source.python", name: "Python" }),
      getPath: () => path.join(tempDir, "x.py"),
    };
    const jsEditor = {
      getGrammar: () => ({ scopeName: "source.js", name: "JavaScript" }),
      getPath: () => path.join(tempDir, "x.js"),
    };
    assert.equal(session.supports("textDocument/formatting", pythonEditor), true);
    assert.equal(session.supports("textDocument/formatting", jsEditor), false);
    assert.equal(session.supports("textDocument/hover", jsEditor), true);
    assert.equal(session.supports("textDocument/rename", jsEditor), false);
  });

  it("tells the two hierarchies apart in supports()", async () => {
    // Both are prepared by their own request and answered by their own
    // provider field, so a server that offers one must not appear to offer
    // the other. Only the `prepare` methods are mapped: the follow-up
    // requests are what a server registers dynamically under, and denying
    // those here would deny exactly the servers that register that way.
    const session = await startSession({ capabilities: { callHierarchyProvider: true } });
    const editor = {
      getGrammar: () => ({ scopeName: "source.js", name: "JavaScript" }),
      getPath: () => path.join(tempDir, "x.js"),
    };
    assert.equal(session.supports("textDocument/prepareCallHierarchy", editor), true);
    assert.equal(session.supports("textDocument/prepareTypeHierarchy", editor), false);
  });

  it("resolves capability options from a dynamic registration, then the static one", async () => {
    // Tinymist declares no semantic-token capability statically and registers
    // one instead, so its legend is reachable only through the registration.
    // Read from `capabilities` alone it is absent, and the feature renders
    // nothing while looking perfectly healthy.
    const legend = { tokenTypes: ["keyword"], tokenModifiers: [] };
    const session = await startSession({
      capabilities: { completionProvider: { triggerCharacters: ["."] } },
    });
    await session.request("test/notify", {
      jsonrpc: "2.0",
      id: 998,
      method: "client/registerCapability",
      params: {
        registrations: [
          { id: "reg-tokens", method: "textDocument/semanticTokens", registerOptions: { legend } },
        ],
      },
    });
    await until(() => manager.dynamicCapabilities.has(session));

    assert.equal(session.capabilities.semanticTokensProvider, undefined);
    assert.deepEqual(session.capabilityOptions("textDocument/semanticTokens").legend, legend);
    // The static capability still answers where there is no registration.
    assert.deepEqual(session.capabilityOptions("textDocument/completion").triggerCharacters, ["."]);
    // `true` says "served, with nothing to configure", which is not options.
    assert.equal(session.capabilityOptions("textDocument/hover"), undefined);
  });

  // Pyright wedges permanently on a cancelled find-all-references: the next one
  // fails with "this._token.cancel is not a function" for the life of the
  // server. Both methods here are ones a server supersedes or completes on its
  // own, so there is nothing to gain by asking it to stop.
  describe("cancelling an in-flight request", () => {
    const HANGING = ["textDocument/references", "workspace/executeCommand", "textDocument/hover"];

    const cancelDuring = async (method, options) => {
      const session = await startSession({ hang: HANGING });
      const controller = new AbortController();
      const pending = session.request(method, {}, { signal: controller.signal, ...options });
      await until(async () =>
        (await receivedMessages(session)).some((message) => message.method === method),
      );
      controller.abort();
      await pending.catch(() => {});
      // `$/cancelRequest` is written from the abort listener itself, so it is
      // already queued ahead of this round trip if it was going to be sent.
      const received = await receivedMessages(session);
      return received.some((message) => message.method === "$/cancelRequest");
    };

    it("abandons references and commands without telling the server", async () => {
      assert.equal(await cancelDuring("textDocument/references"), false);
      assert.equal(await cancelDuring("workspace/executeCommand"), false);
    });

    it("still sends $/cancelRequest for everything else", async () => {
      assert.equal(await cancelDuring("textDocument/hover"), true);
    });

    it("lets a caller ask for the cancellation anyway", async () => {
      assert.equal(await cancelDuring("textDocument/references", { cancelOnServer: true }), true);
    });
  });

  it("marks the session failed when the server dies", async () => {
    const session = await startSession();
    const states = [];
    session.onDidChangeState(({ state }) => states.push(state));
    session.request("test/crash").catch(() => {});
    await until(() => states.includes("failed"));
    assert.equal(session.state, "failed");
  });

  it("reports a missing executable without an uncaught child-process error", async () => {
    const launch = { command: path.join(tempDir, "missing-language-server.exe") };
    const adapter = {
      id: "missing",
      displayName: "Missing Server",
      grammarScopes: ["source.js"],
    };
    const session = new ServerSession(manager, adapter, tempDir, launch);
    sessions.push(session);
    const states = [];
    session.onDidChangeState(({ state }) => states.push(state));

    await assert.rejects(session.start(), { message: /ENOENT/ });

    assert.equal(session.state, "stopped");
    assert.equal(states.filter((state) => state === "failed").length, 1);
    sessions.splice(sessions.indexOf(session), 1);
  });

  it("fails once on RPC close and rejects every pending request", async () => {
    const session = await startSession({
      hang: ["textDocument/hover", "textDocument/references"],
    });
    const restart = mock.method(manager, "scheduleRestart");
    const states = [];
    session.onDidChangeState(({ state }) => states.push(state));
    const hover = session.request("textDocument/hover", {}).then(
      () => "resolved",
      () => "rejected",
    );
    const references = session.request("textDocument/references", {}).then(
      () => "resolved",
      () => "rejected",
    );
    session.process.stdout.destroy();

    await until(() => session.state === "failed");

    assert.equal(await hover, "rejected");
    assert.equal(await references, "rejected");
    assert.equal(states.filter((state) => state === "failed").length, 1);
    assert.equal(restart.mock.callCount(), 1);
    await until(() => session.process.exitCode != null || session.process.signalCode != null);
    await session.stop();
  });

  it("accepts physical exit after a transport-failure kill returns false", async () => {
    const session = await startSession();
    mock.method(manager, "scheduleRestart", () => {});
    const child = session.process;
    const kill = child.kill.bind(child);
    mock.method(child, "kill", () => {
      setImmediate(() => kill("SIGKILL"));
      return false;
    });

    session.onConnectionClose();
    await until(() => session.processExited);
    await session.stop();

    assert.ok(child.kill.mock.calls.some((call) => isDeepStrictEqual(call.arguments, ["SIGKILL"])));
    assert.equal(session.state, "stopped");
    assert.ok(!manager.getLog("fake").includes("could not be signaled with SIGKILL"));
    assert.ok(!manager.getLog("fake").includes("Could not deliver exit"));
  });

  it("reports a refused transport-failure kill only if the process stays alive", async () => {
    const session = await startSession({ ignoreExit: true });
    mock.method(manager, "scheduleRestart", () => {});
    const child = session.process;
    const kill = child.kill.bind(child);
    mock.method(child, "kill", () => false);

    session.onConnectionClose();

    assert.equal(session.state, "failed");
    assert.ok(!manager.getLog("fake").includes("could not be signaled with SIGKILL"));
    await until(() => manager.getLog("fake").includes("could not be signaled with SIGKILL"));
    assert.equal(session.processExited, false);
    child.kill.mock.mockImplementation(kill);
    session.kill();
    await until(() => session.processExited);
    await session.stop();
  });

  it("lets the server exit on its own rather than killing it mid-frame", async () => {
    const session = await startSession();
    const child = session.process;
    await session.stop();
    assert.equal(session.state, "stopped");
    // `exit` was read and acted on: a killed process reports its signal here.
    assert.equal(child.exitCode, 0);
    assert.equal(child.signalCode, null);
  });

  it("shares one stop operation with concurrent and reentrant callers", async () => {
    const session = await startSession();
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
    assert.equal(
      request.mock.calls.map((call) => call.arguments).filter(([method]) => method === "shutdown")
        .length,
      1,
    );
    assert.equal(
      notify.mock.calls.map((call) => call.arguments).filter(([method]) => method === "exit")
        .length,
      1,
    );
    assert.deepEqual(states, ["stopping", "stopped"]);
  });

  it("finishes cleanup and reaches stopped when one disposer fails", async () => {
    const session = await startSession();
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
    sessions.splice(sessions.indexOf(session), 1);
  });

  it("can stop in the startup turn before spawning a child process", async () => {
    const session = createSession();
    const spawn = mock.method(require("node:child_process"), "spawn", () => {
      throw new Error("Unexpected spawn");
    });

    session.ready = session.start();
    await Promise.all([session.ready, session.stop()]);

    assert.equal(spawn.mock.callCount(), 0);
    assert.equal(session.state, "stopped");
  });

  it("does not let a stopped startup become running or send delayed settings", async () => {
    let settingsStarted;
    const awaitingSettings = new Promise((resolve) => (settingsStarted = resolve));
    const settings = new Promise(() => {});
    const session = createSession(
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
      request.mock.calls.map((call) => call.arguments).some(([method]) => method === "shutdown"),
      false,
    );
    assert.equal(
      notify.mock.calls
        .map((call) => call.arguments)
        .some(([method]) => method === "workspace/didChangeConfiguration"),
      false,
    );
    assert.equal(
      notify.mock.calls
        .map((call) => call.arguments)
        .some(([method]) => method === "test/afterStop"),
      false,
    );
    await assert.rejects(session.request("test/getReceived"), {
      message: "Language server is not running",
    });
  });

  it("cancels a startup blocked in initialization options", async () => {
    let hookStarted;
    const awaitingHook = new Promise((resolve) => (hookStarted = resolve));
    const session = createSession(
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
    const session = createSession({ hang: ["initialize"] });
    await assert.rejects(session.start(), { message: /initialize timed out/ });
    assert.equal(session.state, "stopped");
    assert.equal(session.processExited, true);
    assert.equal(session.connection.disposed, true);
  });

  it("allows a server with a one-second exit interceptor to leave naturally", async () => {
    const session = await startSession({ exitDelay: 1100 });
    const child = session.process;

    await session.stop();

    assert.equal(child.exitCode, 0);
    assert.equal(child.signalCode, null);
  });

  it("waits for physical process exit after the hard-kill fallback", async () => {
    const session = await startSession({ ignoreExit: true });
    const child = session.process;
    let exited = false;
    child.once("exit", () => (exited = true));

    await session.stop();

    assert.equal(exited, true);
    assert.equal(child.exitCode != null || child.signalCode != null, true);
  });

  it("bounds a hanging exit notification and still completes cleanup", async () => {
    const session = await startSession();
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
    sessions.splice(sessions.indexOf(session), 1);
  });

  it("rejects after a bounded wait when SIGKILL is refused", async () => {
    const session = await startSession({ ignoreExit: true });
    manager.ownedSessions.add(session);
    const child = session.process;
    const kill = child.kill.bind(child);
    mock.method(child, "kill", () => false);

    await assert.rejects(session.stop(), { message: /could not be signaled with SIGKILL/ });

    assert.equal(session.state, "stopped");
    assert.equal(manager.ownedSessions.has(session), true);
    const exited = new Promise((resolve) => child.once("exit", resolve));
    child.kill.mock.mockImplementation(kill);
    session.kill();
    await exited;
    assert.equal(child.kill.mock.callCount(), 2);
    assert.deepEqual(child.kill.mock.calls.at(-1).arguments, ["SIGKILL"]);
    assert.equal(session.processExited, true);
    assert.equal(manager.ownedSessions.has(session), false);
    sessions.splice(sessions.indexOf(session), 1);
  });

  it("hard-kills even when connection and socket disposal fail", () => {
    const adapter = { id: "fake", displayName: "Fake Server" };
    const session = new ServerSession(manager, adapter, tempDir, {});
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

  it("starts and stops an IPC server through the same lifecycle", async () => {
    const session = await startSession({ transport: "ipc" });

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

  it("restarts a Windows .cmd server whose launcher exited gracefully", async () => {
    if (process.platform !== "win32") return;
    const batch = path.join(tempDir, "fake-server.cmd");
    fs.writeFileSync(batch, `@echo off\r\n"${process.execPath}" "${FIXTURE}" %*\r\n`);
    const launch = {
      command: batch,
      args: [JSON.stringify({})],
      env: { ELECTRON_RUN_AS_NODE: "1" },
    };
    const session = new ServerSession(
      manager,
      {
        id: "batch",
        displayName: "Batch Server",
        grammarScopes: ["source.js"],
        resolveServer: () => launch,
      },
      tempDir,
      launch,
    );
    sessions.push(session);
    publishSession(manager, session);

    await session.start();

    assert.equal(
      (await receivedMessages(session)).some(({ method }) => method === "initialize"),
      true,
    );
    const replacement = await manager.restart(session);
    assert.equal(replacement?.state, "running");
    assert.equal(session.process.exitCode, 0);
    assert.ok(manager.getLog("batch").includes("before its process tree could be verified"));
    await replacement.stop();
  });

  it(
    "restarts a Windows .cmd server after its descendant releases the listening port",
    { timeout: 15_000 },
    async () => {
      if (process.platform !== "win32") return;
      const batch = createControlledBatch();
      const addressFile = path.join(tempDir, "first-port");
      const replacementAddressFile = path.join(tempDir, "replacement-port");
      let next = batch.launch(addressFile, { ignoreExit: true });
      const adapter = {
        id: "owned-batch",
        displayName: "Owned Batch Server",
        grammarScopes: ["source.js"],
        resolveServer: () => next,
      };
      const session = new ServerSession(manager, adapter, tempDir, next);
      sessions.push(session);
      publishSession(manager, session);
      mock.method(manager, "scheduleRestart", () => {});

      try {
        await session.start();
        const port = Number(fs.readFileSync(addressFile, "utf8"));
        next = batch.launch(replacementAddressFile, { port });

        const replacement = await manager.restart(session);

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
    async () => {
      if (process.platform !== "win32") return;
      const batch = createControlledBatch();
      const addressFile = path.join(tempDir, "owned-port");
      const session = new ServerSession(
        manager,
        { id: "owned-batch", displayName: "Owned Batch Server", grammarScopes: ["source.js"] },
        tempDir,
        batch.launch(addressFile, { ignoreExit: true }),
      );
      sessions.push(session);
      publishSession(manager, session);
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
        await until(() => session.processExited);

        assert.equal(manager.ownedSessions.has(session), true);
        assert.equal(manager.sessionPhysicallyExited(session), false);
        helper.emit("error", new Error("taskkill helper unavailable"));
        await assert.rejects(stopping, { message: /taskkill helper unavailable/ });
        assert.equal(manager.ownedSessions.has(session), true);
        assert.equal(manager.sessionPhysicallyExited(session), false);
      } finally {
        await batch.close(addressFile);
        helper.emit("close", null, null);
        await stopping.catch(() => {});
        // This test itself closed the known fixture through its control port.
        manager.didExitProcess(session);
        sessions.splice(sessions.indexOf(session), 1);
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
    const session = createSession();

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
    const session = createSession({ transport: "socket" });

    const starting = session.start();
    await new Promise((resolve) => setImmediate(resolve));
    const stopping = session.stop();
    await Promise.all([starting, stopping]);

    assert.equal(socket.destroyed, true);
    assert.equal(session.connection, undefined);
    assert.equal(session.state, "stopped");
  });

  // `shutdown` is a request like any other, and a server that accepts it and
  // never answers would hold the promise open with nothing to time it out.
  // `stop()` runs on the unload path, where the main process is waiting on the
  // reply before it may reload or close the window — so this used to be a window
  // that never came back.
  it("stops a server that never answers shutdown", async () => {
    const session = await startSession();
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
    const session = await startSession();
    const child = session.process;
    session.request("test/crash").catch(() => {});
    await until(() => child.exitCode != null || child.signalCode != null);
    const notify = mock.method(session.connection, "notify");
    await session.stop();
    assert.equal(session.state, "stopped");
    assert.equal(notify.mock.callCount(), 0);
    assert.ok(!manager.getLog("fake").includes("Could not deliver exit"));
  });

  describe("notebook documents", () => {
    it("forwards the notebook lifecycle notifications verbatim", async () => {
      const session = await startSession();
      const notebook = { uri: "file:///C:/proj/nb.ipynb", notebookType: "jupyter-notebook" };
      const cells = [{ uri: "vscode-notebook-cell:///C:/proj/nb.ipynb#c1", languageId: "python" }];

      session.openNotebook({ ...notebook, version: 1, cells: [] }, cells);
      session.changeNotebook({ uri: notebook.uri, version: 2 }, { cells: { textContent: [] } });
      session.saveNotebook({ uri: notebook.uri });
      session.closeNotebook({ uri: notebook.uri }, [{ uri: cells[0].uri }]);

      const received = await receivedMessages(session);
      const methods = received.map((message) => message.method);
      assert.ok(methods.includes("notebookDocument/didOpen"));
      assert.ok(methods.includes("notebookDocument/didChange"));
      assert.ok(methods.includes("notebookDocument/didSave"));
      assert.ok(methods.includes("notebookDocument/didClose"));
      const open = received.find((message) => message.method === "notebookDocument/didOpen");
      assert.equal(open.params.notebookDocument.notebookType, "jupyter-notebook");
      assert.deepEqual(open.params.cellTextDocuments, cells);
      const change = received.find((message) => message.method === "notebookDocument/didChange");
      assert.equal(change.params.notebookDocument.version, 2);

      await session.stop();
      // After stop the notify is a quiet no-op, never a throw.
      assert.doesNotThrow(() => session.saveNotebook({ uri: notebook.uri }));
    });

    it("adopts a cell as a document without ever opening it as a text document", async () => {
      const session = await startSession();
      const record = { cellVersion: () => 7 };
      const editor = { getRootScopeDescriptor: () => null };
      const uri = C.cellUri("C:\\proj\\nb.ipynb", "c1");

      session.adoptNotebookCell({ record, cellId: "c1", editor, uri });

      const document = session.documents.get(C.uriKey(uri));
      assert.notEqual(document, undefined);
      assert.equal(document.version, 7);
      const received = await receivedMessages(session);
      assert.equal(
        received.some(
          (message) =>
            message.method === "textDocument/didOpen" &&
            message.params.textDocument.uri.startsWith("vscode-notebook-cell:"),
        ),
        false,
      );

      // detachEditor must not route a notebook cell through textDocument/didClose.
      session.detachEditor(editor);
      assert.equal(session.documents.get(C.uriKey(uri)), document);

      const published = [];
      const subscription = manager.onDidPublishDiagnostics((params) => published.push(params));
      mock.method(manager, "didCloseDocument");
      session.releaseNotebookCell(uri);

      assert.equal(session.documents.has(C.uriKey(uri)), false);
      assert.equal(published.length, 1);
      assert.equal(published[0].uri, uri);
      assert.deepEqual(published[0].diagnostics, []);
      assert.ok(
        manager.didCloseDocument.mock.calls.some((call) =>
          isDeepStrictEqual(call.arguments, [session]),
        ),
      );
      const received2 = await receivedMessages(session);
      assert.equal(
        received2.some((message) => message.method === "textDocument/didClose"),
        false,
      );
      subscription.dispose();
    });
  });
});
