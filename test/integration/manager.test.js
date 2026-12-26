const useClock = require("../../spec/helpers/use-clock");
const { describe, it, mock, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const path = require("path");
const LanguageServerManager = require("../../lib/language-server-manager");
const ServerSession = require("../../lib/server-session");
const { languageIdForEditor } = require("../../lib/language-ids");
const C = require("../../lib/converters");
const { publishSession: registerFakeSession } = require("../../spec/helpers/session-fixtures");

// Lets an awaited chain that a fake-clock timer started run to its end. The
// timers are faked, so nothing here waits on real time; only the microtasks
// between one `await` and the next need letting through.
const flushPromises = async () => {
  for (let tick = 0; tick < 50; tick++) await Promise.resolve();
};
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
};
const lspRange = (row, start, end) => ({
  start: { line: row, character: start },
  end: { line: row, character: end },
});

describe("LanguageServerManager ordinary reattachment", () => {
  const file = (name) => ({ getPath: () => path.resolve(name) });

  it("bounds independent work, keeps same-file order and attaches notebooks last", async () => {
    const manager = Object.create(LanguageServerManager.prototype);
    const first = file("shared.js");
    const duplicate = file("shared.js");
    const independent = Array.from({ length: 10 }, (_, index) => file(`document-${index}.js`));
    const editors = [first, duplicate, ...independent];
    const gates = new Map(editors.map((editor) => [editor, deferred()]));
    let active = 0;
    let peak = 0;
    mock.method(lumine.workspace, "getTextEditors", () => editors);
    manager.attachEditor = mock.fn(async (editor) => {
      peak = Math.max(peak, ++active);
      await gates.get(editor).promise;
      active--;
    });
    manager.notebookDocuments = { reattachAll: mock.fn() };

    const pending = manager.reattachAll();
    await flushPromises();
    assert.equal(manager.attachEditor.mock.callCount(), 8);
    assert.ok(
      !manager.attachEditor.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, [duplicate]),
      ),
    );
    assert.equal(manager.notebookDocuments.reattachAll.mock.callCount(), 0);

    gates.get(first).resolve();
    await flushPromises();
    assert.ok(
      manager.attachEditor.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, [duplicate]),
      ),
    );
    for (const gate of gates.values()) gate.resolve();
    await pending;

    assert.equal(peak, 8);
    assert.equal(manager.attachEditor.mock.callCount(), editors.length);
    assert.equal(manager.notebookDocuments.reattachAll.mock.callCount(), 1);
  });

  it("shares the launch budget and sweeps again for requests made during a pass", async () => {
    const manager = Object.create(LanguageServerManager.prototype);
    const first = file("first.js");
    const later = file("later.js");
    const gate = deferred();
    const getTextEditorsResult = [first];
    const editors = mock.method(lumine.workspace, "getTextEditors", () => getTextEditorsResult);
    const events = [];
    manager.attachEditor = async (editor) => {
      events.push(editor);
      await gate.promise;
    };
    manager.notebookDocuments = { reattachAll: () => events.push("notebooks") };

    const pending = manager.reattachAll();
    assert.equal(manager.reattachAll(), pending);
    await flushPromises();
    assert.deepEqual(events, [first]);
    const result = [first, later];
    editors.mock.mockImplementation(() => result);
    assert.equal(manager.reattachAll(), pending);
    gate.resolve();
    await pending;

    assert.deepEqual(events, [first, "notebooks", first, later, "notebooks"]);
  });

  for (const reason of ["failure", "retirement"]) {
    it(`drains started attachments without claiming more work after ${reason}`, async () => {
      const manager = Object.create(LanguageServerManager.prototype);
      const editors = Array.from({ length: 10 }, (_, index) => file(`document-${index}.js`));
      const gates = new Map(editors.map((editor) => [editor, deferred()]));
      mock.method(lumine.workspace, "getTextEditors", () => editors);
      manager.attachEditor = mock.fn((editor) => gates.get(editor).promise);
      manager.notebookDocuments = { reattachAll: mock.fn() };
      const failure = new Error("attachment failed");
      const settled = mock.fn();

      const pending = manager.reattachAll().then(settled, settled);
      await flushPromises();
      if (reason === "failure") gates.get(editors[0]).reject(failure);
      else manager.tearingDown = true;
      await flushPromises();
      assert.equal(settled.mock.callCount(), 0);
      for (const gate of gates.values()) gate.resolve();
      await pending;

      assert.equal(manager.attachEditor.mock.callCount(), 8);
      assert.equal(manager.notebookDocuments.reattachAll.mock.callCount(), 0);
      assert.deepEqual(
        settled.mock.calls.map((call) => call.arguments),
        [[reason === "failure" ? failure : undefined]],
      );
    });
  }
});

describe("LanguageServerManager watcher recovery", () => {
  it("restarts only affected sessions once per recovery generation", () => {
    const firstRoot = path.resolve("watch-recovery-first");
    const secondRoot = path.resolve("watch-recovery-second");
    const first = { adapter: { sessionScope: "root" }, folders: new Set([firstRoot]) };
    const second = { adapter: { sessionScope: "root" }, folders: new Set([secondRoot]) };
    const workspace = { adapter: { sessionScope: "workspace" } };
    const controllers = new Map([first, second, workspace].map((session) => [session, {}]));
    const manager = Object.create(LanguageServerManager.prototype);
    manager.allSessions = () => [first, second, workspace];
    manager.controllerForSession = (session) => controllers.get(session);
    manager.invalidateDiagnosticScopes = mock.fn();
    manager.restart = mock.fn(async () => {});
    const getPathsResult = [firstRoot, secondRoot];
    mock.method(lumine.project, "getPaths", () => getPathsResult);
    manager.recoverFileWatching({ rootPaths: [firstRoot], generation: 1 });
    manager.recoverFileWatching({ rootPaths: [firstRoot], generation: 1 });
    assert.deepEqual(
      manager.restart.mock.calls.map((call) => call.arguments),
      [[first], [workspace]],
    );
    manager.recoverFileWatching({ rootPaths: [secondRoot], generation: 1 });
    assert.deepEqual(
      manager.restart.mock.calls.map((call) => call.arguments),
      [[first], [workspace], [second]],
    );
    manager.recoverFileWatching({ rootPaths: [firstRoot], generation: 2 });
    assert.equal(manager.restart.mock.callCount(), 5);
  });
});

describe("LanguageServerManager external URL documents", () => {
  let manager;

  beforeEach(() => {
    manager = Object.create(LanguageServerManager.prototype);
  });

  it("opens only supported external URL protocols", async () => {
    mock.method(lumine.shell, "openExternal", async () => {});
    mock.method(lumine.notifications, "addWarning", () => {});

    assert.deepEqual(await manager.showDocument({ uri: "https://example.com", external: true }), {
      success: true,
    });
    assert.deepEqual(
      await manager.showDocument({ uri: "mailto:issues@example.com", external: true }),
      { success: true },
    );
    assert.deepEqual(await manager.showDocument({ uri: "javascript:alert(1)", external: true }), {
      success: false,
    });

    assert.deepEqual(
      lumine.shell.openExternal.mock.calls.map((call) => call.arguments),
      [["https://example.com/"], ["mailto:issues@example.com"]],
    );
    assert.ok(
      lumine.notifications.addWarning.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, [
          "The language server requested an unsupported external URL.",
          { dismissable: true },
        ]),
      ),
    );
  });

  it("reports an operating-system failure without rejecting the LSP request", async () => {
    const error = new Error("no handler");
    const openExternalResult = error;
    mock.method(lumine.shell, "openExternal", async () => {
      throw openExternalResult;
    });
    mock.method(lumine.notifications, "addWarning", () => {});

    assert.deepEqual(await manager.showDocument({ uri: "https://example.com", external: true }), {
      success: false,
    });
    assert.ok(
      lumine.notifications.addWarning.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, [
          "Unable to open the language server URL.",
          { detail: error.message, dismissable: true },
        ]),
      ),
    );
  });
});

