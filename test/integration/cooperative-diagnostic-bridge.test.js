const { describe, beforeEach, mock, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const path = require("node:path");
const { TextEditor } = require("lumine");
const C = require("../../lib/converters");
const Messages = require("../../lib/linter-messages");
const runtime = require("../../lib/linter-bridge-runtime")({ C, Messages });

describe("Cooperative diagnostic presentation", () => {
  let editor, manager, bridge, delegate, session, uri, entry, finishConversion, pending;
  const diagnostics = (count = 256) =>
    Array.from({ length: count }, (_, index) => ({
      message: `diagnostic ${index}`,
      severity: 2,
      range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
    }));
  beforeEach(async () => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;
    pending = [];
    editor = new TextEditor({ text: "value\n" });
    editor.setGrammar(lumine.grammars.grammarForScopeName("text.plain"));
    editor.getBuffer().setPath(path.resolve("cooperative-diagnostics.py"));
    uri = C.pathToUri(editor.getPath());
    const adapter = { id: "test:cooperative" };
    session = { adapter };
    delegate = {
      setMessages: mock.fn(),
      setMessagesAsync: mock.fn(async () => true),
    };
    manager = {
      adapters: new Map([[adapter.id, adapter]]),
      diagnostics: new Map(),
      resolveUri: () => ({ kind: "file", path: editor.getPath() }),
      featureEnabled: () => true,
      featureEnabledForPath: () => true,
      log: mock.fn(),
    };
    bridge = {
      manager,
      disposed: false,
      owners: new Map(),
      pending: new Map(),
      featureRevisions: new Map(),
      delegateFor: () => delegate,
      editorForUri: () => (editor.isDestroyed() ? null : editor),
    };
    entry = { session, uri, diagnostics: diagnostics() };
    manager.diagnostics.set(session, new Map([[C.uriKey(uri), entry]]));
    pending = [];
  });
  afterEach(async () => {
    finishConversion?.({ messages: [] });
    await Promise.allSettled(pending || []);
    if (editor && !editor.isDestroyed()) editor.destroy();
    finishConversion = null;
  });
  function pauseConversion() {
    mock.method(
      Messages,
      "toLinterMessagesAsync",
      () =>
        new Promise((resolve) => {
          finishConversion = resolve;
        }),
    );
    const result = runtime.publish.call(bridge, entry);
    pending.push(result);
    return result;
  }
  it("prepares a complete report asynchronously and passes cancellation to capable delegates", async () => {
    entry.omittedCount = 10000;
    const result = runtime.publish.call(bridge, entry);
    pending.push(result);
    assert.equal(delegate.setMessagesAsync.mock.callCount(), 0);
    await result;
    assert.equal(delegate.setMessages.mock.callCount(), 0);
    assert.equal(delegate.setMessagesAsync.mock.callCount(), 1);
    const [file, messages, options] = delegate.setMessagesAsync.mock.calls.at(-1).arguments;
    assert.equal(file, editor.getPath());
    assert.deepEqual(messages, Messages.toLinterMessages(uri, entry.diagnostics).messages);
    assert.equal(options.omittedCount, 10000);
    assert.equal(options.signal.aborted, false);
    assert.equal(bridge.pending.size, 0);
  });
  it("keeps small reports synchronous", () => {
    entry.diagnostics = diagnostics(2);
    runtime.publish.call(bridge, entry);
    assert.equal(delegate.setMessages.mock.callCount(), 1);
    assert.equal(delegate.setMessagesAsync.mock.callCount(), 0);
  });

  it("uses one path-index lookup for a live file and skips case aliases", () => {
    entry.diagnostics = diagnostics(2);
    const filePath = editor.getPath();
    const alias = {
      isDestroyed: () => false,
      getPath: () => path.join(path.dirname(filePath), "Cooperative-diagnostics.py"),
    };
    bridge.editorForUri = runtime.editorForUri;
    const getTextEditorsForPathResult = [alias, editor];
    const lookup = mock.method(
      lumine.workspace,
      "getTextEditorsForPath",
      () => getTextEditorsForPathResult,
    );
    const scan = mock.method(lumine.workspace, "getTextEditors", () => {
      throw new Error("all editor scan");
    });
    const enabled = mock.method(manager, "featureEnabled", () => true);

    runtime.publish.call(bridge, entry);

    assert.equal(delegate.setMessages.mock.callCount(), 1);
    assert.deepEqual(
      lookup.mock.calls.map((call) => call.arguments),
      [[filePath]],
    );
    assert.deepEqual(
      enabled.mock.calls.map((call) => call.arguments),
      [[session.adapter, "diagnostics", editor]],
    );
    assert.equal(scan.mock.callCount(), 0);
  });

  it("anchors an attached report to its synchronized buffer and keeps the file key", () => {
    entry.diagnostics = diagnostics(1);
    const buffer = editor.getBuffer();
    const document = { editor };
    session.documents = new Map([[C.uriKey(uri), document]]);
    manager.diagnosticSources = new WeakMap([[entry, { document, buffer }]]);
    manager.editorForDiagnosticUri = mock.fn(() => editor);
    const lookup = mock.method(bridge, "editorForUri", () => {
      throw new Error("path lookup for attached source");
    });

    runtime.publish.call(bridge, entry);

    assert.equal(lookup.mock.callCount(), 0);
    const [filePath, messages] = delegate.setMessages.mock.calls.at(-1).arguments;
    assert.equal(filePath, editor.getPath());
    assert.equal(messages[0].location.file, C.uriKey(uri));
    assert.equal(messages[0].location.buffer, buffer);
  });
  it("supports registry implementations exposing only the synchronous service", async () => {
    delete delegate.setMessagesAsync;
    entry.omittedCount = 90;
    await runtime.publish.call(bridge, entry);
    const [, messages, options] = delegate.setMessages.mock.calls.at(-1).arguments;
    assert.equal(messages.length, 256);
    assert.deepEqual(options, { omittedCount: 90 });
  });
  it("keeps ownership of an empty truncated report until cleared or replaced", () => {
    entry.diagnostics = [];
    entry.omittedCount = 2034;
    runtime.publish.call(bridge, entry);
    const args = (omittedCount) => [editor.getPath(), [], { omittedCount }];
    assert.deepEqual(delegate.setMessages.mock.calls.at(-1).arguments, args(2034));
    assert.equal(bridge.owners.get(session.adapter).get(C.uriKey(uri)), session);

    manager.featureEnabled = () => false;
    runtime.publish.call(bridge, entry);
    assert.deepEqual(delegate.setMessages.mock.calls.at(-1).arguments, args(0));
    manager.featureEnabled = () => true;
    runtime.publish.call(bridge, entry);
    assert.deepEqual(delegate.setMessages.mock.calls.at(-1).arguments, args(2034));

    manager.diagnostics.delete(session);
    runtime.publish.call(bridge, { session, uri, diagnostics: [] });
    runtime.publish.call(bridge, entry);
    assert.equal(delegate.setMessages.mock.callCount(), 4);
    assert.deepEqual(delegate.setMessages.mock.calls.at(-1).arguments, args(0));
    assert.equal(bridge.owners.has(session.adapter), false);
  });
  for (const invalidate of ["edit", "close", "feature", "replacement"]) {
    it(`does not publish a prepared report after ${invalidate}`, async () => {
      const result = pauseConversion();
      if (invalidate === "edit") editor.insertText("x");
      if (invalidate === "close") editor.destroy();
      if (invalidate === "feature") bridge.featureRevisions.set(session.adapter, 1);
      if (invalidate === "replacement")
        manager.diagnostics.get(session).set(C.uriKey(uri), { ...entry });
      finishConversion(Messages.toLinterMessages(uri, entry.diagnostics));
      await result;
      assert.equal(delegate.setMessages.mock.callCount(), 0);
      assert.equal(delegate.setMessagesAsync.mock.callCount(), 0);
      assert.equal(bridge.pending.size, 0);
    });
  }
  it("a clearing report immediately wins over pending conversion", async () => {
    entry.omittedCount = 50;
    const result = pauseConversion();
    const clear = { session, uri, diagnostics: [] };
    manager.diagnostics.get(session).set(C.uriKey(uri), clear);
    runtime.publish.call(bridge, clear);
    finishConversion(Messages.toLinterMessages(uri, entry.diagnostics));
    await result;
    assert.equal(delegate.setMessages.mock.callCount(), 1);
    assert.deepEqual(delegate.setMessages.mock.calls.at(-1).arguments, [
      editor.getPath(),
      [],
      { omittedCount: 0 },
    ]);
    assert.equal(delegate.setMessagesAsync.mock.callCount(), 0);
  });
  it("retires a closed-file preparation when an editor opens before conversion finishes", async () => {
    bridge.editorForUri = () => null;
    const result = pauseConversion();
    bridge.editorForUri = () => editor;
    editor.insertText("new source");
    finishConversion(Messages.toLinterMessages(uri, entry.diagnostics));
    await result;
    assert.equal(delegate.setMessagesAsync.mock.callCount(), 0);
    assert.equal(delegate.setMessages.mock.callCount(), 0);
  });
  it("releases a synchronous publication when a consumer throws", () => {
    entry.diagnostics = diagnostics(1);
    delegate.setMessages.mock.mockImplementation(() => {
      throw new Error("consumer failed");
    });
    assert.throws(() => runtime.publish.call(bridge, entry), { message: "consumer failed" });
    assert.equal(bridge.pending.size, 0);
  });
  it("an older clear cannot remove ownership acquired by a reentrant report", () => {
    const clear = { ...entry, diagnostics: [] };
    const fresh = { ...entry, diagnostics: diagnostics(1) };
    manager.diagnostics.get(session).set(C.uriKey(uri), clear);
    delegate.setMessages.mock.mockImplementation((_file, messages) => {
      if (messages.length) return;
      manager.diagnostics.get(session).set(C.uriKey(uri), fresh);
      runtime.publish.call(bridge, fresh);
    });
    runtime.publish.call(bridge, clear);
    assert.equal(bridge.owners.get(session.adapter).get(C.uriKey(uri)), session);
  });
  it("owns asynchronous delegate errors and releases the job", async () => {
    const failure = new Error("delegate failed");
    delegate.setMessagesAsync.mock.mockImplementation(async () => {
      throw failure;
    });
    await runtime.publish.call(bridge, entry);
    assert.ok(
      manager.log.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, [
          session,
          "Unable to present diagnostics: delegate failed",
        ]),
      ),
    );
    assert.equal(bridge.pending.size, 0);
  });
  it("does not reject a background job when its error logger also throws", async () => {
    const failure = new Error("delegate failed");
    delegate.setMessagesAsync.mock.mockImplementation(async () => {
      throw failure;
    });
    manager.log.mock.mockImplementation(() => {
      throw new Error("logger failed");
    });
    mock.method(console, "error", () => {});
    await runtime.publish.call(bridge, entry);
    assert.notEqual(console.error.mock.callCount(), 0);
    assert.equal(bridge.pending.size, 0);
  });
  it("allows a split view to retain the same buffer after the original view closes", async () => {
    const copy = editor.copy();
    const buffer = copy.getBuffer();
    const pathLookup = mock.method(bridge, "editorForUri");
    const getTextEditorsForBufferResult = [copy];
    const bufferLookup = mock.method(
      lumine.workspace,
      "getTextEditorsForBuffer",
      () => getTextEditorsForBufferResult,
    );
    const result = pauseConversion();
    editor.destroy();
    assert.equal(buffer.isDestroyed(), false);
    finishConversion(Messages.toLinterMessages(uri, entry.diagnostics));
    try {
      await result;
      assert.equal(delegate.setMessagesAsync.mock.callCount(), 1);
      assert.equal(pathLookup.mock.callCount(), 1);
      assert.deepEqual(
        bufferLookup.mock.calls.map((call) => call.arguments),
        [[buffer]],
      );
    } finally {
      copy.destroy();
    }
  });

  it("retires an asynchronous report when another buffer becomes the synchronized alias", async () => {
    const alias = new TextEditor({ text: "distinct source\n" });
    alias.getBuffer().setPath(editor.getPath());
    const document = { editor };
    session.documents = new Map([[C.uriKey(uri), document]]);
    manager.diagnosticSources = new WeakMap([[entry, { document, buffer: editor.getBuffer() }]]);
    manager.editorForDiagnosticUri = mock.fn(() => editor);
    const result = pauseConversion();
    document.editor = alias;
    finishConversion(Messages.toLinterMessages(uri, entry.diagnostics));
    try {
      await result;
      assert.deepEqual(
        manager.editorForDiagnosticUri.mock.calls.map((call) => call.arguments),
        [[session, uri]],
      );
      assert.equal(delegate.setMessagesAsync.mock.callCount(), 0);
      assert.equal(delegate.setMessages.mock.callCount(), 0);
      assert.equal(bridge.pending.size, 0);
    } finally {
      alias.destroy();
    }
  });
});
