const { mock, describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const DocumentFeatures = require("../../lib/documents/document-features");
const ProviderFacades = require("../../lib/providers/provider-facades");
const C = require("../../lib/protocol/converters");
const { Emitter } = require("lumine");

const lspRange = (row, start, end) => ({
  start: { line: row, character: start },
  end: { line: row, character: end },
});

const makeEditor = () => {
  const editor = {
    getPath: () => "C:\\project\\file.js",
    getElement: () => document.body,
    getBuffer: () => ({ onDidChangeText: () => ({ dispose() {} }) }),
    onDidDestroy: () => ({ dispose() {} }),
    getCursorBufferPosition: () => ({ row: 0, column: 2 }),
    getCursorBufferPositions: () => [{ row: 0, column: 2 }],
    getSelectedBufferRanges: () => [{ start: { row: 0, column: 1 }, end: { row: 0, column: 3 } }],
    captureSelectionState: () => () => true,
    setSelectedBufferRanges: mock.fn(),
    foldBufferRange: mock.fn(),
  };
  return editor;
};

const makeSession = (respond, options = {}) => ({
  requests: [],
  capabilityOptions: (method) => options[method],
  async request(method, params, options) {
    this.requests.push({ method, params, options });
    return respond(method, params);
  },
});

const makeManager = (session) => ({
  activeSessionForFeature: mock.fn(async () => session),
  uriForEditor: () => "file:///C:/project/file.js",
  resolveUri: (uri) => (uri.startsWith("file:") ? { kind: "file", path: uri } : null),
  showDocument: mock.fn(globalThis.mockResult.async({ success: true })),
  applyWorkspaceEdit: mock.fn(async () => true),
  onDidChangeSession: () => ({ dispose() {} }),
  onDidChangeCapabilities: () => ({ dispose() {} }),
  onDidChangeFeatures: () => ({ dispose() {} }),
});

describe("DocumentFeatures", () => {
  let features, editor, facades;

  beforeEach(() => {
    editor = makeEditor();
    facades = new ProviderFacades({
      ensureProviders: () => ({ documentFeatures: features }),
    });
  });

  afterEach(() => {
    facades.dispose();
    features?.destroy();
  });

  it("provides cached document links and resolves a lazy target only on click", async () => {
    const source = { range: lspRange(0, 0, 4), data: 7 };
    const resolution = Promise.withResolvers();
    const revealed = Promise.withResolvers();
    const documentPane = {};
    const documentItem = {};
    const window = {};
    const activation = { isCurrent: () => true, dispose: mock.fn() };
    const capture = mock.method(lumine.workspace, "capturePaneActivation", () => activation);
    const resolveCommandContextResult = {
      documentPane,
      documentItem,
      window,
    };
    const context = mock.method(
      lumine.workspace,
      "resolveCommandContext",
      () => resolveCommandContextResult,
    );
    const session = makeSession(
      (method) => {
        if (method === "textDocument/documentLink") return [source];
        if (method === "documentLink/resolve") {
          assert.deepEqual(globalThis.callArgs(capture), [[documentPane]]);
          return resolution.promise;
        }
        return null;
      },
      { "textDocument/documentLink": { resolveProvider: true } },
    );
    const manager = makeManager(session);
    manager.showDocument.mock.mockImplementation(() => revealed.promise);
    features = new DocumentFeatures(manager);

    const suggestion = await facades.hyperclick.getSuggestionForWord(editor, "link", {
      start: { row: 0, column: 0 },
      end: { row: 0, column: 4 },
    });
    await facades.hyperclick.getSuggestionForWord(editor, "link", [
      [0, 0],
      [0, 4],
    ]);

    assert.deepEqual(suggestion.range, [
      [0, 0],
      [0, 4],
    ]);
    assert.deepEqual(
      session.requests.map(({ method }) => method),
      ["textDocument/documentLink"],
    );

    const opening = suggestion.callback();
    assert.deepEqual(globalThis.callArgs(context), [[editor.getElement()]]);
    assert.deepEqual(globalThis.callArgs(capture), [[documentPane]]);
    assert.equal(activation.dispose.mock.callCount(), 0);
    const result2 = { documentPane: {}, documentItem: {}, window: {} };
    context.mock.mockImplementation(() => result2);
    resolution.resolve({ ...source, target: "file:///C:/project/target.js" });
    await flushMicrotasks();
    assert.equal(manager.showDocument.mock.callCount(), 1);
    assert.equal(activation.dispose.mock.callCount(), 0);
    revealed.resolve({ success: true });
    assert.equal(await opening, true);
    assert.deepEqual(
      session.requests.map(({ method }) => method),
      ["textDocument/documentLink", "documentLink/resolve"],
    );
    assert.equal(context.mock.callCount(), 1);
    assert.equal(activation.dispose.mock.callCount(), 1);
    const [params, navigation] = manager.showDocument.mock.calls[0].arguments;
    assert.deepEqual(params, { uri: "file:///C:/project/target.js", takeFocus: true });
    assert.equal(navigation.documentPane, documentPane);
    assert.equal(navigation.documentItem, documentItem);
    assert.equal(navigation.window, window);
    assert.equal(navigation.activation, activation);
    assert.equal(navigation.isCurrent(), true);
  });

  it("checks only visited links on the first hover and searches the ordered prefix on return", async () => {
    let reads = 0;
    const links = Array.from({ length: 10000 }, (_, row) => {
      const range = lspRange(row, 2, 8);
      return {
        get range() {
          reads++;
          return range;
        },
        target: "https://example.com",
      };
    });
    const session = makeSession(() => links);
    features = new DocumentFeatures(makeManager(session));
    const lookup = (row, column) =>
      features.documentLink(editor, [
        [row, column],
        [row, column + 1],
      ]);
    assert.deepEqual((await lookup(0, 2)).range, [
      [0, 2],
      [0, 8],
    ]);
    assert.ok(reads < 5);
    assert.deepEqual((await lookup(9999, 7)).range, [
      [9999, 2],
      [9999, 8],
    ]);
    reads = 0;
    assert.equal(await lookup(8000, 8), undefined);
    assert.equal(await lookup(5000, 1), undefined);
    assert.deepEqual((await lookup(100, 2)).range, [
      [100, 2],
      [100, 8],
    ]);
    assert.ok(reads < 60, `read ${reads} ranges for three cached lookups`);
    assert.equal(session.requests.length, 1);
  });

  it("keeps server order for overlapping, multiline and out-of-order document links", async () => {
    const links = [
      lspRange(2, 0, 4),
      lspRange(2, 4, 9),
      lspRange(2, 3, 10),
      { start: { line: 0, character: 3 }, end: { line: 2, character: 6 } },
      lspRange(0, 1, 5),
    ].map((range) => ({ range, target: "https://example.com" }));
    features = new DocumentFeatures(makeManager(makeSession(() => links)));
    const lookup = (row, column) =>
      features.documentLink(editor, [
        [row, column],
        [row, column + 1],
      ]);
    assert.equal(await lookup(3, 0), undefined);
    for (const [row, column, index] of [
      [2, 3, 0],
      [2, 4, 1],
      [2, 9, 2],
      [1, 0, 3],
      [0, 4, 3],
      [0, 2, 4],
    ]) {
      assert.deepEqual((await lookup(row, column)).range, C.rangeFromLsp(links[index].range));
    }
    assert.equal(await lookup(2, 10), undefined);
  });

  it("releases an abandoned hover without cancelling another wait for the same session", async () => {
    const ready = Promise.withResolvers();
    const session = makeSession(() => []);
    const manager = makeManager(session);
    manager.activeSessionForFeature.mock.mockImplementation(() => ready.promise);
    features = new DocumentFeatures(manager);
    const controller = new AbortController();
    const abandoned = features.documentLinks(editor, controller.signal);
    const next = features.documentLinks(editor);
    controller.abort();
    assert.equal(await abandoned, null);
    assert.equal(manager.activeSessionForFeature.mock.calls[0].arguments[3].signal.aborted, true);
    assert.equal(manager.activeSessionForFeature.mock.calls[1].arguments[3].signal.aborted, false);
    ready.resolve(session);
    assert.deepEqual((await next).links, []);
    assert.equal(session.requests.length, 1);
  });

  it("stops a superseded link RPC without tying the shared cache to a pointer", async () => {
    const pending = Promise.withResolvers();
    const link = { range: lspRange(0, 0, 4), target: "file:///C:/project/current.js" };
    const session = makeSession(() => (session.requests.length === 1 ? pending.promise : [link]));
    features = new DocumentFeatures(makeManager(session));
    const lookup = (signal) =>
      facades.hyperclick.getSuggestionForWord(
        editor,
        "link",
        [
          [0, 0],
          [0, 4],
        ],
        { signal },
      );
    const first = new AbortController();
    const second = new AbortController();
    const abandoned = lookup(first.signal);
    await flushMicrotasks();
    const current = lookup(second.signal);
    first.abort();
    assert.equal(await abandoned, undefined);
    assert.equal(session.requests[0].options.signal.aborted, true);
    assert.equal(session.requests[0].options.editor, editor);
    assert.equal(typeof (await current).callback, "function");
    assert.equal(session.requests[1].options.signal.aborted, false);
    second.abort();
    pending.resolve([]);
    await flushMicrotasks();
    assert.equal(typeof (await lookup()).callback, "function");
    assert.equal(session.requests.length, 2);
  });

  for (const event of ["text", "path", "grammar", "destroy", "features", "availability"]) {
    it(`does not cache document links invalidated by ${event} while waiting for RPC`, async () => {
      const emitter = new Emitter();
      let resolve;
      let calls = 0;
      const pending = new Promise((done) => {
        resolve = done;
      });
      const source = { range: lspRange(0, 0, 4), target: "https://example.com" };
      const session = makeSession(() => (++calls === 1 ? pending : [source]));
      const manager = makeManager(session);
      editor.getBuffer = () => ({ onDidChangeText: (callback) => emitter.on("text", callback) });
      editor.onDidChangePath = (callback) => emitter.on("path", callback);
      editor.onDidChangeGrammar = (callback) => emitter.on("grammar", callback);
      editor.onDidDestroy = (callback) => emitter.on("destroy", callback);
      manager.onDidChangeFeatures = (callback) => emitter.on("features", callback);
      manager.onDidChangeDocumentAvailability = (callback) => emitter.on("availability", callback);
      features = new DocumentFeatures(manager);
      try {
        const request = features.documentLinks(editor);
        await flushMicrotasks();
        emitter.emit(event, { editor });
        assert.equal(session.requests[0].options.signal.aborted, true);
        assert.equal(await request, null);
        resolve([source]);
        assert.equal(features.linkCaches.get(editor), undefined);
        assert.deepEqual((await features.documentLinks(editor)).links, [source]);
        assert.equal(calls, 2);
      } finally {
        emitter.dispose();
      }
    });
  }

  it("does not follow a link after its source changes during lazy resolution", async () => {
    const emitter = new Emitter();
    let resolve;
    const pending = new Promise((done) => {
      resolve = done;
    });
    const source = { range: lspRange(0, 0, 4), data: 7 };
    const session = makeSession(
      (method) => (method === "textDocument/documentLink" ? [source] : pending),
      { "textDocument/documentLink": { resolveProvider: true } },
    );
    const manager = makeManager(session);
    editor.getBuffer = () => ({ onDidChangeText: (callback) => emitter.on("text", callback) });
    features = new DocumentFeatures(manager);
    try {
      const suggestion = await features.documentLink(editor, [
        [0, 0],
        [0, 4],
      ]);
      const click = suggestion.callback();
      emitter.emit("text");
      assert.equal(session.requests.at(-1).options.signal.aborted, true);
      assert.equal(await click, false);
      resolve({ ...source, target: "file:///C:/project/target.js" });
      assert.equal(manager.showDocument.mock.callCount(), 0);
      assert.equal(await suggestion.callback(), false);
    } finally {
      emitter.dispose();
    }
  });

  it("declines links after destruction even if the server ignores disposal", async () => {
    let resolve;
    const pending = new Promise((done) => {
      resolve = done;
    });
    const session = makeSession(() => pending);
    features = new DocumentFeatures(makeManager(session));
    const request = features.documentLinks(editor);
    await flushMicrotasks();
    features.destroy();
    assert.equal(session.requests[0].options.signal.aborted, true);
    assert.equal(await request, null);
    resolve([{ range: lspRange(0, 0, 4), target: "https://example.com" }]);
    assert.equal(await features.documentLinks(editor), null);
  });

  it("does not hand an arbitrary server URI to an operating-system protocol handler", async () => {
    const session = makeSession(() => null);
    features = new DocumentFeatures(makeManager(session));
    mock.method(lumine.shell, "openExternal", () => {});

    assert.equal(
      await features.followDocumentLink(features.commandContext(editor), {
        range: lspRange(0, 0, 4),
        target: "command:run-arbitrary-code",
      }),
      false,
    );
    assert.equal(lumine.shell.openExternal.mock.callCount(), 0);
  });

  it("opens a mailto document link and reports shell failures", async () => {
    const session = makeSession(() => null);
    features = new DocumentFeatures(makeManager(session));
    const error = new Error("no mail client");
    const openExternalResult = error;
    mock.method(lumine.shell, "openExternal", async () => {
      throw openExternalResult;
    });
    mock.method(lumine.notifications, "addWarning", () => {});

    assert.equal(
      await features.followDocumentLink(features.commandContext(editor), {
        range: lspRange(0, 0, 4),
        target: "mailto:issues@example.com",
      }),
      false,
    );
    globalThis.assertCalledWith(
      lumine.notifications.addWarning,
      "Unable to open the language server link.",
      { detail: error.message, persistent: true },
    );
  });

  it("reports a failed lazy document-link resolution without rejecting the click", async () => {
    const session = makeSession(() => Promise.reject(new Error("link expired")));
    features = new DocumentFeatures(makeManager(session));
    const warning = mock.method(lumine.notifications, "addWarning", () => {});

    const source = { session, canResolve: true, ...features.commandContext(editor) };
    assert.equal(await features.followDocumentLink(source, { data: 7 }), false);
    globalThis.assertCalledWith(warning, "Language server request 'documentLink/resolve' failed.", {
      detail: "link expired",
      persistent: true,
    });
  });

  it("folds every range returned by the active server", async () => {
    const session = makeSession((method) =>
      method === "textDocument/foldingRange"
        ? [
            { startLine: 1, endLine: 4 },
            { startLine: 6, startCharacter: 2, endLine: 8, endCharacter: 3 },
          ]
        : null,
    );
    features = new DocumentFeatures(makeManager(session));

    assert.equal(await features.foldRanges(editor), true);

    assert.deepEqual(globalThis.callArgs(editor.foldBufferRange), [
      [
        [
          [1, Infinity],
          [4, Infinity],
        ],
      ],
      [
        [
          [6, 2],
          [8, 3],
        ],
      ],
    ]);
  });

  it("reports a command request failure without leaving an unhandled rejection", async () => {
    const session = makeSession(() => Promise.reject(new Error("server busy")));
    features = new DocumentFeatures(makeManager(session));
    const warning = mock.method(lumine.notifications, "addWarning", () => {});

    assert.equal(await features.foldRanges(editor), false);

    globalThis.assertCalledWith(
      warning,
      "Language server request 'textDocument/foldingRange' failed.",
      {
        detail: "server busy",
        persistent: true,
      },
    );
  });

  it("expands a selection to the next parent selection range", async () => {
    const session = makeSession((method) =>
      method === "textDocument/selectionRange"
        ? [
            {
              range: lspRange(0, 1, 3),
              parent: { range: lspRange(0, 0, 7) },
            },
          ]
        : null,
    );
    features = new DocumentFeatures(makeManager(session));

    assert.equal(await features.expandSelectionRanges(editor), true);

    globalThis.assertCalledWith(
      editor.setSelectedBufferRanges,
      [
        [
          [0, 0],
          [0, 7],
        ],
      ],
      { autoscroll: true },
    );
  });

  it("selects every linked-editing range", async () => {
    const session = makeSession((method) =>
      method === "textDocument/linkedEditingRange"
        ? { ranges: [lspRange(0, 1, 3), lspRange(2, 4, 6)] }
        : null,
    );
    features = new DocumentFeatures(makeManager(session));

    assert.equal(await features.selectLinkedRanges(editor), true);

    assert.ok(
      editor.setSelectedBufferRanges.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, [
          [C.rangeFromLsp(lspRange(0, 1, 3)), C.rangeFromLsp(lspRange(2, 4, 6))],
          { autoscroll: true },
        ]),
      ),
    );
  });

  it("discards selection expansions when the same ranges are reordered", async () => {
    const activeEditor = lumine.workspace.buildTextEditor();
    const first = [
      [0, 0],
      [0, 2],
    ];
    const second = [
      [0, 4],
      [0, 6],
    ];
    const requested = Promise.withResolvers();
    const response = Promise.withResolvers();
    const session = makeSession((_method, params) => {
      requested.resolve(params.positions);
      return response.promise;
    });
    features = new DocumentFeatures(makeManager(session));
    activeEditor.setText("abcdefg");
    activeEditor.setSelectedBufferRanges([first, second], { autoscroll: false });

    try {
      const pending = features.expandSelectionRanges(activeEditor);
      assert.deepEqual(await Promise.race([requested.promise, pending.then(() => null)]), [
        { line: 0, character: 2 },
        { line: 0, character: 6 },
      ]);
      activeEditor.setSelectedBufferRanges([second, first], { autoscroll: false });
      response.resolve([{ range: lspRange(0, 0, 3) }, { range: lspRange(0, 4, 7) }]);
      assert.equal(await pending, false);
      assert.deepEqual(
        activeEditor.getSelectedBufferRanges().map((range) => range.serialize()),
        [second, first],
      );
    } finally {
      response.resolve();
      activeEditor.destroy();
    }
  });

  it("offers color presentations in a select list and applies the chosen edits", async () => {
    const color = { red: 1, green: 0, blue: 0, alpha: 1 };
    const info = { range: lspRange(0, 0, 4), color };
    const presentation = {
      label: "rgb(255 0 0)",
      textEdit: { range: info.range, newText: "rgb(255 0 0)" },
      additionalTextEdits: [{ range: lspRange(1, 0, 0), newText: "/* red */\n" }],
    };
    const session = makeSession((method) => {
      if (method === "textDocument/documentColor") return [info];
      if (method === "textDocument/colorPresentation") return [presentation];
      return null;
    });
    const manager = makeManager(session);
    let listOptions;
    const model = { update: mock.fn(async () => {}) };
    const host = {
      getModel: () => model,
      show: mock.fn(),
      destroy: mock.fn(),
    };
    mock.method(lumine.workspace, "addSelectList", (options) => {
      listOptions = options;
      return host;
    });
    features = new DocumentFeatures(manager);

    assert.equal(await features.colorPresentations(editor), true);

    const item = model.update.mock.calls.at(-1).arguments[0].items[0];
    assert.equal(item.presentation, presentation);
    assert.notEqual(host.show.mock.callCount(), 0);
    assert.equal(listOptions.actions[0].disposition, "complete");
    await listOptions.commands["ide:apply-color-presentation"].didDispatch({
      detail: { item },
    });
    assert.ok(
      manager.applyWorkspaceEdit.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, [
          {
            changes: {
              "file:///C:/project/file.js": [
                presentation.textEdit,
                ...presentation.additionalTextEdits,
              ],
            },
          },
          "Apply rgb(255 0 0)",
          session,
        ]),
      ),
    );
  });
});