describe("LanguageServerManager adapters", () => {
  let manager;
  beforeEach(() => {
    manager = new LanguageServerManager();
  });
  afterEach(async () => manager.deactivate());
  it("validates adapters", () =>
    assert.throws(() => manager.registerAdapter({ id: "bad" }), { message: /grammarScopes/ }));

  it("gates automatic startup before folder adoption while allowing an existing route", async () => {
    const root = path.resolve("start-gate");
    const grammar = { scopeName: "source.test" };
    const editor = { getPath: () => path.join(root, "file.test"), getGrammar: () => grammar };
    const adapter = {
      id: "test",
      displayName: "Test",
      grammarScopes: [grammar.scopeName],
      resolveServer: mock.fn(),
      shouldStartForEditor: mock.fn(async () => false),
    };
    manager.registerAdapter(adapter);
    const existing = { state: "running" };
    const route = mock.method(manager, "sessionForRoute", () => null);
    const adopt = mock.method(manager, "adoptFolder", async () => existing);

    assert.equal(await manager.ensureSession(adapter, root, { editor }), null);
    assert.deepEqual(
      adapter.shouldStartForEditor.mock.calls.map((call) => call.arguments),
      [[editor, { rootPath: root }]],
    );
    assert.equal(adopt.mock.callCount(), 0);
    assert.equal(adapter.resolveServer.mock.callCount(), 0);

    route.mock.mockImplementation(() => existing);
    assert.equal(await manager.ensureSession(adapter, root, { editor }), existing);
    assert.equal(adapter.shouldStartForEditor.mock.callCount(), 1);

    route.mock.mockImplementation(() => null);
    assert.equal(await manager.ensureSession(adapter, root), existing);
    assert.deepEqual(
      adopt.mock.calls.map((call) => call.arguments),
      [[adapter, root]],
    );
  });

  it("validates whole-document symbol scopes as a subset of the served grammars", () => {
    const adapter = {
      id: "test",
      displayName: "Test",
      grammarScopes: ["source.test", "source.host"],
      resolveServer: async () => null,
    };
    for (const documentSymbolScopes of ["source.test", [""], [" "], [null], ["source.other"]])
      assert.throws(
        () => manager.registerAdapter({ ...adapter, documentSymbolScopes }),
        { message: /documentSymbolScopes/ },
        JSON.stringify(documentSymbolScopes),
      );
    const registration = manager.registerAdapter({
      ...adapter,
      documentSymbolScopes: ["source.test"],
    });
    assert.deepEqual(manager.adapters.get("test").documentSymbolScopes, ["source.test"]);
    registration.dispose();
    manager.registerAdapter({ ...adapter, documentSymbolScopes: [] });
    assert.deepEqual(manager.adapters.get("test").documentSymbolScopes, []);
  });
  it("rejects duplicate IDs and disposes registrations", () => {
    const adapter = {
      id: "test",
      displayName: "Test",
      grammarScopes: ["source.test"],
      resolveServer: async () => null,
    };
    const registration = manager.registerAdapter(adapter);
    assert.throws(() => manager.registerAdapter(adapter), { message: /already registered/ });
    registration.dispose();
    assert.equal(manager.adapters.has("test"), false);
  });
  it("reports which adapters cover an editor, and says when the set changes", async () => {
    // What a package that stands down while a server covers the same ground
    // reads: the registration, not a session, so it is settled before any
    // server has started.
    const adapter = {
      id: "test",
      displayName: "Test",
      grammarScopes: ["source.test"],
      resolveServer: async () => null,
    };
    const editor = { getGrammar: () => ({ scopeName: "source.test" }), getPath: () => null };
    const other = { getGrammar: () => ({ scopeName: "source.other" }), getPath: () => null };
    const changes = [];
    manager.onDidChangeAdapters((event) => changes.push(event));

    assert.deepEqual(manager.adaptersForEditor(editor), []);
    manager.registerAdapter(adapter);
    assert.deepEqual(manager.adaptersForEditor(editor), [adapter]);
    assert.deepEqual(manager.adaptersForEditor(other), []);
    assert.deepEqual(changes, [{ adapter, registered: true }]);

    await manager.unregisterAdapter(adapter);
    assert.deepEqual(manager.adaptersForEditor(editor), []);
    assert.deepEqual(changes[1], { adapter, registered: false });
  });
  it("matches every field of an adapter document selector", () => {
    const makeAdapter = (id, documentSelector) => ({
      id,
      displayName: id,
      grammarScopes: ["source.js"],
      documentSelector,
      resolveServer: async () => null,
    });
    const matching = makeAdapter("matching", [
      { language: "javascript", scheme: "file", pattern: "**/*.js" },
    ]);
    const wrongLanguage = makeAdapter("wrong-language", [{ language: "python" }]);
    const wrongScheme = makeAdapter("wrong-scheme", [{ scheme: "untitled" }]);
    manager.registerAdapter(matching);
    manager.registerAdapter(wrongLanguage);
    manager.registerAdapter(wrongScheme);
    const editor = {
      getGrammar: () => ({ scopeName: "source.js", name: "JavaScript" }),
      getPath: () => path.join("C:", "project", "file.js"),
    };
    const untitled = { ...editor, getPath: () => null };

    assert.deepEqual(manager.adaptersForEditor(editor), [matching]);
    assert.deepEqual(manager.adaptersForEditor(untitled), [wrongScheme]);
  });

  it("preserves extended globs for local adapter selectors", () => {
    const selector = [{ language: "powershell", scheme: "file", pattern: "**/!(*.ps1xml)" }];
    const adapter = {
      id: "power-shell",
      displayName: "PowerShell",
      grammarScopes: ["source.powershell"],
      languageId: "powershell",
      documentSelector: selector,
      resolveServer: async () => null,
    };
    manager.registerAdapter(adapter);
    const editorFor = (name) => ({
      getGrammar: () => ({ scopeName: "source.powershell", name: "PowerShell" }),
      getPath: () => path.join("project", name),
    });

    assert.deepEqual(manager.adaptersForEditor(editorFor("script.ps1")), [adapter]);
    assert.deepEqual(manager.adaptersForEditor(editorFor("format.ps1xml")), []);
    assert.equal(manager.selectorMatches(selector, { adapter }, editorFor("script.ps1")), false);
  });

  it("restarts instead of pushing settings when a changed key belongs to both lists", async () => {
    const adapter = {
      id: "test",
      displayName: "Test",
      grammarScopes: ["source.test"],
      resolveServer: async () => null,
      settingsKeyPaths: ["ide"],
      restartKeyPaths: ["ide.trace"],
    };
    const restartAdapterResult = Promise.resolve([]);
    mock.method(manager, "restartAdapter", () => restartAdapterResult);
    mock.method(manager, "pushSettingsForAdapter", () => {});
    const registration = manager.registerAdapter(adapter);

    lumine.config.set("ide.trace", "messages");

    assert.ok(
      manager.restartAdapter.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, [adapter, { reportErrors: true }]),
      ),
    );
    assert.equal(manager.pushSettingsForAdapter.mock.callCount(), 0);
    registration.dispose();
    lumine.config.unset("ide.trace");
  });
  it("pushes the newest dynamic settings once after a slow start reaches running", async () => {
    const rootPath = path.join(path.sep, "tmp", "project");
    const adapter = { id: "test", displayName: "Test", grammarScopes: ["source.test"] };
    const session = {
      adapter,
      rootPath,
      folders: new Set([rootPath]),
      state: "starting",
      settingsRevision: 0,
      pushSettings: mock.fn(async () => {}),
      stop: async () => {},
    };
    registerFakeSession(manager, session);
    const controller = manager.controllerForSession(session);

    manager.pushSettingsForAdapter(adapter);
    manager.pushSettingsForAdapter(adapter);
    assert.equal(session.pushSettings.mock.callCount(), 0);
    session.state = "running";
    manager.didChangeSession(session);
    await flushPromises();

    assert.equal(session.pushSettings.mock.callCount(), 1);
    assert.equal(session.settingsRevision, 2);
    assert.equal(controller.settingsPromise, null);
  });
  it("drains a settings revision bumped just before the previous guard clears", async () => {
    const pushed = deferred();
    const rootPath = path.join(path.sep, "tmp", "project");
    const adapter = { id: "test", displayName: "Test", grammarScopes: ["source.test"] };
    const session = {
      adapter,
      rootPath,
      folders: new Set([rootPath]),
      state: "running",
      settingsRevision: 0,
      pushSettings: mock.fn(() =>
        session.pushSettings.mock.callCount() === 0 ? pushed.promise : Promise.resolve(),
      ),
      stop: async () => {},
    };
    registerFakeSession(manager, session);
    const controller = manager.controllerForSession(session);

    manager.pushSettingsForAdapter(adapter);
    pushed.promise.then(() => manager.pushSettingsForAdapter(adapter));
    pushed.resolve();
    await flushPromises();

    assert.equal(session.pushSettings.mock.callCount(), 2);
    assert.equal(session.settingsRevision, 2);
    assert.equal(controller.settingsPromise, null);
  });
  it("drains a newer settings revision after the previous push rejects", async () => {
    const pushed = deferred();
    const rootPath = path.join(path.sep, "tmp", "project");
    const adapter = { id: "test", displayName: "Test", grammarScopes: ["source.test"] };
    const session = {
      adapter,
      rootPath,
      folders: new Set([rootPath]),
      state: "running",
      settingsRevision: 0,
      pushSettings: mock.fn(() =>
        session.pushSettings.mock.callCount() === 0 ? pushed.promise : Promise.resolve(),
      ),
      stop: async () => {},
    };
    registerFakeSession(manager, session);
    const controller = manager.controllerForSession(session);
    mock.method(manager, "log", () => {});
    const notification = mock.method(lumine.notifications, "addError", () => {});

    manager.pushSettingsForAdapter(adapter);
    pushed.promise.catch(() => manager.pushSettingsForAdapter(adapter));
    pushed.reject(new Error("old settings push failed"));
    await flushPromises();

    assert.equal(session.pushSettings.mock.callCount(), 2);
    assert.equal(session.settingsRevision, 2);
    assert.equal(controller.settingsPromise, null);
    assert.equal(manager.log.mock.callCount(), 1);
    assert.equal(notification.mock.callCount(), 1);
  });
  it("reports a failed settings revision once and waits for a newer revision", async () => {
    const rootPath = path.join(path.sep, "tmp", "project");
    const adapter = { id: "test", displayName: "Test", grammarScopes: ["source.test"] };
    const session = {
      adapter,
      rootPath,
      folders: new Set([rootPath]),
      state: "running",
      settingsRevision: 0,
      pushSettings: mock.fn(
        (
          (values) => () =>
            values.shift()
        )([Promise.reject(new Error("settings failed")), Promise.resolve()]),
      ),
      stop: async () => {},
    };
    registerFakeSession(manager, session);
    const controller = manager.controllerForSession(session);
    mock.method(manager, "log", () => {});
    const notification = mock.method(lumine.notifications, "addError", () => {});

    manager.pushSettingsForAdapter(adapter);
    await flushPromises();
    await flushPromises();

    assert.equal(session.pushSettings.mock.callCount(), 1);
    assert.equal(session.settingsRevision, 0);
    assert.equal(controller.settingsPromise, null);
    assert.equal(notification.mock.callCount(), 1);

    manager.pushSettingsForAdapter(adapter);
    await flushPromises();

    assert.equal(session.pushSettings.mock.callCount(), 2);
    assert.equal(session.settingsRevision, 2);
    assert.equal(notification.mock.callCount(), 1);
  });
  it("reports one shared resolver failure for parallel editor attaches", async () => {
    const rootPath = lumine.project.getPaths()[0];
    const error = new Error("shared resolve failure");
    const failure2 = error;
    const adapter = {
      id: "test",
      displayName: "Test",
      grammarScopes: ["source.test"],
      resolveServer: mock.fn(async () => {
        throw failure2;
      }),
    };
    manager.adapters.set(adapter.id, adapter);
    const report = mock.method(manager, "reportStartFailure");
    const notification = mock.method(lumine.notifications, "addError", () => {});
    const editor = (name) => ({
      getPath: () => path.join(rootPath, name),
      getGrammar: () => ({ scopeName: "source.test" }),
    });
    const editors = [editor("a.test"), editor("b.test")];
    mock.method(lumine.workspace, "getTextEditors", () => editors);

    await Promise.all(editors.map((item) => manager.attachAdapter(adapter, item)));

    assert.equal(adapter.resolveServer.mock.callCount(), 1);
    assert.equal(report.mock.callCount(), 1);
    assert.equal(notification.mock.callCount(), 1);
    assert.deepEqual(manager.allSessions(), []);
  });
  it("reports and cleans one shared start failure for parallel editor attaches", async () => {
    const rootPath = lumine.project.getPaths()[0];
    const adapter = {
      id: "test",
      displayName: "Test",
      grammarScopes: ["source.test"],
      resolveServer: async () => ({ command: "server" }),
    };
    manager.adapters.set(adapter.id, adapter);
    const startResult = new Error("shared start failure");
    const start = mock.method(ServerSession.prototype, "start", async () => {
      throw startResult;
    });
    const stop = mock.method(ServerSession.prototype, "stop", async function () {
      this.state = "stopped";
    });
    const report = mock.method(manager, "reportStartFailure");
    const notification = mock.method(lumine.notifications, "addError", () => {});
    const editor = (name) => ({
      getPath: () => path.join(rootPath, name),
      getGrammar: () => ({ scopeName: "source.test" }),
    });
    const editors = [editor("a.test"), editor("b.test")];
    mock.method(lumine.workspace, "getTextEditors", () => editors);

    await Promise.all(editors.map((item) => manager.attachAdapter(adapter, item)));
    await flushPromises();

    assert.equal(start.mock.callCount(), 1);
    assert.equal(stop.mock.callCount(), 1);
    assert.equal(report.mock.callCount(), 1);
    assert.equal(notification.mock.callCount(), 1);
    assert.deepEqual(manager.allSessions(), []);
    assert.equal(manager.controllers.size, 0);
  });
  it("quarantines a replacement adapter until the old same-id child exits", async () => {
    const rootPath = path.join(path.sep, "tmp", "project");
    const oldAdapter = {
      id: "test",
      displayName: "Old Test",
      grammarScopes: ["source.old-test"],
      resolveServer: async () => null,
    };
    manager.registerAdapter(oldAdapter);
    const oldSession = {
      adapter: oldAdapter,
      rootPath,
      folders: new Set([rootPath]),
      state: "running",
      processExited: false,
      process: { exitCode: null, signalCode: null },
      stop: mock.fn(async () => {
        oldSession.state = "stopped";
        manager.didChangeSession(oldSession);
        throw new Error("old child survived stop");
      }),
    };
    registerFakeSession(manager, oldSession);
    mock.method(console, "error", () => {});
    await manager.unregisterAdapter(oldAdapter);

    const result = { command: "new-server" };
    const newAdapter = {
      id: "test",
      displayName: "New Test",
      grammarScopes: ["source.new-test"],
      resolveServer: mock.fn(async () => result),
    };
    manager.registerAdapter(newAdapter);
    const start = mock.method(ServerSession.prototype, "start", async function () {
      this.state = "running";
    });
    const ensuring = manager.ensureSession(newAdapter, rootPath);
    await flushPromises();

    assert.equal(newAdapter.resolveServer.mock.callCount(), 0);
    assert.equal(start.mock.callCount(), 0);
    oldSession.processExited = true;
    manager.didExitProcess(oldSession);

    const replacement = await ensuring;
    assert.equal(newAdapter.resolveServer.mock.callCount(), 1);
    assert.equal(start.mock.callCount(), 1);
    assert.equal(replacement.adapter, newAdapter);
  });
});

describe("LanguageServerManager external documents", () => {
  let manager;
  const notebookPath = path.resolve("proj", "nb.ipynb");
  const record = () => ({
    filePath: notebookPath,
    notebookType: "jupyter-notebook",
    cellIndexOf: (cellId) => (cellId === "c1" ? 0 : -1),
  });
  const cellEditor = () => ({
    getGrammar: () => ({ scopeName: "source.python" }),
    getPath: () => null,
    getRootScopeDescriptor: () => null,
  });

  beforeEach(async () => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;
    manager = new LanguageServerManager();
  });
  afterEach(async () => manager.deactivate());

  it("routes a bound editor to its cell URI and back", () => {
    const editor = cellEditor();
    const uri = C.cellUri(notebookPath, "c1");
    manager.workspaceDocuments.bind(editor, { editor, uri, cellId: "c1", record: record() });

    assert.equal(manager.uriForEditor(editor), uri);
    const resolved = manager.resolveUri(uri);
    assert.equal(resolved.kind, "cell");
    assert.equal(resolved.editor, editor);
    assert.equal(resolved.notebookPath, notebookPath);
    assert.equal(resolved.cellIndex, 0);

    manager.workspaceDocuments.unbind(editor);
    assert.equal(manager.uriForEditor(editor), null);
    assert.equal(manager.resolveUri(uri), null);
  });

  it("resolves file URIs to paths and declines the rest", () => {
    const filePath = path.resolve("proj", "a.py");
    assert.deepEqual(manager.resolveUri(C.pathToUri(filePath)), { kind: "file", path: filePath });
    assert.equal(manager.resolveUri("untitled:Untitled-1"), null);
  });

  it("hands a plain editor its file URI unchanged", () => {
    const filePath = path.resolve("proj", "a.py");
    const editor = { getPath: () => filePath };
    assert.equal(manager.uriForEditor(editor), C.pathToUri(filePath));
    assert.equal(manager.uriForEditor({ getPath: () => null }).startsWith("untitled:"), true);
  });

  it("asks only sessions that hold the cell document about a cell", () => {
    // Two same-root servers on one grammar; only the notebook-syncing one saw
    // the notebook, and the other must never be asked about a cell URI.
    const adapterA = {
      id: "with-sync",
      displayName: "A",
      grammarScopes: ["source.python"],
      resolveServer: async () => null,
    };
    const adapterB = {
      id: "without-sync",
      displayName: "B",
      grammarScopes: ["source.python"],
      resolveServer: async () => null,
    };
    manager.registerAdapter(adapterA);
    manager.registerAdapter(adapterB);
    const root = manager.rootForPath(notebookPath, adapterA);
    const uri = C.cellUri(notebookPath, "c1");
    const holding = {
      adapter: adapterA,
      rootPath: root,
      state: "running",
      documents: new Map([[C.uriKey(uri), {}]]),
      folders: new Set([root]),
      stop: async () => {},
    };
    const notHolding = {
      adapter: adapterB,
      rootPath: root,
      state: "running",
      documents: new Map(),
      folders: new Set([root]),
      stop: async () => {},
    };
    registerFakeSession(manager, holding);
    registerFakeSession(manager, notHolding);

    const editor = cellEditor();
    manager.workspaceDocuments.bind(editor, { editor, uri, cellId: "c1", record: record() });
    assert.deepEqual(manager.sessionsForEditor(editor), [holding]);
  });

  it("matches notebook-aware document selectors for bound editors", () => {
    const editor = cellEditor();
    const uri = C.cellUri(notebookPath, "c1");
    manager.workspaceDocuments.bind(editor, { editor, uri, cellId: "c1", record: record() });
    const session = { adapter: { id: "test", grammarScopes: ["source.python"] } };

    // Scheme now follows the document, not a hard-coded "file".
    assert.equal(
      manager.selectorMatches([{ scheme: "vscode-notebook-cell" }], session, editor),
      true,
    );
    assert.equal(manager.selectorMatches([{ scheme: "file" }], session, editor), false);
    // The LSP 3.17 notebook filter shape.
    assert.equal(
      manager.selectorMatches(
        [{ notebook: { scheme: "file", notebookType: "jupyter-notebook" }, language: "python" }],
        session,
        editor,
      ),
      true,
    );
    assert.equal(
      manager.selectorMatches(
        [{ notebook: { notebookType: "other-notebook" }, language: "python" }],
        session,
        editor,
      ),
      false,
    );
    assert.equal(
      manager.selectorMatches([{ notebook: "jupyter-notebook" }], session, editor),
      true,
    );
    // A notebook filter never matches a plain file editor.
    const fileEditor = {
      getGrammar: () => ({ scopeName: "source.python" }),
      getPath: () => path.resolve("proj", "a.py"),
    };
    assert.equal(
      manager.selectorMatches([{ notebook: "jupyter-notebook" }], session, fileEditor),
      false,
    );
    // Patterns run against the notebook's path for a cell.
    assert.equal(manager.selectorMatches([{ pattern: "**/*.ipynb" }], session, editor), true);
  });

  it("starts one session for concurrent ensureSession calls", async () => {
    // No real child process: the race under test is between resolveServer
    // completions, not the handshake.
    mock.method(ServerSession.prototype, "start", async function () {
      this.state = "running";
    });
    mock.method(ServerSession.prototype, "stop", async function () {
      this.state = "stopped";
    });
    let resolves = 0;
    const adapter = {
      id: "test",
      displayName: "Test",
      grammarScopes: ["source.test"],
      resolveServer: async () => {
        resolves++;
        await Promise.resolve();
        return { command: "fake-server" };
      },
    };
    manager.registerAdapter(adapter);
    const root = path.resolve("proj");
    const [first, second] = await Promise.all([
      manager.ensureSession(adapter, root),
      manager.ensureSession(adapter, root),
    ]);
    assert.equal(first, second);
    assert.equal(resolves, 1);
    assert.equal(manager.allSessions().length, 1);
  });

  it("opens a restored editor before exposing its running session to features", async () => {
    const root = lumine.project.getPaths()[0];
    const editor = await lumine.workspace.open(path.join(root, "restored.test"));
    const adapter = {
      id: "restored",
      displayName: "Restored",
      grammarScopes: [editor.getGrammar().scopeName],
      resolveServer: async () => null,
    };
    manager.adapters.set(adapter.id, adapter);
    const uri = manager.uriForEditor(editor);
    const session = {
      adapter,
      rootPath: root,
      state: "running",
      ready: Promise.resolve(),
      folders: new Set([root]),
      documents: new Map(),
      openEditor: mock.fn(async () => {
        session.documents.set(C.uriKey(uri), { editor, uri });
      }),
      stop: async () => {},
    };
    registerFakeSession(manager, session);

    assert.deepEqual(await manager.activeSessionsForEditor(editor), [session]);
    assert.deepEqual(
      session.openEditor.mock.calls.map((call) => call.arguments),
      [[editor]],
    );
    editor.destroy();
  });

  it("waits only for the requested document source while another adapter is still starting", async () => {
    const editor = await lumine.workspace.open();
    const uri = manager.uriForEditor(editor);
    const selected = {
      adapter: { id: "selected" },
      state: "running",
      ready: Promise.resolve(),
      documents: new Map(),
      openEditor: mock.fn(async () => {
        selected.documents.set(C.uriKey(uri), { editor, uri });
      }),
    };
    const starting = {
      adapter: { id: "starting" },
      state: "starting",
      ready: new Promise(() => {}),
      openEditor: mock.fn(),
    };
    const sessionsForEditorResult = [starting, selected];
    mock.method(manager, "sessionsForEditor", () => sessionsForEditorResult);
    assert.deepEqual(await manager.activeSessionsForEditor(editor, { adapterId: "selected" }), [
      selected,
    ]);
    assert.equal(starting.openEditor.mock.callCount(), 0);
    editor.destroy();
  });
});

