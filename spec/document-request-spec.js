const requestForDocument = require("../lib/document-request");

describe("synchronized document requests", () => {
  let manager, session, document, editor, active, source, filePath;
  const request = (extra = {}) =>
    requestForDocument(
      manager,
      editor,
      {
        adapterId: "selected",
        method: "workspace/executeCommand",
        params: ({ uri, version }) => ({ command: "expand", arguments: [{ uri, version }] }),
        ...extra,
      },
      () => active,
    );

  beforeEach(() => {
    active = true;
    source = "current";
    filePath = null;
    editor = {
      getText: () => source,
      getPath: () => filePath,
      getGrammar: () => ({ scopeName: "source.test" }),
      isDestroyed: () => false,
    };
    document = { editor, uri: "untitled:current", version: 4 };
    session = {
      adapter: { id: "selected" },
      state: "running",
      documents: new Map([[document.uri, document]]),
      waitForDocumentSync: jasmine.createSpy("sync").and.resolveTo(),
      isCurrentDocument: (candidate) => session.documents.get(document.uri) === candidate,
      request: jasmine.createSpy("request").and.resolveTo({ text: "expanded" }),
    };
    manager = {
      activeSessionsForEditor: jasmine.createSpy("sessions").and.resolveTo([session]),
      sessionsForEditor: () => [session],
      featureEnabled: () => true,
    };
  });

  it("selects the adapter and joins pending synchronization before sending its URI", async () => {
    const buffer = { getTextRevision: () => 1 };
    editor.getBuffer = () => buffer;
    spyOn(editor, "getText").and.callThrough();
    const syncing = Promise.withResolvers();
    const ready = Promise.withResolvers();
    session.waitForDocumentSync.and.callFake(() => {
      syncing.resolve();
      return ready.promise;
    });
    const pending = request();
    await syncing.promise;
    expect(session.request).not.toHaveBeenCalled();
    expect(editor.getText).not.toHaveBeenCalled();
    ready.resolve();
    const response = await pending;
    const signal = session.request.calls.mostRecent().args[2].signal;
    expect(manager.activeSessionsForEditor).toHaveBeenCalledWith(editor, {
      adapterId: "selected",
      signal,
    });
    expect(signal.aborted).toBeFalse();
    expect(typeof signal.addEventListener).toBe("function");
    expect(session.request).toHaveBeenCalledWith(
      "workspace/executeCommand",
      {
        command: "expand",
        arguments: [{ uri: "untitled:current", version: 4 }],
      },
      { signal, editor },
    );
    expect(response.document).toEqual({ uri: "untitled:current", version: 4, text: "current" });
    expect(editor.getText).toHaveBeenCalledTimes(1);
    expect(response.isCurrent()).toBeTrue();
    document.version++;
    expect(response.isCurrent()).toBeFalse();
  });

  it("returns no response when the requested adapter is absent", async () => {
    const buffer = { getTextRevision: () => 1 };
    editor.getBuffer = () => buffer;
    spyOn(editor, "getText");
    manager.activeSessionsForEditor.and.resolveTo([{ adapter: { id: "other" } }]);
    expect(await request()).toBeNull();
    expect(editor.getText).not.toHaveBeenCalled();
    expect(session.request).not.toHaveBeenCalled();
  });

  it("retires a delivered result after a move away and back without re-reading text", async () => {
    let pathRevision = 0;
    const buffer = { getTextRevision: () => 1, getPathRevision: () => pathRevision };
    editor.getBuffer = () => buffer;
    const read = spyOn(editor, "getText").and.callThrough();
    const result = await request();
    expect(result.isCurrent()).toBeTrue();
    pathRevision += 2;
    expect(result.isCurrent()).toBeFalse();
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("keeps a retained split current only while its buffer owns the synchronized source", async () => {
    const buffer = { getTextRevision: () => 1 };
    editor.getBuffer = () => buffer;
    document.editors = new Map([[editor, {}]]);
    const reply = await request();
    document.editor = { getBuffer: () => buffer };
    expect(reply.isCurrent()).toBeTrue();
    document.editor = { getBuffer: () => ({ getTextRevision: () => 1 }) };
    expect(reply.isCurrent()).toBeFalse();
  });

  it("checks the produced text budget for an editor without a reported source length", async () => {
    spyOn(lumine.config, "get")
      .and.callThrough()
      .withArgs("ide.maxDocumentSize")
      .and.returnValue(8 / 1024 / 1024);
    source = "too large";
    await expectAsync(request()).toBeRejectedWith(
      jasmine.objectContaining({ code: "IDE_DOCUMENT_SIZE_LIMIT" }),
    );
    expect(manager.activeSessionsForEditor).not.toHaveBeenCalled();
    expect(session.request).not.toHaveBeenCalled();
    source = "small";
    expect((await request()).document.text).toBe(source);
  });

  it("retains cancellation of a delivered result after removing source listeners", async () => {
    const controller = new AbortController();
    const reply = await request({ signal: controller.signal });
    expect(reply.isCurrent()).toBeTrue();
    controller.abort();
    expect(reply.isCurrent()).toBeFalse();
  });

  it("does not read or send a document with no grammar", async () => {
    spyOn(editor, "getGrammar").and.returnValue(lumine.grammars.nullGrammar);
    spyOn(editor, "getText");
    expect(await request()).toBeNull();
    expect(editor.getText).not.toHaveBeenCalled();
    expect(manager.activeSessionsForEditor).not.toHaveBeenCalled();
    expect(session.request).not.toHaveBeenCalled();
  });

  it("retires startup requests across None and the same restored grammar", async () => {
    const pack = await lumine.packages.activatePackage("language-text");
    await pack.resourceLoadPromise;
    editor = lumine.workspace.buildTextEditor();
    editor.setText("current");
    document.editor = editor;
    const grammar = editor.getGrammar();
    let finishStartup;
    manager.activeSessionsForEditor.and.returnValues(
      new Promise((resolve) => (finishStartup = resolve)),
      Promise.resolve([session]),
    );
    const previous = request().then(
      (response) => ({ response }),
      (error) => ({ error }),
    );
    editor.setGrammar(lumine.grammars.nullGrammar);
    editor.setGrammar(grammar);
    const resumed = await request();
    expect(resumed.result).toEqual({ text: "expanded" });
    finishStartup([session]);
    const outcome = await previous;
    expect(outcome.error?.name).toBe("AbortError");
    expect(session.request.calls.count()).toBe(1);
    editor.destroy();
  });

  it("cancels an uncooperative sync wait as soon as the editor selects None", async () => {
    const pack = await lumine.packages.activatePackage("language-text");
    await pack.resourceLoadPromise;
    editor = lumine.workspace.buildTextEditor();
    editor.setText("current");
    document.editor = editor;
    session.waitForDocumentSync.and.returnValue(new Promise(() => {}));
    const previous = request().catch((error) => error);
    for (let index = 0; index < 10; index++) await Promise.resolve();
    expect(session.waitForDocumentSync).toHaveBeenCalled();
    editor.setGrammar(lumine.grammars.nullGrammar);
    expect((await previous).code).toBe("IDE_DOCUMENT_CHANGED");
    expect(session.request).not.toHaveBeenCalled();
    editor.destroy();
  });

  it("rejects a late server result after None and allows a fresh invocation", async () => {
    const pack = await lumine.packages.activatePackage("language-text");
    await pack.resourceLoadPromise;
    editor = lumine.workspace.buildTextEditor();
    editor.setText("current");
    document.editor = editor;
    const grammar = editor.getGrammar();
    let finishPrevious;
    session.request.and.returnValues(
      new Promise((resolve) => (finishPrevious = resolve)),
      Promise.resolve({ text: "fresh" }),
    );
    const previous = request().catch((error) => error);
    for (let index = 0; index < 20; index++) await Promise.resolve();
    expect(session.request.calls.count()).toBe(1);
    const previousSignal = session.request.calls.first().args[2].signal;
    editor.setGrammar(lumine.grammars.nullGrammar);
    editor.setGrammar(grammar);
    expect(previousSignal.aborted).toBeTrue();
    expect((await request()).result).toEqual({ text: "fresh" });
    finishPrevious({ text: "late" });
    expect((await previous).code).toBe("IDE_DOCUMENT_CHANGED");
    expect(session.request.calls.count()).toBe(2);
    editor.destroy();
  });

  it("finds a retained source owner through its canonical wire URI", async () => {
    document.editor = {};
    document.editors = new Map([[editor, {}]]);
    manager.uriForEditor = () => document.uri;

    expect((await request()).document.uri).toBe(document.uri);
    const signal = session.request.calls.mostRecent().args[2].signal;
    expect(signal.aborted).toBeFalse();
    expect(session.request.calls.mostRecent().args[2]).toEqual({
      signal,
      editor,
    });
  });

  it("rejects a source or path replacement while startup is pending", async () => {
    manager.activeSessionsForEditor.and.callFake(async () => {
      filePath = "replacement.dat";
      return [session];
    });
    await expectAsync(request()).toBeRejectedWith(
      jasmine.objectContaining({ code: "IDE_DOCUMENT_CHANGED" }),
    );
    expect(session.request).not.toHaveBeenCalled();
  });

  it("rejects a replacement buffer with the same revision", async () => {
    let buffer = { getTextRevision: () => 1 };
    editor.getBuffer = () => buffer;
    session.waitForDocumentSync.and.callFake(async () => {
      buffer = { getTextRevision: () => 1 };
    });
    await expectAsync(request()).toBeRejectedWith(
      jasmine.objectContaining({ code: "IDE_DOCUMENT_CHANGED" }),
    );
    expect(session.request).not.toHaveBeenCalled();
  });

  it("rejects a document generation change even when its text is restored", async () => {
    session.request.and.callFake(async () => {
      document.version++;
      return {};
    });
    await expectAsync(request()).toBeRejectedWith(
      jasmine.objectContaining({ code: "IDE_DOCUMENT_CHANGED" }),
    );
  });

  it("rejects a stopped route and results from a disposed service generation", async () => {
    session.request.and.callFake(async () => {
      active = false;
      return {};
    });
    await expectAsync(request()).toBeRejectedWith(jasmine.objectContaining({ name: "AbortError" }));
    active = true;
    session.request.and.callFake(async () => {
      session.state = "stopped";
      return {};
    });
    await expectAsync(request()).toBeRejectedWith(
      jasmine.objectContaining({ code: "IDE_DOCUMENT_CHANGED" }),
    );
  });

  it("cancels startup without waiting for an unavailable server", async () => {
    manager.activeSessionsForEditor.and.returnValue(new Promise(() => {}));
    const controller = new AbortController();
    const pending = request({ signal: controller.signal });
    controller.abort(new Error("cancelled"));
    await expectAsync(pending).toBeRejectedWithError("cancelled");
    expect(session.request).not.toHaveBeenCalled();
  });

  it("enforces feature switches and revalidates domain preconditions after sync", async () => {
    manager.featureEnabled = () => false;
    await expectAsync(request({ feature: "diagnostics" })).toBeRejectedWith(
      jasmine.objectContaining({ code: "IDE_FEATURE_DISABLED" }),
    );
    manager.featureEnabled = () => true;
    expect(await request({ validate: () => false })).toBeNull();
    expect(session.request).not.toHaveBeenCalled();
  });

  it("rechecks feature changes during synchronization before sending a command", async () => {
    session.waitForDocumentSync.and.callFake(async () => {
      manager.featureEnabled = () => false;
    });
    await expectAsync(request({ feature: "diagnostics" })).toBeRejectedWith(
      jasmine.objectContaining({ code: "IDE_FEATURE_DISABLED" }),
    );
    expect(session.request).not.toHaveBeenCalled();
  });

  it("rejects a replaced projection even when source and version are unchanged", async () => {
    document.projection = { isCurrent: () => true };
    session.request.and.callFake(async () => {
      document.projection = { isCurrent: () => true };
      return {};
    });
    await expectAsync(request()).toBeRejectedWith(
      jasmine.objectContaining({ code: "IDE_DOCUMENT_CHANGED" }),
    );
  });

  it("cancels an asynchronous parameter builder without sending its command", async () => {
    const controller = new AbortController();
    await expectAsync(
      request({
        signal: controller.signal,
        params: () => {
          controller.abort(new Error("cancelled builder"));
          return new Promise(() => {});
        },
      }),
    ).toBeRejectedWithError("cancelled builder");
    expect(session.request).not.toHaveBeenCalled();
  });
});
