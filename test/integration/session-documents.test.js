const { describe, beforeEach, mock, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const SessionDocuments = require("../../lib/session/session-documents");
const C = require("../../lib/protocol/converters");
const { Range, TextBuffer } = require("lumine");
const ServerSession = require("../../lib/server-session");
const LanguageServerManager = require("../../lib/language-server-manager");

describe("session document ownership", () => {
  let documents, session, editor, editors;
  const uri = "file:///session-documents/source.test";
  const changes = {
    changes: [
      {
        oldRange: Range.fromObject([
          [0, 0],
          [0, 1],
        ]),
        oldText: "a",
        newText: "b",
      },
    ],
  };

  beforeEach(async () => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;
    editors = [];
    session = {
      state: "running",
      adapter: {},
      capabilities: { textDocumentSync: 2 },
      diagnosticTimers: new Map(),
      connection: { notify: mock.fn(async () => {}) },
      manager: {
        uriForEditor: () => uri,
        workspaceDocuments: { bindingFor: () => null },
        didCloseDocument: mock.fn(),
        publishDiagnostics: mock.fn(),
        log: mock.fn(),
      },
      supports: () => false,
      scheduleDiagnostics: mock.fn(),
      scheduleWorkspaceDiagnostics: mock.fn(),
      clearDiagnosticReportsForUri: mock.fn(),
      notify(method, params) {
        return this.connection.notify(method, params);
      },
    };
    documents = new SessionDocuments(session);
    editor = buildEditor();
  });

  afterEach(() => {
    documents.dispose();
    for (const item of editors) item.destroy();
  });

  function buildEditor() {
    const item = lumine.workspace.buildTextEditor();
    item.setText("alpha");
    editors.push(item);
    return item;
  }

  const messages = (method) =>
    globalThis.callArgs(session.connection.notify).filter(([name]) => name === method);

  const holdOpenWrite = () => {
    const started = Promise.withResolvers();
    const written = Promise.withResolvers();
    session.connection.notify.mock.mockImplementation((method) => {
      if (method !== "textDocument/didOpen") return;
      started.resolve();
      return written.promise;
    });
    return { started: started.promise, finish: written.resolve };
  };

  const holdFirstProjection = (fresh) => {
    const started = Promise.withResolvers();
    const projection = Promise.withResolvers();
    mock.method(editor, "whenGrammarSettled", async () => true);
    session.adapter.getDocumentProjection = mock.fn(() => fresh);
    session.adapter.getDocumentProjection.mock.mockImplementationOnce(() => {
      started.resolve();
      return projection.promise;
    });
    return { started: started.promise, resolve: projection.resolve };
  };

  it("does not transfer null-grammar text and closes a live document when None is selected", async () => {
    const grammar = editor.getGrammar();
    assert.notEqual(grammar, lumine.grammars.nullGrammar);
    editor.setGrammar(lumine.grammars.nullGrammar);
    const read = mock.method(editor, "getText");
    await documents.openEditor(editor);
    assert.equal(read.mock.callCount(), 0);
    assert.equal(session.connection.notify.mock.callCount(), 0);
    editor.setGrammar(grammar);
    await documents.openEditor(editor);
    assert.equal(messages("textDocument/didOpen").length, 1);
    editor.setGrammar(lumine.grammars.nullGrammar);
    assert.equal(documents.items.size, 0);
    assert.equal(messages("textDocument/didClose").length, 1);
    session.connection.notify.mock.resetCalls();
    editor.insertText("changed");
    assert.equal(session.connection.notify.mock.callCount(), 0);
    editor.setGrammar(grammar);
    await documents.openEditor(editor);
    assert.deepEqual(
      globalThis.callArgs(session.connection.notify).map(([method]) => method),
      ["textDocument/didOpen"],
    );
  });

  it("does not retain an editor destroyed before document attachment", async () => {
    editor.destroy();
    await documents.openEditor(editor);
    assert.equal(documents.items.size, 0);
    assert.equal(session.connection.notify.mock.callCount(), 0);

    const replacement = buildEditor();
    await documents.openEditor(replacement);
    assert.equal(documents.items.get(C.uriKey(uri)).editor, replacement);
    assert.equal(messages("textDocument/didOpen").length, 1);
  });

  it("does not read a suspended split view while retiring a shared buffer", async () => {
    const split = lumine.workspace.buildTextEditor({ buffer: editor.getBuffer() });
    editors.push(split);
    const grammar = editor.getGrammar();
    await documents.openEditor(editor);
    await documents.openEditor(split);
    await documents.openEditor(editor);
    const firstRead = mock.method(editor, "getText");
    const splitRead = mock.method(split, "getText");
    session.connection.notify.mock.resetCalls();
    editor.setGrammar(lumine.grammars.nullGrammar);
    assert.equal(split.getGrammar(), lumine.grammars.nullGrammar);
    assert.equal(firstRead.mock.callCount(), 0);
    assert.equal(splitRead.mock.callCount(), 0);
    assert.equal(documents.items.size, 0);
    assert.equal(messages("textDocument/didClose").length, 1);
    editor.setGrammar(grammar);
    await documents.openEditor(editor);
    await documents.openEditor(split);
    assert.equal(messages("textDocument/didOpen").length, 1);
    session.connection.notify.mock.resetCalls();
    editor.insertText("changed");
    await documents.waitForDocumentSync(documents.items.get(C.uriKey(uri)));
    assert.equal(messages("textDocument/didChange").length, 1);
  });

  it("sends one didOpen when ordinary reattachment includes both views of a file", async () => {
    const split = lumine.workspace.buildTextEditor({ buffer: editor.getBuffer() });
    editors.push(split);
    mock.method(editor, "getPath", () => __filename);
    mock.method(split, "getPath", () => __filename);
    const getTextEditorsResult = [editor, split];
    mock.method(lumine.workspace, "getTextEditors", () => getTextEditorsResult);
    const manager = Object.create(LanguageServerManager.prototype);
    manager.attachEditor = (item) => documents.openEditor(item);
    const write = holdOpenWrite();

    const attaching = manager.reattachAll();
    await write.started;
    const document = documents.items.get(C.uriKey(uri));
    try {
      assert.equal(document.editors.has(editor), true);
      assert.equal(document.editors.has(split), false);
    } finally {
      write.finish();
      await attaching;
    }
    assert.equal(documents.items.get(C.uriKey(uri)), document);
    assert.deepEqual([...document.editors.keys()], [editor, split]);
    assert.equal(messages("textDocument/didOpen").length, 1);
  });

  it("retains a valid URI alias when a new owner's projected text exceeds its budget", async () => {
    lumine.config.set("ide.maxDocumentSize", 1);
    const bad = buildEditor();
    mock.method(editor, "whenGrammarSettled", async () => true);
    mock.method(bad, "whenGrammarSettled", async () => true);
    session.adapter.getDocumentProjection = (item) => ({
      text: item === bad ? "x".repeat(1024 * 1024 + 1) : item.getText(),
      isCurrent: () => true,
    });
    await documents.openEditor(editor);
    const original = documents.items.get(C.uriKey(uri));
    await documents.openEditor(bad);
    assert.equal(documents.items.get(C.uriKey(uri)), original);
    assert.equal(documents.items.size, 1);
    assert.equal(documents.items.get(C.uriKey(uri)).editor, editor);
    assert.equal(messages("textDocument/didClose").length, 0);
    assert.equal(documents.isCurrentDocument(documents.items.get(C.uriKey(uri))), true);
  });

  it("refuses an unattached None edit projection before asking an adapter about its source", async () => {
    session.adapter.needsDocumentTransform = mock.fn(() => {
      editor.getText();
      return true;
    });
    session.adapter.getDocumentProjection = mock.fn();
    editor.setGrammar(lumine.grammars.nullGrammar);
    const read = mock.method(editor, "getText");
    await assert.rejects(documents.projectionForEdits(editor, uri));
    assert.equal(session.adapter.needsDocumentTransform.mock.callCount(), 0);
    assert.equal(session.adapter.getDocumentProjection.mock.callCount(), 0);
    assert.equal(read.mock.callCount(), 0);
  });

  it("cancels an unattached edit projection across None and resumes independently", async () => {
    const grammar = editor.getGrammar();
    const fresh = { text: "fresh", isCurrent: () => true };
    const previousProjection = holdFirstProjection(fresh);
    const previous = documents.projectionForEdits(editor, uri).catch((error) => error);
    await previousProjection.started;
    assert.equal(session.adapter.getDocumentProjection.mock.callCount(), 1);
    editor.setGrammar(lumine.grammars.nullGrammar);
    editor.setGrammar(grammar);
    assert.equal(await documents.projectionForEdits(editor, uri), fresh);
    previousProjection.resolve({ text: "obsolete", isCurrent: () => true });
    assert.equal((await previous).code, "PROJECTION_STALE");
    assert.equal(session.adapter.getDocumentProjection.mock.callCount(), 2);
    assert.equal(session.connection.notify.mock.callCount(), 0);
  });

  it("discards an old projection after None and an immediate grammar restore", async () => {
    const grammar = editor.getGrammar();
    const previousProjection = holdFirstProjection({
      text: "fresh projection",
      isCurrent: () => true,
    });
    const previous = documents.openEditor(editor).then(
      () => ({}),
      (error) => ({ error }),
    );
    await previousProjection.started;
    assert.equal(session.adapter.getDocumentProjection.mock.callCount(), 1);
    editor.setGrammar(lumine.grammars.nullGrammar);
    editor.setGrammar(grammar);
    await documents.openEditor(editor);
    assert.equal((await previous).error?.name, "AbortError");
    const current = documents.items.get(C.uriKey(uri));
    assert.equal(current.projection.text, "fresh projection");
    previousProjection.resolve({ text: "old projection", isCurrent: () => true });
    await documents.waitForDocumentSync(current);
    assert.equal(current.projection.text, "fresh projection");
    assert.equal(documents.items.get(C.uriKey(uri)), current);
    assert.equal(messages("textDocument/didOpen").length, 1);
  });

  it("reopens a URI left behind by an obsolete editor", async () => {
    await documents.openEditor(editor);
    const obsolete = documents.items.get(C.uriKey(uri));
    // Model a delayed attachment from before the destroyed-editor guard: its
    // subscription was installed after the editor's destroy event had fired.
    obsolete.subscriptions.dispose();
    editor.destroy();
    const replacement = buildEditor();
    await documents.openEditor(replacement);

    assert.equal(documents.items.get(C.uriKey(uri)).editor, replacement);
    assert.equal(messages("textDocument/didOpen").length, 2);
    assert.equal(messages("textDocument/didClose").length, 1);
  });

  it("rejects change, save and destroy callbacks from a retired URI generation", async () => {
    await documents.openEditor(editor);
    const previous = documents.items.get(C.uriKey(uri));
    documents.detachEditor(editor);
    const replacement = buildEditor();
    await documents.openEditor(replacement);
    const current = documents.items.get(C.uriKey(uri));
    session.connection.notify.mock.resetCalls();

    documents.changeDocument(previous, changes);
    await documents.saveDocument(previous, { includeText: true });
    documents.closeDocument(uri, previous);

    assert.equal(documents.items.get(C.uriKey(uri)), current);
    assert.equal(current.version, 1);
    assert.equal(session.connection.notify.mock.callCount(), 0);
  });

  it("cancels an obsolete grammar wait before reopening the same URI", async () => {
    const grammar = Promise.withResolvers();
    const settled = mock.method(editor, "whenGrammarSettled", () => grammar.promise);
    session.adapter.getDocumentProjection = mock.fn((item) => ({
      text: item.getText(),
      isCurrent: () => true,
    }));
    const opening = documents.openEditor(editor);
    const previous = documents.items.get(C.uriKey(uri));
    documents.detachEditor(editor);
    settled.mock.mockImplementation(async () => true);
    await documents.openEditor(editor);
    grammar.resolve(true);
    await opening;

    assert.equal(previous.syncAbortController.signal.aborted, true);
    assert.equal(messages("textDocument/didOpen").length, 1);
    assert.equal(session.adapter.getDocumentProjection.mock.callCount(), 1);
  });

  it("waits for didOpen before letting a second attachment complete", async () => {
    const write = holdOpenWrite();
    const first = documents.openEditor(editor);
    let joined = false;
    const second = documents.openEditor(editor).then(() => (joined = true));
    await write.started;
    assert.equal(joined, false);
    write.finish();
    await Promise.all([first, second]);
    assert.equal(messages("textDocument/didOpen").length, 1);
  });

  it("keeps incremental edits and equal aliases off the full-text path", async () => {
    const text = "alpha😀\r\n".repeat(4096);
    editor.setText(text);
    const alias = buildEditor();
    alias.setText(text);
    const split = lumine.workspace.buildTextEditor({ buffer: alias.getBuffer() });
    editors.push(split);
    const readOwner = mock.method(editor, "getText");
    const readAlias = mock.method(alias, "getText");
    const readSplit = mock.method(split, "getText");

    await documents.openEditor(editor);
    assert.equal(readOwner.mock.callCount(), 1);
    assert.partialDeepStrictEqual(messages("textDocument/didOpen")[0][1].textDocument, {
      text: text,
      version: 1,
    });
    readOwner.mock.resetCalls();
    await documents.openEditor(alias);
    await documents.openEditor(split);
    assert.deepEqual(messages("textDocument/didChange"), []);

    split.getBuffer().setTextInRange(
      [
        [0, 0],
        [0, 1],
      ],
      "A",
    );
    assert.deepEqual(messages("textDocument/didChange"), [
      [
        "textDocument/didChange",
        {
          textDocument: { uri, version: 2 },
          contentChanges: [
            {
              range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
              rangeLength: 1,
              text: "A",
            },
          ],
        },
      ],
    ]);
    assert.equal(readOwner.mock.callCount(), 0);
    assert.equal(readAlias.mock.callCount(), 0);
    assert.equal(readSplit.mock.callCount(), 0);
  });

  it("observes edits once per buffer across splits, ownership changes and alias handoffs", async () => {
    const split = editor.copy();
    const second = editor.copy();
    const alias = buildEditor();
    editors.push(split, second);
    const buffer = editor.getBuffer();
    const subscribe = mock.method(buffer, "onDidChangeText");
    const watchAlias = mock.method(alias.getBuffer(), "onDidChangeText");
    for (const item of [editor, split, second, alias]) await documents.openEditor(item);
    assert.equal(subscribe.mock.callCount(), 1);
    assert.equal(watchAlias.mock.callCount(), 1);
    const dispose = mock.method(subscribe.mock.calls[0].result, "dispose");
    editor.destroy();
    assert.equal(dispose.mock.callCount(), 0);
    second.insertText("1");
    const document = documents.items.get(uri);
    await documents.waitForDocumentSync(document);
    assert.ok(document.editor.getBuffer() === buffer, "The edited alias should own the document");
    assert.deepEqual(messages("textDocument/didChange")[0][1].contentChanges, [
      { text: second.getText() },
    ]);
    document.editor.destroy();
    assert.equal(dispose.mock.callCount(), 0);
    const remaining = split.isDestroyed() ? second : split;
    remaining.insertText("2");
    assert.equal(messages("textDocument/didChange").length, 2);
    assert.equal(messages("textDocument/didChange")[1][1].contentChanges[0].text, "2");
    // Keep the emitter alive across the last editor's destruction, but release
    // the buffer before the renderer resets the grammar driving its parser.
    buffer.retain();
    try {
      remaining.destroy();
      assert.equal(buffer.isDestroyed(), false);
      assert.equal(dispose.mock.callCount(), 1);
    } finally {
      buffer.release();
    }
    await documents.waitForDocumentSync(document);
    assert.ok(document.editor === alias, "The remaining buffer should own the document");
    assert.deepEqual(messages("textDocument/didChange").at(-1)[1].contentChanges, [
      { text: "alpha" },
    ]);
  });

  it("avoids reading inserted text for a queued change replaced by a projection", async () => {
    session.adapter.getDocumentProjection = () => ({ text: "masked", isCurrent: () => true });
    await documents.openEditor(editor);
    const document = documents.items.get(uri);
    const inserted = TextBuffer.createTextSnapshot("secret".repeat(65536));
    const read = mock.fn(() => inserted.toString());
    documents.changeDocument(document, {
      changes: [
        {
          ...changes.changes[0],
          newTextSource: { length: inserted.length, toString: read },
          get newText() {
            return read();
          },
        },
      ],
    });
    await documents.waitForDocumentSync(document);
    assert.equal(read.mock.callCount(), 0);
    assert.deepEqual(messages("textDocument/didChange")[0][1].contentChanges, [{ text: "masked" }]);
  });

  it("synchronizes only the latest source when a transform triggers another edit", async () => {
    session.adapter.transformDocumentText = (text) => {
      if (text === "middle") editor.setText("final");
      return text.toUpperCase();
    };
    await documents.openEditor(editor);
    editor.setText("middle");
    await documents.waitForDocumentSync(documents.items.get(uri));
    assert.deepEqual(messages("textDocument/didChange"), [
      [
        "textDocument/didChange",
        { textDocument: { uri, version: 3 }, contentChanges: [{ text: "FINAL" }] },
      ],
    ]);
  });

  for (const phase of ["open", "save"]) {
    it(`does not send a late ${phase} when a transform closes its editor`, async () => {
      let closing = phase === "open";
      session.adapter.transformDocumentText = (text) => {
        if (closing) editor.destroy();
        return text;
      };
      await documents.openEditor(editor);
      if (phase === "save") {
        closing = true;
        await documents.saveDocument(documents.items.get(uri), { includeText: true });
      }
      assert.equal(documents.items.size, 0);
      assert.deepEqual(
        globalThis.callArgs(session.connection.notify).map(([method]) => method),
        phase === "open" ? [] : ["textDocument/didOpen", "textDocument/didClose"],
      );
    });
  }

  function diagnosticSession() {
    const manager = new LanguageServerManager();
    mock.method(manager, "uriForEditor", () => uri);
    const adapter = { id: "fixture:diagnostics", caseSensitiveFileNames: false };
    manager.adapters.set(adapter.id, adapter);
    const owner = new ServerSession(manager, adapter, "", {});
    owner.state = "running";
    owner.connection = session.connection;
    owner.capabilities = { textDocumentSync: 2, diagnosticProvider: true };
    mock.method(owner, "scheduleDiagnostics", () => {});
    return owner;
  }

  function disposeDiagnosticSession(owner) {
    owner.disposeDiagnosticPullState();
    owner.documentSync.dispose();
    owner.manager.emitter.dispose();
  }

  const finding = {
    message: "finding",
    range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
  };

  it("fingerprints diagnostic registrations only when retaining definitions", () => {
    const owner = diagnosticSession();
    const serialize = mock.fn(() => ({ identifier: "dynamic" }));
    const registration = {
      id: "sample",
      method: "textDocument/diagnostic",
      registerOptions: { identifier: "dynamic", toJSON: serialize },
    };
    const registrations = new Map([[registration.id, registration]]);
    owner.manager.dynamicCapabilities.set(owner, registrations);
    try {
      assert.equal(owner.supports("textDocument/diagnostic", editor), true);
      assert.equal(owner.supportsWorkspaceDiagnostics(), false);
      assert.equal(serialize.mock.callCount(), 0);
      owner.rememberDiagnosticProviders(owner.diagnosticProviders(editor));
      owner.rememberDiagnosticProviders(owner.diagnosticProviders(editor));
      assert.equal(serialize.mock.callCount(), 1);
      assert.equal(
        owner.diagnosticProviderDefinitions.get("dynamic:sample"),
        '{"identifier":"dynamic"}',
      );
      registrations.clear();
      owner.capabilities.diagnosticProvider = false;
      assert.equal(owner.supports("textDocument/diagnostic", editor), false);
    } finally {
      disposeDiagnosticSession(owner);
    }
  });

  it("pulls fresh diagnostics for an equal-text alias while retaining split and workspace IDs", async () => {
    const alias = buildEditor();
    const split = alias.copy();
    editors.push(split);
    const owner = diagnosticSession();
    const { manager } = owner;
    const stale = Promise.withResolvers();
    const request = mock.method(
      owner,
      "request",
      async (_method, { previousResultId }, { editor: source }) => {
        if (source === editor && previousResultId) return stale.promise;
        if (previousResultId) return { kind: "unchanged", resultId: previousResultId };
        const resultId = source === editor ? "original" : "replacement";
        return { kind: "full", resultId, items: [finding] };
      },
    );
    const otherUri = C.pathToUri(__filename);
    try {
      await owner.openEditor(editor);
      const document = owner.documents.get(uri);
      await owner.processWorkspaceDiagnosticItems([
        { uri: otherUri, kind: "full", resultId: "workspace", items: [finding] },
      ]);
      await owner.pullDiagnostics(document);
      assert.equal(document.diagnosticResultId, "original");
      const previous = owner.pullDiagnostics(document);
      const { signal } = request.mock.calls.at(-1).arguments[2];
      owner.scheduleDiagnostics.mock.resetCalls();
      await owner.openEditor(alias);
      assert.equal(signal.aborted, true);
      assert.deepEqual(globalThis.callArgs(owner.scheduleDiagnostics), [[document, 0]]);
      assert.equal(document.diagnosticResultId, undefined);
      stale.resolve({ kind: "full", resultId: "obsolete", items: [finding] });
      await previous;
      assert.deepEqual(manager.diagnosticsFor(owner, uri), []);

      await owner.pullDiagnostics(document);
      assert.equal(request.mock.calls.at(-1).arguments[1].previousResultId, undefined);
      const entry = manager.diagnostics.get(owner).get(C.uriKey(uri));
      assert.equal(manager.diagnosticSources.get(entry).buffer, alias.getBuffer());
      await owner.openEditor(split);
      await owner.pullDiagnostics(document);
      assert.equal(request.mock.calls.at(-1).arguments[1].previousResultId, "replacement");
      assert.deepEqual(manager.diagnosticsFor(owner, uri), [finding]);
      assert.deepEqual(owner.previousWorkspaceDiagnosticResultIds("static"), [
        { uri: otherUri, value: "workspace" },
      ]);
    } finally {
      stale.resolve();
      disposeDiagnosticSession(owner);
    }
  });

  it("drops unpublished sources for all aliases before the next provider merges them", async () => {
    const owner = diagnosticSession();
    const { manager } = owner;
    const originalUri = C.pathToUri(__filename);
    const aliasUri = C.pathToUri(__filename.toUpperCase());
    const alias = buildEditor();
    manager.uriForEditor.mock.mockImplementation((source) =>
      source === alias ? aliasUri : originalUri,
    );
    const old = Array(require("../../lib/diagnostics/prepare-diagnostics").ASYNC_THRESHOLD).fill(
      finding,
    );
    const workspace = { ...finding, message: "workspace" };
    const fresh = { ...finding, message: "replacement" };
    try {
      await owner.processWorkspaceDiagnosticItems(
        [{ uri: originalUri, kind: "full", resultId: "workspace-id", items: [workspace] }],
        "workspace-only",
      );
      await owner.openEditor(editor);
      const pushed = owner.publishPushedDiagnostics({ uri: originalUri, diagnostics: old });
      const pulled = owner.publishDiagnosticReport(aliasUri, { kind: "full", items: old });
      assert.equal(owner.diagnosticPublications.size, 2);
      await owner.openEditor(alias);
      assert.deepEqual(await Promise.all([pushed, pulled]), [false, false]);
      assert.equal(owner.diagnosticReports.has(C.uriKey(aliasUri)), false);
      await owner.publishDiagnosticReport(originalUri, { kind: "full", items: [fresh] });
      assert.deepEqual(manager.diagnosticsFor(owner, originalUri), [workspace, fresh]);
      assert.deepEqual(owner.previousWorkspaceDiagnosticResultIds("workspace-only"), [
        { uri: originalUri, value: "workspace-id" },
      ]);
    } finally {
      disposeDiagnosticSession(owner);
    }
  });

  it("sends a full replacement when the changed alias closes after its incremental edit", async () => {
    const alias = buildEditor();
    await documents.openEditor(editor);
    await documents.openEditor(alias);
    alias.getBuffer().setTextInRange(
      [
        [0, 0],
        [0, 1],
      ],
      "A",
    );
    const previousBuffer = alias.getBuffer();
    const read = mock.method(editor, "getText");
    alias.destroy();
    assert.equal(previousBuffer.isDestroyed(), true);

    await documents.waitForDocumentSync(documents.items.get(C.uriKey(uri)));
    assert.deepEqual(
      messages("textDocument/didChange").map(([, params]) => params.textDocument.version),
      [2, 3],
    );
    assert.deepEqual(messages("textDocument/didChange").at(-1)[1].contentChanges, [
      { text: "alpha" },
    ]);
    assert.equal(read.mock.callCount(), 1);
  });

  it("includes an immediate alias edit in the queued full replacement", async () => {
    const alias = buildEditor();
    alias.setText("new\nsource");
    await documents.openEditor(editor);

    const attaching = documents.openEditor(alias);
    alias.setTextInBufferRange(
      [
        [1, 0],
        [1, 1],
      ],
      "S",
    );
    assert.deepEqual(messages("textDocument/didChange"), []);
    await attaching;

    assert.deepEqual(messages("textDocument/didChange"), [
      [
        "textDocument/didChange",
        { textDocument: { uri, version: 3 }, contentChanges: [{ text: "new\nSource" }] },
      ],
    ]);

    alias.setTextInBufferRange(
      [
        [0, 0],
        [0, 1],
      ],
      "N",
    );
    assert.deepEqual(messages("textDocument/didChange").at(-1)[1], {
      textDocument: { uri, version: 4 },
      contentChanges: [
        {
          range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
          rangeLength: 1,
          text: "N",
        },
      ],
    });
  });

  it("measures the removed UTF-16 range without materializing its text", async () => {
    editor.setText("😀alpha");
    await documents.openEditor(editor);
    const readRemovedText = mock.fn(() => "😀a");
    const change = {
      oldRange: Range.fromObject([
        [0, 0],
        [0, 3],
      ]),
      oldTextSource: TextBuffer.createTextSnapshot("😀a"),
      get oldText() {
        return readRemovedText();
      },
      newText: "A",
    };
    documents.changeDocument(documents.items.get(C.uriKey(uri)), { changes: [change] });

    assert.deepEqual(messages("textDocument/didChange")[0][1].contentChanges, [
      {
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } },
        rangeLength: 3,
        text: "A",
      },
    ]);
    assert.equal(readRemovedText.mock.callCount(), 0);
  });

  it("keeps an alias edit behind a full replacement already being written", async () => {
    const alias = buildEditor();
    alias.setText("new\nsource");
    await documents.openEditor(editor);
    const writing = Promise.withResolvers();
    const written = Promise.withResolvers();
    session.connection.notify.mock.mockImplementation((method, params) => {
      if (method === "textDocument/didChange" && params.textDocument.version === 2) {
        writing.resolve();
        return written.promise;
      }
    });

    const attaching = documents.openEditor(alias);
    await writing.promise;
    try {
      alias.setTextInBufferRange(
        [
          [1, 0],
          [1, 1],
        ],
        "S",
      );
      assert.deepEqual(
        messages("textDocument/didChange").map(([, params]) => params.textDocument.version),
        [2],
      );
    } finally {
      written.resolve();
      await attaching;
    }

    assert.deepEqual(messages("textDocument/didChange"), [
      [
        "textDocument/didChange",
        { textDocument: { uri, version: 2 }, contentChanges: [{ text: "new\nsource" }] },
      ],
      [
        "textDocument/didChange",
        {
          textDocument: { uri, version: 3 },
          contentChanges: [
            {
              range: { start: { line: 1, character: 0 }, end: { line: 1, character: 1 } },
              rangeLength: 1,
              text: "S",
            },
          ],
        },
      ],
    ]);
  });

  it("checks a captured document without rereading text or accepting a newer version", async () => {
    await documents.openEditor(editor);
    const read = mock.method(editor, "getText");
    const snapshot = documents.requestDocumentSnapshots().get(C.uriKey(uri));
    assert.equal(snapshot.text, "alpha");
    assert.equal(snapshot.isCurrent(), true);
    assert.equal(read.mock.callCount(), 1);

    editor.setText("new text");
    editor.setText("alpha");
    assert.equal(snapshot.isCurrent(), false);
    assert.equal(read.mock.callCount(), 1);
  });

  it("captures editor-less notebook text and invalidates it when an editor arrives", () => {
    const record = {
      cells: [{ id: "cell", text: "stored = 1" }],
      cellVersion: () => 3,
      cellText: (cell) => cell.text,
    };
    documents.adoptNotebookCell({ record, cellId: "cell", editor: null, uri });
    const snapshot = documents.requestDocumentSnapshots().get(C.uriKey(uri));
    assert.equal(snapshot.text, "stored = 1");
    assert.equal(snapshot.version, 3);
    assert.equal(snapshot.isCurrent(), true);

    documents.adoptNotebookCell({ record, cellId: "cell", editor, uri });
    assert.equal(snapshot.isCurrent(), false);
    const attached = documents.requestDocumentSnapshots().get(C.uriKey(uri));
    assert.equal(attached.text, "alpha");
    assert.equal(attached.isCurrent(), true);
    documents.releaseNotebookCell(uri);
    assert.equal(attached.isCurrent(), false);
  });

  it("invalidates editor-less notebook snapshots after stored text or ownership changes", () => {
    const record = {
      cells: [{ id: "cell", text: "before" }],
      cellVersion: () => 1,
      cellText: (cell) => cell.text,
    };
    documents.adoptNotebookCell({ record, cellId: "cell", editor: null, uri });
    const snapshot = documents.requestDocumentSnapshots().get(C.uriKey(uri));
    record.cells[0].text = "after";
    assert.equal(snapshot.isCurrent(), false);
    const changed = documents.requestDocumentSnapshots().get(C.uriKey(uri));
    const cell = record.cells[0];
    record.cells = [];
    assert.equal(changed.isCurrent(), false);
    record.cells = [cell];
    assert.equal(changed.isCurrent(), true);
    record.disposed = true;
    assert.equal(changed.isCurrent(), false);
  });

  it("keeps notebook cells out of the plain document notification lifecycle", async () => {
    const record = { cellVersion: () => 1 };
    documents.adoptNotebookCell({ record, cellId: "cell", editor, uri });
    session.manager.workspaceDocuments.bindingFor = () => ({ record });
    await documents.openEditor(editor);
    documents.changeDocument(documents.items.get(C.uriKey(uri)), changes);
    documents.detachEditor(editor);
    assert.equal(documents.items.size, 1);
    documents.closeDocument(uri);

    assert.equal(session.connection.notify.mock.callCount(), 0);
    assert.equal(documents.items.size, 0);
    globalThis.assertCalledWith(session.clearDiagnosticReportsForUri, uri);
    globalThis.assertCalledWith(
      session.manager.publishDiagnostics,
      session,
      { uri, diagnostics: [] },
      true,
    );
  });

  it("serializes temporary document callbacks and closes failures before the next open", async () => {
    const work = Promise.withResolvers();
    const started = Promise.withResolvers();
    const first = documents.withTemporaryDocument(
      { uri: `${uri}?temporary=1`, languageId: "test", text: "first" },
      async () => {
        started.resolve();
        await work.promise;
        throw new Error("request failed");
      },
    );
    const failed = assert.rejects(first, { message: "request failed" });
    await started.promise;
    const second = documents.withTemporaryDocument(
      { uri: `${uri}?temporary=2`, languageId: "test", text: "second" },
      async () => "result",
    );
    assert.equal(messages("textDocument/didOpen").length, 1);
    work.resolve();
    await failed;
    assert.equal(await second, "result");
    assert.deepEqual(
      globalThis.callArgs(session.connection.notify).map(([method]) => method),
      [
        "textDocument/didOpen",
        "textDocument/didClose",
        "textDocument/didOpen",
        "textDocument/didClose",
      ],
    );
    assert.equal(documents.isTemporaryDocumentUri(`${uri}?temporary=1`), true);
    assert.equal(documents.temporaryDocuments.size, 0);
  });

  it("refuses a temporary callback after its session generation was disposed", async () => {
    const write = holdOpenWrite();
    const callback = mock.fn();
    const opening = documents.withTemporaryDocument(
      { uri: `${uri}?temporary=1`, languageId: "test", text: "temporary" },
      callback,
    );
    const rejected = assert.rejects(opening, {
      message: "Temporary language server document is no longer open",
    });
    await write.started;
    documents.dispose();
    write.finish();
    await rejected;
    assert.equal(callback.mock.callCount(), 0);
    assert.equal(messages("textDocument/didClose").length, 0);
  });

  it("aborts projection work and all document snapshots on disposal", async () => {
    session.adapter.getDocumentProjection = (item) => ({
      text: item.getText(),
      isCurrent: () => true,
    });
    await documents.openEditor(editor);
    const document = documents.items.get(C.uriKey(uri));
    const snapshot = documents.requestDocumentSnapshots().get(C.uriKey(uri));
    documents.dispose();
    assert.equal(document.syncAbortController.signal.aborted, true);
    assert.equal(snapshot.isCurrent(), false);
    await documents.openEditor(editor);
    assert.equal(messages("textDocument/didOpen").length, 1);
  });

  it("retires documents when emergency teardown follows an already exited process", async () => {
    session.manager.clearProgress = mock.fn();
    const owner = new ServerSession(session.manager, {}, "", {});
    owner.state = "running";
    owner.capabilities = session.capabilities;
    owner.connection = session.connection;
    owner.scheduleDiagnostics = () => {};
    documents = owner.documentSync;
    await documents.openEditor(editor);
    owner.processExited = true;
    owner.kill();

    assert.equal(documents.items.size, 0);
    await documents.openEditor(editor);
    assert.equal(messages("textDocument/didOpen").length, 1);
  });
});
