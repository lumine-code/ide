const { describe, beforeEach, mock, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { CompositeDisposable, Emitter, TextBuffer } = require("lumine");
const ProjectDiagnostics = require("../../lib/diagnostics/project-diagnostics");
const DocumentMap = require("../../lib/documents/document-map");
const C = require("../../lib/protocol/converters");

describe("manual project diagnostics", () => {
  let manager,
    emitter,
    delegate,
    coordinator,
    session,
    editor,
    reports,
    enabled,
    filePath,
    uri,
    grammar;
  const message = (file, cell) => ({
    severity: "warning",
    excerpt: "Unused name",
    location: {
      file,
      position: [
        [0, 0],
        [0, 1],
      ],
      ...(cell == null ? {} : { cell }),
    },
  });
  const publish = async (diagnostics = [], version = 1) => {
    const entry = { session, uri, diagnostics, version };
    reports.set(C.uriKey(uri), entry);
    emitter.emit("diagnostics", entry);
    await Promise.resolve();
  };

  beforeEach(() => {
    filePath = path.resolve("scan-project", "main.py");
    uri = C.pathToUri(filePath);
    emitter = new Emitter();
    grammar = { scopeName: "source.python" };
    editor = {
      getPath: () => filePath,
      getGrammar: () => grammar,
      isDestroyed: () => false,
    };
    const adapter = { id: "ide-scan" };
    session = {
      adapter,
      state: "running",
      documents: new Map([[C.uriKey(uri), { editor, version: 1 }]]),
    };
    reports = new Map();
    enabled = true;
    manager = {
      adapters: new Map([[adapter.id, adapter]]),
      diagnostics: new Map([[session, reports]]),
      featureEnabled: () => enabled,
      resolveUri: (value) => ({ kind: "file", path: C.uriToPath(value) }),
      onDidPublishDiagnostics: (fn) => emitter.on("diagnostics", fn),
      onDidChangeSession: (fn) => emitter.on("session", fn),
      onDidChangeFeatures: (fn) => emitter.on("features", fn),
      onDidChangeAdapters: (fn) => emitter.on("adapters", fn),
      onDidChangeCapabilities: (fn) => emitter.on("capabilities", fn),
      onDidChangeNotebook: (fn) => emitter.on("notebook", fn),
    };
    mock.method(lumine.workspace, "observeTextEditorBuffers", (fn) => {
      const buffer = {
        onDidChangePath: (callback) => emitter.on("editor-path", callback),
        onDidChangeLanguageMode: (callback) => emitter.on("editor-grammar", callback),
      };
      const registration = fn(buffer, () => editor);
      return new CompositeDisposable(
        registration,
        emitter.on("editor-destroyed", () => registration.dispose()),
      );
    });
    delegate = { setAllMessages: mock.fn() };
    coordinator = new ProjectDiagnostics(manager, "ide-scan", delegate);
  });

  afterEach(() => {
    coordinator.dispose();
    emitter.dispose();
  });

  it("keeps open-file findings until the server actually publishes", () => {
    const findings = [message(filePath)];
    coordinator.setAllMessages(findings, { showProjectView: true });
    globalThis.assertCalledWith(delegate.setAllMessages, findings, { showProjectView: true });
  });

  it("withdraws cached scan results for None and restores them when its grammar returns", async () => {
    const findings = [message(filePath)];
    coordinator.setAllMessages(findings);
    const previous = grammar;
    grammar = lumine.grammars.nullGrammar;
    emitter.emit("editor-grammar");
    await Promise.resolve();
    assert.deepEqual(delegate.setAllMessages.mock.calls.at(-1).arguments[0], []);
    grammar = previous;
    emitter.emit("editor-grammar");
    await Promise.resolve();
    assert.deepEqual(delegate.setAllMessages.mock.calls.at(-1).arguments[0], findings);
  });

  it("yields only the reported document, including a clean server result", async () => {
    const other = message(path.resolve("scan-project", "closed.py"));
    coordinator.setAllMessages([message(filePath), other]);
    const getGrammar = mock.method(editor, "getGrammar");
    await publish();
    assert.equal(getGrammar.mock.callCount(), 0);
    assert.deepEqual(delegate.setAllMessages.mock.calls.at(-1).arguments, [[other], undefined]);
  });

  it("does not revisit or republish a scan when live reports leave coverage unchanged", async () => {
    const closed = message(path.resolve("scan-project", "closed.py"));
    const findings = [message(filePath), closed, message(filePath)];
    coordinator.setAllMessages(findings);
    await publish();
    assert.deepEqual(delegate.setAllMessages.mock.calls.at(-1).arguments[0], [closed]);
    delegate.setAllMessages.mock.resetCalls();
    const readKey = mock.method(coordinator, "messageKey");
    await publish([{ message: "new report" }]);
    await publish([]);
    emitter.emit("features", { adapter: session.adapter });
    await Promise.resolve();
    assert.equal(delegate.setAllMessages.mock.callCount(), 0);
    assert.equal(readKey.mock.callCount(), 0);

    coordinator.setAllMessages(findings, { showProjectView: true });
    assert.equal(delegate.setAllMessages.mock.callCount(), 1);
    globalThis.assertCalledWith(delegate.setAllMessages, [closed], { showProjectView: true });
    await publish([], 0);
    assert.deepEqual(delegate.setAllMessages.mock.calls.at(-1).arguments, [findings, undefined]);
  });

  it("does not replace the scan when only a file without findings gets coverage", async () => {
    const closed = message(path.resolve("scan-project", "closed.py"));
    coordinator.setAllMessages([closed]);
    await publish();
    assert.equal(delegate.setAllMessages.mock.callCount(), 1);
    coordinator.setAllMessages([]);
    await publish();
    assert.equal(delegate.setAllMessages.mock.callCount(), 2);
    assert.deepEqual(delegate.setAllMessages.mock.calls.at(-1).arguments, [[], undefined]);
  });

  it("uses open document keys for a large workspace report and honors server aliases", async () => {
    for (let index = 0; index < 1000; index++) {
      const closed = C.pathToUri(path.resolve("scan-project", index + ".py"));
      reports.set(C.uriKey(closed), { session, uri: closed, diagnostics: [] });
    }
    session.documents = new DocumentMap(true, session.documents);
    coordinator.setAllMessages([message(filePath)]);
    const get = mock.method(session.documents, "get");
    await publish();
    assert.equal(get.mock.callCount(), 1);
    assert.deepEqual(delegate.setAllMessages.mock.calls.at(-1).arguments[0], []);

    session.documents = new DocumentMap(false, session.documents);
    reports.delete(C.uriKey(uri));
    filePath = path.resolve("scan-project", "MAIN.py");
    uri = C.pathToUri(filePath);
    coordinator.setAllMessages([message(filePath)]);
    await publish();
    assert.deepEqual(delegate.setAllMessages.mock.calls.at(-1).arguments[0], []);
  });

  it("keeps a report authoritative while an attached split survives its original editor", async () => {
    const findings = [message(filePath)];
    const original = editor;
    const split = { ...original };
    session.documents.get(C.uriKey(uri)).editors = new Map([[original], [split]]);
    await publish();
    original.isDestroyed = () => true;
    editor = split;
    manager.editorForDiagnosticUri = mock.fn(() => split);
    coordinator.setAllMessages(findings);
    assert.deepEqual(globalThis.callArgs(manager.editorForDiagnosticUri), [[session, uri]]);
    assert.deepEqual(delegate.setAllMessages.mock.calls.at(-1).arguments[0], []);
  });

  it("uses already published reports when a scan finishes later", async () => {
    await publish();
    coordinator.setAllMessages([message(filePath)]);
    assert.deepEqual(delegate.setAllMessages.mock.calls.at(-1).arguments[0], []);
  });

  it("does not yield to a malformed report", () => {
    reports.set(C.uriKey(uri), { session, uri, version: 1 });
    const findings = [message(filePath)];
    coordinator.setAllMessages(findings);
    assert.deepEqual(delegate.setAllMessages.mock.calls.at(-1).arguments[0], findings);
  });

  it("matches Windows path casing when the server spells a path differently", async (t) => {
    if (process.platform !== "win32") return t.skip("Requires Windows");
    await publish();
    coordinator.setAllMessages([message(filePath.toUpperCase())]);
    assert.deepEqual(delegate.setAllMessages.mock.calls.at(-1).arguments[0], []);
  });

  it("restores the complete scan when diagnostics are disabled", async () => {
    const findings = [message(filePath)];
    coordinator.setAllMessages(findings, { showProjectView: true });
    await publish();
    enabled = false;
    emitter.emit("features", { adapter: session.adapter });
    await Promise.resolve();
    assert.deepEqual(delegate.setAllMessages.mock.calls.at(-1).arguments, [findings, undefined]);
    enabled = true;
    emitter.emit("features", { adapter: session.adapter });
    await Promise.resolve();
    assert.deepEqual(delegate.setAllMessages.mock.calls.at(-1).arguments[0], []);
  });

  it("restores findings when the server fails or loses its registration", async () => {
    const findings = [message(filePath)];
    coordinator.setAllMessages(findings);
    await publish();
    session.state = "failed";
    emitter.emit("session", { session });
    await Promise.resolve();
    assert.deepEqual(delegate.setAllMessages.mock.calls.at(-1).arguments[0], findings);
    session.state = "running";
    manager.adapters.delete(session.adapter.id);
    emitter.emit("adapters", { adapter: session.adapter });
    await Promise.resolve();
    assert.deepEqual(delegate.setAllMessages.mock.calls.at(-1).arguments[0], findings);
  });

  it("does not yield to another adapter or an older document version", async () => {
    const findings = [message(filePath)];
    coordinator.setAllMessages(findings);
    await publish([], 0);
    assert.deepEqual(delegate.setAllMessages.mock.calls.at(-1).arguments[0], findings);
    session.adapter = { id: "ide-other" };
    await publish();
    coordinator.setAllMessages(findings);
    assert.deepEqual(delegate.setAllMessages.mock.calls.at(-1).arguments[0], findings);
  });

  it("restores findings after a document closes without reopening the project panel", async () => {
    const findings = [message(filePath)];
    coordinator.setAllMessages(findings, { showProjectView: true });
    await publish();
    emitter.emit("editor-destroyed");
    session.documents.clear();
    await Promise.resolve();
    assert.deepEqual(delegate.setAllMessages.mock.calls.at(-1).arguments, [findings, undefined]);
  });

  it("yields notebook cells individually while keeping cells the server has not analyzed", async () => {
    filePath = path.resolve("scan-project", "book.ipynb");
    manager.resolveUri = () => ({ kind: "cell", notebookPath: filePath, cellIndex: 2 });
    const first = message(filePath, 1);
    const third = message(filePath, 3);
    coordinator.setAllMessages([first, third]);
    await publish();
    assert.deepEqual(delegate.setAllMessages.mock.calls.at(-1).arguments[0], [first]);
    manager.resolveUri = () => ({ kind: "cell", notebookPath: filePath, cellIndex: 0 });
    await publish();
    assert.deepEqual(delegate.setAllMessages.mock.calls.at(-1).arguments[0], [third]);
    await publish();
    assert.equal(delegate.setAllMessages.mock.callCount(), 3);
  });

  const notebook = (cells) => {
    filePath = path.resolve("scan-project", "book.ipynb");
    const record = { filePath, cells, cellText: (cell) => cell.text };
    manager.notebookDocuments = { records: new Set([record]) };
    return record;
  };
  const notebookSource = (cells) =>
    JSON.stringify({
      cells: cells.map((cell) => ({
        id: cell.id,
        cell_type: cell.kind === "code" ? "code" : "markdown",
        source: [cell.text],
      })),
    });

  it("rejects saved notebook findings when the open notebook already differs", () => {
    const cells = [{ id: "code-a", kind: "code", text: "missing_name" }];
    const record = notebook(cells);
    const snapshot = notebookSource(cells);
    record.cells = [{ id: "markdown", kind: "markup", text: "heading" }, ...cells];
    coordinator.setAllMessages([message(filePath, 1)], undefined, new Map([[filePath, snapshot]]));
    assert.deepEqual(delegate.setAllMessages.mock.calls.at(-1).arguments[0], []);
  });

  it("rechecks a saved notebook when it opens without revisiting closed snapshots on every report", async () => {
    const file = path.resolve("scan-project", "closed.ipynb");
    const cells = [{ id: "one", kind: "code", text: "saved" }];
    const check = mock.method(coordinator, "notebookSnapshotCurrent");
    coordinator.setAllMessages(
      [message(file, 1)],
      undefined,
      new Map([[file, notebookSource(cells)]]),
    );
    assert.equal(check.mock.callCount(), 1);
    await publish();
    assert.equal(check.mock.callCount(), 1);
    const record = { filePath: file, cells: [{ ...cells[0], text: "modified" }] };
    manager.notebookDocuments = { records: new Set([record]) };
    await publish();
    assert.deepEqual(delegate.setAllMessages.mock.calls.at(-1).arguments, [[], undefined]);
    assert.deepEqual(coordinator.getMessages(), []);
  });

  it("invalidates notebook findings on reorder without needing a live server", async () => {
    const cells = [
      { id: "code-a", kind: "code", text: "missing_name" },
      { id: "markdown", kind: "markup", text: "heading" },
    ];
    const record = notebook(cells);
    coordinator.setAllMessages(
      [message(filePath, 1)],
      undefined,
      new Map([[filePath, notebookSource(cells)]]),
    );
    assert.equal(delegate.setAllMessages.mock.calls.at(-1).arguments[0].length, 1);
    record.cells = cells.toReversed();
    emitter.emit("notebook", { record });
    // A service edge can disappear in this turn, before the UI refresh runs.
    assert.deepEqual(coordinator.getMessages(), []);
    await Promise.resolve();
    assert.deepEqual(delegate.setAllMessages.mock.calls.at(-1).arguments[0], []);
    manager.notebookDocuments.records.clear();
    enabled = false;
    emitter.emit("features", { adapter: session.adapter });
    await Promise.resolve();
    assert.deepEqual(delegate.setAllMessages.mock.calls.at(-1).arguments[0], []);
  });

  it("invalidates notebook findings after an unsaved cell edit", async () => {
    const cells = [{ id: "code-a", kind: "code", text: "missing_name" }];
    const record = notebook(cells);
    coordinator.setAllMessages(
      [message(filePath, 1)],
      undefined,
      new Map([[filePath, notebookSource(cells)]]),
    );
    record.cells[0].text = "fixed_name";
    emitter.emit("notebook", { record });
    await Promise.resolve();
    assert.deepEqual(delegate.setAllMessages.mock.calls.at(-1).arguments[0], []);
  });

  it("returns valid full scan findings even while the live server owns their display", async () => {
    const findings = [message(filePath)];
    coordinator.setAllMessages(findings);
    await publish();
    assert.deepEqual(delegate.setAllMessages.mock.calls.at(-1).arguments[0], []);
    assert.deepEqual(coordinator.getMessages(), findings);
  });

  it("coalesces notebook edits without reading sources from unrelated notebooks", async () => {
    const records = ["one", "two", "three"].map((name) => ({
      filePath: path.resolve("scan-project", name + ".ipynb"),
      cells: [{ id: "code", kind: "code", text: "original" }],
      cellSource: mock.fn((cell) => cell.text),
    }));
    manager.notebookDocuments = { records: new Set(records) };
    const [first, second, unrelated] = records;
    const remaining = [message(unrelated.filePath, 1), message(filePath)];
    coordinator.setAllMessages([
      message(first.filePath, 1),
      remaining[0],
      message(second.filePath, 1),
      remaining[1],
    ]);
    unrelated.cellSource.mock.resetCalls();
    delegate.setAllMessages.mock.resetCalls();
    first.cells[0].text = "edited";
    emitter.emit("notebook", { record: first });
    emitter.emit("notebook", { record: second });
    // The source can change between the event and the deferred publication.
    second.cells[0].text = "changed";
    await Promise.resolve();
    assert.equal(unrelated.cellSource.mock.callCount(), 0);
    assert.equal(delegate.setAllMessages.mock.callCount(), 1);
    assert.deepEqual(delegate.setAllMessages.mock.calls[0].arguments[0], remaining);
  });

  for (const order of ["before", "after"]) {
    it(`rechecks the full scan when a feature change arrives ${order} a notebook event`, async () => {
      const first = notebook([{ id: "a", kind: "code", text: "one" }]);
      const second = {
        filePath: path.resolve("scan-project", "other.ipynb"),
        cells: [{ id: "b", kind: "code", text: "two" }],
      };
      manager.notebookDocuments.records.add(second);
      const retained = message(first.filePath, 1);
      coordinator.setAllMessages([retained, message(second.filePath, 1)]);
      const refresh = () => emitter.emit("features", { adapter: session.adapter });
      if (order === "before") refresh();
      emitter.emit("notebook", { record: first });
      if (order === "after") refresh();
      second.cells[0].text = "edited";
      await Promise.resolve();
      assert.deepEqual(delegate.setAllMessages.mock.calls.at(-1).arguments[0], [retained]);
    });
  }

  it("tracks immutable giant cell sources without legacy strings or JSON signatures", () => {
    let source = TextBuffer.createTextSnapshot("x".repeat(65536));
    for (let i = 0; i < 14; i++) source = source.replace(source.length, source.length, source);
    const cell = {
      id: "large",
      kind: "code",
      textSource: source,
      get text() {
        throw new Error("Legacy cell text");
      },
    };
    const record = notebook([cell]);
    mock.method(record, "cellText", () => {
      throw new Error("Full cell materialization");
    });
    const findings = [message(filePath, 1)];
    coordinator.setAllMessages(findings);
    cell.textSource = source.replace(0, 1, "x");
    assert.deepEqual(coordinator.getMessages(), findings);
    cell.textSource = source.replace(0, 1, "y");
    assert.deepEqual(coordinator.getMessages(), []);
    assert.equal(record.cellText.mock.callCount(), 0);
    assert.equal(coordinator.notebookRecords.size, 0);
  });

  it("invalidates a small saved cell after its mounted buffer grows beyond string limits", () => {
    const cellBuffer = new TextBuffer("small");
    let source = TextBuffer.createTextSnapshot("x".repeat(65536));
    for (let i = 0; i < 14; i++) source = source.replace(source.length, source.length, source);
    const cellEditor = {
      getBuffer: () => cellBuffer,
      getGrammar: () => grammar,
      getText: mock.fn(() => {
        throw new Error("Whole mounted cell");
      }),
    };
    const cells = [{ id: "mounted", kind: "code", editor: cellEditor, text: "obsolete" }];
    const record = notebook(cells);
    mock.method(record, "cellText", () => {
      throw new Error("Legacy cell getter");
    });
    const saved = notebookSource([{ id: "mounted", kind: "code", text: "small" }]);
    try {
      coordinator.setAllMessages([message(filePath, 1)], undefined, new Map([[filePath, saved]]));
      assert.equal(coordinator.getMessages().length, 1);
      cellBuffer.setTextInRange(cellBuffer.getRange(), source);
      assert.deepEqual(coordinator.getMessages(), []);
      assert.equal(cellEditor.getText.mock.callCount(), 0);
      assert.equal(record.cellText.mock.callCount(), 0);
      assert.equal(coordinator.parsedNotebookSnapshots.size, 0);
    } finally {
      cellBuffer.destroy();
    }
  });

  it("parses each saved JSON once and compares array sources without joining them", () => {
    const text = "a\r\n😀";
    notebook([
      { id: "a", kind: "code", textSource: TextBuffer.createTextSnapshot(text) },
      { id: "empty", kind: "markup", text: "" },
    ]);
    const saved = JSON.stringify({
      cells: [
        { id: "a", cell_type: "code", source: ["a\r", "\n", "\ud83d", "\ude00"] },
        { id: "empty", cell_type: "markdown", source: [] },
      ],
    });
    const parsed = JSON.parse(saved);
    parsed.cells[0].source.join = () => {
      throw new Error("Never join complete saved cells");
    };
    const parse = JSON.parse;
    let calls = 0;
    mock.method(JSON, "parse", (value, ...args) => {
      if (value === saved) {
        calls++;
        return parsed;
      }
      return parse(value, ...args);
    });
    const findings = [message(filePath, 1)];
    coordinator.setAllMessages(findings, undefined, new Map([[filePath, saved]]));
    assert.deepEqual(coordinator.getMessages(), findings);
    assert.deepEqual(coordinator.getMessages(), findings);
    assert.equal(calls, 1);
  });

  it("keeps identity, kind, order and count in source-backed freshness checks", () => {
    const source = TextBuffer.createTextSnapshot("same");
    const original = [
      { id: "a", kind: "code", textSource: source },
      { id: "b", kind: "markup", textSource: source },
    ];
    const record = notebook(original);
    for (const changed of [
      [...original, { id: "c", kind: "code", textSource: source }],
      original.toReversed(),
      [{ ...original[0], id: "other" }, original[1]],
      [{ ...original[0], kind: "markup" }, original[1]],
    ]) {
      record.cells = original;
      coordinator.setAllMessages([message(filePath, 1)]);
      record.cells = changed;
      assert.deepEqual(coordinator.getMessages(), []);
    }
  });

  it("does not stringify changed opaque sources beyond their legacy comparison budget", () => {
    const toString = mock.fn(() => {
      throw new Error("Opaque huge source");
    });
    const cell = {
      id: "opaque",
      kind: "code",
      textSource: Object.freeze({ length: 1024 * 1024 * 1024, toString }),
    };
    notebook([cell]);
    const findings = [message(filePath, 1)];
    coordinator.setAllMessages(findings);
    assert.deepEqual(coordinator.getMessages(), findings);
    cell.textSource = Object.freeze({ length: 1024 * 1024 * 1024, toString });
    assert.deepEqual(coordinator.getMessages(), []);
    assert.equal(toString.mock.callCount(), 0);
  });

  it("releases cached roots when a notebook record disappears", () => {
    const record = notebook([
      { id: "a", kind: "code", textSource: TextBuffer.createTextSnapshot("same") },
    ]);
    const findings = [message(filePath, 1)];
    coordinator.setAllMessages(findings);
    assert.equal(coordinator.notebookRecords.has(record), true);
    manager.notebookDocuments.records.clear();
    emitter.emit("notebook", { record: { filePath: path.resolve("new.ipynb") } });
    assert.equal(coordinator.notebookRecords.size, 0);
    assert.deepEqual(coordinator.getMessages(), findings);
  });

  it("leaves the caller's delegate alive and cancels queued refreshes on disposal", async () => {
    coordinator.setAllMessages([message(filePath)]);
    emitter.emit("features", { adapter: session.adapter });
    coordinator.dispose();
    delegate.setAllMessages.mock.resetCalls();
    await Promise.resolve();
    assert.equal(delegate.setAllMessages.mock.callCount(), 0);
  });
});
