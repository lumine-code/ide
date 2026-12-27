const { describe, it, beforeEach, afterEach, mock } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const LanguageServerManager = require("../../lib/language-server-manager");
const ServerSession = require("../../lib/server-session");
const C = require("../../lib/protocol/converters");
const { publishSession } = require("../../spec/helpers/session-fixtures");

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

    assert.deepEqual(globalThis.callArgs(lumine.shell.openExternal), [
      ["https://example.com/"],
      ["mailto:issues@example.com"],
    ]);
    globalThis.assertCalledWith(
      lumine.notifications.addWarning,
      "The language server requested an unsupported external URL.",
      { dismissable: true },
    );
  });

  it("reports an operating-system failure without rejecting the LSP request", async () => {
    const error = new Error("no handler");
    mock.method(lumine.shell, "openExternal", async () => {
      throw error;
    });
    mock.method(lumine.notifications, "addWarning", () => {});

    assert.deepEqual(await manager.showDocument({ uri: "https://example.com", external: true }), {
      success: false,
    });
    globalThis.assertCalledWith(
      lumine.notifications.addWarning,
      "Unable to open the language server URL.",
      { detail: error.message, dismissable: true },
    );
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
  afterEach(() => manager.deactivate());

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
    publishSession(manager, holding);
    publishSession(manager, notHolding);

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
    publishSession(manager, session);

    assert.deepEqual(await manager.activeSessionsForEditor(editor), [session]);
    assert.deepEqual(globalThis.callArgs(session.openEditor), [[editor]]);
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
