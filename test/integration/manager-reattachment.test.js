const { describe, it, mock } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const path = require("node:path");
const LanguageServerManager = require("../../lib/language-server-manager");

describe("LanguageServerManager ordinary reattachment", () => {
  const file = (name) => ({ getPath: () => path.resolve(name) });

  it("bounds independent work, keeps same-file order and attaches notebooks last", async () => {
    const manager = Object.create(LanguageServerManager.prototype);
    const first = file("shared.js");
    const duplicate = file("shared.js");
    const independent = Array.from({ length: 10 }, (_, index) => file(`document-${index}.js`));
    const editors = [first, duplicate, ...independent];
    const gates = new Map(editors.map((editor) => [editor, Promise.withResolvers()]));
    let active = 0;
    let peak = 0;
    mock.method(lumine.workspace, "getTextEditors", () => editors);
    manager.attachEditor = mock.fn(async (editor) => {
      peak = Math.max(peak, ++active);
      await gates.get(editor).promise;
      active--;
    });
    manager.notebookDocuments = { reattachAll: mock.fn() };

    const pending = manager.reattachAll();
    await globalThis.flushMicrotasks(50);
    assert.equal(manager.attachEditor.mock.callCount(), 8);
    assert.ok(
      !manager.attachEditor.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, [duplicate]),
      ),
    );
    assert.equal(manager.notebookDocuments.reattachAll.mock.callCount(), 0);

    gates.get(first).resolve();
    await globalThis.flushMicrotasks(50);
    globalThis.assertCalledWith(manager.attachEditor, duplicate);
    for (const gate of gates.values()) gate.resolve();
    await pending;

    assert.equal(peak, 8);
    assert.equal(manager.attachEditor.mock.callCount(), editors.length);
    assert.equal(manager.notebookDocuments.reattachAll.mock.callCount(), 1);
  });

  it("shares the launch budget and sweeps again for requests made during a pass", async () => {
    const manager = Object.create(LanguageServerManager.prototype);
    const first = file("first.js");
    const later = file("later.js");
    const gate = Promise.withResolvers();
    const getTextEditorsResult = [first];
    const editors = mock.method(lumine.workspace, "getTextEditors", () => getTextEditorsResult);
    const events = [];
    manager.attachEditor = async (editor) => {
      events.push(editor);
      await gate.promise;
    };
    manager.notebookDocuments = { reattachAll: () => events.push("notebooks") };

    const pending = manager.reattachAll();
    assert.equal(manager.reattachAll(), pending);
    await globalThis.flushMicrotasks(50);
    assert.deepEqual(events, [first]);
    const result = [first, later];
    editors.mock.mockImplementation(() => result);
    assert.equal(manager.reattachAll(), pending);
    gate.resolve();
    await pending;

    assert.deepEqual(events, [first, "notebooks", first, later, "notebooks"]);
  });

  for (const reason of ["failure", "retirement"]) {
    it(`drains started attachments without claiming more work after ${reason}`, async () => {
      const manager = Object.create(LanguageServerManager.prototype);
      const editors = Array.from({ length: 10 }, (_, index) => file(`document-${index}.js`));
      const gates = new Map(editors.map((editor) => [editor, Promise.withResolvers()]));
      mock.method(lumine.workspace, "getTextEditors", () => editors);
      manager.attachEditor = mock.fn((editor) => gates.get(editor).promise);
      manager.notebookDocuments = { reattachAll: mock.fn() };
      const failure = new Error("attachment failed");
      const settled = mock.fn();

      const pending = manager.reattachAll().then(settled, settled);
      await globalThis.flushMicrotasks(50);
      if (reason === "failure") gates.get(editors[0]).reject(failure);
      else manager.tearingDown = true;
      await globalThis.flushMicrotasks(50);
      assert.equal(settled.mock.callCount(), 0);
      for (const gate of gates.values()) gate.resolve();
      await pending;

      assert.equal(manager.attachEditor.mock.callCount(), 8);
      assert.equal(manager.notebookDocuments.reattachAll.mock.callCount(), 0);
      assert.deepEqual(globalThis.callArgs(settled), [
        [reason === "failure" ? failure : undefined],
      ]);
    });
  }
});

describe("LanguageServerManager watcher recovery", () => {
  it("restarts only affected sessions once per recovery generation", () => {
    const firstRoot = path.resolve("watch-recovery-first");
    const secondRoot = path.resolve("watch-recovery-second");
    const first = { adapter: { sessionScope: "root" }, folders: new Set([firstRoot]) };
    const second = { adapter: { sessionScope: "root" }, folders: new Set([secondRoot]) };
    const workspace = { adapter: { sessionScope: "workspace" } };
    const controllers = new Map([first, second, workspace].map((session) => [session, {}]));
    const manager = Object.create(LanguageServerManager.prototype);
    manager.allSessions = () => [first, second, workspace];
    manager.controllerForSession = (session) => controllers.get(session);
    manager.invalidateDiagnosticScopes = mock.fn();
    manager.restart = mock.fn(async () => {});
    const getPathsResult = [firstRoot, secondRoot];
    mock.method(lumine.project, "getPaths", () => getPathsResult);
    manager.recoverFileWatching({ rootPaths: [firstRoot], generation: 1 });
    manager.recoverFileWatching({ rootPaths: [firstRoot], generation: 1 });
    assert.deepEqual(globalThis.callArgs(manager.restart), [[first], [workspace]]);
    manager.recoverFileWatching({ rootPaths: [secondRoot], generation: 1 });
    assert.deepEqual(globalThis.callArgs(manager.restart), [[first], [workspace], [second]]);
    manager.recoverFileWatching({ rootPaths: [firstRoot], generation: 2 });
    assert.equal(manager.restart.mock.callCount(), 5);
  });
});
