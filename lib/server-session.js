const {
  Emitter,
  CompositeDisposable,
  Range,
  terminateOwnedProcess,
  waitWithSignal,
} = require("lumine");
const diagnosticPreparation = require("./diagnostics/prepare-diagnostics");
const { registrationsFor } = require("./protocol/registrations");
const {
  DOCUMENT_LIMIT,
  WORKSPACE_LIMIT,
  retainDiagnosticReport,
} = require("./diagnostics/diagnostic-budget");
const Budget = require("./documents/document-budget");
const combinedSignal = require("./combined-signal");
const {
  prepareServerSpawn,
  usesWindowsCommandShell,
  spawnServer,
} = require("./servers/server-spawn");

function lazyModule(load) {
  let value;
  const get = () => (value ||= load());
  return new Proxy(
    {},
    {
      get(_target, property) {
        return get()[property];
      },
      has(_target, property) {
        return property in get();
      },
    },
  );
}

const ChildProcess = lazyModule(() => require("child_process"));
const net = lazyModule(() => require("net"));
const crypto = lazyModule(() => require("crypto"));
const RpcConnection = lazyModule(() => require("./protocol/rpc-connection"));
const C = lazyModule(() => require("./protocol/converters"));
const STATIC_CAPABILITIES = lazyModule(
  () => require("./protocol/capabilities").STATIC_CAPABILITIES,
);
const METHOD_FEATURES = lazyModule(() => require("./features").METHOD_FEATURES);
const featureEnabled = (...args) => require("./features").featureEnabled(...args);
const Projections = lazyModule(() => require("./documents/document-projections"));

// How long a server gets to exit on its own after `exit` before it is killed.
// Kept above the one-second interceptor used by the ESLint server.
const EXIT_GRACE_MS = 2000;

// Once a hard kill has been sent, wait a bounded interval for the operating
// system to report the physical process exit. A missing event must not leave
// window teardown pending forever.
const FINAL_EXIT_TIMEOUT_MS = 1000;
const PROCESS_TREE_SWEEP_TIMEOUT_MS = 5000;

// Notifications normally flush immediately, but a wedged stream writer can
// leave even fire-and-forget traffic pending. `exit` gets its own bound before
// process teardown takes over.
const EXIT_NOTIFY_TIMEOUT_MS = 1000;

// How long a server gets to answer `shutdown` before it is told to leave
// anyway. The reply is a courtesy — it means "I have stopped working", and
// `exit` follows regardless — but the request is a promise like any other, and
// a server that accepts it and never answers would hold this open with nothing
// to time it out. `stop()` runs on the unload path, where that would have meant
// a window that never reloads.
const SHUTDOWN_TIMEOUT_MS = 2000;
const INITIALIZE_TIMEOUT_MS = 60_000;

// Pull-diagnostic servers are asked after a short quiet period while typing.
// Opening a document and an explicit server refresh remain immediate.
const DIAGNOSTIC_DEBOUNCE_MS = 200;
const DIAGNOSTIC_RETRY_DELAYS_MS = [200, 400, 800];
const SERVER_CANCELLED = -32802;
const SOCKET_CONNECT_TIMEOUT_MS = 5000;
const SOCKET_RETRY_MS = 50;
const START_CANCELLED = Symbol("start-cancelled");
const DYNAMIC_SETTINGS = Symbol("dynamic-settings");
const DRAIN_PARTIAL_RESULTS = Symbol("drain-partial-results");

// A workspace diagnostic subscription can stay open for the whole session.
// Only finite requests get a fallback indicator; server-reported progress can
// still describe individual analysis passes on a subscription.
const REQUEST_TITLES = {
  "textDocument/completion": "Finding completions",
  "textDocument/inlineCompletion": "Finding inline completions",
  "completionItem/resolve": "Resolving completion",
  "textDocument/hover": "Loading hover",
  "textDocument/signatureHelp": "Loading signature help",
  "textDocument/declaration": "Finding declaration",
  "textDocument/definition": "Finding definition",
  "textDocument/typeDefinition": "Finding type definition",
  "textDocument/implementation": "Finding implementations",
  "textDocument/references": "Finding references",
  "textDocument/documentHighlight": "Finding symbol highlights",
  "textDocument/documentSymbol": "Loading document symbols",
  "workspace/symbol": "Searching workspace symbols",
  "textDocument/formatting": "Formatting document",
  "textDocument/rangeFormatting": "Formatting selection",
  "textDocument/rangesFormatting": "Formatting selections",
  "textDocument/onTypeFormatting": "Formatting input",
  "textDocument/rename": "Renaming symbol",
  "textDocument/prepareRename": "Preparing rename",
  "textDocument/codeAction": "Loading code actions",
  "codeAction/resolve": "Resolving code action",
  "textDocument/inlayHint": "Loading inlay hints",
  "inlayHint/resolve": "Resolving inlay hint",
  "textDocument/codeLens": "Loading code lenses",
  "codeLens/resolve": "Resolving code lens",
  "textDocument/documentLink": "Loading document links",
  "documentLink/resolve": "Resolving document link",
  "textDocument/documentColor": "Finding document colors",
  "textDocument/colorPresentation": "Loading color presentations",
  "textDocument/foldingRange": "Loading folding ranges",
  "textDocument/selectionRange": "Loading selection ranges",
  "textDocument/linkedEditingRange": "Finding linked ranges",
  "textDocument/diagnostic": "Checking document",
  "textDocument/semanticTokens/full": "Highlighting document",
  "textDocument/semanticTokens/full/delta": "Updating highlighting",
  "textDocument/semanticTokens/range": "Highlighting selection",
  "textDocument/prepareCallHierarchy": "Loading call hierarchy",
  "callHierarchy/incomingCalls": "Finding incoming calls",
  "callHierarchy/outgoingCalls": "Finding outgoing calls",
  "textDocument/prepareTypeHierarchy": "Loading type hierarchy",
  "typeHierarchy/supertypes": "Finding supertypes",
  "typeHierarchy/subtypes": "Finding subtypes",
  "workspace/executeCommand": "Running command",
};
const ACTIVITY_DELAY_MS = 400;
const PROGRESS_CAPABILITIES = {
  "textDocument/prepareRename": "textDocument/rename",
  "textDocument/rangesFormatting": "textDocument/rangeFormatting",
  "callHierarchy/incomingCalls": "textDocument/prepareCallHierarchy",
  "callHierarchy/outgoingCalls": "textDocument/prepareCallHierarchy",
  "typeHierarchy/supertypes": "textDocument/prepareTypeHierarchy",
  "typeHierarchy/subtypes": "textDocument/prepareTypeHierarchy",
};

