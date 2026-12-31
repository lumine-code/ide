const { describe, it, mock } = require("node:test");
const assert = require("node:assert/strict");
const specDirectory = require("node:path").resolve(__dirname, "../../spec");
const path = require("path");
const ContextHelpProvider = require("../../lib/providers/context-help-provider");
const SignatureProvider = require("../../lib/providers/signature-provider");

const stubEditor = {
  getPath: () => path.join(specDirectory, "example.js"),
  getGrammar: () => ({ scopeName: "source.js", name: "JavaScript" }),
};

const C = require("../../lib/protocol/converters");

const managerWith = (...args) => {
  const sessions = args.filter(Boolean);
  return {
    addCapabilityFragment() {},
    onDidChangeSession: () => ({ dispose() {} }),
    onDidChangeFeatures: () => ({ dispose() {} }),
    onDidChangeCapabilities: () => ({ dispose() {} }),
    allGrammarScopes: () => ["source.js"],
    activeSessionsForEditor: async () => sessions,
    activeSessionForEditor: async () => sessions[0] || null,
    activeSessionForFeature: async (editor, method, feature) =>
      sessions.find((session) => session.supports(method, editor, feature)) || null,
    sessions: new Map(sessions.map((session, index) => [`key-${index}`, session])),
    allSessions() {
      return [...new Set(this.sessions.values())];
    },
    uriForEditor: (editor) => {
      const editorPath = editor.getPath?.();
      return editorPath ? C.pathToUri(editorPath) : null;
    },
    resolveUri: (uri) => {
      const resolvedPath = C.uriToPath(uri);
      return resolvedPath ? { kind: "file", path: resolvedPath } : null;
    },
  };
};

const sessionWith = (result, capabilities = {}) => ({
  state: "running",
  capabilities,
  supports: () => true,
  capabilityOptions: (method) =>
    ({
      "textDocument/completion": capabilities.completionProvider,
      "textDocument/signatureHelp": capabilities.signatureHelpProvider,
      "textDocument/semanticTokens": capabilities.semanticTokensProvider,
      "textDocument/onTypeFormatting": capabilities.documentOnTypeFormattingProvider,
      "textDocument/codeAction": capabilities.codeActionProvider,
      "textDocument/rename": capabilities.renameProvider,
    })[method],
  request: async () => result,
});

