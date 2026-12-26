const { describe, beforeEach, mock, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const specDirectory = require("node:path").resolve(__dirname, "../../spec");
const path = require("node:path");
const packageRoot = path.join(specDirectory, "..");

describe("IDE document commands in captured presentation contexts", () => {
  let main, first, second, extra, firstPane, notebook, expand;

  beforeEach(async () => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;

    for (const method of ["openExternal", "openPath", "showItemInFolder", "openApplication"])
      if (!lumine.shell[method]?.mock) mock.method(lumine.shell, method, async () => {});
    if (!lumine.application.openWindow?.mock)
      mock.method(lumine.application, "openWindow", async () => {});
    globalThis.attachToDOM(lumine.workspace.getElement());
    main = (await lumine.packages.activatePackage(packageRoot)).mainModule;
    first = await lumine.workspace.open();
    firstPane = lumine.workspace.paneForItem(first);
    second = lumine.workspace.buildTextEditor();
    expand = mock.fn(async () => true);
    const ensureProvidersResult = {
      documentFeatures: { expandSelectionRanges: expand },
    };
    mock.method(main, "ensureProviders", () => ensureProvidersResult);
  });

  afterEach(async () => {
    await lumine.packages.deactivatePackage("ide");
    await lumine.workspace.discardEditorWindows();
    if (notebook) await lumine.workspace.paneForItem(notebook)?.destroyItem(notebook);
    first?.destroy();
    second?.destroy();
    main = first = second = extra = firstPane = notebook = expand = null;
  });

  it("requires editor focus rather than forwarding an auxiliary surface to its document", async () => {
    extra = await lumine.workspace.openEditorWindow({ show: false });
    extra.getEditorContainer().getActivePane().activateItem(second, { activatePane: true });
    firstPane.activate();
    firstPane.activateItem(first);
    const button = extra.getDocument().createElement("button");
    extra.getElement().appendChild(button);
    assert.equal(lumine.workspace.getActiveTextEditor(), first);

    await lumine.commands.dispatch(button, "ide:expand-selection-range");

    assert.equal(lumine.commands.canDispatch(button, "ide:expand-selection-range"), false);
    assert.equal(expand.mock.callCount(), 0);
    await lumine.commands.dispatch(second.getElement(), "ide:expand-selection-range");
    assert.deepEqual(
      expand.mock.calls.map((call) => call.arguments),
      [[second]],
    );
    assert.equal(lumine.workspace.getActiveTextEditor(), first);
  });

  it("does not route a notebook button's selection action into its embedded editor", async () => {
    const element = document.createElement("div");
    const button = document.createElement("button");
    element.appendChild(button);
    notebook = {
      element,
      getTitle: () => "Command Context Notebook",
      getActiveEmbeddedTextEditor: () => second,
    };
    const pane = firstPane.splitRight();
    pane.activateItem(notebook, { activatePane: true });
    firstPane.activate();
    firstPane.activateItem(first);
    const context = lumine.workspace.resolveCommandContext(button);
    assert.equal(context.editor, undefined);
    assert.equal(context.embeddedEditor, second);
    assert.equal(lumine.workspace.getActiveTextEditor(), first);

    await lumine.commands.dispatch(button, "ide:expand-selection-range");

    assert.equal(lumine.commands.canDispatch(button, "ide:expand-selection-range"), false);
    assert.equal(expand.mock.callCount(), 0);
  });

  it("keeps a direct non-mini editor ahead of captured fallback editors", () => {
    assert.equal(
      main.editorForCommand({ target: first.getElement(), context: { embeddedEditor: second } }),
      first,
    );
  });

  it("honors a captured editor when a host has no embedded editor", () => {
    assert.equal(
      main.editorForCommand({ target: lumine.workspace.getElement(), context: { editor: second } }),
      second,
    );
  });

  it("returns null when no document surface is available", () => {
    mock.method(lumine.workspace, "getActiveEmbeddedTextEditor", () => null);
    mock.method(lumine.workspace, "getActiveTextEditor", () => null);
    assert.equal(main.editorForCommand({ target: document.createElement("button") }), null);
  });

  it("leaves the main editor untouched when an invoking auxiliary window has no document", async () => {
    extra = await lumine.workspace.openEditorWindow({ show: false });
    const button = extra.getDocument().createElement("button");
    extra.getElement().appendChild(button);
    assert.equal(lumine.workspace.getActiveTextEditor(), first);

    await lumine.commands.dispatch(button, "ide:expand-selection-range");

    assert.equal(expand.mock.callCount(), 0);
  });

  it("keeps the shared active editor fallback for programmatic calls without context", () => {
    assert.equal(main.editorForCommand(), first);
  });
});
