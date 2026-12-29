const { describe, mock, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const specDirectory = require("node:path").resolve(__dirname, "../../spec");
const path = require("path");
const SymbolProvider = require("../../lib/providers/symbol-provider");
const LanguageServerManager = require("../../lib/language-server-manager");
const ServerSession = require("../../lib/server-session");
const C = require("../../lib/protocol/converters");
const { StaleProjectionError } = require("../../lib/documents/document-projections");
const { publishSession } = require("../../spec/helpers/session-fixtures");

const root = path.resolve(specDirectory, "workspace");
const symbol = (name, file = "source.js", character = 0) => ({
  name,
  kind: 12,
  location: {
    uri: C.pathToUri(path.join(root, file)),
    range: { start: { line: 0, character }, end: { line: 0, character: character + 1 } },
  },
});

describe("symbol services", () => {
  let manager, provider;
  const addSession = (id, items, options = {}) => {
    const adapter = { id, displayName: id, grammarScopes: ["source.js"], ...options.adapter };
    const session = new ServerSession(manager, adapter, options.root || root, {});
    session.state = options.state || "running";
    session.capabilities = { workspaceSymbolProvider: true, ...options.capabilities };
    session.request = mock.fn(async () => items);
    manager.adapters.set(id, adapter);
    publishSession(manager, session);
    return session;
  };
  beforeEach(() => {
    manager = new LanguageServerManager();
    mock.method(manager, "log", () => {});
    provider = new SymbolProvider(manager);
  });
  afterEach(async () => {
    provider.destroy();
    await manager.deactivate();
  });
  it("searches every relevant running backend once without touching an editor", async () => {
    const js = addSession("js", [symbol("jsSymbol")]);
    const py = addSession("py", [symbol("pySymbol", "source.py")]);
    publishSession(manager, py, path.join(root, "another-root"));
    const other = addSession("outside", [symbol("outside")], {
      root: path.join(root, "..", "elsewhere"),
    });
    mock.method(manager, "activeSessionsForEditor", () => {
      throw new Error("must not attach documents");
    });
    mock.method(manager, "ensureSession", () => {
      throw new Error("must not start servers");
    });
    const status = mock.fn();
    const found = await provider.searchWorkspaceSymbols("Symbol", {
      paths: [root],
      onStatus: status,
    });
    assert.deepEqual(
      found.map(({ name }) => name),
      ["jsSymbol", "pySymbol"],
    );
    assert.equal(js.request.mock.callCount(), 1);
    assert.equal(py.request.mock.callCount(), 1);
    assert.equal(other.request.mock.callCount(), 0);
    globalThis.assertCalledWith(status, { state: "ready" });
  });
  it("keeps successful empty searches separate from missing or starting backends", async () => {
    const status = mock.fn();
    assert.deepEqual(
      await provider.searchWorkspaceSymbols("", { paths: [root], onStatus: status }),
      [],
    );
    globalThis.assertCalledWith(status, { state: "unavailable" });
    const session = addSession("js", [], { state: "starting" });
    await provider.searchWorkspaceSymbols("", { paths: [root], onStatus: status });
    globalThis.assertCalledWith(status, { state: "starting" });
    assert.equal(session.request.mock.callCount(), 0);
    session.state = "running";
    await provider.searchWorkspaceSymbols("", { paths: [root], onStatus: status });
    assert.deepEqual(status.mock.calls.at(-1).arguments[0], { state: "ready" });
  });
  it("resolves only the selected URI-only symbol and preserves its wire identity", async () => {
    const located = symbol("overload", "source.js", 4);
    const { uri } = located.location;
    const first = { ...located, location: { uri }, data: { overload: 1 } };
    const second = { ...first, data: { overload: 2 } };
    const session = addSession("js", [], {
      capabilities: { workspaceSymbolProvider: { resolveProvider: true } },
    });
    session.request.mock.mockImplementation(async (method, params) => {
      if (method === "workspace/symbol") return [first, second];
      assert.equal(method, "workspaceSymbol/resolve");
      assert.equal(params, second);
      return { ...second, location: located.location };
    });
    assert.deepEqual(SymbolProvider.capabilities.workspace.symbol.resolveSupport.properties, [
      "location.range",
    ]);
    const found = await provider.searchWorkspaceSymbols("overload", {
      paths: [root],
      deferLocations: true,
    });
    assert.equal(found.length, 2);
    assert.equal(found[0].position, undefined);
    assert.equal(session.request.mock.callCount(), 1);
    const resolved = await found[1].resolveLocation();
    assert.deepEqual(resolved.position, [0, 4]);
    assert.equal(session.request.mock.callCount(), 2);
  });
  it("fills locations before publishing for consumers that require complete symbols", async () => {
    const located = symbol("location");
    const session = addSession("js", [], {
      capabilities: { workspaceSymbolProvider: { resolveProvider: true } },
    });
    session.request.mock.mockImplementation(async (method) =>
      method === "workspace/symbol"
        ? [{ ...located, location: { uri: located.location.uri } }]
        : located,
    );
    const result = await provider.searchWorkspaceSymbols("location", { paths: [root] });
    assert.deepEqual(result[0].position, [0, 0]);
    assert.equal(result[0].resolveLocation, undefined);
  });
  it("preserves accumulated results and deduplicates overlapping server answers", async () => {
    addSession("first", [symbol("shared"), symbol("other", "source.js", 2)]);
    const failure = addSession("failure", []);
    const failure2 = new Error("failed");
    failure.request.mock.mockImplementation(async () => {
      throw failure2;
    });
    addSession("second", [symbol("shared")]);
    const status = mock.fn();
    const accumulated = mock.fn();
    const found = await provider.searchWorkspaceSymbols("", {
      paths: [root],
      onStatus: status,
      onSymbols: accumulated,
    });
    assert.deepEqual(
      found.map(({ name }) => name),
      ["shared", "other"],
    );
    assert.deepEqual(accumulated.mock.calls.at(-1).arguments[0], found);
    globalThis.assertCalledWith(status, { state: "partial" });
    assert.notEqual(manager.log.mock.callCount(), 0);
  });

  it("canonicalizes a shared path once as server batches arrive out of order", async (t) => {
    const first = addSession("first", []);
    const pending = Promise.withResolvers();
    first.request.mock.mockImplementation(() => pending.promise);
    const earlier = [symbol("top"), symbol("shared")];
    addSession("second", [symbol("shared"), symbol("tail")]);
    const paths = t.mock.method(C, "pathToUri");
    const updates = [];
    const results = await provider.searchWorkspaceSymbols("", {
      paths: [root],
      onSymbols(batch) {
        updates.push(batch.map((item) => item.name));
        pending.resolve(earlier);
        batch.length = 0;
      },
    });
    assert.deepEqual(updates, [
      ["shared", "tail"],
      ["top", "shared", "tail"],
    ]);
    assert.deepEqual(
      results.map((item) => item.name),
      updates[1],
    );
    assert.equal(paths.mock.callCount(), 1);
  });
  it("reports an error when every supporting backend fails", async () => {
    const failure = new Error("failed");
    addSession("failed", []).request.mock.mockImplementation(async () => {
      throw failure;
    });
    const status = mock.fn();
    assert.deepEqual(
      await provider.searchWorkspaceSymbols("", { paths: [root], onStatus: status }),
      [],
    );
    globalThis.assertCalledWith(status, { state: "error" });
  });
  it("honours scoped feature switches and dynamic workspace capabilities without an active editor", async () => {
    const session = addSession("custom:js", [symbol("enabled")], {
      adapter: { features: { symbols: false } },
      capabilities: { workspaceSymbolProvider: false },
    });
    manager.registerCapabilities(session, [
      { id: "workspace", method: "workspace/symbol", registerOptions: {} },
    ]);
    assert.deepEqual(await provider.searchWorkspaceSymbols("", { paths: [root] }), []);
    session.adapter.features.symbols = true;
    assert.equal((await provider.searchWorkspaceSymbols("", { paths: [root] }))[0].name, "enabled");
  });
  it("uses the adapter's workspace protocol and abandons late results after cancellation", async () => {
    let finish;
    const hook = mock.fn(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const session = addSession("js", [], { adapter: { searchWorkspaceSymbols: hook } });
    const controller = new AbortController();
    const accumulated = mock.fn();
    const pending = provider.searchWorkspaceSymbols("query", {
      paths: [root],
      signal: controller.signal,
      onSymbols: accumulated,
    });
    controller.abort();
    await assert.rejects(pending);
    finish([symbol("late")]);
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(session.request.mock.callCount(), 0);
    assert.equal(accumulated.mock.callCount(), 0);
    assert.equal(hook.mock.calls[0].arguments[0], "query");
  });
  it("keeps notebook cell identity when deduplicating workspace symbols", async () => {
    const notebookPath = path.join(root, "book.ipynb");
    const firstUri = C.cellUri(notebookPath, "a");
    const secondUri = C.cellUri(notebookPath, "b");
    mock.method(manager, "resolveUri", (uri) => ({
      kind: "cell",
      notebookPath,
      cellIndex: uri === firstUri ? 0 : 1,
    }));
    const first = symbol("shared");
    const second = symbol("shared");
    first.location.uri = firstUri;
    second.location.uri = secondUri;
    addSession("notebook", [first, second]);
    const found = await provider.searchWorkspaceSymbols("", { paths: [root] });
    assert.deepEqual(
      found.map(({ cell }) => cell),
      [1, 2],
    );
    assert.deepEqual(
      found.map(({ uri }) => uri),
      [firstUri, secondUri],
    );
  });

  it("aborts pending symbol searches on unload and ignores late replies", async () => {
    const pending = Promise.withResolvers();
    const session = addSession("js", []);
    session.request.mock.mockImplementation(() => pending.promise);
    const onSymbols = mock.fn();
    const onStatus = mock.fn();
    const result = provider.searchWorkspaceSymbols("query", { paths: [root], onSymbols, onStatus });
    const { signal } = session.request.mock.calls[0].arguments[2];
    provider.destroy();
    assert.equal(signal.aborted, true);
    pending.resolve([symbol("late")]);
    await assert.rejects(result, { name: "AbortError" });
    assert.equal(onSymbols.mock.callCount(), 0);
    assert.equal(onStatus.mock.callCount(), 0);
  });
  it("captures definition position before awaiting document readiness", async () => {
    const target = symbol("target").location;
    const session = addSession("js", [target], { capabilities: { definitionProvider: true } });
    let ready;
    mock.method(
      manager,
      "activeSessionsForEditor",
      () =>
        new Promise((resolve) => {
          ready = resolve;
        }),
    );
    const editor = {
      getPath: () => path.join(root, "source.js"),
      getLastCursor: () => ({ getBufferPosition: () => ({ row: 3, column: 4 }) }),
    };
    const pending = provider.getDefinitions(editor);
    ready([session]);
    assert.equal((await pending)[0].path, path.join(root, "source.js"));
    assert.deepEqual(session.request.mock.calls[0].arguments[1].position, {
      line: 3,
      character: 4,
    });
  });

  it("withdraws a cancelled definition eligibility check while the server is still starting", async () => {
    const session = addSession("js", [], { capabilities: { definitionProvider: true } });
    let ready;
    const starting = new Promise((resolve) => (ready = resolve));
    const active = mock.method(manager, "activeSessionsForEditor", () => starting);
    const editor = { getPath: () => path.join(root, "source.js") };
    const controller = new AbortController();
    const pending = provider.canProvideDefinitions(editor, { signal: controller.signal });
    const remaining = provider.canProvideDefinitions(editor);
    globalThis.assertCalledWith(active, editor, { signal: controller.signal });
    controller.abort();
    assert.equal(await pending, false);
    ready([session]);
    assert.equal(await remaining, true);
    assert.equal(session.request.mock.callCount(), 0);
  });

  it("settles a timed-out document request before its server is ready", async () => {
    addSession("js", [], { capabilities: { documentSymbolProvider: true } });
    let finish;
    mock.method(
      manager,
      "activeSessionsForEditor",
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const editor = {
      getGrammar: () => ({ scopeName: "source.js" }),
      getPath: () => path.join(root, "source.js"),
    };
    await assert.rejects(
      provider.getDocumentSymbols(editor, { sourceId: "ide:js", timeoutMs: 5 }),
      { message: "Symbol request timed out" },
    );
    finish([]);
  });

  it("declines the document request when its selected backend disappears before retrieval", async () => {
    const session = addSession("js", [], { capabilities: { documentSymbolProvider: true } });
    const editor = {
      getGrammar: () => ({ scopeName: "source.js" }),
      getPath: () => path.join(root, "source.js"),
    };
    const activeSessionsForEditorResult = [];
    mock.method(manager, "activeSessionsForEditor", async () => activeSessionsForEditorResult);
    assert.equal(provider.getDocumentSymbolSources(editor)[0].state, "ready");
    assert.equal(await provider.getDocumentSymbols(editor, { sourceId: "ide:js" }), null);
    assert.equal(session.request.mock.callCount(), 0);
  });

  it("declines definition retrieval when its backend becomes unavailable", async () => {
    const session = addSession("js", [], { capabilities: { definitionProvider: true } });
    const editor = {
      getPath: () => path.join(root, "source.js"),
      getLastCursor: () => ({ getBufferPosition: () => ({ row: 0, column: 0 }) }),
    };
    mock.method(
      manager,
      "activeSessionsForEditor",
      globalThis.mockResult.sequence([Promise.resolve([session]), Promise.resolve([])]),
    );
    assert.equal(await provider.canProvideDefinitions(editor), true);
    assert.equal(await provider.getDefinitions(editor), null);
    assert.equal(session.request.mock.callCount(), 0);
  });

  for (const kind of ["document symbols", "definitions"]) {
    it(`abandons stale ${kind} without hiding language-server failures`, async () => {
      const session = addSession("js", [], {
        capabilities: { documentSymbolProvider: true, definitionProvider: true },
      });
      const editor = {
        getGrammar: () => ({ scopeName: "source.js" }),
        getPath: () => path.join(root, "source.js"),
        getLastCursor: () => ({ getBufferPosition: () => ({ row: 0, column: 0 }) }),
      };
      const activeSessionsForEditorResult = [session];
      mock.method(manager, "activeSessionsForEditor", async () => activeSessionsForEditorResult);
      const retrieve = () =>
        kind === "document symbols"
          ? provider.getDocumentSymbols(editor, { sourceId: "ide:js" })
          : provider.getDefinitions(editor);
      const failure2 = new StaleProjectionError();
      session.request.mock.mockImplementation(async () => {
        throw failure2;
      });
      assert.equal(await retrieve(), null);
      const failure = new Error("Language server transport failed");
      const failure3 = failure;
      session.request.mock.mockImplementation(async () => {
        throw failure3;
      });
      await assert.rejects(retrieve(), (actualError) => isDeepStrictEqual(actualError, failure));
    });
  }

  it("invalidates workspace results when project roots or normal server availability change", async () => {
    const callback = mock.fn();
    provider.onDidInvalidateWorkspaceSymbols(callback);
    const session = addSession("starting", [], { state: "starting" });
    manager.didChangeSession(session);
    session.state = "running";
    manager.didChangeSession(session);
    await Promise.resolve();
    assert.equal(callback.mock.callCount(), 1);
    provider.destroy();
    manager.didChangeSession(session);
    await Promise.resolve();
    assert.equal(callback.mock.callCount(), 1);
  });

  it("invalidates workspace symbols when notebook cell topology changes", async () => {
    const callback = mock.fn();
    provider.onDidInvalidateWorkspaceSymbols(callback);
    manager.emitter.emit("did-change-notebook", { record: {} });
    await Promise.resolve();
    assert.equal(callback.mock.callCount(), 1);
    provider.destroy();
    manager.emitter.emit("did-change-notebook", { record: {} });
    await Promise.resolve();
    assert.equal(callback.mock.callCount(), 1);
  });

  it("enumerates concrete sources without starting or waiting for a server", () => {
    const ready = addSession("ready", [], { capabilities: { documentSymbolProvider: true } });
    addSession("starting", [], { state: "starting" });
    addSession("unsupported", []);
    const editor = {
      getGrammar: () => ({ scopeName: "source.js" }),
      getPath: () => path.join(root, "source.js"),
    };
    mock.method(manager, "ensureSession", () => {
      throw new Error("must not start servers");
    });
    mock.method(manager, "activeSessionsForEditor", () => {
      throw new Error("must not wait for servers");
    });
    const sources = provider.getDocumentSymbolSources(editor);
    assert.deepEqual(
      sources.map(({ id, state }) => [id, state]),
      [
        ["ide:ready", "ready"],
        ["ide:starting", "starting"],
        ["ide:unsupported", "unavailable"],
      ],
    );
    assert.deepEqual(sources[0], {
      id: "ide:ready",
      name: "ready",
      shortLabel: "LS",
      score: 1,
      state: "ready",
    });
    assert.equal(ready.request.mock.callCount(), 0);
  });

  it("requests only the named adapter and declines missing or unsupported IDs", async () => {
    const first = addSession("first", [symbol("first")], {
      capabilities: { documentSymbolProvider: true },
    });
    const second = addSession("second", [symbol("second")], {
      capabilities: { documentSymbolProvider: true },
    });
    const editor = {
      getGrammar: () => ({ scopeName: "source.js" }),
      getPath: () => path.join(root, "source.js"),
    };
    const activeSessionsForEditorResult = [first, second];
    mock.method(manager, "activeSessionsForEditor", async () => activeSessionsForEditorResult);
    assert.equal(
      (await provider.getDocumentSymbols(editor, { sourceId: "ide:second" }))[0].name,
      "second",
    );
    assert.equal(first.request.mock.callCount(), 0);
    assert.equal(await provider.getDocumentSymbols(editor, { sourceId: "ide:missing" }), null);
    assert.equal(
      await provider.getDocumentSymbols(editor, { sourceId: "symbol-tree-sitter" }),
      null,
    );
    assert.equal(await provider.getDocumentSymbols(editor), null);
    second.capabilities.documentSymbolProvider = false;
    assert.equal(await provider.getDocumentSymbols(editor, { sourceId: "ide:second" }), null);
    assert.equal(second.request.mock.callCount(), 1);
  });

  it("reports a disabled source as unavailable without substituting an enabled server", async () => {
    const disabled = addSession("custom:disabled", [], {
      adapter: { features: { symbols: false } },
      capabilities: { documentSymbolProvider: true },
    });
    const enabled = addSession("enabled", [symbol("enabled")], {
      capabilities: { documentSymbolProvider: true },
    });
    const editor = {
      getGrammar: () => ({ scopeName: "source.js" }),
      getPath: () => path.join(root, "source.js"),
    };
    assert.equal(
      provider.getDocumentSymbolSources(editor).find(({ id }) => id === "ide:custom:disabled")
        .state,
      "unavailable",
    );
    const activeSessionsForEditorResult = [disabled, enabled];
    mock.method(manager, "activeSessionsForEditor", async () => activeSessionsForEditorResult);
    assert.equal(
      await provider.getDocumentSymbols(editor, { sourceId: "ide:custom:disabled" }),
      null,
    );
    assert.equal(enabled.request.mock.callCount(), 0);
  });

  it("omits foreign embedded sources and refuses exact requests before opening a document", async () => {
    const session = addSession("html", [symbol("fragment")], {
      adapter: {
        grammarScopes: ["text.html.basic", "source.gfm"],
        documentSymbolScopes: ["text.html.basic"],
      },
      capabilities: { documentSymbolProvider: true, hoverProvider: true, definitionProvider: true },
    });
    const host = {
      getGrammar: () => ({ scopeName: "source.gfm" }),
      getPath: () => path.join(root, "readme.md"),
    };
    mock.method(manager, "activeSessionsForEditor", () => {
      throw new Error("must not attach a foreign document");
    });
    mock.method(session, "openEditor", () => {
      throw new Error("must not open a foreign document");
    });
    assert.deepEqual(manager.adaptersForEditor(host), [session.adapter]);
    assert.deepEqual(provider.getDocumentSymbolSources(host), []);
    assert.equal(await provider.getDocumentSymbols(host, { sourceId: "ide:html" }), null);
    assert.equal(manager.activeSessionsForEditor.mock.callCount(), 0);
    assert.equal(session.openEditor.mock.callCount(), 0);
    assert.equal(session.request.mock.callCount(), 0);
    assert.equal(session.supports("textDocument/documentSymbol", host), true);
    assert.equal(session.supports("textDocument/hover", host), true);
    assert.equal(session.supports("textDocument/definition", host), true);
    assert.equal(
      (await provider.searchWorkspaceSymbols("", { paths: [root] }))[0].name,
      "fragment",
    );
    const native = { ...host, getGrammar: () => ({ scopeName: "text.html.basic" }) };
    assert.equal(provider.getDocumentSymbolSources(native)[0].state, "ready");
  });

  it("uses the current root grammar and defaults ordinary adapters to their served grammars", async () => {
    const session = addSession("js", [symbol("native")], {
      capabilities: { documentSymbolProvider: true },
    });
    const activeSessionsForEditorResult = [session];
    mock.method(manager, "activeSessionsForEditor", async () => activeSessionsForEditorResult);
    let scopeName = "source.js";
    const editor = {
      getGrammar: () => ({ scopeName }),
      getPath: () => path.join(root, "source.js"),
    };
    assert.equal(provider.getDocumentSymbolSources(editor)[0].id, "ide:js");
    assert.equal(
      (await provider.getDocumentSymbols(editor, { sourceId: "ide:js" }))[0].name,
      "native",
    );
    scopeName = "source.gfm";
    assert.deepEqual(provider.getDocumentSymbolSources(editor), []);
    assert.equal(await provider.getDocumentSymbols(editor, { sourceId: "ide:js" }), null);
    assert.equal(session.request.mock.callCount(), 1);
    scopeName = "source.js";
    session.adapter.documentSymbolScopes = [];
    assert.deepEqual(provider.getDocumentSymbolSources(editor), []);
    assert.equal(await provider.getDocumentSymbols(editor, { sourceId: "ide:js" }), null);
    assert.equal(session.request.mock.callCount(), 1);
  });

  it("declines a document that changes to a foreign grammar while its session becomes ready", async () => {
    const session = addSession("html", [symbol("fragment")], {
      adapter: {
        grammarScopes: ["text.html.basic", "source.gfm"],
        documentSymbolScopes: ["text.html.basic"],
      },
      capabilities: { documentSymbolProvider: true },
    });
    let ready;
    mock.method(
      manager,
      "activeSessionsForEditor",
      () =>
        new Promise((resolve) => {
          ready = resolve;
        }),
    );
    let scopeName = "text.html.basic";
    const editor = {
      getGrammar: () => ({ scopeName }),
      getPath: () => path.join(root, "source.html"),
    };
    const pending = provider.getDocumentSymbols(editor, { sourceId: "ide:html" });
    scopeName = "source.gfm";
    ready([session]);
    assert.equal(await pending, null);
    assert.equal(session.request.mock.callCount(), 0);
  });

  it("routes a concrete source only through a session holding the embedded cell", async () => {
    const session = addSession("cell", [symbol("cell-symbol")], {
      adapter: {
        grammarScopes: ["source.js", "source.gfm"],
        documentSymbolScopes: ["source.js"],
      },
      capabilities: { documentSymbolProvider: true },
    });
    const editor = { getGrammar: () => ({ scopeName: "source.js" }), getPath: () => undefined };
    const uri = C.cellUri(path.join(root, "book.ipynb"), "a");
    const record = {
      filePath: path.join(root, "book.ipynb"),
      cellIndexOf: () => 0,
      routedEditors: new Map([["a", new Set([editor])]]),
    };
    manager.workspaceDocuments.bind(editor, { editor, uri, cellId: "a", record });
    assert.equal(provider.getDocumentSymbolSources(editor)[0].state, "unavailable");
    session.documents.set(C.uriKey(uri), { editor, uri, subscriptions: { dispose() {} } });
    assert.equal(provider.getDocumentSymbolSources(editor)[0].state, "ready");
    await provider.getDocumentSymbols(editor, { sourceId: "ide:cell" });
    assert.equal(session.request.mock.calls[0].arguments[1].textDocument.uri, uri);
    const changed = mock.fn();
    provider.onDidInvalidateDocumentSymbols(changed);
    manager.emitter.emit("did-change-notebook", { record });
    await Promise.resolve();
    globalThis.assertCalledWith(changed, { editor });
    const host = { ...editor, getGrammar: () => ({ scopeName: "source.gfm" }) };
    assert.deepEqual(provider.getDocumentSymbolSources(host), []);
    assert.equal(await provider.getDocumentSymbols(host, { sourceId: "ide:cell" }), null);
    assert.equal(session.request.mock.callCount(), 1);
  });

  it("invalidates document source state during normal server startup", async () => {
    const session = addSession("starting", [], { state: "starting" });
    const editor = {};
    const editorsForSessionResult = [editor];
    mock.method(manager, "editorsForSession", () => editorsForSessionResult);
    const changed = mock.fn();
    provider.onDidInvalidateDocumentSymbols(changed);
    manager.didChangeSession(session);
    await Promise.resolve();
    globalThis.assertCalledWith(changed, { editor });
  });

  it("resolves a repeated document URI once while preserving navigation and structural ranges", async () => {
    const uri = C.pathToUri(path.join(root, "source.js"));
    const range = { start: { line: 0, character: 0 }, end: { line: 5000, character: 0 } };
    const selectionRange = { start: { line: 0, character: 7 }, end: { line: 0, character: 11 } };
    const tree = [
      {
        name: "parent",
        kind: 2,
        range,
        selectionRange,
        children: Array.from({ length: 4096 }, (_value, line) => ({
          name: `child${line}`,
          kind: 6,
          range: { start: { line: line + 1, character: 0 }, end: { line: line + 1, character: 8 } },
          selectionRange: {
            start: { line: line + 1, character: 2 },
            end: { line: line + 1, character: 5 },
          },
        })),
      },
    ];
    mock.method(manager, "resolveUri");
    const converted = await provider.convert(tree, uri);
    assert.equal(manager.resolveUri.mock.callCount(), 1);
    assert.equal(converted.length, 4097);
    assert.deepEqual(converted[0].position, [0, 7]);
    assert.deepEqual(converted[0].range, [
      [0, 0],
      [5000, 0],
    ]);
    assert.equal(converted[4096].context, "parent");
    assert.deepEqual(converted[4096].position, [4096, 2]);
  });

  it("allows input cancellation to overtake conversion of a large ordinary LSP result", async () => {
    const uri = C.pathToUri(path.join(root, "source.js"));
    const rows = Array.from({ length: 50000 }, (_value, i) => symbol(`symbol${i}`));
    const controller = new AbortController();
    setImmediate(() => controller.abort(new Error("superseded")));
    await assert.rejects(provider.convert(rows, uri, { signal: controller.signal }), {
      message: "superseded",
    });
  });

  it("converts negotiated compact packets into exactly the ordinary flat provider symbols", async () => {
    const session = addSession("chunks", [], {
      capabilities: {
        documentSymbolProvider: true,
        experimental: { lumineDocumentSymbolChunks: 1 },
      },
    });
    const editor = {
      getGrammar: () => ({ scopeName: "source.js" }),
      getPath: () => path.join(root, "source.js"),
    };
    const uri = C.pathToUri(editor.getPath());
    const activeSessionsForEditorResult = [session];
    mock.method(manager, "activeSessionsForEditor", async () => activeSessionsForEditorResult);
    session.request.mock.mockImplementation(async (_method, _params, { onPartialResult }) => {
      onPartialResult({
        version: 1,
        offset: 0,
        symbols: [["program", 2, [0, 0, 20, 0], [0, 6, 0, 9], -1]],
      });
      onPartialResult({
        version: 1,
        offset: 1,
        symbols: [["command", 6, [1, 0, 2, 0], [1, 2, 1, 5], 0]],
      });
      return null;
    });
    const actual = await provider.getDocumentSymbols(editor, { sourceId: "ide:chunks" });
    const expected = await provider.convert(
      [
        {
          name: "program",
          kind: 2,
          range: { start: { line: 0, character: 0 }, end: { line: 20, character: 0 } },
          selectionRange: { start: { line: 0, character: 6 }, end: { line: 0, character: 9 } },
          children: [
            {
              name: "command",
              kind: 6,
              range: { start: { line: 1, character: 0 }, end: { line: 2, character: 0 } },
              selectionRange: { start: { line: 1, character: 2 }, end: { line: 1, character: 5 } },
            },
          ],
        },
      ],
      uri,
    );
    assert.deepEqual(actual, expected);
  });

  it("rejects invalid compact packet offsets and parent references", () => {
    const { DocumentSymbolChunks } = require("../../lib/documents/document-symbol-chunks");
    for (const packet of [
      { version: 2, offset: 0, symbols: [["bad", 6, [0, 0, 1, 0], [0, 0, 0, 1], -1]] },
      { version: 1, offset: 1, symbols: [["bad", 6, [0, 0, 1, 0], [0, 0, 0, 1], -1]] },
      { version: 1, offset: 0, symbols: [["bad", 6, [0, 0, 1, 0], [0, 0, 0, 1], 0]] },
      { version: 1, offset: 0, symbols: [["bad", 6, [1, 0, 0, 0], [0, 0, 0, 1], -1]] },
    ]) {
      const decoder = new DocumentSymbolChunks({ path: null }, C.symbolKind);
      assert.throws(() => decoder.accept(packet));
    }
  });
});
