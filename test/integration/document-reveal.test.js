const { describe, beforeEach, afterEach, it, mock } = require("node:test");
const assert = require("node:assert/strict");
const LanguageServerManager = require("../../lib/language-server-manager");

describe("language-server document reveals", () => {
  let manager, editor, requests, subscription;

  beforeEach(async () => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;
    manager = Object.create(LanguageServerManager.prototype);
    editor = lumine.workspace.buildTextEditor();
    editor.setText("first\nsecond\nthird");
    requests = [];
    subscription = editor.onDidRequestAutoscroll((request) => requests.push(request));
    lumine.config.set("editor.scrollZone", [25, 75]);
  });

  afterEach(() => {
    subscription.dispose();
    editor.destroy();
  });

  for (const kind of ["file", "untitled", "cell"]) {
    it(`reveals a selected ${kind} document in the shared zone without taking focus`, async () => {
      const uri = `${kind}:selected`;
      const selection = {
        start: { line: 1, character: 1 },
        end: { line: 1, character: 4 },
      };
      manager.workspaceDocuments = {
        resolveUri: () => ({ kind, editor, path: __filename, record: {} }),
      };
      const open = mock.method(lumine.workspace, "open", async () => editor);
      assert.deepEqual(await manager.showDocument({ uri, selection, takeFocus: false }), {
        success: true,
      });
      assert.equal(editor.getSelectedText(), "eco");
      assert.deepEqual(requests.at(-1).options.mode, [25, 75]);
      if (kind === "file")
        assert.deepEqual(globalThis.callArgs(open), [[__filename, { activateItem: false }]]);
      else assert.equal(open.mock.callCount(), 0);
    });
  }

  describe("a local file link from a document", () => {
    let documentPane, documentItem, window, resultPane, state, navigation, opened, open;
    // The native menu can ask the focused window for its document while a
    // pending reveal switches between the two window identities.
    const makeWindow = () => ({ isDestroyed: () => false, getDocument: () => document });
    const params = {
      uri: "file:linked",
      takeFocus: true,
      selection: { start: { line: 1, character: 1 }, end: { line: 1, character: 4 } },
    };

    beforeEach(() => {
      state = {
        current: true,
        activationCurrent: true,
        sourceDestroyed: false,
        targetDestroyed: false,
        hasFocus: true,
      };
      window = makeWindow();
      documentItem = {};
      const container = {
        getWindow: () => window,
        getActivePane: () => state.activePane,
      };
      documentPane = {
        isDestroyed: () => state.sourceDestroyed,
        getContainer: () => container,
        getActiveItem: () => state.activeItem,
        getElement: () => ({ hasFocus: () => state.hasFocus }),
      };
      resultPane = {
        isDestroyed: () => state.targetDestroyed,
        activateItem: mock.fn(),
      };
      state.activePane = documentPane;
      state.activeItem = documentItem;
      state.focusedWindow = window;
      navigation = {
        documentPane,
        documentItem,
        window,
        isCurrent: () => state.current,
        activation: {
          isCurrent: () =>
            state.activationCurrent &&
            state.activePane === documentPane &&
            state.activeItem === documentItem,
        },
      };
      manager.workspaceDocuments = { resolveUri: () => ({ kind: "file", path: __filename }) };
      mock.method(lumine.workspace, "getFocusedWindow", () => state.focusedWindow);
      mock.method(lumine.workspace, "paneForItem", (item) =>
        item === documentItem ? documentPane : item === editor ? resultPane : null,
      );
      opened = Promise.withResolvers();
      open = mock.method(lumine.workspace, "open", () => opened.promise);
    });

    it("only activates the pane that actually holds the opened item", async () => {
      const opening = manager.showDocument(params, navigation);
      assert.deepEqual(globalThis.callArgs(open), [
        [
          __filename,
          {
            pane: documentPane,
            activateItem: false,
            activatePane: false,
            preservePending: true,
          },
        ],
      ]);
      assert.equal(resultPane.activateItem.mock.callCount(), 0);
      opened.resolve(editor);

      assert.deepEqual(await opening, { success: true });
      assert.equal(editor.getSelectedText(), "eco");
      assert.deepEqual(globalThis.callArgs(resultPane.activateItem), [
        [editor, { activatePane: true }],
      ]);
    });

    for (const [label, changeFocus] of [
      ["pane", (state) => (state.activePane = {})],
      ["item", (state) => (state.activeItem = {})],
      ["window", (state) => (state.focusedWindow = makeWindow())],
      ["focus within the same window", (state) => (state.hasFocus = false)],
      ["activation ownership", (state) => (state.activationCurrent = false)],
    ]) {
      it(`leaves the loaded file in the background after a change of ${label}`, async () => {
        const opening = manager.showDocument(params, navigation);
        changeFocus(state);
        opened.resolve(editor);

        assert.deepEqual(await opening, { success: true });
        assert.equal(resultPane.activateItem.mock.callCount(), 0);
      });
    }

    for (const [label, invalidate] of [
      ["the source changes", (state) => (state.current = false)],
      ["the captured pane closes", (state) => (state.sourceDestroyed = true)],
      ["the result pane closes", (state) => (state.targetDestroyed = true)],
    ]) {
      it(`skips selection and activation when ${label} during the open`, async () => {
        const opening = manager.showDocument(params, navigation);
        invalidate(state);
        opened.resolve(editor);

        assert.deepEqual(await opening, { success: false });
        assert.equal(editor.getSelectedText(), "");
        assert.equal(resultPane.activateItem.mock.callCount(), 0);
      });
    }

    it("does not fall back to another pane if the captured pane is already closed", async () => {
      state.sourceDestroyed = true;

      assert.deepEqual(await manager.showDocument(params, navigation), { success: false });
      assert.equal(open.mock.callCount(), 0);
    });
  });

  it("keeps a newer preview active and pending when an older linked file opens in the background", async () => {
    const workspace = lumine.workspace;
    const pane = workspace.getCenter().getActivePane();
    const source = workspace.buildTextEditor();
    const preview = workspace.buildTextEditor();
    const entered = Promise.withResolvers();
    const completeTarget = Promise.withResolvers();
    const targetPath = __filename;
    const allowPending = lumine.config.get("core.allowPendingPaneItems");
    let activation, opening, opener;
    try {
      lumine.config.set("core.allowPendingPaneItems", true);
      await workspace.open(source, { pane });
      activation = workspace.capturePaneActivation(pane);
      opener = workspace.addPathOpener({
        id: "ide-delayed-document-link-spec",
        label: "Delayed document link fixture",
        canOpen: (uri) => uri === targetPath,
        open: () => {
          entered.resolve();
          return completeTarget.promise;
        },
      });
      manager.workspaceDocuments = { resolveUri: () => ({ kind: "file", path: targetPath }) };
      opening = manager.showDocument(
        { uri: "file:linked", takeFocus: true },
        {
          documentPane: pane,
          documentItem: source,
          window: pane.getContainer().getWindow(),
          activation,
          isCurrent: () => !source.isDestroyed(),
        },
      );
      await Promise.race([
        entered.promise,
        opening.then(() => {
          throw new Error("Document link completed without entering its delayed opener");
        }),
      ]);
      await workspace.open(preview, { pane, pending: true });
      assert.equal(pane.getActiveItem(), preview);
      assert.equal(pane.getPendingItem(), preview);

      completeTarget.resolve(editor);
      assert.deepEqual(await opening, { success: true });
      assert.equal(workspace.paneForItem(editor), pane);
      assert.equal(pane.getActiveItem(), preview);
      assert.equal(pane.getPendingItem(), preview);
      assert.equal(preview.isDestroyed(), false);
    } finally {
      completeTarget.resolve(editor);
      await opening;
      activation?.dispose();
      opener?.dispose();
      preview.destroy();
      source.destroy();
      lumine.config.set("core.allowPendingPaneItems", allowPending);
    }
  });
});