describe("LanguageServerManager session lifetime", () => {
  let manager;
  const sessionAt = (
    rootPath,
    adapter = { id: "test", displayName: "Test", grammarScopes: ["source.test"] },
  ) => {
    const session = {
      adapter,
      rootPath,
      state: "running",
      documents: new Map(),
      folders: new Set([rootPath]),
      stop: mock.fn(async () => {
        session.state = "stopped";
      }),
    };
    registerFakeSession(manager, session);
    return session;
  };

  beforeEach(async () => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;
    manager = new LanguageServerManager();
  });
  afterEach(async () => manager.deactivate());

  it("reclaims a session rooted outside the project once its last editor closes", (t) => {
    using clock = useClock(t);

    // What opening a lone file with no project folder produces: the root is
    // the file's own directory, so nothing will ever ask for this session
    // again.
    const session = sessionAt(path.join(path.sep, "tmp", "loose"));
    manager.didCloseDocument(session);
    clock.tick(1000);
    assert.notEqual(session.stop.mock.callCount(), 0);
    assert.equal(manager.sessions.size, 0);
  });

  it("reclaims one that cannot be stopped without rejecting at nobody", async (t) => {
    using clock = useClock(t);

    // The reclaim runs from a timer, so a rejection here reaches no caller and
    // would be reported to the user as an unhandled one instead.
    mock.method(console, "error", () => {});
    const reclaim = mock.method(manager, "reclaim");
    const session = sessionAt(path.join(path.sep, "tmp", "loose"));
    const result2 = Promise.reject(new Error("broken pipe"));
    session.stop.mock.mockImplementation(() => result2);

    manager.didCloseDocument(session);
    clock.tick(1000);
    await reclaim.mock.calls.at(-1).result;

    assert.notEqual(session.stop.mock.callCount(), 0);
    assert.equal(manager.sessions.size, 0);
    assert.notEqual(console.error.mock.callCount(), 0);
  });

  it("keeps a session rooted at a project path warm", (t) => {
    using clock = useClock(t);

    const [root] = lumine.project.getPaths();
    assert.notEqual(root, undefined);
    const session = sessionAt(root);
    manager.didCloseDocument(session);
    clock.tick(1000);
    // Reopening a file in the project must not pay for another server start.
    assert.equal(session.stop.mock.callCount(), 0);
    assert.equal(manager.sessions.size, 1);
  });

  it("keeps a session whose documents came back before the grace period", (t) => {
    using clock = useClock(t);

    const session = sessionAt(path.join(path.sep, "tmp", "loose"));
    manager.didCloseDocument(session);
    // A save under a new name closes and reopens the document.
    session.documents.set("file:///tmp/loose/a.test", {});
    clock.tick(1000);
    assert.equal(session.stop.mock.callCount(), 0);
  });

  it("gives an editor a new server when its root leaves the project", async () => {
    const editor = await lumine.workspace.open(path.join(lumine.project.getPaths()[0], "a.test"));
    mock.method(manager, "reattachEditor", () => {});
    mock.method(manager, "attachEditor", () => {});

    // The session serving it was stopped by reconcileProjects when the root
    // went away, leaving the still-open editor with nothing.
    manager.rerouteEditorsToTheirRoots();
    assert.ok(
      manager.attachEditor.mock.calls.some((call) => isDeepStrictEqual(call.arguments, [editor])),
    );
    editor.destroy();
  });

  it("moves an editor onto the session of the root it just gained", async () => {
    const filePath = path.join(lumine.project.getPaths()[0], "b.test");
    const editor = await lumine.workspace.open(filePath);
    // Attached to a session keyed to its own directory, as it would be when
    // opened before any project folder existed.
    const loose = sessionAt(path.dirname(filePath));
    loose.documents.set(C.uriKey(require("url").pathToFileURL(filePath).href), {});
    mock.method(manager, "reattachEditor", () => {});

    manager.rerouteEditorsToTheirRoots();
    assert.ok(
      manager.reattachEditor.mock.calls.some((call) => isDeepStrictEqual(call.arguments, [editor])),
    );
    editor.destroy();
  });

  it("leaves an editor alone when its root did not change", async () => {
    const filePath = path.join(lumine.project.getPaths()[0], "c.test");
    const editor = await lumine.workspace.open(filePath);
    const adapter = {
      id: "test",
      displayName: "Test",
      grammarScopes: [editor.getGrammar().scopeName],
      resolveServer: async () => null,
    };
    manager.registerAdapter(adapter);
    const root = lumine.project.getPaths()[0];
    const session = sessionAt(root, adapter);
    session.documents.set(C.uriKey(require("url").pathToFileURL(filePath).href), {});
    mock.method(manager, "reattachEditor", () => {});
    mock.method(manager, "attachEditor", () => {});

    // Already on the right session: no didClose/didOpen churn for every open
    // editor each time a folder is added.
    manager.rerouteEditorsToTheirRoots();
    assert.equal(manager.reattachEditor.mock.callCount(), 0);
    assert.equal(manager.attachEditor.mock.callCount(), 0);
    editor.destroy();
  });

  it("reroutes editors whenever the project paths change", () => {
    mock.method(manager, "rerouteEditorsToTheirRoots", () => {});
    manager.knownRoots = [];
    manager.projectPathsChanged();
    assert.notEqual(manager.rerouteEditorsToTheirRoots.mock.callCount(), 0);
  });

  it("keeps one session for a workspace-scoped adapter however the roots move", () => {
    const adapter = {
      id: "ws",
      displayName: "Workspace",
      grammarScopes: ["source.test"],
      sessionScope: "workspace",
      resolveServer: async () => null,
    };
    const [root] = lumine.project.getPaths();
    const other = path.join(path.sep, "tmp", "other");
    // The identity of a window-wide server must not depend on which root
    // happens to sort first, or removing a folder silently starts a second one.
    assert.equal(manager.keyFor(adapter, root), manager.keyFor(adapter, other));
    assert.notEqual(
      manager.keyFor({ ...adapter, sessionScope: undefined }, root),
      manager.keyFor({ ...adapter, sessionScope: undefined }, other),
    );
  });

  it("keeps a workspace-scoped session warm although its own root left", (t) => {
    using clock = useClock(t);

    const session = sessionAt(path.join(path.sep, "tmp", "gone"));
    session.adapter.sessionScope = "workspace";
    assert.ok(lumine.project.getPaths().length > 0);
    manager.didCloseDocument(session);
    clock.tick(1000);
    // It still answers for the roots that remain.
    assert.equal(session.stop.mock.callCount(), 0);
  });

  it("drops pending checks when the package deactivates", async () => {
    const session = sessionAt(path.join(path.sep, "tmp", "loose"));
    const controller = manager.controllerForSession(session);
    manager.didCloseDocument(session);
    assert.notEqual(controller.idleTimer, null);
    await manager.deactivate();
    assert.equal(controller.idleTimer, null);
  });

  it("cancels a pending first resolution when its project root is removed", async () => {
    const resolution = deferred();
    const [root] = lumine.project.getPaths();
    const adapter = {
      id: "pending",
      displayName: "Pending",
      grammarScopes: ["source.pending-never-open"],
      resolveServer: () => resolution.promise,
    };
    manager.registerAdapter(adapter);
    manager.knownRoots = [root];
    const starting = manager.ensureSession(adapter, root);
    const start = mock.method(ServerSession.prototype, "start", () => {});
    const getPathsResult = [];
    mock.method(lumine.project, "getPaths", () => getPathsResult);

    manager.projectPathsChanged();
    resolution.resolve({ command: "too-late" });

    assert.equal(await starting, null);
    assert.equal(start.mock.callCount(), 0);
    assert.equal(manager.controllers.size, 0);
  });

  it("keeps a pending resolution when an unrelated project root changes", async () => {
    const resolution = deferred();
    const root = path.join(path.sep, "tmp", "kept");
    const other = path.join(path.sep, "tmp", "other");
    const adapter = {
      id: "pending",
      displayName: "Pending",
      grammarScopes: ["source.pending-never-open"],
      resolveServer: () => resolution.promise,
    };
    manager.registerAdapter(adapter);
    manager.knownRoots = [root];
    const getPathsResult = [root, other];
    mock.method(lumine.project, "getPaths", () => getPathsResult);
    mock.method(ServerSession.prototype, "start", async function () {
      this.state = "running";
    });
    const starting = manager.ensureSession(adapter, root);

    manager.projectPathsChanged();
    resolution.resolve({ command: "server" });

    const session = await starting;
    assert.notEqual(session, null);
    assert.equal(session.rootPath, root);
    assert.equal(manager.sessionForRoute(adapter, root), session);
  });
});

