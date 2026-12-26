const { describe, afterEach, it, mock } = require("node:test");
const assert = require("node:assert/strict");
const specDirectory = require("node:path").resolve(__dirname, "../../spec");
const path = require("path");
const { Range, TextBuffer } = require("lumine");
const CodeFormatProvider = require("../../lib/code-format-provider");
const ReferencesProvider = require("../../lib/references-provider");
const RefactorProvider = require("../../lib/refactor-provider");
const IntentionsProvider = require("../../lib/intentions-provider");
const WorkspaceEdits = require("../../lib/workspace-edits");

const filePath = path.join(specDirectory, "example.js");
const fileUri = require("url").pathToFileURL(filePath).href;

const stubEditor = (lines = ["const value = 1;"]) => ({
  getPath: () => filePath,
  getGrammar: () => ({ scopeName: "source.js", name: "JavaScript" }),
  getTabLength: () => 2,
  getSoftTabs: () => true,
  getText: () => lines.join("\n"),
  captureSelectionState: () => () => true,
  getBuffer: () => ({
    lineLengthForRow: (row) => lines[row]?.length,
    getTextInRange: ([[row, start], [, end]]) => lines[row].slice(start, end),
  }),
});

const C = require("../../lib/converters");

const managerWith = (...args) => {
  const extras = args.length && !isSessionLike(args[args.length - 1]) ? args.pop() : {};
  const sessions = args.filter(Boolean);
  const manager = {
    addCapabilityFragment() {},
    allGrammarScopes: () => ["source.js"],
    activeSessionsForEditor: async () => sessions,
    activeSessionForEditor: async () => sessions[0] || null,
    activeSessionForFeature: async (editor, method) =>
      sessions.find((session) => session.supports(method, editor)) || null,
    adapterForEditor: () => (sessions.length ? { id: "stub" } : undefined),
    adaptersForEditor: () => sessions.map((_, index) => ({ id: `stub-${index}` })),
    diagnostics: new Map(),
    diagnosticsFor: () => [],
    applyWorkspaceEdit: async () => true,
    uriForEditor: (editor) => {
      const editorPath = editor.getPath?.();
      return editorPath ? C.pathToUri(editorPath) : null;
    },
    resolveUri: (uri) => {
      const resolvedPath = C.uriToPath(uri);
      return resolvedPath ? { kind: "file", path: resolvedPath } : null;
    },
    ...extras,
  };
  manager.workspaceEdits = new WorkspaceEdits({ documents: manager, fileOperations: {} });
  return manager;
};

const isSessionLike = (value) => !value || typeof value.request === "function";

const sessionWith = (respond, capabilities = {}) => ({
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
  request: async (method, params) => respond(method, params),
});

const lspRange = (row, start, end) => ({
  start: { line: row, character: start },
  end: { line: row, character: end },
});

