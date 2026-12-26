const { describe, it, mock, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { selectAdapters } = require("../../lib/adapter-selection");
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
};
const flush = async () => {
  for (let i = 0; i < 80; i++) await Promise.resolve();
};
describe("exclusive adapter selection", () => {
  it("keeps ungrouped peers and deterministically selects by preference, priority and ID", () => {
    const a = { id: "a", exclusiveGroup: "engine" },
      b = { id: "b", exclusiveGroup: "engine", selectionPriority: 1 },
      linter = { id: "lint" },
      other = { id: "other", exclusiveGroup: "other" };
    assert.deepEqual(selectAdapters([a, linter, b, other]), [linter, b, other]);
    assert.deepEqual(selectAdapters([a, linter, b, other], ["missing", "a", "b"]), [
      a,
      linter,
      other,
    ]);
    assert.deepEqual(
      selectAdapters([b, a].map((item) => ({ ...item, selectionPriority: 0 }))).map(
        (item) => item.id,
      ),
      ["a"],
    );
  });
});
describe("exclusive adapter controller lifecycle", () => {
  let manager, Session, root, editor, editors, starts;
  const makeAdapter = (id, priority = 0, selector) => ({
    id,
    displayName: id,
    grammarScopes: ["source.test"],
    exclusiveGroup: "engine",
    selectionPriority: priority,
    ...(selector ? { documentSelector: [{ scheme: "file", pattern: selector }] } : {}),
    resolveServer: mock.fn(
      (
        (value) => async () =>
          value
      )({ command: id }),
    ),
  });
  beforeEach(() => {
    const Manager = require("../../lib/language-server-manager");
    Session = require("../../lib/server-session");
    manager = new Manager();
    root = path.resolve("exclusive-adapter-project");
    editor = {
      getPath: () => path.join(root, "main.test"),
      getGrammar: () => ({ scopeName: "source.test" }),
    };
    editors = [editor];
    mock.method(lumine.workspace, "getTextEditors", () => editors);
    mock.method(lumine.workspace, "getTextEditorsForPath", (filePath) =>
      editors.filter((item) => item.getPath() === filePath),
    );
    const getPathsResult = [root];
    mock.method(lumine.project, "getPaths", () => getPathsResult);
    mock.method(manager, "reattachAll", async () => {});
    starts = mock.method(Session.prototype, "start", async function () {
      this.state = "running";
    });
    mock.method(Session.prototype, "stop", async function () {
      this.state = "stopped";
      this.processExited = true;
      manager.didExitProcess(this);
    });
  });
  afterEach(async () => {
    for (const session of manager.knownSessions()) {
      session.processExited = true;
      manager.didExitProcess(session);
    }
    await manager.deactivate();
    lumine.config.unset("ide.preferredServers");
  });
  it("validates group and finite priority fields", () => {
    assert.throws(() => manager.registerAdapter({ ...makeAdapter("bad"), exclusiveGroup: " " }), {
      message: /exclusiveGroup/,
    });
    assert.throws(
      () => manager.registerAdapter({ ...makeAdapter("bad"), selectionPriority: NaN }),
      { message: /selectionPriority/ },
    );
    assert.throws(() => manager.registerAdapter({ ...makeAdapter("bad"), prepareRequest: true }), {
      message: /prepareRequest/,
    });
    assert.throws(
      () =>
        manager.registerAdapter({
          ...makeAdapter("bad"),
          getDocumentationCodeBlockProjection: true,
        }),
      { message: /getDocumentationCodeBlockProjection/ },
    );
  });
  it("replaces the default, honors preference and falls back when the winner unregisters", async () => {
    const a = makeAdapter("a"),
      b = makeAdapter("b", 1);
    manager.registerAdapter(a);
    const first = await manager.ensureSession(a, root, { editor });
    manager.registerAdapter(b);
    const second = await manager.ensureSession(b, root, { editor });
    assert.equal(first.state, "stopped");
    assert.deepEqual(manager.adaptersForEditor(editor), [b]);
    assert.equal(await manager.ensureSession(a, root, { editor }), null);
    lumine.config.set("ide.preferredServers", ["a"]);
    manager.adapterSelectionChanged();
    const third = await manager.ensureSession(a, root, { editor });
    assert.equal(second.state, "stopped");
    assert.equal(third.adapter, a);
    await manager.unregisterAdapter(a);
    assert.deepEqual(manager.adaptersForEditor(editor), [b]);
    assert.equal((await manager.ensureSession(b, root, { editor })).adapter, b);
  });
  it("waits for physical exit after a failed stop before resolving or starting the winner", async () => {
    const a = makeAdapter("a"),
      b = makeAdapter("b", 1);
    manager.registerAdapter(a);
    const old = await manager.ensureSession(a, root, { editor }),
      stopping = deferred();
    old.process = { exitCode: null, signalCode: null };
    old.processExited = false;
    old.stop = () => stopping.promise;
    mock.method(console, "error", () => {});
    manager.registerAdapter(b);
    const replacing = manager.ensureSession(b, root, { editor });
    await flush();
    assert.equal(b.resolveServer.mock.callCount(), 0);
    assert.equal(starts.mock.callCount(), 1);
    old.state = "stopped";
    stopping.reject(new Error("The old child survived shutdown"));
    await flush();
    assert.equal(b.resolveServer.mock.callCount(), 0);
    old.processExited = true;
    manager.didExitProcess(old);
    assert.equal((await replacing).adapter, b);
    assert.equal(starts.mock.callCount(), 2);
  });
  it("cancels a superseded pending resolver without publishing or spawning it", async () => {
    const resolution = deferred(),
      a = makeAdapter("a"),
      b = makeAdapter("b", 1);
    a.resolveServer.mock.mockImplementation(() => resolution.promise);
    manager.registerAdapter(a);
    const first = manager.ensureSession(a, root, { editor });
    await flush();
    assert.notEqual(a.resolveServer.mock.callCount(), 0);
    manager.registerAdapter(b);
    const replacement = await manager.ensureSession(b, root, { editor });
    resolution.resolve({ command: "obsolete" });
    assert.equal(await first, null);
    assert.equal(replacement.adapter, b);
    assert.equal(starts.mock.callCount(), 1);
    assert.deepEqual(manager.allSessions(), [replacement]);
  });
  it("retains same-group servers for disjoint selectors and independent ungrouped peers", async () => {
    const a = makeAdapter("a", 0, "**/*.a"),
      b = makeAdapter("b", 1, "**/*.b"),
      linter = { ...makeAdapter("lint"), exclusiveGroup: undefined };
    const first = { ...editor, getPath: () => path.join(root, "main.a") },
      second = { ...editor, getPath: () => path.join(root, "main.b") };
    editors = [first, second];
    for (const adapter of [a, b, linter]) manager.registerAdapter(adapter);
    const one = await manager.ensureSession(a, root, { editor: first }),
      two = await manager.ensureSession(b, root, { editor: second });
    assert.equal(one.state, "running");
    assert.equal(two.state, "running");
    assert.deepEqual(manager.adaptersForEditor(first), [a, linter]);
    assert.deepEqual(manager.adaptersForEditor(second), [b, linter]);
    manager.adapterSelectionChanged();
    assert.deepEqual(manager.allSessions(), [one, two]);
  });
  it("does not quarantine a different project route behind a retired child", async () => {
    const a = makeAdapter("a"),
      b = makeAdapter("b", 1);
    manager.registerAdapter(a);
    const old = await manager.ensureSession(a, root, { editor });
    old.process = { exitCode: null, signalCode: null };
    old.processExited = false;
    old.stop = async () => {
      old.state = "stopped";
    };
    manager.registerAdapter(b);
    const otherRoot = path.resolve("exclusive-other-project"),
      otherEditor = { ...editor, getPath: () => path.join(otherRoot, "main.test") };
    editors = [editor, otherEditor];
    const result = [root, otherRoot];
    lumine.project.getPaths.mock.mockImplementation(() => result);
    assert.equal((await manager.ensureSession(b, otherRoot, { editor: otherEditor })).adapter, b);
    assert.equal(old.processExited, false);
  });
  it("detaches only a losing overlapping document and clears its diagnostics on a retained controller", async () => {
    const a = makeAdapter("a", 0, "**/*.{a,shared}"),
      b = makeAdapter("b", 1, "**/*.{b,shared}");
    const onlyA = { ...editor, getPath: () => path.join(root, "main.a") },
      shared = { ...editor, getPath: () => path.join(root, "main.shared") };
    editors = [onlyA, shared];
    manager.registerAdapter(a);
    const session = await manager.ensureSession(a, root, { editor: onlyA }),
      uri = pathToFileURL(shared.getPath()).href;
    session.documents.set(uri, { uri, editor: shared });
    session.detachEditor = mock.fn((editor) => {
      for (const [key, doc] of session.documents)
        if (doc.editor === editor) session.documents.delete(key);
    });
    manager.publishDiagnostics(session, { uri, diagnostics: [{ message: "old engine" }] }, true);
    const reports = [],
      subscription = manager.onDidPublishDiagnostics((report) => reports.push(report));
    manager.registerAdapter(b);
    assert.equal(session.state, "running");
    assert.ok(
      session.detachEditor.mock.calls.some((call) => isDeepStrictEqual(call.arguments, [shared])),
    );
    assert.deepEqual(manager.diagnosticsFor(session, uri), []);
    assert.equal(
      reports.some((report) => report.uri === uri && report.diagnostics.length === 0),
      true,
    );
    assert.equal(
      manager.publishDiagnostics(
        session,
        { uri, diagnostics: [{ message: "late old engine" }] },
        true,
      ),
      false,
    );
    assert.deepEqual(manager.adaptersForEditor(onlyA), [a]);
    assert.deepEqual(manager.adaptersForEditor(shared), [b]);
    subscription.dispose();
  });
});
