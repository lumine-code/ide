const DocumentFeatures = require("../lib/document-features");
const ProviderFacades = require("../lib/provider-facades");
const C = require("../lib/converters");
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
    setSelectedBufferRanges: jasmine.createSpy("setSelectedBufferRanges"),
    foldBufferRange: jasmine.createSpy("foldBufferRange"),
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
  activeSessionForFeature: jasmine
    .createSpy("activeSessionForFeature")
    .and.callFake(async () => session),
  uriForEditor: () => "file:///C:/project/file.js",
  resolveUri: (uri) => (uri.startsWith("file:") ? { kind: "file", path: uri } : null),
  showDocument: jasmine.createSpy("showDocument").and.resolveTo({ success: true }),
  applyWorkspaceEdit: jasmine.createSpy("applyWorkspaceEdit").and.resolveTo(true),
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
    const activation = { isCurrent: () => true, dispose: jasmine.createSpy("dispose activation") };
    const capture = spyOn(lumine.workspace, "capturePaneActivation").and.returnValue(activation);
    const context = spyOn(lumine.workspace, "resolveCommandContext").and.returnValue({
      documentPane,
      documentItem,
      window,
    });
    const session = makeSession(
      (method) => {
        if (method === "textDocument/documentLink") return [source];
        if (method === "documentLink/resolve") {
          expect(capture).toHaveBeenCalledOnceWith(documentPane);
          return resolution.promise;
        }
        return null;
      },
      { "textDocument/documentLink": { resolveProvider: true } },
    );
    const manager = makeManager(session);
    manager.showDocument.and.returnValue(revealed.promise);
    features = new DocumentFeatures(manager);

    const suggestion = await facades.hyperclick.getSuggestionForWord(editor, "link", {
      start: { row: 0, column: 0 },
      end: { row: 0, column: 4 },
    });
    await facades.hyperclick.getSuggestionForWord(editor, "link", [
      [0, 0],
      [0, 4],
    ]);

    expect(suggestion.range).toEqual([
      [0, 0],
      [0, 4],
    ]);
    expect(session.requests.map(({ method }) => method)).toEqual(["textDocument/documentLink"]);

    const opening = suggestion.callback();
    expect(context).toHaveBeenCalledOnceWith(editor.getElement());
    expect(capture).toHaveBeenCalledOnceWith(documentPane);
    expect(activation.dispose).not.toHaveBeenCalled();
    context.and.returnValue({ documentPane: {}, documentItem: {}, window: {} });
    resolution.resolve({ ...source, target: "file:///C:/project/target.js" });
    await flushMicrotasks();
    expect(manager.showDocument).toHaveBeenCalledTimes(1);
    expect(activation.dispose).not.toHaveBeenCalled();
    revealed.resolve({ success: true });
    expect(await opening).toBe(true);
    expect(session.requests.map(({ method }) => method)).toEqual([
      "textDocument/documentLink",
      "documentLink/resolve",
    ]);
    expect(context).toHaveBeenCalledTimes(1);
    expect(activation.dispose).toHaveBeenCalledTimes(1);
    const [params, navigation] = manager.showDocument.calls.argsFor(0);
    expect(params).toEqual({ uri: "file:///C:/project/target.js", takeFocus: true });
    expect(navigation.documentPane).toBe(documentPane);
    expect(navigation.documentItem).toBe(documentItem);
    expect(navigation.window).toBe(window);
    expect(navigation.activation).toBe(activation);
    expect(navigation.isCurrent()).toBeTrue();
  });

  it("releases an abandoned hover without cancelling another wait for the same session", async () => {
    const ready = Promise.withResolvers();
    const session = makeSession(() => []);
    const manager = makeManager(session);
    manager.activeSessionForFeature.and.returnValue(ready.promise);
    features = new DocumentFeatures(manager);
    const controller = new AbortController();
    const abandoned = features.documentLinks(editor, controller.signal);
    const next = features.documentLinks(editor);
    controller.abort();
    expect(await abandoned).toBeNull();
    expect(manager.activeSessionForFeature.calls.argsFor(0)[3].signal.aborted).toBeTrue();
    expect(manager.activeSessionForFeature.calls.argsFor(1)[3].signal.aborted).toBeFalse();
    ready.resolve(session);
    expect((await next).links).toEqual([]);
    expect(session.requests.length).toBe(1);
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
    expect(await abandoned).toBeUndefined();
    expect(session.requests[0].options.signal.aborted).toBeTrue();
    expect(session.requests[0].options.editor).toBe(editor);
    expect((await current).callback).toEqual(jasmine.any(Function));
    expect(session.requests[1].options.signal.aborted).toBeFalse();
    second.abort();
    pending.resolve([]);
    await flushMicrotasks();
    expect((await lookup()).callback).toEqual(jasmine.any(Function));
    expect(session.requests.length).toBe(2);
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
        expect(session.requests[0].options.signal.aborted).toBeTrue();
        expect(await request).toBeNull();
        resolve([source]);
        expect(features.linkCaches.get(editor)).toBeUndefined();
        expect((await features.documentLinks(editor)).links).toEqual([source]);
        expect(calls).toBe(2);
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
      expect(session.requests.at(-1).options.signal.aborted).toBeTrue();
      expect(await click).toBe(false);
      resolve({ ...source, target: "file:///C:/project/target.js" });
      expect(manager.showDocument).not.toHaveBeenCalled();
      expect(await suggestion.callback()).toBe(false);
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
    expect(session.requests[0].options.signal.aborted).toBeTrue();
    expect(await request).toBeNull();
    resolve([{ range: lspRange(0, 0, 4), target: "https://example.com" }]);
    expect(await features.documentLinks(editor)).toBeNull();
  });

  it("does not hand an arbitrary server URI to an operating-system protocol handler", async () => {
    const session = makeSession(() => null);
    features = new DocumentFeatures(makeManager(session));
    spyOn(lumine.shell, "openExternal");

    expect(
      await features.followDocumentLink(features.commandContext(editor), {
        range: lspRange(0, 0, 4),
        target: "command:run-arbitrary-code",
      }),
    ).toBe(false);
    expect(lumine.shell.openExternal).not.toHaveBeenCalled();
  });

  it("opens a mailto document link and reports shell failures", async () => {
    const session = makeSession(() => null);
    features = new DocumentFeatures(makeManager(session));
    const error = new Error("no mail client");
    spyOn(lumine.shell, "openExternal").and.rejectWith(error);
    spyOn(lumine.notifications, "addWarning");

    expect(
      await features.followDocumentLink(features.commandContext(editor), {
        range: lspRange(0, 0, 4),
        target: "mailto:issues@example.com",
      }),
    ).toBe(false);
    expect(lumine.notifications.addWarning).toHaveBeenCalledWith(
      "Unable to open the language server link.",
      { detail: error.message, dismissable: true },
    );
  });

  it("reports a failed lazy document-link resolution without rejecting the click", async () => {
    const session = makeSession(() => Promise.reject(new Error("link expired")));
    features = new DocumentFeatures(makeManager(session));
    const warning = spyOn(lumine.notifications, "addWarning");

    const source = { session, canResolve: true, ...features.commandContext(editor) };
    expect(await features.followDocumentLink(source, { data: 7 })).toBe(false);
    expect(warning).toHaveBeenCalledWith("Language server request 'documentLink/resolve' failed.", {
      detail: "link expired",
      dismissable: true,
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

    expect(await features.foldRanges(editor)).toBe(true);

    expect(editor.foldBufferRange.calls.allArgs()).toEqual([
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
    const warning = spyOn(lumine.notifications, "addWarning");

    expect(await features.foldRanges(editor)).toBe(false);

    expect(warning).toHaveBeenCalledWith(
      "Language server request 'textDocument/foldingRange' failed.",
      {
        detail: "server busy",
        dismissable: true,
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

    expect(await features.expandSelectionRanges(editor)).toBe(true);

    expect(editor.setSelectedBufferRanges).toHaveBeenCalledWith(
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

    expect(await features.selectLinkedRanges(editor)).toBe(true);

    expect(editor.setSelectedBufferRanges).toHaveBeenCalledWith(
      [C.rangeFromLsp(lspRange(0, 1, 3)), C.rangeFromLsp(lspRange(2, 4, 6))],
      { autoscroll: true },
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
      expect(await Promise.race([requested.promise, pending.then(() => null)])).toEqual([
        { line: 0, character: 2 },
        { line: 0, character: 6 },
      ]);
      activeEditor.setSelectedBufferRanges([second, first], { autoscroll: false });
      response.resolve([{ range: lspRange(0, 0, 3) }, { range: lspRange(0, 4, 7) }]);
      expect(await pending).toBe(false);
      expect(activeEditor.getSelectedBufferRanges().map((range) => range.serialize())).toEqual([
        second,
        first,
      ]);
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
    const model = { update: jasmine.createSpy("update").and.resolveTo() };
    const host = {
      getModel: () => model,
      show: jasmine.createSpy("show"),
      destroy: jasmine.createSpy("destroy"),
    };
    spyOn(lumine.workspace, "addSelectList").and.callFake((options) => {
      listOptions = options;
      return host;
    });
    features = new DocumentFeatures(manager);

    expect(await features.colorPresentations(editor)).toBe(true);

    const item = model.update.calls.mostRecent().args[0].items[0];
    expect(item.presentation).toBe(presentation);
    expect(host.show).toHaveBeenCalled();
    expect(listOptions.actions[0].disposition).toBe("complete");
    await listOptions.commands["ide:apply-color-presentation"].didDispatch({
      detail: { item },
    });
    expect(manager.applyWorkspaceEdit).toHaveBeenCalledWith(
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
    );
  });
});
