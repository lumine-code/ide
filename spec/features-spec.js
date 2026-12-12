const path = require("path");
const ServerSession = require("../lib/server-session");
const SymbolProvider = require("../lib/symbol-provider");
const CodeFormatProvider = require("../lib/code-format-provider");
const ContextHelpProvider = require("../lib/context-help-provider");
const C = require("../lib/converters");
const { publishSession } = require("./helpers/session-fixtures");
const { FEATURES, METHOD_FEATURES, featuresKeyPath, featureEnabled } = require("../lib/features");

const FILE = path.join(__dirname, "example.js");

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
  session.request = jasmine.createSpy("request").and.callFake(async () => result);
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
    return editorPath ? require("../lib/converters").pathToUri(editorPath) : null;
  },
  resolveUri: (uri) => {
    const resolvedPath = require("../lib/converters").uriToPath(uri);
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
      expect(featureEnabled(adapterFor("ide-a"), "hover", stubEditor())).toBe(true);
    });
    it("reads the adapter's own config namespace", () => {
      lumine.config.set("ide-a.features.hover", false);
      expect(featureEnabled(adapterFor("ide-a"), "hover", stubEditor())).toBe(false);
      expect(featureEnabled(adapterFor("ide-b"), "hover", stubEditor())).toBe(true);
    });
    it("shares a package's scoped settings between its server adapters", () => {
      const adapter = adapterFor("ide-b", { featuresKeyPath: "ide-a.features" });
      lumine.config.set("ide-a.features.hover", false);
      lumine.config.set("ide-a.features.hover", true, { scopeSelector: ".source.js" });
      expect(featuresKeyPath(adapter)).toBe("ide-a.features");
      expect(featureEnabled(adapter, "hover", stubEditor("source.js"))).toBe(true);
      expect(featureEnabled(adapter, "hover", stubEditor("source.py"))).toBe(false);
      lumine.config.unset("ide-a.features.hover", { scopeSelector: ".source.js" });
    });
    it("cannot enable formatting an adapter's read-only projection", () => {
      const adapter = adapterFor("ide-a", {
        isFeatureAvailable: (feature, editor) =>
          feature !== "format" || editor?.getGrammar().scopeName !== "source.py",
      });
      lumine.config.set("ide-a.features.format", true);
      expect(featureEnabled(adapter, "format", stubEditor("source.py"))).toBe(false);
      expect(featureEnabled(adapter, "format", stubEditor("source.js"))).toBe(true);
      expect(featureEnabled(adapter, "hover", stubEditor("source.py"))).toBe(true);
      const session = sessionFor(adapter, { documentFormattingProvider: true });
      expect(session.supports("textDocument/formatting", stubEditor("source.py"))).toBe(false);
    });
    it("honours a scoped override", () => {
      lumine.config.set("ide-a.features.inlayHints", true);
      lumine.config.set("ide-a.features.inlayHints", false, { scopeSelector: ".source.js" });
      expect(featureEnabled(adapterFor("ide-a"), "inlayHints", stubEditor("source.js"))).toBe(
        false,
      );
      expect(featureEnabled(adapterFor("ide-a"), "inlayHints", stubEditor("source.py"))).toBe(true);
      lumine.config.unset("ide-a.features.inlayHints", { scopeSelector: ".source.js" });
    });
    it("falls back to what the adapter declared", () => {
      const adapter = adapterFor("ide-a", { features: { hover: false } });
      expect(featureEnabled(adapter, "hover", stubEditor())).toBe(false);
      // The user's setting is the one they can change, so it wins.
      lumine.config.set("ide-a.features.hover", true);
      expect(featureEnabled(adapter, "hover", stubEditor())).toBe(true);
    });
    it("gives a custom server no config namespace", () => {
      // `config:gopls` is not a key path, so reading one would silently create
      // a setting under a package that does not exist.
      const adapter = adapterFor("config:gopls", { features: { hover: false } });
      expect(featuresKeyPath(adapter)).toBeNull();
      expect(featureEnabled(adapter, "hover", stubEditor())).toBe(false);
    });
    it("covers every feature in the vocabulary with a method", () => {
      const mapped = new Set(Object.values(METHOD_FEATURES));
      const unmapped = FEATURES.filter((feature) => !mapped.has(feature));
      expect(unmapped).toEqual([]);
    });
  });

  describe("ServerSession#supports", () => {
    it("refuses a disabled feature the server does implement", () => {
      const session = sessionFor(adapterFor("ide-a"), { hoverProvider: true });
      expect(session.supports("textDocument/hover", stubEditor())).toBe(true);
      lumine.config.set("ide-a.features.hover", false);
      expect(session.supports("textDocument/hover", stubEditor())).toBe(false);
    });
    it("uses one symbols switch for every document-symbol consumer", () => {
      const session = sessionFor(adapterFor("ide-a"), { documentSymbolProvider: true });
      const editor = stubEditor();
      lumine.config.set("ide-a.features.symbols", false);
      expect(session.supports("textDocument/documentSymbol", editor)).toBe(false);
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
      expect(session.supports("textDocument/prepareCallHierarchy", editor)).toBe(false);
      expect(session.supports("textDocument/prepareTypeHierarchy", editor)).toBe(true);
    });
    it("switches off a hierarchy's follow-up requests with it", () => {
      // Half a hierarchy is worse than none: the root would open and every
      // expansion would come back empty.
      const session = sessionFor(adapterFor("ide-a"), { typeHierarchyProvider: true });
      const editor = stubEditor();
      // On, they pass through: a follow-up request carries no capability field
      // of its own, which is deliberate — it is what a server registering
      // dynamically registers under, and mapping it would deny that server.
      expect(session.supports("typeHierarchy/supertypes", editor)).toBe(true);
      lumine.config.set("ide-a.features.typeHierarchy", false);
      expect(session.supports("typeHierarchy/supertypes", editor)).toBe(false);
      expect(session.supports("typeHierarchy/subtypes", editor)).toBe(false);
    });
    it("checks the server provider behind generic raw routes", () => {
      const editor = stubEditor();
      const absent = sessionFor(adapterFor("ide-a"), {});
      const links = sessionFor(adapterFor("ide-b"), { documentLinkProvider: {} });
      const colors = sessionFor(adapterFor("ide-c"), { colorProvider: true });
      expect(absent.supports("textDocument/documentLink", editor)).toBe(false);
      expect(links.supports("textDocument/documentLink", editor)).toBe(true);
      expect(absent.supports("textDocument/documentColor", editor)).toBe(false);
      expect(colors.supports("textDocument/colorPresentation", editor)).toBe(true);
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
      expect((await provider.formatFile(stubEditor()))[0].newText).toBe("a");

      lumine.config.set("ide-a.features.format", false);
      expect((await provider.formatFile(stubEditor()))[0].newText).toBe("b");
      // Not merely filtered afterwards — the disabled server is never asked.
      expect(first.request.calls.count()).toBe(1);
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
      expect(both.contents.value).toBe("the type\n\n---\n\nthe lint rule");

      lumine.config.set("ide-b.features.hover", false);
      const one = await provider.getHelp(stubEditor(), { row: 0, column: 0 });
      expect(one.contents.value).toBe("the type");
      expect(second.request.calls.count()).toBe(1);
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
      expect(found.map(({ name }) => name)).toEqual(["thing"]);
      expect(found[0].position).toEqual([0, 0]);
      expect(found[0].range).toEqual([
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
      const invalidate = jasmine.createSpy("invalidate");
      provider.onDidInvalidateDocumentSymbols(invalidate);

      callbacks.session({ session, state: "starting" });
      expect(invalidate).not.toHaveBeenCalled();
      callbacks.session({ session, state: "running" });
      callbacks.features({ adapter });
      callbacks.capabilities({ session });
      await Promise.resolve();

      expect(invalidate).toHaveBeenCalledOnceWith({ editor });
      expect(invalidate).not.toHaveBeenCalledWith({ editor: otherEditor });
      provider.destroy();
    });

    it("picks a document symbol server independently from references", async () => {
      // A server with only references must not be picked to list symbols.
      const referencesOnly = sessionFor(adapterFor("ide-a"), { referencesProvider: true }, []);
      const symbolsOnly = sessionFor(adapterFor("ide-b"), { documentSymbolProvider: true }, []);
      const provider = new SymbolProvider(managerWith(referencesOnly, symbolsOnly));
      const editor = stubEditor();
      expect(
        provider.getDocumentSymbolSources(editor).find(({ id }) => id === "ide:ide-b").state,
      ).toBe("ready");
      expect(
        provider.getDocumentSymbolSources(editor).find(({ id }) => id === "ide:ide-a").state,
      ).toBe("unavailable");
      expect(await provider.canProvideDefinitions(editor)).toBe(false);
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
    spyOn(lumine.grammars, "selectGrammarAsync").and.resolveTo({ scopeName: "source.js" });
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
    expect(messages.get(FILE).map(({ excerpt }) => excerpt)).toEqual(["broken"]);
  });

  it("clears and restores without restarting the server", async () => {
    push("broken");
    await conditionPromise(() => messages.has(FILE));
    lumine.config.set("ide-a.features.diagnostics", false);
    await conditionPromise(() => messages.get(FILE)?.length === 0);
    expect(messages.get(FILE)).toEqual([]);

    // Still stored, so switching back on does not need the server to say it
    // again — nothing in LSP can ask it to.
    lumine.config.set("ide-a.features.diagnostics", true);
    await conditionPromise(() => messages.get(FILE)?.length === 1);
    expect(messages.get(FILE).map(({ excerpt }) => excerpt)).toEqual(["broken"]);
  });

  it("suppresses what arrives while it is off and restores it when enabled", async () => {
    lumine.config.set("ide-a.features.diagnostics", false);
    push("broken");
    await conditionPromise(() => messages.has(FILE));
    expect(messages.get(FILE)).toEqual([]);
    lumine.config.set("ide-a.features.diagnostics", true);
    await conditionPromise(() => messages.get(FILE)?.length === 1);
    expect(messages.get(FILE).map(({ excerpt }) => excerpt)).toEqual(["broken"]);
  });

  it("keeps the live session and process while hiding and restoring fresh push reports", async () => {
    jasmine.useRealClock();
    const launch = {
      command: process.execPath,
      args: [path.join(__dirname, "fixtures", "fake-server.js")],
      env: { ELECTRON_RUN_AS_NODE: "1" },
      transport: "stdio",
    };
    const CurrentServerSession = require("../lib/server-session");
    session = new CurrentServerSession(manager, adapter, __dirname, launch);
    const restarted = spyOn(manager, "restartAdapter");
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
      expect(manager.diagnosticsFor(session, C.pathToUri(FILE))[0].message).toBe(
        "updated while hidden",
      );
      expect(messages.get(FILE)).toEqual([]);

      lumine.config.set("ide-a.features.diagnostics", true);
      await conditionPromise(() => messages.get(FILE)?.length === 1);
      expect(messages.get(FILE).map(({ excerpt }) => excerpt)).toEqual(["updated while hidden"]);
      expect(restarted).not.toHaveBeenCalled();
      expect(manager.allSessions()).toContain(session);
      expect(session.process).toBe(serverProcess);
      expect(serverProcess.exitCode).toBeNull();
      const received = await session.request("test/getReceived");
      expect(received.filter(({ method }) => method === "initialize").length).toBe(1);
      expect(received.some(({ method }) => method === "shutdown")).toBe(false);
    } finally {
      await session.stop();
    }
  });

  it("publishes workspace results only for grammar scopes with diagnostics enabled", async () => {
    const pythonFile = path.join(__dirname, "example.py");
    lumine.grammars.selectGrammarAsync.and.callFake(async (filePath) => ({
      scopeName: filePath === FILE ? "source.js" : "source.python",
    }));
    lumine.config.set("ide-a.features.diagnostics", false);
    lumine.config.set("ide-a.features.diagnostics", true, { scopeSelector: ".source.js" });

    pushFor(FILE, "visible");
    pushFor(pythonFile, "hidden");
    await conditionPromise(() => messages.has(FILE) && messages.has(pythonFile));

    expect(messages.get(FILE).map(({ excerpt }) => excerpt)).toEqual(["visible"]);
    expect(messages.get(pythonFile)).toEqual([]);
  });

  it("refreshes pull diagnostics when their feature switch changes", () => {
    session.refreshDiagnostics = jasmine.createSpy("refreshDiagnostics");
    publishSession(manager, session);

    lumine.config.set("ide-a.features.diagnostics", false);
    lumine.config.set("ide-a.features.diagnostics", true);

    expect(session.refreshDiagnostics.calls.count()).toBe(2);
  });
});
