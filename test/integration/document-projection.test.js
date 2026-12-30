const { describe, beforeEach, afterEach, it, mock } = require("node:test");
const assert = require("node:assert/strict");
const specDirectory = require("node:path").resolve(__dirname, "../../spec");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { Range } = require("lumine");
const C = require("../../lib/protocol/converters");
const ServerSession = require("../../lib/server-session");
const Manager = require("../../lib/language-server-manager");
const Projections = require("../../lib/documents/document-projections");
const CompletionProvider = require("../../lib/completion-provider");
const CodeFormatProvider = require("../../lib/providers/code-format-provider");
const { publishSession } = require("../../spec/helpers/session-fixtures");

describe("AST document projections", () => {
  let directory, manager, session, source, editor;
  const fixture = path.join(specDirectory, "fixtures", "fake-server.js");
  const text =
    "value = %p\nnext_name = value\n# %% [markdown]\n# literal Markdown\n# %% [raw]\nraw payload\n# %%\nresult: int = 'wrong'\n";

  beforeEach(async () => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;

    directory = fs.mkdtempSync(path.join(os.tmpdir(), "ide-projection-"));
    lumine.project.setPaths([directory]);
    const grammar = await lumine.packages.activatePackage("language-ipython");
    source = grammar.mainModule.provideIPythonSource();
    manager = new Manager();
    const filename = path.join(directory, "source.ipy");
    fs.writeFileSync(filename, text);
    editor = await lumine.workspace.open(filename);
  });
  afterEach(async () => {
    await session?.stop();
    await manager.deactivate();
    editor?.destroy();
    await lumine.fileWatchClient.settlePendingTeardown();
    // Windows can finish deleting a watched file after its handle closes.
    // Retry only fixture removal, and still fail if cleanup cannot complete.
    await fs.promises.rm(directory, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    });
  });
  async function start(extra = {}, responses = {}, capabilities = {}) {
    const launch = {
      command: process.execPath,
      args: [
        fixture,
        JSON.stringify({
          capabilities: { textDocumentSync: 2, hoverProvider: true, ...capabilities },
          responses,
        }),
      ],
      env: { ELECTRON_RUN_AS_NODE: "1" },
      transport: "stdio",
    };
    session = new ServerSession(
      manager,
      {
        id: "projection-contract",
        displayName: "Projection contract",
        grammarScopes: ["source.python.ipy"],
        needsDocumentTransform: (item) => item?.getGrammar().scopeName === "source.python.ipy",
        getDocumentProjection: (item, options) => source.project(item, options),
        ...extra,
      },
      directory,
      launch,
    );
    await session.start();
    return session;
  }
  const messages = () => session.request("test/getReceived");
  const params = (row, column) => ({
    textDocument: { uri: C.pathToUri(editor.getPath()) },
    position: { line: row, character: column },
  });

  async function useIdentitySource() {
    editor.setText("first = 1\n# %% [code]\nsecond = 2\n");
    await editor.whenGrammarSettled();
    assert.equal((await source.project(editor)).isIdentity, true);
  }
  it("sends original incremental ranges when both AST snapshots use original text", async () => {
    await useIdentitySource();
    await start();
    await session.openEditor(editor);
    editor.setTextInBufferRange(
      [
        [0, 8],
        [0, 9],
      ],
      "3",
    );
    await session.request("textDocument/hover", params(0, 2));
    const changes = (await messages()).filter((item) => item.method === "textDocument/didChange");
    assert.equal(changes.length, 1);
    assert.deepEqual(changes[0].params.contentChanges, [
      {
        range: { start: { line: 0, character: 8 }, end: { line: 0, character: 9 } },
        rangeLength: 1,
        text: "3",
      },
    ]);
    assert.equal(session.projectionForEditor(editor).isCurrent(), true);
  });
  it("coalesces identity edits in original transaction order before concurrent queries", async () => {
    await useIdentitySource();
    await start();
    await session.openEditor(editor);
    let release, entered;
    const waiting = new Promise((resolve) => {
      release = resolve;
    });
    const preparing = new Promise((resolve) => {
      entered = resolve;
    });
    session.adapter.getDocumentProjection = async (item, options) => {
      entered();
      await waiting;
      return source.project(item, options);
    };
    editor.setTextInBufferRange(
      [
        [0, 0],
        [0, 0],
      ],
      "pre_",
    );
    await preparing;
    editor.setTextInBufferRange(
      [
        [0, 4],
        [0, 4],
      ],
      "post_",
    );
    editor.setTextInBufferRange(
      [
        [2, 9],
        [2, 10],
      ],
      "4",
    );
    const requests = Promise.all(
      [0, 1, 2].map(() => session.request("textDocument/hover", params(0, 2))),
    );
    release();
    await requests;
    const traffic = await messages();
    const changes = traffic.filter((item) => item.method === "textDocument/didChange");
    assert.equal(changes.length, 1);
    assert.equal(changes[0].params.textDocument.version, 4);
    assert.deepEqual(
      changes[0].params.contentChanges.map((item) => item.text),
      ["pre_", "post_", "4"],
    );
    const opened = traffic.find((item) => item.method === "textDocument/didOpen");
    const { TextBuffer } = require("lumine");
    const serverBuffer = new TextBuffer({ text: opened.params.textDocument.text });
    try {
      for (const change of changes[0].params.contentChanges)
        serverBuffer.setTextInRange(C.rangeFromLsp(change.range), change.text);
      assert.equal(serverBuffer.getText(), editor.getText());
    } finally {
      serverBuffer.destroy();
    }
    assert.ok(
      traffic.indexOf(changes[0]) <
        traffic.findIndex((item) => item.method === "textDocument/hover"),
    );
    assert.equal(traffic.filter((item) => item.method === "textDocument/hover").length, 3);
  });
  for (const transition of ["raw cell", "foreign cell magic", "expanded assignment magic"]) {
    it(`uses full updates across ${transition} transitions and resumes safe original ranges`, async () => {
      await useIdentitySource();
      await start();
      await session.openEditor(editor);
      let restore;
      if (transition === "raw cell") {
        editor.setTextInBufferRange(
          [
            [1, 0],
            [1, editor.getBuffer().lineLengthForRow(1)],
          ],
          "# %% [raw]",
        );
        restore = () =>
          editor.setTextInBufferRange(
            [
              [1, 0],
              [1, editor.getBuffer().lineLengthForRow(1)],
            ],
            "# %% [code]",
          );
      } else if (transition === "foreign cell magic") {
        editor.setTextInBufferRange(
          [
            [2, 0],
            [2, 0],
          ],
          "%%bash\n",
        );
        restore = () =>
          editor.setTextInBufferRange(
            [
              [2, 0],
              [3, 0],
            ],
            "",
          );
      } else {
        editor.setTextInBufferRange(
          [
            [0, 8],
            [0, 9],
          ],
          "%pwd",
        );
        restore = () =>
          editor.setTextInBufferRange(
            [
              [0, 8],
              [0, 12],
            ],
            "1",
          );
      }
      await session.request("textDocument/hover", params(0, 2));
      assert.equal(session.projectionForEditor(editor).isIdentity, false);
      restore();
      await session.request("textDocument/hover", params(0, 2));
      assert.equal(session.projectionForEditor(editor).isIdentity, true);
      editor.setTextInBufferRange(
        [
          [0, 8],
          [0, 9],
        ],
        "3",
      );
      await session.request("textDocument/hover", params(0, 2));
      const changes = (await messages()).filter((item) => item.method === "textDocument/didChange");
      assert.equal(changes.length, 3);
      assert.equal(
        changes
          .slice(0, 2)
          .every(
            (item) =>
              item.params.contentChanges.length === 1 && !item.params.contentChanges[0].range,
          ),
        true,
      );
      assert.deepEqual(changes[2].params.contentChanges[0].range, {
        start: { line: 0, character: 8 },
        end: { line: 0, character: 9 },
      });
      assert.equal(changes[2].params.contentChanges[0].text, "3");
      assert.ok(!changes[0].params.contentChanges[0].text.includes("%%bash"));
      assert.ok(!changes[0].params.contentChanges[0].text.includes("%pwd"));
    });
  }
  it("keeps full synchronization for snapshots without an explicit identity contract", async () => {
    await useIdentitySource();
    await start({
      getDocumentProjection: async (item, options) => ({
        ...(await source.project(item, options)),
        isIdentity: undefined,
      }),
    });
    await session.openEditor(editor);
    editor.setTextInBufferRange(
      [
        [0, 8],
        [0, 9],
      ],
      "3",
    );
    await session.request("textDocument/hover", params(0, 2));
    const changes = (await messages()).filter((item) => item.method === "textDocument/didChange");
    assert.equal(changes.length, 1);
    assert.deepEqual(changes[0].params.contentChanges, [{ text: editor.getText() }]);
  });
  it("does not replay identity edits already represented by a pending didOpen snapshot", async () => {
    await useIdentitySource();
    let release, entered;
    const waiting = new Promise((resolve) => {
      release = resolve;
    });
    const preparing = new Promise((resolve) => {
      entered = resolve;
    });
    await start({
      getDocumentProjection: async (item, options) => {
        entered();
        await waiting;
        return source.project(item, options);
      },
    });
    const opening = session.openEditor(editor);
    await preparing;
    editor.setTextInBufferRange(
      [
        [0, 0],
        [0, 0],
      ],
      "pre_",
    );
    const request = session.request("textDocument/hover", params(0, 2));
    release();
    await opening;
    await request;
    const traffic = await messages();
    const opened = traffic.find((item) => item.method === "textDocument/didOpen");
    const changes = traffic.filter((item) => item.method === "textDocument/didChange");
    assert.equal(opened.params.textDocument.text, editor.getText());
    assert.equal(changes.length, 1);
    assert.deepEqual(changes[0].params.contentChanges, [{ text: editor.getText() }]);
    assert.ok(traffic.indexOf(opened) < traffic.indexOf(changes[0]));
    assert.ok(
      traffic.indexOf(changes[0]) <
        traffic.findIndex((item) => item.method === "textDocument/hover"),
    );
  });

  it("opens only projected source under the original .ipy URI", async () => {
    await start();
    await session.openEditor(editor);
    const opened = (await messages()).find((item) => item.method === "textDocument/didOpen");
    assert.equal(opened.params.textDocument.uri, C.pathToUri(editor.getPath()));
    assert.equal(opened.params.textDocument.languageId, "python");
    assert.ok(opened.params.textDocument.text.includes("eval('')"));
    assert.ok(!opened.params.textDocument.text.includes("literal Markdown"));
    assert.ok(!opened.params.textDocument.text.includes("raw payload"));
    assert.equal(editor.getText(), text);
  });
  it("blocks point requests in Markdown and maps expanded endpoint responses", async () => {
    await start(
      {},
      {
        "textDocument/hover": {
          contents: "Any",
          range: {
            start: { line: 0, character: 0 },
            end: { line: 0, character: 16 },
          },
        },
      },
    );
    await session.openEditor(editor);
    assert.equal(await session.request("textDocument/hover", params(3, 2)), null);
    const hover = await session.request("textDocument/hover", params(0, 2));
    assert.equal(hover.range.end.character, 10);
    assert.equal(
      (await messages()).filter((item) => item.method === "textDocument/hover").length,
      1,
    );
  });
  it("refreshes stale projection mappings before RPC without resending identical wire text", async () => {
    await start();
    await session.openEditor(editor);
    const document = session.documents.get(C.uriKey(C.pathToUri(editor.getPath())));
    const current = document.projection;
    document.projection = {
      ...current,
      isCurrent: () => false,
      toServerPosition() {
        throw new Error("Obsolete coordinates were used");
      },
    };
    const refresh = mock.method(session.adapter, "getDocumentProjection");
    const requestResult = [];
    const request = mock.method(session.connection, "request", async () => requestResult);
    await session.request("textDocument/references", params(1, 2));
    assert.notEqual(refresh.mock.callCount(), 0);
    assert.equal(document.projection, current);
    assert.equal(document.wireProjection, current);
    assert.equal(document.version, 1);
    assert.equal(request.mock.callCount(), 1);
    assert.deepEqual(request.mock.calls.at(-1).arguments[1].position, { line: 1, character: 2 });
  });
  it("refuses RPC when an obsolete projection cannot be replaced", async () => {
    await start();
    await session.openEditor(editor);
    const document = session.documents.get(C.uriKey(C.pathToUri(editor.getPath())));
    document.projection = { ...document.projection, isCurrent: () => false };
    mock.method(session.adapter, "getDocumentProjection", async () => null);
    const requestResult = [];
    const request = mock.method(session.connection, "request", async () => requestResult);
    await assert.rejects(session.request("textDocument/references", params(1, 2)), {
      message: /projection is unavailable/,
    });
    assert.equal(request.mock.callCount(), 0);
  });
  it("requests symbols after synchronizing changed projection text without a source edit", async () => {
    await start();
    await session.openEditor(editor);
    const document = session.documents.get(C.uriKey(C.pathToUri(editor.getPath())));
    const current = document.projection;
    document.projection = { ...current, isCurrent: () => false };
    const replacement = { ...current, text: current.text.replace("value", "other") };
    mock.method(session.adapter, "getDocumentProjection", async () => replacement);
    await session.request("textDocument/documentSymbol", {
      textDocument: { uri: document.uri },
    });
    const traffic = await messages();
    const changes = traffic.filter((item) => item.method === "textDocument/didChange");
    assert.equal(changes.length, 1);
    assert.equal(changes[0].params.textDocument.version, 2);
    assert.deepEqual(changes[0].params.contentChanges, [{ text: replacement.text }]);
    assert.equal(document.wireProjection, replacement);
    assert.equal(editor.getText(), text);
    assert.ok(
      traffic.indexOf(changes[0]) <
        traffic.findIndex((item) => item.method === "textDocument/documentSymbol"),
    );
  });

  it("maps nested symbols once per source without losing protected anchors or opaque data", async () => {
    await start();
    await session.openEditor(editor);
    const uri = C.pathToUri(editor.getPath());
    const span = (line) => ({ start: { line, character: 0 }, end: { line, character: 4 } });
    const data = { range: span(3) };
    const leaf = { name: "result", kind: 13, range: span(7), selectionRange: span(7), data };
    const hidden = { ...leaf, selectionRange: span(3), children: [leaf] };
    const parent = {
      name: "outer",
      kind: 5,
      range: { start: span(1).start, end: span(7).end },
      selectionRange: span(1),
      children: [hidden, ...Array(256).fill(leaf)],
    };
    const rows = [parent, { name: "flat", kind: 13, location: { uri, range: span(1) } }];
    mock.method(session, "requestWithProgress", async () => rows);
    const lookups = mock.method(C, "uriKey");
    const result = await session.request("textDocument/documentSymbol", { textDocument: { uri } });
    assert.ok(lookups.mock.callCount() < 64, "URI decoding should be independent of child count");
    assert.deepEqual(result[0].range, parent.range);
    assert.equal(result[0].children.length, 256);
    assert.deepEqual(result[0].children[0], leaf);
    assert.equal(result[0].children[0].data, data);
    assert.ok(session.responseProjection(result[0].children[0]), "Retain the child's projection");
    assert.deepEqual(result[1], rows[1]);
    assert.equal(parent.children.length, 257);
  });

  it("maps deep symbol trees without recursive calls", async () => {
    await start();
    await session.openEditor(editor);
    const range = { start: { line: 1, character: 0 }, end: { line: 1, character: 4 } };
    let rows = [];
    for (let i = 4095; i >= 0; i--)
      rows = [{ name: String(i), range, selectionRange: range, children: rows }];
    mock.method(session, "requestWithProgress", async () => rows);
    let result = await session.request("textDocument/documentSymbol", {
      textDocument: { uri: C.pathToUri(editor.getPath()) },
    });
    for (let i = 0; i < 4096; i++) {
      assert.equal(result[0].name, String(i));
      result = result[0].children;
    }
    assert.deepEqual(result, []);
  });

  for (const reason of ["cancel", "edit"]) {
    it(`stops projecting a large symbol response on ${reason} before finishing its children`, async () => {
      await start();
      await session.openEditor(editor);
      const uri = C.pathToUri(editor.getPath());
      const projection = session.projectionForEditor(editor);
      const controller = new AbortController();
      const range = { start: { line: 1, character: 0 }, end: { line: 1, character: 4 } };
      const processed = { count: 0 };
      const row = {
        get name() {
          processed.count++;
          return "value";
        },
        range,
        selectionRange: range,
      };
      const children = Array(16384).fill(row);
      const response = [{ name: "root", range, selectionRange: range, children }];
      mock.method(session, "requestWithProgress", async () => {
        setImmediate(() => {
          if (reason === "cancel") controller.abort();
          else if (!editor.isDestroyed()) editor.insertText("changed");
        });
        return response;
      });
      await assert.rejects(
        session.request(
          "textDocument/documentSymbol",
          { textDocument: { uri } },
          { signal: controller.signal },
        ),
        reason === "cancel" ? { name: "AbortError" } : { code: "PROJECTION_STALE" },
      );
      assert.ok(processed.count > 0 && processed.count < children.length, "Stop within the tree");
      if (reason === "edit") assert.equal(projection.isCurrent(), false);
    });
  }
  it("rejects source edits during the initial projection synchronization before RPC", async () => {
    await start();
    await session.openEditor(editor);
    const document = session.documents.get(C.uriKey(C.pathToUri(editor.getPath())));
    document.projection = { ...document.projection, isCurrent: () => false };
    let entered, release;
    const started = new Promise((resolve) => (entered = resolve));
    const waiting = new Promise((resolve) => (release = resolve));
    mock.method(session.adapter, "getDocumentProjection", async (item, options) => {
      entered();
      await waiting;
      return source.project(item, options);
    });
    const requestResult = [];
    const request = mock.method(session.connection, "request", async () => requestResult);
    const pending = session.request("textDocument/references", params(1, 2)).then(
      () => null,
      (error) => error,
    );
    await started;
    editor.setTextInBufferRange(
      [
        [1, 0],
        [1, 9],
      ],
      "other_one",
    );
    release();
    assert.equal((await pending)?.code, "PROJECTION_STALE");
    assert.equal(request.mock.callCount(), 0);
  });
  it("tags an edited source after RPC rather than mapping an old response through new coordinates", async () => {
    await start();
    await session.openEditor(editor);
    let entered, reply;
    const started = new Promise((resolve) => (entered = resolve));
    const waiting = new Promise((resolve) => (reply = resolve));
    mock.method(session.connection, "request", () => {
      entered();
      return waiting;
    });
    const pending = session.request("textDocument/references", params(1, 2)).then(
      () => null,
      (error) => error,
    );
    await started;
    editor.setTextInBufferRange(
      [
        [0, 0],
        [0, 0],
      ],
      "changed = 1\n",
    );
    reply([
      {
        uri: C.pathToUri(editor.getPath()),
        range: { start: { line: 1, character: 0 }, end: { line: 1, character: 9 } },
      },
    ]);
    assert.equal((await pending)?.code, "PROJECTION_STALE");
  });
  for (const scope of ["source.python", "source.python.ipy"]) {
    it(`uses captured reference target geometry from a ${scope} origin`, async () => {
      if (scope === "source.python") {
        editor.setText("value = 1\n");
        lumine.grammars.assignLanguageMode(editor.getBuffer(), scope);
        await editor.whenGrammarSettled();
      }
      const filename = path.join(directory, "reference-target.ipy");
      fs.writeFileSync(filename, "x = %p\nnext_name = x\n");
      const target = await lumine.workspace.open(filename);
      try {
        await start();
        await session.openEditor(editor);
        await session.openEditor(target);
        const uri = C.pathToUri(filename),
          location = {
            uri,
            range: { start: { line: 0, character: 0 }, end: { line: 0, character: 12 } },
          };
        const send = session.connection.request.bind(session.connection);
        let entered,
          reply,
          reads = 0;
        const started = new Promise((resolve) => (entered = resolve));
        const waiting = new Promise((resolve) => (reply = resolve));
        mock.method(session.connection, "request", (method, ...args) => {
          if (method !== "textDocument/references") return send(method, ...args);
          if (++reads === 1) return Promise.resolve([location]);
          entered();
          return waiting;
        });
        const unchanged = await session.request("textDocument/references", params(0, 2));
        assert.equal(unchanged[0].range.end.character, 6);
        const pending = session.request("textDocument/references", params(0, 2)).then(
          () => null,
          (error) => error,
        );
        await started;
        target.setText("x = 123456789012\nnext_name = x\n");
        await session.waitForDocumentSync(session.documents.get(C.uriKey(uri)));
        assert.equal(session.projectionForEditor(target).isIdentity, true);
        assert.equal(session.projectionForEditor(editor)?.isCurrent() ?? true, true);
        reply([location]);
        assert.equal((await pending)?.code, "PROJECTION_STALE");
      } finally {
        target.destroy();
      }
    });
  }
  it("filters synthetic diagnostics without discarding ordinary Python reports", async () => {
    await start();
    await session.openEditor(editor);
    const document = session.documents.get(C.uriKey(C.pathToUri(editor.getPath())));
    const result = session.transformDiagnostics(
      [
        {
          range: { start: { line: 0, character: 8 }, end: { line: 0, character: 16 } },
          message: "synthetic",
        },
        {
          range: { start: { line: 7, character: 14 }, end: { line: 7, character: 21 } },
          message: "real",
        },
      ],
      document.uri,
      document,
    );
    assert.deepEqual(
      result.map((item) => item.message),
      ["real"],
    );
  });
  it("rejects completion auto-imports that touch a protected cell atomically", async () => {
    await start();
    await session.openEditor(editor);
    const projection = session.projectionForEditor(editor);
    const result = session.mapCompletionItem(
      {
        label: "value",
        textEdit: {
          range: { start: { line: 1, character: 12 }, end: { line: 1, character: 17 } },
          newText: "value",
        },
        additionalTextEdits: [
          {
            range: { start: { line: 3, character: 0 }, end: { line: 3, character: 0 } },
            newText: "import os\n",
          },
        ],
      },
      editor,
      C.pathToUri(editor.getPath()),
      projection,
    );
    assert.equal(result, null);
    assert.equal(editor.getText(), text);
  });
  async function completionFixture({ sourceText, textEdit, resolve } = {}) {
    editor.setText(sourceText || "import os\n# %% [code]\npr\n");
    await editor.whenGrammarSettled();
    await start();
    session.capabilities.completionProvider = { resolveProvider: true };
    await session.openEditor(editor);
    const activeSessionsForEditorResult = [session];
    mock.method(manager, "activeSessionsForEditor", async () => activeSessionsForEditorResult);
    const sessionsForEditorWhenReadyResult = [Promise.resolve(session)];
    mock.method(manager, "sessionsForEditorWhenReady", () => sessionsForEditorWhenReadyResult);
    const item = {
      label: "print",
      textEdit: textEdit || {
        range: { start: { line: 2, character: 0 }, end: { line: 2, character: 2 } },
        newText: "print",
      },
      additionalTextEdits: [
        {
          range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
          newText: "from package import print\n",
        },
      ],
      data: { symbol: "print" },
      command: { command: "server.afterImport" },
    };
    const items = [item];
    const send = session.connection.request.bind(session.connection);
    const wire = mock.method(session.connection, "request", (method, params, options) => {
      if (method === "textDocument/completion")
        return Promise.resolve({ isIncomplete: false, items });
      if (method === "completionItem/resolve")
        return Promise.resolve(
          resolve ? resolve(params) : { ...params, documentation: "Resolved print" },
        );
      return send(method, params, options);
    });
    const provider = new CompletionProvider(manager);
    const complete = (prefix, activatedManually = false) =>
      provider.getSuggestions({
        editor,
        bufferPosition: { row: 2, column: prefix.length },
        prefix,
        activatedManually,
      });
    const append = (column, value) =>
      editor.setTextInBufferRange(
        [
          [2, column],
          [2, column],
        ],
        value,
      );
    const requests = (method) => globalThis.callArgs(wire).filter((args) => args[0] === method);
    return { provider, item, items, complete, append, requests };
  }
  async function memberFixture(t, masked = false) {
    editor.setText((masked ? "%pwd" : "import math") + "\nvalue = math.");
    editor.moveToBottom();
    await editor.whenGrammarSettled();
    const prepare = t.mock.fn(() => ({
      detailsAreInformational: true,
      refine: (prefix) => [{ label: "sqrt", data: { prefix } }],
    }));
    await start({ prepareMemberCompletions: prepare });
    session.capabilities.completionProvider = { resolveProvider: true };
    await session.openEditor(editor);
    t.mock.method(manager, "sessionsForEditor", () => [session]);
    t.mock.method(manager, "sessionsForEditorWhenReady", () => [session]);
    const original = session.connection.request.bind(session.connection);
    const wire = [];
    t.mock.method(session.connection, "request", async (method, params, options) => {
      if (method === "textDocument/completion") {
        wire.push(params);
        return { isIncomplete: true, items: [{ label: "sqrt" }] };
      }
      if (method === "completionItem/resolve") {
        wire.push(params);
        return { ...params, documentation: "Current documentation" };
      }
      return original(method, params, options);
    });
    const provider = new CompletionProvider(manager);
    t.after(() => provider.dispose());
    const complete = (prefix) =>
      provider.getSuggestions({
        editor,
        prefix,
        bufferPosition: editor.getCursorBufferPosition(),
      });
    const [old] = await complete("");
    return { provider, complete, old, prepare, wire };
  }
  for (const masked of [false, true]) {
    it(`uses the current projection for ${masked ? "transformed" : "identity"} member completions`, async (t) => {
      const { provider, complete, old, prepare, wire } = await memberFixture(t, masked);
      editor.insertText("sqr");
      const remember = t.mock.method(session, "rememberCompletionResponse");
      const preview = provider.getSuggestionPreview({
        editor,
        bufferPosition: editor.getCursorBufferPosition(),
        prefix: "sqr",
        previous: old,
      });
      if (masked) assert.equal(preview, null);
      else assert.equal(preview.items[0].text, "sqrt");
      assert.equal(remember.mock.callCount(), 0);
      await session.waitForDocumentSync(session.documents.get(C.pathToUri(editor.getPath())));
      const [word] = await complete("sqr");
      if (!masked) assert.equal(preview.owns(word), true);
      assert.equal(session.isResponseCurrent(old._lspItem), false);
      assert.equal(session.isResponseCurrent(word._lspItem), true);
      assert.equal(prepare.mock.callCount(), masked ? 0 : 1);
      assert.equal(wire.length, masked ? 2 : 1);
      assert.equal(word.detailsAreInformational, masked ? undefined : true);
      assert.equal(
        (await provider.getSuggestionDetailsOnSelect(word)).description,
        "Current documentation",
      );
      if (!masked) assert.equal(wire.at(-1).data.prefix, "sqr");
    });
  }
  it("keeps a member preview during an earlier identity write without mapping stale edits", async (t) => {
    const { provider, complete, old, wire } = await memberFixture(t);
    const document = session.documents.get(C.pathToUri(editor.getPath()));
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    const send = session.connection.notify.bind(session.connection);
    const changes = [];
    t.mock.method(session.connection, "notify", async (method, params) => {
      if (method === "textDocument/didChange") {
        changes.push(params.contentChanges.map((edit) => edit.text));
        if (changes.length === 1) {
          started.resolve();
          await release.promise;
        }
      }
      return send(method, params);
    });
    const preview = (prefix, previous) =>
      provider.getSuggestionPreview({
        editor,
        prefix,
        bufferPosition: editor.getCursorBufferPosition(),
        previous,
      });
    const remember = t.mock.method(session, "rememberCompletionResponse");
    let next;
    try {
      editor.insertText("s");
      const first = preview("s", old);
      await started.promise;
      assert.ok(document.projection !== document.wireProjection, "the first write is pending");
      editor.insertText("q");
      next = preview("sq", first.items[0]);
      assert.equal(next?.items[0].text, "sqrt");
      assert.equal(next.owns(old), false);
      assert.equal(remember.mock.callCount(), 0);
      assert.deepEqual(changes, [["s"]]);
    } finally {
      release.resolve();
      await session.waitForDocumentSync(document);
    }
    const [current] = await complete("sq");
    assert.equal(next.owns(current), true);
    assert.equal(current._lspItem.data.prefix, "sq");
    assert.equal(session.isResponseCurrent(current._lspItem), true);
    assert.equal(wire.length, 1);
    assert.deepEqual(changes, [["s"], ["q"]]);
  });
  it("releases local members after projection, but orders resolution after didChange", async (t) => {
    const { provider, complete, old, wire } = await memberFixture(t);
    const document = session.documents.get(C.pathToUri(editor.getPath()));
    const preparing = Promise.withResolvers();
    const projected = Promise.withResolvers();
    const written = Promise.withResolvers();
    const project = session.adapter.getDocumentProjection;
    session.adapter.getDocumentProjection = async (...args) => {
      preparing.resolve();
      await projected.promise;
      return project(...args);
    };
    const send = session.connection.notify.bind(session.connection);
    t.mock.method(session.connection, "notify", async (method, params) => {
      if (method === "textDocument/didChange") await written.promise;
      return send(method, params);
    });
    const ready = manager.sessionsForEditorWhenReady.mock;
    ready.resetCalls();
    ready.mockImplementation(() => []);
    let details;
    try {
      editor.insertText("sq");
      await preparing.promise;
      const preview = provider.getSuggestionPreview({
        editor,
        bufferPosition: editor.getCursorBufferPosition(),
        prefix: "sq",
        previous: old,
      });
      const pending = complete("sq");
      assert.equal(ready.callCount(), 0);
      projected.resolve();
      const [word] = await pending;
      assert.equal(preview.owns(word), true);
      assert.ok(document.projection !== document.wireProjection, "the write is outstanding");
      assert.equal(document.projection.isCurrent(), true);
      const wait = t.mock.method(session.documentSync, "waitForDocumentSync");
      details = session.request("completionItem/resolve", word._lspItem);
      assert.equal(wait.mock.callCount(), 1);
      assert.equal(wire.length, 1);
      assert.equal(ready.callCount(), 0);
    } finally {
      projected.resolve();
      written.resolve();
      await session.waitForDocumentSync(document);
    }
    assert.equal((await details).documentation, "Current documentation");
    assert.equal(wire.length, 2);
    assert.equal(document.projectionReady, null);
  });

  it("rejects a retired projection and leaves a second completion source on the normal path", async (t) => {
    const { complete, wire } = await memberFixture(t);
    const document = session.documents.get(C.pathToUri(editor.getPath()));
    const preparing = Promise.withResolvers();
    const projected = Promise.withResolvers();
    const project = session.adapter.getDocumentProjection;
    session.adapter.getDocumentProjection = async (...args) => {
      preparing.resolve();
      await projected.promise;
      return project(...args);
    };
    const ready = manager.sessionsForEditorWhenReady.mock;
    ready.resetCalls();
    ready.mockImplementation(() => []);
    try {
      editor.insertText("s");
      await preparing.promise;
      const pending = complete("s");
      editor.insertText("q");
      assert.deepEqual(await pending, []);
      assert.equal(ready.callCount(), 0);
      const other = { state: "running", documents: session.documents, supports: () => true };
      manager.sessionsForEditor.mock.mockImplementation(() => [session, other]);
      assert.deepEqual(await complete("sq"), []);
      assert.equal(ready.callCount(), 1);
      assert.equal(wire.length, 1);
    } finally {
      projected.resolve();
      await session.waitForDocumentSync(document);
    }
  });

  it("checks the projected document once per list boundary while retaining individual edit geometry", async () => {
    const { provider, items, complete, append, requests } = await completionFixture();
    for (let i = 0; i < 100; i++) items.push({ label: `print${i}` });
    const first = await complete("pr");
    const validate = mock.method(session, "canRenewCompletionResponse");
    append(2, "i");
    const renewed = await complete("pri");
    assert.equal(requests("textDocument/completion").length, 1);
    assert.equal(first.length, 101);
    assert.equal(renewed.length, 101);
    assert.ok(validate.mock.callCount() <= 2, "List validation must not scale with row count");
    assert.equal(session.isResponseCurrent(first.at(-1)._lspItem), false);
    assert.equal(session.isResponseCurrent(renewed.at(-1)._lspItem), true);
    assert.equal(renewed[0].textEdit.range[1][1], 3);
    assert.equal(
      (await provider.getSuggestionDetailsOnSelect(renewed.at(-1))).description,
      "Resolved print",
    );
    provider.dispose();
  });
  it("reuses complete identity suggestions with fresh resolve geometry while a prefix grows", async () => {
    const { provider, item, complete, append, requests } = await completionFixture();
    const first = (await complete("pr"))[0];
    append(2, "i");
    const second = (await complete("pri"))[0];
    assert.equal(requests("textDocument/completion").length, 1);
    assert.equal(session.isResponseCurrent(first._lspItem), false);
    assert.equal(session.isResponseCurrent(second._lspItem), true);
    assert.deepEqual(second.textEdit.range, [
      [2, 0],
      [2, 3],
    ]);
    assert.equal(second._lspItem.textEdit.range.end.character, 3);
    assert.equal(second._lspItem.data, item.data);
    const detailed = await provider.getSuggestionDetailsOnSelect(second);
    assert.equal(detailed.description, "Resolved print");
    assert.equal(requests("completionItem/resolve")[0][1].textEdit.range.end.character, 3);
    assert.deepEqual(detailed.textEdit.range, [
      [2, 0],
      [2, 3],
    ]);
    append(3, "n");
    const third = (await complete("prin"))[0];
    assert.equal(requests("textDocument/completion").length, 1);
    assert.deepEqual(third.textEdit.range, [
      [2, 0],
      [2, 4],
    ]);
    assert.equal(third.description, "Resolved print");
    editor.setTextInBufferRange(third.textEdit.range, third.textEdit.newText);
    assert.equal(editor.lineTextForBufferRow(2), "print");
  });
  it("compares shared UTF-16 snapshots at the insertion point across consecutive prefix changes", async () => {
    const { provider, complete, append, requests } = await completionFixture({
      sourceText: "# 😀\r\n# %% [code]\r\npr",
    });
    try {
      await complete("pr");
      const buffer = editor.getBuffer();
      const snapshot = buffer.getTextSnapshot();
      const initial = provider.cache.entries.get(session);
      assert.ok(initial.snapshot === snapshot, "Capture the original text without a second copy");
      append(2, "β");
      await complete("prβ");
      const renewed = provider.cache.entries.get(session);
      assert.ok(renewed.snapshot === buffer.getTextSnapshot(), "Advance the immutable snapshot");
      assert.equal(renewed.offset, snapshot.length + 1);
      append(3, "xy");
      const [row] = await complete("prβxy");
      assert.equal(row.textEdit.range[1][1], 5);
      assert.equal(requests("textDocument/completion").length, 1);
    } finally {
      provider.dispose();
    }
  });
  for (const [part, row, column] of [
    ["preceding", 0, 7],
    ["following", 3, 0],
  ]) {
    it(`refetches if a ${part} edit preserves total length while a prefix grows`, async () => {
      const { provider, complete, append, requests } = await completionFixture({
        sourceText: "import os\n# %% [code]\npr\nvalue = 1\n",
      });
      try {
        await complete("pr");
        append(2, "i");
        editor.setTextInBufferRange(
          [
            [row, column],
            [row, column + 1],
          ],
          "t",
        );
        await complete("pri");
        assert.equal(requests("textDocument/completion").length, 2);
      } finally {
        provider.dispose();
      }
    });
  }
  it("retains native edits, import data and commands when sparse resolved suggestions are renewed", async () => {
    const { provider, complete, append, requests } = await completionFixture({
      resolve: () => ({ label: "print", documentation: "Sparse documentation" }),
    });
    const first = (await complete("pr"))[0];
    const detailed = await provider.getSuggestionDetailsOnSelect(first);
    assert.deepEqual(detailed._lspItem.data, { symbol: "print" });
    append(2, "i");
    const renewed = (await complete("pri"))[0];
    assert.equal(requests("textDocument/completion").length, 1);
    assert.deepEqual(renewed.textEdit.range, [
      [2, 0],
      [2, 3],
    ]);
    assert.equal(renewed.additionalTextEdits[0].newText, "from package import print\n");
    assert.equal(renewed._lspItem.command.command, "server.afterImport");
    assert.equal(
      (await provider.getSuggestionDetailsOnSelect(renewed)).description,
      "Sparse documentation",
    );
    assert.equal(requests("completionItem/resolve").length, 1);
  });
  it("rebases native insert and replace ranges and additional edits after the caret", async () => {
    const { complete, append, requests, item } = await completionFixture({
      sourceText: "import os\n# %% [code]\nprsuffix rest\n",
      textEdit: {
        insert: { start: { line: 2, character: 0 }, end: { line: 2, character: 2 } },
        replace: { start: { line: 2, character: 0 }, end: { line: 2, character: 8 } },
        newText: "print",
      },
    });
    item.additionalTextEdits.push({
      range: { start: { line: 2, character: 10 }, end: { line: 2, character: 12 } },
      newText: "tail",
    });
    await complete("pr");
    append(2, "i");
    const renewed = (await complete("pri"))[0];
    assert.equal(requests("textDocument/completion").length, 1);
    assert.equal(renewed._lspItem.textEdit.insert.end.character, 3);
    assert.equal(renewed._lspItem.textEdit.replace.end.character, 9);
    assert.deepEqual(renewed.additionalTextEdits[0].range, [
      [0, 0],
      [0, 0],
    ]);
    assert.deepEqual(renewed.additionalTextEdits[1].range, [
      [2, 11],
      [2, 13],
    ]);
    assert.equal(item.textEdit.insert.end.character, 2);
  });
  for (const change of ["another row", "masked source", "grammar", "reopened document"]) {
    it(`requests a new list after ${change} instead of renewing stale completion data`, async () => {
      const { complete, append, requests } = await completionFixture({
        sourceText: change === "masked source" ? "%pwd\n# %% [code]\npr\n" : undefined,
      });
      await complete("pr");
      if (change === "another row")
        editor.setTextInBufferRange(
          [
            [0, 7],
            [0, 9],
          ],
          "sys",
        );
      if (change === "grammar") {
        await lumine.packages.activatePackage("language-python");
        lumine.grammars.assignLanguageMode(editor.getBuffer(), "source.python");
        await editor.whenGrammarSettled();
      }
      if (change === "reopened document") {
        session.closeDocument(C.pathToUri(editor.getPath()));
        await session.openEditor(editor);
      }
      append(2, "i");
      await complete("pri");
      assert.equal(requests("textDocument/completion").length, 2);
    });
  }
  it("requests a new list when reacquiring the current projection fails", async () => {
    const { complete, append, requests } = await completionFixture();
    await complete("pr");
    append(2, "i");
    const currentDocumentProjectionResult = new Error("Projection unavailable");
    mock.method(session, "currentDocumentProjection", async () => {
      throw currentDocumentProjectionResult;
    });
    await complete("pri");
    assert.equal(requests("textDocument/completion").length, 2);
  });
  it("does not let a superseded projection failure cancel the newer completion request", async () => {
    const { complete, append, requests } = await completionFixture();
    await complete("pr");
    append(2, "i");
    let reject, entered;
    const started = new Promise((resolve) => (entered = resolve));
    mock.method(session, "currentDocumentProjection", () => {
      entered();
      return new Promise((_, fail) => (reject = fail));
    });
    const stale = complete("pri");
    await started;
    append(3, "n");
    const current = await complete("prin", true);
    reject(new Error("Superseded projection unavailable"));
    assert.deepEqual(await stale, []);
    assert.equal(current.length, 1);
    assert.equal(requests("textDocument/completion").length, 2);
    assert.equal(requests("textDocument/completion")[1][2].signal.aborted, false);
  });
  it("refuses an unavailable source provider without sending raw didOpen", async () => {
    await start({ getDocumentProjection: async () => null });
    await assert.rejects(session.openEditor(editor));
    assert.equal(
      (await messages()).some((item) => item.method === "textDocument/didOpen"),
      false,
    );
  });
  it("preserves incremental Python changes without grammar waits or projection reads", async () => {
    editor.destroy();
    const filename = path.join(directory, "plain.py");
    fs.writeFileSync(filename, "value = 1\n");
    editor = await lumine.workspace.open(filename);
    await lumine.packages.activatePackage("language-python");
    const project = mock.fn((item, options) => source.project(item, options));
    await start({ getDocumentProjection: project });
    const wait = mock.method(editor, "whenGrammarSettled");
    await session.openEditor(editor);
    const read = mock.method(editor, "getText");
    editor.setTextInBufferRange(
      [
        [0, 8],
        [0, 9],
      ],
      "2",
    );
    await session.request("textDocument/hover", params(0, 2));
    const changed = (await messages()).find((item) => item.method === "textDocument/didChange");
    assert.notEqual(changed.params.contentChanges[0].range, undefined);
    assert.equal(changed.params.contentChanges[0].text, "2");
    assert.equal(project.mock.callCount(), 0);
    assert.equal(wait.mock.callCount(), 0);
    assert.equal(read.mock.callCount(), 0);
  });
  it("closes temporary formatter documents on errors and suppresses late diagnostics", async () => {
    await start();
    await session.openEditor(editor);
    const uri = C.pathToUri(path.join(directory, ".source-format.py"));
    await assert.rejects(
      session.withTemporaryDocument({ uri, languageId: "python", text: "value=1\n" }, async () => {
        throw new Error("formatter failed");
      }),
      { message: "formatter failed" },
    );
    const traffic = (await messages()).filter((item) => item.params?.textDocument?.uri === uri);
    assert.deepEqual(
      traffic.map((item) => item.method),
      ["textDocument/didOpen", "textDocument/didClose"],
    );
    assert.equal(session.documents.has(C.uriKey(uri)), false);
    assert.equal(
      manager.publishDiagnostics(session, {
        uri,
        diagnostics: [
          {
            range: {
              start: { line: 0, character: 0 },
              end: { line: 0, character: 1 },
            },
            message: "temporary",
          },
        ],
      }),
      false,
    );
  });
  it("atomically rejects a workspace edit that mixes Python and raw targets", async () => {
    await start();
    await session.openEditor(editor);
    const uri = C.pathToUri(editor.getPath());
    const edit = {
      changes: {
        [uri]: [
          {
            range: { start: { line: 1, character: 0 }, end: { line: 1, character: 9 } },
            newText: "updated",
          },
          {
            range: { start: { line: 5, character: 0 }, end: { line: 5, character: 3 } },
            newText: "oops",
          },
        ],
      },
    };
    session.captureWorkspaceProjectionContext(edit);
    assert.equal(await manager.applyWorkspaceEdit(edit, "unsafe", session), false);
    assert.equal(editor.getText(), text);
  });
  it("applies one safe projected rename batch in original coordinates", async () => {
    await start();
    await session.openEditor(editor);
    const uri = C.pathToUri(editor.getPath());
    const edit = {
      changes: {
        [uri]: [
          {
            range: {
              start: { line: 7, character: 0 },
              end: { line: 7, character: 6 },
            },
            newText: "renamed",
          },
        ],
      },
    };
    session.captureWorkspaceProjectionContext(edit);
    assert.equal(await manager.applyWorkspaceEdit(edit, "safe", session), true);
    assert.equal(editor.getText(), text.replace("result: int", "renamed: int"));
  });
  async function prepareProjectedFileOperation(operation, targetUri, extra = {}) {
    const edit = {
      changes: {
        [targetUri]: [
          {
            range: {
              start: { line: 7, character: 0 },
              end: { line: 7, character: 6 },
            },
            newText: "renamed",
          },
        ],
      },
    };
    await start(extra, { [`workspace/will${operation}Files`]: edit });
    session.capabilities.workspace = {
      fileOperations: {
        [`will${operation}`]: {
          filters: [{ scheme: "file", pattern: { glob: "**/*.ipy", matches: "file" } }],
        },
      },
    };
    publishSession(manager, session);
    await session.openEditor(editor);
    const payload =
      operation === "Rename"
        ? {
            files: [
              {
                oldPath: editor.getPath(),
                newPath: path.join(directory, "renamed.ipy"),
                isDirectory: false,
              },
            ],
          }
        : {
            paths: [editor.getPath()],
            entries: [{ path: editor.getPath(), isDirectory: false }],
          };
    return manager[`prepare${operation}Files`](payload);
  }
  for (const operation of ["Create", "Rename", "Delete"]) {
    it(`commits retained Python reference edits from a staged will${operation}Files response`, async () => {
      const preparation = await prepareProjectedFileOperation(
        operation,
        C.pathToUri(editor.getPath()),
      );
      assert.notEqual(preparation, false);
      assert.equal(editor.getText(), text);
      assert.equal(await preparation.commit(), true);
      assert.equal(editor.getText(), text.replace("result: int", "renamed: int"));
      assert.equal(
        (await messages()).filter((item) => item.method === `workspace/will${operation}Files`)
          .length,
        1,
      );
    });
    it(`rejects a staged will${operation}Files edit when its captured projection expires without a buffer change`, async () => {
      let current = true;
      const preparation = await prepareProjectedFileOperation(
        operation,
        C.pathToUri(editor.getPath()),
        {
          getDocumentProjection: async (item, options) => {
            const projection = await source.project(item, options);
            return {
              ...projection,
              isCurrent: () => current && projection.isCurrent(),
            };
          },
        },
      );
      assert.notEqual(preparation, false);
      current = false;
      assert.equal(await preparation.commit(), false);
      assert.equal(editor.getText(), text);
      assert.equal(fs.readFileSync(editor.getPath(), "utf8"), text);
    });
  }
  it("refuses staged file-operation edits to an unopened .ipy file without a captured projection", async () => {
    const filename = path.join(directory, "unopened.ipy");
    fs.writeFileSync(filename, text);
    const preparation = await prepareProjectedFileOperation("Rename", C.pathToUri(filename));
    try {
      assert.notEqual(preparation, false);
      assert.equal(await preparation.commit(), false);
      assert.equal(editor.getText(), text);
      assert.equal(fs.readFileSync(filename, "utf8"), text);
      for (const target of lumine.workspace.getTextEditors()) {
        if (
          target.getPath() &&
          C.uriKey(C.pathToUri(target.getPath())) === C.uriKey(C.pathToUri(filename))
        )
          assert.equal(target.getText(), text);
      }
    } finally {
      for (const target of lumine.workspace.getTextEditors()) {
        if (
          target.getPath() &&
          C.uriKey(C.pathToUri(target.getPath())) === C.uriKey(C.pathToUri(filename))
        )
          target.destroy();
      }
    }
  });
  it("keeps query-specific formatter documents separate from the same host file", async () => {
    await start();
    await session.openEditor(editor);
    const host = C.pathToUri(editor.getPath());
    const uri = host + "?lumine-format=isolated";
    await session.withTemporaryDocument(
      { uri, languageId: "python", text: "value=1\n" },
      async () => {
        assert.equal(session.documents.get(C.uriKey(host)).editor === editor, true);
        assert.equal(session.documentSync.temporaryDocuments.size, 1);
        assert.equal(manager.publishDiagnostics(session, { uri, diagnostics: [] }), false);
        await session.request("textDocument/formatting", { textDocument: { uri } });
      },
    );
    assert.equal(session.documents.get(C.uriKey(host)).editor === editor, true);
    assert.equal(session.documentSync.temporaryDocuments.size, 0);
    assert.equal(manager.publishDiagnostics(session, { uri: host, diagnostics: [] }), true);
    assert.equal(editor.getText(), text);
  });
  it("gates read positions independently from enclosing symbol ranges", async () => {
    const projection = await source.project(editor);
    assert.throws(() => Projections.toServerParams(projection, params(0, 9)));
    assert.equal(
      Projections.fromServerRange(
        projection,
        { start: { line: 0, character: 0 }, end: { line: 0, character: 16 } },
        { requireOwned: false },
      ).end.character,
      10,
    );
  });
  it("negotiates one batch with a dynamic capability and maps projected ranges and edits once", async () => {
    const format = new CodeFormatProvider(manager);
    const input = [new Range([0, 0], [0, 5]), new Range([1, 0], [1, 9])];
    const wireRanges = input.map((range) => C.rangeToLsp(range.translate([1, 0])));
    await start(
      {
        languageIdForScope: () => "python",
        async getDocumentProjection(item, options) {
          const projection = await source.project(item, options);
          return {
            ...projection,
            text: "\n" + projection.text,
            toServerRange: (range) =>
              range.start.row === 3 ? null : projection.toServerRange(range)?.translate([1, 0]),
            mapEdits: (edits) =>
              projection.mapEdits(
                edits.map((edit) => ({
                  ...edit,
                  oldRange: Range.fromObject(edit.oldRange).translate([-1, 0]),
                })),
              ),
          };
        },
      },
      {
        "textDocument/rangesFormatting": wireRanges.map((range) => ({ range, newText: "name" })),
      },
      { documentRangeFormattingProvider: true },
    );
    await session.openEditor(editor);
    assert.equal(session.supports("textDocument/rangeFormatting", editor), true);
    assert.equal(session.supports("textDocument/rangesFormatting", editor), false);
    manager.registerCapabilities(session, [
      {
        id: "ranges",
        method: "textDocument/rangeFormatting",
        registerOptions: {
          documentSelector: [{ language: "python" }],
          rangesSupport: true,
          workDoneProgress: true,
        },
      },
    ]);
    assert.equal(session.supports("textDocument/rangesFormatting", editor), true);
    mock.method(manager, "activeSessionForFeature", async () => session);
    const result = await format.rangeProvider().formatCodeRanges(editor, input);
    assert.deepEqual(
      result.map(({ oldRange }) => C.rangeToLsp(Range.fromObject(oldRange))),
      input.map(C.rangeToLsp),
    );
    assert.equal(
      await format.rangeProvider().formatCodeRanges(editor, [input[0], new Range([3, 0], [3, 5])]),
      undefined,
    );
    const traffic = await messages();
    const initialize = traffic.find(({ method }) => method === "initialize");
    assert.equal(initialize.params.capabilities.textDocument.rangeFormatting.rangesSupport, true);
    const requests = traffic.filter(({ method }) => method === "textDocument/rangesFormatting");
    assert.equal(requests.length, 1);
    assert.deepEqual(requests[0].params.ranges, wireRanges);
    assert.equal(typeof requests[0].params.workDoneToken, "string");
    assert.equal(
      traffic.some(({ method }) => method === "textDocument/rangeFormatting"),
      false,
    );
  });
  it("coalesces edits during projection preparation and orders requests after the final change", async () => {
    await start();
    await session.openEditor(editor);
    let release;
    const waiting = new Promise((resolve) => {
      release = resolve;
    });
    session.adapter.getDocumentProjection = async (item, options) => {
      await waiting;
      return source.project(item, options);
    };
    editor.setTextInBufferRange(
      [
        [1, 0],
        [1, 9],
      ],
      "other_one",
    );
    await new Promise((resolve) => setImmediate(resolve));
    editor.setTextInBufferRange(
      [
        [1, 0],
        [1, 9],
      ],
      "other_two",
    );
    const request = session.request("textDocument/hover", params(1, 2));
    release();
    await request;
    const traffic = await messages();
    const changes = traffic.filter((item) => item.method === "textDocument/didChange");
    assert.equal(changes.length, 1);
    assert.ok(changes[0].params.contentChanges[0].text.includes("other_two = value"));
    assert.ok(
      traffic.indexOf(changes[0]) <
        traffic.findIndex((item) => item.method === "textDocument/hover"),
    );
  });
  it("cancels a pending projection when its editor closes", async () => {
    let release, entered;
    const started = new Promise((resolve) => (entered = resolve));
    const waiting = new Promise((resolve) => {
      release = resolve;
    });
    await start({
      getDocumentProjection: async (item, options) => {
        entered();
        await waiting;
        return source.project(item, options);
      },
    });
    const opened = session.openEditor(editor);
    const rejected = assert.rejects(opened);
    await started;
    editor.destroy();
    release();
    await rejected;
    assert.equal(
      (await messages()).some((item) => item.method === "textDocument/didOpen"),
      false,
    );
    assert.equal(session.documents.size, 0);
  });
  it("serializes temporary documents and leaves the real host source untouched", async () => {
    await start();
    await session.openEditor(editor);
    const first = C.pathToUri(path.join(directory, "format-first.py"));
    const second = C.pathToUri(path.join(directory, "format-second.py"));
    await Promise.all(
      [first, second].map((uri) =>
        session.withTemporaryDocument(
          {
            uri,
            languageId: "python",
            text: "value=1\n",
          },
          async () => session.request("textDocument/formatting", { textDocument: { uri } }),
        ),
      ),
    );
    const traffic = (await messages()).filter((item) =>
      [first, second].includes(item.params?.textDocument?.uri),
    );
    assert.deepEqual(
      traffic.map((item) => item.method),
      [
        "textDocument/didOpen",
        "textDocument/formatting",
        "textDocument/didClose",
        "textDocument/didOpen",
        "textDocument/formatting",
        "textDocument/didClose",
      ],
    );
    assert.equal(editor.getText(), text);
    assert.equal(session.documents.size, 1);
  });
  it(
    "serves real Basedpyright diagnostics only for retained Python",
    { timeout: 30000 },
    async () => {
      const { resolveServer } = require(
        path.join(lumine.packages.resolvePackagePath("ide-basedpyright"), "lib", "server"),
      );
      const launch = await resolveServer(
        { rootPath: directory, resolver: manager.serverResolver, getManagedServer: () => null },
        "",
      );
      session = new ServerSession(
        manager,
        {
          id: "basedpyright-projection-contract",
          displayName: "Basedpyright projection contract",
          grammarScopes: ["source.python.ipy"],
          needsDocumentTransform: () => true,
          getDocumentProjection: (item, options) => source.project(item, options),
          getSettings: () => ({
            python: { analysis: { typeCheckingMode: "basic", diagnosticMode: "openFilesOnly" } },
          }),
          getWorkspaceConfiguration: (section) =>
            section?.endsWith("analysis")
              ? { typeCheckingMode: "basic", diagnosticMode: "openFilesOnly" }
              : { analysis: { typeCheckingMode: "basic", diagnosticMode: "openFilesOnly" } },
        },
        directory,
        launch,
      );
      await session.start();
      await session.openEditor(editor);
      const result = await session.request("textDocument/diagnostic", {
        textDocument: { uri: C.pathToUri(editor.getPath()) },
      });
      const document = session.documents.get(C.uriKey(C.pathToUri(editor.getPath())));
      const diagnostics = session.transformDiagnostics(result.items || [], document.uri, document);
      assert.equal(
        diagnostics.some((item) => item.range.start.line === 7),
        true,
      );
      assert.equal(
        diagnostics.some((item) => [3, 5].includes(item.range.start.line)),
        false,
      );
    },
  );
  it(
    "serves one real Python document across cell imports and references while excluding fenced and raw text",
    { timeout: 30000 },
    async () => {
      editor.setText(
        [
          "import math",
          "shared = 4",
          "# %% [markdown]",
          "```python",
          "fenced_only = missing_from_markdown",
          "```",
          "# %% [raw]",
          "raw <bytes>",
          "# %% [code]",
          "answer: float = math.sqrt(shared)",
          "broken: int = 'wrong'",
          "",
        ].join("\n"),
      );
      const { resolveServer } = require(
        path.join(lumine.packages.resolvePackagePath("ide-basedpyright"), "lib", "server"),
      );
      session = new ServerSession(
        manager,
        {
          id: "basedpyright-cross-cell-projection",
          displayName: "Basedpyright cross-cell projection",
          grammarScopes: ["source.python.ipy"],
          needsDocumentTransform: () => true,
          getDocumentProjection: (item, options) => source.project(item, options),
          getSettings: () => ({
            python: { analysis: { typeCheckingMode: "basic", diagnosticMode: "openFilesOnly" } },
          }),
          getWorkspaceConfiguration: (section) =>
            section?.endsWith("analysis")
              ? { typeCheckingMode: "basic", diagnosticMode: "openFilesOnly" }
              : { analysis: { typeCheckingMode: "basic", diagnosticMode: "openFilesOnly" } },
        },
        directory,
        await resolveServer(
          { rootPath: directory, resolver: manager.serverResolver, getManagedServer: () => null },
          "",
        ),
      );
      await session.start();
      await session.openEditor(editor);
      const uri = C.pathToUri(editor.getPath());
      const document = session.documents.get(C.uriKey(uri));
      assert.equal(document.uri, uri);
      assert.ok(document.projection.text.includes("import math"));
      assert.ok(document.projection.text.includes("math.sqrt(shared)"));
      assert.ok(!document.projection.text.includes("fenced_only"));
      assert.ok(!document.projection.text.includes("raw <bytes>"));
      const report = await session.request("textDocument/diagnostic", { textDocument: { uri } });
      const diagnostics = session.transformDiagnostics(report.items || [], uri, document);
      assert.equal(
        diagnostics.some((item) => item.range.start.line === 10),
        true,
      );
      assert.equal(
        diagnostics.some((item) => item.range.start.line >= 3 && item.range.start.line <= 9),
        false,
      );
      const result = await session.request("textDocument/definition", params(9, 28));
      const definitions = Array.isArray(result) ? result : [result];
      assert.equal(
        definitions.some((item) => {
          const target = item?.uri || item?.targetUri;
          const targetRange = item?.range || item?.targetSelectionRange || item?.targetRange;
          return target && C.uriKey(target) === C.uriKey(uri) && targetRange?.start.line === 1;
        }),
        true,
      );
    },
  );
  it("maps definitions and validates renames from ordinary Python into an open projection", async () => {
    const targetUri = C.pathToUri(editor.getPath());
    await start(
      {},
      {
        "textDocument/definition": [
          {
            uri: targetUri,
            range: {
              start: { line: 0, character: 0 },
              end: { line: 0, character: 16 },
            },
          },
        ],
        "textDocument/rename": {
          changes: {
            [targetUri]: [
              {
                range: {
                  start: { line: 7, character: 0 },
                  end: { line: 7, character: 6 },
                },
                newText: "renamed",
              },
            ],
          },
        },
      },
    );
    await session.openEditor(editor);
    const filePath = path.join(directory, "caller.py");
    fs.writeFileSync(filePath, "value = 1\n");
    const caller = await lumine.workspace.open(filePath);
    await lumine.packages.activatePackage("language-python");
    try {
      await session.openEditor(caller);
      const request = {
        textDocument: { uri: C.pathToUri(filePath) },
        position: { line: 0, character: 1 },
      };
      const definitions = await session.request("textDocument/definition", request);
      assert.equal(definitions[0].range.end.character, 10);
      const edit = await session.request("textDocument/rename", { ...request, newName: "renamed" });
      assert.equal(await manager.applyWorkspaceEdit(edit, "cross document", session), true);
      assert.equal(editor.getText(), text.replace("result: int", "renamed: int"));
    } finally {
      caller.destroy();
    }
  });
});