describe("LanguageServerManager multi-root servers", () => {
  let manager, adapter, notifications;
  const rootA = path.join(path.sep, "tmp", "a");
  const rootB = path.join(path.sep, "tmp", "b");
  const MULTI_ROOT = {
    workspace: { workspaceFolders: { supported: true, changeNotifications: true } },
  };
  const sessionAt = (rootPath, capabilities) => {
    const session = {
      adapter,
      rootPath,
      state: "running",
      capabilities,
      documents: new Map(),
      folders: new Set([rootPath]),
      ready: Promise.resolve(),
      notify: (method, params) => notifications.push({ method, params }),
      stop: mock.fn(),
    };
    registerFakeSession(manager, session);
    return session;
  };

  beforeEach(async () => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;
    manager = new LanguageServerManager();
    notifications = [];
    adapter = { id: "test", displayName: "Test", grammarScopes: ["source.test"] };
  });
  afterEach(async () => manager.deactivate());

  it("routes a descendant of the filesystem root to that project", () => {
    const projectRoot = path.parse(path.resolve("project")).root;
    const getPathsResult = [projectRoot];
    mock.method(lumine.project, "getPaths", () => getPathsResult);
    assert.equal(
      manager.rootForPath(path.join(projectRoot, "child", "file.test"), adapter),
      projectRoot,
    );
  });

  if (process.platform === "win32") {
    it("uses one route for case aliases of a Windows project", () => {
      const projectRoot = path.resolve("Project");
      const getPathsResult = [projectRoot];
      mock.method(lumine.project, "getPaths", () => getPathsResult);
      assert.equal(
        manager.rootForPath(path.join(projectRoot.toLowerCase(), "child", "file.test"), adapter),
        projectRoot,
      );
      assert.equal(
        manager.keyFor(adapter, projectRoot.toLowerCase()),
        manager.keyFor(adapter, projectRoot),
      );
    });
  }

  it("hands a second folder to a server that declares multi-root support", async () => {
    const first = sessionAt(rootA, MULTI_ROOT);
    const adopted = await manager.adoptFolder(adapter, rootB);
    // No second process: the running server is told about the folder.
    assert.equal(adopted, first);
    assert.equal(manager.sessions.get(manager.keyFor(adapter, rootB)), first);
    assert.equal(first.folders.has(rootB), true);
    assert.equal(notifications[0].method, "workspace/didChangeWorkspaceFolders");
    assert.deepEqual(
      notifications[0].params.event.added.map((f) => f.name),
      [path.basename(rootB)],
    );
    assert.deepEqual(
      manager.workspaceFolders(first).map(({ uri }) => uri),
      [C.pathToUri(rootA), C.pathToUri(rootB)],
    );
    // Two keys, one server — everything that walks the sessions must see one.
    assert.equal(manager.allSessions().length, 1);
  });

  it("adopts folders after dynamic registration and stops after it is withdrawn", async () => {
    const first = sessionAt(rootA, {});
    const method = "workspace/didChangeWorkspaceFolders";
    const registration = { id: "dynamic-folders", method };
    manager.registerCapabilities(first, [registration]);
    assert.equal(await manager.adoptFolder(adapter, rootB), first);
    assert.deepEqual(
      notifications.map((entry) => entry.method),
      [method],
    );
    manager.unregisterCapabilities(first, [registration]);
    assert.equal(await manager.adoptFolder(adapter, path.join(path.sep, "tmp", "c")), null);
    assert.equal(notifications.length, 1);
  });

  it("withdraws a static workspace folder change notification by its ID", () => {
    const first = sessionAt(rootA, {
      workspace: { workspaceFolders: { supported: true, changeNotifications: "static-folders" } },
    });
    assert.equal(manager.acceptsFolders(first), true);
    manager.unregisterCapabilities(first, [
      { id: "static-folders", method: "workspace/didChangeWorkspaceFolders" },
    ]);
    assert.equal(manager.acceptsFolders(first), false);
  });

  it("splits adopted folders when a replacement loses multi-root support", async () => {
    const session = sessionAt(rootA, MULTI_ROOT);
    await manager.adoptFolder(adapter, rootB);
    const controller = manager.controllerForSession(session);
    session.capabilities = {};

    manager.splitUnsupportedFolders(controller, session);

    assert.deepEqual([...session.folders], [rootA]);
    assert.equal(manager.controllerForRoute(adapter, rootA), controller);
    assert.notEqual(manager.controllerForRoute(adapter, rootB), controller);
    assert.equal(manager.sessions.has(manager.keyFor(adapter, rootB)), false);
  });

  it("cancels a pending controller displaced by multi-root adoption", async () => {
    const resolution = deferred();
    adapter.resolveServer = mock.fn(() => resolution.promise);
    const shared = sessionAt(rootA, MULTI_ROOT);
    const sharedController = manager.controllerForSession(shared);
    const displaced = manager.createController(adapter, rootB);
    displaced.explicitDemand = true;
    const hiddenRestart = displaced.restart({ force: true });

    await manager.adoptFolder(adapter, rootB);

    assert.equal(displaced.cancelled, true);
    assert.equal(manager.controllers.has(displaced), false);
    assert.equal(manager.controllerForRoute(adapter, rootB), sharedController);
    assert.equal(await hiddenRestart, null);
    resolution.resolve({ command: "too-late" });
    await flushPromises();
    assert.deepEqual(manager.allSessions(), [shared]);
  });

  it("starts a separate server when the running one cannot take folders", async () => {
    // No `workspaceFolders` capability: this server resolves its configuration
    // from the single root it was started with.
    sessionAt(rootA, {});
    const adopted = await manager.adoptFolder(adapter, rootB);
    assert.equal(adopted, null);
    assert.equal(manager.sessions.has(manager.keyFor(adapter, rootB)), false);
    assert.deepEqual(notifications, []);
  });

  it("refuses to adopt when the server takes the list only at initialize", async () => {
    sessionAt(rootA, { workspace: { workspaceFolders: { supported: true } } });
    assert.equal(await manager.adoptFolder(adapter, rootB), null);
  });

  it("offers the folder to a running server before resolving a new one", async () => {
    const root = lumine.project.getPaths()[0];
    const editor = await lumine.workspace.open(path.join(root, "x.test"));
    const result = Promise.resolve(null);
    adapter = {
      id: "adopt",
      displayName: "Adopt",
      grammarScopes: [editor.getGrammar().scopeName],
      resolveServer: mock.fn(() => result),
    };
    manager.adapters.set(adapter.id, adapter);
    const existing = sessionAt(rootA, MULTI_ROOT);
    existing.openEditor = mock.fn();

    await manager.attachAdapter(adapter, editor);
    // The attach path has to go through the adoption, not just be able to.
    assert.equal(adapter.resolveServer.mock.callCount(), 0);
    assert.equal(existing.folders.has(root), true);
    assert.ok(
      existing.openEditor.mock.calls.some((call) => isDeepStrictEqual(call.arguments, [editor])),
    );
    editor.destroy();
  });

  it("keeps a shared server when only one of its folders leaves the project", async () => {
    const session = sessionAt(rootA, MULTI_ROOT);
    await manager.adoptFolder(adapter, rootB);
    notifications.length = 0;
    const getPathsResult = [rootA];
    mock.method(lumine.project, "getPaths", () => getPathsResult);

    manager.reconcileProjects();
    assert.equal(session.stop.mock.callCount(), 0);
    assert.equal(manager.sessions.has(manager.keyFor(adapter, rootB)), false);
    assert.deepEqual([...session.folders], [rootA]);
    assert.deepEqual(
      notifications[0].params.event.removed.map((f) => f.name),
      [path.basename(rootB)],
    );
  });

  it("stops a shared server once its last folder leaves the project", async () => {
    const session = sessionAt(rootA, MULTI_ROOT);
    await manager.adoptFolder(adapter, rootB);
    const getPathsResult = [];
    mock.method(lumine.project, "getPaths", () => getPathsResult);

    manager.reconcileProjects();
    assert.notEqual(session.stop.mock.callCount(), 0);
    assert.equal(manager.sessions.size, 0);
  });
});

describe("LanguageServerManager capabilities", () => {
  let manager;
  beforeEach(async () => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;
    manager = new LanguageServerManager();
  });
  afterEach(async () => manager.deactivate());

  it("merges fragments over the base without mutating either", () => {
    manager.addCapabilityFragment({ textDocument: { hover: { contentFormat: ["markdown"] } } });
    manager.addCapabilityFragment({ textDocument: { hover: { dynamicRegistration: true } } });
    const first = manager.buildClientCapabilities();
    assert.deepEqual(first.textDocument.hover, {
      contentFormat: ["markdown"],
      dynamicRegistration: true,
    });
    assert.deepEqual(first.general.positionEncodings, ["utf-16"]);
    const second = manager.buildClientCapabilities();
    assert.deepEqual(second.textDocument.hover, first.textDocument.hover);
  });

  it("picks the running session that serves the request, not the first one", async () => {
    // Two servers on one grammar is normal — a type checker beside a linter —
    // and taking session[0] means whichever adapter registered first answers,
    // which is activation order and says nothing about who can serve it.
    const sessionWith = (id, capabilities) => {
      const adapter = {
        id,
        displayName: id,
        grammarScopes: ["source.js"],
        resolveServer: async () => null,
      };
      const session = new ServerSession(manager, adapter, "/root", {});
      session.state = "running";
      session.capabilities = capabilities;
      session.ready = Promise.resolve();
      return session;
    };
    const linter = sessionWith("ide-a", {});
    const checker = sessionWith("ide-b", { typeHierarchyProvider: true });
    const sessionsForEditorResult = [linter, checker];
    mock.method(manager, "sessionsForEditor", () => sessionsForEditorResult);

    const editor = {
      getGrammar: () => ({ scopeName: "source.js", name: "JavaScript" }),
      getPath: () => path.join("C:", "project", "x.js"),
      getRootScopeDescriptor: () => ["source.js"],
    };
    const uri = manager.uriForEditor(editor);
    for (const session of [linter, checker]) {
      mock.method(session, "openEditor", async () => {
        session.documents.set(C.uriKey(uri), { editor, uri });
      });
    }
    assert.equal(
      await manager.activeSessionForFeature(editor, "textDocument/prepareTypeHierarchy"),
      checker,
    );
    // Nothing running serves it: null, rather than a session that cannot.
    assert.equal(
      await manager.activeSessionForFeature(editor, "textDocument/prepareCallHierarchy"),
      null,
    );
  });

  it("matches string and relative glob patterns", () => {
    const filePath = path.join("C:", "project", "src", "main.ts");
    assert.equal(manager.globMatches("**/*.ts", filePath), true);
    assert.equal(manager.globMatches("*.ts", filePath), true);
    assert.equal(manager.globMatches("**/*.py", filePath), false);
    const base = require("url").pathToFileURL(path.join("C:", "project")).href;
    assert.equal(manager.globMatches({ baseUri: base, pattern: "src/*.ts" }, filePath), true);
    assert.equal(manager.globMatches({ baseUri: base, pattern: "lib/*.ts" }, filePath), false);
  });

  it("honours Windows path casing in server-supplied capability globs", () => {
    const editorPath = "C:\\Project\\src\\main.js";
    const serverPattern = "c:/project/src/main.js";
    assert.equal(manager.globMatches(serverPattern, editorPath), process.platform === "win32");
  });

  it("uses LSP glob syntax for server-supplied capability and file operation filters", () => {
    const notebookPath = path.join("project", "docs", "(guide)", "intro.md");
    const glob = "docs/(guide)/intr?.{md,markdown}";
    const filter = { scheme: "file", pattern: { glob } };

    assert.equal(manager.globMatches(glob, notebookPath), true);
    assert.equal(manager.fileOperations.matches([filter], notebookPath, false), true);
    assert.equal(manager.globMatches("**/+(intro).md", notebookPath), false);
    assert.equal(manager.globMatches("**/intro.[!0-9]d", notebookPath), true);
    assert.equal(manager.globMatches("**/intro.[!0-9]d", path.join("docs", "intro.3d")), false);
  });

  it("scopes dynamic registrations by document selector", () => {
    const session = { adapter: { grammarScopes: ["source.python"] } };
    manager.registerCapabilities(session, [
      {
        id: "reg-1",
        method: "textDocument/formatting",
        registerOptions: { documentSelector: [{ language: "python" }] },
      },
    ]);
    const pythonEditor = {
      getGrammar: () => ({ scopeName: "source.python", name: "Python" }),
      getPath: () => "x.py",
    };
    const jsEditor = {
      getGrammar: () => ({ scopeName: "source.js", name: "JavaScript" }),
      getPath: () => "x.js",
    };
    assert.equal(manager.dynamicSupport(session, "textDocument/formatting", pythonEditor), true);
    assert.equal(manager.dynamicSupport(session, "textDocument/formatting", jsEditor), false);
    assert.equal(manager.dynamicSupport(session, "textDocument/hover", jsEditor), undefined);
    manager.unregisterCapabilities(session, [{ id: "reg-1" }]);
    assert.equal(
      manager.dynamicSupport(session, "textDocument/formatting", pythonEditor),
      undefined,
    );
  });

  it("honors the selector and unregister ID of a static document capability", () => {
    const session = new ServerSession(
      manager,
      { grammarScopes: ["source.python", "source.js"] },
      path.resolve("project"),
      {},
    );
    const method = "textDocument/semanticTokens";
    const capability = { id: "static", documentSelector: [{ language: "python" }], full: true };
    session.capabilities = { semanticTokensProvider: capability };
    const editor = (scopeName, file) => ({
      getGrammar: () => ({ scopeName }),
      getPath: () => file,
    });
    const python = editor("source.python", "a.py");
    const js = editor("source.js", "a.js");
    assert.equal(session.supports(method, python), true);
    assert.equal(session.supports(method, js), false);
    assert.equal(session.capabilityOptions(method, js), undefined);
    manager.unregisterCapabilities(session, [{ id: "static", method }]);
    assert.equal(session.supports(method, python), false);
    assert.equal(session.capabilityOptions(method, python), undefined);
  });

  it("announces a capability that arrives after the session started", () => {
    // The feature modules hold rendered state and only re-read on an event. A
    // late registration that announced nothing left them concluding the server
    // could not serve it — which is how Tinymist's semantic tokens rendered
    // nothing at all while the server was answering perfectly.
    const session = { adapter: { grammarScopes: ["source.typst"] } };
    const announced = [];
    manager.onDidChangeCapabilities((event) => announced.push(event.session));

    manager.registerCapabilities(session, [
      { id: "reg-1", method: "textDocument/semanticTokens", registerOptions: {} },
    ]);
    manager.unregisterCapabilities(session, [{ id: "reg-1" }]);
    // Nothing changed, so nothing is announced.
    manager.registerCapabilities(session, []);

    assert.deepEqual(announced, [session, session]);
  });

  it("releases dynamic registrations with their terminal session", () => {
    const session = { state: "running", adapter: { grammarScopes: [] } };
    manager.registerCapabilities(session, [
      { id: "reg-1", method: "textDocument/hover", registerOptions: {} },
    ]);
    assert.equal(manager.dynamicCapabilities.has(session), true);

    session.state = "stopped";
    manager.didChangeSession(session);

    assert.equal(manager.dynamicCapabilities.has(session), false);
  });

  it("carries the options a dynamic registration was made with", () => {
    // A server that registers dynamically declares nothing statically, so the
    // legend, the trigger characters and the like live only here. Tinymist
    // registers its semantic tokens this way, and reading `capabilities` alone
    // found no legend, which left the feature rendering nothing at all.
    const session = { adapter: { grammarScopes: ["source.typst"] } };
    const legend = { tokenTypes: ["keyword", "string"], tokenModifiers: [] };
    manager.registerCapabilities(session, [
      { id: "reg-tokens", method: "textDocument/semanticTokens", registerOptions: { legend } },
    ]);
    const editor = {
      getGrammar: () => ({ scopeName: "source.typst", name: "Typst" }),
      getPath: () => "x.typ",
    };

    assert.equal(
      manager.dynamicOptions(session, "textDocument/semanticTokens", editor).legend,
      legend,
    );
    assert.equal(manager.dynamicOptions(session, "textDocument/hover", editor), undefined);

    manager.unregisterCapabilities(session, [{ id: "reg-tokens" }]);
    assert.equal(manager.dynamicOptions(session, "textDocument/semanticTokens", editor), undefined);
  });

  it("routes watched-file events through registered watchers", () => {
    const notifications = [];
    const session = {
      state: "running",
      adapter: { grammarScopes: [] },
      notify: (method, params) => notifications.push({ method, params }),
    };
    manager.registerCapabilities(session, [
      {
        id: "watch-1",
        method: "workspace/didChangeWatchedFiles",
        registerOptions: { watchers: [{ globPattern: "**/*.ts", kind: 5 }] },
      },
    ]);
    const tsPath = path.join("C:", "project", "a.ts");
    const pyPath = path.join("C:", "project", "b.py");
    manager.fileOperations.routeEvents([
      { action: "created", path: tsPath },
      { action: "updated", path: tsPath },
      { action: "created", path: pyPath },
      { action: "deleted", path: path.join("C:", "project", "old.ts") },
    ]);
    assert.equal(notifications.length, 1);
    const changes = notifications[0].params.changes;
    // kind 5 = create | delete: the "updated" event and the .py file are filtered out.
    assert.deepEqual(
      changes.map((change) => change.type),
      [1, 3],
    );

    manager.unregisterCapabilities(session, [{ id: "watch-1" }]);
    manager.registerCapabilities(session, [
      {
        id: "watch-2",
        method: "workspace/didChangeWatchedFiles",
        registerOptions: { watchers: [{ globPattern: "**/*.ts" }] },
      },
    ]);
    manager.fileOperations.routeEvents([{ action: "updated", path: tsPath }]);
    assert.deepEqual(notifications.at(-1).params.changes, [{ uri: C.pathToUri(tsPath), type: 2 }]);
  });

  it("routes file operations through the server's static filters", () => {
    const notifications = [];
    const markdownFilter = {
      scheme: "file",
      pattern: {
        glob: "**/*.{md,markdown}",
        matches: "file",
        options: { ignoreCase: true },
      },
    };
    const session = {
      state: "running",
      adapter: { grammarScopes: [] },
      capabilities: {
        workspace: {
          fileOperations: {
            didCreate: { filters: [markdownFilter] },
            didDelete: { filters: [markdownFilter] },
          },
        },
      },
      notify: (method, params) => notifications.push({ method, params }),
    };
    registerFakeSession(manager, session);
    const root = path.join("C:", "project");
    manager.fileOperations.routeEvents([
      { action: "created", path: path.join(root, "New.MD") },
      { action: "created", path: path.join(root, "ignored.txt") },
      { action: "deleted", path: path.join(root, "old.markdown") },
    ]);

    assert.deepEqual(
      notifications.map(({ method }) => method),
      ["workspace/didCreateFiles", "workspace/didDeleteFiles"],
    );
    assert.deepEqual(notifications[0].params.files, [
      { uri: C.pathToUri(path.join(root, "New.MD")) },
    ]);
    assert.deepEqual(notifications[1].params.files, [
      { uri: C.pathToUri(path.join(root, "old.markdown")) },
    ]);
    manager.sessions.clear();
  });

  it("advertises exactly the file operations it routes", () => {
    assert.deepEqual(manager.buildClientCapabilities().workspace.fileOperations, {
      dynamicRegistration: false,
      willCreate: true,
      willRename: true,
      willDelete: true,
      didCreate: true,
      didRename: true,
      didDelete: true,
    });
  });

  it("routes awaitable tree-view file operations through matching server filters", async () => {
    const requests = [];
    const notifications = [];
    const filter = { scheme: "file", pattern: { glob: "**/*.ts", matches: "file" } };
    const session = {
      state: "running",
      adapter: { grammarScopes: [] },
      capabilities: {
        workspace: {
          fileOperations: {
            willRename: { filters: [filter] },
            didRename: { filters: [filter] },
          },
        },
      },
      request: async (method, params) => {
        requests.push({ method, params });
        return { changes: {} };
      },
      notify: (method, params) => notifications.push({ method, params }),
    };
    registerFakeSession(manager, session);
    mock.method(manager.workspaceEdits, "applyWorkspaceEdits", async () => true);
    const payload = {
      files: [
        {
          oldPath: path.join("C:", "project", "before.ts"),
          newPath: path.join("C:", "project", "after.ts"),
          isDirectory: false,
        },
      ],
    };

    assert.equal(await manager.willRenameFiles(payload), true);
    manager.didRenameFiles(payload);

    assert.equal(requests[0].method, "workspace/willRenameFiles");
    assert.equal(requests[0].params.files[0].oldUri, C.pathToUri(payload.files[0].oldPath));
    assert.equal(manager.workspaceEdits.applyWorkspaceEdits.mock.callCount(), 1);
    const [edits, label, options] =
      manager.workspaceEdits.applyWorkspaceEdits.mock.calls.at(-1).arguments;
    assert.deepEqual(edits[0].edit, { changes: {} });
    assert.equal(edits[0].session, session);
    assert.equal(label, "Prepare file rename");
    assert.equal(typeof options.signal.addEventListener, "function");
    assert.equal(typeof options.beforeMutation, "function");
    assert.equal(notifications[0].method, "workspace/didRenameFiles");
    manager.sessions.clear();
  });

  it("suppresses duplicate project events for every running server", () => {
    const notifications = [];
    const filter = { pattern: { glob: "**/*.ts" } };
    for (const id of ["one", "two"]) {
      registerFakeSession(manager, {
        state: "running",
        adapter: { grammarScopes: [] },
        capabilities: { workspace: { fileOperations: { didCreate: { filters: [filter] } } } },
        notify: (method) => notifications.push({ id, method }),
      });
    }
    const filePath = path.join("C:", "project", "new.ts");

    manager.didCreateFiles({
      paths: [filePath],
      entries: [{ path: filePath, isDirectory: false }],
    });
    manager.fileOperations.routeEvents([{ action: "created", path: filePath }]);

    assert.deepEqual(notifications, [
      { id: "one", method: "workspace/didCreateFiles" },
      { id: "two", method: "workspace/didCreateFiles" },
    ]);
    manager.sessions.clear();
  });

  it("does not apply one server's preparation when another server rejects", async () => {
    const filter = { pattern: { glob: "**/*.ts" } };
    const filePath = path.join("C:", "project", "file.ts");
    let text = "original";
    const edit = {
      changes: {
        [C.pathToUri(filePath)]: [
          {
            range: { start: { line: 0, character: 0 }, end: { line: 0, character: 8 } },
            newText: "prepared",
          },
        ],
      },
    };
    registerFakeSession(manager, {
      state: "running",
      adapter: { grammarScopes: [] },
      capabilities: { workspace: { fileOperations: { willDelete: { filters: [filter] } } } },
      request: async () => edit,
    });
    registerFakeSession(manager, {
      state: "running",
      adapter: { displayName: "Second", grammarScopes: [] },
      capabilities: { workspace: { fileOperations: { willDelete: { filters: [filter] } } } },
      request: async () => {
        throw new Error("not ready");
      },
    });
    mock.method(manager.workspaceEdits, "applyWorkspaceEdits", async () => {
      text = "prepared";
      return true;
    });

    assert.equal(await manager.willDeleteFiles({ paths: [filePath] }), false);

    assert.equal(text, "original");
    assert.equal(manager.workspaceEdits.applyWorkspaceEdits.mock.callCount(), 0);
    manager.sessions.clear();
  });

  it("applies non-overlapping preparations from two servers in one transaction", async () => {
    const filter = { pattern: { glob: "**/*.ts" } };
    const filePath = path.join("C:", "project", "file.ts");
    const uri = C.pathToUri(filePath);
    const editor = await lumine.workspace.buildTextEditor();
    editor.setText("one two");
    mock.method(manager.workspaceEdits, "editorForWorkspaceEdit", async () => editor);
    const responses = [
      { changes: { [uri]: [{ range: lspRange(0, 0, 3), newText: "ONE" }] } },
      { changes: { [uri]: [{ range: lspRange(0, 4, 7), newText: "TWO" }] } },
    ];
    responses.forEach((edit) =>
      registerFakeSession(manager, {
        state: "running",
        adapter: { grammarScopes: [] },
        capabilities: { workspace: { fileOperations: { willRename: { filters: [filter] } } } },
        request: async () => edit,
      }),
    );

    const applied = await manager.willRenameFiles({
      files: [{ oldPath: filePath, newPath: path.join("C:", "project", "next.ts") }],
    });

    assert.equal(applied, true);
    assert.equal(editor.getText(), "ONE TWO");
    editor.destroy();
    manager.sessions.clear();
  });

  it("cancels a tree-view operation when a server preparation fails", async () => {
    const filePath = path.join("C:", "project", "file.ts");
    const session = {
      state: "running",
      adapter: { displayName: "TypeScript", grammarScopes: [] },
      capabilities: {
        workspace: {
          fileOperations: {
            willDelete: { filters: [{ pattern: { glob: "**/*.ts" } }] },
          },
        },
      },
      request: async () => {
        throw new Error("index unavailable");
      },
    };
    registerFakeSession(manager, session);

    assert.equal(await manager.willDeleteFiles({ paths: [filePath] }), false);

    manager.sessions.clear();
  });

  it("notifies running sessions about workspace folder changes", async () => {
    const notifications = [];
    const session = {
      state: "running",
      adapter: { sessionScope: "workspace", grammarScopes: [] },
      capabilities: { workspace: { workspaceFolders: { changeNotifications: true } } },
      notify: (method, params) => notifications.push({ method, params }),
      stop: () => {},
    };
    registerFakeSession(manager, session);
    manager.knownRoots = [];
    session.announcedProjectRoots = new Set();
    await manager.projectPathsChanged();
    const roots = lumine.project.getPaths();
    if (roots.length) {
      assert.equal(notifications[0].method, "workspace/didChangeWorkspaceFolders");
      assert.equal(notifications[0].params.event.added.length, roots.length);
    }
    assert.deepEqual(manager.knownRoots, roots);
    manager.sessions.clear();
  });
});

