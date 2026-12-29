const { describe, it, beforeEach, afterEach, mock } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const LanguageServerManager = require("../../lib/language-server-manager");
const ServerSession = require("../../lib/server-session");
const C = require("../../lib/protocol/converters");

describe("LanguageServerManager capabilities", () => {
  let manager;
  beforeEach(async () => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;
    manager = new LanguageServerManager();
  });
  afterEach(() => manager.deactivate());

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

  it("refreshes only the providers affected by a registration batch or replacement", async () => {
    const SemanticTokens = require("../../lib/providers/semantic-tokens-provider");
    const InlayHints = require("../../lib/providers/inlay-hints-provider");
    const CodeLens = require("../../lib/providers/code-lens-provider");
    const InlineCompletion = require("../../lib/providers/inline-completion-provider");
    const providers = {
      tokens: new SemanticTokens(manager),
      hints: new InlayHints(manager),
      lenses: new CodeLens(manager),
      inline: new InlineCompletion(manager),
    };
    const SymbolProvider = require("../../lib/providers/symbol-provider");
    const symbols = new SymbolProvider(manager);
    const session = { state: "running" };
    const editor = await lumine.workspace.open();
    const routes = mock.method(manager, "editorsForSession", () => [editor]);
    const events = [];
    for (const [name, provider] of Object.entries(providers))
      provider.onDidInvalidate(() => events.push(name));
    symbols.onDidInvalidateWorkspaceSymbols(() => events.push("workspace"));
    symbols.onDidInvalidateDocumentSymbols(() => events.push("document"));
    const publicEvents = [];
    manager.onDidChangeCapabilities((event) => publicEvents.push(Object.keys(event)));
    try {
      manager.registerCapabilities(session, [
        { id: "a", method: "workspace/didChangeWatchedFiles" },
      ]);
      manager.unregisterCapabilities(session, [{ id: "a" }]);
      await Promise.resolve();
      assert.deepEqual(publicEvents, [["session"], ["session"]]);
      assert.equal(routes.mock.callCount(), 0);
      assert.deepEqual(events, []);

      manager.registerCapabilities(session, [
        { id: "a", method: "textDocument/semanticTokens" },
        { id: "b", method: "textDocument/semanticTokens" },
        { id: "c", method: "workspace/symbol" },
      ]);
      await Promise.resolve();
      assert.deepEqual(events.splice(0), ["tokens", "workspace"]);
      manager.registerCapabilities(session, [
        { id: "a", method: "textDocument/inlayHint" },
        { id: "d", method: "textDocument/documentSymbol" },
      ]);
      await Promise.resolve();
      assert.deepEqual(events.splice(0), ["tokens", "hints", "document"]);
      manager.unregisterCapabilities(session, [{ id: "a" }, { id: "d" }]);
      await Promise.resolve();
      assert.deepEqual(events.splice(0), ["hints", "document"]);
      manager.registerCapabilities(session, [
        { id: "e", method: "workspace/executeCommand" },
        { id: "f", method: "textDocument/inlineCompletion" },
      ]);
      assert.deepEqual(events, ["lenses", "inline"]);
    } finally {
      symbols.destroy();
      for (const provider of Object.values(providers)) provider.dispose();
    }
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

  it("looks up hot methods without revisiting unrelated registrations on each key", () => {
    const session = new ServerSession(
      manager,
      { id: "test", grammarScopes: ["source.js"] },
      "",
      {},
    );
    session.state = "running";
    let inspected = 0;
    const watchers = Array.from({ length: 256 }, (_, i) => ({
      id: `watch-${i}`,
      get method() {
        inspected++;
        return "workspace/didChangeWatchedFiles";
      },
    }));
    const method = "textDocument/signatureHelp";
    const options = { triggerCharacters: ["("] };
    manager.registerCapabilities(session, [
      ...watchers,
      { id: "first", method, registerOptions: options },
      { id: "second", method, registerOptions: { triggerCharacters: [","] } },
    ]);
    assert.equal(session.capabilityOptions(method), options);
    inspected = 0;
    for (let i = 0; i < 24; i++) {
      assert.equal(session.capabilityOptions(method), options);
      assert.equal(session.supports(method), true);
      assert.equal(session.supports("textDocument/diagnostic"), false);
      assert.equal(session.canExecuteCommand("run"), false);
    }
    assert.equal(inspected, 0);
    manager.registerCapabilities(session, [
      { id: "first", method: "workspace/executeCommand", registerOptions: { commands: ["run"] } },
    ]);
    assert.equal(session.canExecuteCommand("run"), true);
    assert.deepEqual(session.capabilityOptions(method).triggerCharacters, [","]);
    manager.unregisterCapabilities(session, [{ id: "second" }]);
    assert.equal(session.supports(method), false);
    manager.unregisterCapabilities(session, [{ id: "first" }]);
    assert.equal(session.canExecuteCommand("run"), false);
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
});
