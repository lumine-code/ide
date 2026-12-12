const path = require("node:path");
const { TextEditor } = require("lumine");
const C = require("../lib/converters");
const Messages = require("../lib/linter-messages");
const runtime = require("../lib/linter-bridge-runtime")({ C, Messages });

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
      setMessages: jasmine.createSpy("setMessages"),
      setMessagesAsync: jasmine.createSpy("setMessagesAsync").and.resolveTo(true),
    };
    manager = {
      adapters: new Map([[adapter.id, adapter]]),
      diagnostics: new Map(),
      resolveUri: () => ({ kind: "file", path: editor.getPath() }),
      featureEnabled: () => true,
      featureEnabledForPath: () => true,
      log: jasmine.createSpy("log"),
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
    spyOn(Messages, "toLinterMessagesAsync").and.callFake(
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
    expect(delegate.setMessagesAsync).not.toHaveBeenCalled();
    await result;
    expect(delegate.setMessages).not.toHaveBeenCalled();
    expect(delegate.setMessagesAsync.calls.count()).toBe(1);
    const [file, messages, options] = delegate.setMessagesAsync.calls.mostRecent().args;
    expect(file).toBe(editor.getPath());
    expect(messages).toEqual(Messages.toLinterMessages(uri, entry.diagnostics).messages);
    expect(options.omittedCount).toBe(10000);
    expect(options.signal.aborted).toBe(false);
    expect(bridge.pending.size).toBe(0);
  });
  it("keeps small reports synchronous", () => {
    entry.diagnostics = diagnostics(2);
    runtime.publish.call(bridge, entry);
    expect(delegate.setMessages.calls.count()).toBe(1);
    expect(delegate.setMessagesAsync).not.toHaveBeenCalled();
  });

  it("uses one path-index lookup for a live file and skips case aliases", () => {
    entry.diagnostics = diagnostics(2);
    const filePath = editor.getPath();
    const alias = {
      isDestroyed: () => false,
      getPath: () => path.join(path.dirname(filePath), "Cooperative-diagnostics.py"),
    };
    bridge.editorForUri = runtime.editorForUri;
    const lookup = spyOn(lumine.workspace, "getTextEditorsForPath").and.returnValue([
      alias,
      editor,
    ]);
    const scan = spyOn(lumine.workspace, "getTextEditors").and.throwError("all editor scan");
    const enabled = spyOn(manager, "featureEnabled").and.returnValue(true);

    runtime.publish.call(bridge, entry);

    expect(delegate.setMessages).toHaveBeenCalledTimes(1);
    expect(lookup).toHaveBeenCalledOnceWith(filePath);
    expect(enabled).toHaveBeenCalledOnceWith(session.adapter, "diagnostics", editor);
    expect(scan).not.toHaveBeenCalled();
  });

  it("anchors an attached report to its synchronized buffer and keeps the file key", () => {
    entry.diagnostics = diagnostics(1);
    const buffer = editor.getBuffer();
    const document = { editor };
    session.documents = new Map([[C.uriKey(uri), document]]);
    manager.diagnosticSources = new WeakMap([[entry, { document, buffer }]]);
    manager.editorForDiagnosticUri = jasmine.createSpy().and.returnValue(editor);
    const lookup = spyOn(bridge, "editorForUri").and.throwError("path lookup for attached source");

    runtime.publish.call(bridge, entry);

    expect(lookup).not.toHaveBeenCalled();
    const [filePath, messages] = delegate.setMessages.calls.mostRecent().args;
    expect(filePath).toBe(editor.getPath());
    expect(messages[0].location.file).toBe(C.uriKey(uri));
    expect(messages[0].location.buffer).toBe(buffer);
  });
  it("supports registry implementations exposing only the synchronous service", async () => {
    delete delegate.setMessagesAsync;
    entry.omittedCount = 90;
    await runtime.publish.call(bridge, entry);
    const [, messages, options] = delegate.setMessages.calls.mostRecent().args;
    expect(messages.length).toBe(256);
    expect(options).toEqual({ omittedCount: 90 });
  });
  it("keeps ownership of an empty truncated report until cleared or replaced", () => {
    entry.diagnostics = [];
    entry.omittedCount = 2034;
    runtime.publish.call(bridge, entry);
    const args = (omittedCount) => [editor.getPath(), [], { omittedCount }];
    expect(delegate.setMessages.calls.mostRecent().args).toEqual(args(2034));
    expect(bridge.owners.get(session.adapter).get(C.uriKey(uri))).toBe(session);

    manager.featureEnabled = () => false;
    runtime.publish.call(bridge, entry);
    expect(delegate.setMessages.calls.mostRecent().args).toEqual(args(0));
    manager.featureEnabled = () => true;
    runtime.publish.call(bridge, entry);
    expect(delegate.setMessages.calls.mostRecent().args).toEqual(args(2034));

    manager.diagnostics.delete(session);
    runtime.publish.call(bridge, { session, uri, diagnostics: [] });
    runtime.publish.call(bridge, entry);
    expect(delegate.setMessages.calls.count()).toBe(4);
    expect(delegate.setMessages.calls.mostRecent().args).toEqual(args(0));
    expect(bridge.owners.has(session.adapter)).toBeFalse();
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
      expect(delegate.setMessages).not.toHaveBeenCalled();
      expect(delegate.setMessagesAsync).not.toHaveBeenCalled();
      expect(bridge.pending.size).toBe(0);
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
    expect(delegate.setMessages.calls.count()).toBe(1);
    expect(delegate.setMessages.calls.mostRecent().args).toEqual([
      editor.getPath(),
      [],
      { omittedCount: 0 },
    ]);
    expect(delegate.setMessagesAsync).not.toHaveBeenCalled();
  });
  it("retires a closed-file preparation when an editor opens before conversion finishes", async () => {
    bridge.editorForUri = () => null;
    const result = pauseConversion();
    bridge.editorForUri = () => editor;
    editor.insertText("new source");
    finishConversion(Messages.toLinterMessages(uri, entry.diagnostics));
    await result;
    expect(delegate.setMessagesAsync).not.toHaveBeenCalled();
    expect(delegate.setMessages).not.toHaveBeenCalled();
  });
  it("releases a synchronous publication when a consumer throws", () => {
    entry.diagnostics = diagnostics(1);
    delegate.setMessages.and.throwError("consumer failed");
    expect(() => runtime.publish.call(bridge, entry)).toThrowError("consumer failed");
    expect(bridge.pending.size).toBe(0);
  });
  it("an older clear cannot remove ownership acquired by a reentrant report", () => {
    const clear = { ...entry, diagnostics: [] };
    const fresh = { ...entry, diagnostics: diagnostics(1) };
    manager.diagnostics.get(session).set(C.uriKey(uri), clear);
    delegate.setMessages.and.callFake((_file, messages) => {
      if (messages.length) return;
      manager.diagnostics.get(session).set(C.uriKey(uri), fresh);
      runtime.publish.call(bridge, fresh);
    });
    runtime.publish.call(bridge, clear);
    expect(bridge.owners.get(session.adapter).get(C.uriKey(uri))).toBe(session);
  });
  it("owns asynchronous delegate errors and releases the job", async () => {
    delegate.setMessagesAsync.and.rejectWith(new Error("delegate failed"));
    await runtime.publish.call(bridge, entry);
    expect(manager.log).toHaveBeenCalledWith(
      session,
      "Unable to present diagnostics: delegate failed",
    );
    expect(bridge.pending.size).toBe(0);
  });
  it("does not reject a background job when its error logger also throws", async () => {
    delegate.setMessagesAsync.and.rejectWith(new Error("delegate failed"));
    manager.log.and.throwError("logger failed");
    spyOn(console, "error");
    await runtime.publish.call(bridge, entry);
    expect(console.error).toHaveBeenCalled();
    expect(bridge.pending.size).toBe(0);
  });
  it("allows a split view to retain the same buffer after the original view closes", async () => {
    const copy = editor.copy();
    const buffer = copy.getBuffer();
    const pathLookup = spyOn(bridge, "editorForUri").and.callThrough();
    const bufferLookup = spyOn(lumine.workspace, "getTextEditorsForBuffer").and.returnValue([copy]);
    const result = pauseConversion();
    editor.destroy();
    expect(buffer.isDestroyed()).toBe(false);
    finishConversion(Messages.toLinterMessages(uri, entry.diagnostics));
    try {
      await result;
      expect(delegate.setMessagesAsync.calls.count()).toBe(1);
      expect(pathLookup).toHaveBeenCalledTimes(1);
      expect(bufferLookup).toHaveBeenCalledOnceWith(buffer);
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
    manager.editorForDiagnosticUri = jasmine.createSpy().and.returnValue(editor);
    const result = pauseConversion();
    document.editor = alias;
    finishConversion(Messages.toLinterMessages(uri, entry.diagnostics));
    try {
      await result;
      expect(manager.editorForDiagnosticUri).toHaveBeenCalledOnceWith(session, uri);
      expect(delegate.setMessagesAsync).not.toHaveBeenCalled();
      expect(delegate.setMessages).not.toHaveBeenCalled();
      expect(bridge.pending.size).toBe(0);
    } finally {
      alias.destroy();
    }
  });
});
