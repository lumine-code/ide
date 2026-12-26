const { describe, beforeEach, afterEach, it, mock } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const os = require("os");
const { Emitter } = require("lumine");
const CodeLensProvider = require("../../lib/code-lens-provider");

const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

const makeManager = (session) => {
  const emitter = new Emitter();
  return {
    fragments: [],
    addCapabilityFragment(fragment) {
      this.fragments.push(fragment);
    },
    allGrammarScopes: () => ["source.js"],
    uriForEditor: (editor) => {
      const editorPath = editor.getPath?.();
      return editorPath ? require("../../lib/converters").pathToUri(editorPath) : null;
    },
    activeSessionForFeature: async () => session,
    onDidRequestRefresh: (fn) => emitter.on("refresh", fn),
    onDidChangeSession: (fn) => emitter.on("session", fn),
    onDidChangeFeatures: (fn) => emitter.on("features", fn),
    onDidChangeCapabilities: (fn) => emitter.on("capabilities", fn),
    requestRefresh: (refreshSession, kind) =>
      emitter.emit("refresh", { session: refreshSession, kind }),
    changeSession: (changed, state) => emitter.emit("session", { session: changed, state }),
  };
};

const makeSession = (respond, capabilities = {}) => ({
  state: "running",
  capabilities,
  supports: () => true,
  capabilityOptions: () => capabilities.codeLensProvider,
  requests: [],
  request(method, params) {
    this.requests.push({ method, params });
    return Promise.resolve(respond(method, params));
  },
});

const lspLens = (row, title, extra = {}) => ({
  range: { start: { line: row, character: 0 }, end: { line: row, character: 1 } },
  ...(title ? { command: { title, command: "test.command", arguments: [row] } } : {}),
  ...extra,
});