describe("LanguageServerManager diagnostics", () => {
  let manager;
  let session;
  const uri = "file:///project/main.test";

  beforeEach(() => {
    manager = new LanguageServerManager();
    // Keyed the way a real session keys it, so a server's own spelling of the
    // same file finds this document.
    session = { documents: new Map([[C.uriKey(uri), { version: 4 }]]) };
  });

  afterEach(async () => manager.deactivate());

  it("accepts diagnostics for the current document version", () => {
    manager.publishDiagnostics(session, { uri, version: 4, diagnostics: [{ message: "current" }] });
    assert.equal(manager.diagnosticsFor(session, uri)[0].message, "current");
  });

  it("drops versioned diagnostics for any other document snapshot", () => {
    const published = mock.fn();
    manager.onDidPublishDiagnostics(published);
    manager.publishDiagnostics(session, { uri, version: 3, diagnostics: [{ message: "old" }] });
    manager.publishDiagnostics(session, { uri, version: 5, diagnostics: [{ message: "future" }] });

    assert.deepEqual(manager.diagnosticsFor(session, uri), []);
    assert.equal(published.mock.callCount(), 0);
  });

  it("accepts unversioned diagnostics and diagnostics for unopened files", () => {
    manager.publishDiagnostics(session, { uri, diagnostics: [{ message: "unversioned" }] });
    const unopened = "file:///project/other.test";
    manager.publishDiagnostics(session, {
      uri: unopened,
      version: 12,
      diagnostics: [{ message: "workspace" }],
    });

    assert.equal(manager.diagnosticsFor(session, uri)[0].message, "unversioned");
    assert.equal(manager.diagnosticsFor(session, unopened)[0].message, "workspace");
  });

  it("finds them again under the client's spelling of the same file", () => {
    // Pyright echoes `file:///c%3A/…DEMOUS~1/…` for the
    // `file:///C:/…DEMOUS%7E1/…` it was given. Stored under one and looked up
    // under the other, every lookup came back empty — which is what the
    // intentions provider reads to give a server the diagnostic it should fix,
    // so quick fixes were offered no context at all.
    const fromClient = "file:///C:/Users/DEMOUS%7E1/project/greeter.py";
    const fromServer = "file:///c%3A/Users/DEMOUS~1/project/greeter.py";
    const windows = { documents: new Map([[C.uriKey(fromClient), { version: 1 }]]) };

    manager.publishDiagnostics(windows, {
      uri: fromServer,
      diagnostics: [{ message: '"Path" is not defined' }],
    });

    assert.equal(manager.diagnosticsFor(windows, fromClient)[0].message, '"Path" is not defined');
    assert.deepEqual(manager.diagnosticCountFor(windows), { total: 1, files: 1 });
  });

  it("reports the server's own spelling back to consumers", () => {
    // The linter turns the URI it receives into a file path, so rewriting it to
    // the canonical key would hand it something that is not a URI at all.
    const published = [];
    manager.onDidPublishDiagnostics((event) => published.push(event.uri));
    const fromServer = "file:///c%3A/Users/DEMOUS~1/project/greeter.py";
    const windows = { documents: new Map() };

    manager.publishDiagnostics(windows, { uri: fromServer, diagnostics: [{ message: "x" }] });
    manager.clearDiagnosticsForSession(windows);

    assert.deepEqual(published, [fromServer, fromServer]);
  });

  it("lets the adapter have the last word on what its server reported", () => {
    // ide-json drops "Comments are not permitted in JSON" this way, rather than
    // hiding the comments from the server and having to put them back into
    // every edit that comes home.
    const seen = [];
    const filtered = {
      ...session,
      transformDiagnostics: (diagnostics, publishedUri, document) => {
        seen.push({ uri: publishedUri, version: document?.version });
        return diagnostics.filter(({ code }) => code !== 521);
      },
    };
    const published = [];
    manager.onDidPublishDiagnostics((event) => published.push(event.diagnostics));

    manager.publishDiagnostics(filtered, {
      uri,
      version: 4,
      diagnostics: [{ message: "Comments are not permitted in JSON.", code: 521 }, { code: 519 }],
    });

    // Stored, emitted and counted all read the filtered list: nothing keeps an
    // unfiltered copy that a consumer could reach instead.
    assert.deepEqual(manager.diagnosticsFor(filtered, uri), [{ code: 519 }]);
    assert.deepEqual(published, [[{ code: 519 }]]);
    assert.deepEqual(manager.diagnosticCountFor(filtered), { total: 1, files: 1 });
    assert.deepEqual(seen, [{ uri, version: 4 }]);
  });

  it("publishes what the server sent when no adapter filters it", () => {
    const untouched = { ...session, transformDiagnostics: () => undefined };
    manager.publishDiagnostics(untouched, { uri, version: 4, diagnostics: [{ code: 519 }] });
    assert.deepEqual(manager.diagnosticsFor(untouched, uri), [{ code: 519 }]);
  });
});

