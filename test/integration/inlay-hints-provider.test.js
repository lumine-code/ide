const { describe, beforeEach, afterEach, it, mock } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const os = require("os");
const { Emitter } = require("lumine");
const InlayHintsProvider = require("../../lib/inlay-hints-provider");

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
    registerCapabilities: (target) => emitter.emit("capabilities", { session: target }),
  };
};

const makeSession = (respond) => ({
  state: "running",
  capabilities: {},
  supports: () => true,
  requests: [],
  request(method, params, options) {
    this.requests.push({ method, params, options });
    return Promise.resolve(respond(method, params, options));
  },
});

const lspHint = (row, character, label, extra = {}) => ({
  position: { line: row, character },
  label,
  ...extra,
});

describe("InlayHintsProvider", () => {
  let editor, provider;

  beforeEach(async () => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;
    editor = await lumine.workspace.open(path.join(os.tmpdir(), "inlay-hints-provider-example.js"));
    editor.setText("const sum = add(first, second);\n\nlet x = 5;\n");
  });

  afterEach(() => provider?.dispose());

  it("advertises the inlay hint client capabilities to every session", () => {
    const manager = makeManager(null);
    provider = new InlayHintsProvider(manager);
    assert.deepEqual(manager.fragments, [
      {
        textDocument: {
          inlayHint: { dynamicRegistration: true },
        },
        workspace: { inlayHint: { refreshSupport: true } },
      },
    ]);
    assert.deepEqual(provider.grammarScopes, ["source.js"]);
    assert.equal(provider.priority, 2);
  });

  it("forwards cancellation and discards an aborted reply", async () => {
    let respond;
    const reply = new Promise((resolve) => (respond = resolve));
    const session = makeSession(() => reply);
    provider = new InlayHintsProvider(makeManager(session));
    const controller = new AbortController();
    const pending = provider.inlayHints(editor, [0, 1], { signal: controller.signal });
    await flush();
    assert.equal(session.requests[0].options.signal, controller.signal);
    controller.abort();
    respond([lspHint(0, 0, "stale")]);
    assert.equal(await pending, null);
  });

  it("translates the server's hints into the contract shape", async () => {
    const session = makeSession((method) =>
      method === "textDocument/inlayHint"
        ? [
            lspHint(0, 11, ": number", { paddingLeft: true }),
            lspHint(2, 4, "x:", { kind: 2, tooltip: "ignored" }),
          ]
        : null,
    );
    provider = new InlayHintsProvider(makeManager(session));

    const hints = await provider.inlayHints(editor, [0, 2]);
    assert.deepEqual(hints, [
      { position: [0, 11], label: ": number", paddingLeft: true, paddingRight: false },
      { position: [2, 4], label: "x:", paddingLeft: false, paddingRight: false },
    ]);

    const [request] = session.requests;
    assert.equal(request.method, "textDocument/inlayHint");
    assert.ok(request.params.textDocument.uri.includes("inlay-hints-provider-example.js"));
  });

  it("clips an out-of-document row range to the actual EOF", async () => {
    const session = makeSession(() => []);
    provider = new InlayHintsProvider(makeManager(session));

    await provider.inlayHints(editor, [4, 9]);
    assert.deepEqual(session.requests[0].params.range, {
      start: { line: 3, character: 0 },
      end: { line: 3, character: 0 },
    });
  });
  it("preserves the final UTF-16 column when the requested viewport includes EOF", async () => {
    editor.setText("first\n😀end");
    const session = makeSession(() => []);
    provider = new InlayHintsProvider(makeManager(session));
    await provider.inlayHints(editor, [0, editor.getLastBufferRow()]);
    assert.deepEqual(session.requests[0].params.range, {
      start: { line: 0, character: 0 },
      end: { line: 1, character: 5 },
    });
    editor.setText("first\n");
    await provider.inlayHints(editor, [0, editor.getLastBufferRow()]);
    assert.deepEqual(session.requests[1].params.range.end, { line: 1, character: 0 });
  });

  it("joins the parts of a label a server splits, dropping what nothing renders", async () => {
    const session = makeSession((method) =>
      method === "textDocument/inlayHint"
        ? [
            lspHint(0, 11, [
              { value: ": " },
              { value: "number", tooltip: "the inferred type", command: { title: "go" } },
            ]),
          ]
        : null,
    );
    provider = new InlayHintsProvider(makeManager(session));

    const [hint] = await provider.inlayHints(editor, [0, 2]);
    assert.equal(hint.label, ": number");
  });

  it("drops a hint with no position and one whose label is empty", async () => {
    const session = makeSession((method) =>
      method === "textDocument/inlayHint"
        ? [lspHint(0, 11, ""), { label: "nowhere" }, lspHint(2, 4, "x:")]
        : null,
    );
    provider = new InlayHintsProvider(makeManager(session));

    const hints = await provider.inlayHints(editor, [0, 2]);
    assert.deepEqual(
      hints.map(({ label }) => label),
      ["x:"],
    );
  });

  it("declines when no session serves the request", async () => {
    provider = new InlayHintsProvider(makeManager(null));
    assert.equal(await provider.inlayHints(editor, [0, 2]), null);
  });

  // The renderer reads a rejection as "keep what is on screen", which a caught
  // error would turn into "there are no hints here" — every label blanking
  // whenever a server reindexes.
  it("lets a failed request reject rather than reporting an empty answer", async () => {
    const session = makeSession(() => {
      throw new Error("ContentModified");
    });
    provider = new InlayHintsProvider(makeManager(session));

    await assert.rejects(provider.inlayHints(editor, [0, 2]), { message: "ContentModified" });
  });

  it("declines a pending answer after the server invalidates its hints", async () => {
    let finish;
    const pending = new Promise((resolve) => (finish = resolve));
    const session = makeSession(() => pending);
    const manager = makeManager(session);
    provider = new InlayHintsProvider(manager);

    const request = provider.inlayHints(editor, [0, 2]);
    await flush();
    manager.requestRefresh(session, "inlayHint");
    finish([lspHint(0, 11, ": outdated")]);
    assert.equal(await request, null);
  });

  it("expires an invalidated request while its session lookup is still pending", async () => {
    let finish;
    const pending = new Promise((resolve) => (finish = resolve));
    const session = makeSession(() => [lspHint(0, 11, ": outdated")]);
    const manager = makeManager(session);
    mock.method(manager, "activeSessionForFeature", () => pending);
    provider = new InlayHintsProvider(manager);

    const request = provider.inlayHints(editor, [0, 2]);
    manager.requestRefresh(session, "inlayHint");
    finish(session);
    assert.equal(await request, null);
    assert.deepEqual(session.requests, []);
  });

  it("invalidates when the server asks for a refresh and when a session starts", async () => {
    const manager = makeManager(makeSession(() => []));
    provider = new InlayHintsProvider(manager);
    const invalidated = mock.fn();
    provider.onDidInvalidate(invalidated);

    manager.requestRefresh({}, "semanticTokens");
    assert.equal(invalidated.mock.callCount(), 0);

    manager.requestRefresh({}, "inlayHint");
    assert.equal(invalidated.mock.callCount(), 1);

    manager.changeSession({}, "stopped");
    assert.equal(invalidated.mock.callCount(), 2);

    manager.changeSession({}, "running");
    assert.equal(invalidated.mock.callCount(), 3);

    // A capability registered after startup was absent when the consumer last
    // asked, so it concluded the server could not serve hints at all.
    manager.registerCapabilities({});
    assert.equal(invalidated.mock.callCount(), 4);
    await flush();
  });
});