describe("ContextHelpProvider", () => {
  it("starts hover on each ready server and retains registration order", async () => {
    const starting = Promise.withResolvers();
    const reply = Promise.withResolvers();
    const first = sessionWith({ contents: "first" });
    const second = sessionWith(null);
    const request = mock.method(second, "request", () => reply.promise);
    const manager = managerWith(first, second);
    manager.sessionsForEditorWhenReady = () => [starting.promise, Promise.resolve(second)];
    const pending = new ContextHelpProvider(manager).getHelp(stubEditor, { row: 0, column: 1 });
    await Promise.resolve();
    assert.equal(request.mock.callCount(), 1);
    reply.resolve({ contents: "second" });
    starting.resolve(first);
    const result = await pending;
    assert.equal(result.contents.value, "first\n\n---\n\nsecond");
  });
  const hoverFor = (result) =>
    new ContextHelpProvider(managerWith(sessionWith(result))).getHelp(stubEditor, {
      row: 0,
      column: 1,
    });

  it("passes MarkupContent through", async () => {
    const result = await hoverFor({ contents: { kind: "plaintext", value: "docs" } });
    assert.deepEqual(result.contents, { kind: "plaintext", value: "docs" });
  });
  it("normalizes MarkedString values to markdown", async () => {
    const result = await hoverFor({ contents: { language: "js", value: "const x = 1;" } });
    const { renderCodeBlock, ...markup } = result.contents;
    assert.deepEqual(markup, {
      kind: "markdown",
      value: "```js\nconst x = 1;\n```",
    });
    assert.equal(typeof renderCodeBlock, "function");
  });
  it("joins MarkedString arrays", async () => {
    const result = await hoverFor({ contents: ["first", { language: "js", value: "second" }] });
    assert.equal(result.contents.value, "first\n\n```js\nsecond\n```");
  });
  it("converts the optional range", async () => {
    const result = await hoverFor({
      contents: "docs",
      range: { start: { line: 1, character: 2 }, end: { line: 1, character: 5 } },
    });
    assert.deepEqual(result.range, [
      [1, 2],
      [1, 5],
    ]);
  });
  it("returns null for empty responses and missing sessions", async () => {
    assert.equal(await hoverFor(null), null);
    assert.equal(await hoverFor({ contents: "" }), null);
    const provider = new ContextHelpProvider(managerWith(null));
    assert.equal(await provider.getHelp(stubEditor, { row: 0, column: 0 }), null);
  });
  it("stacks the answers of every server serving the editor", async () => {
    const provider = new ContextHelpProvider(
      managerWith(
        sessionWith({ contents: { kind: "markdown", value: "the type" } }),
        sessionWith({ contents: { kind: "markdown", value: "the lint rule" } }),
      ),
    );
    const result = await provider.getHelp(stubEditor, { row: 0, column: 1 });
    assert.equal(result.contents.value, "the type\n\n---\n\nthe lint rule");
  });
  it("collapses identical answers from several servers", async () => {
    const provider = new ContextHelpProvider(
      managerWith(sessionWith({ contents: "same" }), sessionWith({ contents: "same" })),
    );
    const result = await provider.getHelp(stubEditor, { row: 0, column: 1 });
    assert.equal(result.contents.value, "same");
  });

  it("keeps simultaneous requests independent and forwards each caller's cancellation signal", async () => {
    const requests = [];
    const session = sessionWith(null);
    session.request = (method, params, options) =>
      new Promise((resolve) => requests.push({ method, params, options, resolve }));
    const provider = new ContextHelpProvider(managerWith(session));
    const tooltip = new AbortController();
    const panel = new AbortController();

    const first = provider.getHelp(stubEditor, { row: 0, column: 1 }, { signal: tooltip.signal });
    const second = provider.getHelp(stubEditor, { row: 0, column: 2 }, { signal: panel.signal });
    await Promise.resolve();

    assert.equal(requests.length, 2);
    assert.equal(requests[0].options.signal, tooltip.signal);
    assert.equal(requests[1].options.signal, panel.signal);
    assert.equal(tooltip.signal.aborted, false);
    assert.equal(panel.signal.aborted, false);
    tooltip.abort();
    requests[1].resolve({ contents: { kind: "plaintext", value: "panel documentation" } });
    requests[0].resolve({ contents: { kind: "plaintext", value: "stale tooltip" } });

    assert.equal(await first, null);
    assert.equal((await second).contents.value, "panel documentation");
    assert.equal(panel.signal.aborted, false);
  });

  it("does not start requests when the caller already cancelled", async () => {
    const session = sessionWith({ contents: "docs" });
    const request = mock.method(session, "request");
    const manager = managerWith(session);
    const lookup = mock.method(manager, "activeSessionsForEditor");
    const provider = new ContextHelpProvider(manager);
    const controller = new AbortController();
    controller.abort();

    assert.equal(
      await provider.getHelp(stubEditor, { row: 0, column: 1 }, { signal: controller.signal }),
      null,
    );
    assert.equal(lookup.mock.callCount(), 0);
    assert.equal(request.mock.callCount(), 0);
  });

  it("does not send a request cancelled while sessions were starting", async () => {
    const session = sessionWith({ contents: "docs" });
    const request = mock.method(session, "request");
    let resolveSessions;
    const manager = managerWith(session);
    manager.activeSessionsForEditor = () => new Promise((resolve) => (resolveSessions = resolve));
    const provider = new ContextHelpProvider(manager);
    const controller = new AbortController();
    const pending = provider.getHelp(
      stubEditor,
      { row: 0, column: 1 },
      {
        signal: controller.signal,
      },
    );

    controller.abort();
    resolveSessions([session]);
    assert.equal(await pending, null);
    assert.equal(request.mock.callCount(), 0);
  });

  it("drops a reply after the source editor was destroyed", async () => {
    let resolveRequest;
    const session = sessionWith(null);
    session.request = () => new Promise((resolve) => (resolveRequest = resolve));
    const provider = new ContextHelpProvider(managerWith(session));
    let destroyed = false;
    const editor = { ...stubEditor, isDestroyed: () => destroyed };
    const pending = provider.getHelp(editor, { row: 0, column: 1 });
    await Promise.resolve();

    destroyed = true;
    resolveRequest({ contents: "stale documentation" });
    assert.equal(await pending, null);
  });
});