describe("LanguageServerManager restart", () => {
  let manager;
  beforeEach(() => {
    manager = new LanguageServerManager();
  });
  afterEach(async () => manager.deactivate());

  // Not `sessionAt`: these are about what the supervisor reads off a session,
  // and every field it reads has to be stated here rather than defaulted.
  const failedSession = (fields = {}) => ({
    adapter: { id: "test", displayName: "Test Language Server" },
    restartCount: 0,
    failureCount: 0,
    runningSince: null,
    state: "failed",
    stop: async () => {},
    ...fields,
  });

  afterEach(() => lumine.config.unset("ide.restartLimit"));

  it("says so once when a server has exited more often than it may be restarted", () => {
    // Giving up was silent: the retries stopped, the status item read "failed",
    // and the reason sat unread in the log.
    lumine.config.set("ide.restartLimit", 2);
    const session = failedSession({ failureCount: 2 });
    registerFakeSession(manager, session);
    const exhausted = [];
    manager.onDidExhaustRestarts((event) => exhausted.push(event.session));

    manager.scheduleRestart(session);
    // Every later exit reaches this again; the user is told once.
    manager.scheduleRestart(session);
    manager.scheduleRestart(session);

    assert.deepEqual(exhausted, [session]);
  });

  it("keeps quiet while it still has restarts left", () => {
    lumine.config.set("ide.restartLimit", 3);
    const session = failedSession();
    registerFakeSession(manager, session);
    const exhausted = [];
    manager.onDidExhaustRestarts((event) => exhausted.push(event.session));
    manager.scheduleRestart(session);
    assert.deepEqual(exhausted, []);
    assert.equal(session.failureCount, 1);
  });

  it("gives up on a server that dies on every start", async (t) => {
    using clock = useClock(t);

    // The failure run used to live on the session, and a restart replaces the
    // session, so the run was never longer than one: the status bar read
    // "failed", the details read "restarted 1×", and the limit was never
    // reached however often the server died. Driven through the real restart,
    // since carrying the run across the replacements is the whole fix.
    lumine.config.set("ide.restartLimit", 3);
    mock.method(ServerSession.prototype, "start", async function () {
      // What a server that dies during the handshake leaves behind: a failed
      // session, and a rejection for whoever asked for the start.
      this.setState("failed", new Error("Server exited (1)"));
      throw new Error("Server exited (1)");
    });
    const launch = { command: "does-not-exist" };
    const adapter = {
      id: "test",
      displayName: "Test Language Server",
      grammarScopes: ["source.test"],
      resolveServer: async () => launch,
    };
    const rootPath = path.join(path.sep, "tmp", "project");
    const session = new ServerSession(manager, adapter, rootPath, launch);
    registerFakeSession(manager, session);
    const exhausted = [];
    manager.onDidExhaustRestarts((event) => exhausted.push(event.session));

    manager.scheduleRestart(session);
    // Longer than the longest backoff, so each round is one whole retry.
    for (let round = 0; round < 5; round++) {
      clock.tick(30000);
      await flushPromises();
    }

    assert.equal(exhausted.length, 1);
    // Three restarts, each of which died again — which is what the user is
    // told, and what the details report about the server that is left.
    assert.equal(exhausted[0].failureCount, 3);
    assert.equal(exhausted[0].restartCount, 3);
    // And nothing keeps trying behind the notification.
    assert.equal(manager.controllerForSession(session).retryTimer, null);
    assert.equal(manager.controllerForSession(session).retrySource, null);
  });

  it("starts a fresh run for a restart somebody asked for", async () => {
    // The user acted — installed the binary, corrected a setting — and what
    // they fixed deserves the same patience the first start had.
    mock.method(ServerSession.prototype, "start", async function () {
      this.setState("running");
    });
    const launch = { command: "server" };
    const adapter = {
      id: "test",
      displayName: "Test Language Server",
      grammarScopes: ["source.test"],
      resolveServer: async () => launch,
    };
    const rootPath = path.join(path.sep, "tmp", "project");
    const key = manager.keyFor(adapter, rootPath);
    const session = new ServerSession(manager, adapter, rootPath, launch);
    session.restartCount = 4;
    session.failureCount = 2;
    registerFakeSession(manager, session);

    const restarted = await manager.restart(session);
    assert.notEqual(restarted, null);

    const replacement = manager.sessions.get(key);
    assert.notEqual(replacement, session);
    // Still the same server as far as the details are concerned.
    assert.equal(replacement.restartCount, 5);
    assert.equal(replacement.failureCount, 0);
  });

  it("gives a server that stayed up its retries back", (t) => {
    using clock = useClock(t);

    // A crash after hours of work is not the same incident as the one before
    // it, and counting them together would retire a server over an afternoon
    // weeks earlier.
    lumine.config.set("ide.restartLimit", 3);
    const session = failedSession({ failureCount: 3, runningSince: Date.now() });
    registerFakeSession(manager, session);
    const exhausted = [];
    manager.onDidExhaustRestarts((event) => exhausted.push(event.session));
    clock.tick(60000);

    manager.scheduleRestart(session);

    assert.deepEqual(exhausted, []);
    assert.equal(session.failureCount, 1);
  });

  it("holds a server that only just started to its remaining retries", (t) => {
    using clock = useClock(t);

    lumine.config.set("ide.restartLimit", 3);
    const session = failedSession({ failureCount: 3, runningSince: Date.now() });
    registerFakeSession(manager, session);
    const exhausted = [];
    manager.onDidExhaustRestarts((event) => exhausted.push(event.session));
    clock.tick(5000);

    manager.scheduleRestart(session);

    assert.deepEqual(exhausted, [session]);
  });

  it("keeps one retry in flight for a session", () => {
    // A start that fails is reported by the exit handler and by the caller that
    // awaited it. Two timers for one session would double the servers with
    // every round.
    lumine.config.set("ide.restartLimit", 3);
    const session = failedSession();
    registerFakeSession(manager, session);

    manager.scheduleRestart(session);
    const controller = manager.controllerForSession(session);
    const retryTimer = controller.retryTimer;
    manager.scheduleRestart(session);

    assert.notEqual(controller.retryTimer, null);
    assert.equal(controller.retryTimer, retryTimer);
    assert.equal(controller.retrySource, session);
    assert.equal(session.failureCount, 1);
  });

  it("drops a pending retry when the session is forgotten", (t) => {
    using clock = useClock(t);

    lumine.config.set("ide.restartLimit", 3);
    const session = failedSession();
    registerFakeSession(manager, session);
    const controller = manager.controllerForSession(session);
    mock.method(controller, "restart", () => {});

    manager.scheduleRestart(session);
    manager.forget(session);
    clock.tick(30000);

    assert.equal(controller.restart.mock.callCount(), 0);
    assert.equal(controller.retryTimer, null);
    assert.equal(controller.retrySource, null);
  });

  it("declines to restart a server the adapter says is not installed", async () => {
    // `null` is the documented way for an adapter to say the binary is gone,
    // and attaching honours it by starting nothing. Restarting used to build a
    // session around no launch and start it, which failed deep inside with
    // "Cannot destructure property 'command' of 'this.launch'" — a message that
    // says nothing about the binary.
    const adapter = {
      id: "test",
      displayName: "Test Language Server",
      grammarScopes: ["source.test"],
      resolveServer: async () => null,
    };
    const session = {
      adapter,
      rootPath: path.join(path.sep, "tmp", "project"),
      state: "running",
      documents: new Map(),
      folders: new Set(),
      stop: mock.fn(async () => {}),
    };
    registerFakeSession(manager, session);

    let result;
    let thrown = null;
    try {
      result = await manager.restart(session);
    } catch (error) {
      thrown = error;
    }

    assert.equal(thrown, null);
    assert.equal(result, null);
    assert.notEqual(session.stop.mock.callCount(), 0);
    // Forgotten, so the crash-retry loop stops rather than failing forever.
    assert.deepEqual(manager.keysFor(session), []);
    assert.ok(manager.getLog("test").includes("not available"));
  });

  it("shares one restart operation for concurrent callers", async () => {
    const resolution = deferred();
    const adapter = {
      id: "test",
      displayName: "Test Language Server",
      grammarScopes: ["source.test"],
      resolveServer: mock.fn(() => resolution.promise),
    };
    const rootPath = path.join(path.sep, "tmp", "project");
    const session = failedSession({
      adapter,
      rootPath,
      state: "running",
      documents: new Map(),
      folders: new Set([rootPath]),
      stop: mock.fn(async () => {
        session.state = "stopped";
      }),
    });
    registerFakeSession(manager, session);
    mock.method(ServerSession.prototype, "start", async function () {
      this.state = "running";
    });
    mock.method(ServerSession.prototype, "stop", async function () {
      this.state = "stopped";
    });
    mock.method(manager, "reattachAll", async () => {});

    const first = manager.restart(session);
    const concurrent = manager.restart(session);
    assert.equal(concurrent, first);
    await flushPromises();
    assert.equal(adapter.resolveServer.mock.callCount(), 1);
    resolution.resolve({ command: "server" });

    const replacement = await first;
    assert.notEqual(replacement, session);
    assert.equal(session.stop.mock.callCount(), 1);
    assert.equal(ServerSession.prototype.start.mock.callCount(), 1);
    assert.notEqual(manager.restart(session), first);
    assert.equal(await manager.restart(session), null);
  });

  it("restarts after exit delivery times out once the old process has exited", async () => {
    const adapter = {
      id: "test",
      displayName: "Test Language Server",
      grammarScopes: ["source.test"],
      resolveServer: async () => ({ command: "server" }),
    };
    manager.registerAdapter(adapter);
    const rootPath = path.join(path.sep, "tmp", "project");
    const timeout = Object.assign(new Error("Timed out after 1000ms"), {
      exitNotificationTimedOut: true,
    });
    const failure = timeout;
    const session = failedSession({
      adapter,
      rootPath,
      state: "running",
      processExited: true,
      process: { exitCode: 0, signalCode: null },
      documents: new Map(),
      folders: new Set([rootPath]),
      stop: mock.fn(async () => {
        throw failure;
      }),
    });
    registerFakeSession(manager, session);
    mock.method(ServerSession.prototype, "start", async function () {
      this.state = "running";
    });
    mock.method(ServerSession.prototype, "stop", async function () {
      this.state = "stopped";
    });
    mock.method(manager, "reattachAll", async () => {});
    const notification = mock.method(lumine.notifications, "addError", () => {});

    const [replacement] = await manager.restartAdapter(adapter, { reportErrors: true });
    await flushPromises();

    assert.notEqual(replacement, session);
    assert.equal(replacement.state, "running");
    assert.equal(notification.mock.callCount(), 0);
    assert.ok(
      manager
        .getLog("test")
        .includes("Exit notification timed out; continuing restart after process exit"),
    );
  });

  it("keeps the healthy server when preparing its replacement fails", async () => {
    const adapter = {
      id: "test",
      displayName: "Test Language Server",
      grammarScopes: ["source.test"],
      resolveServer: async () => {
        throw new Error("bad configured path");
      },
    };
    const rootPath = path.join(path.sep, "tmp", "project");
    const session = failedSession({
      adapter,
      rootPath,
      state: "running",
      documents: new Map(),
      folders: new Set([rootPath]),
      stop: mock.fn(),
    });
    registerFakeSession(manager, session);

    await assert.rejects(manager.restart(session), { message: /bad configured path/ });
    assert.equal(session.stop.mock.callCount(), 0);
    assert.equal(manager.sessionForRoute(adapter, rootPath), session);
  });

  it("cleans up a replacement whose start rejects before surfacing the error", async () => {
    const adapter = {
      id: "test",
      displayName: "Test Language Server",
      grammarScopes: ["source.test"],
      resolveServer: async () => ({ command: "server" }),
    };
    const rootPath = path.join(path.sep, "tmp", "project");
    const session = failedSession({
      adapter,
      rootPath,
      state: "running",
      documents: new Map(),
      folders: new Set([rootPath]),
      stop: mock.fn(async () => {
        session.state = "stopped";
      }),
    });
    registerFakeSession(manager, session);
    const startResult = new Error("initialize failed");
    mock.method(ServerSession.prototype, "start", async () => {
      throw startResult;
    });
    const stop = mock.method(ServerSession.prototype, "stop", async function () {
      this.state = "stopped";
    });

    await assert.rejects(manager.restart(session), { message: /initialize failed/ });

    assert.equal(stop.mock.callCount(), 1);
    assert.equal(stop.mock.calls.at(-1).this.state, "stopped");
    assert.deepEqual(manager.allSessions(), []);
  });

  it("preflights initialization options and settings before stopping the old server", async () => {
    const order = [];
    const adapter = {
      id: "test",
      displayName: "Test Language Server",
      grammarScopes: ["source.test"],
      resolveServer: async () => {
        order.push("resolve");
        return { command: "server" };
      },
      getInitializationOptions: async () => {
        order.push("initializationOptions");
        return { mode: "new" };
      },
      getSettings: async () => {
        order.push("settings");
        throw new Error("invalid settings");
      },
    };
    const rootPath = path.join(path.sep, "tmp", "project");
    const session = failedSession({
      adapter,
      rootPath,
      state: "running",
      documents: new Map(),
      folders: new Set([rootPath]),
      stop: mock.fn(async () => order.push("stop")),
    });
    registerFakeSession(manager, session);

    await assert.rejects(manager.restart(session), { message: /invalid settings/ });

    assert.deepEqual(order, ["resolve", "initializationOptions", "settings"]);
    assert.equal(session.stop.mock.callCount(), 0);
    assert.equal(manager.sessionForRoute(adapter, rootPath), session);
  });

  it("actively cancels a starting replacement when a newer generation arrives", async () => {
    const hangingStart = deferred();
    let firstReplacement;
    let starts = 0;
    const adapter = {
      id: "test",
      displayName: "Test Language Server",
      grammarScopes: ["source.test"],
      resolveServer: async () => ({ command: `server-${starts + 1}` }),
    };
    const rootPath = path.join(path.sep, "tmp", "project");
    const session = failedSession({
      adapter,
      rootPath,
      state: "running",
      documents: new Map(),
      folders: new Set([rootPath]),
      stop: mock.fn(async () => {
        session.state = "stopped";
      }),
    });
    registerFakeSession(manager, session);
    mock.method(ServerSession.prototype, "start", function () {
      starts++;
      if (starts === 1) {
        firstReplacement = this;
        return hangingStart.promise;
      }
      this.state = "running";
      return Promise.resolve();
    });
    const stop = mock.method(ServerSession.prototype, "stop", function () {
      this.state = "stopped";
      if (this === firstReplacement) hangingStart.resolve();
      return Promise.resolve();
    });
    mock.method(manager, "reattachAll", async () => {});

    const restarting = manager.restart(session);
    await flushPromises();
    assert.equal(starts, 1);
    const controller = manager.controllerForSession(firstReplacement);
    const joined = controller.restart({ force: true });

    assert.equal(joined, restarting);
    assert.ok(stop.mock.calls.some((call) => isDeepStrictEqual(call.arguments, [])));
    assert.equal(firstReplacement.state, "stopped");
    const replacement = await restarting;
    assert.equal(starts, 2);
    assert.notEqual(replacement, firstReplacement);
    assert.equal(replacement.state, "running");
  });

  it("discards a resolved launch when a newer restart generation exists", async () => {
    const firstResolution = deferred();
    let calls = 0;
    const adapter = {
      id: "test",
      displayName: "Test Language Server",
      grammarScopes: ["source.restart-generation"],
      resolveServer: () => (++calls === 1 ? firstResolution.promise : { command: "new-server" }),
    };
    const rootPath = path.join(path.sep, "tmp", "project");
    const session = failedSession({
      adapter,
      rootPath,
      state: "running",
      documents: new Map(),
      folders: new Set([rootPath]),
      stop: mock.fn(async () => {
        session.state = "stopped";
      }),
    });
    mock.method(manager, "reattachAll", async () => {});
    manager.registerAdapter(adapter);
    registerFakeSession(manager, session);
    mock.method(ServerSession.prototype, "start", async function () {
      this.state = "running";
    });
    mock.method(ServerSession.prototype, "stop", async function () {
      this.state = "stopped";
    });

    const restarting = manager.restartAdapter(adapter);
    // The first resolver must have entered before a later generation can
    // supersede its pending result; observation readiness precedes that entry.
    await flushPromises();
    const joined = manager.restartAdapter(adapter);
    assert.equal(joined, restarting);
    firstResolution.resolve({ command: "stale-server" });

    const [replacement] = await restarting;
    assert.equal(calls, 2);
    assert.equal(session.stop.mock.callCount(), 1);
    assert.equal(replacement.launch.command, "new-server");
    assert.equal(ServerSession.prototype.start.mock.callCount(), 1);
  });

  it("continues with the latest generation when an obsolete stop rejects", async () => {
    const stopping = deferred();
    let version = "first";
    const adapter = {
      id: "test",
      displayName: "Test Language Server",
      grammarScopes: ["source.stop-generation"],
      resolveServer: mock.fn(async () => ({
        command: `${version}-server`,
      })),
    };
    manager.registerAdapter(adapter);
    const rootPath = path.join(path.sep, "tmp", "project");
    const session = failedSession({
      adapter,
      rootPath,
      state: "running",
      processExited: true,
      process: { exitCode: null, signalCode: null },
      documents: new Map(),
      folders: new Set([rootPath]),
      stop: mock.fn(() => stopping.promise),
    });
    registerFakeSession(manager, session);
    mock.method(ServerSession.prototype, "start", async function () {
      this.state = "running";
    });
    mock.method(ServerSession.prototype, "stop", async function () {
      this.state = "stopped";
    });
    mock.method(manager, "reattachAll", async () => {});

    const restarting = manager.restartAdapter(adapter);
    await flushPromises();
    assert.notEqual(session.stop.mock.callCount(), 0);
    version = "latest";
    const joined = manager.restartAdapter(adapter);
    assert.equal(joined, restarting);
    stopping.reject(new Error("obsolete stop failure"));

    const [replacement] = await restarting;
    assert.equal(adapter.resolveServer.mock.callCount(), 2);
    assert.equal(session.stop.mock.callCount(), 1);
    assert.equal(replacement.launch.command, "latest-server");
    assert.equal(replacement.state, "running");
  });

  it("does not start a newer generation when the old process may still be alive", async () => {
    const stopping = deferred();
    let version = "first";
    const adapter = {
      id: "test",
      displayName: "Test Language Server",
      grammarScopes: ["source.live-stop-generation"],
      resolveServer: mock.fn(async () => ({
        command: `${version}-server`,
      })),
    };
    manager.registerAdapter(adapter);
    const rootPath = path.join(path.sep, "tmp", "project");
    const session = failedSession({
      adapter,
      rootPath,
      state: "running",
      processExited: false,
      process: { exitCode: null, signalCode: null },
      documents: new Map(),
      folders: new Set([rootPath]),
      stop: mock.fn(() => stopping.promise),
    });
    registerFakeSession(manager, session);
    const start = mock.method(ServerSession.prototype, "start", async function () {
      this.state = "running";
    });
    mock.method(manager, "reattachAll", async () => {});

    const restarting = manager.restartAdapter(adapter);
    await flushPromises();
    version = "latest";
    assert.equal(manager.restartAdapter(adapter), restarting);
    session.state = "stopped";
    stopping.reject(new Error("old process is still alive"));

    await assert.rejects(restarting, { message: /old process is still alive/ });
    assert.equal(adapter.resolveServer.mock.callCount(), 1);
    assert.equal(start.mock.callCount(), 0);
    assert.deepEqual(manager.allSessions(), []);
    const controller = manager.controllerForSession(session);
    assert.equal(controller.blockedByLiveStop, session);
    controller.explicitDemand = false;
    manager.pruneUndemandedControllers();
    assert.equal(manager.controllerForRoute(adapter, rootPath), controller);

    const filePath = path.join(rootPath, "reopened.test");
    const editor = {
      getPath: () => filePath,
      getGrammar: () => ({ scopeName: "source.live-stop-generation" }),
    };
    const getTextEditorsResult = [editor];
    mock.method(lumine.workspace, "getTextEditors", () => getTextEditorsResult);

    version = "after-exit";
    const finalRestart = manager.restartAdapter(adapter);
    const attaching = manager.ensureSession(adapter, rootPath, { filePath });
    await flushPromises();
    assert.equal(adapter.resolveServer.mock.callCount(), 1);
    assert.equal(start.mock.callCount(), 0);
    assert.equal(manager.controllerForRoute(adapter, rootPath), controller);

    session.processExited = true;
    manager.didExitProcess(session);
    const [replacement] = await finalRestart;
    assert.equal(await attaching, replacement);
    assert.equal(adapter.resolveServer.mock.callCount(), 2);
    assert.equal(start.mock.callCount(), 1);
    assert.equal(replacement.launch.command, "after-exit-server");
  });

  it("does not reattach an adapter whose restart round failed", async () => {
    const failure2 = new Error("restart preflight failed");
    const adapter = {
      id: "test",
      displayName: "Test Language Server",
      grammarScopes: ["source.restart-failure"],
      resolveServer: mock.fn(async () => {
        throw failure2;
      }),
    };
    manager.registerAdapter(adapter);
    const rootPath = path.join(path.sep, "tmp", "project");
    const session = failedSession({
      adapter,
      rootPath,
      state: "running",
      documents: new Map(),
      folders: new Set([rootPath]),
      stop: mock.fn(),
    });
    registerFakeSession(manager, session);
    const reattach = mock.method(manager, "reattachAll", async () => {});
    const notification = mock.method(lumine.notifications, "addError", () => {});

    const restarting = manager.restartAdapter(adapter, { reportErrors: true });
    await assert.rejects(restarting, { message: /restart preflight failed/ });
    await flushPromises();

    assert.equal(adapter.resolveServer.mock.callCount(), 1);
    assert.equal(session.stop.mock.callCount(), 0);
    assert.equal(reattach.mock.callCount(), 0);
    assert.equal(notification.mock.callCount(), 1);
  });

  it("re-preflights when the controller root changes during resolution", async () => {
    const firstResolution = deferred();
    const rootA = path.join(path.sep, "tmp", "a");
    const rootB = path.join(path.sep, "tmp", "b");
    const contexts = [];
    const adapter = {
      id: "test",
      displayName: "Test Language Server",
      grammarScopes: ["source.test"],
      resolveServer: (context) => {
        contexts.push(context.rootPath);
        return contexts.length === 1
          ? firstResolution.promise
          : { command: "server-from-current-root" };
      },
    };
    const session = failedSession({
      adapter,
      rootPath: rootA,
      state: "running",
      documents: new Map(),
      folders: new Set([rootA, rootB]),
      stop: mock.fn(async () => {
        session.state = "stopped";
      }),
    });
    registerFakeSession(manager, session);
    const controller = manager.controllerForSession(session);
    mock.method(ServerSession.prototype, "start", async function () {
      this.state = "running";
    });
    mock.method(ServerSession.prototype, "stop", async function () {
      this.state = "stopped";
    });
    mock.method(manager, "reattachAll", async () => {});

    const restarting = manager.restart(session);
    await flushPromises();
    manager.unbindController(controller, rootA);
    controller.rootPath = rootB;
    session.rootPath = rootB;
    controller.structureChanged();
    await flushPromises();

    const replacement = await restarting;
    firstResolution.resolve({ command: "stale-root" });
    assert.deepEqual(contexts, [rootA, rootB]);
    assert.equal(session.stop.mock.callCount(), 1);
    assert.equal(replacement.rootPath, rootB);
    assert.deepEqual(
      replacement.startup.workspaceFolders.map(({ uri }) => uri),
      [C.pathToUri(rootB)],
    );
  });

  it("does not let an automatic retry downgrade a configuration restart", async (t) => {
    using clock = useClock(t);

    const resolution = deferred();
    const adapter = {
      id: "test",
      displayName: "Test Language Server",
      grammarScopes: ["source.test"],
      resolveServer: () => resolution.promise,
    };
    const rootPath = path.join(path.sep, "tmp", "project");
    const session = failedSession({
      adapter,
      rootPath,
      state: "running",
      documents: new Map(),
      folders: new Set([rootPath]),
      stop: mock.fn(async () => {
        session.state = "stopped";
      }),
    });
    registerFakeSession(manager, session);
    mock.method(ServerSession.prototype, "start", async function () {
      this.state = "running";
    });
    mock.method(ServerSession.prototype, "stop", async function () {
      this.state = "stopped";
    });
    mock.method(manager, "reattachAll", async () => {});

    const restarting = manager.restart(session);
    await flushPromises();
    manager.scheduleRestart(session);
    clock.tick(1000);
    await flushPromises();
    const controller = manager.controllerForSession(session);
    assert.equal(controller.desiredRetry, false);
    resolution.resolve({ command: "configured-server" });

    const replacement = await restarting;
    assert.equal(replacement.failureCount, 0);
    assert.equal(replacement.launch.command, "configured-server");
  });

  it("ignores an old retry timer after a healthy manual replacement is running", async (t) => {
    using clock = useClock(t);

    const resolution = deferred();
    const adapter = {
      id: "test",
      displayName: "Test Language Server",
      grammarScopes: ["source.test"],
      resolveServer: mock.fn(() => resolution.promise),
    };
    const rootPath = path.join(path.sep, "tmp", "project");
    const session = failedSession({
      adapter,
      rootPath,
      state: "running",
      documents: new Map(),
      folders: new Set([rootPath]),
      stop: mock.fn(async () => {
        session.state = "stopped";
      }),
    });
    registerFakeSession(manager, session);
    const start = mock.method(ServerSession.prototype, "start", async function () {
      this.state = "running";
    });
    const stop = mock.method(ServerSession.prototype, "stop", async function () {
      this.state = "stopped";
    });
    mock.method(manager, "reattachAll", async () => {});

    const restarting = manager.restart(session);
    await flushPromises();
    manager.scheduleRestart(session);
    resolution.resolve({ command: "healthy-server" });
    const replacement = await restarting;
    await flushPromises();
    assert.equal(manager.controllerForSession(replacement).restartPromise, null);

    clock.tick(1000);
    await flushPromises();

    assert.equal(manager.sessionForRoute(adapter, rootPath), replacement);
    assert.equal(replacement.state, "running");
    assert.equal(adapter.resolveServer.mock.callCount(), 1);
    assert.equal(start.mock.callCount(), 1);
    assert.equal(stop.mock.callCount(), 0);
    assert.equal(manager.controllerForSession(session).retryTimer, null);
    assert.equal(manager.controllerForSession(session).retrySource, null);
  });

  it("cancels a restart that is still resolving when the server is disconnected", async () => {
    const resolution = deferred();
    const adapter = {
      id: "test",
      displayName: "Test Language Server",
      grammarScopes: ["source.test"],
      resolveServer: () => resolution.promise,
    };
    const rootPath = path.join(path.sep, "tmp", "project");
    const session = failedSession({
      adapter,
      rootPath,
      state: "running",
      documents: new Map(),
      folders: new Set([rootPath]),
      stop: mock.fn(async () => {
        session.state = "stopped";
      }),
    });
    registerFakeSession(manager, session);
    const start = mock.method(ServerSession.prototype, "start", () => {});

    const restarting = manager.restart(session);
    await manager.disconnect(session);
    resolution.resolve({ command: "too-late" });

    assert.equal(await restarting, null);
    assert.equal(start.mock.callCount(), 0);
    assert.deepEqual(manager.allSessions(), []);
    assert.equal(manager.controllers.size, 0);
  });

  it("starts a previously unavailable controller after an adapter restart", async () => {
    let available = false;
    const adapter = {
      id: "test",
      displayName: "Test Language Server",
      grammarScopes: ["source.test"],
      restartKeyPaths: ["test.serverPath"],
      resolveServer: async () => (available ? { command: "server" } : null),
    };
    manager.registerAdapter(adapter);
    const rootPath = path.join(path.sep, "tmp", "project");
    assert.equal(await manager.ensureSession(adapter, rootPath), null);
    mock.method(ServerSession.prototype, "start", async function () {
      this.state = "running";
    });
    mock.method(ServerSession.prototype, "stop", async function () {
      this.state = "stopped";
    });
    available = true;

    await manager.restartAdapter(adapter);

    assert.equal(manager.sessionForRoute(adapter, rootPath)?.state, "running");
  });

  it("does not start a pending project controller after its last editor closes", async () => {
    const resolution = deferred();
    let open = true;
    const rootPath = lumine.project.getPaths()[0];
    await lumine.project.getWatcherPromise(rootPath);
    const filePath = path.join(rootPath, "pending.test");
    const editor = {
      getPath: () => filePath,
      getGrammar: () => ({ scopeName: "source.pending" }),
    };
    const adapter = {
      id: "test",
      displayName: "Test Language Server",
      grammarScopes: ["source.pending"],
      resolveServer: mock.fn(() => resolution.promise),
    };
    manager.adapters.set(adapter.id, adapter);
    mock.method(lumine.workspace, "getTextEditors", () => (open ? [editor] : []));
    const start = mock.method(ServerSession.prototype, "start", () => {});

    const starting = manager.ensureSession(adapter, rootPath, { filePath });
    await flushPromises();
    assert.notEqual(adapter.resolveServer.mock.callCount(), 0);
    open = false;
    manager.pruneUndemandedControllers();

    assert.equal(await starting, null);
    resolution.resolve({ command: "too-late" });
    await flushPromises();
    assert.equal(start.mock.callCount(), 0);
    assert.equal(manager.controllers.size, 0);
  });

  it("does not revive an unavailable project controller after its demand closes", async () => {
    let open = true;
    let resolves = 0;
    const rootPath = lumine.project.getPaths()[0];
    const filePath = path.join(rootPath, "main.test");
    const editor = {
      getPath: () => filePath,
      getGrammar: () => ({ scopeName: "source.unavailable" }),
    };
    const adapter = {
      id: "test",
      displayName: "Test Language Server",
      grammarScopes: ["source.unavailable"],
      resolveServer: async () => {
        resolves++;
        return null;
      },
    };
    manager.adapters.set(adapter.id, adapter);
    mock.method(lumine.workspace, "getTextEditors", () => (open ? [editor] : []));

    assert.equal(await manager.ensureSession(adapter, rootPath, { filePath }), null);
    assert.equal(manager.controllers.size, 1);
    open = false;
    await manager.restartAdapter(adapter);

    assert.equal(resolves, 1);
    assert.equal(manager.controllers.size, 0);
    assert.deepEqual(manager.allSessions(), []);
  });

  it("does not let a late resolver from an unregistered adapter replace its successor", async () => {
    const oldResolution = deferred();
    const oldAdapter = {
      id: "test",
      displayName: "Old Test",
      grammarScopes: ["source.test"],
      resolveServer: () => oldResolution.promise,
    };
    manager.registerAdapter(oldAdapter);
    const rootPath = path.join(path.sep, "tmp", "project");
    const oldEnsure = manager.ensureSession(oldAdapter, rootPath);
    await manager.unregisterAdapter(oldAdapter);

    const newAdapter = {
      id: "test",
      displayName: "New Test",
      grammarScopes: ["source.test"],
      resolveServer: async () => ({ command: "new-server" }),
    };
    manager.registerAdapter(newAdapter);
    mock.method(ServerSession.prototype, "start", async function () {
      this.state = "running";
    });
    mock.method(ServerSession.prototype, "stop", async function () {
      this.state = "stopped";
    });
    const current = await manager.ensureSession(newAdapter, rootPath);
    oldResolution.resolve({ command: "old-server" });

    assert.equal(await oldEnsure, null);
    assert.equal(manager.sessionForRoute(newAdapter, rootPath), current);
    assert.equal(manager.sessionForRoute(oldAdapter, rootPath), null);
    assert.equal(current.launch.command, "new-server");
  });
});