describe("CodeFormatProvider", () => {
  const initialRange = new Range([0, 0], [0, 5]);
  const otherRange = new Range([0, 7], [0, 11]);
  let selectionEditor;

  function buildSelectionEditor() {
    selectionEditor = lumine.workspace.buildTextEditor();
    selectionEditor.setText("const value = 1;");
    selectionEditor.setSelectedBufferRange(initialRange, { autoscroll: false });
    return selectionEditor;
  }

  afterEach(() => {
    selectionEditor?.destroy();
    selectionEditor = null;
  });

  it("rejects a formatter response after a path round trip with unchanged text", async () => {
    const editor = buildSelectionEditor();
    const session = sessionWith(() => {
      editor.getBuffer().setPath(filePath);
      editor.getBuffer().setPath(null);
      return [{ range: lspRange(0, 0, 5), newText: "let  " }];
    });
    const provider = new CodeFormatProvider(managerWith(session));
    assert.equal(await provider.formatFile(editor), null);
    assert.equal(editor.getText(), "const value = 1;");
  });

  it("cancels a range invocation whose selection changes while projection preparation is pending", async () => {
    const editor = buildSelectionEditor();
    let started, finish;
    const preparing = new Promise((resolve) => {
      started = resolve;
    });
    const projection = new Promise((resolve) => {
      finish = resolve;
    });
    const result2 = [];
    const format = mock.fn(async () => result2);
    const session = {
      ...sessionWith(() => []),
      adapter: { formatProjectedDocument: format },
      currentDocumentProjection: () => {
        started();
        return projection;
      },
      documents: new Map(),
    };
    const provider = new CodeFormatProvider(managerWith(session));
    const result = provider.formatRange(editor, initialRange);
    await preparing;
    editor.setSelectedBufferRange(otherRange, { autoscroll: false });
    finish({ isCurrent: () => true });
    assert.equal(await result, null);
    assert.equal(format.mock.callCount(), 0);
    assert.equal(session.documents.size, 0);
  });
  it("keeps a formatting invocation current when the same range is reversed", async () => {
    const editor = buildSelectionEditor();
    let observed;
    const format = mock.fn(async (_editor, _projection, context) => {
      observed = context.isInvocationCurrent;
      editor.setSelectedBufferRange(initialRange, { reversed: true, autoscroll: false });
      assert.equal(editor.getLastSelection().isReversed(), true);
      assert.equal(observed(), true);
      return [{ oldRange: initialRange, newText: "value" }];
    });
    const session = {
      ...sessionWith(() => []),
      adapter: { formatProjectedDocument: format },
      currentDocumentProjection: async () => ({ isCurrent: () => true }),
      documents: new Map(),
    };
    const provider = new CodeFormatProvider(managerWith(session));
    assert.equal((await provider.formatRange(editor, initialRange)).length, 1);
    assert.equal(format.mock.callCount(), 1);
    editor.setSelectedBufferRange(otherRange, { autoscroll: false });
    assert.equal(observed(), false);
  });
  it("refuses source edits when a selection changes during the adapter's formatting wait", async () => {
    const editor = buildSelectionEditor();
    let started, finish;
    const formatting = new Promise((resolve) => {
      started = resolve;
    });
    const response = new Promise((resolve) => {
      finish = resolve;
    });
    const session = {
      ...sessionWith(() => []),
      documents: new Map(),
      currentDocumentProjection: async () => ({ isCurrent: () => true }),
      adapter: {
        formatProjectedDocument: () => {
          started();
          return response;
        },
      },
    };
    const provider = new CodeFormatProvider(managerWith(session));
    const result = provider.formatRange(editor, initialRange);
    await formatting;
    editor.setSelectedBufferRange(otherRange, { autoscroll: false });
    finish([{ oldRange: initialRange, newText: "value" }]);
    assert.equal(await result, null);
  });
  it("maps formatting edits and editor options", async () => {
    const requests = [];
    const session = sessionWith((method, params) => {
      requests.push({ method, params });
      return [{ range: lspRange(0, 0, 5), newText: "let  " }];
    });
    const provider = new CodeFormatProvider(managerWith(session));
    const edits = await provider.formatFile(stubEditor());
    assert.equal(requests[0].method, "textDocument/formatting");
    assert.deepEqual(requests[0].params.options, { tabSize: 2, insertSpaces: true });
    assert.deepEqual(edits, [
      {
        oldRange: [
          [0, 0],
          [0, 5],
        ],
        newText: "let  ",
      },
    ]);
  });
  it("keeps the first range formatter when only a later server supports batch formatting", async () => {
    const first = sessionWith(() => []);
    first.supports = (method) => method === "textDocument/rangeFormatting";
    const later = sessionWith(() => []);
    mock.method(first, "request");
    mock.method(later, "request");
    const provider = new CodeFormatProvider(managerWith(first, later));
    const editor = stubEditor(["const a = 1;", "const b = 2;"]);
    const ranges = [
      [
        [0, 0],
        [0, 5],
      ],
      [
        [1, 0],
        [1, 5],
      ],
    ];
    assert.equal(await provider.formatRanges(editor, ranges), undefined);
    assert.equal(first.request.mock.callCount(), 0);
    assert.equal(later.request.mock.callCount(), 0);
    assert.deepEqual(await provider.formatRange(editor, ranges[0]), []);
    assert.equal(first.request.mock.calls.at(-1).arguments[0], "textDocument/rangeFormatting");
    assert.equal(later.request.mock.callCount(), 0);
    first.supports = () => true;
    const failure = Object.assign(new Error("Method not found"), { code: -32601 });
    first.request.mock.mockImplementation(async () => {
      throw failure;
    });
    assert.equal(await provider.formatRanges(editor, ranges), undefined);
  });
  it("guards a batch by revision without reading full text and forwards cancellation", async () => {
    const controller = new AbortController();
    let started, finish;
    const requesting = new Promise((resolve) => (started = resolve));
    const response = new Promise((resolve) => (finish = resolve));
    const session = sessionWith(() => response);
    const request = mock.method(session, "request", (...args) => {
      started(args[2].signal);
      return response;
    });
    const provider = new CodeFormatProvider(managerWith(session));
    let revision = 1;
    const buffer = { getTextRevision: () => revision };
    const editor = {
      ...stubEditor(),
      getBuffer: () => buffer,
      getText: mock.fn(() => {
        throw new Error("unexpected source read");
      }),
    };
    const ranges = [
      [
        [0, 0],
        [0, 5],
      ],
      [
        [0, 6],
        [0, 10],
      ],
    ];
    const pending = provider.formatRanges(editor, ranges, { signal: controller.signal });
    assert.equal(await requesting, controller.signal);
    assert.equal(request.mock.calls.at(-1).arguments[0], "textDocument/rangesFormatting");
    revision++;
    finish([{ range: lspRange(0, 0, 5), newText: "let" }]);
    assert.equal(await pending, null);
    assert.equal(editor.getText.mock.callCount(), 0);
  });
  it("restores adapter-transformed text in formatting edits", async () => {
    const session = {
      ...sessionWith(() => [{ range: lspRange(0, 0, 5), newText: "masked" }]),
      restoreDocumentText: (text) => text.replace("masked", "source"),
    };
    const provider = new CodeFormatProvider(managerWith(session));
    const edits = await provider.formatFile(stubEditor());
    assert.equal(edits[0].newText, "source");
  });
  it("gates on-type formatting on the server trigger characters", async () => {
    const requests = [];
    const session = sessionWith(
      (method) => {
        requests.push(method);
        return [];
      },
      { documentOnTypeFormattingProvider: { firstTriggerCharacter: "}" } },
    );
    const provider = new CodeFormatProvider(managerWith(session));
    await provider.formatOnType(stubEditor(), { row: 0, column: 1 }, ";");
    assert.deepEqual(requests, []);
    await provider.formatOnType(stubEditor(), { row: 0, column: 1 }, "}");
    assert.deepEqual(requests, ["textDocument/onTypeFormatting"]);
  });
  it("prefers willSaveWaitUntil on save and falls back to formatting", async () => {
    const requests = [];
    const respond = (method) => {
      requests.push(method);
      return [];
    };
    const withWillSave = new CodeFormatProvider(
      managerWith(sessionWith(respond, { textDocumentSync: { willSaveWaitUntil: true } })),
    );
    await withWillSave.formatOnSave(stubEditor());
    assert.deepEqual(requests, ["textDocument/willSaveWaitUntil"]);
    requests.length = 0;
    const withoutWillSave = new CodeFormatProvider(
      managerWith(sessionWith(respond, { textDocumentSync: 2 })),
    );
    await withoutWillSave.formatOnSave(stubEditor());
    assert.deepEqual(requests, ["textDocument/formatting"]);
  });
  it("declines unsupported features while treating an empty server response as handled", async () => {
    const session = sessionWith(() => []);
    session.supports = (method) => method === "textDocument/formatting";
    mock.method(session, "request");
    const provider = new CodeFormatProvider(managerWith(session));
    const editor = stubEditor();

    assert.equal(await provider.fileProvider().canFormat(editor), true);
    assert.equal(await provider.rangeProvider().canFormat(editor), false);
    assert.equal(await provider.onTypeProvider().canFormat(editor), false);
    assert.equal(await provider.onSaveProvider().canFormat(editor), true);
    assert.equal(
      await provider.formatRange(editor, [
        [0, 0],
        [0, 5],
      ]),
      null,
    );
    assert.equal(session.request.mock.callCount(), 0);
    assert.deepEqual(await provider.formatFile(editor), []);
    assert.equal(session.request.mock.callCount(), 1);
  });
  it("recognizes save-only servers and honors will-save capability routing", async () => {
    const session = sessionWith(() => [], { textDocumentSync: { willSaveWaitUntil: true } });
    session.supports = (method) => method === "textDocument/willSaveWaitUntil";
    mock.method(session, "request");
    const provider = new CodeFormatProvider(managerWith(session));
    const editor = stubEditor();

    assert.equal(await provider.fileProvider().canFormat(editor), false);
    assert.equal(await provider.onSaveProvider().canFormat(editor), true);
    assert.deepEqual(await provider.formatOnSave(editor), []);
    assert.equal(session.request.mock.calls.at(-1).arguments[0], "textDocument/willSaveWaitUntil");

    session.supports = (method) => method === "textDocument/formatting";
    await provider.formatOnSave(editor);
    assert.equal(session.request.mock.calls.at(-1).arguments[0], "textDocument/formatting");
  });
  it("declines eligibility when the caller aborts during session lookup", async () => {
    const controller = new AbortController();
    let release;
    const lookup = new Promise((resolve) => {
      release = resolve;
    });
    const session = sessionWith(() => []);
    const provider = new CodeFormatProvider(
      managerWith(session, { activeSessionForFeature: () => lookup }),
    );
    const pending = provider.fileProvider().canFormat(stubEditor(), {
      signal: controller.signal,
      isCurrent: () => true,
    });
    controller.abort();
    release(session);
    assert.equal(await pending, false);
  });
  it("passes cancellation to the server and discards a reply that arrives after abort", async () => {
    const controller = new AbortController();
    let started, release;
    const requesting = new Promise((resolve) => {
      started = resolve;
    });
    const response = new Promise((resolve) => {
      release = resolve;
    });
    const session = sessionWith(() => []);
    session.request = mock.fn((_method, _params, options) => {
      assert.equal(options.signal, controller.signal);
      started();
      return response;
    });
    const provider = new CodeFormatProvider(managerWith(session));
    const pending = provider.formatFile(stubEditor(), {
      signal: controller.signal,
      isCurrent: () => true,
    });
    await requesting;
    controller.abort();
    release([{ range: lspRange(0, 0, 5), newText: "late" }]);
    assert.equal(await pending, null);
  });
  it("keeps the caller and document cancellation guards on a complete formatting plan", async () => {
    const controller = new AbortController();
    const documentController = new AbortController();
    let current = true,
      context;
    const plan = { text: "formatted", edits: [], isCurrent: () => true };
    const session = {
      ...sessionWith(() => []),
      documents: new Map([[C.uriKey(fileUri), { syncAbortController: documentController }]]),
      currentDocumentProjection: async () => ({ isCurrent: () => true }),
      adapter: {
        formatProjectedDocument: async (_editor, _projection, value) => {
          context = value;
          return plan;
        },
      },
    };
    const provider = new CodeFormatProvider(managerWith(session));
    const result = await provider.formatFile(stubEditor(), {
      signal: controller.signal,
      isCurrent: () => current,
    });
    assert.equal(result.text, "formatted");
    assert.equal(result.isCurrent(), true);
    current = false;
    assert.equal(result.isCurrent(), false);
    current = true;
    documentController.abort();
    assert.equal(context.signal.aborted, true);
    assert.equal(result.isCurrent(), false);
  });
  it("reports a server error instead of treating it as a successful no-op", async () => {
    const provider = new CodeFormatProvider(
      managerWith(
        sessionWith(() => {
          throw new Error("format failed");
        }),
      ),
    );
    await assert.rejects(provider.formatFile(stubEditor()), { message: "format failed" });
  });
});

