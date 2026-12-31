const { describe, beforeEach, afterEach, it, mock } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const os = require("os");
const {
  makeManager,
  makeSession: makeProviderSession,
} = require("../../spec/helpers/refreshing-provider");
const SemanticTokensProvider = require("../../lib/providers/semantic-tokens-provider");
const LanguageServerManager = require("../../lib/language-server-manager");

const LEGEND = {
  tokenTypes: ["keyword", "variable", "string"],
  tokenModifiers: ["declaration", "deprecated"],
};

const makeSession = (respond, options = { legend: LEGEND, full: { delta: true }, range: true }) =>
  makeProviderSession(respond, { semanticTokensProvider: options });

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
    const session = makeSession(() => ({ data: [0, 0, 5, 0, 0], resultId: "fresh" }));
    const previous = session.holdNextRequest();
    provider = new SemanticTokensProvider(makeManager(session));
    const pending = provider.semanticTokens(editor);
    await previous.sent;
    const grammar = editor.getGrammar();
    editor.setGrammar(lumine.grammars.nullGrammar);
    editor.setGrammar(grammar);
    assert.equal((await provider.semanticTokens(editor)).length, 1);
    previous.resolve({ data: [0, 0, 5, 2, 0], resultId: "obsolete" });
    assert.equal(await pending, null);
    await provider.semanticTokens(editor);
    assert.equal(session.requests.at(-1).params.previousResultId, "fresh");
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

  it("keeps the previous paint on an unusable delta and recovers with a full request", async () => {
    const data = [0, 0, 1, 0, 0];
    const session = makeSession((method) =>
      method.endsWith("/delta")
        ? { resultId: "broken", edits: [{ start: 5, deleteCount: 1 }] }
        : { data, resultId: "base" },
    );
    provider = new SemanticTokensProvider(makeManager(session));
    const initial = await provider.semanticTokens(editor);
    await assert.rejects(provider.semanticTokens(editor), RangeError);
    assert.deepEqual(await provider.semanticTokens(editor), initial);
    assert.equal(session.requests.at(-1).method, "textDocument/semanticTokens/full");
  });

  it("filters projected tokens without losing relative offsets or publishing stale colors", async () => {
    const session = makeSession(() => ({
      resultId: "base",
      data: [1, 5, 2, 0, 0, 0, 4, 2, 1, 1, 0, 3, 5, 2, 2],
    }));
    let active = false;
    session.responseProjection = () => ({
      isCurrent: () => active,
      fromServerRange: ([[row, column], [, end]]) =>
        column === 5
          ? null
          : {
              start: { row: row + 2, column: column - 1 },
              end: { row: row + 2, column: end - 1 },
            },
      ownsRange: (range) => range.start.column !== 8,
    });
    provider = new SemanticTokensProvider(makeManager(session));
    await assert.rejects(provider.semanticTokens(editor), { code: "PROJECTION_STALE" });
    assert.equal(provider.caches.has(editor), false);
    active = true;
    const expected = [{ row: 3, column: 11, length: 5, type: "string", modifiers: ["deprecated"] }];
    assert.deepEqual(await provider.semanticTokens(editor), expected);
    assert.deepEqual(await provider.semanticTokensInRange(editor, [0, 1]), expected);
    active = false;
    await assert.rejects(provider.semanticTokensInRange(editor, [0, 1]), {
      code: "PROJECTION_STALE",
    });
  });

  it("applies a single delta without mutating its base or spreading a large insertion", () => {
    provider = new SemanticTokensProvider(makeManager(null));
    const source = Object.freeze([1, 2, 3, 4, 5]);
    for (const edit of [
      { start: 0, deleteCount: 2 },
      { start: 1, deleteCount: 2, data: [7] },
      { start: source.length, deleteCount: 0, data: [8, 9] },
      { start: 2, deleteCount: 1, data: new Array(200000).fill(7) },
    ]) {
      const expected = source
        .slice(0, edit.start)
        .concat(edit.data ?? [], source.slice(edit.start + edit.deleteCount));
      assert.deepEqual(provider.applyEdits(source, [edit]), expected);
    }
  });

  it("keeps relative positions across turns even when entire batches are hidden", async () => {
    const data = [];
    for (let i = 0; i < 18000; i++) data.push(i === 9000 ? 2 : 0, 1, 1, 1, 2);
    const session = makeSession(() => ({ data, resultId: "full" }));
    let turns = 0;
    session.responseProjection = () => ({
      isCurrent: () => true,
      fromServerRange: ([[row, column]]) => {
        if (row === 0 && column === 1) require("node:timers").setImmediate(() => turns++);
        if (column < 9000) return null;
        return { start: { row, column }, end: { row, column: column + 1 } };
      },
    });
    provider = new SemanticTokensProvider(makeManager(session));
    const expected = [0, 2].map((row) => ({
      row,
      column: 9000,
      length: 1,
      type: "variable",
      modifiers: ["deprecated"],
    }));
    assert.deepEqual(await provider.semanticTokens(editor), expected);
    assert.equal(turns, 1);
    assert.equal(provider.caches.get(editor).resultId, "full");
    assert.deepEqual(await provider.semanticTokensInRange(editor, [0, 2]), expected);
    assert.equal(turns, 2);
    assert.equal(provider.caches.has(editor), false);
  });

  it("retires projected full and range work before decoding the rest of the response", async () => {
    const data = Array.from({ length: 20000 }, () => [0, 1, 1, 0, 0]).flat();
    const session = makeSession(() => ({ data, resultId: "interrupted" }));
    const controller = new AbortController();
    let mapped = 0;
    let valid = true;
    let interrupt = () => controller.abort();
    session.responseProjection = () => ({
      isCurrent: () => valid,
      fromServerRange: () => {
        if (++mapped === 1) require("node:timers").setImmediate(interrupt);
        return null;
      },
    });
    provider = new SemanticTokensProvider(makeManager(session));
    assert.equal(await provider.semanticTokens(editor, { signal: controller.signal }), null);
    assert.ok(mapped > 0 && mapped < 20000);
    assert.equal(provider.caches.has(editor), false);

    mapped = 0;
    interrupt = () => {
      valid = false;
    };
    await assert.rejects(provider.semanticTokensInRange(editor, [0, 1]), {
      code: "PROJECTION_STALE",
    });
    assert.ok(mapped > 0 && mapped < 20000);
    assert.equal(provider.caches.has(editor), false);
  });

  it("decodes complete records only and keeps modifier arrays independent", () => {
    provider = new SemanticTokensProvider(makeManager(null));
    const tokens = provider.decode([0, 0, 1, 0, 0, 0, 1, 1, 0, 0, 1, 0, 3, 1, 3, 0, 1], LEGEND);
    assert.equal(tokens.length, 3);
    assert.notEqual(tokens[0].modifiers, tokens[1].modifiers);
    assert.deepEqual(tokens[2], {
      row: 1,
      column: 0,
      length: 3,
      type: "variable",
      modifiers: ["declaration", "deprecated"],
    });
  });

  it("does not repeat modifiers when the legend exceeds the width of the bitset", () => {
    provider = new SemanticTokensProvider(makeManager(null));
    const tokenModifiers = Array.from({ length: 64 }, (_, i) => `modifier${i}`);
    const [token] = provider.decode([0, 0, 1, 0, 0x40000001], { ...LEGEND, tokenModifiers });
    assert.deepEqual(token.modifiers, ["modifier0", "modifier30"]);
  });

  it("can choose range before requesting full tokens and forwards its abort signal", async () => {
    const session = makeSession();
    const reply = session.holdNextRequest();
    provider = new SemanticTokensProvider(makeManager(session));
    const controller = new AbortController();
    assert.equal(await provider.semanticTokens(editor, { preferRange: true }), null);
    assert.deepEqual(session.requests, []);
    const pending = provider.semanticTokensInRange(editor, [0, 1], { signal: controller.signal });
    const sent = await reply.sent;
    assert.equal(sent.method, "textDocument/semanticTokens/range");
    assert.equal(sent.options.signal, controller.signal);
    controller.abort();
    reply.resolve({ data: [0, 0, 5, 0, 0] });
    assert.equal(await pending, null);
  });

  it("requests another full result when the previous response has no result id", async () => {
    const session = makeSession(() => ({ data: [0, 0, 5, 0, 0] }));
    provider = new SemanticTokensProvider(makeManager(session));

    await provider.semanticTokens(editor);
    assert.equal(provider.caches.has(editor), false);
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
    assert.equal(provider.caches.has(editor), false);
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
    const session = makeSession(() => ({ data: [] }));
    const pending = session.holdNextRequest();
    provider = new SemanticTokensProvider(makeManager(session));

    const full = provider.semanticTokens(editor);
    await pending.sent;
    await provider.semanticTokensInRange(editor, [0, 1]);
    pending.resolve({ data: [0, 0, 5, 0, 0], resultId: "old-full" });
    await full;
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
    const session = makeSession(() => ({ edits: [], resultId: "next" }));
    provider = new SemanticTokensProvider(makeManager(session));

    const first = session.holdNextRequest();
    const old = provider.semanticTokens(editor);
    await first.sent;
    const second = session.holdNextRequest();
    const fresh = provider.semanticTokens(editor);
    await second.sent;
    second.resolve({ data: [0, 0, 5, 0, 0], resultId: "fresh" });
    await fresh;
    first.resolve({ data: [0, 0, 5, 1, 0], resultId: "old" });
    await old;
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

  it("expires only the refreshing session's pending results and delta bases", async () => {
    const other = await lumine.workspace.open(path.join(os.tmpdir(), "semantic-tokens-other.js"));
    const first = makeSession(() => ({ data: [], resultId: "first" }));
    const second = makeSession(() => ({ data: [], resultId: "second" }));
    first.documents = new Map([["first", { editor }]]);
    second.documents = new Map([["second", { editor: other }]]);
    const manager = new LanguageServerManager();
    mock.method(manager, "activeSessionForFeature", async (item) =>
      item === editor ? first : second,
    );
    provider = new SemanticTokensProvider(manager);
    try {
      await Promise.all([provider.semanticTokens(editor), provider.semanticTokens(other)]);
      const a = first.holdNextRequest();
      const b = second.holdNextRequest();
      const pendingA = provider.semanticTokens(editor);
      const pendingB = provider.semanticTokens(other);
      assert.equal((await a.sent).params.previousResultId, "first");
      assert.equal((await b.sent).params.previousResultId, "second");

      const invalidated = [];
      provider.onDidInvalidate(({ editor }) => invalidated.push(editor));
      manager.requestRefresh(first, "semanticTokens");
      assert.deepEqual(invalidated, [editor]);
      a.resolve({ edits: [], resultId: "stale" });
      b.resolve({ edits: [], resultId: "retained" });
      assert.equal(await pendingA, null);
      assert.deepEqual(await pendingB, []);
      await Promise.all([provider.semanticTokens(editor), provider.semanticTokens(other)]);
      assert.equal(first.requests.at(-1).method, "textDocument/semanticTokens/full");
      assert.equal(second.requests.at(-1).method, "textDocument/semanticTokens/full/delta");
      assert.equal(second.requests.at(-1).params.previousResultId, "retained");
    } finally {
      await manager.deactivate();
    }
  });

  it("invalidates all split views after a session loses its route", async () => {
    const split = editor.copy();
    const session = makeSession();
    session.documents = new Map([["shared", { editor, editors: new Map([[editor], [split]]) }]]);
    const manager = new LanguageServerManager();
    provider = new SemanticTokensProvider(manager);
    try {
      const routes = mock.method(manager, "sessionsForEditor");
      const invalidated = [];
      provider.onDidInvalidate(({ editor }) => invalidated.push(editor));
      manager.requestRefresh(session, "semanticTokens");
      assert.equal(invalidated.length, 2);
      assert.ok(invalidated[0] === editor && invalidated[1] === split, "Both views should refresh");
      assert.ok(
        !routes.mock.calls.some(({ arguments: [item] }) => item === editor),
        "Already attached",
      );
      session.documents.clear();
      manager.requestRefresh(session, "semanticTokens");
      assert.equal(invalidated.length, 2);
      assert.ok(
        routes.mock.calls.some(({ arguments: [item] }) => item === editor),
        "Check new routes",
      );
    } finally {
      split.destroy();
      await manager.deactivate();
    }
  });

  it("does not father a delta from a result the server declared void", async () => {
    const session = makeSession(() => ({ data: [0, 0, 5, 0, 0], resultId: "r1" }));
    const manager = makeManager(session);
    provider = new SemanticTokensProvider(manager);

    await provider.semanticTokens(editor);
    manager.requestRefresh(session, "semanticTokens");
    await provider.semanticTokens(editor);

    assert.deepEqual(
      session.requests.map(({ method }) => method),
      ["textDocument/semanticTokens/full", "textDocument/semanticTokens/full"],
    );
  });

  it("never uses an aborted full reply as the next delta base", async () => {
    const session = makeSession(() => ({ data: [], resultId: "fresh" }));
    const reply = session.holdNextRequest();
    provider = new SemanticTokensProvider(makeManager(session));
    const controller = new AbortController();
    const full = provider.semanticTokens(editor, { signal: controller.signal });
    const sent = await reply.sent;
    assert.equal(sent.options.signal, controller.signal);
    controller.abort();
    reply.resolve({ data: [0, 0, 5, 0, 0], resultId: "aborted" });
    assert.equal(await full, null);
    await provider.semanticTokens(editor);
    assert.deepEqual(
      session.requests.map(({ method }) => method),
      ["textDocument/semanticTokens/full", "textDocument/semanticTokens/full"],
    );
  });

  it("discards a pending response when the server unregisters semantic tokens", async () => {
    const session = makeSession(() => ({ data: [], resultId: "fresh" }));
    const manager = makeManager(session);
    provider = new SemanticTokensProvider(manager);
    const reply = session.holdNextRequest();
    const pending = provider.semanticTokens(editor);
    await reply.sent;
    const options = session.capabilities.semanticTokensProvider;
    delete session.capabilities.semanticTokensProvider;
    manager.changeCapabilities(session);
    reply.resolve({ data: [0, 0, 5, 0, 0], resultId: "retired" });
    assert.equal(await pending, null);
    assert.equal(await provider.semanticTokens(editor), null);
    assert.equal(session.requests.length, 1);

    session.capabilities.semanticTokensProvider = options;
    manager.changeCapabilities(session);
    assert.deepEqual(await provider.semanticTokens(editor), []);
    assert.equal(session.requests[1].method, "textDocument/semanticTokens/full");
  });

  it("does not cache a response that was pending when the server requested a refresh", async () => {
    const session = makeSession(() => ({ data: [], resultId: "fresh" }));
    const pending = session.holdNextRequest();
    const manager = makeManager(session);
    provider = new SemanticTokensProvider(manager);

    const full = provider.semanticTokens(editor);
    await pending.sent;
    manager.requestRefresh(session, "semanticTokens");
    pending.resolve({ data: [0, 0, 5, 0, 0], resultId: "old" });
    assert.equal(await full, null);
    await provider.semanticTokens(editor);

    assert.deepEqual(
      session.requests.map(({ method }) => method),
      ["textDocument/semanticTokens/full", "textDocument/semanticTokens/full"],
    );
  });

  it("declines a pending range answer after the server invalidates its tokens", async () => {
    const session = makeSession();
    const pending = session.holdNextRequest();
    const manager = makeManager(session);
    provider = new SemanticTokensProvider(manager);

    const range = provider.semanticTokensInRange(editor, [0, 1]);
    await pending.sent;
    manager.requestRefresh(session, "semanticTokens");
    pending.resolve({ data: [0, 0, 5, 0, 0] });
    assert.equal(await range, null);
  });

  for (const mode of ["full", "range"]) {
    it(`expires an invalidated ${mode} request while session lookup is pending`, async () => {
      const pending = Promise.withResolvers();
      const session = makeSession(() => ({ data: [0, 0, 5, 0, 0], resultId: "outdated" }));
      const manager = makeManager(session);
      const lookup = mock.method(manager, "activeSessionForFeature", () => pending.promise);
      provider = new SemanticTokensProvider(manager);

      const request =
        mode === "full"
          ? provider.semanticTokens(editor)
          : provider.semanticTokensInRange(editor, [0, 1]);
      assert.equal(lookup.mock.callCount(), 1);
      manager.requestRefresh(session, "semanticTokens");
      pending.resolve(session);
      assert.equal(await request, null);
      assert.deepEqual(session.requests, []);
    });
  }

  it("invalidates when the server asks for a refresh and when a session starts", () => {
    const manager = makeManager(makeSession(() => ({ data: [] })));
    provider = new SemanticTokensProvider(manager);
    const invalidated = mock.fn();
    const subscription = provider.onDidInvalidate(invalidated);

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
    manager.changeCapabilities({});
    assert.equal(invalidated.mock.callCount(), 4);
    subscription.dispose();
    manager.changeSession({}, "stopped");
    assert.equal(invalidated.mock.callCount(), 4);
  });
});
