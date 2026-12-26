const { test } = require("node:test");
const assert = require("node:assert/strict");
const LanguageServerManager = require("../../lib/language-server-manager");

async function fixture(t) {
  const manager = new LanguageServerManager();
  const grammar = await lumine.packages.activatePackage("language-text");
  await grammar.resourceLoadPromise;
  const editor = await lumine.workspace.open();
  editor.setGrammar(lumine.grammars.grammarForScopeName("text.plain"));
  t.after(async () => {
    editor.destroy();
    await manager.deactivate();
  });
  const ready = Promise.withResolvers();
  const initialize = t.mock.fn(() => ready.promise);
  manager.setAdapterInitializer(initialize);
  const select = t.mock.method(manager, "adapterSelectionChanged", () => {});
  const attaching = manager.attachEditor(editor);
  assert.equal(initialize.mock.callCount(), 1);
  return { manager, ready, select, attaching };
}

for (const outcome of ["completed", "cancelled"]) {
  test("does not attach through a withdrawn initializer that " + outcome, async (t) => {
    const { manager, ready, select, attaching } = await fixture(t);
    manager.setAdapterInitializer(null);
    if (outcome === "cancelled") ready.reject(new DOMException("Retired", "AbortError"));
    else ready.resolve();
    await attaching;
    assert.equal(select.mock.callCount(), 0);
  });
}

test("propagates cancellation from the current initializer", async (t) => {
  const { ready, attaching } = await fixture(t);
  const reason = new DOMException("Cancelled", "AbortError");
  ready.reject(reason);
  await assert.rejects(attaching, (error) => error === reason);
});

test("preserves initialization failures even after withdrawal", async (t) => {
  const { manager, ready, attaching } = await fixture(t);
  manager.setAdapterInitializer(null);
  ready.reject(new Error("Cannot initialize"));
  await assert.rejects(attaching, { message: "Cannot initialize" });
});