describe("LanguageServerManager teardown", () => {
  let manager;
  const add = (key, session) =>
    registerFakeSession(
      manager,
      session,
      session.rootPath || path.resolve(key.slice(key.indexOf(":") + 1)),
    );
  const stubSession = (id) => ({
    adapter: { id, displayName: `${id} Server` },
    stop: mock.fn(),
    kill: mock.fn(),
  });

  beforeEach(() => {
    manager = new LanguageServerManager();
    // Activated for real here: the unload teardown is one of its subscriptions.
    manager.activate();
    // Reported per failure, and two of these tests cause one on purpose.
    mock.method(console, "error", () => {});
  });

  // Every test above leaves the manager torn down already; this is for the ones
  // that stop at `will-destroy`, which does not touch the subscriptions.
  afterEach(async () => manager.deactivate());

  it("stops every session and empties the map", async () => {
    const first = add("a:/project", stubSession("a"));
    const second = add("b:/project", stubSession("b"));

    await manager.deactivate();

    assert.notEqual(first.stop.mock.callCount(), 0);
    assert.notEqual(second.stop.mock.callCount(), 0);
    assert.equal(manager.sessions.size, 0);
  });

  it("finishes tearing down when one session cannot be stopped", async () => {
    // A server whose pipe is already gone, and — as the package's own doubles
    // used to be — an entry that is not a session at all. Either one used to
    // reject the whole `Promise.all`, which left the map full and the manager
    // half torn down while core logged the failure and moved on.
    const result = Promise.reject(new Error("broken pipe"));
    const rejecting = add("a:/project", {
      adapter: { id: "a" },
      stop: mock.fn(() => result),
    });
    const foreign = { adapter: { id: "b" } };
    manager.sessions.set("b:/project", foreign);
    const healthy = add("c:/project", stubSession("c"));

    await manager.deactivate();

    assert.notEqual(rejecting.stop.mock.callCount(), 0);
    assert.notEqual(healthy.stop.mock.callCount(), 0);
    assert.equal(foreign.stop, undefined);
    assert.equal(manager.sessions.size, 0);
    assert.notEqual(console.error.mock.callCount(), 0);
  });

  it("drops an adapter's sessions even when one of them refuses to stop", async () => {
    // The path an ide-* package takes when it deactivates. Nothing awaits the
    // disposable it drops, so a rejection would only ever be an unhandled one.
    const adapter = {
      id: "test",
      displayName: "Test",
      grammarScopes: ["source.test"],
      resolveServer: async () => null,
    };
    manager.registerAdapter(adapter);
    const result = Promise.reject(new Error("broken pipe"));
    const rejecting = add("test:/a", {
      adapter,
      stop: mock.fn(() => result),
    });
    const healthy = add("test:/b", { adapter, stop: mock.fn() });

    await manager.unregisterAdapter(adapter);

    assert.notEqual(rejecting.stop.mock.callCount(), 0);
    assert.notEqual(healthy.stop.mock.callCount(), 0);
    assert.equal(manager.sessions.size, 0);
    assert.notEqual(console.error.mock.callCount(), 0);
  });

  it("kills the servers when the window goes away without deactivating", () => {
    // An orderly unload deactivates first, which stops the sessions properly and
    // leaves this nothing to do. What it covers is the teardown that never got
    // there — a crashed renderer being reloaded — where a server that outlives
    // its stdin would be orphaned.
    const session = add("a:/project", stubSession("a"));

    lumine.emitter.emit("will-destroy");

    assert.notEqual(session.kill.mock.callCount(), 0);
    assert.equal(session.stop.mock.callCount(), 0);
    assert.equal(manager.sessions.size, 0);
  });

  it("keeps a failing kill from stranding the rest", () => {
    const failing = add("a:/project", {
      adapter: { id: "a" },
      kill: mock.fn(() => {
        throw new Error("already gone");
      }),
    });
    const healthy = add("b:/project", stubSession("b"));

    lumine.emitter.emit("will-destroy");

    assert.notEqual(failing.kill.mock.callCount(), 0);
    assert.notEqual(healthy.kill.mock.callCount(), 0);
    assert.equal(manager.sessions.size, 0);
    assert.notEqual(console.error.mock.callCount(), 0);
  });

  it("does not kill anything a close already stopped", async () => {
    // Both paths run on a window close: `deactivate` first, from
    // `prepareToUnloadEditorWindow`, and `will-destroy` as the window goes. The
    // second must not undo the graceful shutdown the first performed.
    const session = add("a:/project", stubSession("a"));
    const fallback = mock.method(manager, "killAllSessions");

    await manager.deactivate();
    lumine.emitter.emit("will-destroy");

    assert.notEqual(session.stop.mock.callCount(), 0);
    assert.equal(session.kill.mock.callCount(), 0);
    assert.equal(fallback.mock.callCount(), 0);
  });

  it("keeps the window fallback until a pending graceful stop finishes", async () => {
    const stopped = deferred();
    const session = add("a:/project", {
      ...stubSession("a"),
      process: { exitCode: null, signalCode: null },
      processExited: false,
    });
    session.stop.mock.mockImplementation(() => stopped.promise);
    session.kill.mock.mockImplementation(() => {
      session.processExited = true;
      manager.didExitProcess(session);
    });

    const deactivating = manager.deactivate();
    try {
      assert.equal(session.stop.mock.callCount(), 1);
      assert.equal(session.kill.mock.callCount(), 0);

      // The editor may stop awaiting deactivation before the server has left.
      lumine.emitter.emit("will-destroy");
      lumine.emitter.emit("will-destroy");

      assert.equal(session.kill.mock.callCount(), 1);
      assert.equal(manager.sessions.size, 0);
    } finally {
      stopped.resolve();
      await deactivating;
    }

    assert.equal(session.stop.mock.callCount(), 1);
    assert.equal(session.kill.mock.callCount(), 1);
  });

  it("keeps ownership of a logically stopped live child until its real exit", async () => {
    const session = {
      adapter: { id: "live" },
      state: "running",
      processExited: false,
      process: { exitCode: null, signalCode: null },
      stop: mock.fn(async () => {
        session.state = "stopped";
        manager.didChangeSession(session);
        throw new Error("kill did not terminate child");
      }),
      kill: mock.fn(),
    };
    add("live:/project", session);

    await manager.deactivate();

    assert.notEqual(session.stop.mock.callCount(), 0);
    assert.notEqual(session.kill.mock.callCount(), 0);
    assert.equal(manager.ownedSessions.has(session), true);
    session.processExited = true;
    manager.didExitProcess(session);
    assert.equal(manager.ownedSessions.has(session), false);
  });

  it("cancels a resolving restart before the window teardown kills its source", async () => {
    const resolution = deferred();
    const adapter = {
      id: "a",
      displayName: "A Server",
      resolveServer: () => resolution.promise,
    };
    const rootPath = path.join(path.sep, "tmp", "project");
    const session = add("a:/project", {
      adapter,
      rootPath,
      state: "running",
      documents: new Map(),
      folders: new Set([rootPath]),
      restartCount: 0,
      failureCount: 0,
      stop: mock.fn(),
      kill: mock.fn(),
    });
    const start = mock.method(ServerSession.prototype, "start", () => {});
    const restarting = manager.restart(session);

    lumine.emitter.emit("will-destroy");
    resolution.resolve({ command: "too-late" });

    assert.equal(await restarting, null);
    assert.notEqual(session.kill.mock.callCount(), 0);
    assert.equal(start.mock.callCount(), 0);
    assert.equal(manager.controllers.size, 0);
  });
});

