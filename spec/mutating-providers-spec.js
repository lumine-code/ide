const path = require("path");
const { Range, TextBuffer } = require("lumine");
const CodeFormatProvider = require("../lib/code-format-provider");
const ReferencesProvider = require("../lib/references-provider");
const RefactorProvider = require("../lib/refactor-provider");
const IntentionsProvider = require("../lib/intentions-provider");
const WorkspaceEdits = require("../lib/workspace-edits");

const filePath = path.join(__dirname, "example.js");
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

const C = require("../lib/converters");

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
    expect(await provider.formatFile(editor)).toBeNull();
    expect(editor.getText()).toBe("const value = 1;");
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
    const format = jasmine.createSpy("projected formatter").and.resolveTo([]);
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
    expect(await result).toBeNull();
    expect(format).not.toHaveBeenCalled();
    expect(session.documents.size).toBe(0);
  });
  it("keeps a formatting invocation current when the same range is reversed", async () => {
    const editor = buildSelectionEditor();
    let observed;
    const format = jasmine
      .createSpy("projected formatter")
      .and.callFake(async (_editor, _projection, context) => {
        observed = context.isInvocationCurrent;
        editor.setSelectedBufferRange(initialRange, { reversed: true, autoscroll: false });
        expect(editor.getLastSelection().isReversed()).toBe(true);
        expect(observed()).toBe(true);
        return [{ oldRange: initialRange, newText: "value" }];
      });
    const session = {
      ...sessionWith(() => []),
      adapter: { formatProjectedDocument: format },
      currentDocumentProjection: async () => ({ isCurrent: () => true }),
      documents: new Map(),
    };
    const provider = new CodeFormatProvider(managerWith(session));
    expect((await provider.formatRange(editor, initialRange)).length).toBe(1);
    expect(format).toHaveBeenCalledTimes(1);
    editor.setSelectedBufferRange(otherRange, { autoscroll: false });
    expect(observed()).toBe(false);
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
    expect(await result).toBeNull();
  });
  it("maps formatting edits and editor options", async () => {
    const requests = [];
    const session = sessionWith((method, params) => {
      requests.push({ method, params });
      return [{ range: lspRange(0, 0, 5), newText: "let  " }];
    });
    const provider = new CodeFormatProvider(managerWith(session));
    const edits = await provider.formatFile(stubEditor());
    expect(requests[0].method).toBe("textDocument/formatting");
    expect(requests[0].params.options).toEqual({ tabSize: 2, insertSpaces: true });
    expect(edits).toEqual([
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
    spyOn(first, "request").and.callThrough();
    spyOn(later, "request").and.callThrough();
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
    expect(await provider.formatRanges(editor, ranges)).toBeUndefined();
    expect(first.request).not.toHaveBeenCalled();
    expect(later.request).not.toHaveBeenCalled();
    expect(await provider.formatRange(editor, ranges[0])).toEqual([]);
    expect(first.request.calls.mostRecent().args[0]).toBe("textDocument/rangeFormatting");
    expect(later.request).not.toHaveBeenCalled();
    first.supports = () => true;
    first.request.and.rejectWith(Object.assign(new Error("Method not found"), { code: -32601 }));
    expect(await provider.formatRanges(editor, ranges)).toBeUndefined();
  });
  it("guards a batch by revision without reading full text and forwards cancellation", async () => {
    const controller = new AbortController();
    let started, finish;
    const requesting = new Promise((resolve) => (started = resolve));
    const response = new Promise((resolve) => (finish = resolve));
    const session = sessionWith(() => response);
    const request = spyOn(session, "request").and.callFake((...args) => {
      started(args[2].signal);
      return response;
    });
    const provider = new CodeFormatProvider(managerWith(session));
    let revision = 1;
    const buffer = { getTextRevision: () => revision };
    const editor = {
      ...stubEditor(),
      getBuffer: () => buffer,
      getText: jasmine.createSpy("read full text").and.throwError("unexpected source read"),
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
    expect(await requesting).toBe(controller.signal);
    expect(request.calls.mostRecent().args[0]).toBe("textDocument/rangesFormatting");
    revision++;
    finish([{ range: lspRange(0, 0, 5), newText: "let" }]);
    expect(await pending).toBeNull();
    expect(editor.getText).not.toHaveBeenCalled();
  });
  it("restores adapter-transformed text in formatting edits", async () => {
    const session = {
      ...sessionWith(() => [{ range: lspRange(0, 0, 5), newText: "masked" }]),
      restoreDocumentText: (text) => text.replace("masked", "source"),
    };
    const provider = new CodeFormatProvider(managerWith(session));
    const edits = await provider.formatFile(stubEditor());
    expect(edits[0].newText).toBe("source");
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
    expect(requests).toEqual([]);
    await provider.formatOnType(stubEditor(), { row: 0, column: 1 }, "}");
    expect(requests).toEqual(["textDocument/onTypeFormatting"]);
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
    expect(requests).toEqual(["textDocument/willSaveWaitUntil"]);
    requests.length = 0;
    const withoutWillSave = new CodeFormatProvider(
      managerWith(sessionWith(respond, { textDocumentSync: 2 })),
    );
    await withoutWillSave.formatOnSave(stubEditor());
    expect(requests).toEqual(["textDocument/formatting"]);
  });
  it("declines unsupported features while treating an empty server response as handled", async () => {
    const session = sessionWith(() => []);
    session.supports = (method) => method === "textDocument/formatting";
    spyOn(session, "request").and.callThrough();
    const provider = new CodeFormatProvider(managerWith(session));
    const editor = stubEditor();

    expect(await provider.fileProvider().canFormat(editor)).toBe(true);
    expect(await provider.rangeProvider().canFormat(editor)).toBe(false);
    expect(await provider.onTypeProvider().canFormat(editor)).toBe(false);
    expect(await provider.onSaveProvider().canFormat(editor)).toBe(true);
    expect(
      await provider.formatRange(editor, [
        [0, 0],
        [0, 5],
      ]),
    ).toBeNull();
    expect(session.request).not.toHaveBeenCalled();
    expect(await provider.formatFile(editor)).toEqual([]);
    expect(session.request).toHaveBeenCalledTimes(1);
  });
  it("recognizes save-only servers and honors will-save capability routing", async () => {
    const session = sessionWith(() => [], { textDocumentSync: { willSaveWaitUntil: true } });
    session.supports = (method) => method === "textDocument/willSaveWaitUntil";
    spyOn(session, "request").and.callThrough();
    const provider = new CodeFormatProvider(managerWith(session));
    const editor = stubEditor();

    expect(await provider.fileProvider().canFormat(editor)).toBe(false);
    expect(await provider.onSaveProvider().canFormat(editor)).toBe(true);
    expect(await provider.formatOnSave(editor)).toEqual([]);
    expect(session.request.calls.mostRecent().args[0]).toBe("textDocument/willSaveWaitUntil");

    session.supports = (method) => method === "textDocument/formatting";
    await provider.formatOnSave(editor);
    expect(session.request.calls.mostRecent().args[0]).toBe("textDocument/formatting");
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
    expect(await pending).toBe(false);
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
    session.request = jasmine.createSpy("request").and.callFake((_method, _params, options) => {
      expect(options.signal).toBe(controller.signal);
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
    expect(await pending).toBeNull();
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
    expect(result.text).toBe("formatted");
    expect(result.isCurrent()).toBe(true);
    current = false;
    expect(result.isCurrent()).toBe(false);
    current = true;
    documentController.abort();
    expect(context.signal.aborted).toBe(true);
    expect(result.isCurrent()).toBe(false);
  });
  it("reports a server error instead of treating it as a successful no-op", async () => {
    const provider = new CodeFormatProvider(
      managerWith(
        sessionWith(() => {
          throw new Error("format failed");
        }),
      ),
    );
    await expectAsync(provider.formatFile(stubEditor())).toBeRejectedWithError("format failed");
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
    expect(result.symbolName).toBe("value");
    expect(result.references).toEqual([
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
    spyOn(buffer, "lineForRow").and.throwError("Unexpected full line read");
    const read = spyOn(buffer, "getTextInRange").and.callThrough();
    const provider = new ReferencesProvider(managerWith(sessionWith(() => [])));
    try {
      const position = { row: 0, column: padding.length + 500 };
      const result = await provider.findReferences(editor, position);
      expect(result.symbolName).toBe(name);
      expect(read.calls.count()).toBeGreaterThan(2);
      expect(read.calls.allArgs().every(([[[, start], [, end]]]) => end - start <= 256)).toBeTrue();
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
    expect(await superseded).toBeNull();
    expect((await current).references.length).toBe(1);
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
    expect(message).toBe("server exploded");
  });
  it("resolves null without a capable session", async () => {
    const provider = new ReferencesProvider(managerWith(null));
    expect(await provider.findReferences(stubEditor(), { row: 0, column: 0 })).toBeNull();
    expect(provider.isEditorSupported(stubEditor())).toBe(false);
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
    expect(result.references.map((reference) => reference.range[0][0])).toEqual([0, 2, 4]);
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
    expect(asked).toEqual(["checker:textDocument/formatting"]);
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
      await expectAsync(rename()).toBeRejectedWithError(/document version changed/);
      document.version = 3;
      const result = await rename();
      expect(result.outcome).toBe("edits");
      expect(result.edits.get(filePath)).toEqual([
        {
          oldRange: [
            [0, 6],
            [0, 11],
          ],
          newText: "renamed",
        },
      ]);
      expect(result.isCurrent()).toBe(true);
      target.insertText("// edited\n");
      expect(result.isCurrent()).toBe(false);
      result.dispose();
      expect(target.getText()).not.toContain("renamed");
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
    expect(result).toEqual({ outcome: "applied", paths: [filePath] });
    expect(applied).toEqual(["Rename to next"]);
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
    expect(await provider.rename(stubEditor(), { row: 0, column: 8 }, "next")).toEqual({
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
        expect(options.isCurrent()).toBe(true);
        options.beforeMutation();
        controller.abort();
        expect(options.signal.aborted).toBe(false);
        expect(options.isCurrent()).toBe(true);
        return true;
      },
    });
    const provider = new RefactorProvider(manager);
    expect(
      await provider.rename(stubEditor(), { row: 0, column: 8 }, "next", {
        signal: controller.signal,
        isCurrent: () => !controller.signal.aborted,
      }),
    ).toEqual({ outcome: "applied", paths: [filePath] });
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
        expect(result.edits.size).toBe(0);
        expect(result.orderedEdits.get(filePath)).toEqual([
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
    expect(result.outcome).toBe("edits");
    expect(result.resourceOperations).toBe(true);
    expect([...result.edits.keys()]).toEqual([filePath]);
    expect(applied).toEqual([]);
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
      expect(result).toEqual(expected);
    }
  });

  it("finds the default rename range at an identifier boundary in a long line", async () => {
    const padding = " ".repeat(100_000);
    const name = "value_42$";
    const buffer = new TextBuffer({ text: `${padding}${name};${padding}` });
    const editor = { ...stubEditor(), getBuffer: () => buffer };
    spyOn(buffer, "lineForRow").and.throwError("Unexpected full line read");
    const read = spyOn(buffer, "getTextInRange").and.callThrough();
    const session = sessionWith(() => ({ defaultBehavior: true }), {
      renameProvider: { prepareProvider: true },
    });
    const provider = new RefactorProvider(managerWith(session));
    try {
      const position = { row: 0, column: padding.length + name.length };
      expect(await provider.prepareRename(editor, position)).toEqual({
        range: [
          [0, padding.length],
          [0, position.column],
        ],
      });
      expect(read.calls.count()).toBe(2);
      expect(read.calls.allArgs().every(([[[, start], [, end]]]) => end - start <= 256)).toBeTrue();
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
    expect(await provider.prepareRename(editor, { row: 0, column: 8 })).toBeNull();
    await provider.rename(editor, { row: 0, column: 8 }, "next");
    expect(asked).toEqual(["first:textDocument/rename"]);

    first.supports = () => false;
    expect(await provider.prepareRename(editor, { row: 0, column: 8 })).toEqual({
      range: [
        [0, 6],
        [0, 11],
      ],
    });
    expect(asked[1]).toBe("second:textDocument/prepareRename");
  });
  it("does not prepare a rename while the rename feature is disabled", async () => {
    const session = sessionWith(() => lspRange(0, 6, 11), {
      renameProvider: { prepareProvider: true },
    });
    session.supports = () => false;
    spyOn(session, "request").and.callThrough();
    const provider = new RefactorProvider(managerWith(session));

    expect(await provider.prepareRename(stubEditor(), { row: 0, column: 8 })).toBeNull();
    expect(session.request).not.toHaveBeenCalled();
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
    expect(requests[0].params.context.diagnostics).toEqual([diagnostic]);
    expect(requests[0].params.context.diagnostics[0].data).toBe(diagnostic.data);
    expect(requests[0].params.range).toEqual(diagnostic.range);
    expect(intentions.map((item) => item.title)).toEqual([
      "Preferred fix",
      "Quick fix",
      "Refactor",
      "Run tool",
    ]);
    expect(intentions.map((item) => item.priority)).toEqual([100, 80, 60, 40]);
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
    expect(calls[0]).toEqual({
      method: "workspace/executeCommand",
      params: { command: "tool.run", arguments: [1] },
    });
    calls.length = 0;
    await provider.applyAction(session, { title: "Lazy", kind: "quickfix" });
    expect(calls[0].method).toBe("codeAction/resolve");
    expect(applied).toEqual(["Lazy"]);
  });

  it("does not execute a code-action command after its workspace edit fails", async () => {
    const session = sessionWith(() => null);
    spyOn(session, "request").and.callThrough();
    const manager = managerWith(session, { applyWorkspaceEdit: async () => false });
    const provider = new IntentionsProvider(manager);

    await provider.applyAction(session, {
      title: "Unsafe follow-up",
      edit: { documentChanges: [] },
      command: { command: "tool.run", arguments: [1] },
    });

    expect(session.request).not.toHaveBeenCalled();
  });
});