describe("SignatureProvider", () => {
  it("cancels before and during session discovery without sending signature help", async () => {
    const session = sessionWith(null);
    const request = mock.method(session, "request");
    const manager = managerWith(session);
    const discovery = Promise.withResolvers();
    const lookup = mock.method(manager, "activeSessionForFeature", () => discovery.promise);
    const provider = new SignatureProvider(manager);
    const point = { row: 0, column: 4 };
    const controller = new AbortController();
    const options = { signal: controller.signal };
    const pending = provider.getSignature(stubEditor, point, undefined, options);
    assert.ok(lookup.mock.calls[0].arguments[3].signal === options.signal);
    controller.abort();
    discovery.resolve(session);
    assert.equal(await pending, null);
    assert.equal(await provider.getSignature(stubEditor, point, undefined, options), null);
    assert.equal(lookup.mock.callCount(), 1);
    assert.equal(request.mock.callCount(), 0);
  });

  it("forwards cancellation separately from the LSP context and drops only the retired reply", async () => {
    const session = sessionWith(null);
    const requests = [];
    session.request = (method, params, options) => {
      const reply = Promise.withResolvers();
      requests.push({ method, params, options, reply });
      return reply.promise;
    };
    const provider = new SignatureProvider(managerWith(session));
    const context = { triggerKind: 2, triggerCharacter: "(", isRetrigger: false };
    const lookup = (signal) =>
      provider.getSignature(stubEditor, { row: 0, column: 4 }, context, { signal });
    const old = new AbortController();
    const next = new AbortController();
    const first = lookup(old.signal);
    const second = lookup(next.signal);
    await Promise.resolve();
    assert.equal(requests.length, 2);
    assert.ok(requests[0].options.signal === old.signal);
    assert.ok(requests[1].options.signal === next.signal);
    assert.deepEqual(requests[0].params.context, context);
    assert.ok(!("signal" in requests[0].params) && !("signal" in requests[0].params.context));
    old.abort();
    assert.equal(requests[1].options.signal.aborted, false);
    const current = { signatures: [{ label: "current()" }] };
    requests[1].reply.resolve(current);
    requests[0].reply.resolve({ signatures: [{ label: "obsolete()" }] });
    assert.equal(await first, null);
    assert.equal(await second, current);
  });

  it("collects trigger characters from running sessions", () => {
    const session = sessionWith(null, {
      signatureHelpProvider: { triggerCharacters: ["(", ","], retriggerCharacters: [")"] },
    });
    const provider = new SignatureProvider(managerWith(session));
    assert.deepEqual([...provider.triggerCharacters], ["(", ","]);
    assert.deepEqual([...provider.retriggerCharacters], [")"]);
  });
  it("returns the raw SignatureHelp result with a default context", async () => {
    const help = { signatures: [{ label: "fn(a)" }], activeSignature: 0, activeParameter: 0 };
    const session = sessionWith(help);
    const requests = [];
    session.request = async (method, params) => {
      requests.push({ method, params });
      return help;
    };
    const provider = new SignatureProvider(managerWith(session));
    const result = await provider.getSignature(stubEditor, { row: 0, column: 4 });
    assert.equal(result, help);
    assert.equal(requests[0].method, "textDocument/signatureHelp");
    assert.deepEqual(requests[0].params.context, { triggerKind: 1, isRetrigger: false });
  });
});
