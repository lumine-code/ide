const LanguageServerManager = require("../lib/language-server-manager");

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
      const open = spyOn(lumine.workspace, "open").and.resolveTo(editor);
      expect(await manager.showDocument({ uri, selection, takeFocus: false })).toEqual({
        success: true,
      });
      expect(editor.getSelectedText()).toBe("eco");
      expect(requests.at(-1).options.mode).toEqual([25, 75]);
      if (kind === "file")
        expect(open).toHaveBeenCalledOnceWith(__filename, { activateItem: false });
      else expect(open).not.toHaveBeenCalled();
    });
  }

  describe("a local file link from a document", () => {
    let documentPane, documentItem, window, resultPane, state, navigation, opened, open;
    const params = {
      uri: "file:linked",
      takeFocus: true,
      selection: { start: { line: 1, character: 1 }, end: { line: 1, character: 4 } },
    };

    beforeEach(() => {
      state = { current: true, sourceDestroyed: false, targetDestroyed: false, hasFocus: true };
      window = { isDestroyed: () => false };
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
        activateItem: jasmine.createSpy("activate opened item"),
      };
      state.activePane = documentPane;
      state.activeItem = documentItem;
      state.focusedWindow = window;
      navigation = { documentPane, documentItem, window, isCurrent: () => state.current };
      manager.workspaceDocuments = { resolveUri: () => ({ kind: "file", path: __filename }) };
      spyOn(lumine.workspace, "getFocusedWindow").and.callFake(() => state.focusedWindow);
      spyOn(lumine.workspace, "paneForItem").and.callFake((item) =>
        item === documentItem ? documentPane : item === editor ? resultPane : null,
      );
      opened = Promise.withResolvers();
      open = spyOn(lumine.workspace, "open").and.returnValue(opened.promise);
    });

    it("only activates the pane that actually holds the opened item", async () => {
      const opening = manager.showDocument(params, navigation);
      expect(open).toHaveBeenCalledOnceWith(__filename, {
        pane: documentPane,
        activateItem: false,
        activatePane: false,
      });
      expect(resultPane.activateItem).not.toHaveBeenCalled();
      opened.resolve(editor);

      expect(await opening).toEqual({ success: true });
      expect(editor.getSelectedText()).toBe("eco");
      expect(resultPane.activateItem).toHaveBeenCalledOnceWith(editor, { activatePane: true });
    });

    for (const [label, changeFocus] of [
      ["pane", (state) => (state.activePane = {})],
      ["item", (state) => (state.activeItem = {})],
      ["window", (state) => (state.focusedWindow = {})],
      ["focus within the same window", (state) => (state.hasFocus = false)],
    ]) {
      it(`leaves the loaded file in the background after a change of ${label}`, async () => {
        const opening = manager.showDocument(params, navigation);
        changeFocus(state);
        opened.resolve(editor);

        expect(await opening).toEqual({ success: true });
        expect(resultPane.activateItem).not.toHaveBeenCalled();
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

        expect(await opening).toEqual({ success: false });
        expect(editor.getSelectedText()).toBe("");
        expect(resultPane.activateItem).not.toHaveBeenCalled();
      });
    }

    it("does not fall back to another pane if the captured pane is already closed", async () => {
      state.sourceDestroyed = true;

      expect(await manager.showDocument(params, navigation)).toEqual({ success: false });
      expect(open).not.toHaveBeenCalled();
    });
  });
});