describe("LanguageServerManager server messages", () => {
  let manager, session;
  beforeEach(() => {
    manager = new LanguageServerManager();
    session = { adapter: { id: "test", displayName: "Test Language Server" } };
    mock.method(lumine.notifications, "addError", () => {});
    mock.method(lumine.notifications, "addWarning", () => {});
  });
  afterEach(async () => manager.deactivate());

  it("keeps the server and its message in literal details", () => {
    manager.showMessage(2, "Configuration file reloaded.", session);
    const [message, options] = lumine.notifications.addWarning.mock.calls.at(-1).arguments;
    assert.equal(message, "Language server warning");
    assert.deepEqual(options, {
      detail: "Server: Test Language Server\n\nConfiguration file reloaded.",
      dismissable: true,
    });
  });

  it("collapses log output by default", () => {
    const addInfo = mock.method(lumine.notifications, "addInfo", () => {});
    const output = "First log line\nSecond log line";
    manager.showMessage(4, output, session);
    assert.deepEqual(
      addInfo.mock.calls.map((call) => call.arguments),
      [
        [
          "Language server log",
          {
            detail: `Server: Test Language Server\n\n${output}`,
            detailCollapsed: true,
            dismissable: true,
          },
        ],
      ],
    );
  });

  it("still identifies a server it has no session for", () => {
    manager.showMessage(1, "Something failed.", undefined);
    const [message, options] = lumine.notifications.addError.mock.calls.at(-1).arguments;
    assert.equal(message, "Language server error");
    assert.equal(options.detail, "Server: Language server\n\nSomething failed.");
  });

  it("preserves plain server output without treating paths or lists as Markdown", () => {
    const output = [
      String.raw`Unable to read C:\data\[project]\_source_\model.py`,
      "* A server-supplied bullet",
      "<b>literal diagnostic</b>",
      "Closing sentence.",
    ].join("\r\n");
    manager.showMessage(1, output, session);
    const [message, options] = lumine.notifications.addError.mock.calls.at(-1).arguments;
    assert.equal(message, "Language server error");
    assert.equal(options.detail, `Server: Test Language Server\n\n${output}`);
    assert.equal(options.description, undefined);
  });
});

describe("languageIdForEditor", () => {
  const editorWith = (scopeName, name, filePath) => ({
    getGrammar: () => ({ scopeName, name }),
    getPath: () => filePath,
  });
  it("maps grammar scopes through the table", () => {
    assert.equal(languageIdForEditor({}, editorWith("source.python", "Python")), "python");
    assert.equal(languageIdForEditor({}, editorWith("source.js", "JavaScript")), "javascript");
    assert.equal(languageIdForEditor({}, editorWith("text.tex.latex", "LaTeX")), "latex");
  });
  it("prefers the adapter scope override, then the table, then the blanket id", () => {
    const adapter = {
      languageId: "blanket",
      languageIdForScope: (scope) => (scope === "source.custom" ? "custom" : undefined),
    };
    assert.equal(languageIdForEditor(adapter, editorWith("source.custom", "Custom")), "custom");
    assert.equal(languageIdForEditor(adapter, editorWith("source.python", "Python")), "python");
    assert.equal(languageIdForEditor(adapter, editorWith("source.unknown", "Unknown")), "blanket");
    assert.equal(languageIdForEditor({}, editorWith("source.unknown", "Unknown")), "unknown");
  });
  it("distinguishes JSX files that share the JavaScript grammar scope", () => {
    assert.equal(
      languageIdForEditor({}, editorWith("source.js", "JavaScript", "view.jsx")),
      "javascriptreact",
    );
    assert.equal(
      languageIdForEditor({}, editorWith("source.js", "JavaScript", "module.mjs")),
      "javascript",
    );
  });
  it("hands the editor and file path to an adapter scope override", () => {
    const editor = editorWith("source.js", "JavaScript", "component.jsx");
    const adapter = {
      languageIdForScope: (scope, context) =>
        scope === "source.js" && context.editor === editor && context.filePath.endsWith(".jsx")
          ? "adapter-jsx"
          : undefined,
    };
    assert.equal(languageIdForEditor(adapter, editor), "adapter-jsx");
  });
});
