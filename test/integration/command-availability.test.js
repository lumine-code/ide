const { describe, beforeEach, it, mock } = require("node:test");
const assert = require("node:assert/strict");
describe("IDE session command availability", () => {
  beforeEach(async () => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;
  });

  it("does not initialize a cold routing graph for presentation", async () => {
    const Manager = require("../../lib/language-server-manager");
    const manager = new Manager();
    const editor = lumine.workspace.buildTextEditor();
    const read = mock.method(manager, "sessionsForEditor", () => {
      throw new Error("active routing");
    });
    try {
      assert.deepEqual(manager.peekSessionsForEditor(editor), []);
      assert.equal(manager._workspaceDocuments, null);
      assert.equal(read.mock.callCount(), 0);
    } finally {
      editor.destroy();
      await manager.deactivate();
    }
  });
  it("reads matching existing routes without starting or attaching a server", async () => {
    const Manager = require("../../lib/language-server-manager");
    const manager = new Manager();
    const editor = lumine.workspace.buildTextEditor();
    const root = manager.rootForPath(null, {});
    const documents = { bindingFor: () => null, isDetached: () => false, dispose() {} };
    manager.workspaceDocuments = documents;
    const adapter = { id: "cached-route", grammarScopes: [editor.getGrammar().scopeName] };
    const session = { adapter, documents: new Map() };
    manager.adapters.set(adapter.id, adapter);
    manager.controllerRoutes.set(
      adapter,
      new Map([[manager.scopeKey(adapter, root), { session }]]),
    );
    const ensure = mock.method(manager, "ensureSession", () => {
      throw new Error("start server");
    });
    try {
      assert.deepEqual(manager.peekSessionsForEditor(editor), [session]);
      adapter.grammarScopes = [];
      assert.deepEqual(manager.peekSessionsForEditor(editor), []);
      assert.equal(ensure.mock.callCount(), 0);
    } finally {
      editor.destroy();
      manager.adapters.clear();
      await manager.deactivate();
    }
  });
});