describe("ReferencesProvider", () => {
  it("returns the symbol name and mapped references", async () => {
    const session = sessionWith(() => [
      { uri: fileUri, range: lspRange(0, 6, 11) },
      { uri: "untitled:one", range: lspRange(1, 0, 5) },
    ]);
    const provider = new ReferencesProvider(managerWith(session));
    const result = await provider.findReferences(stubEditor(), { row: 0, column: 8 });
    assert.equal(result.symbolName, "value");
    assert.deepEqual(result.references, [
      {
        path: filePath,
        range: [
          [0, 6],
          [0, 11],
        ],
        name: null,
      },
    ]);
  });
  it("keeps an identifier spanning several windows without reading the full long line", async () => {
    const padding = " ".repeat(100_000);
    const name = `$${"part_01".repeat(150)}`;
    const buffer = new TextBuffer({ text: `${padding}${name};${padding}` });
    const editor = { ...stubEditor(), getBuffer: () => buffer };
    mock.method(buffer, "lineForRow", () => {
      throw new Error("Unexpected full line read");
    });
    const read = mock.method(buffer, "getTextInRange");
    const provider = new ReferencesProvider(managerWith(sessionWith(() => [])));
    try {
      const position = { row: 0, column: padding.length + 500 };
      const result = await provider.findReferences(editor, position);
      assert.equal(result.symbolName, name);
      assert.ok(read.mock.callCount() > 2);
      assert.equal(
        read.mock.calls
          .map((call) => call.arguments)
          .every(([[[, start], [, end]]]) => end - start <= 256),
        true,
      );
    } finally {
      provider.dispose();
      buffer.destroy();
    }
  });
  it("resolves null when a newer request supersedes it", async () => {
    // A session that actually honours the signal, the way the JSON-RPC
    // connection does.
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    let pending = 0;
    const session = {
      state: "running",
      capabilities: {},
      supports: () => true,
      request: async (_method, _params, { signal } = {}) => {
        if (++pending === 1) {
          await gate;
          if (signal?.aborted) throw signal.reason ?? new Error("Request cancelled");
        }
        return [{ uri: fileUri, range: lspRange(0, 6, 11) }];
      },
    };
    const provider = new ReferencesProvider(managerWith(session));

    // The cursor rests, then moves again before the server has answered.
    const editor = stubEditor();
    const superseded = provider.findReferences(editor, { row: 0, column: 8 });
    const current = provider.findReferences(editor, { row: 0, column: 9 });
    release();

    // Cancelling our own request is not a failure: rejecting here is what put
    // "the reference request failed — signal is aborted without reason" on
    // screen for ordinary cursor movement.
    assert.equal(await superseded, null);
    assert.equal((await current).references.length, 1);
  });
  it("still rejects when the server genuinely fails", async () => {
    const session = sessionWith(() => {
      throw new Error("server exploded");
    });
    const provider = new ReferencesProvider(managerWith(session));
    let message = null;
    try {
      await provider.findReferences(stubEditor(), { row: 0, column: 8 });
    } catch (error) {
      message = error.message;
    }
    assert.equal(message, "server exploded");
  });
  it("resolves null without a capable session", async () => {
    const provider = new ReferencesProvider(managerWith(null));
    assert.equal(await provider.findReferences(stubEditor(), { row: 0, column: 0 }), null);
    assert.equal(provider.isEditorSupported(stubEditor()), false);
  });
  it("merges references from several servers and drops duplicates", async () => {
    const shared = { uri: fileUri, range: lspRange(0, 6, 11) };
    const provider = new ReferencesProvider(
      managerWith(
        sessionWith(() => [shared, { uri: fileUri, range: lspRange(2, 0, 5) }]),
        sessionWith(() => [shared, { uri: fileUri, range: lspRange(4, 1, 4) }]),
      ),
    );
    const result = await provider.findReferences(stubEditor(), { row: 0, column: 8 });
    assert.deepEqual(
      result.references.map((reference) => reference.range[0][0]),
      [0, 2, 4],
    );
  });
});