describe("CodeLensProvider", () => {
  let editor, provider;

  beforeEach(async () => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;
    editor = await lumine.workspace.open(path.join(os.tmpdir(), "code-lens-provider-example.js"));
    editor.setText("function one() {}\nfunction two() {}\n");
  });

  afterEach(() => provider?.dispose());

  it("advertises the code lens client capabilities to every session", () => {
    const manager = makeManager(null);
    provider = new CodeLensProvider(manager);
    assert.deepEqual(manager.fragments, [
      {
        textDocument: { codeLens: { dynamicRegistration: true } },
        workspace: { codeLens: { refreshSupport: true } },
      },
    ]);
    assert.deepEqual(provider.grammarScopes, ["source.js"]);
    assert.equal(provider.priority, 2);
  });

  it("translates the server's lenses into the contract shape", async () => {
    const session = makeSession((method) =>
      method === "textDocument/codeLens" ? [lspLens(0, "3 references"), lspLens(1, null)] : null,
    );
    provider = new CodeLensProvider(makeManager(session));

    const lenses = await provider.codeLenses(editor);
    assert.equal(lenses.length, 2);
    // The contract takes a point-pair array as readily as a Range.
    assert.deepEqual(lenses[0].range, [
      [0, 0],
      [0, 1],
    ]);
    assert.equal(lenses[0].title, "3 references");
    assert.equal(typeof lenses[0].execute, "function");
    // An unresolved lens carries no title, which is what makes it a placeholder.
    assert.equal(lenses[1].title, undefined);
    assert.equal(lenses[1].execute, undefined);

    const [request] = session.requests;
    assert.equal(request.method, "textDocument/codeLens");
    assert.ok(request.params.textDocument.uri.includes("code-lens-provider-example.js"));
  });

  it("gives no execute to a lens whose command names nothing to run", async () => {
    const session = makeSession((method) =>
      method === "textDocument/codeLens"
        ? [{ ...lspLens(0, null), command: { title: "1 reference" } }]
        : null,
    );
    provider = new CodeLensProvider(makeManager(session));

    const [lens] = await provider.codeLenses(editor);
    assert.equal(lens.title, "1 reference");
    assert.equal(lens.execute, undefined);
  });

  it("executes the lens command through the session that produced it", async () => {
    const session = makeSession((method) =>
      method === "textDocument/codeLens" ? [lspLens(0, "run test")] : null,
    );
    provider = new CodeLensProvider(makeManager(session));

    const [lens] = await provider.codeLenses(editor);
    await lens.execute();
    const executed = session.requests.find(({ method }) => method === "workspace/executeCommand");
    assert.deepEqual(executed.params, { command: "test.command", arguments: [0] });
  });

  it("retires cached lenses and their callbacks across None and the same grammar", async () => {
    let failing = false;
    const session = makeSession(() => {
      if (failing) throw new Error("server reindexing");
      return [lspLens(0, "old action")];
    });
    provider = new CodeLensProvider(makeManager(session));
    const [previous] = await provider.codeLenses(editor);
    const grammar = editor.getGrammar();
    editor.setGrammar(lumine.grammars.nullGrammar);
    assert.equal(await previous.execute(), null);
    assert.equal(
      session.requests.some(({ method }) => method === "workspace/executeCommand"),
      false,
    );
    editor.setGrammar(grammar);
    failing = true;
    assert.equal(await provider.codeLenses(editor), null);
  });

  it("omits client-only commands while retaining advertised server actions", async () => {
    const session = makeSession(
      () => [
        {
          ...lspLens(0, "References"),
          command: { title: "References", command: "editor.action.showReferences" },
        },
        { ...lspLens(1, "Prototype"), command: { title: "Prototype", command: "server.navigate" } },
      ],
      { executeCommandProvider: { commands: ["server.navigate"] } },
    );
    provider = new CodeLensProvider(makeManager(session));
    const lenses = await provider.codeLenses(editor);
    assert.deepEqual(
      lenses.map(({ title }) => title),
      ["Prototype"],
    );
    await lenses[0].execute();
    assert.equal(session.requests.at(-1).params.command, "server.navigate");
  });

  it("does not execute a lens command withdrawn after rendering", async () => {
    const session = makeSession(() => [lspLens(0, "Action")]);
    session.canExecuteCommand = () => true;
    provider = new CodeLensProvider(makeManager(session));
    const [lens] = await provider.codeLenses(editor);
    session.canExecuteCommand = () => false;
    await lens.execute();
    assert.equal(
      session.requests.some(({ method }) => method === "workspace/executeCommand"),
      false,
    );
  });

  it("resolves a placeholder by sending back the payload the server produced", async () => {
    const session = makeSession(
      (method, params) => {
        if (method === "textDocument/codeLens") return [lspLens(1, null, { data: 7 })];
        if (method === "codeLens/resolve")
          return { ...params, command: { title: "Resolved", command: "test.resolved" } };
        return null;
      },
      { codeLensProvider: { resolveProvider: true } },
    );
    provider = new CodeLensProvider(makeManager(session));

    const [placeholder] = await provider.codeLenses(editor);
    const resolved = await provider.resolveCodeLens(placeholder);
    assert.equal(resolved.title, "Resolved");
    assert.deepEqual(resolved.range, [
      [1, 0],
      [1, 1],
    ]);

    const sent = session.requests.find(({ method }) => method === "codeLens/resolve");
    // The opaque `data` is only meaningful to the server that produced it, so
    // it must travel back untouched.
    assert.equal(sent.params.data, 7);
  });

  it("resolves a lens whose capability was registered dynamically", async () => {
    const session = makeSession((method, params) => {
      if (method === "textDocument/codeLens") return [lspLens(0, null, { data: 9 })];
      if (method === "codeLens/resolve")
        return { ...params, command: { title: "Dynamic", command: "test.dynamic" } };
      return null;
    });
    session.capabilityOptions = () => ({ resolveProvider: true });
    provider = new CodeLensProvider(makeManager(session));

    const [placeholder] = await provider.codeLenses(editor);
    const resolved = await provider.resolveCodeLens(placeholder);

    assert.equal(resolved.title, "Dynamic");
    assert.equal(
      session.requests.some(({ method }) => method === "codeLens/resolve"),
      true,
    );
  });

  it("does not resolve against a server that never offered to", async () => {
    const session = makeSession((method) =>
      method === "textDocument/codeLens" ? [lspLens(0, null)] : null,
    );
    provider = new CodeLensProvider(makeManager(session));

    const [placeholder] = await provider.codeLenses(editor);
    assert.equal(await provider.resolveCodeLens(placeholder), null);
    assert.equal(
      session.requests.some(({ method }) => method === "codeLens/resolve"),
      false,
    );
  });

  it("declines when no session serves the request", async () => {
    provider = new CodeLensProvider(makeManager(null));
    assert.equal(await provider.codeLenses(editor), null);
  });

  it("keeps the last answer when a request fails, rather than blanking the row", async () => {
    let fail = false;
    const session = makeSession((method) => {
      if (method !== "textDocument/codeLens") return null;
      if (fail) throw new Error("ContentModified");
      return [lspLens(0, "2 references")];
    });
    provider = new CodeLensProvider(makeManager(session));

    const first = await provider.codeLenses(editor);
    assert.equal(first.length, 1);

    fail = true;
    const second = await provider.codeLenses(editor);
    assert.deepEqual(
      second.map(({ title }) => title),
      ["2 references"],
    );
  });

  it("invalidates when the server asks for a refresh and when a session starts", async () => {
    const manager = makeManager(makeSession(() => []));
    provider = new CodeLensProvider(manager);
    const invalidated = mock.fn();
    provider.onDidInvalidate(invalidated);

    manager.requestRefresh({}, "semanticTokens");
    assert.equal(invalidated.mock.callCount(), 0);

    manager.requestRefresh({}, "codeLens");
    assert.equal(invalidated.mock.callCount(), 1);

    manager.changeSession({}, "stopped");
    assert.equal(invalidated.mock.callCount(), 2);

    manager.changeSession({}, "running");
    assert.equal(invalidated.mock.callCount(), 3);
    await flush();
  });

  it("does not reuse a failed answer from another server or file", async () => {
    const initial = makeSession(() => [lspLens(0, "Old")]);
    const failing = makeSession(() => {
      throw new Error("ContentModified");
    });
    const manager = makeManager(initial);
    provider = new CodeLensProvider(manager);
    await provider.codeLenses(editor);
    manager.activeSessionForFeature = async () => failing;
    assert.equal(await provider.codeLenses(editor), null);
    manager.activeSessionForFeature = async () => initial;
    initial.request = failing.request;
    editor.getBuffer().setPath(path.join(os.tmpdir(), "another-code-lens-file.js"));
    assert.equal(await provider.codeLenses(editor), null);
  });

  it("refresh invalidates fallback results and outstanding requests", async () => {
    let resolve;
    const pending = new Promise((done) => {
      resolve = done;
    });
    let answer = [lspLens(0, "Old")];
    const session = makeSession(() => answer);
    const manager = makeManager(session);
    provider = new CodeLensProvider(manager);
    const [oldLens] = await provider.codeLenses(editor);
    answer = pending;
    const result = provider.codeLenses(editor);
    await flush();
    manager.requestRefresh(session, "codeLens");
    resolve([lspLens(0, "Stale")]);
    assert.equal(await result, null);
    session.request = () => Promise.reject(new Error("ContentModified"));
    assert.equal(await provider.codeLenses(editor), null);
    assert.equal(await oldLens.execute(), null);
  });

  it("keeps the newest answer when requests finish in reverse order", async () => {
    const replies = [];
    const session = makeSession(() => new Promise((resolve) => replies.push(resolve)));
    provider = new CodeLensProvider(makeManager(session));
    const first = provider.codeLenses(editor);
    await flush();
    const second = provider.codeLenses(editor);
    await flush();
    replies[1]([lspLens(0, "Fresh")]);
    assert.equal((await second)[0].title, "Fresh");
    replies[0]([lspLens(0, "Stale")]);
    assert.equal(await first, null);
    session.request = () => Promise.reject(new Error("ContentModified"));
    assert.equal((await provider.codeLenses(editor))[0].title, "Fresh");
  });
});
