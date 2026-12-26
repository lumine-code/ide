const { describe, beforeEach, mock, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const requestForDocument = require("../../lib/document-request");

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
    const result = { text: "expanded" };
    session = {
      adapter: { id: "selected" },
      state: "running",
      documents: new Map([[document.uri, document]]),
      waitForDocumentSync: mock.fn(async () => {}),
      isCurrentDocument: (candidate) => session.documents.get(document.uri) === candidate,
      request: mock.fn(async () => result),
    };
    const result2 = [session];
    manager = {
      activeSessionsForEditor: mock.fn(async () => result2),
      sessionsForEditor: () => [session],
      featureEnabled: () => true,
    };
  });

  it("selects the adapter and joins pending synchronization before sending its URI", async () => {
    const buffer = { getTextRevision: () => 1 };
    editor.getBuffer = () => buffer;
    mock.method(editor, "getText");
    const syncing = Promise.withResolvers();
    const ready = Promise.withResolvers();
    session.waitForDocumentSync.mock.mockImplementation(() => {
      syncing.resolve();
      return ready.promise;
    });
    const pending = request();
    await syncing.promise;
    assert.equal(session.request.mock.callCount(), 0);
    assert.equal(editor.getText.mock.callCount(), 0);
    ready.resolve();
    const response = await pending;
    const signal = session.request.mock.calls.at(-1).arguments[2].signal;
    assert.ok(
      manager.activeSessionsForEditor.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, [
          editor,
          {
            adapterId: "selected",
            signal,
          },
        ]),
      ),
    );
    assert.equal(signal.aborted, false);
    assert.equal(typeof signal.addEventListener, "function");
    assert.ok(
      session.request.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, [
          "workspace/executeCommand",
          {
            command: "expand",
            arguments: [{ uri: "untitled:current", version: 4 }],
          },
          { signal, editor },
        ]),
      ),
    );
    assert.deepEqual(response.document, { uri: "untitled:current", version: 4, text: "current" });
    assert.equal(editor.getText.mock.callCount(), 1);
    assert.equal(response.isCurrent(), true);
    document.version++;
    assert.equal(response.isCurrent(), false);
  });

  it("returns no response when the requested adapter is absent", async () => {
    const buffer = { getTextRevision: () => 1 };
    editor.getBuffer = () => buffer;
    mock.method(editor, "getText", () => {});
    const result = [{ adapter: { id: "other" } }];
    manager.activeSessionsForEditor.mock.mockImplementation(async () => result);
    assert.equal(await request(), null);
    assert.equal(editor.getText.mock.callCount(), 0);
    assert.equal(session.request.mock.callCount(), 0);
  });

  it("retires a delivered result after a move away and back without re-reading text", async () => {
    let pathRevision = 0;
    const buffer = { getTextRevision: () => 1, getPathRevision: () => pathRevision };
    editor.getBuffer = () => buffer;
    const read = mock.method(editor, "getText");
    const result = await request();
    assert.equal(result.isCurrent(), true);
    pathRevision += 2;
    assert.equal(result.isCurrent(), false);
    assert.equal(read.mock.callCount(), 1);
  });

  it("keeps a retained split current only while its buffer owns the synchronized source", async () => {
    const buffer = { getTextRevision: () => 1 };
    editor.getBuffer = () => buffer;
    document.editors = new Map([[editor, {}]]);
    const reply = await request();
    document.editor = { getBuffer: () => buffer };
    assert.equal(reply.isCurrent(), true);
    document.editor = { getBuffer: () => ({ getTextRevision: () => 1 }) };
    assert.equal(reply.isCurrent(), false);
  });

  it("checks the produced text budget for an editor without a reported source length", async () => {
    const result = 8 / 1024 / 1024;
    const get = lumine.config.get.bind(lumine.config);
    mock.method(lumine.config, "get", (key, ...args) =>
      key === "ide.maxDocumentSize" ? result : get(key, ...args),
    );
    source = "too large";
    await assert.rejects(
      request(),
      (actualError) =>
        actualError != null && isDeepStrictEqual(actualError.code, "IDE_DOCUMENT_SIZE_LIMIT"),
    );
    assert.equal(manager.activeSessionsForEditor.mock.callCount(), 0);
    assert.equal(session.request.mock.callCount(), 0);
    source = "small";
    assert.equal((await request()).document.text, source);
  });

  it("retains cancellation of a delivered result after removing source listeners", async () => {
    const controller = new AbortController();
    const reply = await request({ signal: controller.signal });
    assert.equal(reply.isCurrent(), true);
    controller.abort();
    assert.equal(reply.isCurrent(), false);
  });

  it("does not read or send a document with no grammar", async () => {
    const getGrammarResult = lumine.grammars.nullGrammar;
    mock.method(editor, "getGrammar", () => getGrammarResult);
    mock.method(editor, "getText", () => {});
    assert.equal(await request(), null);
    assert.equal(editor.getText.mock.callCount(), 0);
    assert.equal(manager.activeSessionsForEditor.mock.callCount(), 0);
    assert.equal(session.request.mock.callCount(), 0);
  });

  it("retires startup requests across None and the same restored grammar", async () => {
    const pack = await lumine.packages.activatePackage("language-text");
    await pack.resourceLoadPromise;
    editor = lumine.workspace.buildTextEditor();
    editor.setText("current");
    document.editor = editor;
    const grammar = editor.getGrammar();
    let finishStartup;
    manager.activeSessionsForEditor.mock.mockImplementation(
      (
        (values) => () =>
          values.shift()
      )([new Promise((resolve) => (finishStartup = resolve)), Promise.resolve([session])]),
    );
    const previous = request().then(
      (response) => ({ response }),
      (error) => ({ error }),
    );
    editor.setGrammar(lumine.grammars.nullGrammar);
    editor.setGrammar(grammar);
    const resumed = await request();
    assert.deepEqual(resumed.result, { text: "expanded" });
    finishStartup([session]);
    const outcome = await previous;
    assert.equal(outcome.error?.name, "AbortError");
    assert.equal(session.request.mock.callCount(), 1);
    editor.destroy();
  });

  it("cancels an uncooperative sync wait as soon as the editor selects None", async () => {
    const pack = await lumine.packages.activatePackage("language-text");
    await pack.resourceLoadPromise;
    editor = lumine.workspace.buildTextEditor();
    editor.setText("current");
    document.editor = editor;
    const result = new Promise(() => {});
    session.waitForDocumentSync.mock.mockImplementation(() => result);
    const previous = request().catch((error) => error);
    for (let index = 0; index < 10; index++) await Promise.resolve();
    assert.notEqual(session.waitForDocumentSync.mock.callCount(), 0);
    editor.setGrammar(lumine.grammars.nullGrammar);
    assert.equal((await previous).code, "IDE_DOCUMENT_CHANGED");
    assert.equal(session.request.mock.callCount(), 0);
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
    session.request.mock.mockImplementation(
      (
        (values) => () =>
          values.shift()
      )([new Promise((resolve) => (finishPrevious = resolve)), Promise.resolve({ text: "fresh" })]),
    );
    const previous = request().catch((error) => error);
    for (let index = 0; index < 20; index++) await Promise.resolve();
    assert.equal(session.request.mock.callCount(), 1);
    const previousSignal = session.request.mock.calls[0].arguments[2].signal;
    editor.setGrammar(lumine.grammars.nullGrammar);
    editor.setGrammar(grammar);
    assert.equal(previousSignal.aborted, true);
    assert.deepEqual((await request()).result, { text: "fresh" });
    finishPrevious({ text: "late" });
    assert.equal((await previous).code, "IDE_DOCUMENT_CHANGED");
    assert.equal(session.request.mock.callCount(), 2);
    editor.destroy();
  });

  it("finds a retained source owner through its canonical wire URI", async () => {
    document.editor = {};
    document.editors = new Map([[editor, {}]]);
    manager.uriForEditor = () => document.uri;

    assert.equal((await request()).document.uri, document.uri);
    const signal = session.request.mock.calls.at(-1).arguments[2].signal;
    assert.equal(signal.aborted, false);
    assert.deepEqual(session.request.mock.calls.at(-1).arguments[2], {
      signal,
      editor,
    });
  });

  it("rejects a source or path replacement while startup is pending", async () => {
    manager.activeSessionsForEditor.mock.mockImplementation(async () => {
      filePath = "replacement.dat";
      return [session];
    });
    await assert.rejects(
      request(),
      (actualError) =>
        actualError != null && isDeepStrictEqual(actualError.code, "IDE_DOCUMENT_CHANGED"),
    );
    assert.equal(session.request.mock.callCount(), 0);
  });

  it("rejects a replacement buffer with the same revision", async () => {
    let buffer = { getTextRevision: () => 1 };
    editor.getBuffer = () => buffer;
    session.waitForDocumentSync.mock.mockImplementation(async () => {
      buffer = { getTextRevision: () => 1 };
    });
    await assert.rejects(
      request(),
      (actualError) =>
        actualError != null && isDeepStrictEqual(actualError.code, "IDE_DOCUMENT_CHANGED"),
    );
    assert.equal(session.request.mock.callCount(), 0);
  });

  it("rejects a document generation change even when its text is restored", async () => {
    session.request.mock.mockImplementation(async () => {
      document.version++;
      return {};
    });
    await assert.rejects(
      request(),
      (actualError) =>
        actualError != null && isDeepStrictEqual(actualError.code, "IDE_DOCUMENT_CHANGED"),
    );
  });

  it("rejects a stopped route and results from a disposed service generation", async () => {
    session.request.mock.mockImplementation(async () => {
      active = false;
      return {};
    });
    await assert.rejects(
      request(),
      (actualError) => actualError != null && isDeepStrictEqual(actualError.name, "AbortError"),
    );
    active = true;
    session.request.mock.mockImplementation(async () => {
      session.state = "stopped";
      return {};
    });
    await assert.rejects(
      request(),
      (actualError) =>
        actualError != null && isDeepStrictEqual(actualError.code, "IDE_DOCUMENT_CHANGED"),
    );
  });

  it("cancels startup without waiting for an unavailable server", async () => {
    const result = new Promise(() => {});
    manager.activeSessionsForEditor.mock.mockImplementation(() => result);
    const controller = new AbortController();
    const pending = request({ signal: controller.signal });
    controller.abort(new Error("cancelled"));
    await assert.rejects(pending, { message: "cancelled" });
    assert.equal(session.request.mock.callCount(), 0);
  });

  it("enforces feature switches and revalidates domain preconditions after sync", async () => {
    manager.featureEnabled = () => false;
    await assert.rejects(
      request({ feature: "diagnostics" }),
      (actualError) =>
        actualError != null && isDeepStrictEqual(actualError.code, "IDE_FEATURE_DISABLED"),
    );
    manager.featureEnabled = () => true;
    assert.equal(await request({ validate: () => false }), null);
    assert.equal(session.request.mock.callCount(), 0);
  });

  it("rechecks feature changes during synchronization before sending a command", async () => {
    session.waitForDocumentSync.mock.mockImplementation(async () => {
      manager.featureEnabled = () => false;
    });
    await assert.rejects(
      request({ feature: "diagnostics" }),
      (actualError) =>
        actualError != null && isDeepStrictEqual(actualError.code, "IDE_FEATURE_DISABLED"),
    );
    assert.equal(session.request.mock.callCount(), 0);
  });

  it("rejects a replaced projection even when source and version are unchanged", async () => {
    document.projection = { isCurrent: () => true };
    session.request.mock.mockImplementation(async () => {
      document.projection = { isCurrent: () => true };
      return {};
    });
    await assert.rejects(
      request(),
      (actualError) =>
        actualError != null && isDeepStrictEqual(actualError.code, "IDE_DOCUMENT_CHANGED"),
    );
  });

  it("cancels an asynchronous parameter builder without sending its command", async () => {
    const controller = new AbortController();
    await assert.rejects(
      request({
        signal: controller.signal,
        params: () => {
          controller.abort(new Error("cancelled builder"));
          return new Promise(() => {});
        },
      }),
      { message: "cancelled builder" },
    );
    assert.equal(session.request.mock.callCount(), 0);
  });
});
