const { mock, describe, afterEach, it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const specDirectory = require("node:path").resolve(__dirname, "../../spec");
const path = require("path");
const ServerSession = require("../../lib/server-session");
const SymbolProvider = require("../../lib/providers/symbol-provider");
const CodeFormatProvider = require("../../lib/providers/code-format-provider");
const ContextHelpProvider = require("../../lib/providers/context-help-provider");
const C = require("../../lib/protocol/converters");
const { publishSession } = require("../../spec/helpers/session-fixtures");
const {
  FEATURES,
  METHOD_FEATURES,
  featuresKeyPath,
  featureEnabled,
} = require("../../lib/features");

const FILE = path.join(specDirectory, "example.js");

const stubEditor = (scopeName = "source.js") => ({
  getPath: () => FILE,
  getGrammar: () => ({ scopeName, name: "JavaScript" }),
  // Config accepts a plain array of scope names wherever a ScopeDescriptor
  // goes, which keeps the stub honest without reaching into src/.
  getRootScopeDescriptor: () => [scopeName],
  getTabLength: () => 2,
  getSoftTabs: () => true,
  captureSelectionState: () => () => true,
  isDestroyed: () => false,
});

const adapterFor = (id, extra = {}) => ({
  id,
  displayName: id,
  grammarScopes: ["source.js"],
  resolveServer: async () => null,
  ...extra,
});

// A session with a real `supports()` — the gate under test lives there, and a
// stub would prove nothing about it.
const sessionFor = (adapter, capabilities, result) => {
  const session = new ServerSession({ dynamicSupport: () => undefined }, adapter, "/root", {});
  session.state = "running";
  session.capabilities = capabilities;
  session.request = mock.fn(async () => result);
  return session;
};

const managerWith = (...sessions) => ({
  addCapabilityFragment() {},
  onDidChangeSession: () => ({ dispose() {} }),
  onDidChangeAdapters: () => ({ dispose() {} }),
  onDidChangeFeatures: () => ({ dispose() {} }),
  onDidChangeCapabilities: () => ({ dispose() {} }),
  onDidChangeNotebook: () => ({ dispose() {} }),
  uriForEditor: (editor) => {
    const editorPath = editor.getPath?.();
    return editorPath ? require("../../lib/protocol/converters").pathToUri(editorPath) : null;
  },
  resolveUri: (uri) => {
    const resolvedPath = require("../../lib/protocol/converters").uriToPath(uri);
    return resolvedPath ? { kind: "file", path: resolvedPath } : null;
  },
  allGrammarScopes: () => ["source.js"],
  activeSessionsForEditor: async () => sessions,
  adaptersForEditor: () => sessions.map(({ adapter }) => adapter),
  sessionsForEditor: () => sessions,
  featureEnabled,
  activeSessionForFeature: async (editor, method, feature) =>
    sessions.find((session) => session.supports(method, editor, feature)) || null,
});

describe("feature switches", () => {
  afterEach(() => {
    for (const id of ["ide-a", "ide-b"])
      for (const feature of FEATURES) lumine.config.unset(`${id}.features.${feature}`);
  });

  describe("featureEnabled", () => {
    it("is on for a feature nobody has an opinion about", () => {
      assert.equal(featureEnabled(adapterFor("ide-a"), "hover", stubEditor()), true);
    });
    it("reads the adapter's own config namespace", () => {
      lumine.config.set("ide-a.features.hover", false);
      assert.equal(featureEnabled(adapterFor("ide-a"), "hover", stubEditor()), false);
      assert.equal(featureEnabled(adapterFor("ide-b"), "hover", stubEditor()), true);
    });
    it("shares a package's scoped settings between its server adapters", () => {
      const adapter = adapterFor("ide-b", { featuresKeyPath: "ide-a.features" });
      lumine.config.set("ide-a.features.hover", false);
      lumine.config.set("ide-a.features.hover", true, { scopeSelector: ".source.js" });
      assert.equal(featuresKeyPath(adapter), "ide-a.features");
      assert.equal(featureEnabled(adapter, "hover", stubEditor("source.js")), true);
      assert.equal(featureEnabled(adapter, "hover", stubEditor("source.py")), false);
      lumine.config.unset("ide-a.features.hover", { scopeSelector: ".source.js" });
    });
    it("cannot enable formatting an adapter's read-only projection", () => {
      const adapter = adapterFor("ide-a", {
        isFeatureAvailable: (feature, editor) =>
          feature !== "format" || editor?.getGrammar().scopeName !== "source.py",
      });
      lumine.config.set("ide-a.features.format", true);
      assert.equal(featureEnabled(adapter, "format", stubEditor("source.py")), false);
      assert.equal(featureEnabled(adapter, "format", stubEditor("source.js")), true);
      assert.equal(featureEnabled(adapter, "hover", stubEditor("source.py")), true);
      const session = sessionFor(adapter, { documentFormattingProvider: true });
      assert.equal(session.supports("textDocument/formatting", stubEditor("source.py")), false);
    });
    it("honours a scoped override", () => {
      lumine.config.set("ide-a.features.inlayHints", true);
      lumine.config.set("ide-a.features.inlayHints", false, { scopeSelector: ".source.js" });
      assert.equal(
        featureEnabled(adapterFor("ide-a"), "inlayHints", stubEditor("source.js")),
        false,
      );
      assert.equal(
        featureEnabled(adapterFor("ide-a"), "inlayHints", stubEditor("source.py")),
        true,
      );
      lumine.config.unset("ide-a.features.inlayHints", { scopeSelector: ".source.js" });
    });
    it("falls back to what the adapter declared", () => {
      const adapter = adapterFor("ide-a", { features: { hover: false } });
      assert.equal(featureEnabled(adapter, "hover", stubEditor()), false);
      // The user's setting is the one they can change, so it wins.
      lumine.config.set("ide-a.features.hover", true);
      assert.equal(featureEnabled(adapter, "hover", stubEditor()), true);
    });
    it("gives a custom server no config namespace", () => {
      // `config:gopls` is not a key path, so reading one would silently create
      // a setting under a package that does not exist.
      const adapter = adapterFor("config:gopls", { features: { hover: false } });
      assert.equal(featuresKeyPath(adapter), null);
      assert.equal(featureEnabled(adapter, "hover", stubEditor()), false);
    });
    it("covers every feature in the vocabulary with a method", () => {
      const mapped = new Set(Object.values(METHOD_FEATURES));
      const unmapped = FEATURES.filter((feature) => !mapped.has(feature));
      assert.deepEqual(unmapped, []);
    });
  });

  describe("ServerSession#supports", () => {
    it("refuses a disabled feature the server does implement", () => {
      const session = sessionFor(adapterFor("ide-a"), { hoverProvider: true });
      assert.equal(session.supports("textDocument/hover", stubEditor()), true);
      lumine.config.set("ide-a.features.hover", false);
      assert.equal(session.supports("textDocument/hover", stubEditor()), false);
    });
    it("uses one symbols switch for every document-symbol consumer", () => {
      const session = sessionFor(adapterFor("ide-a"), { documentSymbolProvider: true });
      const editor = stubEditor();
      lumine.config.set("ide-a.features.symbols", false);
      assert.equal(session.supports("textDocument/documentSymbol", editor), false);
    });
    it("gates each hierarchy on its own switch", () => {
      // A server that offers both is normal, and wanting only one of them is
      // too — clangd's subtypes need an index its caller may not want built.
      const session = sessionFor(adapterFor("ide-a"), {
        callHierarchyProvider: true,
        typeHierarchyProvider: true,
      });
      const editor = stubEditor();
      lumine.config.set("ide-a.features.callHierarchy", false);
      assert.equal(session.supports("textDocument/prepareCallHierarchy", editor), false);
      assert.equal(session.supports("textDocument/prepareTypeHierarchy", editor), true);
    });
    it("switches off a hierarchy's follow-up requests with it", () => {
      // Half a hierarchy is worse than none: the root would open and every
      // expansion would come back empty.
      const session = sessionFor(adapterFor("ide-a"), { typeHierarchyProvider: true });
      const editor = stubEditor();
      // On, they pass through: a follow-up request carries no capability field
      // of its own, which is deliberate — it is what a server registering
      // dynamically registers under, and mapping it would deny that server.
      assert.equal(session.supports("typeHierarchy/supertypes", editor), true);
      lumine.config.set("ide-a.features.typeHierarchy", false);
      assert.equal(session.supports("typeHierarchy/supertypes", editor), false);
      assert.equal(session.supports("typeHierarchy/subtypes", editor), false);
    });
    it("checks the server provider behind generic raw routes", () => {
      const editor = stubEditor();
      const absent = sessionFor(adapterFor("ide-a"), {});
      const links = sessionFor(adapterFor("ide-b"), { documentLinkProvider: {} });
      const colors = sessionFor(adapterFor("ide-c"), { colorProvider: true });
      assert.equal(absent.supports("textDocument/documentLink", editor), false);
      assert.equal(links.supports("textDocument/documentLink", editor), true);
      assert.equal(absent.supports("textDocument/documentColor", editor), false);
      assert.equal(colors.supports("textDocument/colorPresentation", editor), true);
    });
  });

  describe("routing between two servers", () => {
    // The point of the switches: with two servers on one grammar the hub takes
    // whichever adapter registered first, and turning the feature off is how
    // the other one is chosen.
    const twoFormatters = () => {
      const first = sessionFor(adapterFor("ide-a"), { documentFormattingProvider: true }, [
        {
          range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
          newText: "a",
        },
      ]);
      const second = sessionFor(adapterFor("ide-b"), { documentFormattingProvider: true }, [
        {
          range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
          newText: "b",
        },
      ]);
      return [first, second];
    };

    it("hands formatting to the next server when the first has it switched off", async () => {
      const [first, second] = twoFormatters();
      const provider = new CodeFormatProvider(managerWith(first, second));
      assert.equal((await provider.formatFile(stubEditor()))[0].newText, "a");

      lumine.config.set("ide-a.features.format", false);
      assert.equal((await provider.formatFile(stubEditor()))[0].newText, "b");
      // Not merely filtered afterwards — the disabled server is never asked.
      assert.equal(first.request.mock.callCount(), 1);
    });

    it("drops one server's hover from the stacked tooltip", async () => {
      const first = sessionFor(
        adapterFor("ide-a"),
        { hoverProvider: true },
        {
          contents: "the type",
        },
      );
      const second = sessionFor(
        adapterFor("ide-b"),
        { hoverProvider: true },
        {
          contents: "the lint rule",
        },
      );
      const provider = new ContextHelpProvider(managerWith(first, second));
      const both = await provider.getHelp(stubEditor(), { row: 0, column: 0 });
      assert.equal(both.contents.value, "the type\n\n---\n\nthe lint rule");

      lumine.config.set("ide-b.features.hover", false);
      const one = await provider.getHelp(stubEditor(), { row: 0, column: 0 });
      assert.equal(one.contents.value, "the type");
      assert.equal(second.request.mock.callCount(), 1);
    });

    it("keeps the navigation point and structural range of document symbols", async () => {
      const symbols = [
        {
          name: "thing",
          kind: 12,
          range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } },
          selectionRange: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } },
        },
      ];
      const session = sessionFor(adapterFor("ide-a"), { documentSymbolProvider: true }, symbols);
      const found = await new SymbolProvider(managerWith(session)).getDocumentSymbols(
        stubEditor(),
        { sourceId: "ide:ide-a" },
      );
      assert.deepEqual(
        found.map(({ name }) => name),
        ["thing"],
      );
      assert.deepEqual(found[0].position, [0, 0]);
      assert.deepEqual(found[0].range, [
        [0, 0],
        [0, 5],
      ]);
    });

    it("coalesces symbol invalidations for only the editors a server can affect", async () => {
      const callbacks = {};
      const manager = managerWith();
      const editor = stubEditor();
      const otherEditor = stubEditor();
      const adapter = adapterFor("ide-a");
      const session = { adapter, state: "running" };
      manager.editorsForSession = (candidate) => (candidate === session ? [editor] : []);
      manager.editorsForAdapter = (candidate) => (candidate === adapter ? [editor] : []);
      manager.onDidChangeSession = (callback) => {
        callbacks.session = callback;
        return { dispose() {} };
      };
      manager.onDidChangeFeatures = (callback) => {
        callbacks.features = callback;
        return { dispose() {} };
      };
      manager.onDidChangeCapabilities = (callback) => {
        callbacks.capabilities = callback;
        return { dispose() {} };
      };
      const provider = new SymbolProvider(manager);
      const invalidate = mock.fn();
      provider.onDidInvalidateDocumentSymbols(invalidate);

      callbacks.session({ session, state: "starting" });
      assert.equal(invalidate.mock.callCount(), 0);
      callbacks.session({ session, state: "running" });
      callbacks.features({ adapter });
      callbacks.capabilities({ session });
      await Promise.resolve();

      assert.deepEqual(globalThis.callArgs(invalidate), [[{ editor }]]);
      assert.ok(
        !invalidate.mock.calls.some((call) =>
          isDeepStrictEqual(call.arguments, [{ editor: otherEditor }]),
        ),
      );
      provider.destroy();
    });

    it("picks a document symbol server independently from references", async () => {
      // A server with only references must not be picked to list symbols.
      const referencesOnly = sessionFor(adapterFor("ide-a"), { referencesProvider: true }, []);
      const symbolsOnly = sessionFor(adapterFor("ide-b"), { documentSymbolProvider: true }, []);
      const provider = new SymbolProvider(managerWith(referencesOnly, symbolsOnly));
      const editor = stubEditor();
      assert.equal(
        provider.getDocumentSymbolSources(editor).find(({ id }) => id === "ide:ide-b").state,
        "ready",
      );
      assert.equal(
        provider.getDocumentSymbolSources(editor).find(({ id }) => id === "ide:ide-a").state,
        "unavailable",
      );
      assert.equal(await provider.canProvideDefinitions(editor), false);
    });
  });
});

