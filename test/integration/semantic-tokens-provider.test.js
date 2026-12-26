const { describe, beforeEach, afterEach, it, mock } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const os = require("os");
const { Emitter } = require("lumine");
const SemanticTokensProvider = require("../../lib/semantic-tokens-provider");

const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

const deferred = () => {
  let resolve;
  const promise = new Promise((done) => (resolve = done));
  return { promise, resolve };
};

const LEGEND = {
  tokenTypes: ["keyword", "variable", "string"],
  tokenModifiers: ["declaration", "deprecated"],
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
    registerCapabilities: (target) => emitter.emit("capabilities", { session: target }),
  };
};

const makeSession = (
  respond,
  options = { legend: LEGEND, full: { delta: true }, range: true },
) => ({
  state: "running",
  capabilities: {},
  supports: () => true,
  capabilityOptions: (method) => (method === "textDocument/semanticTokens" ? options : undefined),
  requests: [],
  request(method, params, options) {
    this.requests.push({ method, params, options });
    return Promise.resolve(respond(method, params, options));
  },
});

describe("SemanticTokensProvider", () => {
  let editor, provider;

  beforeEach(async () => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;
    editor = await lumine.workspace.open(
      path.join(os.tmpdir(), "semantic-tokens-provider-example.js"),
    );
    editor.setText("const sum = add(first, second);\nlet x = 5;\n");
  });

  afterEach(() => provider?.dispose());

  it("advertises the semantic token client capabilities to every session", () => {
    const manager = makeManager(null);
    provider = new SemanticTokensProvider(manager);
    const [fragment] = manager.fragments;
    const advertised = fragment.textDocument.semanticTokens;
    assert.deepEqual(advertised.requests, { full: { delta: true }, range: true });
    assert.deepEqual(advertised.formats, ["relative"]);
    assert.equal(advertised.augmentsSyntaxTokens, true);
    // The standard names, so a server knows which of its classifications this
    // client can name back.
    assert.ok(advertised.tokenTypes.includes("enumMember"));
    assert.equal(advertised.tokenTypes.length, 23);
    assert.ok(advertised.tokenModifiers.includes("defaultLibrary"));
    assert.equal(advertised.tokenModifiers.length, 10);
    assert.deepEqual(fragment.workspace, { semanticTokens: { refreshSupport: true } });
    assert.deepEqual(provider.grammarScopes, ["source.js"]);
    assert.equal(provider.priority, 2);
  });
  it("clips viewport ranges to the real UTF-16 EOF including a trailing empty row", async () => {
    editor.setText("first\n😀end");
    const session = makeSession(() => ({ data: [] }));
    provider = new SemanticTokensProvider(makeManager(session));
    await provider.semanticTokensInRange(editor, [0, editor.getLastBufferRow()]);
    assert.deepEqual(session.requests[0].params.range, {
      start: { line: 0, character: 0 },
      end: { line: 1, character: 5 },
    });
    editor.setText("first\n");
    await provider.semanticTokensInRange(editor, [0, editor.getLastBufferRow()]);
    assert.deepEqual(session.requests[1].params.range.end, { line: 1, character: 0 });
    await provider.semanticTokensInRange(editor, [4, 9]);
    assert.deepEqual(session.requests[2].params.range, {
      start: { line: 1, character: 0 },
      end: { line: 1, character: 0 },
    });
  });

  it("decodes the packed array into absolute tokens named by the legend", async () => {
    // Two tokens on row 0 and one on row 1, relative-encoded.
    const data = [0, 0, 5, 0, 0, 0, 6, 3, 1, 2, 1, 4, 1, 2, 0];
    const session = makeSession((method) =>
      method === "textDocument/semanticTokens/full" ? { data, resultId: "r1" } : null,
    );
    provider = new SemanticTokensProvider(makeManager(session));

    assert.deepEqual(await provider.semanticTokens(editor), [
      { row: 0, column: 0, length: 5, type: "keyword", modifiers: [] },
      { row: 0, column: 6, length: 3, type: "variable", modifiers: ["deprecated"] },
      { row: 1, column: 4, length: 1, type: "string", modifiers: [] },
    ]);
    assert.ok(
      session.requests[0].params.textDocument.uri.includes("semantic-tokens-provider-example.js"),
    );
  });

  it("drops its document delta base when None closes the document", async () => {
    const session = makeSession(() => ({ data: [0, 0, 5, 0, 0], resultId: "previous" }));
    provider = new SemanticTokensProvider(makeManager(session));
    await provider.semanticTokens(editor);
    const grammar = editor.getGrammar();
    editor.setGrammar(lumine.grammars.nullGrammar);
    assert.equal(provider.caches.has(editor), false);
    editor.setGrammar(grammar);
    await provider.semanticTokens(editor);
    assert.deepEqual(
      session.requests.map(({ method }) => method),
      ["textDocument/semanticTokens/full", "textDocument/semanticTokens/full"],
    );
  });

  it("keeps the resumed request current when a consumer observes grammar changes first", async () => {
    const resumed = [];
    const subscription = editor.onDidChangeGrammar(() => {
      if (editor.getGrammar() !== lumine.grammars.nullGrammar)
        resumed.push(provider.semanticTokens(editor));
    });
    try {
      const session = makeSession(() => ({ data: [0, 0, 5, 0, 0], resultId: "result" }));
      provider = new SemanticTokensProvider(makeManager(session));
      await provider.semanticTokens(editor);
      const grammar = editor.getGrammar();
      editor.setGrammar(lumine.grammars.nullGrammar);
      editor.setGrammar(grammar);
      assert.equal((await resumed[0])?.length, 1);
    } finally {
      subscription.dispose();
    }
  });

  it("rejects an old classification when restore completes before the old RPC", async () => {
    const previous = deferred();
    let first = true;
    const session = makeSession(() => {
      if (first) {
        first = false;
        return previous.promise;
      }
      return { data: [0, 0, 5, 0, 0], resultId: "fresh" };
    });
    provider = new SemanticTokensProvider(makeManager(session));
    const pending = provider.semanticTokens(editor);
    await flush();
    const grammar = editor.getGrammar();
    editor.setGrammar(lumine.grammars.nullGrammar);
    editor.setGrammar(grammar);
    assert.equal((await provider.semanticTokens(editor)).length, 1);
    previous.resolve({ data: [0, 0, 5, 2, 0], resultId: "obsolete" });
    assert.equal(await pending, null);
  });

  it("leaves a type the legend does not name unclassified", async () => {
    const session = makeSession((method) =>
      method === "textDocument/semanticTokens/full" ? { data: [0, 0, 5, 9, 0] } : null,
    );
    provider = new SemanticTokensProvider(makeManager(session));

    const [token] = await provider.semanticTokens(editor);
    assert.equal(token.type, null);
  });

  it("asks for a delta against the previous result and applies the edits", async () => {
    let answer = { data: [0, 0, 5, 0, 0], resultId: "r1" };
    const session = makeSession((method) => {
      if (method === "textDocument/semanticTokens/full") return answer;
      if (method === "textDocument/semanticTokens/full/delta") return answer;
      return null;
    });
    provider = new SemanticTokensProvider(makeManager(session));

    await provider.semanticTokens(editor);
    // The type index changes from keyword to string, as one edit.
    answer = { resultId: "r2", edits: [{ start: 3, deleteCount: 1, data: [2] }] };
    const tokens = await provider.semanticTokens(editor);

    const delta = session.requests.find(
      ({ method }) => method === "textDocument/semanticTokens/full/delta",
    );
    assert.equal(delta.params.previousResultId, "r1");
    assert.deepEqual(tokens, [{ row: 0, column: 0, length: 5, type: "string", modifiers: [] }]);
  });

  it("applies unsorted insertions and removals against the original delta base", () => {
    provider = new SemanticTokensProvider(makeManager(null));
    const data = [1, 2, 3, 4, 5, 6, 7];
    assert.deepEqual(
      provider.applyEdits(data, [
        { start: 6, deleteCount: 1 },
        { start: 1, deleteCount: 2, data: [8] },
        { start: 4, deleteCount: 0, data: [9, 10] },
      ]),
      [1, 8, 4, 9, 10, 5, 6],
    );
    assert.deepEqual(data, [1, 2, 3, 4, 5, 6, 7]);
  });

  it("can choose range before requesting full tokens and forwards its abort signal", async () => {
    const reply = deferred();
    const session = makeSession(() => reply.promise);
    provider = new SemanticTokensProvider(makeManager(session));
    const controller = new AbortController();
    assert.equal(await provider.semanticTokens(editor, { preferRange: true }), null);
    assert.deepEqual(session.requests, []);
    const pending = provider.semanticTokensInRange(editor, [0, 1], { signal: controller.signal });
    await flush();
    assert.equal(session.requests[0].method, "textDocument/semanticTokens/range");
    assert.equal(session.requests[0].options.signal, controller.signal);
    controller.abort();
    reply.resolve({ data: [0, 0, 5, 0, 0] });
    assert.equal(await pending, null);
  });

  it("requests another full result when the previous response has no result id", async () => {
    const session = makeSession(() => ({ data: [0, 0, 5, 0, 0] }));
    provider = new SemanticTokensProvider(makeManager(session));

    await provider.semanticTokens(editor);
    await provider.semanticTokens(editor);

    assert.deepEqual(
      session.requests.map(({ method }) => method),
      ["textDocument/semanticTokens/full", "textDocument/semanticTokens/full"],
    );
  });

  it("requests a full result after the editor's document URI changes", async () => {
    const session = makeSession(() => ({ data: [0, 0, 5, 0, 0], resultId: "r1" }));
    provider = new SemanticTokensProvider(makeManager(session));

    await provider.semanticTokens(editor);
    editor.getBuffer().setPath(path.join(os.tmpdir(), "semantic-tokens-provider-renamed.js"));
    await provider.semanticTokens(editor);
    await provider.semanticTokens(editor);

    // A delta result id belongs to one document, even when Save As keeps the
    // same editor and language-server session.
    assert.deepEqual(
      session.requests.map(({ method }) => method),
      [
        "textDocument/semanticTokens/full",
        "textDocument/semanticTokens/full",
        "textDocument/semanticTokens/full/delta",
      ],
    );
    assert.notEqual(
      session.requests[1].params.textDocument.uri,
      session.requests[0].params.textDocument.uri,
    );
    assert.equal(
      session.requests[2].params.textDocument.uri,
      session.requests[1].params.textDocument.uri,
    );
  });

  it("sends a plain full request when the server offers no delta", async () => {
    const session = makeSession(
      (method) =>
        method === "textDocument/semanticTokens/full"
          ? { data: [0, 0, 5, 0, 0], resultId: "r1" }
          : null,
      { legend: LEGEND, full: true, range: true },
    );
    provider = new SemanticTokensProvider(makeManager(session));

    await provider.semanticTokens(editor);
    await provider.semanticTokens(editor);
    assert.equal(
      session.requests.every(({ method }) => method === "textDocument/semanticTokens/full"),
      true,
    );
  });

  it("asks for a valid EOF range when the viewport lies beyond the document", async () => {
    const session = makeSession((method) =>
      method === "textDocument/semanticTokens/range" ? { data: [0, 0, 5, 0, 0] } : null,
    );
    provider = new SemanticTokensProvider(makeManager(session));

    const tokens = await provider.semanticTokensInRange(editor, [4, 9]);
    assert.deepEqual(session.requests[0].params.range, {
      start: { line: 2, character: 0 },
      end: { line: 2, character: 0 },
    });
    assert.deepEqual(tokens, [{ row: 0, column: 0, length: 5, type: "keyword", modifiers: [] }]);
  });

  // A range request means the consumer gave up on whole-document rendering for
  // that editor, so the result a delta would be computed against is worthless.
  it("drops the delta cache once a range is asked for", async () => {
    const session = makeSession((method) => {
      if (method === "textDocument/semanticTokens/full")
        return { data: [0, 0, 5, 0, 0], resultId: "r1" };
      if (method === "textDocument/semanticTokens/range") return { data: [] };
      return null;
    });
    provider = new SemanticTokensProvider(makeManager(session));

    await provider.semanticTokens(editor);
    await provider.semanticTokensInRange(editor, [0, 1]);
    await provider.semanticTokens(editor);

    assert.deepEqual(
      session.requests.map(({ method }) => method),
      [
        "textDocument/semanticTokens/full",
        "textDocument/semanticTokens/range",
        "textDocument/semanticTokens/full",
      ],
    );
  });

  it("does not restore a delta cache from a full request overtaken by a range", async () => {
    const pending = deferred();
    let fullAnswer = pending.promise;
    const session = makeSession((method) =>
      method === "textDocument/semanticTokens/range" ? { data: [] } : fullAnswer,
    );
    provider = new SemanticTokensProvider(makeManager(session));

    const full = provider.semanticTokens(editor);
    await flush();
    await provider.semanticTokensInRange(editor, [0, 1]);
    pending.resolve({ data: [0, 0, 5, 0, 0], resultId: "old-full" });
    await full;
    fullAnswer = { data: [] };
    await provider.semanticTokens(editor);

    assert.deepEqual(
      session.requests.map(({ method }) => method),
      [
        "textDocument/semanticTokens/full",
        "textDocument/semanticTokens/range",
        "textDocument/semanticTokens/full",
      ],
    );
  });

  it("keeps the newest delta base when full requests finish in reverse order", async () => {
    const first = deferred();
    const second = deferred();
    let answer = first.promise;
    const session = makeSession(() => answer);
    provider = new SemanticTokensProvider(makeManager(session));

    const old = provider.semanticTokens(editor);
    await flush();
    answer = second.promise;
    const fresh = provider.semanticTokens(editor);
    await flush();
    second.resolve({ data: [0, 0, 5, 0, 0], resultId: "fresh" });
    await fresh;
    first.resolve({ data: [0, 0, 5, 1, 0], resultId: "old" });
    await old;
    answer = { edits: [], resultId: "next" };
    await provider.semanticTokens(editor);

    assert.equal(session.requests[2].method, "textDocument/semanticTokens/full/delta");
    assert.equal(session.requests[2].params.previousResultId, "fresh");
  });

  it("declines a mode the server does not serve, and an editor with no session", async () => {
    const fullOnly = makeSession(() => ({ data: [] }), { legend: LEGEND, full: true });
    provider = new SemanticTokensProvider(makeManager(fullOnly));
    assert.equal(await provider.semanticTokensInRange(editor, [0, 1]), null);
    // Nothing reached the wire: the capability said so before the request.
    assert.equal(fullOnly.requests.length, 0);
    provider.dispose();

    const rangeOnly = makeSession(() => ({ data: [] }), { legend: LEGEND, range: true });
    provider = new SemanticTokensProvider(makeManager(rangeOnly));
    assert.equal(await provider.semanticTokens(editor), null);
    provider.dispose();

    // A server that registered no legend can name nothing, so there is nothing
    // to serve however it answers.
    const legendless = makeSession(() => ({ data: [] }), { full: true, range: true });
    provider = new SemanticTokensProvider(makeManager(legendless));
    assert.equal(await provider.semanticTokens(editor), null);
    provider.dispose();

    provider = new SemanticTokensProvider(makeManager(null));
    assert.equal(await provider.semanticTokens(editor), null);
  });

  // The renderer reads a rejection as "keep what is on screen", which a caught
  // error would turn into "this file has no tokens".
  it("lets a failed request reject rather than reporting an empty answer", async () => {
    const session = makeSession(() => {
      throw new Error("ContentModified");
    });
    provider = new SemanticTokensProvider(makeManager(session));

    await assert.rejects(provider.semanticTokens(editor), { message: "ContentModified" });
  });

  it("does not father a delta from a result the server declared void", async () => {
    const session = makeSession(() => ({ data: [0, 0, 5, 0, 0], resultId: "r1" }));
    const manager = makeManager(session);
    provider = new SemanticTokensProvider(manager);

    await provider.semanticTokens(editor);
    manager.requestRefresh({}, "semanticTokens");
    await provider.semanticTokens(editor);

    assert.deepEqual(
      session.requests.map(({ method }) => method),
      ["textDocument/semanticTokens/full", "textDocument/semanticTokens/full"],
    );
  });

  it("does not cache a response that was pending when the server requested a refresh", async () => {
    const pending = deferred();
    let answer = pending.promise;
    const session = makeSession(() => answer);
    const manager = makeManager(session);
    provider = new SemanticTokensProvider(manager);

    const full = provider.semanticTokens(editor);
    await flush();
    manager.requestRefresh(session, "semanticTokens");
    pending.resolve({ data: [0, 0, 5, 0, 0], resultId: "old" });
    assert.equal(await full, null);
    answer = { data: [], resultId: "fresh" };
    await provider.semanticTokens(editor);

    assert.deepEqual(
      session.requests.map(({ method }) => method),
      ["textDocument/semanticTokens/full", "textDocument/semanticTokens/full"],
    );
  });

  it("declines a pending range answer after the server invalidates its tokens", async () => {
    const pending = deferred();
    const session = makeSession(() => pending.promise);
    const manager = makeManager(session);
    provider = new SemanticTokensProvider(manager);

    const range = provider.semanticTokensInRange(editor, [0, 1]);
    await flush();
    manager.requestRefresh(session, "semanticTokens");
    pending.resolve({ data: [0, 0, 5, 0, 0] });
    assert.equal(await range, null);
  });

  for (const mode of ["full", "range"]) {
    it(`expires an invalidated ${mode} request while session lookup is pending`, async () => {
      const pending = deferred();
      const session = makeSession(() => ({ data: [0, 0, 5, 0, 0], resultId: "outdated" }));
      const manager = makeManager(session);
      mock.method(manager, "activeSessionForFeature", () => pending.promise);
      provider = new SemanticTokensProvider(manager);

      const request =
        mode === "full"
          ? provider.semanticTokens(editor)
          : provider.semanticTokensInRange(editor, [0, 1]);
      manager.requestRefresh(session, "semanticTokens");
      pending.resolve(session);
      assert.equal(await request, null);
      assert.deepEqual(session.requests, []);
    });
  }

  it("invalidates when the server asks for a refresh and when a session starts", async () => {
    const manager = makeManager(makeSession(() => ({ data: [] })));
    provider = new SemanticTokensProvider(manager);
    const invalidated = mock.fn();
    provider.onDidInvalidate(invalidated);

    manager.requestRefresh({}, "inlayHint");
    assert.equal(invalidated.mock.callCount(), 0);

    manager.requestRefresh({}, "semanticTokens");
    assert.equal(invalidated.mock.callCount(), 1);

    manager.changeSession({}, "stopped");
    assert.equal(invalidated.mock.callCount(), 2);

    manager.changeSession({}, "running");
    assert.equal(invalidated.mock.callCount(), 3);

    // A capability registered after startup was absent when the consumer last
    // asked, so it concluded the server could not classify this file at all.
    manager.registerCapabilities({});
    assert.equal(invalidated.mock.callCount(), 4);
    await flush();
  });
});