describe("multi-server capability routing", () => {
  it("asks the server that supports the feature, not the first one registered", async () => {
    const asked = [];
    const withSupport = (methods, name) => ({
      state: "running",
      capabilities: {},
      supports: (method) => methods.includes(method),
      request: async (method) => {
        asked.push(`${name}:${method}`);
        return [];
      },
    });
    // A linter registered first has no formatting; the type checker behind it
    // does, and must be the one asked.
    const manager = managerWith(
      withSupport(["textDocument/codeAction"], "linter"),
      withSupport(["textDocument/formatting"], "checker"),
    );
    const provider = new CodeFormatProvider(manager);
    await provider.formatFile(stubEditor());
    assert.deepEqual(asked, ["checker:textDocument/formatting"]);
  });
});

describe("RefactorProvider", () => {
  it("validates a versioned secondary target and keeps its snapshot through staging", async () => {
    const target = lumine.workspace.buildTextEditor();
    target.getBuffer().setPath(filePath);
    target.setText("const value = 1;");
    const document = { editor: target, uri: fileUri, version: 4 };
    const session = sessionWith(() => ({
      documentChanges: [
        {
          textDocument: { uri: fileUri, version: 3 },
          edits: [{ range: lspRange(0, 6, 11), newText: "renamed" }],
        },
      ],
    }));
    session.documents = new Map([[C.uriKey(fileUri), document]]);
    const manager = managerWith(session);
    const provider = new RefactorProvider(manager);
    const source = stubEditor();
    const rename = () => provider.rename(source, { row: 0, column: 8 }, "renamed");
    try {
      await assert.rejects(rename(), { message: /document version changed/ });
      document.version = 3;
      const result = await rename();
      assert.equal(result.outcome, "edits");
      assert.deepEqual(result.edits.get(filePath), [
        {
          oldRange: [
            [0, 6],
            [0, 11],
          ],
          newText: "renamed",
        },
      ]);
      assert.equal(result.isCurrent(), true);
      target.insertText("// edited\n");
      assert.equal(result.isCurrent(), false);
      result.dispose();
      assert.ok(!target.getText().includes("renamed"));
    } finally {
      manager.workspaceEdits.dispose();
      target.destroy();
    }
  });
  it("applies resource operations itself and reports them as applied", async () => {
    const applied = [];
    const session = sessionWith(() => ({
      documentChanges: [{ kind: "rename", oldUri: fileUri, newUri: fileUri }],
    }));
    const manager = managerWith(session, {
      applyWorkspaceEdit: async (edit, label) => {
        applied.push(label);
        return true;
      },
    });
    const provider = new RefactorProvider(manager);
    const result = await provider.rename(stubEditor(), { row: 0, column: 8 }, "next");
    assert.deepEqual(result, { outcome: "applied", paths: [filePath] });
    assert.deepEqual(applied, ["Rename to next"]);
  });
  it("reports an aborted apply distinctly from declining to rename", async () => {
    const session = sessionWith(() => ({
      documentChanges: [{ kind: "delete", uri: fileUri }],
    }));
    const manager = managerWith(session, { applyWorkspaceEdit: async () => false });
    const provider = new RefactorProvider(manager);
    // A consumer must not read this as "try the next provider": the user
    // declined the operation, so renaming through another provider would
    // override that decision.
    assert.deepEqual(await provider.rename(stubEditor(), { row: 0, column: 8 }, "next"), {
      outcome: "aborted",
    });
  });
  it("allows remaining workspace edits after the initial mutation retires the source editor", async () => {
    const session = sessionWith(() => ({
      documentChanges: [{ kind: "rename", oldUri: fileUri, newUri: fileUri }],
    }));
    const controller = new AbortController();
    const manager = managerWith(session, {
      applyWorkspaceEdit: async (_edit, _label, _session, options) => {
        assert.equal(options.isCurrent(), true);
        options.beforeMutation();
        controller.abort();
        assert.equal(options.signal.aborted, false);
        assert.equal(options.isCurrent(), true);
        return true;
      },
    });
    const provider = new RefactorProvider(manager);
    assert.deepEqual(
      await provider.rename(stubEditor(), { row: 0, column: 8 }, "next", {
        signal: controller.signal,
        isCurrent: () => !controller.signal.aborted,
      }),
      { outcome: "applied", paths: [filePath] },
    );
  });
  it("preserves ordered batch coordinates for both preview and application", async () => {
    const session = sessionWith(() => ({
      documentChanges: [
        {
          textDocument: { uri: fileUri, version: null },
          edits: [{ range: lspRange(0, 0, 0), newText: "// first\n" }],
        },
        {
          textDocument: { uri: fileUri, version: null },
          edits: [{ range: lspRange(1, 6, 11), newText: "renamed" }],
        },
      ],
    }));
    const manager = managerWith(session);
    const provider = new RefactorProvider(manager);
    try {
      for (const dryRun of [true, false]) {
        const result = await provider.rename(stubEditor(), { row: 0, column: 8 }, "next", {
          dryRun,
        });
        assert.equal(result.edits.size, 0);
        assert.deepEqual(result.orderedEdits.get(filePath), [
          [
            {
              oldRange: [
                [0, 0],
                [0, 0],
              ],
              newText: "// first\n",
            },
          ],
          [
            {
              oldRange: [
                [1, 6],
                [1, 11],
              ],
              newText: "renamed",
            },
          ],
        ]);
        result.dispose?.();
      }
    } finally {
      manager.workspaceEdits.dispose();
    }
  });
  it("computes edits without applying resource operations when dry running", async () => {
    const applied = [];
    const session = sessionWith(() => ({
      documentChanges: [
        {
          textDocument: { uri: fileUri, version: null },
          edits: [{ range: lspRange(0, 6, 11), newText: "next" }],
        },
        { kind: "rename", oldUri: fileUri, newUri: fileUri },
      ],
    }));
    const manager = managerWith(session, {
      applyWorkspaceEdit: async () => {
        applied.push("applied");
        return true;
      },
    });
    const provider = new RefactorProvider(manager);
    const result = await provider.rename(stubEditor(), { row: 0, column: 8 }, "next", {
      dryRun: true,
    });
    assert.equal(result.outcome, "edits");
    assert.equal(result.resourceOperations, true);
    assert.deepEqual([...result.edits.keys()], [filePath]);
    assert.deepEqual(applied, []);
  });
  it("normalizes the three prepareRename response shapes", async () => {
    const shapes = [
      {
        response: lspRange(0, 6, 11),
        expected: {
          range: [
            [0, 6],
            [0, 11],
          ],
        },
      },
      {
        response: { range: lspRange(0, 6, 11), placeholder: "value" },
        expected: {
          range: [
            [0, 6],
            [0, 11],
          ],
          placeholder: "value",
        },
      },
      {
        response: { defaultBehavior: true },
        expected: {
          range: [
            [0, 6],
            [0, 11],
          ],
        },
      },
    ];
    for (const { response, expected } of shapes) {
      const session = sessionWith(() => response, { renameProvider: { prepareProvider: true } });
      const provider = new RefactorProvider(managerWith(session));
      const result = await provider.prepareRename(stubEditor(), { row: 0, column: 8 });
      assert.deepEqual(result, expected);
    }
  });

  it("finds the default rename range at an identifier boundary in a long line", async () => {
    const padding = " ".repeat(100_000);
    const name = "value_42$";
    const buffer = new TextBuffer({ text: `${padding}${name};${padding}` });
    const editor = { ...stubEditor(), getBuffer: () => buffer };
    mock.method(buffer, "lineForRow", () => {
      throw new Error("Unexpected full line read");
    });
    const read = mock.method(buffer, "getTextInRange");
    const session = sessionWith(() => ({ defaultBehavior: true }), {
      renameProvider: { prepareProvider: true },
    });
    const provider = new RefactorProvider(managerWith(session));
    try {
      const position = { row: 0, column: padding.length + name.length };
      assert.deepEqual(await provider.prepareRename(editor, position), {
        range: [
          [0, padding.length],
          [0, position.column],
        ],
      });
      assert.equal(read.mock.callCount(), 2);
      assert.equal(
        read.mock.calls
          .map((call) => call.arguments)
          .every(([[[, start], [, end]]]) => end - start <= 256),
        true,
      );
    } finally {
      buffer.destroy();
    }
  });

  it("prepares only through the server selected for the actual rename", async () => {
    const asked = [];
    const first = sessionWith(
      (method) => {
        asked.push(`first:${method}`);
        return { changes: {} };
      },
      { renameProvider: true },
    );
    const second = sessionWith(
      (method) => {
        asked.push(`second:${method}`);
        return lspRange(0, 6, 11);
      },
      { renameProvider: { prepareProvider: true } },
    );
    const provider = new RefactorProvider(managerWith(first, second));
    const editor = stubEditor();
    assert.equal(await provider.prepareRename(editor, { row: 0, column: 8 }), null);
    await provider.rename(editor, { row: 0, column: 8 }, "next");
    assert.deepEqual(asked, ["first:textDocument/rename"]);

    first.supports = () => false;
    assert.deepEqual(await provider.prepareRename(editor, { row: 0, column: 8 }), {
      range: [
        [0, 6],
        [0, 11],
      ],
    });
    assert.equal(asked[1], "second:textDocument/prepareRename");
  });
  it("does not prepare a rename while the rename feature is disabled", async () => {
    const session = sessionWith(() => lspRange(0, 6, 11), {
      renameProvider: { prepareProvider: true },
    });
    session.supports = () => false;
    mock.method(session, "request");
    const provider = new RefactorProvider(managerWith(session));

    assert.equal(await provider.prepareRename(stubEditor(), { row: 0, column: 8 }), null);
    assert.equal(session.request.mock.callCount(), 0);
  });
});

