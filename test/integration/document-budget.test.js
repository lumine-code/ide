const { describe, beforeEach, mock, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const { MAX_STRING_LENGTH } = require("node:buffer").constants;
const path = require("node:path");
const C = require("../../lib/protocol/converters");
const LanguageServerManager = require("../../lib/language-server-manager");
const SessionDocuments = require("../../lib/session/session-documents");
const CompletionProvider = require("../../lib/completion-provider");
const RefreshingProvider = require("../../lib/providers/refreshing-provider");
const documentRequest = require("../../lib/documents/document-request");
const Budget = require("../../lib/documents/document-budget");
const { prepareMessage, TextLength } = require("../../lib/protocol/message-budget");

describe("language-server document allocation budgets", () => {
  const MIB = 1024 * 1024;
  const uri = "file:///document-budget/source.txt";
  let manager, session, documents, editor, provider;
  const waitForSync = () => documents.waitForDocumentSync(documents.items.get(uri));
  const messages = (method) =>
    globalThis.callArgs(session.connection.notify).filter(([name]) => name === method);

  beforeEach(async () => {
    const grammar = await lumine.packages.activatePackage("language-text");
    await grammar.resourceLoadPromise;
    lumine.config.set(Budget.SETTING, 1);
    editor = lumine.workspace.buildTextEditor();
    editor.setText("small source");
    // Resource registration can finish before the editor's Tree-sitter load.
    // Settle it before budget mocks and teardown can retire this grammar.
    assert.ok(await editor.whenGrammarSettled(), "plain text grammar should be ready");
    manager = new LanguageServerManager();
    mock.method(manager, "uriForEditor", () => uri);
    session = {
      state: "running",
      adapter: {},
      capabilities: { textDocumentSync: 2 },
      diagnosticTimers: new Map(),
      manager,
      connection: { notify: mock.fn(async () => {}) },
      supports: () => false,
      scheduleDiagnostics() {},
      scheduleWorkspaceDiagnostics() {},
      clearDiagnosticReportsForUri() {},
      notify(method, params) {
        return this.connection.notify(method, params);
      },
    };
    documents = new SessionDocuments(session);
    session.documents = documents.items;
    session.detachEditor = (item) => documents.detachEditor(item);
    session.openEditor = (item) => documents.openEditor(item);
    const allSessionsResult = [session];
    mock.method(manager, "allSessions", () => allSessionsResult);
    mock.method(manager, "attachEditor", (item) => documents.openEditor(item));
    manager.activate();
    manager.watchEditor(editor);
  });

  afterEach(() => {
    provider?.dispose();
    provider = null;
    manager.tearingDown = true;
    manager.subscriptions.dispose();
    manager.unloadSubscription?.dispose();
    for (const subscription of manager.editorSubscriptions.values()) subscription.dispose();
    manager.editorSubscriptions.clear();
    documents.dispose();
    manager.emitter.dispose();
    editor.destroy();
    lumine.config.set(Budget.SETTING, 32);
  });

  it("refuses oversized initial text and request snapshots before any full-text read", async () => {
    editor.setText("x".repeat(MIB + 1));
    const read = mock.method(editor, "getText", () => {
      throw new Error("oversized read");
    });
    await documents.openEditor(editor);
    assert.equal(documents.items.size, 0);
    assert.equal(messages("textDocument/didOpen").length, 0);
    assert.equal(documents.requestDocumentSnapshots().size, 0);
    assert.equal(
      await documentRequest(manager, editor, { method: "textDocument/hover" }, () => true),
      null,
    );
    assert.equal(read.mock.callCount(), 0);
    assert.equal(manager.documentAvailabilityForEditor(editor).reason, "size-limit");
  });

  it("closes stale text on growth, clears cached source and automatically reopens after shrink", async () => {
    await documents.openEditor(editor);
    const document = documents.items.get(uri);
    const availability = [];
    manager.onDidChangeDocumentAvailability((event) => availability.push(event.available));
    editor.setText("x".repeat(MIB + 1));
    assert.equal(documents.items.size, 0);
    assert.equal(messages("textDocument/didClose").length, 1);
    assert.equal(messages("textDocument/didChange").length, 0);
    assert.equal(document.source, null);
    assert.equal(document.projection, null);
    editor.setText("recovered source");
    await waitForSync();
    assert.equal(messages("textDocument/didOpen").length, 2);
    assert.equal(messages("textDocument/didOpen").at(-1)[1].textDocument.text, "recovered source");
    assert.deepEqual(availability, [false, true]);
  });

  it("reevaluates configured budgets without changing the grammar", async () => {
    lumine.config.set(Budget.SETTING, 2);
    editor.setText("x".repeat(MIB + 1));
    await documents.openEditor(editor);
    const grammar = editor.getGrammar();
    lumine.config.set(Budget.SETTING, 1);
    assert.equal(documents.items.size, 0);
    assert.equal(messages("textDocument/didClose").length, 1);
    lumine.config.set(Budget.SETTING, 2);
    await waitForSync();
    assert.equal(messages("textDocument/didOpen").length, 2);
    assert.equal(editor.getGrammar(), grammar);
  });

  it("retires the shared size observer with the last split and watches new files once", () => {
    const first = manager.budgetSubscription;
    const removed = mock.method(first, "dispose");
    const split = editor.copy();
    const refresh = mock.method(manager, "refreshDocumentAvailability");
    manager.watchEditor(split);
    manager.watchEditor(split);
    assert.ok(manager.budgetSubscription === first, "only one observer for both views");
    editor.destroy();
    assert.equal(removed.mock.callCount(), 0);
    assert.equal(manager.editorSubscriptions.size, 1);
    refresh.mock.resetCalls();
    lumine.config.set(Budget.SETTING, 2);
    assert.equal(refresh.mock.callCount(), 1);
    assert.ok(
      refresh.mock.calls[0].arguments[0] === split,
      "change goes only to the remaining split",
    );
    split.destroy();
    assert.equal(removed.mock.callCount(), 1);
    assert.equal(manager.editorSubscriptions.size, 0);
    refresh.mock.resetCalls();
    lumine.config.set(Budget.SETTING, 3);
    assert.equal(refresh.mock.callCount(), 0);
    const next = lumine.workspace.buildTextEditor();
    try {
      manager.watchEditor(next);
      assert.ok(
        manager.budgetSubscription && manager.budgetSubscription !== first,
        "new editor starts a fresh watch",
      );
      refresh.mock.resetCalls();
      lumine.config.set(Budget.SETTING, 4);
      assert.equal(refresh.mock.callCount(), 1);
      assert.ok(
        refresh.mock.calls[0].arguments[0] === next,
        "change goes to the replacement editor",
      );
    } finally {
      next.destroy();
    }
    assert.equal(removed.mock.callCount(), 1);
  });

  it("keeps a budget notification that closes the last file out of a replacement watch", () => {
    const next = lumine.workspace.buildTextEditor();
    const refresh = mock.method(manager, "refreshDocumentAvailability", (target) => {
      if (target === editor) {
        editor.destroy();
        manager.watchEditor(next);
      }
    });
    try {
      lumine.config.set(Budget.SETTING, 2);
      assert.equal(refresh.mock.callCount(), 1);
      assert.ok(refresh.mock.calls[0].arguments[0] === editor, "only the original watch ran");
      lumine.config.set(Budget.SETTING, 3);
      assert.equal(refresh.mock.callCount(), 2);
      assert.ok(
        refresh.mock.calls[1].arguments[0] === next,
        "the new watch handles the next change",
      );
    } finally {
      next.destroy();
    }
  });

  it("checks a shared budget once and keeps watching after the original view closes", () => {
    const original = lumine.workspace.buildTextEditor();
    original.setText("source");
    const split = original.copy();
    const buffer = original.getBuffer();
    const subscribe = mock.method(buffer, "onDidChangeText");
    manager.watchEditor(original);
    manager.watchEditor(split);
    assert.equal(subscribe.mock.callCount(), 1);
    const dispose = mock.method(subscribe.mock.calls.at(-1).result, "dispose");
    const refresh = mock.method(manager, "refreshDocumentAvailability");
    mock.method(manager, "reattachEditor", async () => {});
    const withinBudget = mock.method(buffer, "canMaterializeText", () => true);
    const availability = mock.fn();
    const edge = manager.onDidChangeDocumentAvailability(availability);
    // Keep the emitter alive so only the manager can release its subscription.
    buffer.retain();
    try {
      split.setText("ordinary edit");
      assert.equal(refresh.mock.callCount(), 0);
      assert.equal(availability.mock.callCount(), 0);

      withinBudget.mock.mockImplementation(() => false);
      split.setText("outside budget");
      assert.deepEqual(globalThis.callArgs(refresh), [[original], [split]]);
      assert.deepEqual(
        globalThis.callArgs(availability).map(([event]) => [event.editor, event.available]),
        [
          [original, false],
          [split, false],
        ],
      );
      original.destroy();
      assert.equal(dispose.mock.callCount(), 0);
      refresh.mock.resetCalls();
      availability.mock.resetCalls();

      withinBudget.mock.mockImplementation(() => true);
      split.setText("back within budget");
      assert.deepEqual(globalThis.callArgs(refresh), [[split]]);
      assert.equal(availability.mock.callCount(), 1);
      assert.equal(availability.mock.calls[0].arguments[0].editor, split);
      assert.equal(availability.mock.calls[0].arguments[0].available, true);
      split.destroy();
      assert.equal(buffer.isDestroyed(), false);
      assert.equal(dispose.mock.callCount(), 1);
    } finally {
      edge.dispose();
      original.destroy();
      split.destroy();
      buffer.release();
    }
  });

  it("routes an exclusive diagnostic once through a surviving attached editor", () => {
    const split = editor.copy();
    session.adapter.exclusiveGroup = "test-group";
    session.documents.set(uri, { editor, editors: new Map([[split]]) });
    const select = mock.method(manager, "adapterSelected", () => true);
    const resolve = mock.method(manager, "editorForDiagnosticUri");
    try {
      editor.destroy();
      assert.equal(manager.publishDiagnostics(session, { uri, diagnostics: [] }), true);
      assert.deepEqual(globalThis.callArgs(resolve), [[session, uri]]);
      assert.deepEqual(globalThis.callArgs(select), [[session.adapter, split]]);
      split.destroy();
      assert.equal(manager.publishDiagnostics(session, { uri, diagnostics: [] }), false);
    } finally {
      session.documents.delete(uri);
      split.destroy();
    }
  });

  it("looks up file candidates without scanning unrelated editors or folding protocol case", () => {
    const filePath = path.resolve("document-budget", "source.js");
    const alias = { getPath: () => path.resolve("document-budget", "Source.js") };
    const target = { getPath: () => filePath };
    const getTextEditorsForPathResult = [alias, target];
    const lookup = mock.method(
      lumine.workspace,
      "getTextEditorsForPath",
      () => getTextEditorsForPathResult,
    );
    const scan = mock.method(lumine.workspace, "getTextEditors", () => {
      throw new Error("all editor scan");
    });

    assert.equal(manager.editorForDiagnosticUri(session, C.pathToUri(filePath)), target);
    assert.deepEqual(globalThis.callArgs(lookup), [[filePath]]);
    assert.equal(scan.mock.callCount(), 0);
  });

  it("resolves untitled identities and ignores unrouted URIs without querying the file index", () => {
    const untitledUri = manager.workspaceDocuments.uriForEditor(editor);
    const fileLookup = mock.method(lumine.workspace, "getTextEditorsForPath", () => {});
    const scan = mock.method(lumine.workspace, "getTextEditors", () => {
      throw new Error("all editor scan");
    });

    assert.equal(manager.editorForDiagnosticUri(session, untitledUri), editor);
    assert.equal(manager.editorForDiagnosticUri(session, "unrouted:document"), undefined);
    assert.equal(fileLookup.mock.callCount(), 0);
    assert.equal(scan.mock.callCount(), 0);
  });

  it("retires every report of the old buffer at alias handoff and the new report at final close", async () => {
    const folder = path.resolve("document-budget");
    const originalUri = C.pathToUri(path.join(folder, "source.js"));
    const aliasUri = C.pathToUri(path.join(folder, "Source.js"));
    const workspaceUri = C.pathToUri(path.join(folder, "other.js"));
    const alias = lumine.workspace.buildTextEditor();
    alias.setText("distinct alias source");
    manager.uriForEditor.mock.mockImplementation((candidate) =>
      candidate === alias ? aliasUri : originalUri,
    );
    documents.items.caseSensitiveFileNames = false;
    const reports = [];
    const subscription = manager.onDidPublishDiagnostics((entry) => reports.push(entry));
    const finding = { message: "diagnostic" };
    const publish = (uri) => manager.publishDiagnostics(session, { uri, diagnostics: [finding] });
    try {
      await documents.openEditor(editor);
      assert.equal(publish(originalUri), true);
      assert.equal(publish(aliasUri), true);
      assert.equal(publish(workspaceUri), true);
      const byUri = manager.diagnostics.get(session);
      assert.equal(
        manager.diagnosticSources.get(byUri.get(C.uriKey(aliasUri))).buffer,
        editor.getBuffer(),
      );

      reports.length = 0;
      await documents.openEditor(alias);
      assert.deepEqual(
        reports.map(({ uri, diagnostics }) => [uri, diagnostics]),
        [
          [originalUri, []],
          [aliasUri, []],
        ],
      );
      assert.equal(byUri.has(C.uriKey(workspaceUri)), true);
      assert.equal(publish(aliasUri), true);
      assert.equal(
        manager.diagnosticSources.get(byUri.get(C.uriKey(aliasUri))).buffer,
        alias.getBuffer(),
      );

      reports.length = 0;
      editor.destroy();
      assert.deepEqual(reports, []);
      alias.destroy();
      assert.deepEqual(
        reports.map(({ uri, diagnostics }) => [uri, diagnostics]),
        [[aliasUri, []]],
      );
      assert.equal(byUri.has(C.uriKey(aliasUri)), false);
      assert.equal(byUri.has(C.uriKey(workspaceUri)), true);
      assert.equal(messages("textDocument/didClose").length, 1);
    } finally {
      subscription.dispose();
      alias.destroy();
    }
  });

  it("does not read old changes or full-sync text after a document becomes unavailable", async () => {
    session.capabilities.textDocumentSync = 1;
    await documents.openEditor(editor);
    const document = documents.items.get(uri);
    mock.method(editor.getBuffer(), "canMaterializeText", () => false);
    const read = mock.method(editor, "getText", () => {
      throw new Error("oversized full sync");
    });
    documents.changeDocument(document, {
      get changes() {
        throw new Error("materialized changes");
      },
    });
    assert.equal(read.mock.callCount(), 0);
    assert.equal(messages("textDocument/didChange").length, 0);
    assert.equal(messages("textDocument/didClose").length, 1);
  });

  it("synchronizes dense edit batches as one complete snapshot within the budget", async () => {
    editor.setText("ab".repeat(5000));
    await documents.openEditor(editor);
    session.connection.notify.mock.resetCalls();
    editor.getBuffer().setTextInIndependentRanges(
      Array.from({ length: 5000 }, (_, index) => ({
        range: [
          [0, index * 2],
          [0, index * 2 + 1],
        ],
        text: "z",
      })),
    );
    await waitForSync();
    const changes = messages("textDocument/didChange");
    assert.equal(changes.length, 1);
    assert.deepEqual(changes[0][1].contentChanges, [{ text: "zb".repeat(5000) }]);
  });

  it("bounds queued insertions across transactions and resumes incremental sync", async () => {
    session.adapter.getDocumentProjection = (item) => {
      const source = item.getText();
      return { isIdentity: true, source, text: source, isCurrent: () => true };
    };
    await documents.openEditor(editor);
    const length = MIB / 2 + 1;
    editor.setText("x".repeat(length));
    editor.setText("y".repeat(length));
    await waitForSync();
    const changes = messages("textDocument/didChange");
    assert.equal(changes.length, 1);
    assert.equal(changes[0][1].textDocument.version, 3);
    assert.equal(changes[0][1].contentChanges.length, 1);
    assert.equal(changes[0][1].contentChanges[0].range, undefined);
    assert.ok(changes[0][1].contentChanges[0].text === editor.getText(), "Latest full text");

    editor.setTextInBufferRange(
      [
        [0, 0],
        [0, 1],
      ],
      "z",
    );
    await waitForSync();
    const latest = messages("textDocument/didChange").at(-1)[1];
    assert.equal(latest.textDocument.version, 4);
    assert.equal(latest.contentChanges[0].rangeLength, 1);
    assert.equal(latest.contentChanges[0].text, "z");
  });

  it("keeps the runtime string limit even when the soft budget is raised", () => {
    lumine.config.set(Budget.SETTING, 4096);
    const shim = {
      getGrammar: () => editor.getGrammar(),
      getBuffer: () => ({ getLength: () => MAX_STRING_LENGTH + 1 }),
      getText() {
        throw new Error("metadata check read text");
      },
    };
    assert.equal(Budget.textLimit(), Budget.transportTextLimit());
    assert.ok(Budget.textLimit() < MAX_STRING_LENGTH);
    assert.equal(Budget.canSynchronizeEditor(shim), false);
  });

  it("bounds worst-case control-character JSON expansion before encoding", () => {
    const runtimeLimit = 128;
    const envelope = 8;
    const limit = Budget.transportTextLimit(runtimeLimit, envelope);
    const text = "\u0000".repeat(limit);
    assert.ok(JSON.stringify(text).length + envelope - 2 <= runtimeLimit);
    assert.doesNotThrow(() => Budget.assertTransportUnits(text.length, runtimeLimit, envelope));
    let failure;
    try {
      Budget.assertTransportUnits(text.length + 1, runtimeLimit, envelope);
    } catch (error) {
      failure = error;
    }
    assert.equal(failure?.code, "IDE_DOCUMENT_SIZE_LIMIT");
  });

  it("preflights combined text, metadata and collections without serializing huge strings", () => {
    assert.throws(() =>
      prepareMessage(
        { cells: [new TextLength(1000), new TextLength(1000)] },
        { maxUnits: 10000, allowTextLengths: true },
      ),
    );
    assert.throws(() => prepareMessage({ metadata: "\0".repeat(1000) }, { maxUnits: 1000 }));
    assert.throws(() => prepareMessage(new Array(1000), { maxValues: 100 }));
    const value = JSON.parse('{"__proto__":{"x":1},"empty":[null],"text":"\\u0000"}');
    assert.equal(JSON.stringify(prepareMessage(value).value), JSON.stringify(value));
  });

  it("preserves native JSON conversion for boxed primitives and function-valued toJSON", () => {
    const text = new String("original");
    text.valueOf = () => "changed";
    const bool = new Boolean(false);
    bool.valueOf = () => true;
    const callable = Object.assign(function () {}, {
      toJSON() {
        return 7;
      },
    });
    const value = { text, bool, callable };
    assert.equal(JSON.stringify(prepareMessage(value).value), JSON.stringify(value));
    assert.throws(() => prepareMessage({ value: Object(1n) }), TypeError);
    let reads = 0;
    const custom = {
      get toJSON() {
        reads++;
        return () => ({ value: "once" });
      },
    };
    assert.equal(JSON.stringify(prepareMessage(custom).value), '{"value":"once"}');
    assert.equal(reads, 1);
    const tagged = { [Symbol.toStringTag]: "String", value: "data" };
    assert.equal(JSON.stringify(prepareMessage(tagged).value), JSON.stringify(tagged));
    const number = new Number(1);
    number.valueOf = () => 1n;
    assert.throws(() => prepareMessage(number), TypeError);
  });

  it("clears cached completion items when size eligibility changes", async () => {
    const completionSession = {
      supports: () => true,
      capabilityOptions: () => ({}),
      request: async () => [{ label: "completion" }],
    };
    provider = new CompletionProvider({
      addCapabilityFragment() {},
      activeSessionsForEditor: async () => [completionSession],
      uriForEditor: () => uri,
    });
    await provider.getSuggestions({
      editor,
      bufferPosition: { row: 0, column: 1 },
      prefix: "s",
      activatedManually: true,
    });
    assert.equal(provider.cache.entries.get(completionSession).items.length, 1);
    editor.setText("x".repeat(MIB + 1));
    assert.equal(provider.cache, null);
    assert.equal(provider.cacheSubscription, null);
  });

  it("still keeps None unavailable after a budget increase", async () => {
    editor.setGrammar(lumine.grammars.nullGrammar);
    lumine.config.set(Budget.SETTING, 4096);
    await documents.openEditor(editor);
    assert.equal(documents.items.size, 0);
    assert.equal(manager.documentAvailabilityForEditor(editor).reason, "no-grammar");
  });

  it("retires pending projections across growth and resumes with a fresh source generation", async () => {
    documents.closeDocument(uri);
    session.connection.notify.mock.resetCalls();
    mock.method(editor, "whenGrammarSettled", async () => true);
    const projecting = Promise.withResolvers();
    const oldProjection = Promise.withResolvers();
    session.adapter.getDocumentProjection = mock.fn(() => ({
      text: editor.getText(),
      isCurrent: () => true,
    }));
    session.adapter.getDocumentProjection.mock.mockImplementationOnce((_editor, { signal }) => {
      projecting.resolve(signal);
      return oldProjection.promise;
    });
    const oldOpen = documents.openEditor(editor);
    const oldSignal = await projecting.promise;
    assert.equal(oldSignal.aborted, false);
    editor.setText("x".repeat(MIB + 1));
    assert.equal(oldSignal.aborted, true);
    await oldOpen;
    assert.equal(messages("textDocument/didOpen").length, 0);

    editor.setText("fresh source");
    await waitForSync();
    const current = documents.items.get(uri);
    oldProjection.resolve({ text: "obsolete", isCurrent: () => true });
    await waitForSync();
    assert.equal(documents.items.get(uri), current);
    assert.equal(current.projection.text, "fresh source");
    const opened = messages("textDocument/didOpen");
    assert.equal(opened.length, 1);
    assert.equal(opened[0][1].textDocument.text, "fresh source");
  });

  it("rejects oversized adapter output before publishing any open frame", async () => {
    session.adapter.transformDocumentText = () => "x".repeat(MIB + 1);
    await assert.rejects(
      documents.openEditor(editor),
      (actualError) =>
        actualError != null && isDeepStrictEqual(actualError.code, "IDE_DOCUMENT_SIZE_LIMIT"),
    );
    assert.equal(documents.items.size, 0);
    assert.equal(messages("textDocument/didOpen").length, 0);
    assert.equal(messages("textDocument/didClose").length, 0);
    assert.equal(manager.documentAvailabilityForEditor(editor).reason, "size-limit");
    lumine.config.set(Budget.SETTING, 2);
    await waitForSync();
    assert.equal(messages("textDocument/didOpen").length, 1);
  });

  it("retires an oversized transformation when only the source path revision changes", () => {
    const read = mock.method(editor, "getText", () => {
      throw new Error("unnecessary source read");
    });
    const buffer = editor.getBuffer();
    let revision = buffer.getPathRevision();
    mock.method(buffer, "getPathRevision", () => revision);
    assert.throws(() => Budget.assertTextBudget("x".repeat(MIB + 1), editor));
    assert.equal(Budget.editorAvailable(editor), false);
    revision += 2;
    assert.equal(Budget.editorAvailable(editor), true);
    assert.equal(read.mock.callCount(), 0);
  });

  it("invalidates rendered provider state on budget changes without copying text", () => {
    lumine.config.set(Budget.SETTING, 2);
    editor.setText("x".repeat(MIB + 1));
    provider = new RefreshingProvider(manager, {}, "budget-test");
    provider.invalidateEditor = mock.fn();
    const invalidate = mock.fn();
    provider.onDidInvalidate(invalidate);
    const current = provider.captureEditor(editor);
    const read = mock.method(editor, "getText", () => {
      throw new Error("unavailable provider copied text");
    });
    assert.equal(current(), true);
    lumine.config.set(Budget.SETTING, 1);
    assert.equal(current(), false);
    globalThis.assertCalledWith(provider.invalidateEditor, editor);
    globalThis.assertCalledWith(invalidate, { editor });
    assert.equal(read.mock.callCount(), 0);
    read.mock.restore();
    lumine.config.set(Budget.SETTING, 2);
    assert.equal(provider.captureEditor(editor)(), true);
  });

  it("uses only the manager's shared buffer check for three providers in two views", (t) => {
    const split = editor.copy();
    t.after(() => split.destroy());
    manager.watchEditor(split);
    mock.method(manager, "reattachEditor", async () => {});
    const buffer = editor.getBuffer();
    const subscribe = mock.method(buffer, "onDidChangeText");
    const refresh = mock.method(RefreshingProvider.prototype, "refreshEditorContext");
    const providers = ["semanticTokens", "inlayHint", "codeLens"].map(
      (kind) => new RefreshingProvider(manager, {}, kind),
    );
    t.after(() => providers.forEach((item) => item.dispose()));
    const invalidations = [];
    for (const item of providers) {
      item.onDidInvalidate(({ editor }) => invalidations.push(editor));
      item.captureEditor(editor);
      item.captureEditor(split);
    }
    refresh.mock.resetCalls();
    for (let i = 0; i < 24; ++i) editor.insertText("a");
    assert.equal(refresh.mock.callCount(), 0);
    assert.equal(subscribe.mock.callCount(), 0);
    assert.equal(invalidations.length, 0);
    mock.method(buffer, "canMaterializeText", () => false);
    split.insertText("b");
    for (const view of [editor, split])
      assert.equal(invalidations.filter((item) => item === view).length, 3);
  });

  it("observes an initial refusal and hands a startup watch to the manager", (t) => {
    const early = lumine.workspace.buildTextEditor();
    t.after(() => early.destroy());
    mock.method(manager, "reattachEditor", async () => {});
    const buffer = early.getBuffer();
    const allowed = mock.method(buffer, "canMaterializeText", () => false);
    const subscribe = mock.method(buffer, "onDidChangeText");
    provider = new RefreshingProvider(manager, {}, "inlayHint");
    const changed = mock.fn();
    provider.onDidInvalidate(changed);
    const refused = provider.captureEditor(early);
    assert.equal(refused(), false);
    allowed.mock.mockImplementation(() => true);
    early.setText("eligible");
    assert.equal(changed.mock.callCount(), 1);
    assert.equal(refused(), false);
    const current = provider.captureEditor(early);
    assert.equal(current(), true);
    assert.equal(subscribe.mock.callCount(), 1);
    const stop = mock.method(subscribe.mock.calls[0].result, "dispose");
    manager.watchEditor(early);
    early.insertText("a");
    assert.equal(stop.mock.callCount(), 1);
    assert.equal(current(), true);
    allowed.mock.mockImplementation(() => false);
    early.insertText("b");
    assert.equal(current(), false);
    assert.equal(changed.mock.callCount(), 2);
  });

  it("keeps a local budget watch for editor shims until the provider is disposed", () => {
    const { makeManager } = require("../../spec/helpers/refreshing-provider");
    const { Emitter } = require("lumine");
    const emitter = new Emitter();
    let length = 1;
    const buffer = {
      getLength: () => length,
      onDidChangeText: (fn) => emitter.on("change", fn),
    };
    const shim = { getBuffer: () => buffer };
    provider = new RefreshingProvider(makeManager(null), {}, "semanticTokens");
    const changed = mock.fn();
    provider.onDidInvalidate(changed);
    const small = provider.captureEditor(shim);
    length = MIB + 1;
    emitter.emit("change");
    assert.equal(small(), false);
    lumine.config.set(Budget.SETTING, 2);
    assert.equal(changed.mock.callCount(), 2);
    assert.equal(small(), false);
    const recovered = provider.captureEditor(shim);
    assert.equal(recovered(), true);
    provider.dispose();
    provider = null;
    lumine.config.set(Budget.SETTING, 1);
    emitter.emit("change");
    assert.equal(recovered(), false);
    assert.equal(changed.mock.callCount(), 2);
    emitter.dispose();
  });

  it("retires every provider across a synchronous notebook budget round trip", (t) => {
    const group = { transportBudget: { available: true } };
    Budget.bindNotebookGroup(editor, group);
    t.after(() => Budget.unbindNotebookGroup(editor, group));
    const update = (available) => {
      group.transportBudget.available = available;
      manager.refreshDocumentAvailability(editor, { reattach: false });
    };
    provider = new RefreshingProvider(manager, {}, "inlayHint");
    const other = new RefreshingProvider(manager, {}, "semanticTokens");
    t.after(() => other.dispose());
    const first = provider.captureEditor(editor);
    const second = other.captureEditor(editor);
    let restored;
    provider.onDidInvalidate(() => {
      if (group.transportBudget.available) {
        assert.equal(second(), false, "Retire the old request before later subscribers run");
        return;
      }
      update(true);
      restored = other.captureEditor(editor);
    });
    update(false);
    assert.equal(first(), false);
    assert.equal(second(), false);
    assert.equal(restored(), true);
    update(true);
    assert.equal(restored(), true);
  });

  it("watches growth after a path change recovers a rejected projection", () => {
    mock.method(manager, "reattachEditor", async () => {});
    provider = new RefreshingProvider(manager, {}, "semanticTokens");
    const changed = mock.fn();
    provider.onDidInvalidate(changed);
    provider.captureEditor(editor);
    assert.throws(() => Budget.assertTextBudget("x".repeat(MIB + 1), editor));
    manager.refreshDocumentAvailability(editor);
    editor.getBuffer().setPath(path.join(globalThis.createTempDirectory("ide-budget-"), "new.txt"));
    const recovered = provider.captureEditor(editor);
    assert.equal(recovered(), true);
    mock.method(editor.getBuffer(), "canMaterializeText", () => false);
    editor.insertText("x");
    assert.equal(recovered(), false);
    assert.equal(changed.mock.callCount(), 3);
  });
});