// Rejects if `promise` has not settled within `ms`. The timer is cleared either
// way: a pending one keeps the process alive, and every caller here is on a
// path that is trying to let something go.
function withTimeout(promise, ms, operation) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_resolve, reject) => {
      const message = operation
        ? `${operation} timed out after ${ms}ms`
        : `Timed out after ${ms}ms`;
      timer = setTimeout(() => reject(new Error(message)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

// Methods an aborted request abandons quietly, without `$/cancelRequest`.
// `$/cancelRequest` is advisory, and for these two it buys nothing: a server
// supersedes find-all-references on its own as soon as the replacement lands,
// and a command is a mutation that nobody gains from stopping half way.
//
// It also costs. Pyright answers both by first awaiting
// `window/workDoneProgress/create`; a cancellation arriving during that round
// trip leaves its `CancelAfter` holding a cancellation source it never read the
// token of, and the handler's next call to `cancel()` throws
// `this._token.cancel is not a function` — for every later request of that
// method, until the server is restarted. The policy lives here rather than at
// the call sites because every request but `initialize` and `shutdown` passes
// through, including the `request` this package hands to other packages.
const ABANDON_QUIETLY = new Set(["textDocument/references", "workspace/executeCommand"]);

module.exports = class ServerSession {
  constructor(manager, adapter, rootPath, launch, startup = null) {
    this.manager = manager;
    this.adapter = adapter;
    this.rootPath = rootPath;
    this.launch = launch;
    // A restart preflights these values while the old server is still healthy.
    // Direct starts pass no snapshot and resolve the same values here.
    this.startup = startup;
    // Every project folder this session answers for. More than one only when
    // the server declared multi-root support and adopted the rest.
    this.folders = new Set([rootPath]);
    this.documentSync = new (require("./session/session-documents"))(this);
    this.projectionResponses = new WeakMap();
    this.workspaceProjectionContexts = new WeakMap();
    this.workspaceRenameTargets = new WeakMap();
    this.progressTitles = new Map();
    this.clientProgressTokens = new Map();
    this.retiredProgressTokens = new Set();
    this.diagnosticTimers = new Map();
    this.workspaceDiagnosticTimer = null;
    this.workspaceDiagnosticPromise = null;
    this.workspaceDiagnosticQueued = false;
    this.workspaceDiagnosticResultIds = new Map();
    this.workspaceDiagnosticStates = new Map();
    this.workspaceDiagnosticItemCount = 0;
    this.diagnosticProviderDefinitions = new Map();
    this.diagnosticReports = new Map();
    this.diagnosticPublications = new Map();
    this.diagnosticGeneration = 0;
    this.diagnosticRevision = 0;
    this.diagnosticChanges = new Map();
    this.activeDocumentDiagnosticPulls = 0;
    this.partialResults = new Map();
    this.partialRequestControllers = new Set();
    this.partialResultCounter = 0;
    this.emitter = new Emitter();
    this.subscriptions = new CompositeDisposable();
    this.state = "starting";
    this.stateError = null;
    // `stop()` is single-flight. It is assigned before the first state event is
    // emitted so even a listener that calls stop reentrantly joins the same
    // teardown instead of starting a second protocol exchange.
    this.stopPromise = null;
    this.startCancelled = false;
    this.startCancellation = new Promise((resolve) => (this.resolveStartCancellation = resolve));
    this.startFailure = null;
    this.failureHandled = false;
    this.processExited = false;
    this.processError = null;
    this.processScope = "child";
    this.processTermination = null;
    this.reportedProcessRetirement = false;
    this.socket = null;
    this.capabilities = {};
    // How often this server has been restarted, and how many of those restarts
    // came one after another without it ever staying up in between. A restart
    // builds a new session, so the manager carries both onto the replacement —
    // see `LanguageServerManager#scheduleRestart`, which is what keeps a server
    // that dies on every start from being restarted for ever.
    this.restartCount = 0;
    this.failureCount = 0;
    // When the handshake finished, or null while it has not. A server that
    // never reached `running` has proved nothing about its own health, and one
    // that stayed up for a while has: that is the difference between a crash
    // loop and a server that had a bad afternoon.
    this.runningSince = null;
  }
  get documents() {
    return this.documentSync.items;
  }
  onDidChangeState(fn) {
    return this.emitter.on("did-change-state", fn);
  }
  // Notifications this client registers no handler of its own for. The ones it
  // does handle reach their consumers through the manager instead.
  onNotification(fn) {
    return this.emitter.on("notification", fn);
  }
  setState(state, error) {
    if (state === "running") this.runningSince = Date.now();
    this.state = state;
    if (["stopping", "stopped", "failed"].includes(state)) this.cancelDiagnosticPublications();
    this.stateError = error || null;
    this.emitter.emit("did-change-state", { session: this, state, error });
    this.manager.didChangeSession(this, error);
  }
  // Everything the connection has to say about itself — traffic traces, write
  // failures, handler faults — lands in this server's log buffer.
  logger() {
    const log = (message) => this.manager.log(this, message);
    return { error: log, warn: log, info: log, log };
  }
  applyTrace() {
    if (this.state === "starting" || this.state === "running")
      this.connection?.setTrace(lumine.config.get("ide.trace"));
  }
  async start() {
    if (!this.continueStart()) return;
    const workDoneToken = `ide-start-${crypto.randomUUID()}`;
    this.clientProgressTokens.set(workDoneToken, { title: "Starting", cancellable: false });
    this.manager.beginActivity(this, workDoneToken, {
      title: "Starting",
      delay: ACTIVITY_DELAY_MS,
    });
    let finishingStartup;
    try {
      // Let the controller assign session.ready and stop the session if it
      // loses demand in this turn, before launching a child process.
      await Promise.resolve();
      if (!this.continueStart()) return;
      const { command, cwd = this.rootPath, env = {}, transport = "stdio" } = this.launch;
      if (!command) throw new Error(`Adapter ${this.adapter.id} returned no server command`);
      if (transport !== "ipc" && usesWindowsCommandShell(command)) this.processScope = "tree";
      const options = {
        cwd,
        env: require("./server-resolver").mergeEnvironment(process.env, env),
        windowsHide: true,
        shell: false,
      };
      const rpc = {
        logger: this.logger(),
        fileCancellationFolder: this.launch.fileCancellationFolder,
      };
      this.process = spawnServer(ChildProcess, this.launch, options);
      if (transport === "ipc") {
        this.watchProcess({ logStdout: true });
        this.connection = RpcConnection.ipc(this.process, rpc);
      } else if (transport === "socket") {
        this.watchProcess({ logStdout: true });
        const connected = await this.awaitDuringStart(() =>
          this.connectSocket(this.launch.host || "127.0.0.1", this.launch.port),
        );
        if (!this.continueStart()) return;
        this.socket = connected;
        this.connection = RpcConnection.socket(this.socket, rpc);
      } else {
        this.watchProcess();
        this.connection = RpcConnection.stdio(this.process, rpc);
      }
      if (!this.continueStart()) return;
      this.installClientHandlers();
      this.applyTrace();
      this.connection.listen();
      const rootUri = C.pathToUri(this.rootPath);
      const initializationOptions = this.startup
        ? this.startup.initializationOptions
        : await this.awaitDuringStart(() =>
            this.adapter.getInitializationOptions?.(this.configurationContext()),
          );
      if (!this.continueStart()) return;
      let clientCapabilities;
      const result = await withTimeout(
        this.awaitDuringStart(() => {
          clientCapabilities = this.manager.buildClientCapabilities();
          return this.connection.request("initialize", {
            processId: process.pid,
            clientInfo: { name: "Lumine", version: lumine.application.getVersion() },
            locale: navigator.language,
            rootUri,
            workspaceFolders: this.startup?.workspaceFolders ?? this.manager.workspaceFolders(this),
            capabilities: clientCapabilities,
            initializationOptions,
            workDoneToken,
          });
        }),
        INITIALIZE_TIMEOUT_MS,
        "Language server initialize",
      );
      if (!this.continueStart()) return;
      // The initialize token expires with its response. Continue tracking
      // client setup separately while settings and adapter hooks finish.
      this.retireProgressToken(workDoneToken);
      finishingStartup = this.manager.beginActivity(this, Symbol("startup"), {
        title: "Starting",
        delay: ACTIVITY_DELAY_MS,
      });
      this.capabilities =
        this.adapter.transformServerCapabilities?.(result.capabilities) ||
        result.capabilities ||
        {};
      const encoding = this.capabilities.positionEncoding;
      if (encoding && encoding !== "utf-16")
        throw new Error(
          `${this.adapter.displayName} chose unsupported position encoding '${encoding}'`,
        );
      this.serverInfo = result.serverInfo;
      await this.awaitDuringStart(() => this.connection.notify("initialized", {}));
      if (!this.continueStart()) return;
      // Some servers already request their settings on initialized. A second
      // notification restarts workspace analysis before the first completion.
      if (
        this.launch.pullsInitialSettings !== true ||
        clientCapabilities.workspace?.configuration !== true
      ) {
        await this.pushSettings(this.startup ? this.startup.settings : DYNAMIC_SETTINGS);
        if (!this.continueStart()) return;
      }
      const initializedNotifications = await this.awaitDuringStart(() =>
        this.adapter.getInitializedNotifications?.({
          session: this,
          rootPath: this.rootPath,
          rootUri,
        }),
      );
      if (!this.continueStart()) return;
      if (initializedNotifications != null && !Array.isArray(initializedNotifications))
        throw new TypeError("getInitializedNotifications must return an array");
      for (const notification of initializedNotifications || []) {
        if (!notification || typeof notification.method !== "string")
          throw new TypeError("An initialized notification must name its method");
        await this.awaitDuringStart(() =>
          this.connection.notify(notification.method, notification.params),
        );
        if (!this.continueStart()) return;
      }
      this.startup = null;
      this.setState("running");
      this.refreshDiagnostics();
    } catch (error) {
      // Stopping a half-started session closes its connection and rejects any
      // pending initialize request. That is cancellation, not a start failure.
      if ((this.state === "stopping" || this.state === "stopped") && !this.startFailure) return;
      const failure =
        this.processError ||
        this.startFailure ||
        (this.state === "failed" ? this.stateError || error : error);
      // A failed hook, handshake, or capability check must not leave the
      // process alive until the manager notices. Manager cleanup joins this
      // same single-flight stop, so ownership remains coordinated.
      try {
        await this.stop();
      } catch (stopError) {
        this.manager.log(this, `Unable to clean up failed start: ${stopError.message}`);
      }
      throw failure;
    } finally {
      this.retireProgressToken(workDoneToken);
      finishingStartup?.dispose();
    }
  }
  awaitDuringStart(operation) {
    if (this.startCancelled) return Promise.resolve(START_CANCELLED);
    const pending = Promise.resolve().then(operation);
    return Promise.race([pending, this.startCancellation]);
  }
  cancelStart() {
    if (this.startCancelled) return;
    this.startCancelled = true;
    this.resolveStartCancellation(START_CANCELLED);
  }
  continueStart() {
    if (this.startFailure) throw this.startFailure;
    if (this.state === "starting") return true;
    if (this.state === "stopping" || this.state === "stopped") return false;
    throw (
      this.stateError ||
      new Error(`Language server cannot finish starting from state '${this.state}'`)
    );
  }
  watchProcess({ logStdout = false } = {}) {
    this.process.stderr?.on("data", (chunk) => this.manager.log(this, chunk.toString()));
    if (logStdout)
      this.process.stdout?.on("data", (chunk) => this.manager.log(this, chunk.toString()));
    this.process.on("error", (error) => this.onProcessError(error));
    this.process.once("exit", (code, signal) => this.onProcessExit(code, signal));
  }
  async connectSocket(host, port) {
    const deadline = Date.now() + SOCKET_CONNECT_TIMEOUT_MS;
    let lastError;
    while (!this.startCancelled && !this.startFailure) {
      const socket = net.connect({ host, port });
      this.socket = socket;
      try {
        await this.awaitSocket(socket);
        return socket;
      } catch (error) {
        lastError = error;
        socket.destroy();
        if (!["ECONNREFUSED", "ENOENT"].includes(error.code) || Date.now() >= deadline) throw error;
        await new Promise((resolve) => setTimeout(resolve, SOCKET_RETRY_MS));
      }
    }
    throw (
      this.startFailure || lastError || new Error("Language server socket connection cancelled")
    );
  }
  awaitSocket(socket) {
    return new Promise((resolve, reject) => {
      let connected = false;
      const cleanup = () => {
        socket.removeListener("connect", onConnect);
        socket.removeListener("error", onError);
        socket.removeListener("close", onClose);
      };
      const onConnect = () => {
        connected = true;
        cleanup();
        resolve();
      };
      const onError = (error) => {
        cleanup();
        reject(error);
      };
      const onClose = () => {
        if (connected) return;
        cleanup();
        reject(new Error("Language server socket closed before connecting"));
      };
      socket.once("connect", onConnect);
      socket.once("error", onError);
      socket.once("close", onClose);
    });
  }
  configurationContext() {
    return require("./workspace-configuration").configurationContext(
      this.rootPath,
      this.launch,
      this,
    );
  }
  async pushSettings(settings = DYNAMIC_SETTINGS) {
    if (this.state !== "starting" && this.state !== "running") return;
    if (settings === DYNAMIC_SETTINGS) {
      settings = await this.awaitDuringStart(() =>
        require("./workspace-configuration").readSettings(
          this.adapter,
          this.configurationContext(),
        ),
      );
      if (settings === START_CANCELLED) return;
    }
    if (!this.connection || (this.state !== "starting" && this.state !== "running")) return;
    const sent = await this.awaitDuringStart(() =>
      this.connection.notify("workspace/didChangeConfiguration", { settings }),
    );
    if (sent === START_CANCELLED) return;
    if (this.state === "running") this.refreshDiagnostics();
  }
  needsDocumentTransform(editor) {
    return this.documentSync.needsDocumentTransform(editor);
  }
  projectionForEditor(editor) {
    const uri = this.manager.uriForEditor?.(editor);
    return uri ? (this.documents.get(C.uriKey(uri))?.projection ?? null) : null;
  }
  prepareDocumentProjection(document) {
    return this.documentSync.prepareDocumentProjection(document);
  }
  documentText(document) {
    return this.documentSync.documentText(document);
  }
  currentDocumentProjection(editor) {
    return this.documentSync.currentDocumentProjection(editor);
  }
  mapTextEdits(edits, editor, uri, projection = this.projectionForEditor(editor)) {
    if (!projection)
      return edits.map((edit) => ({
        ...edit,
        newText: this.documentSync.restoreDocumentText(edit.newText, editor, uri),
      }));
    const mapped = projection.mapEdits(edits);
    if (!mapped) throw new Error("Language server edits touch protected or stale document text");
    return mapped;
  }
  responseProjection(result) {
    return result && typeof result === "object"
      ? (this.projectionResponses.get(result)?.projection ?? null)
      : null;
  }
  captureWorkspaceProjectionContext(edit, contexts = this.currentProjectionContexts()) {
    if (edit && typeof edit === "object") this.workspaceProjectionContexts.set(edit, contexts);
    return edit;
  }
  currentProjectionContexts() {
    return this.documentSync.documentMap(
      [...this.documents]
        .filter(([, document]) => document.projection)
        .map(([key, document]) => [key, { document, projection: document.projection }]),
    );
  }
  workspaceProjectionContext(edit, uri) {
    return this.workspaceProjectionContexts.get(edit)?.get(C.uriKey(uri));
  }
  workspaceRenameTargetState(edit) {
    return this.workspaceRenameTargets.get(edit);
  }
  isResponseCurrent(result) {
    const context = result && typeof result === "object" && this.projectionResponses.get(result);
    return (
      !context ||
      (this.documentSync.isCurrentDocument(context.document) &&
        context.projection?.isCurrent?.() !== false)
    );
  }
  rememberProjectionResponse(result, original, document, projection) {
    if (result && typeof result === "object" && projection)
      this.projectionResponses.set(result, { original, document, projection });
    return result;
  }
  projectionForEdits(editor, uri) {
    return this.documentSync.projectionForEdits(editor, uri);
  }
  withTemporaryDocument(item, callback, options) {
    return this.documentSync.withTemporaryDocument(item, callback, options);
  }

  isTemporaryDocumentUri(uri) {
    return this.documentSync.isTemporaryDocumentUri(uri);
  }
  mapCompletionItem(item, editor, uri, projection, previousItem, list) {
    if (!projection) return item;
    if (!projection.isCurrent()) return null;
    if (previousItem) {
      const previous = this.projectionResponses.get(previousItem);
      if (!previous || previous.projection !== projection || !this.isResponseCurrent(previousItem))
        return null;
      item = {
        ...previous.original,
        ...Object.fromEntries(Object.entries(item).filter(([, value]) => value !== undefined)),
      };
    }
    const edits = [];
    const edit = item.textEdit;
    if (edit?.range) edits.push({ oldRange: C.rangeFromLsp(edit.range), newText: edit.newText });
    else if (edit?.insert || edit?.replace) {
      for (const value of [edit.insert, edit.replace].filter(Boolean))
        if (!projection.mapEdits([{ oldRange: C.rangeFromLsp(value), newText: edit.newText }]))
          return null;
    }
    for (const extra of item.additionalTextEdits || [])
      edits.push({ oldRange: C.rangeFromLsp(extra.range), newText: extra.newText });
    const mapped = edits.length ? projection.mapEdits(edits) : edits;
    if (!mapped) return null;
    const next = { ...item };
    let index = 0;
    if (edit?.range) {
      const primary = mapped[index++];
      next.textEdit = {
        ...edit,
        range: C.rangeToLsp(Range.fromObject(primary.oldRange)),
        newText: primary.newText,
      };
    } else if (edit?.insert || edit?.replace) {
      next.textEdit = { ...edit };
      for (const key of ["insert", "replace"])
        if (edit[key]) next.textEdit[key] = Projections.fromServerRange(projection, edit[key]);
    }
    if (item.additionalTextEdits)
      next.additionalTextEdits = mapped.slice(index).map((entry) => ({
        range: C.rangeToLsp(Range.fromObject(entry.oldRange)),
        newText: entry.newText,
      }));
    // The response already captured its document. Keep that owner for every
    // row without decoding the same file or notebook URI thousands of times.
    const document =
      this.projectionResponses.get(list)?.document ?? this.documents.get(C.uriKey(uri));
    return this.rememberProjectionResponse(next, item, document, projection);
  }
  canRenewCompletionResponse(result, editor, uri, projection) {
    const previous = this.projectionResponses.get(result);
    const document = this.documents.get(C.uriKey(uri));
    return (
      previous?.document === document &&
      document?.editor === editor &&
      this.documentSync.isCurrentDocument(document) &&
      document.projection === projection &&
      Projections.usesOriginalText(previous?.projection) &&
      Projections.usesOriginalText(projection) &&
      projection.isCurrent()
    );
  }
  rememberCompletionResponse(result, editor, uri, projection) {
    const document = this.documents.get(C.uriKey(uri));
    return document?.editor === editor && document.projection === projection
      ? this.rememberProjectionResponse(result, result, document, projection)
      : null;
  }
  renewCompletionItem(item, editor, uri, projection, position, growth, list) {
    if (!list) {
      if (!this.canRenewCompletionResponse(item, editor, uri, projection)) return null;
      if (!projection.ownsPosition([position.row, position.column + growth])) return null;
      list = item;
    }
    // The provider validates the list before and after the synchronous pass.
    // A row, including a resolved one, must belong to that same generation.
    const previous = this.projectionResponses.get(item);
    const owner = this.projectionResponses.get(list);
    if (
      !previous ||
      !owner ||
      previous.document !== owner.document ||
      previous.projection !== owner.projection
    )
      return null;
    const { original } = previous;
    if (!original.textEdit && !original.additionalTextEdits)
      return this.rememberProjectionResponse({ ...original }, original, owner.document, projection);
    const compare = (point) => point.line - position.row || point.character - position.column;
    const shift = (point, atCursor) =>
      point.line === position.row &&
      (point.character > position.column || (atCursor && point.character === position.column))
        ? { ...point, character: point.character + growth }
        : point;
    const primaryRange = (range) => {
      if (
        range.start.line !== position.row ||
        range.end.line !== position.row ||
        compare(range.start) > 0 ||
        compare(range.end) < 0
      )
        return null;
      return { start: shift(range.start, false), end: shift(range.end, true) };
    };
    const next = { ...original };
    if (original.textEdit) {
      next.textEdit = { ...original.textEdit };
      for (const key of ["range", "insert", "replace"]) {
        if (!original.textEdit[key]) continue;
        const range = primaryRange(original.textEdit[key]);
        if (!range) return null;
        next.textEdit[key] = range;
      }
    }
    if (original.additionalTextEdits) {
      next.additionalTextEdits = [];
      for (const edit of original.additionalTextEdits) {
        // An extra edit may move with text after the caret, but may not span
        // the newly typed prefix or insert at the same point as the primary.
        if (
          compare(edit.range.start) <= 0 &&
          (compare(edit.range.end) > 0 ||
            (compare(edit.range.start) === 0 && compare(edit.range.end) === 0))
        )
          return null;
        next.additionalTextEdits.push({
          ...edit,
          range: { start: shift(edit.range.start, true), end: shift(edit.range.end, false) },
        });
      }
    }
    return this.mapCompletionItem(next, editor, uri, projection, null, list);
  }
  isCurrentDocument(document) {
    return this.documentSync.isCurrentDocument(document);
  }

  restoreDocumentText(text, editor, uri) {
    return this.documentSync.restoreDocumentText(text, editor, uri);
  }
  // A document is only open while an editor holds it, so a report that outlives
  // one — or names a related document nobody opened — passes the editor as
  // undefined rather than skipping the hook.
  transformDiagnostics(diagnostics, uri, document) {
    const mapped = Projections.mapDiagnostics(document?.projection, diagnostics);
    for (const diagnostic of mapped) {
      if (diagnostic.relatedInformation)
        diagnostic.relatedInformation = diagnostic.relatedInformation.flatMap((item) => {
          const owner = this.documents.get(C.uriKey(item.location.uri))?.projection;
          const range = Projections.fromServerRange(owner, item.location.range);
          return range ? [{ ...item, location: { ...item.location, range } }] : [];
        });
    }
    return (
      this.adapter.transformDiagnostics?.(mapped, {
        editor: document?.editor,
        uri,
        session: this,
      }) ?? mapped
    );
  }
  // True when the session can serve the given request method for the editor.
  // A feature its adapter has switched off is refused before the capability is
  // consulted, so a disabled server is never asked. `feature` names it
  // explicitly for the requests that serve more than one — see METHOD_FEATURES.
  // Dynamic registrations take precedence over the static server capability.
  supports(method, editor, feature = METHOD_FEATURES[method]) {
    if (method === "textDocument/rangesFormatting")
      return (
        this.supports("textDocument/rangeFormatting", editor, feature) &&
        this.capabilityOptions("textDocument/rangeFormatting", editor)?.rangesSupport === true
      );
    // A null feature is an explicit capability-only query used while retiring
    // a closed document's cached reports; ordinary feature discovery is gated.
    if (editor && feature !== null && !Budget.editorAvailable(editor)) return false;
    if (!featureEnabled(this.adapter, feature, editor)) return false;
    if (method === "workspace/diagnostic")
      return this.diagnosticProviders(editor).some(({ options }) => options.workspaceDiagnostics);
    if (method === "textDocument/diagnostic") return this.diagnosticProviders(editor).length > 0;
    const dynamic = this.manager.dynamicSupport(this, method, editor);
    if (dynamic === true) return true;
    const field = STATIC_CAPABILITIES[method];
    return field ? !!this.staticCapability(method, editor) : dynamic !== false;
  }
  // The options a capability was declared with — a semantic-token legend, the
  // characters that trigger completion or signature help, whether a rename can
  // be prepared. `supports()` answers whether a method is served; this answers
  // how, and has to look in the same two places.
  //
  // A server that registers dynamically declares nothing statically, so reading
  // `capabilities` alone finds an empty object: Tinymist registers its semantic
  // tokens that way, and the legend was missed entirely, which left the feature
  // silently doing nothing for it.
  capabilityOptions(method, editor) {
    const dynamic = this.manager.dynamicOptions(this, method, editor);
    if (dynamic) return dynamic;
    const declared = this.staticCapability(method, editor);
    return declared && typeof declared === "object" ? declared : undefined;
  }
  staticCapability(method, editor) {
    const field = STATIC_CAPABILITIES[method];
    const declared = field ? this.capabilities[field] : undefined;
    if (
      editor &&
      declared?.documentSelector &&
      !this.manager.selectorMatches(declared.documentSelector, this, editor)
    )
      return undefined;
    return declared;
  }
  canExecuteCommand(command, editor) {
    if (!command || typeof command !== "string") return false;
    const staticCommands = this.capabilities.executeCommandProvider?.commands;
    if (Array.isArray(staticCommands) && staticCommands.includes(command)) return true;
    for (const registration of registrationsFor(this.manager, this, "workspace/executeCommand")) {
      const options = registration.registerOptions;
      if (
        options?.documentSelector &&
        !this.manager.selectorMatches(options.documentSelector, this, editor)
      )
        continue;
      if (Array.isArray(options?.commands) && options.commands.includes(command)) return true;
    }
    return false;
  }
  installClientHandlers() {
    this.connection.onError((error) => {
      this.manager.log(this, error.stack || error.message);
      this.failSession(error);
    });
    this.subscriptions.add(this.connection.onClose(() => this.onConnectionClose()));
    this.connection.onOtherNotification((method, params) => {
      try {
        const handled = this.adapter.handleServerNotification?.(method, params, { session: this });
        handled?.catch?.((error) => this.manager.log(this, error.stack || error.message));
      } catch (error) {
        this.manager.log(this, error.stack || error.message);
      }
      this.emitter.emit("notification", { session: this, method, params });
    });
    this.connection.onNotification("textDocument/publishDiagnostics", (params) =>
      this.manager.publishDiagnostics(this, params),
    );
    this.connection.onNotification("window/logMessage", ({ message }) =>
      this.manager.log(this, message),
    );
    this.connection.onNotification("window/showMessage", ({ type, message }) =>
      this.manager.showMessage(type, message, this),
    );
    this.connection.onNotification("$/progress", (params) => {
      const partial = this.partialResults.get(params.token);
      if (partial) partial(params.value);
      else this.manager.handleProgress(this, params);
    });
    this.connection.onRequest("workspace/configuration", (params) =>
      require("./workspace-configuration").workspaceConfiguration(
        this.adapter,
        params.items,
        this.configurationContext(),
      ),
    );
    this.connection.onRequest("workspace/applyEdit", ({ edit, label }) =>
      this.manager.applyWorkspaceEditDetailed(
        this.captureWorkspaceProjectionContext(edit),
        label,
        this,
      ),
    );
    this.connection.onRequest("workspace/workspaceFolders", () =>
      this.manager.workspaceFolders(this),
    );
    this.connection.onRequest("window/workDoneProgress/create", () => null);
    this.connection.onRequest("client/registerCapability", (params) => {
      this.manager.registerCapabilities(this, params.registrations);
      return null;
    });
    this.connection.onRequest("client/unregisterCapability", (params) => {
      this.manager.unregisterCapabilities(this, params.unregisterations || params.unregistrations);
      return null;
    });
    this.connection.onRequest("window/showMessageRequest", ({ type, message, actions = [] }) =>
      this.manager.showMessageRequest(type, message, actions, this),
    );
    this.connection.onRequest("window/showDocument", (params) => this.manager.showDocument(params));
    // Server-initiated refresh requests: acknowledge with null and let the
    // manager route them to the feature modules that hold the stale data.
    for (const [method, kind] of [
      ["workspace/codeLens/refresh", "codeLens"],
      ["workspace/semanticTokens/refresh", "semanticTokens"],
      ["workspace/inlayHint/refresh", "inlayHint"],
    ]) {
      this.connection.onRequest(method, () => {
        this.manager.requestRefresh(this, kind);
        return null;
      });
    }
    this.connection.onRequest("workspace/diagnostic/refresh", () => {
      this.refreshDiagnostics();
      return null;
    });
    if (this.adapter.handleServerRequest) {
      this.connection.onOtherRequest((method, params) =>
        this.adapter.handleServerRequest(method, params, { session: this }),
      );
    }
  }
  // Keyed by `uriKey` so a server's own spelling of the same file finds this
  // entry; `document.uri` keeps the spelling this client sends on the wire.
  openEditor(editor) {
    return this.documentSync.openEditor(editor);
  }

  waitForDocumentSync(document, signal) {
    return this.documentSync.waitForDocumentSync(document, signal);
  }

  scheduleDiagnostics(document, delay = DIAGNOSTIC_DEBOUNCE_MS) {
    const key = C.uriKey(document.uri);
    // Notebook cells are never pulled: their diagnostics ride the notebook
    // push channel, and a server can answer a cell pull with an empty full
    // report that contradicts its own pushes — ruff does, wiping the cell's
    // messages the moment typing pauses.
    if (
      this.state !== "running" ||
      document.notebook ||
      !this.supports("textDocument/diagnostic", document.editor)
    ) {
      clearTimeout(this.diagnosticTimers.get(key));
      this.diagnosticTimers.delete(key);
      return;
    }
    clearTimeout(this.diagnosticTimers.get(key));
    this.diagnosticTimers.set(
      key,
      setTimeout(() => {
        this.diagnosticTimers.delete(key);
        void this.pullDiagnostics(document).catch((error) =>
          this.reportDiagnosticPublicationError(error),
        );
      }, delay),
    );
  }

  refreshDiagnostics() {
    if (this.state !== "running") return;
    for (const document of this.documents.values()) this.scheduleDiagnostics(document, 0);
    this.scheduleWorkspaceDiagnostics(0);
  }

  // Each registration owns an independent diagnostic source and result-id
  // stream. Dynamic registrations govern the method even when none matches
  // this editor. A separately advertised static source remains independent;
  // only an identical identifier and selector make it the same source.
  diagnosticProviders(editor) {
    const registrations = registrationsFor(this.manager, this, "textDocument/diagnostic");
    const matching = registrations
      .filter(
        (item) =>
          !editor ||
          !item.registerOptions?.documentSelector ||
          this.manager.selectorMatches(item.registerOptions.documentSelector, this, editor),
      )
      .map((item) => ({
        key: `dynamic:${item.id}`,
        options: item.registerOptions || {},
      }));
    const declared = this.capabilities.diagnosticProvider;
    if (!declared) return matching;
    const options = typeof declared === "object" ? declared : {};
    if (
      editor &&
      options.documentSelector &&
      !this.manager.selectorMatches(options.documentSelector, this, editor)
    )
      return matching;
    if (
      matching.some(
        ({ options: dynamic }) =>
          dynamic.identifier === options.identifier &&
          JSON.stringify(dynamic.documentSelector ?? null) ===
            JSON.stringify(options.documentSelector ?? null),
      )
    )
      return matching;
    return [...matching, { key: "static", options }];
  }

  rememberDiagnosticProviders(providers) {
    // Both document and workspace capability checks run on every keystroke.
    // Only the retained definitions need a serialized copy of the options.
    for (const provider of providers)
      if (!this.diagnosticProviderDefinitions.has(provider.key))
        this.diagnosticProviderDefinitions.set(provider.key, JSON.stringify(provider.options));
  }

  diagnosticReportIsCurrent(uri, version, incoming) {
    const document = this.documents.get(C.uriKey(uri));
    const editor = document?.editor ?? this.manager.editorForDiagnosticUri?.(this, uri);
    if (editor?.getGrammar?.() === lumine.grammars.nullGrammar) return false;
    if (document?.temporary || this.documentSync.isTemporaryDocumentUri(uri)) return false;
    // An unversioned push can arrive between a local edit and the replacement
    // projection. Keep the accepted source and result ID until the server can
    // supply usable positions. A full, empty withdrawal needs no mapping.
    if (
      (incoming?.items?.length || incoming?.kind === "unchanged") &&
      document?.projection?.isCurrent() === false
    )
      return false;
    if (version == null || !document) return true;
    return document.notebook
      ? [
          document.version,
          document.notebook.versionFor?.(this) ?? document.notebook.version,
        ].includes(version)
      : version === document.version;
  }

  // A workspace and a document request have separate result IDs, while a
  // document report is authoritative for that provider's open document. This
  // prevents a delayed workspace report from restoring an already fixed error.
  publishCollectedDiagnostics(uri, version) {
    const key = C.uriKey(uri);
    const record = this.diagnosticReports.get(key);
    const document = this.documents.get(key);
    const unpublished = record?.unpublished;
    const projection = document?.projection;
    const publish = (prepared) => {
      // Syntax can expire during cooperative preparation without a version
      // change. An unchanged response must still be able to retry this batch.
      if (prepared.diagnostics.length && projection?.isCurrent() === false) return false;
      const accepted = this.manager.publishDiagnostics(this, { uri, version, ...prepared }, true);
      if (accepted && unpublished && record.unpublished === unpublished) {
        record.unpublished = null;
        document?.pendingDiagnosticKeys?.delete(key);
      }
      return accepted;
    };
    const reports = [];
    for (const source of record?.sources.values() || []) {
      const report =
        source.push ||
        (document && source.document ? source.document : source.workspace || source.document);
      if (
        !report ||
        (!report.items.length && !report.omittedCount) ||
        !this.diagnosticReportIsCurrent(uri, report.version)
      )
        continue;
      reports.push(report);
    }
    const count = reports.reduce((total, report) => total + report.items.length, 0);
    this.cancelDiagnosticPublication(uri);
    if (count < diagnosticPreparation.ASYNC_THRESHOLD)
      return publish(diagnosticPreparation.collect(reports));

    // The manager only knows about accepted publications. Track pending
    // spellings on their wire document, even if preparation is later cancelled.
    if (unpublished && document?.editors) (document.pendingDiagnosticKeys ??= new Set()).add(key);
    const documentVersion = document?.version;
    const notebookVersion = document?.notebook?.versionFor?.(this) ?? document?.notebook?.version;
    const buffer = document?.editor?.getBuffer?.();
    const revision = buffer?.getTextRevision?.();
    const generation = this.diagnosticGeneration;
    const controller = new AbortController();
    const subscriptions = new CompositeDisposable();
    const job = { controller, subscriptions };
    const publications = (this.diagnosticPublications ||= new Map());
    publications.set(key, job);
    const current = () =>
      publications.get(key) === job &&
      !controller.signal.aborted &&
      !this.manager.tearingDown &&
      !["stopping", "stopped", "failed"].includes(this.state) &&
      (!(this.manager.adapters instanceof Map) ||
        this.manager.adapters.get(this.adapter?.id) === this.adapter) &&
      generation === this.diagnosticGeneration &&
      this.diagnosticReports.get(key) === record &&
      this.documents.get(key) === document &&
      document?.version === documentVersion &&
      document?.projection === projection &&
      (document?.notebook?.versionFor?.(this) ?? document?.notebook?.version) === notebookVersion &&
      document?.editor?.getBuffer?.() === buffer &&
      !buffer?.isDestroyed?.() &&
      buffer?.getTextRevision?.() === revision;
    const cancel = () => this.cancelDiagnosticPublication(uri, job);
    for (const event of ["onDidApplyChanges", "onDidChangePath", "onDidDestroy"])
      if (buffer?.[event]) subscriptions.add(buffer[event](cancel));
    if (this.manager.onDidChangeAdapters)
      subscriptions.add(
        this.manager.onDidChangeAdapters(() => {
          if (!current()) cancel();
        }),
      );

    // Small reports retain their synchronous boolean contract. Large reports
    // return a Promise<boolean>: false when superseded, otherwise the atomic
    // manager publication result. Explicit awaiters still receive failures.
    const pending = Promise.resolve()
      .then(() =>
        current()
          ? diagnosticPreparation.prepare(reports, {
              signal: controller.signal,
              isCurrent: current,
            })
          : null,
      )
      .then((prepared) => (prepared && current() ? publish(prepared) : false))
      .finally(() => {
        if (publications.get(key) === job) publications.delete(key);
        subscriptions.dispose();
      });
    // Notifications and refresh callbacks may deliberately ignore the promise.
    // Observe that boundary without replacing the promise returned to callers;
    // even a broken log listener must not create another unhandled rejection.
    void pending.catch((error) => this.reportDiagnosticPublicationError(error));
    return pending;
  }

  reportDiagnosticPublicationError(error) {
    try {
      const logged = this.manager.log?.(
        this,
        `Unable to prepare diagnostics: ${error?.message ?? error}`,
      );
      void Promise.resolve(logged).catch(() => {});
    } catch {
      // Reporting a failed background publication must never reject itself.
    }
  }

  cancelDiagnosticPublication(uri, expected) {
    const key = C.uriKey(uri);
    const job = this.diagnosticPublications?.get(key);
    if (!job || (expected && expected !== job)) return;
    this.diagnosticPublications.delete(key);
    job.controller.abort();
    job.subscriptions.dispose();
  }

  cancelDiagnosticPublications() {
    for (const key of this.diagnosticPublications?.keys() || [])
      this.cancelDiagnosticPublication(key);
  }

  retirePendingBufferDiagnostics(document) {
    const keys = document.pendingDiagnosticKeys;
    if (!keys?.size) return;
    delete document.pendingDiagnosticKeys;
    for (const key of keys) {
      const record = this.diagnosticReports.get(key);
      if (!record?.unpublished) continue;
      this.cancelDiagnosticPublication(key);
      this.markDiagnosticDocumentChanged(key);
      // The next provider publication merges raw sources again. Keep the
      // independent project report and its result ID, never the old buffer.
      for (const [provider, source] of record.sources) {
        if (source.workspace) record.sources.set(provider, { workspace: source.workspace });
        else record.sources.delete(provider);
      }
      if (!record.sources.size) this.diagnosticReports.delete(key);
    }
  }

  cacheDiagnosticReport(uri, report, version, providerKey, channel) {
    if (
      !report ||
      !["full", "unchanged"].includes(report.kind) ||
      !this.diagnosticReportIsCurrent(uri, version, report)
    )
      return false;
    const key = C.uriKey(uri);
    const record = this.diagnosticReports.get(key) || { uri, sources: new Map() };
    const source = record.sources.get(providerKey) || {};
    const previous = source[channel];
    const changed = this.diagnosticReportChanges(uri, report, version, providerKey, channel);
    const revision = channel === "document" ? ++this.diagnosticRevision : undefined;
    if (report.kind === "unchanged") {
      if (!previous) return false;
      source[channel] = { ...previous, version, revision };
    } else {
      // Workspace slots belong to retained reports across partial responses and
      // refreshes. An update can reuse its own slots, even at full capacity.
      const workspace = channel === "workspace";
      const previousSize = workspace ? (previous?.items.length ?? 0) : 0;
      const limit = workspace
        ? Math.min(
            DOCUMENT_LIMIT,
            WORKSPACE_LIMIT - this.workspaceDiagnosticItemCount + previousSize,
          )
        : DOCUMENT_LIMIT;
      const retained = retainDiagnosticReport(report.items, limit);
      source[channel] = { version, revision, ...retained };
      if (workspace) this.workspaceDiagnosticItemCount += retained.items.length - previousSize;
    }
    if (changed) {
      record.unpublished = {};
      this.cancelDiagnosticPublication(uri);
    }
    record.uri = uri;
    record.sources.set(providerKey, source);
    this.diagnosticReports.set(key, record);
    return true;
  }
  diagnosticReportChanges(uri, report, version, providerKey, channel) {
    if (report?.kind !== "unchanged") return true;
    const key = C.uriKey(uri);
    const record = this.diagnosticReports.get(key);
    const cached = record?.sources.get(providerKey)?.[channel];
    // A report can already own a result ID when preparation was cancelled.
    return (
      !cached ||
      (cached.version ?? null) !== (version ?? null) ||
      Boolean(record.unpublished && !this.diagnosticPublications?.has(key))
    );
  }

  publishPushedDiagnostics(params) {
    if (
      !this.cacheDiagnosticReport(
        params.uri,
        { kind: "full", items: params.diagnostics },
        params.version,
        "push",
        "push",
      )
    )
      return false;
    return this.publishCollectedDiagnostics(params.uri, params.version);
  }

  // Kept as the common report entry point for direct callers. Pull batches use
  // the cache primitive and publish once after all of their providers settle.
  publishDiagnosticReport(uri, report, version, providerKey = "static", channel = "document") {
    if (!this.cacheDiagnosticReport(uri, report, version, providerKey, channel)) return false;
    return this.publishCollectedDiagnostics(uri, version);
  }

  clearDiagnosticReportsForUri(uri) {
    this.cancelDiagnosticPublication(uri);
    this.markDiagnosticDocumentChanged(uri);
    const key = C.uriKey(uri);
    this.documents.get(key)?.pendingDiagnosticKeys?.delete(key);
    for (const source of this.diagnosticReports.get(key)?.sources.values() || [])
      this.workspaceDiagnosticItemCount -= source.workspace?.items.length ?? 0;
    this.diagnosticReports.delete(key);
    for (const state of this.workspaceDiagnosticStates.values()) {
      state.resultIds.delete(key);
      this.workspaceDiagnosticResultIds.delete(`${state.key}:${key}`);
    }
  }

  // Keep marks only while a pull can still return related diagnostics. Closed
  // URIs remain marked through that pull, including a close and reopen at v1.
  markDiagnosticDocumentChanged(uri) {
    if (this.activeDocumentDiagnosticPulls)
      this.diagnosticChanges.set(this.documents.key(uri), ++this.diagnosticRevision);
  }

  // In-flight results cannot cross a registration change. Unchanged sources
  // keep their caches and IDs; replacing or withdrawing a source removes only
  // its reports and cancels its old workspace subscription.
  resetDiagnosticPullState(registrationIds = []) {
    const touched = new Set(
      [...this.diagnosticPublications.keys()].map((key) => this.diagnosticReports.get(key).uri),
    );
    this.diagnosticGeneration++;
    this.cancelDiagnosticPublications();
    for (const timer of this.diagnosticTimers.values()) clearTimeout(timer);
    this.diagnosticTimers.clear();
    clearTimeout(this.workspaceDiagnosticTimer);
    this.workspaceDiagnosticTimer = null;
    const definitions = new Map(
      this.diagnosticProviders().map(({ key, options }) => [key, JSON.stringify(options)]),
    );
    const removed = new Set(
      [...this.diagnosticProviderDefinitions]
        .filter(([key, value]) => definitions.get(key) !== value)
        .map(([key]) => key),
    );
    for (const id of registrationIds) removed.add(`dynamic:${id}`);
    this.diagnosticProviderDefinitions = definitions;
    for (const record of this.diagnosticReports.values()) {
      for (const key of removed) {
        const source = record.sources.get(key);
        if (!source) continue;
        this.workspaceDiagnosticItemCount -= source.workspace?.items.length ?? 0;
        record.sources.delete(key);
        record.unpublished = {};
        touched.add(record.uri);
      }
    }
    for (const document of this.documents.values()) {
      document.diagnosticAbortController?.abort();
      for (const key of removed) document.diagnosticResultIds?.delete(key);
      delete document.diagnosticResultId;
    }
    for (const [key, state] of this.workspaceDiagnosticStates) {
      state.queued = false;
      state.controller?.abort();
      if (removed.has(key)) this.workspaceDiagnosticStates.delete(key);
    }
    this.rebuildWorkspaceDiagnosticResultIds();
    for (const uri of touched) this.publishCollectedDiagnostics(uri);
    this.refreshDiagnostics();
  }

  supportsWorkspaceDiagnostics() {
    return (
      this.state === "running" &&
      this.diagnosticProviders().some(({ options }) => options.workspaceDiagnostics) &&
      this.manager.featureEnabledForAdapter(this.adapter, "diagnostics")
    );
  }

  scheduleWorkspaceDiagnostics(delay = DIAGNOSTIC_DEBOUNCE_MS) {
    clearTimeout(this.workspaceDiagnosticTimer);
    this.workspaceDiagnosticTimer = null;
    if (!this.supportsWorkspaceDiagnostics()) {
      for (const state of this.workspaceDiagnosticStates.values()) {
        state.queued = false;
        state.controller?.abort();
      }
      return;
    }
    this.workspaceDiagnosticTimer = setTimeout(() => {
      this.workspaceDiagnosticTimer = null;
      this.pullWorkspaceDiagnostics();
    }, delay);
  }

  workspaceDiagnosticState(providerKey = "static") {
    let state = this.workspaceDiagnosticStates.get(providerKey);
    if (!state) {
      state = {
        key: providerKey,
        resultIds: new Map(),
        promise: null,
        queued: false,
        controller: null,
      };
      this.workspaceDiagnosticStates.set(providerKey, state);
    }
    return state;
  }

  rebuildWorkspaceDiagnosticResultIds() {
    this.workspaceDiagnosticResultIds.clear();
    for (const state of this.workspaceDiagnosticStates.values())
      for (const [uri, result] of state.resultIds)
        this.workspaceDiagnosticResultIds.set(`${state.key}:${uri}`, result);
  }

  processWorkspaceDiagnosticItems(items, providerKey = "static", isCurrent = () => true) {
    const state = this.workspaceDiagnosticState(providerKey);
    const generation = this.diagnosticGeneration;
    const current = () =>
      generation === this.diagnosticGeneration &&
      this.workspaceDiagnosticStates.get(providerKey) === state &&
      isCurrent();
    const process = async () => {
      let deadline = performance.now() + 5;
      const yieldIfNeeded = async () => {
        if (performance.now() < deadline) return;
        await new Promise((resolve) => setImmediate(resolve));
        deadline = performance.now() + 5;
      };
      for (const report of items || []) {
        if (!current()) return;
        const changed =
          report?.uri &&
          this.diagnosticReportChanges(
            report.uri,
            report,
            report.version,
            providerKey,
            "workspace",
          );
        if (
          report?.uri &&
          this.cacheDiagnosticReport(report.uri, report, report.version, providerKey, "workspace")
        ) {
          const key = C.uriKey(report.uri);
          const aggregateKey = `${providerKey}:${key}`;
          if (typeof report.resultId === "string") {
            const result = { uri: report.uri, value: report.resultId };
            state.resultIds.set(key, result);
            this.workspaceDiagnosticResultIds.set(aggregateKey, result);
          } else if (report.kind === "full") {
            state.resultIds.delete(key);
            this.workspaceDiagnosticResultIds.delete(aggregateKey);
          }
          // Publish raw storage before yielding. A feature switch can cancel
          // the remaining batch; every result ID already accepted must still
          // have a stored report to restore after an unchanged response.
          if (changed) {
            const publication = this.publishCollectedDiagnostics(report.uri, report.version);
            if (publication?.then) await publication;
          }
        }
        // Calling the helper only when the budget expires keeps small reports
        // synchronous, while actual workspace bursts yield to input and paint.
        if (performance.now() >= deadline) await yieldIfNeeded();
      }
    };
    // Partial and final reports remain ordered across slices. Every full and
    // unchanged report advances its own protocol stream before presentation.
    const pending = state.processing ? state.processing.then(process, process) : process();
    state.processing = pending;
    pending.then(
      () => {
        if (state.processing === pending) state.processing = null;
      },
      () => {
        if (state.processing === pending) state.processing = null;
      },
    );
    return pending;
  }

  previousWorkspaceDiagnosticResultIds(providerKey, identifier) {
    if (providerKey === undefined) return [...this.workspaceDiagnosticResultIds.values()];
    // A previous ID is an optimization. Omitted URIs can return full reports,
    // and their last accepted diagnostics stay visible until replaced.
    const results = this.workspaceDiagnosticStates.get(providerKey)?.resultIds.values() || [];
    const previous = [];
    const { MAX_MESSAGE_UNITS, MAX_VALUES } = require("./protocol/message-budget");
    const resultIdLimit = Math.floor((MAX_VALUES - 32) / 6);
    let units = MAX_MESSAGE_UNITS - 65536 - 6 * (identifier?.length ?? 0);
    for (const result of results) {
      if (previous.length === resultIdLimit) break;
      const cost = 6 * (result.uri.length + result.value.length) + 64;
      if (cost > units) continue;
      units -= cost;
      previous.push(result);
    }
    return previous;
  }

  async requestDiagnosticsWithRetry(request, current, signal) {
    let retry = 0;
    while (current()) {
      try {
        return await request();
      } catch (error) {
        if (error?.code !== SERVER_CANCELLED) throw error;
        if (
          error.data?.retriggerRequest === false ||
          retry === DIAGNOSTIC_RETRY_DELAYS_MS.length ||
          !current()
        )
          return;
        await require("node:timers/promises").setTimeout(
          DIAGNOSTIC_RETRY_DELAYS_MS[retry++],
          undefined,
          { signal },
        );
      }
    }
  }

  async requestWorkspaceDiagnostics(provider, state, current, signal) {
    const token = `ide-workspace-diagnostic-${++this.partialResultCounter}`;
    const { identifier } = provider.options;
    const params = {
      previousResultIds: this.previousWorkspaceDiagnosticResultIds(provider.key, identifier),
      partialResultToken: token,
    };
    if (identifier !== undefined) params.identifier = identifier;
    this.partialResults.set(token, (partial) => {
      if (current())
        this.processWorkspaceDiagnosticItems(partial?.items, provider.key, current).catch(
          (error) => {
            if (current())
              this.manager.log(this, `Unable to process workspace diagnostics: ${error.message}`);
          },
        );
    });
    try {
      const report = await this.request("workspace/diagnostic", params, {
        signal,
        diagnosticProvider: provider.options,
      });
      if (current())
        await this.processWorkspaceDiagnosticItems(report?.items, provider.key, current);
    } finally {
      this.partialResults.delete(token);
      // A cancelled subscription may already have delivered partial reports.
      // Finish accepting those before a retry reads their previous result IDs.
      await state.processing?.catch(() => {});
    }
  }

  async pullWorkspaceDiagnosticProvider(provider) {
    const state = this.workspaceDiagnosticState(provider.key);
    if (state.promise) {
      state.queued = true;
      return state.promise;
    }
    const generation = this.diagnosticGeneration;
    const controller = new AbortController();
    state.controller = controller;
    const current = () =>
      this.state === "running" &&
      generation === this.diagnosticGeneration &&
      this.workspaceDiagnosticStates.get(provider.key) === state &&
      !controller.signal.aborted &&
      this.supportsWorkspaceDiagnostics();
    const pending = (async () => {
      try {
        await this.requestDiagnosticsWithRetry(
          () => this.requestWorkspaceDiagnostics(provider, state, current, controller.signal),
          current,
          controller.signal,
        );
      } catch (error) {
        if (current())
          this.manager.log(this, `Unable to pull workspace diagnostics: ${error.message}`);
      }
    })();
    state.promise = pending;
    try {
      await pending;
    } finally {
      if (state.promise === pending) {
        state.promise = null;
        state.controller = null;
      }
      if (state.queued && this.workspaceDiagnosticStates.get(provider.key) === state) {
        state.queued = false;
        this.scheduleWorkspaceDiagnostics(0);
      }
    }
  }

  async pullWorkspaceDiagnostics() {
    if (!this.supportsWorkspaceDiagnostics()) return;
    const providers = this.diagnosticProviders().filter(
      ({ options }) => options.workspaceDiagnostics,
    );
    this.rememberDiagnosticProviders(providers);
    const pending = Promise.all(
      providers.map((provider) => this.pullWorkspaceDiagnosticProvider(provider)),
    );
    this.workspaceDiagnosticPromise = pending;
    try {
      await pending;
    } finally {
      if (this.workspaceDiagnosticPromise === pending) this.workspaceDiagnosticPromise = null;
    }
  }

  async pullDiagnostics(document) {
    const key = C.uriKey(document.uri);
    if (
      this.state !== "running" ||
      document.notebook ||
      this.documents.get(key) !== document ||
      !this.supports("textDocument/diagnostic", document.editor)
    )
      return;
    const providers = this.diagnosticProviders(document.editor);
    this.rememberDiagnosticProviders(providers);
    const version = document.version;
    const source = document.editor?.getBuffer?.();
    const textRevision = source?.getTextRevision?.();
    const pathRevision = source?.getPathRevision?.();
    const generation = this.diagnosticGeneration;
    const sequence = (document.diagnosticPullSequence = (document.diagnosticPullSequence || 0) + 1);
    document.diagnosticAbortController?.abort();
    const controller = new AbortController();
    document.diagnosticAbortController = controller;
    const { signal } = controller;
    const current = () =>
      !signal.aborted &&
      this.state === "running" &&
      this.documents.get(key) === document &&
      document.version === version &&
      document.editor?.getBuffer?.() === source &&
      source?.getTextRevision?.() === textRevision &&
      source?.getPathRevision?.() === pathRevision &&
      this.diagnosticGeneration === generation &&
      document.diagnosticPullSequence === sequence &&
      this.supports("textDocument/diagnostic", document.editor);
    const resultIds = (document.diagnosticResultIds ||= new Map());
    this.activeDocumentDiagnosticPulls++;
    try {
      const results = await Promise.all(
        providers.map(async (provider) => {
          try {
            return await this.requestDiagnosticsWithRetry(
              async () => {
                const revision = this.diagnosticRevision;
                const params = { textDocument: { uri: document.uri } };
                if (provider.options.identifier !== undefined)
                  params.identifier = provider.options.identifier;
                const previous = resultIds.get(provider.key);
                if (previous !== undefined) params.previousResultId = previous;
                const report = await this.request("textDocument/diagnostic", params, {
                  signal,
                  diagnosticProvider: provider.options,
                  editor: document.editor,
                });
                return { provider, report, revision };
              },
              current,
              signal,
            );
          } catch (error) {
            if (current()) this.manager.log(this, `Unable to pull diagnostics: ${error.message}`);
          }
        }),
      );
      if (current())
        await this.publishDocumentDiagnosticResults(document, version, providers, results);
    } finally {
      if (document.diagnosticAbortController === controller)
        document.diagnosticAbortController = null;
      if (--this.activeDocumentDiagnosticPulls === 0) this.diagnosticChanges.clear();
    }
  }

  async publishDocumentDiagnosticResults(document, version, providers, results) {
    const resultIds = document.diagnosticResultIds;
    const touched = new Map();
    for (const result of results) {
      if (!result?.report) continue;
      const { provider, report, revision } = result;
      const changed = this.diagnosticReportChanges(
        document.uri,
        report,
        version,
        provider.key,
        "document",
      );
      if (this.cacheDiagnosticReport(document.uri, report, version, provider.key, "document")) {
        if (typeof report.resultId === "string") resultIds.set(provider.key, report.resultId);
        else if (report.kind === "full") resultIds.delete(provider.key);
        if (changed) touched.set(C.uriKey(document.uri), { uri: document.uri, version });
      }
      for (const [uri, related] of Object.entries(report?.relatedDocuments || {})) {
        const key = C.uriKey(uri);
        const cached = this.diagnosticReports.get(key)?.sources.get(provider.key)?.document;
        // A pending or failed target request has no accepted report revision,
        // while a changed buffer or a newer accepted report supersedes this one.
        if (
          (this.diagnosticChanges.get(this.documents.key(key)) ?? 0) > revision ||
          (cached?.revision ?? 0) > revision
        )
          continue;
        const owner = this.documents.get(key);
        const relatedChanged = this.diagnosticReportChanges(
          uri,
          related,
          owner?.version,
          provider.key,
          "document",
        );
        if (
          this.cacheDiagnosticReport(uri, related, owner?.version, provider.key, "document") &&
          relatedChanged
        )
          touched.set(C.uriKey(uri), { uri, version: owner?.version });
      }
    }
    if (providers.length === 1) document.diagnosticResultId = resultIds.get(providers[0].key);
    else delete document.diagnosticResultId;
    const publications = [];
    for (const { uri, version: snapshot } of touched.values()) {
      const publication = this.publishCollectedDiagnostics(uri, snapshot);
      if (publication?.then) publications.push(publication);
    }
    if (publications.length) await Promise.all(publications);
  }

  disposeDiagnosticPullState() {
    this.diagnosticGeneration++;
    this.cancelDiagnosticPublications();
    for (const document of this.documents.values()) document.diagnosticAbortController?.abort();
    for (const state of this.workspaceDiagnosticStates.values()) state.controller?.abort();
    this.workspaceDiagnosticStates.clear();
    this.diagnosticReports.clear();
    this.workspaceDiagnosticItemCount = 0;
    this.diagnosticProviderDefinitions.clear();
    this.workspaceDiagnosticResultIds.clear();
  }

  detachEditor(editor) {
    return this.documentSync.detachEditor(editor);
  }
  closeDocument(uri) {
    return this.documentSync.closeDocument(uri);
  }
  // An explicit `cancelOnServer` still wins, for a caller that knows better.
  request(method, params, options) {
    return method === "textDocument/rename"
      ? this.requestRename(params, options)
      : this.requestWithEditorLifetime(method, params, options);
  }
  async requestRename(params, options) {
    const targets = this.documents.observeIdentityChanges();
    try {
      const edit = await this.requestWithEditorLifetime("textDocument/rename", params, options);
      if (edit && typeof edit === "object")
        this.workspaceRenameTargets.set(edit, targets.hasChanged);
      return edit;
    } finally {
      targets.dispose();
    }
  }
  async requestWithEditorLifetime(method, params, options) {
    const remembered =
      params && typeof params === "object"
        ? this.projectionResponses.get(params) || this.projectionResponses.get(params.item)
        : null;
    const uri = params?.textDocument?.uri ?? params?.item?.uri ?? remembered?.document?.uri;
    const target =
      typeof uri === "string"
        ? (this.manager.editorForDiagnosticUri?.(this, uri) ?? remembered?.document?.editor)
        : null;
    const editors = [...new Set([target, options?.editor].filter(Boolean))];
    if (editors.some((editor) => editor.getGrammar?.() === lumine.grammars.nullGrammar))
      throw new Projections.StaleProjectionError();
    for (const editor of editors) Budget.assertEditorBudget(editor);
    if (!editors.length) return this.requestWithSource(method, params, options);
    options?.signal?.throwIfAborted();
    const controller = new AbortController();
    const signal = combinedSignal(controller.signal, options?.signal);
    const subscriptions = new CompositeDisposable();
    const cancel = () => {
      if (!controller.signal.aborted) controller.abort(new Projections.StaleProjectionError());
    };
    try {
      for (const editor of editors) {
        const budgetChanged = () => {
          if (!Budget.canSynchronizeEditor(editor)) cancel();
        };
        const sizeChanges = editor.getBuffer?.()?.onDidChangeText?.(budgetChanged);
        if (sizeChanges) subscriptions.add(sizeChanges);
        subscriptions.add(lumine.config.onDidChange(Budget.SETTING, budgetChanged));
        for (const [owner, event] of [
          [editor, "onDidChangeGrammar"],
          [editor, "onDidChangePath"],
          [editor, "onDidDestroy"],
        ]) {
          const subscription = owner[event]?.(cancel);
          if (subscription) subscriptions.add(subscription);
        }
      }
      signal.throwIfAborted();
      return await waitWithSignal(
        this.requestWithSource(method, params, { ...options, signal }),
        signal,
      );
    } finally {
      subscriptions.dispose();
    }
  }
  async requestWithSource(method, params, options) {
    if (typeof options?.onPartialResult === "function")
      return this.requestWithPartialResults(method, params, options);
    if (this.state !== "running")
      return Promise.reject(new Error("Language server is not running"));
    const remembered =
      params &&
      typeof params === "object" &&
      (this.projectionResponses.get(params) || this.projectionResponses.get(params.item));
    const document = params?.textDocument?.uri
      ? (this.documentSync.temporaryDocuments.size &&
          this.documentSync.temporaryDocuments.get(
            this.documentSync.temporaryDocumentKey(params.textDocument.uri),
          )) ||
        this.documents.get(C.uriKey(params.textDocument.uri))
      : (remembered?.document ?? null);
    if (
      (this.adapter.getDocumentProjection || this.adapter.transformDocumentText) &&
      params?.textDocument?.uri &&
      !document
    )
      throw new Error("Language server document is closed");
    const sourceEditor =
      params?.textDocument?.uri && document?.editors
        ? (options?.editor ?? this.documentSync.editorForUri(document, params.textDocument.uri))
        : null;
    if (sourceEditor) this.documentSync.useEditor(document, sourceEditor);
    const sourceBuffer = sourceEditor?.getBuffer?.();
    const sourceRevision = sourceBuffer?.getTextRevision();
    const pathRevision = sourceBuffer?.getPathRevision?.();
    let sourceVersion = document?.version;
    const guardSource = () => {
      options?.signal?.throwIfAborted();
      if (
        sourceEditor &&
        (!this.documentSync.isCurrentDocument(document) ||
          sourceEditor.isDestroyed?.() ||
          sourceEditor.getBuffer?.() !== sourceBuffer ||
          sourceBuffer?.getPathRevision?.() !== pathRevision ||
          sourceBuffer?.getTextRevision() !== sourceRevision ||
          document.version !== sourceVersion ||
          (document.editor !== sourceEditor &&
            (document.editor.getBuffer() !== sourceEditor.getBuffer() ||
              this.documentSync.needsDocumentTransform(sourceEditor))))
      )
        throw new Projections.StaleProjectionError();
    };
    if (document && !document.temporary) {
      await this.documentSync.waitForDocumentSync(document, options?.signal);
      if (!this.documentSync.isCurrentDocument(document))
        throw new Error("Language server document is closed");
      // Synchronizing a new syntax generation may advance the wire version
      // without editing the source. Own that synchronized version, while the
      // buffer revision still rejects edits made during preparation.
      sourceVersion = document.version;
      guardSource();
    }
    if (this.state !== "running") throw new Error("Language server is not running");
    const projection = remembered?.projection ?? document?.projection;
    if (remembered && !this.isResponseCurrent(params.item || params))
      throw new Projections.StaleProjectionError();
    let outbound;
    try {
      outbound = remembered
        ? params.item
          ? { ...params, item: remembered.original }
          : remembered.original
        : Projections.toServerParams(projection, params);
    } catch (error) {
      // Preserve the legacy per-range fallback when one selection lies outside
      // the projection. Sending only the mapped selections would handle a
      // different request from the one the user made.
      if (
        error.code === "PROJECTION_POSITION_EXCLUDED" &&
        method !== "textDocument/rangesFormatting"
      )
        return Projections.emptyResult(method);
      throw error;
    }
    if (document && outbound?.textDocument?.uri)
      outbound = {
        ...outbound,
        textDocument: { ...outbound.textDocument, uri: document.uri },
      };
    if (method === "textDocument/rename" && this.adapter.resolveRenameTarget) {
      if (projection && projection.isIdentity !== true)
        throw new Error("Canonical rename targets require an identity document projection.");
      const sourceVersion = document?.version;
      const target = await this.adapter.resolveRenameTarget(
        { uri: outbound.textDocument.uri, position: outbound.position },
        { session: this, editor: document?.editor, signal: options?.signal },
      );
      if (options?.signal?.aborted)
        throw options.signal.reason || new Error("Rename target lookup was cancelled.");
      if (
        document &&
        (!this.documentSync.isCurrentDocument(document) || document.version !== sourceVersion)
      )
        throw new Projections.StaleProjectionError();
      if (target === null) return null;
      if (target !== undefined) {
        if (
          typeof target.uri !== "string" ||
          !Number.isInteger(target.position?.line) ||
          target.position.line < 0 ||
          !Number.isInteger(target.position?.character) ||
          target.position.character < 0
        )
          throw new Error("The adapter returned an invalid rename target.");
        const targetDocument = this.documents.get(C.uriKey(target.uri));
        if (targetDocument?.projection && targetDocument.projection.isIdentity !== true)
          throw new Error("Canonical rename targets cannot enter a projected document.");
        outbound = {
          ...outbound,
          textDocument: { ...outbound.textDocument, uri: target.uri },
          position: target.position,
        };
      }
    }
    const needsWorkspaceContexts = [
      "textDocument/rename",
      "textDocument/codeAction",
      "codeAction/resolve",
      "workspace/willCreateFiles",
      "workspace/willRenameFiles",
      "workspace/willDeleteFiles",
    ].includes(method);
    const crossDocumentRead = [
      "workspace/symbol",
      "workspaceSymbol/resolve",
      "textDocument/definition",
      "textDocument/declaration",
      "textDocument/typeDefinition",
      "textDocument/implementation",
      "textDocument/references",
      "callHierarchy/incomingCalls",
      "callHierarchy/outgoingCalls",
    ].includes(method);
    if (needsWorkspaceContexts || crossDocumentRead) {
      const targets = [...this.documentSync.projectedDocuments];
      await Promise.all(
        targets.map((target) => this.documentSync.waitForDocumentSync(target, options?.signal)),
      );
      guardSource();
      if (targets.some((target) => !this.documentSync.isCurrentDocument(target)))
        throw new Projections.StaleProjectionError();
    }
    const workspaceContexts = needsWorkspaceContexts ? this.currentProjectionContexts() : null;
    const readContexts =
      crossDocumentRead && this.documentSync.projectedDocuments.size
        ? this.currentProjectionContexts()
        : null;
    let prepared;
    const touched = new Set();
    if (this.adapter.prepareRequest) {
      const snapshots = this.documentSync.requestDocumentSnapshots();
      prepared = await this.adapter.prepareRequest(method, outbound, {
        session: this,
        editor: document?.editor,
        signal: options?.signal,
        getDocument: (uri) => {
          const snapshot = snapshots.get(C.uriKey(uri));
          if (snapshot) touched.add(snapshot);
          return snapshot ?? null;
        },
      });
      if (
        prepared != null &&
        (typeof prepared !== "object" ||
          (prepared.mapResult != null && typeof prepared.mapResult !== "function"))
      )
        throw new TypeError("The adapter returned an invalid prepared request.");
    }
    const guardPrepared = () => {
      if (options?.signal?.aborted)
        throw options.signal.reason || new Error("Request preparation was cancelled.");
      if (this.state !== "running") throw new Error("Language server is not running");
      if ([...touched].some((snapshot) => !snapshot.isCurrent()))
        throw new Projections.StaleProjectionError();
    };
    if (this.adapter.prepareRequest) guardPrepared();
    let wireParams = prepared && Object.hasOwn(prepared, "params") ? prepared.params : outbound;
    const wireDocument = wireParams?.textDocument?.uri
      ? this.documents.get(wireParams.textDocument.uri)
      : null;
    if (wireDocument)
      wireParams = {
        ...wireParams,
        textDocument: { ...wireParams.textDocument, uri: wireDocument.uri },
      };
    guardSource();
    const wireResult = await this.requestWithProgress(
      method,
      wireParams,
      options,
      document?.editor,
    );
    // Keep source/projection guards around asynchronous partial conversion too.
    if (options?.[DRAIN_PARTIAL_RESULTS]) await options[DRAIN_PARTIAL_RESULTS]();
    guardSource();
    const result = prepared?.mapResult ? await prepared.mapResult(wireResult) : wireResult;
    if (this.adapter.prepareRequest) guardPrepared();
    if (
      [
        "textDocument/rename",
        "workspace/willCreateFiles",
        "workspace/willRenameFiles",
        "workspace/willDeleteFiles",
      ].includes(method)
    )
      this.captureWorkspaceProjectionContext(result, workspaceContexts);
    if (["textDocument/codeAction", "codeAction/resolve"].includes(method))
      for (const action of Array.isArray(result) ? result : [result])
        if (action?.edit) this.captureWorkspaceProjectionContext(action.edit, workspaceContexts);
    const projectionForReadUri = (uri) => {
      if (!readContexts) {
        if (document && uri === document.uri && !document.temporary) return document.projection;
        return this.documents.get(uri)?.projection;
      }
      const context = readContexts.get(C.uriKey(uri));
      if (
        context &&
        (!this.documentSync.isCurrentDocument(context.document) || !context.projection.isCurrent())
      )
        throw new Projections.StaleProjectionError();
      return context?.projection;
    };
    if (!projection) {
      if (readContexts)
        return Projections.mapReadResult(
          result,
          projectionForReadUri,
          "",
          (mapped, original, owner) =>
            this.rememberProjectionResponse(
              mapped,
              original,
              this.documents.get(C.uriKey(original.uri || original.location?.uri)),
              owner,
            ),
        );
      return result;
    }
    if (!projection.isCurrent() || !this.documentSync.isCurrentDocument(document))
      throw new Projections.StaleProjectionError();
    if (
      method.includes("semanticTokens") ||
      method.includes("diagnostic") ||
      [
        "textDocument/completion",
        "textDocument/inlineCompletion",
        "completionItem/resolve",
        "textDocument/rename",
        "textDocument/codeAction",
        "codeAction/resolve",
        "textDocument/formatting",
        "textDocument/rangeFormatting",
        "textDocument/rangesFormatting",
        "textDocument/onTypeFormatting",
        "textDocument/willSaveWaitUntil",
      ].includes(method)
    ) {
      return this.rememberProjectionResponse(result, result, document, projection);
    }
    const remember = (mapped, original, owner) =>
      this.rememberProjectionResponse(mapped, original, document, owner);
    if (method === "textDocument/documentSymbol" && Array.isArray(result))
      return Projections.mapDocumentSymbols(
        result,
        projectionForReadUri,
        document.uri,
        remember,
        () => {
          guardSource();
          if (
            document.projection !== projection ||
            !projection.isCurrent() ||
            !this.documentSync.isCurrentDocument(document)
          )
            throw new Projections.StaleProjectionError();
        },
      );
    return Projections.mapReadResult(result, projectionForReadUri, document.uri, remember);
  }
  // Keep partial packets local to their request. The callback queue preserves
  // wire order, and a final response cannot overtake asynchronous conversion.
  async requestWithPartialResults(method, params, options) {
    const token = `ide-partial-${crypto.randomUUID()}`;
    const controller = new AbortController();
    const signal = combinedSignal(options.signal, controller.signal);
    const connection = this.connection;
    let pending = Promise.resolve();
    let failure;
    let accepting = true;
    let draining;
    const current = () => {
      signal.throwIfAborted();
      if (
        this.state !== "running" ||
        this.connection !== connection ||
        !this.partialResults.has(token)
      )
        throw new Error("Language server session changed during partial results");
    };
    const consume = (partial) => {
      if (!accepting) return;
      pending = pending
        .then(async () => {
          current();
          await options.onPartialResult(partial);
          current();
        })
        .catch((error) => {
          failure ||= error;
          controller.abort(error);
        });
    };
    const drain = () => {
      accepting = false;
      return (draining ||= waitWithSignal(pending, signal));
    };
    this.partialResults.set(token, consume);
    this.partialRequestControllers.add(controller);
    try {
      current();
      const result = await waitWithSignal(
        this.request(
          method,
          { ...params, partialResultToken: token },
          {
            ...options,
            onPartialResult: undefined,
            signal,
            [DRAIN_PARTIAL_RESULTS]: drain,
          },
        ),
        signal,
      );
      if (!draining) await drain();
      if (failure) throw failure;
      current();
      return result;
    } finally {
      accepting = false;
      this.partialResults.delete(token);
      this.partialRequestControllers.delete(controller);
      controller.abort();
    }
  }
  cancelPartialRequests() {
    for (const controller of this.partialRequestControllers)
      controller.abort(new Error("Language server session stopped during partial results"));
    this.partialRequestControllers.clear();
  }
  async requestWithProgress(method, params, options, editor) {
    const title = REQUEST_TITLES[method];
    const capabilityMethod = method.startsWith("textDocument/semanticTokens/")
      ? "textDocument/semanticTokens"
      : PROGRESS_CAPABILITIES[method] || method;
    const capability =
      options?.diagnosticProvider ??
      (method === "workspace/executeCommand"
        ? this.manager.dynamicOptions(this, method, editor) ||
          this.capabilities.executeCommandProvider
        : this.capabilityOptions(capabilityMethod, editor));
    const supportsToken =
      capability?.workDoneProgress === true &&
      !method.endsWith("/resolve") &&
      method !== "textDocument/onTypeFormatting";
    const cancelOnServer = options?.cancelOnServer ?? !ABANDON_QUIETLY.has(method);
    if (!title && !supportsToken && params?.workDoneToken == null)
      return this.connection.request(method, params, { cancelOnServer, ...options });

    const token = params?.workDoneToken ?? `ide-request-${crypto.randomUUID()}`;
    this.retiredProgressTokens.delete(token);
    const controller = new AbortController();
    const signal = combinedSignal(options?.signal, controller.signal);
    const activity = {
      title: title || "Working",
      cancellable: cancelOnServer,
      cancel: () => controller.abort(),
    };
    this.clientProgressTokens.set(token, activity);
    if (title) this.manager.beginActivity(this, token, { ...activity, delay: ACTIVITY_DELAY_MS });
    try {
      // Clone parameters: providers and projection mappings may retain the
      // caller's object. Only methods whose capability advertises progress get
      // a new protocol token; the fallback also works with silent servers.
      const outbound =
        supportsToken && params?.workDoneToken == null
          ? { ...params, workDoneToken: token }
          : params;
      return await this.connection.request(method, outbound, {
        ...options,
        cancelOnServer,
        signal,
      });
    } finally {
      this.retireProgressToken(token, activity);
    }
  }
  retireProgressToken(token, expected) {
    if (expected && this.clientProgressTokens.get(token) !== expected) return;
    this.clientProgressTokens.delete(token);
    this.manager.endActivity(this, token);
    // An abandoned RPC can still emit progress before the server notices its
    // cancellation. It must not recreate a finished operation. Bound this
    // history because completion requests can number in the thousands.
    this.retiredProgressTokens.add(token);
    if (this.retiredProgressTokens.size > 512)
      this.retiredProgressTokens.delete(this.retiredProgressTokens.values().next().value);
  }
  notify(method, params) {
    if (this.state === "running") this.connection.notify(method, params);
  }
  openNotebook(notebookDocument, cellTextDocuments = []) {
    this.notify("notebookDocument/didOpen", { notebookDocument, cellTextDocuments });
  }
  changeNotebook(notebookDocument, change) {
    this.notify("notebookDocument/didChange", { notebookDocument, change });
  }
  saveNotebook(notebookDocument) {
    this.notify("notebookDocument/didSave", { notebookDocument });
  }
  closeNotebook(notebookDocument, cellTextDocuments = []) {
    this.notify("notebookDocument/didClose", { notebookDocument, cellTextDocuments });
  }
  adoptNotebookCell(cell) {
    return this.documentSync.adoptNotebookCell(cell);
  }
  releaseNotebookCell(uri) {
    return this.documentSync.releaseNotebookCell(uri);
  }
  isProcessRetired() {
    const child = this.process;
    if (!child) return true;
    if (this.processScope === "tree" && !(this.processExited && child.pid == null)) {
      // The command interpreter can exit while the termination helper still
      // owns its descendants. Quarantine the route until that attempt ends.
      const result = this.processTermination?.result;
      return result?.exited === true && !result.error;
    }
    return this.processExited || child.exitCode != null || child.signalCode != null;
  }
  reportProcessRetirement() {
    if (this.reportedProcessRetirement || !this.isProcessRetired()) return;
    this.reportedProcessRetirement = true;
    this.manager.didExitProcess?.(this);
  }
  terminateProcess(graceMs = 0) {
    let attempt = this.processTermination;
    if (!attempt || attempt.result?.error) this.processTermination = attempt = {};
    const operation = terminateOwnedProcess(this.process, {
      scope: this.processScope,
      graceMs,
      timeoutMs: FINAL_EXIT_TIMEOUT_MS,
      sweepTimeoutMs: PROCESS_TREE_SWEEP_TIMEOUT_MS,
    });
    if (attempt.operation !== operation) {
      attempt.operation = operation;
      attempt.completion = operation.then((result) => {
        attempt.result = result;
        this.reportProcessRetirement();
        if (this.processScope === "tree" && result.exited && !result.verified && !result.error)
          this.manager.log(this, "The launcher exited before its process tree could be verified.");
        return result;
      });
    }
    return attempt.completion;
  }
  settleProcessExit() {
    if (this.processExited) return;
    this.processExited = true;
    this.reportProcessRetirement();
  }
  onProcessExit(code, signal) {
    this.settleProcessExit();
    this.failSession(new Error(`Server exited (${code ?? signal})`));
  }
  onProcessError(error) {
    this.processError ||= error;
    // A failed spawn has no process that could later emit exit. Settle its
    // waiter here; errors from an existing process still require physical exit.
    if (this.process?.pid == null) this.settleProcessExit();
    this.failSession(error);
  }
  onConnectionClose() {
    // A failed spawn closes its synthetic stdio streams as well as emitting the
    // child error. Let the more useful ENOENT/EACCES become the one terminal
    // cause rather than racing it with a generic connection message.
    if (this.process && this.process.pid == null && !this.processError) return;
    this.failSession(new Error(`${this.adapter.displayName} connection closed`));
  }
  failSession(error) {
    if (this.failureHandled || this.state === "stopping" || this.state === "stopped") return;
    this.failureHandled = true;
    this.startFailure = error;
    this.cancelStart();
    for (const cleanup of [
      () => this.manager.clearProgress(this),
      () => {
        if (!this.process || this.isProcessRetired()) return;
        this.terminateProcess()
          .then(({ error }) => {
            if (error) this.manager.log(this, error.stack || error.message);
          })
          .catch((error) => this.manager.log(this, error.stack || error.message));
      },
      () => this.connection?.dispose(),
      () => this.socket?.destroy(),
    ])
      try {
        cleanup();
      } catch (cleanupError) {
        this.manager.log(this, cleanupError.stack || cleanupError.message);
      }
    try {
      this.setState("failed", error);
    } catch (stateError) {
      this.manager.log(this, stateError.stack || stateError.message);
    }
    try {
      this.manager.scheduleRestart(this);
    } catch (restartError) {
      this.manager.log(this, restartError.stack || restartError.message);
    }
  }
  // `exit` asks the server to leave on its own. Killing it in the same tick
  // breaks its stdin before it has read the frame, so wait for it to go and
  // only insist once it is clear it will not.
  async awaitExit() {
    const child = this.process;
    if (!child) return;
    if (this.processError && child.pid == null) throw this.processError;
    if (!this.processExited && child.exitCode == null && child.signalCode == null) {
      try {
        child.stdin?.end();
      } catch {
        // A closed stdin only means the graceful path is unavailable.
      }
    }
    const { error } = await this.terminateProcess(EXIT_GRACE_MS);
    if (error) throw error;
  }
  // Immediate teardown for a window that is already going, where `stop()` is no
  // use: its `shutdown`/`exit` round trip cannot finish while the environment is
  // being taken apart. Every orderly unload reaches `deactivate` and stops its
  // servers properly, so this is the net under the ones that do not — a renderer
  // that crashed and is being reloaded. A server that does not die with its
  // stdin would otherwise be orphaned, one more for every such reload, so the
  // process is killed outright instead of asked to leave. Start termination
  // before returning because nothing awaits a `will-destroy` handler.
  kill() {
    try {
      this.documentSync.dispose();
    } catch {
      /* Retire every document even if one subscription failed to dispose. */
    }
    if (this.processExited && this.isProcessRetired()) return;
    // Assigned rather than `setState`: that reports the change onward, and the
    // views it would repaint are being torn down in the same breath.
    this.state = "stopped";
    this.cancelStart();
    try {
      if (!this.process) this.settleProcessExit();
      else this.terminateProcess().catch(() => {});
    } catch {
      /* Nothing can await or report a will-destroy fallback. */
    }
    this.manager.clearProgress(this);
    for (const timer of this.diagnosticTimers.values()) clearTimeout(timer);
    this.diagnosticTimers.clear();
    clearTimeout(this.workspaceDiagnosticTimer);
    this.workspaceDiagnosticTimer = null;
    this.cancelPartialRequests();
    this.partialResults.clear();
    this.workspaceDiagnosticResultIds.clear();
    this.disposeDiagnosticPullState();
    try {
      this.connection?.dispose();
    } catch {
      /* The connection is going down with the window either way. */
    }
    try {
      this.socket?.destroy();
    } catch {
      /* The socket is going down with the window either way. */
    }
  }
  stop() {
    if (this.stopPromise) return this.stopPromise;
    if (this.state === "stopped") return (this.stopPromise = Promise.resolve());
    let resolveStop;
    let rejectStop;
    this.stopPromise = new Promise((resolve, reject) => {
      resolveStop = resolve;
      rejectStop = reject;
    });
    this.stopOnce().then(resolveStop, rejectStop);
    return this.stopPromise;
  }
  async stopOnce() {
    const wasRunning = this.state === "running";
    let stopError;
    const remember = (error) => {
      stopError ||= error;
    };
    try {
      try {
        this.manager.clearProgress(this);
      } catch (error) {
        remember(error);
      }
      try {
        this.setState("stopping");
      } catch (error) {
        remember(error);
      }
      this.cancelStart();
      for (const timer of this.diagnosticTimers.values()) clearTimeout(timer);
      this.diagnosticTimers.clear();
      clearTimeout(this.workspaceDiagnosticTimer);
      this.workspaceDiagnosticTimer = null;
      this.cancelPartialRequests();
      this.partialResults.clear();
      this.workspaceDiagnosticResultIds.clear();
      this.disposeDiagnosticPullState();
      // A socket still connecting has no JSON-RPC channel to shut down and
      // would otherwise be able to finish connecting after stop completed.
      if (!this.connection) this.socket?.destroy();
      if (wasRunning && !this.connection?.disposed && !this.processExited) {
        try {
          await withTimeout(this.connection.request("shutdown"), SHUTDOWN_TIMEOUT_MS);
        } catch {
          /* The server may already be gone, or it never answered. */
        }
      }
      // Awaited so the frame is on the wire before the process is taken down.
      if (!this.failureHandled && !this.connection?.disposed && !this.processExited) {
        try {
          await withTimeout(
            this.connection?.notify("exit") ?? Promise.resolve(),
            EXIT_NOTIFY_TIMEOUT_MS,
          );
        } catch (error) {
          // The process teardown below can still succeed. A restart may safely
          // continue once it has observed that physical exit, while an explicit
          // stop retains this failure for its caller.
          error.exitNotificationTimedOut = true;
          remember(error);
        }
      }
      try {
        await this.awaitExit();
      } catch (error) {
        remember(error);
      }
    } finally {
      try {
        this.connection?.dispose();
      } catch (error) {
        remember(error);
      }
      try {
        this.socket?.destroy();
      } catch (error) {
        remember(error);
      }
      this.socket = null;
      try {
        this.subscriptions.dispose();
      } catch (error) {
        remember(error);
      }
      try {
        this.documentSync.dispose();
      } catch (error) {
        remember(error);
      }
      this.projectionResponses = new WeakMap();
      this.workspaceProjectionContexts = new WeakMap();
      this.startup = null;
      try {
        this.manager.clearDiagnosticsForSession(this);
      } catch (error) {
        remember(error);
      }
      try {
        this.manager.clearProgress(this);
      } catch (error) {
        remember(error);
      }
      try {
        this.setState("stopped");
      } catch (error) {
        remember(error);
      }
    }
    if (stopError) throw stopError;
  }
};

module.exports.prepareServerSpawn = prepareServerSpawn;
