const { describe, it, beforeEach, afterEach, mock } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const LanguageServerManager = require("../../lib/language-server-manager");
const ServerSession = require("../../lib/server-session");

const { publishSession } = require("../../spec/helpers/session-fixtures");

describe("LanguageServerManager adapters", () => {
  let manager;
  beforeEach(() => {
    manager = new LanguageServerManager();
  });
  afterEach(() => manager.deactivate());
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
    assert.deepEqual(globalThis.callArgs(adapter.shouldStartForEditor), [
      [editor, { rootPath: root }],
    ]);
    assert.equal(adopt.mock.callCount(), 0);
    assert.equal(adapter.resolveServer.mock.callCount(), 0);

    route.mock.mockImplementation(() => existing);
    assert.equal(await manager.ensureSession(adapter, root, { editor }), existing);
    assert.equal(adapter.shouldStartForEditor.mock.callCount(), 1);

    route.mock.mockImplementation(() => null);
    assert.equal(await manager.ensureSession(adapter, root), existing);
    assert.deepEqual(globalThis.callArgs(adopt), [[adapter, root]]);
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

  it("restarts instead of pushing settings when a changed key belongs to both lists", () => {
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

    globalThis.assertCalledWith(manager.restartAdapter, adapter, { reportErrors: true });
    assert.equal(manager.pushSettingsForAdapter.mock.callCount(), 0);
    registration.dispose();
    lumine.config.unset("ide.trace");
  });
  function registerSettingsSession(state = "running") {
    const rootPath = path.join(path.sep, "tmp", "project");
    const adapter = { id: "test", displayName: "Test", grammarScopes: ["source.test"] };
    const session = publishSession(manager, {
      adapter,
      rootPath,
      folders: new Set([rootPath]),
      state,
      settingsRevision: 0,
      pushSettings: mock.fn(async () => {}),
      stop: async () => {},
    });
    const controller = manager.controllerForSession(session);
    // A completed write may synchronously schedule a newer revision.
    const settled = () =>
      globalThis.conditionPromise(
        () => controller.settingsPromise === null,
        "settings queue to drain",
        undefined,
        1,
      );
    return { session, adapter, settled };
  }

  it("pushes the newest dynamic settings once after a slow start reaches running", async () => {
    const { session, adapter, settled } = registerSettingsSession("starting");
    manager.pushSettingsForAdapter(adapter);
    manager.pushSettingsForAdapter(adapter);
    assert.equal(session.pushSettings.mock.callCount(), 0);
    session.state = "running";
    manager.didChangeSession(session);
    await settled();
    assert.equal(session.pushSettings.mock.callCount(), 1);
    assert.equal(session.settingsRevision, 2);
  });

  for (const [title, reject] of [
    ["drains a settings revision bumped just before the previous guard clears", false],
    ["drains a newer settings revision after the previous push rejects", true],
  ]) {
    it(title, async () => {
      const { session, adapter, settled } = registerSettingsSession();
      const pushed = Promise.withResolvers();
      session.pushSettings.mock.mockImplementationOnce(() => pushed.promise);
      const log = mock.method(manager, "log", () => {});
      const notification = mock.method(lumine.notifications, "addError", () => {});
      manager.pushSettingsForAdapter(adapter);
      const bump = () => manager.pushSettingsForAdapter(adapter);
      if (reject) {
        pushed.promise.catch(bump);
        pushed.reject(new Error("old settings push failed"));
      } else {
        pushed.promise.then(bump);
        pushed.resolve();
      }
      await settled();
      assert.equal(session.pushSettings.mock.callCount(), 2);
      assert.equal(session.settingsRevision, 2);

      assert.equal(log.mock.callCount(), Number(reject));
      assert.equal(notification.mock.callCount(), Number(reject));
    });
  }

  it("reports a failed settings revision once and waits for a newer revision", async () => {
    const { session, adapter, settled } = registerSettingsSession();
    session.pushSettings.mock.mockImplementationOnce(async () => {
      throw new Error("settings failed");
    });
    mock.method(manager, "log", () => {});
    const notification = mock.method(lumine.notifications, "addError", () => {});
    manager.pushSettingsForAdapter(adapter);
    await settled();
    assert.equal(session.pushSettings.mock.callCount(), 1);
    assert.equal(session.settingsRevision, 0);

    assert.equal(notification.mock.callCount(), 1);
    manager.pushSettingsForAdapter(adapter);
    await settled();
    assert.equal(session.pushSettings.mock.callCount(), 2);
    assert.equal(session.settingsRevision, 2);
    assert.equal(notification.mock.callCount(), 1);
  });

  it("reports one shared resolver failure for parallel editor attaches", async () => {
    const rootPath = lumine.project.getPaths()[0];
    const error = new Error("shared resolve failure");
    const adapter = {
      id: "test",
      displayName: "Test",
      grammarScopes: ["source.test"],
      resolveServer: mock.fn(async () => {
        throw error;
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
    await globalThis.flushMicrotasks(50);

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
    publishSession(manager, oldSession);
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
    await globalThis.flushMicrotasks(50);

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
