const { describe, beforeEach, mock, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const { MAX_STRING_LENGTH } = require("node:buffer").constants;
const path = require("node:path");
const C = require("../../lib/converters");
const LanguageServerManager = require("../../lib/language-server-manager");
const SessionDocuments = require("../../lib/session-documents");
const CompletionProvider = require("../../lib/completion-provider");
const RefreshingProvider = require("../../lib/refreshing-provider");
const documentRequest = require("../../lib/document-request");
const Budget = require("../../lib/document-budget");
const { prepareMessage, TextLength } = require("../../lib/message-budget");

describe("language-server document allocation budgets", () => {
  const MIB = 1024 * 1024;
  const uri = "file:///document-budget/source.txt";
  let manager, session, documents, editor, provider;
  const settle = async () => {
    for (let i = 0; i < 40; i++) await Promise.resolve();
  };
  const messages = (method) =>
    session.connection.notify.mock.calls
      .map((call) => call.arguments)
      .filter(([name]) => name === method);

  beforeEach(async () => {
    const grammar = await lumine.packages.activatePackage("language-text");
    await grammar.resourceLoadPromise;
    lumine.config.set(Budget.SETTING, 1);
    editor = lumine.workspace.buildTextEditor();
    editor.setText("small source");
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
    await settle();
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
    await settle();
    assert.equal(messages("textDocument/didOpen").length, 2);
    assert.equal(editor.getGrammar(), grammar);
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
      assert.deepEqual(
        refresh.mock.calls.map((call) => call.arguments),
        [[original], [split]],
      );
      assert.deepEqual(
        availability.mock.calls
          .map((call) => call.arguments)
          .map(([event]) => [event.editor, event.available]),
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
      assert.deepEqual(
        refresh.mock.calls.map((call) => call.arguments),
        [[split]],
      );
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
      assert.deepEqual(
        resolve.mock.calls.map((call) => call.arguments),
        [[session, uri]],
      );
      assert.deepEqual(
        select.mock.calls.map((call) => call.arguments),
        [[session.adapter, split]],
      );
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
    assert.deepEqual(
      lookup.mock.calls.map((call) => call.arguments),
      [[filePath]],
    );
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
    await settle();
    const changes = messages("textDocument/didChange");
    assert.equal(changes.length, 1);
    assert.deepEqual(changes[0][1].contentChanges, [{ text: "zb".repeat(5000) }]);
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
    let finishOld, oldSignal;
    let calls = 0;
    session.adapter.getDocumentProjection = (_editor, { signal }) => {
      if (++calls === 1) {
        oldSignal = signal;
        return new Promise((resolve) => {
          finishOld = resolve;
        });
      }
      return { text: editor.getText(), isCurrent: () => true };
    };
    const oldOpen = documents.openEditor(editor);
    await settle();
    assert.notEqual(oldSignal, undefined);
    editor.setText("x".repeat(MIB + 1));
    assert.equal(oldSignal.aborted, true);
    await oldOpen;
    editor.setText("fresh source");
    await settle();
    finishOld({ text: "obsolete", isCurrent: () => true });
    await settle();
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
    await settle();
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
    assert.ok(
      provider.invalidateEditor.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, [editor]),
      ),
    );
    assert.ok(
      invalidate.mock.calls.some((call) => isDeepStrictEqual(call.arguments, [{ editor }])),
    );
    assert.equal(read.mock.callCount(), 0);
    read.mock.restore();
    lumine.config.set(Budget.SETTING, 2);
    assert.equal(provider.captureEditor(editor)(), true);
  });
});