describe("diagnostics switch", () => {
  let manager;
  let main;
  let adapter;
  let session;
  let messages;
  let registration;

  const pushFor = (filePath, excerpt) =>
    manager.publishDiagnostics(session, {
      uri: C.pathToUri(filePath),
      diagnostics: [
        {
          severity: 1,
          message: excerpt,
          range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
        },
      ],
    });
  const push = (excerpt) => pushFor(FILE, excerpt);

  beforeEach(async () => {
    await lumine.packages.activatePackage("ide");
    main = lumine.packages.getActivePackage("ide").mainModule;
    manager = main.manager;
    const selectGrammarAsyncResult = { scopeName: "source.js" };
    mock.method(lumine.grammars, "selectGrammarAsync", async () => selectGrammarAsyncResult);
    adapter = adapterFor("ide-a", {
      settingsKeyPaths: ["ide-a"],
      restartKeyPaths: ["ide-a.serverPath"],
    });
    manager.registerAdapter(adapter);
    session = { adapter, state: "running", documents: new Map() };
    messages = new Map();
    // The real consumer, so the subscription under test is the one the linter
    // package actually installs.
    registration = main.consumeLinterRegistry(() => ({
      setMessages: (filePath, batch) => messages.set(filePath, batch),
      dispose() {},
    }));
  });

  afterEach(async () => {
    registration.dispose();
    lumine.config.unset("ide-a.features.diagnostics");
    lumine.config.unset("ide-a.features.diagnostics", { scopeSelector: ".source.js" });
    await lumine.packages.deactivatePackage("ide");
  });

  it("publishes what a server reports", async () => {
    push("broken");
    await conditionPromise(() => messages.has(FILE));
    assert.deepEqual(
      messages.get(FILE).map(({ excerpt }) => excerpt),
      ["broken"],
    );
  });

  it("keeps live diagnostics in place when a different feature is toggled", async () => {
    push("broken");
    await conditionPromise(() => messages.has(FILE));
    const entries = mock.method(manager, "diagnosticEntries");
    const announced = [];
    manager.onDidChangeFeatures((event) => announced.push(Object.keys(event)));
    try {
      lumine.config.set("ide-a.features.inlayHints", false);
      assert.deepEqual(announced, [["adapter"]]);
      assert.equal(entries.mock.callCount(), 0);
      assert.equal(messages.get(FILE)[0].excerpt, "broken");
      lumine.config.set("ide-a.features.diagnostics", false, { scopeSelector: ".source.js" });
      await conditionPromise(() => messages.get(FILE)?.length === 0);
      assert.equal(entries.mock.callCount(), 1);
    } finally {
      lumine.config.unset("ide-a.features.inlayHints");
    }
  });

  it("clears and restores without restarting the server", async () => {
    push("broken");
    await conditionPromise(() => messages.has(FILE));
    lumine.config.set("ide-a.features.diagnostics", false);
    await conditionPromise(() => messages.get(FILE)?.length === 0);
    assert.deepEqual(messages.get(FILE), []);

    // Still stored, so switching back on does not need the server to say it
    // again — nothing in LSP can ask it to.
    lumine.config.set("ide-a.features.diagnostics", true);
    await conditionPromise(() => messages.get(FILE)?.length === 1);
    assert.deepEqual(
      messages.get(FILE).map(({ excerpt }) => excerpt),
      ["broken"],
    );
  });

  it("suppresses what arrives while it is off and restores it when enabled", async () => {
    lumine.config.set("ide-a.features.diagnostics", false);
    push("broken");
    await conditionPromise(() => messages.has(FILE));
    assert.deepEqual(messages.get(FILE), []);
    lumine.config.set("ide-a.features.diagnostics", true);
    await conditionPromise(() => messages.get(FILE)?.length === 1);
    assert.deepEqual(
      messages.get(FILE).map(({ excerpt }) => excerpt),
      ["broken"],
    );
  });

  it("keeps the live session and process while hiding and restoring fresh push reports", async () => {
    const launch = {
      command: process.execPath,
      args: [path.join(specDirectory, "fixtures", "fake-server.js")],
      env: { ELECTRON_RUN_AS_NODE: "1" },
      transport: "stdio",
    };
    const CurrentServerSession = require("../../lib/server-session");
    session = new CurrentServerSession(manager, adapter, specDirectory, launch);
    const restarted = mock.method(manager, "restartAdapter", () => {});
    await session.start();
    publishSession(manager, session);
    const serverProcess = session.process;
    const notify = (excerpt) =>
      session.request("test/notify", {
        jsonrpc: "2.0",
        method: "textDocument/publishDiagnostics",
        params: {
          uri: C.pathToUri(FILE),
          diagnostics: [
            {
              severity: 1,
              message: excerpt,
              range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
            },
          ],
        },
      });
    try {
      await notify("before toggle");
      await conditionPromise(() => messages.get(FILE)?.length === 1);
      lumine.config.set("ide-a.features.diagnostics", false);
      await conditionPromise(() => messages.get(FILE)?.length === 0);
      await notify("updated while hidden");
      assert.equal(
        manager.diagnosticsFor(session, C.pathToUri(FILE))[0].message,
        "updated while hidden",
      );
      assert.deepEqual(messages.get(FILE), []);

      lumine.config.set("ide-a.features.diagnostics", true);
      await conditionPromise(() => messages.get(FILE)?.length === 1);
      assert.deepEqual(
        messages.get(FILE).map(({ excerpt }) => excerpt),
        ["updated while hidden"],
      );
      assert.equal(restarted.mock.callCount(), 0);
      assert.ok(manager.allSessions().includes(session));
      assert.equal(session.process, serverProcess);
      assert.equal(serverProcess.exitCode, null);
      const received = await session.request("test/getReceived");
      assert.equal(received.filter(({ method }) => method === "initialize").length, 1);
      assert.equal(
        received.some(({ method }) => method === "shutdown"),
        false,
      );
    } finally {
      await session.stop();
    }
  });

  it("publishes workspace results only for grammar scopes with diagnostics enabled", async () => {
    const pythonFile = path.join(specDirectory, "example.py");
    lumine.grammars.selectGrammarAsync.mock.mockImplementation(async (filePath) => ({
      scopeName: filePath === FILE ? "source.js" : "source.python",
    }));
    lumine.config.set("ide-a.features.diagnostics", false);
    lumine.config.set("ide-a.features.diagnostics", true, { scopeSelector: ".source.js" });

    pushFor(FILE, "visible");
    pushFor(pythonFile, "hidden");
    await conditionPromise(() => messages.has(FILE) && messages.has(pythonFile));

    assert.deepEqual(
      messages.get(FILE).map(({ excerpt }) => excerpt),
      ["visible"],
    );
    assert.deepEqual(messages.get(pythonFile), []);
  });

  it("refreshes pull diagnostics when their feature switch changes", () => {
    session.refreshDiagnostics = mock.fn();
    publishSession(manager, session);

    lumine.config.set("ide-a.features.diagnostics", false);
    lumine.config.set("ide-a.features.diagnostics", true);

    assert.equal(session.refreshDiagnostics.mock.callCount(), 2);
  });
});
