const fs = require("fs");
const os = require("os");
const path = require("path");
const LanguageServerManager = require("../lib/language-server-manager");
const NotebookDocuments = require("../lib/notebook-documents");
const ServerSession = require("../lib/server-session");
const {
  notebookSyncMatches,
  selectorLanguages,
  diffCellOrder,
} = require("../lib/notebook-documents");
const C = require("../lib/converters");

const FIXTURE = path.join(__dirname, "fixtures", "fake-server.js");

const until = async (condition, timeout = 5000) => {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (await condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("Timed out waiting for condition");
};

// The two selector shapes verified against real servers.
const RUFF_SYNC = { notebookSelector: [{ cells: [{ language: "python" }] }], save: false };
const BASEDPYRIGHT_SYNC = {
  notebookSelector: [
    {
      notebook: { scheme: "file", notebookType: "jupyter-notebook" },
      cells: [{ language: "python" }],
    },
  ],
  save: true,
};

describe("notebook sync selectors", () => {
  const jupyterPython = {
    notebookType: "jupyter-notebook",
    cellLanguageIds: ["python"],
  };
  it("matches the cells-only shape ruff advertises", () => {
    expect(notebookSyncMatches(RUFF_SYNC, jupyterPython)).toBe(true);
    expect(notebookSyncMatches(RUFF_SYNC, { ...jupyterPython, cellLanguageIds: ["r"] })).toBe(
      false,
    );
  });
  it("matches the notebook-plus-cells shape basedpyright advertises", () => {
    expect(notebookSyncMatches(BASEDPYRIGHT_SYNC, jupyterPython)).toBe(true);
    expect(
      notebookSyncMatches(BASEDPYRIGHT_SYNC, {
        ...jupyterPython,
        notebookType: "other-notebook",
      }),
    ).toBe(false);
  });
  it("declines a server that advertises no notebook sync at all", () => {
    expect(notebookSyncMatches(undefined, jupyterPython)).toBe(false);
    expect(notebookSyncMatches({}, jupyterPython)).toBe(false);
  });
  it("honors notebook globs and wildcard filters", () => {
    const wildcard = {
      notebookSelector: [
        {
          notebook: { notebookType: "*", scheme: "*", pattern: "**/books/**" },
          cells: [{ language: "*" }],
        },
      ],
    };
    expect(
      notebookSyncMatches(wildcard, {
        ...jupyterPython,
        filePath: path.join("C:", "work", "books", "one.ipynb"),
      }),
    ).toBe(true);
    expect(
      notebookSyncMatches(wildcard, {
        ...jupyterPython,
        filePath: path.join("C:", "work", "notes", "one.ipynb"),
      }),
    ).toBe(false);
  });
  it("matches parentheses literally in notebook paths supplied to server filters", () => {
    const options = {
      notebookSelector: [{ notebook: { pattern: "**/(books)/*.ipynb" } }],
    };
    expect(
      notebookSyncMatches(options, { ...jupyterPython, filePath: "work/(books)/one.ipynb" }),
    ).toBe(true);
    expect(
      notebookSyncMatches(options, { ...jupyterPython, filePath: "work/books/one.ipynb" }),
    ).toBe(false);
  });
  it("unites cell languages only across selectors matching this notebook", () => {
    const options = {
      notebookSelector: [
        { notebook: "jupyter-notebook", cells: [{ language: "python" }] },
        { notebook: "jupyter-notebook", cells: [{ language: "javascript" }] },
        { notebook: "quarto", cells: [{ language: "r" }] },
      ],
    };
    const context = {
      notebookType: "jupyter-notebook",
      filePath: path.join("C:", "work", "one.ipynb"),
      cellLanguageIds: ["javascript"],
    };
    expect(notebookSyncMatches(options, context)).toBe(true);
    expect([...selectorLanguages(options, context)]).toEqual(["python", "javascript"]);
    expect(notebookSyncMatches(options, { ...context, cellLanguageIds: ["r"] })).toBe(false);
  });
});

describe("diffCellOrder", () => {
  it("reports no change for identical orders", () => {
    const diff = diffCellOrder(["a", "b"], ["a", "b"]);
    expect(diff.changed).toBe(false);
    expect(diff.added).toEqual([]);
    expect(diff.removed).toEqual([]);
  });
  it("expresses an append as a tail splice", () => {
    const diff = diffCellOrder(["a"], ["a", "b"]);
    expect(diff.splice).toEqual({ start: 1, deleteCount: 0, ids: ["b"] });
    expect(diff.added).toEqual(["b"]);
  });
  it("expresses a removal as a deleting splice", () => {
    const diff = diffCellOrder(["a", "b", "c"], ["a", "c"]);
    expect(diff.splice).toEqual({ start: 1, deleteCount: 1, ids: [] });
    expect(diff.removed).toEqual(["b"]);
  });
  it("expresses a reorder without opening or closing anything", () => {
    const diff = diffCellOrder(["a", "b", "c"], ["c", "a", "b"]);
    expect(diff.added).toEqual([]);
    expect(diff.removed).toEqual([]);
    expect(diff.changed).toBe(true);
    expect(diff.splice.start).toBe(0);
    expect(diff.splice.deleteCount).toBe(3);
    expect(diff.splice.ids).toEqual(["c", "a", "b"]);
  });
});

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

  beforeEach(async () => {
    const languageText = await lumine.packages.activatePackage("language-text");
    await languageText.resourceLoadPromise;
    jasmine.useRealClock();
    manager = new LanguageServerManager();
    notebooks = new NotebookDocuments(manager);
    manager.setNotebookDocuments(notebooks);
    editors = [];
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ide-nb-"));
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
    const read = spyOn(suspended, "getText").and.callThrough();
    const bridge = notebooks.open({
      filePath: notebookPath,
      cells: [
        { id: "active", kind: "code", editor: active, scopeName: "text.plain" },
        { id: "suspended", kind: "code", editor: suspended, scopeName: "text.plain" },
      ],
    });
    await bridge.attached;
    const key = C.uriKey(bridge.uriForCell("suspended"));
    expect(theSession().documents.has(key)).toBeFalse();
    expect(read).not.toHaveBeenCalled();
    suspended.setGrammar(grammar);
    await until(() => theSession().documents.has(key));
    expect(read).toHaveBeenCalled();
    suspended.setGrammar(lumine.grammars.nullGrammar);
    await until(() => !theSession().documents.has(key));
    const changes = await ofMethod("notebookDocument/didChange");
    expect(
      changes.some((message) =>
        message.params.change.cells?.structure?.didClose?.some(
          (document) => document.uri === bridge.uriForCell("suspended"),
        ),
      ),
    ).toBeTrue();
  });

  it("exposes authoritative cell snapshots independently of the string transport budget", async () => {
    const editor = buildCellEditor("seed");
    let source = require("lumine").TextBuffer.createTextSnapshot("x".repeat(65536));
    for (let index = 0; index < 14; index++)
      source = source.replace(source.length, source.length, source);
    editor.getBuffer().setTextInRange(editor.getBuffer().getRange(), source);
    const text = spyOn(editor, "getText").and.throwError("Do not materialize a huge cell");
    const bridge = notebooks.open({
      filePath: notebookPath,
      cells: [{ id: "large", kind: "code", editor, scopeName: "text.plain" }],
    });
    await bridge.attached;
    const record = [...notebooks.records][0];
    expect(record.cellSource(record.cells[0]).equals(source)).toBe(true);
    expect(record.cellSource({ id: "stored", textSource: source })).toBe(source);
    expect(text).not.toHaveBeenCalled();
  });

  it("reads each mounted and deferred cell once while budgeting and opening the notebook", async () => {
    registerFakeAdapter({ capabilities: { notebookDocumentSync: RUFF_SYNC } });
    const editor = buildCellEditor("mounted\n");
    const read = spyOn(editor, "getText").and.callThrough();
    const textSource = {
      length: 5,
      toString: jasmine.createSpy("read stored cell").and.returnValue("a😀\r\n"),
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
    expect(opened.params.cellTextDocuments.map(({ text }) => text)).toEqual([
      "mounted\n",
      "a😀\r\n",
    ]);
    expect(read).toHaveBeenCalledTimes(1);
    expect(textSource.toString).toHaveBeenCalledTimes(1);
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
    const read = spyOn(editor, "getText").and.callThrough();
    const bridge = notebooks.open({
      filePath: notebookPath,
      cells: [{ id: "projected", kind: "code", editor, scopeName: "text.plain" }],
    });
    await bridge.attached;

    const [opened] = await ofMethod("notebookDocument/didOpen");
    expect(opened.params.cellTextDocuments[0].text).toBe("projected = 1\n");
    expect(read).not.toHaveBeenCalled();

    const replacement = buildCellEditor("beta😀\n".repeat(4096));
    const secondRead = spyOn(replacement, "getText").and.callThrough();
    await bridge.updateCells([
      { id: "projected", kind: "code", editor: replacement, scopeName: "text.plain" },
    ]);
    await until(async () => (await ofMethod("notebookDocument/didChange")).length > 0);
    const [change] = await ofMethod("notebookDocument/didChange");
    expect(change.params.change.cells.textContent).toEqual([
      {
        document: { uri: bridge.uriForCell("projected"), version: 2 },
        changes: [{ text: "projected = 2\n" }],
      },
    ]);
    expect(secondRead).not.toHaveBeenCalled();
  });

  it("retires a pending notebook projection immediately when None is selected", async () => {
    let finish, signal;
    const editor = buildCellEditor("waiting = 1\n");
    const grammar = editor.getGrammar();
    const sourceProjection = () => ({ text: editor.getText(), isCurrent: () => true });
    const projection = jasmine.createSpy("project cell").and.callFake((_editor, options) => {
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
    expect(signal.aborted).toBeTrue();
    await bridge.attached;
    expect(theSession().documents.size).toBe(0);
    finish(sourceProjection());
    projection.and.callFake(sourceProjection);
    editor.setGrammar(grammar);
    await until(() => theSession().documents.has(C.uriKey(bridge.uriForCell("waiting"))));
  });

  it("removes oversized cells through notebook structure and resumes after shrinking", async () => {
    lumine.config.set("ide.maxDocumentSize", 1);
    registerFakeAdapter({ capabilities: { notebookDocumentSync: RUFF_SYNC } });
    const active = buildCellEditor("active\n");
    const limited = buildCellEditor("x".repeat(1024 * 1024 + 1));
    const read = spyOn(limited, "getText").and.callThrough();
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
    expect(read).not.toHaveBeenCalled();
    expect(theSession().documents.has(key)).toBe(false);
    limited.setText("recovered\n");
    await until(() => theSession().documents.has(key));
    expect(read).toHaveBeenCalled();
    limited.setText("x".repeat(1024 * 1024 + 1));
    await until(() => !theSession().documents.has(key));
    const changes = await ofMethod("notebookDocument/didChange");
    expect(
      changes.some((message) =>
        message.params.change.cells?.structure?.didClose?.some((document) => document.uri === uri),
      ),
    ).toBe(true);
    expect(
      (await ofMethod("textDocument/didClose")).some(
        (message) => message.params.textDocument.uri === uri,
      ),
    ).toBe(false);
  });

  it("budgets unmounted source snapshots before reading and resumes after replacement", async () => {
    lumine.config.set("ide.maxDocumentSize", 1);
    registerFakeAdapter({ capabilities: { notebookDocumentSync: RUFF_SYNC } });
    const active = { id: "active", kind: "code", editor: buildCellEditor("active\n") };
    const large = {
      length: 2 * 1024 * 1024,
      toString: jasmine.createSpy("oversized source").and.throwError("must not read"),
    };
    const limited = { id: "hidden", kind: "code", scopeName: "text.plain", textSource: large };
    const bridge = notebooks.open({ filePath: notebookPath, cells: [active, limited] });
    await bridge.attached;
    expect(large.toString).not.toHaveBeenCalled();
    const small = { length: 5, toString: () => "a😀\r\n" };
    await bridge.updateCells([active, { ...limited, textSource: small }]);
    let changes = await ofMethod("notebookDocument/didChange");
    expect(changes.at(-1).params.change.cells.structure.didOpen[0].text).toBe("a😀\r\n");
    await bridge.updateCells([
      active,
      { ...limited, textSource: { length: 4, toString: () => "next" } },
    ]);
    changes = await ofMethod("notebookDocument/didChange");
    expect(changes.at(-1).params.change.cells.textContent[0].changes).toEqual([{ text: "next" }]);
    await bridge.updateCells([active, limited]);
    changes = await ofMethod("notebookDocument/didChange");
    expect(changes.at(-1).params.change.cells.structure.didClose[0].uri).toBe(
      bridge.uriForCell("hidden"),
    );
    expect(large.toString).not.toHaveBeenCalled();
  });

  it("aborts pending cell projection when growth exceeds the synchronization budget", async () => {
    lumine.config.set("ide.maxDocumentSize", 1);
    let signal;
    const editor = buildCellEditor("waiting\n");
    const projection = jasmine
      .createSpy("project limited cell")
      .and.callFake((_editor, options) => {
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
    expect(signal.aborted).toBe(true);
    await bridge.attached;
    expect(theSession().documents.size).toBe(0);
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
    expect(theSession().documents.has(C.uriKey(bridge.uriForCell("limited")))).toBe(false);
    expect(theSession().state).toBe("running");
    lumine.config.set("ide.maxDocumentSize", 2);
    await until(() => theSession().documents.has(C.uriKey(bridge.uriForCell("limited"))));
    expect(theSession().state).toBe("running");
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
    expect(theSession().documents.size).toBe(2);
    first.setText("a".repeat(2000));
    const readFirst = spyOn(first, "getText").and.callThrough();
    const readSecond = spyOn(second, "getText").and.callThrough();
    second.setText("b".repeat(2000));
    expect(theSession().documents.size).toBe(0);
    expect(manager.documentAvailabilityForEditor(first).reason).toBe("transport-limit");
    expect(manager.documentAvailabilityForEditor(second).reason).toBe("transport-limit");
    expect(readFirst).not.toHaveBeenCalled();
    expect(readSecond).not.toHaveBeenCalled();
    expect((await ofMethod("notebookDocument/didClose")).length).toBe(1);
    first.setText("small");
    await until(() => theSession()?.documents.size === 2);
    expect((await ofMethod("notebookDocument/didOpen")).length).toBe(2);
    expect(manager.documentAvailabilityForEditor(first).available).toBe(true);
  });

  it("does not start or partially open an initially oversized notebook group", async () => {
    notebooks.dispose();
    notebooks = new NotebookDocuments(manager, { maxUnits: 20000 });
    manager.setNotebookDocuments(notebooks);
    registerFakeAdapter({ capabilities: { notebookDocumentSync: RUFF_SYNC } });
    const first = buildCellEditor("a".repeat(2000));
    const second = buildCellEditor("b".repeat(2000));
    const read = spyOn(first, "getText").and.callThrough();
    const bridge = notebooks.open({
      filePath: notebookPath,
      cells: [
        { id: "first", kind: "code", editor: first, scopeName: "text.plain" },
        { id: "second", kind: "code", editor: second, scopeName: "text.plain" },
      ],
    });
    await bridge.attached;
    expect(manager.allSessions().length).toBe(0);
    expect(read).not.toHaveBeenCalled();
    expect(manager.documentAvailabilityForEditor(first).reason).toBe("transport-limit");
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
    expect(theSession().documents.size).toBe(0);
    expect(manager.documentAvailabilityForEditor(active).reason).toBe("transport-limit");
    expect((await ofMethod("notebookDocument/didChange")).length).toBe(0);
    expect((await ofMethod("notebookDocument/didClose")).length).toBe(1);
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
    expect((await ofMethod("notebookDocument/didChange")).length).toBe(1);
    expect(manager.documentAvailabilityForEditor(first).reason).toBe("transport-limit");
    second.setText("small");
    await until(() => theSession()?.documents.size === 2);
  });

  it("forgets a failed initial session so a later notebook attach can start fresh", async () => {
    let attempts = 0;
    let failedSession;
    spyOn(ServerSession.prototype, "start").and.callFake(async function () {
      attempts++;
      if (attempts === 1) {
        failedSession = this;
        throw new Error("initial notebook start failed");
      }
      this.capabilities = { notebookDocumentSync: RUFF_SYNC };
      this.connection = { notify: jasmine.createSpy("notify") };
      this.setState("running");
    });
    const stop = spyOn(ServerSession.prototype, "stop").and.callFake(async function () {
      this.setState("stopped");
    });
    const report = spyOn(manager, "reportStartFailure");
    registerFakeAdapter();
    const editor = buildCellEditor("x = 1\n");
    const bridge = notebooks.open({
      filePath: notebookPath,
      cells: [{ id: "c1", kind: "code", editor, scopeName: "text.plain" }],
    });

    await bridge.attached;

    expect(report.calls.count()).toBe(1);
    expect(report.calls.mostRecent().args[2].message).toBe("initial notebook start failed");
    expect(stop).toHaveBeenCalled();
    expect(manager.allSessions()).toEqual([]);
    expect(manager.controllers.size).toBe(0);

    await notebooks.reattachAll();

    const replacement = manager.allSessions()[0];
    expect(attempts).toBe(2);
    expect(replacement).toBeDefined();
    expect(replacement).not.toBe(failedSession);
    expect(replacement.state).toBe("running");
    expect(report.calls.count()).toBe(1);
  });

  it("reports a notebook resolver failure once through the shared ensure operation", async () => {
    const adapter = {
      id: "fake",
      displayName: "Fake Server",
      grammarScopes: ["text.plain"],
      languageId: "python",
      languageIdForScope: (scopeName) => (scopeName === "text.plain" ? "python" : undefined),
      resolveServer: jasmine
        .createSpy("resolveServer")
        .and.rejectWith(new Error("notebook resolve failed")),
    };
    manager.registerAdapter(adapter);
    const report = spyOn(manager, "reportStartFailure").and.callThrough();
    const notification = spyOn(lumine.notifications, "addError");
    const editor = buildCellEditor("x = 1\n");
    const bridge = notebooks.open({
      filePath: notebookPath,
      cells: [{ id: "c1", kind: "code", editor, scopeName: "text.plain" }],
    });

    await bridge.attached;

    expect(adapter.resolveServer.calls.count()).toBe(1);
    expect(report.calls.count()).toBe(1);
    expect(notification.calls.count()).toBe(1);
    expect(manager.allSessions()).toEqual([]);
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
    expect(opens.length).toBe(1);
    const open = opens[0].params;
    expect(open.notebookDocument.notebookType).toBe("jupyter-notebook");
    expect(open.notebookDocument.uri).toBe(C.pathToUri(notebookPath));
    // Only the code cell is synced; the markup cell never reaches the wire.
    expect(open.notebookDocument.cells.length).toBe(1);
    expect(open.notebookDocument.cells[0].kind).toBe(2);
    expect(open.cellTextDocuments).toEqual([
      {
        uri: bridge.uriForCell("c1"),
        languageId: "python",
        version: 1,
        text: "import os\n",
      },
    ]);
    expect(await ofMethod("textDocument/didOpen")).toEqual([]);
    // The cell document keeps the session alive and routes the cell editor.
    expect(theSession().documents.has(C.uriKey(bridge.uriForCell("c1")))).toBe(true);
    expect(manager.sessionsForEditor(a)).toEqual([theSession()]);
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
    expect(change.notebookDocument.uri).toBe(C.pathToUri(notebookPath));
    const textContent = change.change.cells.textContent;
    expect(textContent.length).toBe(1);
    expect(textContent[0].document.uri).toBe(bridge.uriForCell("c1"));
    expect(textContent[0].document.version).toBe(2);
    expect(textContent[0].changes[0].text).toBe("y = 2\n");
    expect(textContent[0].changes[0].range).toBeDefined();
  });

  it("transforms notebook text on open and sends transformed full changes", async () => {
    const transformDocumentText = jasmine
      .createSpy("transform document")
      .and.callFake((text) => text.replaceAll("secret", "hidden"));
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
    expect(open.cellTextDocuments[0].text).toBe("hidden = 1\n");
    expect(transformDocumentText).toHaveBeenCalledTimes(1);

    editor.setText("secret = 2\n");
    await until(async () => (await ofMethod("notebookDocument/didChange")).length > 0);
    const textContent = (await ofMethod("notebookDocument/didChange"))[0].params.change.cells
      .textContent[0];
    expect(textContent.changes).toEqual([{ text: "hidden = 2\n" }]);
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
    expect(insert.array).toEqual({
      start: 1,
      deleteCount: 0,
      cells: [{ kind: 2, document: bridge.uriForCell("c2") }],
    });
    expect(insert.didOpen.length).toBe(1);
    expect(insert.didOpen[0].text).toBe("b\n");
    expect(insert.didClose).toEqual([]);
    expect(theSession().documents.has(C.uriKey(bridge.uriForCell("c2")))).toBe(true);

    // A reorder splices without opening or closing any document.
    await bridge.updateCells([cellB, cellA]);
    changes = await ofMethod("notebookDocument/didChange");
    const reorder = changes[changes.length - 1].params.change.cells.structure;
    expect(reorder.didOpen).toEqual([]);
    expect(reorder.didClose).toEqual([]);
    expect(reorder.array.deleteCount).toBe(2);

    // A removal closes the cell document and evicts its diagnostics.
    const published = [];
    const subscription = manager.onDidPublishDiagnostics((params) => published.push(params));
    await bridge.updateCells([cellB]);
    changes = await ofMethod("notebookDocument/didChange");
    const removal = changes[changes.length - 1].params.change.cells.structure;
    expect(removal.didClose).toEqual([{ uri: bridge.uriForCell("c1") }]);
    expect(theSession().documents.has(C.uriKey(bridge.uriForCell("c1")))).toBe(false);
    expect(
      published.some(
        (params) => params.uri === bridge.uriForCell("c1") && params.diagnostics.length === 0,
      ),
    ).toBe(true);
    subscription.dispose();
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
    spyOn(b, "getGrammar").and.returnValue({ scopeName: "source.js" });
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
    expect(record.version).toBe(2);
    expect(record.versionFor(python)).toBe(1);
    expect(record.versionFor(all)).toBe(2);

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
    expect(record.version).toBe(3);
    expect(record.versionFor(python)).toBe(3);
    expect(record.versionFor(all)).toBe(3);

    const uri = bridge.uriForCell("c1");
    const diagnostic = {
      range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
      message: "problem",
    };
    expect(manager.publishDiagnostics(python, { uri, version: 3, diagnostics: [diagnostic] })).toBe(
      true,
    );
    expect(manager.publishDiagnostics(all, { uri, version: 3, diagnostics: [diagnostic] })).toBe(
      true,
    );
    expect(manager.diagnosticsFor(python, uri)).toEqual([diagnostic]);
    expect(manager.diagnosticsFor(all, uri)).toEqual([diagnostic]);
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
    spyOn(session, "prepareDocumentProjection").and.callFake(async (document) => {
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
    expect(changes.map(({ params }) => params.change.cells.structure.array)).toEqual([
      {
        start: 1,
        deleteCount: 0,
        cells: [{ kind: 2, document: bridge.uriForCell("c2") }],
      },
      { start: 1, deleteCount: 1, cells: [] },
    ]);
    expect(session.documents.has(C.uriKey(bridge.uriForCell("c2")))).toBe(false);
    expect(manager.workspaceDocuments.resolveUri(bridge.uriForCell("c2"))).toBeNull();
    expect([...notebooks.records][0].version).toBe(3);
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

    spyOn(cellA.editor, "getGrammar").and.returnValue({ scopeName: "source.js" });
    await bridge.updateCells([cellC, cellA]);

    const structure = (await ofMethod("notebookDocument/didChange"))[0].params.change.cells
      .structure;
    expect(structure.array).toEqual({
      start: 0,
      deleteCount: 2,
      cells: [
        { kind: 2, document: bridge.uriForCell("c3") },
        { kind: 2, document: bridge.uriForCell("c1") },
      ],
    });
    expect(structure.didOpen.map(({ uri, languageId }) => ({ uri, languageId }))).toEqual([
      { uri: bridge.uriForCell("c3"), languageId: "python" },
      { uri: bridge.uriForCell("c1"), languageId: "javascript" },
    ]);
    expect(structure.didClose).toEqual([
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
    spyOn(ServerSession.prototype, "prepareDocumentProjection").and.callFake(
      async function (document) {
        preparing = true;
        await projection;
        return prepare.call(this, document);
      },
    );
    const cellA = { id: "c1", kind: "code", editor: buildCellEditor("a\n") };
    const cellB = { id: "c2", kind: "code", editor: buildCellEditor("b\n") };
    const bridge = notebooks.open({ filePath: notebookPath, cells: [cellA] });
    await until(() => preparing);

    cellA.editor.getBuffer().append("changed\n");
    const update = bridge.updateCells([cellA, cellB]);
    const save = bridge.didSave();
    expect(await ofMethod("notebookDocument/didChange")).toEqual([]);
    expect(await ofMethod("notebookDocument/didSave")).toEqual([]);
    releaseProjection();
    await Promise.all([bridge.attached, update, save]);

    const messages = (await received()).filter(({ method }) =>
      method.startsWith("notebookDocument/"),
    );
    expect(messages.map(({ method }) => method)).toEqual([
      "notebookDocument/didOpen",
      "notebookDocument/didChange",
      "notebookDocument/didSave",
    ]);
    expect(messages[0].params.cellTextDocuments[0].text).toBe("a\nchanged\n");
    expect(messages[0].params.cellTextDocuments[0].version).toBe(2);
    expect(messages[1].params.change.cells.structure.didOpen[0].uri).toBe(bridge.uriForCell("c2"));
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
      spyOn(session, "prepareDocumentProjection").and.callFake(async (document) => {
        if (document?.uri === bridge.uriForCell("c2")) {
          preparing = true;
          await projection;
        }
        return prepare(document);
      });
      const update = bridge.updateCells([cellA, cellB]);
      await until(() => preparing);

      cellA.editor.getBuffer().append("changed\n");
      expect(await ofMethod("notebookDocument/didChange")).toEqual([]);
      releaseProjection();
      await update;
      await until(async () => (await ofMethod("notebookDocument/didChange")).length === 2);

      const changes = await ofMethod("notebookDocument/didChange");
      expect(changes.map(({ params }) => params.notebookDocument.version)).toEqual([2, 3]);
      expect(changes[0].params.change.cells.structure).toBeDefined();
      const content = changes[1].params.change.cells.textContent[0];
      expect(content.document).toEqual({ uri: bridge.uriForCell("c1"), version: 2 });
      expect(content.changes[0].text).toBe(projected ? "hidden\nchanged\n" : "changed\n");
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
    spyOn(session, "prepareDocumentProjection").and.callFake(async (document) => {
      if (document?.uri === bridge.uriForCell("c2")) {
        preparing = true;
        await projection;
      }
      return prepare(document);
    });
    const update = bridge.updateCells([cellA, cellB]);
    await until(() => preparing);

    bridge.dispose();
    expect(session.documents.size).toBe(0);
    releaseProjection();
    await update;

    expect(await ofMethod("notebookDocument/didChange")).toEqual([]);
    const close = (await ofMethod("notebookDocument/didClose"))[0].params;
    expect(close.cellTextDocuments).toEqual([{ uri: bridge.uriForCell("c1") }]);
    expect(session.documents.size).toBe(0);
  });

  it("does not close an unopened notebook or release a replacement bridge's cells", async () => {
    registerFakeAdapter({ capabilities: { notebookDocumentSync: RUFF_SYNC } });
    const prepare = ServerSession.prototype.prepareDocumentProjection;
    let releaseProjection;
    const projection = new Promise((resolve) => (releaseProjection = resolve));
    let preparing = false;
    const delayed = spyOn(ServerSession.prototype, "prepareDocumentProjection").and.callFake(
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
    expect(session.documents.size).toBe(0);
    delayed.and.callFake(prepare);
    const replacement = notebooks.open({ filePath: notebookPath, cells: [cell] });
    await replacement.attached;
    releaseProjection();
    await bridge.attached;

    expect(await ofMethod("notebookDocument/didClose")).toEqual([]);
    expect((await ofMethod("notebookDocument/didOpen")).length).toBe(1);
    expect(session.documents.size).toBe(1);
    expect(session.documents.get(C.uriKey(replacement.uriForCell("c1"))).notebook).toBe(
      [...notebooks.records][0],
    );
  });

  it("drops a failed initial projection and retries attachment cleanly", async () => {
    const adapter = registerFakeAdapter({ capabilities: { notebookDocumentSync: RUFF_SYNC } });
    const prepare = ServerSession.prototype.prepareDocumentProjection;
    const failing = spyOn(ServerSession.prototype, "prepareDocumentProjection").and.rejectWith(
      new Error("projection failed"),
    );
    const bridge = notebooks.open({
      filePath: notebookPath,
      cells: [{ id: "c1", kind: "code", editor: buildCellEditor("a\n") }],
    });

    await expectAsync(bridge.attached).toBeRejectedWithError("projection failed");
    const session = theSession();
    expect(session.documents.size).toBe(0);
    expect(notebooks.adaptersForNotebook(notebookPath)).toEqual([]);
    expect(await ofMethod("notebookDocument/didOpen")).toEqual([]);

    failing.and.callFake(prepare);
    await notebooks.reattachAll();
    expect(notebooks.adaptersForNotebook(notebookPath)).toEqual([adapter]);
    expect(session.documents.size).toBe(1);
    expect((await ofMethod("notebookDocument/didOpen")).length).toBe(1);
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
    expect(await ofMethod("notebookDocument/didSave")).toEqual([]);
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
    expect(saves[0].params.notebookDocument.uri).toBe(C.pathToUri(notebookPath));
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
    expect(close.cellTextDocuments).toEqual([{ uri: cellUri }]);
    expect(theSession().documents.size).toBe(0);
    expect(manager.sessionsForEditor(a)).toEqual([]);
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
    expect(manager.allSessions().length).toBe(1);
    expect(await ofMethod("notebookDocument/didOpen")).toEqual([]);
    expect(manager.sessionsForEditor(a)).toEqual([]);
  });

  it("skips untitled notebooks until they have a path", () => {
    expect(notebooks.open({ filePath: null, cells: [] })).toBeNull();
  });

  it("attaches when the cells arrive after an empty open", async () => {
    // A restored notebook's document registers before it loads, so the bridge
    // legitimately opens with no cells; the arrival must do the attaching.
    registerFakeAdapter({ capabilities: { notebookDocumentSync: RUFF_SYNC } });
    const bridge = notebooks.open({ filePath: notebookPath, cells: [] });
    await bridge.attached;
    expect(manager.allSessions().length).toBe(0);

    const a = buildCellEditor("import os\n");
    await bridge.updateCells([{ id: "c1", kind: "code", editor: a, scopeName: "text.plain" }]);

    const opens = await ofMethod("notebookDocument/didOpen");
    expect(opens.length).toBe(1);
    expect(opens[0].params.cellTextDocuments[0].text).toBe("import os\n");
    expect(manager.sessionsForEditor(a)).toEqual([theSession()]);
  });

  it("hands a late-built editor to the session's cell document", async () => {
    registerFakeAdapter({ capabilities: { notebookDocumentSync: RUFF_SYNC } });
    const a = buildCellEditor("a\n");
    const cellA = { id: "c1", kind: "code", editor: a, scopeName: "text.plain" };
    const cellB = { id: "c2", kind: "code", text: "b\n", scopeName: "text.plain" };
    const bridge = notebooks.open({ filePath: notebookPath, cells: [cellA, cellB] });
    await bridge.attached;
    const key = C.uriKey(bridge.uriForCell("c2"));
    expect(theSession().documents.get(key).editor).toBeNull();

    // etch built the cell's editor after the didOpen shipped the model text.
    const b = buildCellEditor("b\n");
    await bridge.updateCells([cellA, { ...cellB, editor: b }]);

    expect(theSession().documents.get(key).editor).toBe(b);
    // The arrival grounded the server's copy in the buffer.
    const changes = await ofMethod("notebookDocument/didChange");
    const grounding = changes.find((message) =>
      message.params.change.cells?.textContent?.some(
        (content) => content.document.uri === bridge.uriForCell("c2"),
      ),
    );
    expect(grounding).toBeDefined();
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
    expect(document.editor).toBe(editor);

    await bridge.updateCells([active, stored]);
    editor.destroy();
    expect(manager.workspaceDocuments.resolveUri(uri).editor).toBeNull();
    expect(document.editor).toBeNull();
    const diagnostic = {
      message: "stored cell",
      range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
    };
    expect(
      manager.publishDiagnostics(session, {
        uri,
        version: document.version,
        diagnostics: [diagnostic],
      }),
    ).toBeTrue();
    expect(manager.diagnosticsFor(session, uri)).toEqual([diagnostic]);

    const replacement = buildCellEditor(stored.text);
    await bridge.updateCells([active, { ...stored, editor: replacement }]);
    expect(document.editor).toBe(replacement);
  });

  it("clears an editor-less cell's routing entry when the cell goes", async () => {
    registerFakeAdapter({ capabilities: { notebookDocumentSync: RUFF_SYNC } });
    const a = buildCellEditor("a\n");
    const cellA = { id: "c1", kind: "code", editor: a, scopeName: "text.plain" };
    const cellB = { id: "c2", kind: "code", text: "b\n", scopeName: "text.plain" };
    const bridge = notebooks.open({ filePath: notebookPath, cells: [cellA, cellB] });
    await bridge.attached;
    const uri = bridge.uriForCell("c2");
    expect(manager.workspaceDocuments.resolveUri(uri)).toEqual(
      jasmine.objectContaining({ kind: "cell", editor: null, cellId: "c2" }),
    );

    await bridge.updateCells([cellA]);
    expect(manager.workspaceDocuments.resolveUri(uri)).toBeNull();
  });

  it("materializes a deferred cell for an edit at its existing server version", async () => {
    registerFakeAdapter({ capabilities: { notebookDocumentSync: RUFF_SYNC } });
    const first = buildCellEditor("a\n");
    const materialize = jasmine
      .createSpy("materialize cell")
      .and.callFake(() => buildCellEditor("b\n"));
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
    expect(document.editor).toBeNull();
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

    expect(result.applied).withContext(JSON.stringify(result)).toBe(true);
    expect(materialize).toHaveBeenCalledOnceWith("deferred");
    expect(document.editor.getText()).toBe("renamed\n");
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
    expect(manager.diagnosticsFor(session, uri).length).toBe(1);

    manager.publishDiagnostics(session, {
      uri,
      version: record.cellVersion("c1"),
      diagnostics: [diagnostic, diagnostic],
    });
    expect(manager.diagnosticsFor(session, uri).length).toBe(2);

    // A version that is neither counter is still stale and still dropped.
    manager.publishDiagnostics(session, { uri, version: 999, diagnostics: [] });
    expect(manager.diagnosticsFor(session, uri).length).toBe(2);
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
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(await ofMethod("textDocument/diagnostic")).toEqual([]);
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
    expect(notebooks.adaptersForNotebook(notebookPath)).toEqual([adapter]);

    // The server going away takes its diagnostics with it; a CLI route that
    // stood down for them has to get the notebook back.
    await manager.stopSession(theSession());
    expect(notebooks.adaptersForNotebook(notebookPath)).toEqual([]);
  });

  it("answers the stand-down question with the adapters serving the notebook", async () => {
    const adapter = registerFakeAdapter({
      capabilities: { notebookDocumentSync: RUFF_SYNC },
    });
    expect(notebooks.adaptersForNotebook(notebookPath)).toEqual([]);
    const a = buildCellEditor("a\n");
    const bridge = notebooks.open({
      filePath: notebookPath,
      cells: [{ id: "c1", kind: "code", editor: a, scopeName: "text.plain" }],
    });
    await bridge.attached;
    expect(notebooks.adaptersForNotebook(notebookPath)).toEqual([adapter]);
    bridge.dispose();
    expect(notebooks.adaptersForNotebook(notebookPath)).toEqual([]);
  });
});
