const { describe, it, beforeEach, afterEach, mock } = require("node:test");
const assert = require("node:assert/strict");
const specDirectory = require("node:path").resolve(__dirname, "../../spec");
const fs = require("fs");
const os = require("os");
const path = require("path");
const LanguageServerManager = require("../../lib/language-server-manager");
const LinterBridge = require("../../lib/diagnostics/linter-bridge");
const NotebookDocuments = require("../../lib/notebooks/notebook-documents");
const ServerSession = require("../../lib/server-session");
const { RUFF_SYNC, BASEDPYRIGHT_SYNC } = require("../../spec/helpers/notebook-selectors");
const C = require("../../lib/protocol/converters");

const FIXTURE = path.join(specDirectory, "fixtures", "fake-server.js");

const until = (condition) =>
  globalThis.conditionPromise(condition, "notebook synchronization", 5000, 25);

describe("NotebookDocuments against a fake server", () => {
  let manager, notebooks, tempDir, editors, notebookPath;

  const buildCellEditor = (text) => {
    const editor = lumine.workspace.buildTextEditor();
    editor.setText(text);
    editors.push(editor);
    return editor;
  };

  const registerFakeAdapter = (config = {}, extras = {}) => {
    const launch = {
      command: process.execPath,
      args: [FIXTURE, JSON.stringify(config)],
      env: { ELECTRON_RUN_AS_NODE: "1" },
    };
    const adapter = {
      id: "fake",
      displayName: "Fake Server",
      // buildCellEditor's plain-text grammar, so adaptersForEditor matches.
      grammarScopes: ["text.plain"],
      languageId: "python",
      languageIdForScope: (scopeName) => (scopeName === "text.plain" ? "python" : undefined),
      resolveServer: () => launch,
      ...extras,
    };
    manager.registerAdapter(adapter);
    return adapter;
  };

  const theSession = () => manager.allSessions()[0];
  const received = async () => theSession().request("test/getReceived");
  const ofMethod = async (method) =>
    (await received()).filter((message) => message.method === method);

  beforeEach(async (t) => {
    const languageText = await lumine.packages.activatePackage("language-text");
    await languageText.resourceLoadPromise;

    manager = new LanguageServerManager();
    notebooks = new NotebookDocuments(manager);
    manager.setNotebookDocuments(notebooks);
    editors = [];
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ide-nb-"));
    t.after(() =>
      fs.promises.rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }),
    );
    notebookPath = path.join(tempDir, "nb.ipynb");
  });

  afterEach(async () => {
    notebooks.dispose();
    for (const editor of editors) editor.destroy();
    await manager.deactivate();
  });

  it("never transfers None cells and closes or reopens them after grammar selection", async () => {
    registerFakeAdapter({ capabilities: { notebookDocumentSync: RUFF_SYNC } });
    const active = buildCellEditor("active = 1\n");
    const suspended = buildCellEditor("suspended = 2\n");
    const grammar = suspended.getGrammar();
    suspended.setGrammar(lumine.grammars.nullGrammar);
    const read = mock.method(suspended, "getText");
    const bridge = notebooks.open({
      filePath: notebookPath,
      cells: [
        { id: "active", kind: "code", editor: active, scopeName: "text.plain" },
        { id: "suspended", kind: "code", editor: suspended, scopeName: "text.plain" },
      ],
    });
    await bridge.attached;
    const key = C.uriKey(bridge.uriForCell("suspended"));
    assert.equal(theSession().documents.has(key), false);
    assert.equal(read.mock.callCount(), 0);
    suspended.setGrammar(grammar);
    await until(() => theSession().documents.has(key));
    assert.notEqual(read.mock.callCount(), 0);
    suspended.setGrammar(lumine.grammars.nullGrammar);
    await until(() => !theSession().documents.has(key));
    const changes = await ofMethod("notebookDocument/didChange");
    assert.equal(
      changes.some((message) =>
        message.params.change.cells?.structure?.didClose?.some(
          (document) => document.uri === bridge.uriForCell("suspended"),
        ),
      ),
      true,
    );
  });

  it("exposes authoritative cell snapshots independently of the string transport budget", async () => {
    const editor = buildCellEditor("seed");
    let source = require("lumine").TextBuffer.createTextSnapshot("x".repeat(65536));
    for (let index = 0; index < 14; index++)
      source = source.replace(source.length, source.length, source);
    editor.getBuffer().setTextInRange(editor.getBuffer().getRange(), source);
    const text = mock.method(editor, "getText", () => {
      throw new Error("Do not materialize a huge cell");
    });
    const bridge = notebooks.open({
      filePath: notebookPath,
      cells: [{ id: "large", kind: "code", editor, scopeName: "text.plain" }],
    });
    await bridge.attached;
    const record = [...notebooks.records][0];
    assert.equal(record.cellSource(record.cells[0]).equals(source), true);
    assert.equal(record.cellSource({ id: "stored", textSource: source }), source);
    assert.equal(text.mock.callCount(), 0);
  });

  it("reads each mounted and deferred cell once while budgeting and opening the notebook", async () => {
    registerFakeAdapter({ capabilities: { notebookDocumentSync: RUFF_SYNC } });
    const editor = buildCellEditor("mounted\n");
    const read = mock.method(editor, "getText");
    const textSource = {
      length: 5,
      toString: mock.fn(() => "a😀\r\n"),
    };
    const bridge = notebooks.open({
      filePath: notebookPath,
      cells: [
        { id: "mounted", kind: "code", editor, scopeName: "text.plain" },
        { id: "stored", kind: "code", textSource, scopeName: "text.plain" },
      ],
    });
    await bridge.attached;

    const [opened] = await ofMethod("notebookDocument/didOpen");
    assert.deepEqual(
      opened.params.cellTextDocuments.map(({ text }) => text),
      ["mounted\n", "a😀\r\n"],
    );
    assert.equal(read.mock.callCount(), 1);
    assert.equal(textSource.toString.mock.callCount(), 1);
  });

  it("opens a large notebook in bounded batches and budgets only the edited cell", async () => {
    registerFakeAdapter({ capabilities: { notebookDocumentSync: RUFF_SYNC } });
    const prepare = ServerSession.prototype.prepareDocumentProjection;
    let active = 0,
      peak = 0,
      lengthReads = 0;
    mock.method(ServerSession.prototype, "prepareDocumentProjection", async function (document) {
      peak = Math.max(peak, ++active);
      try {
        return await prepare.call(this, document);
      } finally {
        active--;
      }
    });
    const editor = buildCellEditor("seed");
    const textSource = {
      get length() {
        lengthReads++;
        return 3;
      },
      toString: () => "abc",
    };
    const cells = Array.from({ length: 100 }, (_, index) => ({
      id: String(index),
      kind: "code",
      scopeName: "text.plain",
      ...(index === 99 ? { editor } : { textSource }),
    }));
    const bridge = notebooks.open({ filePath: notebookPath, cells });
    await bridge.attached;
    assert.ok(peak > 0 && peak < cells.length);
    assert.equal(theSession().documents.size, cells.length);
    const record = [...notebooks.records][0];
    lengthReads = 0;
    editor.getBuffer().append("😀");
    editor.setText("x");
    assert.equal(lengthReads, 0);
    const incremental = record.transportBudget.length;
    assert.equal(notebooks.refreshTransportBudget(record), true);
    assert.equal(record.transportBudget.length, incremental);
    assert.ok(lengthReads > 0);
    const changes = await ofMethod("notebookDocument/didChange");
    assert.deepEqual(
      changes.map(({ params }) => params.change.cells.textContent[0].document),
      [
        { uri: bridge.uriForCell("99"), version: 2 },
        { uri: bridge.uriForCell("99"), version: 3 },
      ],
    );
  });

  it("hands off only the changed editor bindings while scrolling an unchanged notebook", async (t) => {
    registerFakeAdapter({ capabilities: { notebookDocumentSync: RUFF_SYNC } });
    const cells = Array.from({ length: 240 }, (_, index) => ({
      id: String(index),
      kind: index % 5 === 0 ? "markup" : "code",
      scopeName: "text.plain",
      text: "value " + index,
      editors: [],
    }));
    const current = buildCellEditor(cells[1].text);
    const exiting = buildCellEditor(cells[2].text);
    const entering = buildCellEditor(cells[197].text);
    cells[1].editors = [current];
    cells[2].editors = [exiting];
    const bridge = notebooks.open({ filePath: notebookPath, cells, editorForCell: () => null });
    await bridge.attached;
    const [record] = notebooks.records;
    const documents = manager.workspaceDocuments;
    const stable = documents.bindingFor(current);
    const unchanged = documents.bindingForUri(bridge.uriForCell("3"));
    const bind = t.mock.method(documents, "bindUri");
    const prepare = t.mock.method(record, "toNotebookCell");
    const next = cells.map((cell) => ({ ...cell, editors: cell.editors.slice() }));
    next[2].editors = [];
    next[197].editors = [entering];
    await bridge.updateCells(next);
    assert.ok(documents.bindingFor(current) === stable, "retained the active binding");
    assert.ok(
      documents.bindingForUri(bridge.uriForCell("3")) === unchanged,
      "kept the stored cell",
    );
    assert.equal(documents.bindingFor(exiting), null);
    assert.equal(documents.bindingForUri(bridge.uriForCell("2")).editor, null);
    assert.ok(documents.bindingForUri(bridge.uriForCell("197")).editor === entering, "new editor");
    assert.equal(bind.mock.callCount(), 2);
    assert.equal(prepare.mock.callCount(), 0, "no structural change or new open frame");
    assert.equal((await ofMethod("notebookDocument/didChange")).length, 0);

    entering.insertText("new ");
    const changes = await ofMethod("notebookDocument/didChange");
    assert.equal(changes.length, 1);
    const [{ document }] = changes[0].params.change.cells.textContent;
    assert.deepEqual(document, { uri: bridge.uriForCell("197"), version: 2 });
  });

  it("restores disconnected routes after another bridge to the same notebook closes", async () => {
    const cells = [
      { kind: "code", id: "stored", text: "example" },
      { kind: "code", id: "active", editor: buildCellEditor("visible") },
    ];
    const options = { filePath: notebookPath, cells };
    const bridge = notebooks.open(options);
    await bridge.attached;
    const [record] = notebooks.records;
    const next = notebooks.open({ ...options, cells: cells.map(({ id, kind }) => ({ id, kind })) });
    await next.attached;
    next.dispose();
    await bridge.updateCells(cells);
    for (const { id, editor } of cells) {
      const binding = manager.workspaceDocuments.bindingForUri(bridge.uriForCell(id));
      assert.ok(binding?.record === record, "restored the route for " + id);
      assert.ok(binding.editor === (editor ?? null), "restored the editor for " + id);
    }
  });

  it("owns the editor order passed to a queued split update", async () => {
    const editor = buildCellEditor("a");
    const other = buildCellEditor("b");
    const cells = [{ id: "shared", kind: "code", editors: [editor] }];
    const bridge = notebooks.open({ filePath: notebookPath, cells });
    await bridge.attached;
    const uri = bridge.uriForCell("shared");
    cells[0].editors.push(other);
    const update = bridge.updateCells(cells);
    cells[0].editors.reverse();
    await update;
    const documents = manager.workspaceDocuments;
    assert.ok(documents.bindingForUri(uri).editor === editor, "preserved the queued primary");
    assert.ok(documents.bindingFor(other) === documents.bindingFor(editor), "registered both");
    await bridge.updateCells(cells);
    assert.ok(documents.bindingForUri(uri).editor === other, "published the next primary");
    editor.destroy();
    assert.ok(documents.resolveUri(uri).editor === other, "retained the live split");
  });

  it("rechecks projected lengths, languages and limits after reusing an open frame", async () => {
    const cell = { id: "stored", kind: "code", scopeName: "text.plain", text: "abc" };
    const bridge = notebooks.open({ filePath: notebookPath, cells: [cell] });
    await bridge.attached;
    const [record] = notebooks.records;
    const original = record.transportBudget.length;
    await bridge.updateCells([{ ...cell }]);
    assert.equal(record.transportBudget.length, original);
    await bridge.updateCells([{ ...cell, scopeName: "source.longer-language" }]);
    assert.ok(record.transportBudget.length > original);
    await bridge.updateCells([cell]);
    assert.equal(record.transportBudget.length, original);
    record.projectedLengths.set(cell.id, 500);
    assert.ok(notebooks.refreshTransportBudget(record));
    assert.ok(record.transportBudget.length > original);
    notebooks.messageBudget.maxUnits = original;
    assert.equal(notebooks.refreshTransportBudget(record), false);
    record.projectedLengths.clear();
    assert.ok(notebooks.refreshTransportBudget(record));
    assert.equal(record.transportBudget.length, original);
    notebooks.messageBudget.maxValues = 1;
    assert.equal(notebooks.refreshTransportBudget(record), false);
  });

  it("uses the surviving split when the queued primary closes before synchronization", async () => {
    registerFakeAdapter({ capabilities: { notebookDocumentSync: RUFF_SYNC } });
    const active = { id: "a", kind: "code", editor: buildCellEditor("a") };
    const stored = { id: "b", kind: "code", scopeName: "text.plain", text: "b" };
    const bridge = notebooks.open({ filePath: notebookPath, cells: [active, stored] });
    await bridge.attached;
    const closing = buildCellEditor("b");
    const survivor = buildCellEditor("b");
    const pending = bridge.updateCells([active, { ...stored, editors: [closing, survivor] }]);
    closing.destroy();
    await pending;
    const uri = bridge.uriForCell(stored.id);
    const document = theSession().documents.get(C.uriKey(uri));
    assert.ok(document?.editor === survivor, "the language server follows the surviving editor");
    assert.ok(
      manager.workspaceDocuments.resolveUri(uri)?.editor === survivor,
      "edits have a target",
    );
    survivor.insertText("!");
    const changes = await ofMethod("notebookDocument/didChange");
    const last = changes.at(-1)?.params.change.cells.textContent?.[0];
    assert.equal(last?.document.uri, uri);
    assert.equal(last.changes[0].text, "!");
  });

  it("charges both cells when two editors share a buffer after scrolling", async () => {
    const first = buildCellEditor("x");
    const second = lumine.workspace.buildTextEditor({ buffer: first.getBuffer() });
    editors.push(second);
    const cells = [
      { kind: "code", id: "a", scopeName: "text.plain", editor: first },
      { kind: "code", id: "b", scopeName: "text.plain", text: "x" },
    ];
    const bridge = notebooks.open({ filePath: notebookPath, cells });
    await bridge.attached;
    const [record] = notebooks.records;
    const initial = record.transportBudget.length;
    await bridge.updateCells([cells[0], { ...cells[1], editor: second }]);
    assert.equal(record.transportBudget.length, initial);
    first.insertText("!");
    assert.equal(record.transportBudget.length, initial + 12);
    first.undo();
    assert.equal(record.transportBudget.length, initial);
    await bridge.updateCells(cells);
    first.insertText("!");
    assert.equal(record.transportBudget.length, initial + 6);
  });

  it("rechecks mutable metadata before sending a text-only edit", async () => {
    notebooks.dispose();
    notebooks = new NotebookDocuments(manager, { maxUnits: 20000 });
    manager.setNotebookDocuments(notebooks);
    registerFakeAdapter({ capabilities: { notebookDocumentSync: RUFF_SYNC } });
    const editor = buildCellEditor("abc");
    const metadata = {};
    const bridge = notebooks.open({
      filePath: notebookPath,
      metadata,
      cells: [{ id: "c", kind: "code", editor, scopeName: "text.plain" }],
    });
    await bridge.attached;
    metadata.note = "x".repeat(5000);
    editor.getBuffer().append("x");
    assert.equal(manager.documentAvailabilityForEditor(editor).reason, "transport-limit");
    assert.equal((await ofMethod("notebookDocument/didChange")).length, 0);
    assert.equal((await ofMethod("notebookDocument/didClose")).length, 1);
  });

  it("publishes a prepared cell projection without reading the raw buffer", async () => {
    const editor = buildCellEditor("alpha😀\n".repeat(4096));
    registerFakeAdapter(
      { capabilities: { notebookDocumentSync: RUFF_SYNC } },
      {
        getDocumentProjection: (source) => ({
          text: source === editor ? "projected = 1\n" : "projected = 2\n",
          isCurrent: () => true,
        }),
      },
    );
    const read = mock.method(editor, "getText");
    const bridge = notebooks.open({
      filePath: notebookPath,
      cells: [{ id: "projected", kind: "code", editor, scopeName: "text.plain" }],
    });
    await bridge.attached;

    const [opened] = await ofMethod("notebookDocument/didOpen");
    assert.equal(opened.params.cellTextDocuments[0].text, "projected = 1\n");
    assert.equal(read.mock.callCount(), 0);

    const replacement = buildCellEditor("beta😀\n".repeat(4096));
    const secondRead = mock.method(replacement, "getText");
    await bridge.updateCells([
      { id: "projected", kind: "code", editor: replacement, scopeName: "text.plain" },
    ]);
    await until(async () => (await ofMethod("notebookDocument/didChange")).length > 0);
    const [change] = await ofMethod("notebookDocument/didChange");
    assert.deepEqual(change.params.change.cells.textContent, [
      {
        document: { uri: bridge.uriForCell("projected"), version: 2 },
        changes: [{ text: "projected = 2\n" }],
      },
    ]);
    assert.equal(secondRead.mock.callCount(), 0);
  });

  it("retires a pending notebook projection immediately when None is selected", async () => {
    let finish, signal;
    const editor = buildCellEditor("waiting = 1\n");
    const grammar = editor.getGrammar();
    const sourceProjection = () => ({ text: editor.getText(), isCurrent: () => true });
    const projection = mock.fn((_editor, options) => {
      signal = options.signal;
      return new Promise((resolve) => {
        finish = resolve;
      });
    });
    registerFakeAdapter(
      { capabilities: { notebookDocumentSync: RUFF_SYNC } },
      { getDocumentProjection: projection },
    );
    const bridge = notebooks.open({
      filePath: notebookPath,
      cells: [{ id: "waiting", kind: "code", editor, scopeName: "text.plain" }],
    });
    await until(() => finish);
    editor.setGrammar(lumine.grammars.nullGrammar);
    assert.equal(signal.aborted, true);
    await bridge.attached;
    assert.equal(theSession().documents.size, 0);
    finish(sourceProjection());
    projection.mock.mockImplementation(sourceProjection);
    editor.setGrammar(grammar);
    await until(() => theSession().documents.has(C.uriKey(bridge.uriForCell("waiting"))));
  });

  it("removes oversized cells through notebook structure and resumes after shrinking", async () => {
    lumine.config.set("ide.maxDocumentSize", 1);
    registerFakeAdapter({ capabilities: { notebookDocumentSync: RUFF_SYNC } });
    const active = buildCellEditor("active\n");
    const limited = buildCellEditor("x".repeat(1024 * 1024 + 1));
    const read = mock.method(limited, "getText");
    const bridge = notebooks.open({
      filePath: notebookPath,
      cells: [
        { id: "active", kind: "code", editor: active, scopeName: "text.plain" },
        { id: "limited", kind: "code", editor: limited, scopeName: "text.plain" },
      ],
    });
    await bridge.attached;
    const uri = bridge.uriForCell("limited");
    const key = C.uriKey(uri);
    assert.equal(read.mock.callCount(), 0);
    assert.equal(theSession().documents.has(key), false);
    limited.setText("recovered\n");
    await until(() => theSession().documents.has(key));
    assert.notEqual(read.mock.callCount(), 0);
    limited.setText("x".repeat(1024 * 1024 + 1));
    await until(() => !theSession().documents.has(key));
    const changes = await ofMethod("notebookDocument/didChange");
    assert.equal(
      changes.some((message) =>
        message.params.change.cells?.structure?.didClose?.some((document) => document.uri === uri),
      ),
      true,
    );
    assert.equal(
      (await ofMethod("textDocument/didClose")).some(
        (message) => message.params.textDocument.uri === uri,
      ),
      false,
    );
  });

  it("budgets unmounted source snapshots before reading and resumes after replacement", async () => {
    lumine.config.set("ide.maxDocumentSize", 1);
    registerFakeAdapter({ capabilities: { notebookDocumentSync: RUFF_SYNC } });
    const active = { id: "active", kind: "code", editor: buildCellEditor("active\n") };
    const large = {
      length: 2 * 1024 * 1024,
      toString: mock.fn(() => {
        throw new Error("must not read");
      }),
    };
    const limited = { id: "hidden", kind: "code", scopeName: "text.plain", textSource: large };
    const bridge = notebooks.open({ filePath: notebookPath, cells: [active, limited] });
    await bridge.attached;
    assert.equal(large.toString.mock.callCount(), 0);
    const small = { length: 5, toString: () => "a😀\r\n" };
    await bridge.updateCells([active, { ...limited, textSource: small }]);
    let changes = await ofMethod("notebookDocument/didChange");
    assert.equal(changes.at(-1).params.change.cells.structure.didOpen[0].text, "a😀\r\n");
    await bridge.updateCells([
      active,
      { ...limited, textSource: { length: 4, toString: () => "next" } },
    ]);
    changes = await ofMethod("notebookDocument/didChange");
    assert.deepEqual(changes.at(-1).params.change.cells.textContent[0].changes, [{ text: "next" }]);
    await bridge.updateCells([active, limited]);
    changes = await ofMethod("notebookDocument/didChange");
    assert.equal(
      changes.at(-1).params.change.cells.structure.didClose[0].uri,
      bridge.uriForCell("hidden"),
    );
    assert.equal(large.toString.mock.callCount(), 0);
  });

  it("aborts pending cell projection when growth exceeds the synchronization budget", async () => {
    lumine.config.set("ide.maxDocumentSize", 1);
    let signal;
    const editor = buildCellEditor("waiting\n");
    const projection = mock.fn((_editor, options) => {
      signal = options.signal;
      return new Promise(() => {});
    });
    registerFakeAdapter(
      { capabilities: { notebookDocumentSync: RUFF_SYNC } },
      { getDocumentProjection: projection },
    );
    const bridge = notebooks.open({
      filePath: notebookPath,
      cells: [{ id: "limited", kind: "code", editor, scopeName: "text.plain" }],
    });
    await until(() => signal);
    editor.setText("x".repeat(1024 * 1024 + 1));
    assert.equal(signal.aborted, true);
    await bridge.attached;
    assert.equal(theSession().documents.size, 0);
  });

  it("keeps eligible cells attached when another cell's projected payload exceeds the budget", async () => {
    lumine.config.set("ide.maxDocumentSize", 1);
    const active = buildCellEditor("active\n");
    const limited = buildCellEditor("limited\n");
    registerFakeAdapter(
      { capabilities: { notebookDocumentSync: RUFF_SYNC } },
      {
        getDocumentProjection: (editor) => ({
          text: editor === limited ? "x".repeat(1024 * 1024 + 1) : editor.getText(),
          isCurrent: () => true,
        }),
      },
    );
    const bridge = notebooks.open({
      filePath: notebookPath,
      cells: [
        { id: "active", kind: "code", editor: active, scopeName: "text.plain" },
        { id: "limited", kind: "code", editor: limited, scopeName: "text.plain" },
      ],
    });
    await bridge.attached;
    await until(() => theSession().documents.has(C.uriKey(bridge.uriForCell("active"))));
    assert.equal(theSession().documents.has(C.uriKey(bridge.uriForCell("limited"))), false);
    assert.equal(theSession().state, "running");
    lumine.config.set("ide.maxDocumentSize", 2);
    await until(() => theSession().documents.has(C.uriKey(bridge.uriForCell("limited"))));
    assert.equal(theSession().state, "running");
  });

  it("suspends and reopens the whole notebook when combined eligible cells exceed its frame budget", async () => {
    notebooks.dispose();
    notebooks = new NotebookDocuments(manager, { maxUnits: 20000 });
    manager.setNotebookDocuments(notebooks);
    registerFakeAdapter({ capabilities: { notebookDocumentSync: RUFF_SYNC } });
    const first = buildCellEditor("a".repeat(100));
    const second = buildCellEditor("b".repeat(100));
    const bridge = notebooks.open({
      filePath: notebookPath,
      cells: [
        { id: "first", kind: "code", editor: first, scopeName: "text.plain" },
        { id: "second", kind: "code", editor: second, scopeName: "text.plain" },
      ],
    });
    await bridge.attached;
    assert.equal(theSession().documents.size, 2);
    first.setText("a".repeat(2000));
    const readFirst = mock.method(first, "getText");
    const readSecond = mock.method(second, "getText");
    second.setText("b".repeat(2000));
    assert.equal(theSession().documents.size, 0);
    assert.equal(manager.documentAvailabilityForEditor(first).reason, "transport-limit");
    assert.equal(manager.documentAvailabilityForEditor(second).reason, "transport-limit");
    assert.equal(readFirst.mock.callCount(), 0);
    assert.equal(readSecond.mock.callCount(), 0);
    assert.equal((await ofMethod("notebookDocument/didClose")).length, 1);
    first.setText("small");
    await until(() => theSession()?.documents.size === 2);
    assert.equal((await ofMethod("notebookDocument/didOpen")).length, 2);
    assert.equal(manager.documentAvailabilityForEditor(first).available, true);
  });

  it("does not start or partially open an initially oversized notebook group", async () => {
    notebooks.dispose();
    notebooks = new NotebookDocuments(manager, { maxUnits: 20000 });
    manager.setNotebookDocuments(notebooks);
    registerFakeAdapter({ capabilities: { notebookDocumentSync: RUFF_SYNC } });
    const first = buildCellEditor("a".repeat(2000));
    const second = buildCellEditor("b".repeat(2000));
    const read = mock.method(first, "getText");
    const bridge = notebooks.open({
      filePath: notebookPath,
      cells: [
        { id: "first", kind: "code", editor: first, scopeName: "text.plain" },
        { id: "second", kind: "code", editor: second, scopeName: "text.plain" },
      ],
    });
    await bridge.attached;
    assert.equal(manager.allSessions().length, 0);
    assert.equal(read.mock.callCount(), 0);
    assert.equal(manager.documentAvailabilityForEditor(first).reason, "transport-limit");
    first.setText("small");
    await until(() => theSession()?.documents.size === 2);
  });

  it("preflights newly projected cells before publishing a structural change", async () => {
    notebooks.dispose();
    notebooks = new NotebookDocuments(manager, { maxUnits: 20000 });
    manager.setNotebookDocuments(notebooks);
    const active = buildCellEditor("active");
    const first = buildCellEditor("first");
    const second = buildCellEditor("second");
    registerFakeAdapter(
      { capabilities: { notebookDocumentSync: RUFF_SYNC } },
      {
        getDocumentProjection: (editor) => ({
          text: editor === active ? editor.getText() : "x".repeat(2000),
          isCurrent: () => true,
        }),
      },
    );
    const base = { id: "active", kind: "code", editor: active, scopeName: "text.plain" };
    const bridge = notebooks.open({ filePath: notebookPath, cells: [base] });
    await bridge.attached;
    await bridge.updateCells([
      base,
      { id: "first", kind: "code", editor: first, scopeName: "text.plain" },
      { id: "second", kind: "code", editor: second, scopeName: "text.plain" },
    ]);
    assert.equal(theSession().documents.size, 0);
    assert.equal(manager.documentAvailabilityForEditor(active).reason, "transport-limit");
    assert.equal((await ofMethod("notebookDocument/didChange")).length, 0);
    assert.equal((await ofMethod("notebookDocument/didClose")).length, 1);
  });

  it("checks combined projected lengths before each cell text publication", async () => {
    notebooks.dispose();
    notebooks = new NotebookDocuments(manager, { maxUnits: 20000 });
    manager.setNotebookDocuments(notebooks);
    const first = buildCellEditor("small");
    const second = buildCellEditor("small");
    registerFakeAdapter(
      { capabilities: { notebookDocumentSync: RUFF_SYNC } },
      {
        getDocumentProjection: (editor) => ({
          text: "x".repeat(editor.getText() === "big" ? 2000 : 100),
          isCurrent: () => true,
        }),
      },
    );
    const bridge = notebooks.open({
      filePath: notebookPath,
      cells: [
        { id: "first", kind: "code", editor: first, scopeName: "text.plain" },
        { id: "second", kind: "code", editor: second, scopeName: "text.plain" },
      ],
    });
    await bridge.attached;
    first.setText("big");
    await until(async () => (await ofMethod("notebookDocument/didChange")).length === 1);
    second.setText("big");
    await until(() => theSession()?.documents.size === 0);
    assert.equal((await ofMethod("notebookDocument/didChange")).length, 1);
    assert.equal(manager.documentAvailabilityForEditor(first).reason, "transport-limit");
    second.setText("small");
    await until(() => theSession()?.documents.size === 2);
  });

  it("forgets a failed initial session so a later notebook attach can start fresh", async () => {
    let attempts = 0;
    let failedSession;
    mock.method(ServerSession.prototype, "start", async function () {
      attempts++;
      if (attempts === 1) {
        failedSession = this;
        throw new Error("initial notebook start failed");
      }
      this.capabilities = { notebookDocumentSync: RUFF_SYNC };
      this.connection = { notify: mock.fn() };
      this.setState("running");
    });
    const stop = mock.method(ServerSession.prototype, "stop", async function () {
      this.setState("stopped");
    });
    const report = mock.method(manager, "reportStartFailure", () => {});
    registerFakeAdapter();
    const editor = buildCellEditor("x = 1\n");
    const bridge = notebooks.open({
      filePath: notebookPath,
      cells: [{ id: "c1", kind: "code", editor, scopeName: "text.plain" }],
    });

    await bridge.attached;

    assert.equal(report.mock.callCount(), 1);
    assert.equal(report.mock.calls.at(-1).arguments[2].message, "initial notebook start failed");
    assert.notEqual(stop.mock.callCount(), 0);
    assert.deepEqual(manager.allSessions(), []);
    assert.equal(manager.controllers.size, 0);

    await notebooks.reattachAll();

    const replacement = manager.allSessions()[0];
    assert.equal(attempts, 2);
    assert.notEqual(replacement, undefined);
    assert.notEqual(replacement, failedSession);
    assert.equal(replacement.state, "running");
    assert.equal(report.mock.callCount(), 1);
  });

  it("reports a notebook resolver failure once through the shared ensure operation", async () => {
    const failure = new Error("notebook resolve failed");
    const adapter = {
      id: "fake",
      displayName: "Fake Server",
      grammarScopes: ["text.plain"],
      languageId: "python",
      languageIdForScope: (scopeName) => (scopeName === "text.plain" ? "python" : undefined),
      resolveServer: mock.fn(async () => {
        throw failure;
      }),
    };
    manager.registerAdapter(adapter);
    const report = mock.method(manager, "reportStartFailure");
    const notification = mock.method(lumine.notifications, "addError", () => {});
    const editor = buildCellEditor("x = 1\n");
    const bridge = notebooks.open({
      filePath: notebookPath,
      cells: [{ id: "c1", kind: "code", editor, scopeName: "text.plain" }],
    });

    await bridge.attached;

    assert.equal(adapter.resolveServer.mock.callCount(), 1);
    assert.equal(report.mock.callCount(), 1);
    assert.equal(notification.mock.callCount(), 1);
    assert.deepEqual(manager.allSessions(), []);
  });

  it("opens the notebook once, with cell documents and never textDocument/didOpen", async () => {
    registerFakeAdapter({ capabilities: { notebookDocumentSync: RUFF_SYNC } });
    const a = buildCellEditor("import os\n");
    const bridge = notebooks.open({
      filePath: notebookPath,
      cells: [
        { id: "c1", kind: "code", editor: a, scopeName: "text.plain" },
        { id: "m1", kind: "markup", scopeName: "source.gfm" },
      ],
    });
    await bridge.attached;

    const opens = await ofMethod("notebookDocument/didOpen");
    assert.equal(opens.length, 1);
    const open = opens[0].params;
    assert.equal(open.notebookDocument.notebookType, "jupyter-notebook");
    assert.equal(open.notebookDocument.uri, C.pathToUri(notebookPath));
    // Only the code cell is synced; the markup cell never reaches the wire.
    assert.equal(open.notebookDocument.cells.length, 1);
    assert.equal(open.notebookDocument.cells[0].kind, 2);
    assert.deepEqual(open.cellTextDocuments, [
      {
        uri: bridge.uriForCell("c1"),
        languageId: "python",
        version: 1,
        text: "import os\n",
      },
    ]);
    assert.deepEqual(await ofMethod("textDocument/didOpen"), []);
    // The cell document keeps the session alive and routes the cell editor.
    assert.equal(theSession().documents.has(C.uriKey(bridge.uriForCell("c1"))), true);
    assert.deepEqual(manager.sessionsForEditor(a), [theSession()]);
  });

  it("syncs typing as incremental cell text changes", async () => {
    registerFakeAdapter({ capabilities: { notebookDocumentSync: RUFF_SYNC } });
    const a = buildCellEditor("x = 1\n");
    const bridge = notebooks.open({
      filePath: notebookPath,
      cells: [{ id: "c1", kind: "code", editor: a, scopeName: "text.plain" }],
    });
    await bridge.attached;

    a.getBuffer().append("y = 2\n");
    await until(async () => (await ofMethod("notebookDocument/didChange")).length > 0);
    const change = (await ofMethod("notebookDocument/didChange"))[0].params;
    assert.equal(change.notebookDocument.uri, C.pathToUri(notebookPath));
    const textContent = change.change.cells.textContent;
    assert.equal(textContent.length, 1);
    assert.equal(textContent[0].document.uri, bridge.uriForCell("c1"));
    assert.equal(textContent[0].document.version, 2);
    assert.equal(textContent[0].changes[0].text, "y = 2\n");
    assert.notEqual(textContent[0].changes[0].range, undefined);
  });

  it("transforms notebook text on open and sends transformed full changes", async () => {
    const transformDocumentText = mock.fn((text) => text.replaceAll("secret", "hidden"));
    registerFakeAdapter(
      { capabilities: { notebookDocumentSync: RUFF_SYNC } },
      { transformDocumentText },
    );
    const editor = buildCellEditor("secret = 1\n");
    const bridge = notebooks.open({
      filePath: notebookPath,
      cells: [{ id: "c1", kind: "code", editor, scopeName: "text.plain" }],
    });
    await bridge.attached;

    const open = (await ofMethod("notebookDocument/didOpen"))[0].params;
    assert.equal(open.cellTextDocuments[0].text, "hidden = 1\n");
    assert.equal(transformDocumentText.mock.callCount(), 1);

    editor.setText("secret = 2\n");
    await until(async () => (await ofMethod("notebookDocument/didChange")).length > 0);
    const textContent = (await ofMethod("notebookDocument/didChange"))[0].params.change.cells
      .textContent[0];
    assert.deepEqual(textContent.changes, [{ text: "hidden = 2\n" }]);
  });

  it("expresses structure changes as splices with cell open and close", async () => {
    registerFakeAdapter({ capabilities: { notebookDocumentSync: RUFF_SYNC } });
    const a = buildCellEditor("a\n");
    const b = buildCellEditor("b\n");
    const cellA = { id: "c1", kind: "code", editor: a, scopeName: "text.plain" };
    const cellB = { id: "c2", kind: "code", editor: b, scopeName: "text.plain" };
    const bridge = notebooks.open({ filePath: notebookPath, cells: [cellA] });
    await bridge.attached;

    await bridge.updateCells([cellA, cellB]);
    let changes = await ofMethod("notebookDocument/didChange");
    const insert = changes[changes.length - 1].params.change.cells.structure;
    assert.deepEqual(insert.array, {
      start: 1,
      deleteCount: 0,
      cells: [{ kind: 2, document: bridge.uriForCell("c2") }],
    });
    assert.equal(insert.didOpen.length, 1);
    assert.equal(insert.didOpen[0].text, "b\n");
    assert.deepEqual(insert.didClose, []);
    assert.equal(theSession().documents.has(C.uriKey(bridge.uriForCell("c2"))), true);

    // A reorder splices without opening or closing any document.
    await bridge.updateCells([cellB, cellA]);
    changes = await ofMethod("notebookDocument/didChange");
    const reorder = changes[changes.length - 1].params.change.cells.structure;
    assert.deepEqual(reorder.didOpen, []);
    assert.deepEqual(reorder.didClose, []);
    assert.equal(reorder.array.deleteCount, 2);

    // A removal closes the cell document and evicts its diagnostics.
    const published = [];
    const subscription = manager.onDidPublishDiagnostics((params) => published.push(params));
    await bridge.updateCells([cellB]);
    changes = await ofMethod("notebookDocument/didChange");
    const removal = changes[changes.length - 1].params.change.cells.structure;
    assert.deepEqual(removal.didClose, [{ uri: bridge.uriForCell("c1") }]);
    assert.equal(theSession().documents.has(C.uriKey(bridge.uriForCell("c1"))), false);
    assert.equal(
      published.some(
        (params) => params.uri === bridge.uriForCell("c1") && params.diagnostics.length === 0,
      ),
      true,
    );
    subscription.dispose();
  });

  it("publishes the final diagnostic cell numbers once for each markup or code splice", async (t) => {
    registerFakeAdapter({ capabilities: { notebookDocumentSync: RUFF_SYNC } });
    const cells = ["a", "b", "c", "d"].map((id) => ({
      id,
      kind: "code",
      editor: buildCellEditor(id),
    }));
    const bridge = notebooks.open({ filePath: notebookPath, cells });
    await bridge.attached;
    const reports = [];
    const linter = new LinterBridge(manager, () => ({
      setMessages(_file, messages) {
        reports.push(messages.map(({ excerpt, location }) => `${excerpt}:${location.cell}`));
      },
      dispose() {},
    }));
    t.after(() => linter.dispose());
    const session = theSession();
    for (const { id } of cells) {
      manager.publishDiagnostics(session, {
        uri: bridge.uriForCell(id),
        diagnostics: [
          {
            range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
            message: id,
          },
        ],
      });
    }
    const original = ["a:1", "b:2", "c:3", "d:4"];
    assert.deepEqual(reports.at(-1), original);
    reports.length = 0;
    const markdown = { id: "markdown", kind: "markup", text: "# Heading" };
    await bridge.updateCells([markdown, ...cells]);
    assert.deepEqual(reports.splice(0), [["a:2", "b:3", "c:4", "d:5"]]);
    await bridge.updateCells(cells);
    assert.deepEqual(reports.splice(0), [original]);
    assert.equal((await ofMethod("notebookDocument/didChange")).length, 0);
    assert.equal([...notebooks.records][0].version, 1);
    await bridge.updateCells(cells.slice(1));
    assert.deepEqual(reports.splice(0), [["b:1", "c:2", "d:3"]]);
    await bridge.updateCells(cells.slice(3));
    assert.deepEqual(reports, [["d:1"]]);
    assert.deepEqual(
      [...linter.owners.get(session.adapter).keys()],
      [C.uriKey(bridge.uriForCell("d"))],
    );
  });

  it("versions one logical structure change once across two server projections", async () => {
    const scopes = ["text.plain", "source.js"];
    registerFakeAdapter(
      { capabilities: { notebookDocumentSync: RUFF_SYNC } },
      { id: "fake-python", displayName: "Python Server", grammarScopes: scopes },
    );
    registerFakeAdapter(
      {
        capabilities: {
          notebookDocumentSync: {
            notebookSelector: [{ cells: [{ language: "*" }] }],
            save: false,
          },
        },
      },
      { id: "fake-all", displayName: "All Cells Server", grammarScopes: scopes },
    );
    const a = buildCellEditor("a\n");
    const b = buildCellEditor("b\n");
    const c = buildCellEditor("c\n");
    const getGrammarResult = { scopeName: "source.js" };
    mock.method(b, "getGrammar", () => getGrammarResult);
    const cellA = { id: "c1", kind: "code", editor: a };
    const cellB = { id: "c2", kind: "code", editor: b };
    const cellC = { id: "c3", kind: "code", editor: c };
    const bridge = notebooks.open({ filePath: notebookPath, cells: [cellA] });
    await bridge.attached;
    const byId = (id) => manager.allSessions().find((session) => session.adapter.id === id);
    const python = byId("fake-python");
    const all = byId("fake-all");
    const record = [...notebooks.records][0];

    // JavaScript is outside the Python server's projection, but adding it is
    // still one logical notebook change. Only the all-cells server advances.
    await bridge.updateCells([cellA, cellB]);
    await until(async () =>
      (await all.request("test/getReceived")).some(
        ({ method }) => method === "notebookDocument/didChange",
      ),
    );
    assert.equal(record.version, 2);
    assert.equal(record.versionFor(python), 1);
    assert.equal(record.versionFor(all), 2);

    // Adding a Python cell changes both projections. Both notifications carry
    // the same next version rather than advancing once per session.
    await bridge.updateCells([cellA, cellB, cellC]);
    await until(async () => {
      const messages = await Promise.all(
        [python, all].map((session) => session.request("test/getReceived")),
      );
      return messages.every((items) =>
        items.some(
          ({ method, params }) =>
            method === "notebookDocument/didChange" &&
            params.notebookDocument.version === record.version,
        ),
      );
    });
    assert.equal(record.version, 3);
    assert.equal(record.versionFor(python), 3);
    assert.equal(record.versionFor(all), 3);

    const uri = bridge.uriForCell("c1");
    const diagnostic = {
      range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
      message: "problem",
    };
    assert.equal(
      manager.publishDiagnostics(python, { uri, version: 3, diagnostics: [diagnostic] }),
      true,
    );
    assert.equal(
      manager.publishDiagnostics(all, { uri, version: 3, diagnostics: [diagnostic] }),
      true,
    );
    assert.deepEqual(manager.diagnosticsFor(python, uri), [diagnostic]);
    assert.deepEqual(manager.diagnosticsFor(all, uri), [diagnostic]);
  });

  it("serializes overlapping structure changes while a new cell projection is pending", async () => {
    registerFakeAdapter({ capabilities: { notebookDocumentSync: RUFF_SYNC } });
    const cellA = { id: "c1", kind: "code", editor: buildCellEditor("a\n") };
    const cellB = { id: "c2", kind: "code", editor: buildCellEditor("b\n") };
    const bridge = notebooks.open({ filePath: notebookPath, cells: [cellA] });
    await bridge.attached;
    const session = theSession();
    const prepare = session.prepareDocumentProjection.bind(session);
    let releaseProjection;
    const projection = new Promise((resolve) => (releaseProjection = resolve));
    let preparing = false;
    mock.method(session, "prepareDocumentProjection", async (document) => {
      if (document?.uri === bridge.uriForCell("c2")) {
        preparing = true;
        await projection;
      }
      return prepare(document);
    });

    const addition = bridge.updateCells([cellA, cellB]);
    await until(() => preparing);
    const removal = bridge.updateCells([cellA]);
    releaseProjection();
    await Promise.all([addition, removal]);

    const changes = await ofMethod("notebookDocument/didChange");
    assert.deepEqual(
      changes.map(({ params }) => params.change.cells.structure.array),
      [
        {
          start: 1,
          deleteCount: 0,
          cells: [{ kind: 2, document: bridge.uriForCell("c2") }],
        },
        { start: 1, deleteCount: 1, cells: [] },
      ],
    );
    assert.equal(session.documents.has(C.uriKey(bridge.uriForCell("c2"))), false);
    assert.equal(manager.workspaceDocuments.resolveUri(bridge.uriForCell("c2")), null);
    assert.equal([...notebooks.records][0].version, 3);
  });

  it("keeps simultaneous structure changes when a retained cell changes language", async () => {
    registerFakeAdapter(
      {
        capabilities: {
          notebookDocumentSync: { notebookSelector: [{ cells: [{ language: "*" }] }] },
        },
      },
      {
        grammarScopes: ["text.plain", "source.js"],
        languageIdForScope: (scope) => (scope === "source.js" ? "javascript" : "python"),
      },
    );
    const cellA = { id: "c1", kind: "code", editor: buildCellEditor("a\n") };
    const cellB = { id: "c2", kind: "code", editor: buildCellEditor("b\n") };
    const cellC = { id: "c3", kind: "code", editor: buildCellEditor("c\n") };
    const bridge = notebooks.open({ filePath: notebookPath, cells: [cellA, cellB] });
    await bridge.attached;

    const getGrammarResult = { scopeName: "source.js" };
    mock.method(cellA.editor, "getGrammar", () => getGrammarResult);
    await bridge.updateCells([cellC, cellA]);

    const structure = (await ofMethod("notebookDocument/didChange"))[0].params.change.cells
      .structure;
    assert.deepEqual(structure.array, {
      start: 0,
      deleteCount: 2,
      cells: [
        { kind: 2, document: bridge.uriForCell("c3") },
        { kind: 2, document: bridge.uriForCell("c1") },
      ],
    });
    assert.deepEqual(
      structure.didOpen.map(({ uri, languageId }) => ({ uri, languageId })),
      [
        { uri: bridge.uriForCell("c3"), languageId: "python" },
        { uri: bridge.uriForCell("c1"), languageId: "javascript" },
      ],
    );
    assert.deepEqual(structure.didClose, [
      { uri: bridge.uriForCell("c2") },
      { uri: bridge.uriForCell("c1") },
    ]);
  });

  it("orders structure, typing and save after a pending initial notebook open", async () => {
    registerFakeAdapter({ capabilities: { notebookDocumentSync: BASEDPYRIGHT_SYNC } });
    let releaseProjection;
    const projection = new Promise((resolve) => (releaseProjection = resolve));
    const prepare = ServerSession.prototype.prepareDocumentProjection;
    let preparing = false;
    mock.method(ServerSession.prototype, "prepareDocumentProjection", async function (document) {
      preparing = true;
      await projection;
      return prepare.call(this, document);
    });
    const cellA = { id: "c1", kind: "code", editor: buildCellEditor("a\n") };
    const cellB = { id: "c2", kind: "code", editor: buildCellEditor("b\n") };
    const bridge = notebooks.open({ filePath: notebookPath, cells: [cellA] });
    await until(() => preparing);

    cellA.editor.getBuffer().append("changed\n");
    const update = bridge.updateCells([cellA, cellB]);
    const save = bridge.didSave();
    assert.deepEqual(await ofMethod("notebookDocument/didChange"), []);
    assert.deepEqual(await ofMethod("notebookDocument/didSave"), []);
    releaseProjection();
    await Promise.all([bridge.attached, update, save]);

    const messages = (await received()).filter(({ method }) =>
      method.startsWith("notebookDocument/"),
    );
    assert.deepEqual(
      messages.map(({ method }) => method),
      ["notebookDocument/didOpen", "notebookDocument/didChange", "notebookDocument/didSave"],
    );
    assert.equal(messages[0].params.cellTextDocuments[0].text, "a\nchanged\n");
    assert.equal(messages[0].params.cellTextDocuments[0].version, 2);
    assert.equal(messages[1].params.change.cells.structure.didOpen[0].uri, bridge.uriForCell("c2"));
  });

  for (const projected of [false, true]) {
    it(`orders ${projected ? "projected" : "incremental"} typing after a pending structure change`, async () => {
      registerFakeAdapter(
        { capabilities: { notebookDocumentSync: RUFF_SYNC } },
        projected ? { transformDocumentText: (text) => text.replaceAll("secret", "hidden") } : {},
      );
      const cellA = { id: "c1", kind: "code", editor: buildCellEditor("secret\n") };
      const cellB = { id: "c2", kind: "code", editor: buildCellEditor("b\n") };
      const bridge = notebooks.open({ filePath: notebookPath, cells: [cellA] });
      await bridge.attached;
      const session = theSession();
      const prepare = session.prepareDocumentProjection.bind(session);
      let releaseProjection;
      const projection = new Promise((resolve) => (releaseProjection = resolve));
      let preparing = false;
      mock.method(session, "prepareDocumentProjection", async (document) => {
        if (document?.uri === bridge.uriForCell("c2")) {
          preparing = true;
          await projection;
        }
        return prepare(document);
      });
      const update = bridge.updateCells([cellA, cellB]);
      await until(() => preparing);

      cellA.editor.getBuffer().append("changed\n");
      assert.deepEqual(await ofMethod("notebookDocument/didChange"), []);
      releaseProjection();
      await update;
      await until(async () => (await ofMethod("notebookDocument/didChange")).length === 2);

      const changes = await ofMethod("notebookDocument/didChange");
      assert.deepEqual(
        changes.map(({ params }) => params.notebookDocument.version),
        [2, 3],
      );
      assert.notEqual(changes[0].params.change.cells.structure, undefined);
      const content = changes[1].params.change.cells.textContent[0];
      assert.deepEqual(content.document, { uri: bridge.uriForCell("c1"), version: 2 });
      assert.equal(content.changes[0].text, projected ? "hidden\nchanged\n" : "changed\n");
    });
  }

  it("releases pending adopted cells when disposed during a structure change", async () => {
    registerFakeAdapter({ capabilities: { notebookDocumentSync: RUFF_SYNC } });
    const cellA = { id: "c1", kind: "code", editor: buildCellEditor("a\n") };
    const cellB = { id: "c2", kind: "code", editor: buildCellEditor("b\n") };
    const bridge = notebooks.open({ filePath: notebookPath, cells: [cellA] });
    await bridge.attached;
    const session = theSession();
    const prepare = session.prepareDocumentProjection.bind(session);
    let releaseProjection;
    const projection = new Promise((resolve) => (releaseProjection = resolve));
    let preparing = false;
    mock.method(session, "prepareDocumentProjection", async (document) => {
      if (document?.uri === bridge.uriForCell("c2")) {
        preparing = true;
        await projection;
      }
      return prepare(document);
    });
    const update = bridge.updateCells([cellA, cellB]);
    await until(() => preparing);

    bridge.dispose();
    assert.equal(session.documents.size, 0);
    releaseProjection();
    await update;

    assert.deepEqual(await ofMethod("notebookDocument/didChange"), []);
    const close = (await ofMethod("notebookDocument/didClose"))[0].params;
    assert.deepEqual(close.cellTextDocuments, [{ uri: bridge.uriForCell("c1") }]);
    assert.equal(session.documents.size, 0);
  });

  it("does not close an unopened notebook or release a replacement bridge's cells", async () => {
    registerFakeAdapter({ capabilities: { notebookDocumentSync: RUFF_SYNC } });
    const prepare = ServerSession.prototype.prepareDocumentProjection;
    let releaseProjection;
    const projection = new Promise((resolve) => (releaseProjection = resolve));
    let preparing = false;
    const delayed = mock.method(
      ServerSession.prototype,
      "prepareDocumentProjection",
      async function (document) {
        preparing = true;
        await projection;
        return prepare.call(this, document);
      },
    );
    const cell = { id: "c1", kind: "code", editor: buildCellEditor("a\n") };
    const bridge = notebooks.open({ filePath: notebookPath, cells: [cell] });
    await until(() => preparing);
    const session = theSession();

    bridge.dispose();
    assert.equal(session.documents.size, 0);
    delayed.mock.mockImplementation(prepare);
    const replacement = notebooks.open({ filePath: notebookPath, cells: [cell] });
    await replacement.attached;
    releaseProjection();
    await bridge.attached;

    assert.deepEqual(await ofMethod("notebookDocument/didClose"), []);
    assert.equal((await ofMethod("notebookDocument/didOpen")).length, 1);
    assert.equal(session.documents.size, 1);
    assert.equal(
      session.documents.get(C.uriKey(replacement.uriForCell("c1"))).notebook,
      [...notebooks.records][0],
    );
  });

  it("drops a failed initial projection and retries attachment cleanly", async () => {
    const adapter = registerFakeAdapter({ capabilities: { notebookDocumentSync: RUFF_SYNC } });
    const prepare = ServerSession.prototype.prepareDocumentProjection;
    const prepareDocumentProjectionResult = new Error("projection failed");
    const failing = mock.method(ServerSession.prototype, "prepareDocumentProjection", async () => {
      throw prepareDocumentProjectionResult;
    });
    const bridge = notebooks.open({
      filePath: notebookPath,
      cells: [{ id: "c1", kind: "code", editor: buildCellEditor("a\n") }],
    });

    await assert.rejects(bridge.attached, { message: "projection failed" });
    const session = theSession();
    assert.equal(session.documents.size, 0);
    assert.deepEqual(notebooks.adaptersForNotebook(notebookPath), []);
    assert.deepEqual(await ofMethod("notebookDocument/didOpen"), []);

    failing.mock.mockImplementation(prepare);
    await notebooks.reattachAll();
    assert.deepEqual(notebooks.adaptersForNotebook(notebookPath), [adapter]);
    assert.equal(session.documents.size, 1);
    assert.equal((await ofMethod("notebookDocument/didOpen")).length, 1);
  });

  it("sends didSave only to servers whose sync options ask for it", async () => {
    registerFakeAdapter({
      capabilities: { notebookDocumentSync: { ...RUFF_SYNC, save: false } },
    });
    const a = buildCellEditor("a\n");
    const bridge = notebooks.open({
      filePath: notebookPath,
      cells: [{ id: "c1", kind: "code", editor: a, scopeName: "text.plain" }],
    });
    await bridge.attached;
    bridge.didSave();
    assert.deepEqual(await ofMethod("notebookDocument/didSave"), []);
  });

  it("sends didSave to a server that declared save support", async () => {
    registerFakeAdapter({
      capabilities: { notebookDocumentSync: BASEDPYRIGHT_SYNC },
    });
    const a = buildCellEditor("a\n");
    const bridge = notebooks.open({
      filePath: notebookPath,
      cells: [{ id: "c1", kind: "code", editor: a, scopeName: "text.plain" }],
    });
    await bridge.attached;
    bridge.didSave();
    await until(async () => (await ofMethod("notebookDocument/didSave")).length === 1);
    const saves = await ofMethod("notebookDocument/didSave");
    assert.equal(saves[0].params.notebookDocument.uri, C.pathToUri(notebookPath));
  });

  it("closes the notebook and its cell documents on dispose", async () => {
    registerFakeAdapter({ capabilities: { notebookDocumentSync: RUFF_SYNC } });
    const a = buildCellEditor("a\n");
    const bridge = notebooks.open({
      filePath: notebookPath,
      cells: [{ id: "c1", kind: "code", editor: a, scopeName: "text.plain" }],
    });
    await bridge.attached;
    const cellUri = bridge.uriForCell("c1");

    bridge.dispose();
    await until(async () => (await ofMethod("notebookDocument/didClose")).length === 1);
    const close = (await ofMethod("notebookDocument/didClose"))[0].params;
    assert.deepEqual(close.cellTextDocuments, [{ uri: cellUri }]);
    assert.equal(theSession().documents.size, 0);
    assert.deepEqual(manager.sessionsForEditor(a), []);
  });

  it("never shows the notebook to a server without notebook sync", async () => {
    registerFakeAdapter({ capabilities: { textDocumentSync: 2 } });
    const a = buildCellEditor("a\n");
    const bridge = notebooks.open({
      filePath: notebookPath,
      cells: [{ id: "c1", kind: "code", editor: a, scopeName: "text.plain" }],
    });
    await bridge.attached;

    // The session exists — the adapter matched — but the notebook was never
    // opened on it, and the cell editor routes to no session.
    assert.equal(manager.allSessions().length, 1);
    assert.deepEqual(await ofMethod("notebookDocument/didOpen"), []);
    assert.deepEqual(manager.sessionsForEditor(a), []);
  });

  it("skips untitled notebooks until they have a path", () => {
    assert.equal(notebooks.open({ filePath: null, cells: [] }), null);
  });

  it("attaches when the cells arrive after an empty open", async () => {
    // A restored notebook's document registers before it loads, so the bridge
    // legitimately opens with no cells; the arrival must do the attaching.
    registerFakeAdapter({ capabilities: { notebookDocumentSync: RUFF_SYNC } });
    const bridge = notebooks.open({ filePath: notebookPath, cells: [] });
    await bridge.attached;
    assert.equal(manager.allSessions().length, 0);

    const a = buildCellEditor("import os\n");
    await bridge.updateCells([{ id: "c1", kind: "code", editor: a, scopeName: "text.plain" }]);

    const opens = await ofMethod("notebookDocument/didOpen");
    assert.equal(opens.length, 1);
    assert.equal(opens[0].params.cellTextDocuments[0].text, "import os\n");
    assert.deepEqual(manager.sessionsForEditor(a), [theSession()]);
  });

  it("hands a late-built editor to the session's cell document", async () => {
    registerFakeAdapter({ capabilities: { notebookDocumentSync: RUFF_SYNC } });
    const a = buildCellEditor("a\n");
    const cellA = { id: "c1", kind: "code", editor: a, scopeName: "text.plain" };
    const cellB = { id: "c2", kind: "code", text: "b\n", scopeName: "text.plain" };
    const bridge = notebooks.open({ filePath: notebookPath, cells: [cellA, cellB] });
    await bridge.attached;
    const key = C.uriKey(bridge.uriForCell("c2"));
    assert.equal(theSession().documents.get(key).editor, null);

    // etch built the cell's editor after the didOpen shipped the model text.
    const b = buildCellEditor("b\n");
    await bridge.updateCells([cellA, { ...cellB, editor: b }]);

    assert.equal(theSession().documents.get(key).editor, b);
    // The arrival grounded the server's copy in the buffer.
    const changes = await ofMethod("notebookDocument/didChange");
    const grounding = changes.find((message) =>
      message.params.change.cells?.textContent?.some(
        (content) => content.document.uri === bridge.uriForCell("c2"),
      ),
    );
    assert.notEqual(grounding, undefined);
  });

  it("keeps accepting cell diagnostics after the mounted editor is retired", async () => {
    registerFakeAdapter({ capabilities: { notebookDocumentSync: RUFF_SYNC } });
    const active = {
      id: "first",
      kind: "code",
      scopeName: "text.plain",
      editor: buildCellEditor("a\n"),
    };
    const stored = { id: "second", kind: "code", scopeName: "text.plain", text: "b\n" };
    const editor = buildCellEditor(stored.text);
    const bridge = notebooks.open({
      filePath: notebookPath,
      cells: [active, { ...stored, editor }],
    });
    await bridge.attached;
    const session = theSession();
    const uri = bridge.uriForCell(stored.id);
    const document = session.documents.get(C.uriKey(uri));
    assert.equal(document.editor, editor);

    await bridge.updateCells([active, stored]);
    editor.destroy();
    assert.equal(manager.workspaceDocuments.resolveUri(uri).editor, null);
    assert.equal(document.editor, null);
    const diagnostic = {
      message: "stored cell",
      range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
    };
    assert.equal(
      manager.publishDiagnostics(session, {
        uri,
        version: document.version,
        diagnostics: [diagnostic],
      }),
      true,
    );
    assert.deepEqual(manager.diagnosticsFor(session, uri), [diagnostic]);

    const replacement = buildCellEditor(stored.text);
    await bridge.updateCells([active, { ...stored, editor: replacement }]);
    assert.equal(document.editor, replacement);
  });

  it("clears an editor-less cell's routing entry when the cell goes", async () => {
    registerFakeAdapter({ capabilities: { notebookDocumentSync: RUFF_SYNC } });
    const a = buildCellEditor("a\n");
    const cellA = { id: "c1", kind: "code", editor: a, scopeName: "text.plain" };
    const cellB = { id: "c2", kind: "code", text: "b\n", scopeName: "text.plain" };
    const bridge = notebooks.open({ filePath: notebookPath, cells: [cellA, cellB] });
    await bridge.attached;
    const uri = bridge.uriForCell("c2");
    assert.partialDeepStrictEqual(manager.workspaceDocuments.resolveUri(uri), {
      kind: "cell",
      editor: null,
      cellId: "c2",
    });

    await bridge.updateCells([cellA]);
    assert.equal(manager.workspaceDocuments.resolveUri(uri), null);
  });

  it("materializes a deferred cell for an edit at its existing server version", async () => {
    registerFakeAdapter({ capabilities: { notebookDocumentSync: RUFF_SYNC } });
    const first = buildCellEditor("a\n");
    const materialize = mock.fn(() => buildCellEditor("b\n"));
    const bridge = notebooks.open({
      filePath: notebookPath,
      editorForCell: materialize,
      cells: [
        { id: "first", kind: "code", editor: first, scopeName: "text.plain" },
        { id: "deferred", kind: "code", text: "b\n", scopeName: "text.plain" },
      ],
    });
    await bridge.attached;
    const uri = bridge.uriForCell("deferred");
    const session = theSession();
    const document = session.documents.get(C.uriKey(uri));
    assert.equal(document.editor, null);
    const result = await manager.applyWorkspaceEditDetailed(
      {
        documentChanges: [
          {
            textDocument: { uri, version: document.version },
            edits: [
              {
                range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
                newText: "renamed",
              },
            ],
          },
        ],
      },
      "Rename variable",
      session,
    );

    assert.equal(result.applied, true, JSON.stringify(result));
    assert.deepEqual(globalThis.callArgs(materialize), [["deferred"]]);
    assert.equal(document.editor.getText(), "renamed\n");
  });

  it("accepts cell diagnostics stamped with either the cell or the notebook version", async () => {
    // Servers disagree on which counter a cell publish carries: basedpyright
    // stamps the cell text document's version, ruff the notebook document's.
    // Insisting on the cell's dropped every ruff cell publish as stale.
    registerFakeAdapter({ capabilities: { notebookDocumentSync: RUFF_SYNC } });
    const a = buildCellEditor("import os\n");
    const bridge = notebooks.open({
      filePath: notebookPath,
      cells: [{ id: "c1", kind: "code", editor: a, scopeName: "text.plain" }],
    });
    await bridge.attached;
    const record = [...notebooks.records][0];
    const session = theSession();
    const uri = bridge.uriForCell("c1");
    const diagnostic = {
      range: { start: { line: 0, character: 0 }, end: { line: 0, character: 9 } },
      message: "unused",
    };

    manager.publishDiagnostics(session, {
      uri,
      version: record.version,
      diagnostics: [diagnostic],
    });
    assert.equal(manager.diagnosticsFor(session, uri).length, 1);

    manager.publishDiagnostics(session, {
      uri,
      version: record.cellVersion("c1"),
      diagnostics: [diagnostic, diagnostic],
    });
    assert.equal(manager.diagnosticsFor(session, uri).length, 2);

    // A version that is neither counter is still stale and still dropped.
    manager.publishDiagnostics(session, { uri, version: 999, diagnostics: [] });
    assert.equal(manager.diagnosticsFor(session, uri).length, 2);
  });

  it("never pulls diagnostics for notebook cells", async () => {
    // Cell diagnostics ride the notebook push channel. A server that also
    // offers pull can answer a cell pull with an empty full report that
    // contradicts its own pushes — ruff does exactly that, which wiped the
    // cell's messages the moment typing paused.
    registerFakeAdapter({
      capabilities: {
        notebookDocumentSync: RUFF_SYNC,
        diagnosticProvider: { identifier: "fake" },
      },
    });
    const a = buildCellEditor("import os\n");
    const bridge = notebooks.open({
      filePath: notebookPath,
      cells: [{ id: "c1", kind: "code", editor: a, scopeName: "text.plain" }],
    });
    await bridge.attached;

    a.getBuffer().append("x = 1\n");
    await until(async () => (await ofMethod("notebookDocument/didChange")).length > 0);
    // Past the pull debounce: the change synced, and no pull followed it.
    await globalThis.timeoutPromise(400);
    assert.deepEqual(await ofMethod("textDocument/diagnostic"), []);
  });

  it("prunes a dead session's adapter from the stand-down answer", async () => {
    const adapter = registerFakeAdapter({
      capabilities: { notebookDocumentSync: RUFF_SYNC },
    });
    const a = buildCellEditor("a\n");
    const bridge = notebooks.open({
      filePath: notebookPath,
      cells: [{ id: "c1", kind: "code", editor: a, scopeName: "text.plain" }],
    });
    await bridge.attached;
    assert.deepEqual(notebooks.adaptersForNotebook(notebookPath), [adapter]);

    // The server going away takes its diagnostics with it; a CLI route that
    // stood down for them has to get the notebook back.
    await manager.stopSession(theSession());
    assert.deepEqual(notebooks.adaptersForNotebook(notebookPath), []);
  });

  it("answers the stand-down question with the adapters serving the notebook", async () => {
    const adapter = registerFakeAdapter({
      capabilities: { notebookDocumentSync: RUFF_SYNC },
    });
    assert.deepEqual(notebooks.adaptersForNotebook(notebookPath), []);
    const a = buildCellEditor("a\n");
    const bridge = notebooks.open({
      filePath: notebookPath,
      cells: [{ id: "c1", kind: "code", editor: a, scopeName: "text.plain" }],
    });
    await bridge.attached;
    assert.deepEqual(notebooks.adaptersForNotebook(notebookPath), [adapter]);
    bridge.dispose();
    assert.deepEqual(notebooks.adaptersForNotebook(notebookPath), []);
  });
});
