const { describe, beforeEach, afterEach, it, mock } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const os = require("os");
const { makeManager, makeSession } = require("../../spec/helpers/refreshing-provider");
const CodeLensProvider = require("../../lib/providers/code-lens-provider");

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

  it("keeps a resolved label and action through a failed list refresh", async () => {
    let failing = false;
    const session = makeSession(
      (method, params) => {
        if (method === "workspace/executeCommand") return params.command;
        if (failing) throw new Error("ContentModified");
        if (method === "codeLens/resolve")
          return { command: { title: "3 references", command: "test.references" } };
        return [null, lspLens(0, "Test"), lspLens(1, null)];
      },
      { codeLensProvider: { resolveProvider: true } },
    );
    provider = new CodeLensProvider(makeManager(session));
    const original = await provider.codeLenses(editor);
    const resolved = await provider.resolveCodeLens(original[1]);
    failing = true;
    const fallback = await provider.codeLenses(editor);
    assert.deepEqual(
      fallback.map(({ title }) => title),
      ["Test", "3 references"],
    );
    assert.ok(fallback[1] === resolved, "Use the same resolved action");
    assert.equal(original[1].title, undefined);
    assert.equal(await fallback[1].execute(), "test.references");
  });

  it("shares an outstanding resolution with a refetch that falls back to the same lens", async () => {
    const session = makeSession(() => [lspLens(0, null)], {
      codeLensProvider: { resolveProvider: true },
    });
    provider = new CodeLensProvider(makeManager(session));
    const [lens] = await provider.codeLenses(editor);
    const pending = session.holdNextRequest();
    const first = provider.resolveCodeLens(lens);
    await pending.sent;
    const request = mock.method(session, "request", async () => {
      throw new Error("ContentModified");
    });
    const [fallback] = await provider.codeLenses(editor);
    const second = provider.resolveCodeLens(fallback);
    pending.resolve(lspLens(0, "Done"));
    const [a, b] = await Promise.all([first, second]);
    assert.ok(a && a === b, "Use one response for both requests");
    assert.equal(request.mock.callCount(), 1);
    assert.equal((await provider.codeLenses(editor))[0].title, "Done");
  });

  it("retires the old command and its pending resolution when a newer list wins", async () => {
    const session = makeSession(() => [lspLens(0, "Old"), lspLens(1, null)], {
      codeLensProvider: { resolveProvider: true },
    });
    provider = new CodeLensProvider(makeManager(session));
    const [action, placeholder] = await provider.codeLenses(editor);
    const pending = session.holdNextRequest();
    const resolving = provider.resolveCodeLens(placeholder);
    await pending.sent;
    const replacement = session.holdNextRequest();
    const fresh = provider.codeLenses(editor);
    await replacement.sent;
    replacement.resolve([lspLens(0, "New"), lspLens(1, "Current")]);
    await fresh;
    pending.resolve(lspLens(1, "Stale"));
    assert.equal(await resolving, null);
    assert.equal(await action.execute(), null);
    assert.equal(session.requests.length, 3);
    session.request = async () => {
      throw new Error("ContentModified");
    };
    assert.deepEqual(
      (await provider.codeLenses(editor)).map(({ title }) => title),
      ["New", "Current"],
    );
  });

  it("allows another resolution after a transient failure without repeating a success", async () => {
    let attempt = 0;
    const session = makeSession(
      (method) => {
        if (method === "textDocument/codeLens") return [lspLens(0, null)];
        if (++attempt === 1) throw new Error("ContentModified");
        return lspLens(0, "Retry");
      },
      { codeLensProvider: { resolveProvider: true } },
    );
    provider = new CodeLensProvider(makeManager(session));
    const [lens] = await provider.codeLenses(editor);
    await assert.rejects(provider.resolveCodeLens(lens), { message: "ContentModified" });
    const resolved = await provider.resolveCodeLens(lens);
    assert.equal(resolved.title, "Retry");
    assert.ok((await provider.resolveCodeLens(lens)) === resolved, "Use cached resolution");
    assert.equal(attempt, 2);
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

  it("invalidates when the server asks for a refresh and when a session starts", () => {
    const manager = makeManager(makeSession(() => []));
    provider = new CodeLensProvider(manager);
    const invalidated = mock.fn();
    const subscription = provider.onDidInvalidate(invalidated);

    manager.requestRefresh({}, "semanticTokens");
    assert.equal(invalidated.mock.callCount(), 0);

    manager.requestRefresh({}, "codeLens");
    assert.equal(invalidated.mock.callCount(), 1);

    manager.changeSession({}, "stopped");
    assert.equal(invalidated.mock.callCount(), 2);

    manager.changeSession({}, "running");
    assert.equal(invalidated.mock.callCount(), 3);
    subscription.dispose();
    manager.changeSession({}, "stopped");
    assert.equal(invalidated.mock.callCount(), 3);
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
    const session = makeSession(() => [lspLens(0, "Old")]);
    const manager = makeManager(session);
    provider = new CodeLensProvider(manager);
    const [oldLens] = await provider.codeLenses(editor);
    const reply = session.holdNextRequest();
    const result = provider.codeLenses(editor);
    assert.equal((await reply.sent).method, "textDocument/codeLens");
    manager.requestRefresh(session, "codeLens");
    reply.resolve([lspLens(0, "Stale")]);
    assert.equal(await result, null);
    session.request = () => Promise.reject(new Error("ContentModified"));
    assert.equal(await provider.codeLenses(editor), null);
    assert.equal(await oldLens.execute(), null);
  });

  it("retires commands only for editors affected by a capability or feature change", async () => {
    const session = makeSession((method) =>
      method === "textDocument/codeLens" ? [lspLens(0, "Run")] : "executed",
    );
    const manager = makeManager(session);
    const adapter = {};
    manager.editorsForSession = (target) => (target === session ? [editor] : []);
    manager.editorsForAdapter = (target) => (target === adapter ? [editor] : []);
    provider = new CodeLensProvider(manager);
    const [lens] = await provider.codeLenses(editor);
    const invalidated = [];
    provider.onDidInvalidate(({ editor }) => invalidated.push(editor));
    manager.changeCapabilities({});
    manager.changeFeatures({});
    assert.deepEqual(invalidated, []);
    assert.equal(await lens.execute(), "executed");
    manager.changeFeatures(adapter);
    assert.deepEqual(invalidated, [editor]);
    assert.equal(await lens.execute(), null);
    const [replacement] = await provider.codeLenses(editor);
    manager.changeCapabilities(session);
    assert.equal(await replacement.execute(), null);
    assert.deepEqual(invalidated, [editor, editor]);
  });

  it("retires rendered commands and pending resolutions when the provider is disposed", async () => {
    const session = makeSession(() => [lspLens(0, "Run"), lspLens(1, null)], {
      codeLensProvider: { resolveProvider: true },
    });
    provider = new CodeLensProvider(makeManager(session));
    const [action, placeholder] = await provider.codeLenses(editor);
    const reply = session.holdNextRequest();
    const resolving = provider.resolveCodeLens(placeholder);
    assert.equal((await reply.sent).method, "codeLens/resolve");

    provider.dispose();
    reply.resolve(lspLens(1, "Late"));
    assert.equal(await resolving, null);
    assert.equal(await action.execute(), null);
    assert.equal(await provider.codeLenses(editor), null);
    assert.deepEqual(
      session.requests.map(({ method }) => method),
      ["textDocument/codeLens", "codeLens/resolve"],
    );
  });

  it("keeps the newest answer when requests finish in reverse order", async () => {
    const session = makeSession();
    provider = new CodeLensProvider(makeManager(session));
    const old = session.holdNextRequest();
    const first = provider.codeLenses(editor);
    await old.sent;
    const fresh = session.holdNextRequest();
    const second = provider.codeLenses(editor);
    await fresh.sent;
    fresh.resolve([lspLens(0, "Fresh")]);
    assert.equal((await second)[0].title, "Fresh");
    old.resolve([lspLens(0, "Stale")]);
    assert.equal(await first, null);
    session.request = () => Promise.reject(new Error("ContentModified"));
    assert.equal((await provider.codeLenses(editor))[0].title, "Fresh");
  });
});