describe("IntentionsProvider", () => {
  it("passes overlapping diagnostics as context and maps priorities", async () => {
    const diagnostic = {
      range: lspRange(0, 6, 11),
      message: "unused",
      data: { resolutionToken: "server-owned-fix" },
    };
    const requests = [];
    const session = sessionWith((method, params) => {
      requests.push({ method, params });
      return [
        { title: "Preferred fix", kind: "quickfix", isPreferred: true, edit: {} },
        { title: "Quick fix", kind: "quickfix", edit: {} },
        { title: "Refactor", kind: "refactor.extract", edit: {} },
        { title: "Disabled", kind: "quickfix", disabled: { reason: "no" }, edit: {} },
        { title: "Run tool", command: "tool.run", arguments: [] },
      ];
    });
    const manager = managerWith(session, {
      // Diagnostics are stored per session, and each server is asked with the
      // diagnostics it published itself.
      diagnosticsFor: (candidate, uri) =>
        candidate === session && uri === fileUri ? [diagnostic] : [],
    });
    const provider = new IntentionsProvider(manager);
    const intentions = await provider.getIntentions({
      textEditor: stubEditor(),
      bufferPosition: { row: 0, column: 8 },
    });
    assert.deepEqual(requests[0].params.context.diagnostics, [diagnostic]);
    assert.equal(requests[0].params.context.diagnostics[0].data, diagnostic.data);
    assert.deepEqual(requests[0].params.range, diagnostic.range);
    assert.deepEqual(
      intentions.map((item) => item.title),
      ["Preferred fix", "Quick fix", "Refactor", "Run tool"],
    );
    assert.deepEqual(
      intentions.map((item) => item.priority),
      [100, 80, 60, 40],
    );
  });
  it("executes bare commands and applies resolved edits", async () => {
    const calls = [];
    const session = sessionWith(
      (method, params) => {
        calls.push({ method, params });
        if (method === "codeAction/resolve") return { ...params, edit: { changes: {} } };
        return null;
      },
      { codeActionProvider: { resolveProvider: true } },
    );
    const applied = [];
    const manager = managerWith(session, {
      applyWorkspaceEdit: async (edit, label) => {
        applied.push(label);
        return true;
      },
    });
    const provider = new IntentionsProvider(manager);
    await provider.applyAction(session, { title: "Bare", command: "tool.run", arguments: [1] });
    assert.deepEqual(calls[0], {
      method: "workspace/executeCommand",
      params: { command: "tool.run", arguments: [1] },
    });
    calls.length = 0;
    await provider.applyAction(session, { title: "Lazy", kind: "quickfix" });
    assert.equal(calls[0].method, "codeAction/resolve");
    assert.deepEqual(applied, ["Lazy"]);
  });

  it("does not execute a code-action command after its workspace edit fails", async () => {
    const session = sessionWith(() => null);
    mock.method(session, "request");
    const manager = managerWith(session, { applyWorkspaceEdit: async () => false });
    const provider = new IntentionsProvider(manager);

    await provider.applyAction(session, {
      title: "Unsafe follow-up",
      edit: { documentChanges: [] },
      command: { command: "tool.run", arguments: [1] },
    });

    assert.equal(session.request.mock.callCount(), 0);
  });
});
