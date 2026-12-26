const { describe, beforeEach, afterEach, it, mock } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const { publishSession } = require("../../spec/helpers/session-fixtures");

describe("ide item actions", () => {
  let main, list;

  function nextAction(owner) {
    return new Promise((resolve) => {
      const subscription = owner.onDidFinishAction((event) => {
        subscription.dispose();
        resolve(event);
      });
    });
  }

  beforeEach(async () => {
    globalThis.attachToDOM(lumine.views.getView(lumine.workspace));
    // No activation commands here, so a plain activation resolves; it also
    // loads the package keymap the actions list reads.
    main = (await lumine.packages.activatePackage("ide")).mainModule;
    list = main.sessionMenu.serverList;
  });

  afterEach(async () => {
    await lumine.packages.deactivatePackage("ide");
  });

  it("derives its session actions from the command registrations and the keymap", async () => {
    await main.sessionMenu.serverListHost.show();
    await list.setItems([
      {
        id: "pyright:/project",
        label: "pyright Server",
        detail: "Root · /project",
        state: "running",
        session: {},
      },
    ]);
    await list.selectIndex(0);
    const actions = list.getAvailableActions();
    const byCommand = new Map(actions.map((action) => [action.command, action]));
    assert.equal(list.supportsKeepOpen(), false);
    assert.equal(byCommand.has("select-list:toggle-keep-open"), false);

    const restart = byCommand.get("ide:restart-server");
    assert.equal(restart.name, "Restart Server");
    assert.equal(restart.description, "Restart the selected server without leaving the list.");
    assert.deepEqual(restart.keystrokes, ["alt-r"]);

    assert.deepEqual(byCommand.get("ide:stop-server").keystrokes, ["alt-delete"]);
    assert.deepEqual(byCommand.get("ide:show-server-log").keystrokes, ["alt-l"]);
    assert.deepEqual(byCommand.get("ide:show-problems").keystrokes, ["alt-p"]);
    assert.equal(byCommand.get("ide:show-problems").context, "dialog");
    assert.deepEqual(byCommand.get("ide:show-details").keystrokes, ["enter"]);
    assert.equal(byCommand.get("ide:show-details").primary, true);

    // Every action explains itself with more than a restated title.
    for (const action of actions) {
      assert.ok(action.description);
    }

    // Server-local actions use their own command registrations. The project
    // diagnostics action reuses the workspace command.
    assert.equal(byCommand.has("core:confirm"), false);
    assert.equal(byCommand.has("select-list:actions"), false);
    assert.equal(byCommand.has("ide:servers"), false);
    assert.equal(byCommand.has("ide:restart"), false);
    assert.equal(byCommand.has("ide:show-log"), false);
  });

  it("keeps only the session-wide action when no server is selected", async () => {
    await list.setItems([]);

    assert.deepEqual(
      list.getAvailableActions().map((action) => action.command),
      ["ide:show-problems"],
    );
  });

  it("dispatches the shared project diagnostics action once through the workspace", async () => {
    const show = mock.fn(() => true);
    const edge = main.consumeLinterHub({ canShowProjectView: () => true, showProjectView: show });
    try {
      await main.sessionMenu.serverListHost.show();
      await list.setItems([]);
      assert.equal((await list.runAction("ide:show-problems")).status, "success");
      assert.equal(show.mock.callCount(), 1);
      edge.dispose();
      assert.notEqual((await list.runAction("ide:show-problems")).status, "success");
      assert.equal(show.mock.callCount(), 1);
    } finally {
      edge.dispose();
    }
  });

  it("switches the managed-server primary action between install and update", async () => {
    const managedMenu = main.getManagedMenu();
    await managedMenu.listHost.show();
    const managedList = managedMenu.list;
    assert.equal(managedList.getSource().mode, "snapshot");
    const selectEntry = async (installed) => {
      await managedList.setItems([
        {
          id: "example",
          label: "Example Server",
          detail: installed ? "1.0.0 · installed" : "not installed",
          state: installed ? null : "missing",
          entry: { adapter: { id: "example" }, installed },
        },
      ]);
      await managedList.selectIndex(0);
      return new Map(managedList.getAvailableActions().map((action) => [action.command, action]));
    };

    let actions = await selectEntry(null);
    assert.deepEqual([...actions.keys()], ["ide:install-server", "ide:check-server-updates"]);
    assert.deepEqual(actions.get("ide:install-server").keystrokes, ["enter", "alt-i"]);
    assert.equal(actions.get("ide:install-server").primary, true);
    assert.equal(actions.get("ide:check-server-updates").context, "dialog");

    actions = await selectEntry("1.0.0");
    assert.deepEqual(
      [...actions.keys()],
      ["ide:update-server", "ide:uninstall-server", "ide:check-server-updates"],
    );
    assert.deepEqual(actions.get("ide:update-server").keystrokes, ["enter", "alt-u"]);
    assert.equal(actions.get("ide:update-server").primary, true);

    managedList.selectNone();
    assert.deepEqual(
      managedList.getAvailableActions().map((action) => action.command),
      ["ide:check-server-updates"],
    );
  });

  it("shows the actions as a flow step and runs one against the server list", async () => {
    const session = {
      adapter: { id: "pyright", displayName: "pyright Server" },
      rootPath: "/project",
      state: "running",
      folders: new Set(["/project"]),
      // The manager takes every entry of its session map through teardown, so a
      // double that leaves these out is not a session it can shut down.
      stop() {},
      kill() {},
    };
    publishSession(main.manager, session);
    const getPathsResult = ["/project"];
    mock.method(lumine.project, "getPaths", () => getPathsResult);
    const restartResult = Promise.resolve(session);
    mock.method(main.manager, "restart", () => restartResult);

    await main.sessionMenu.toggle();
    await main.sessionMenu.serverListHost.showActions();

    const actionPanel = lumine.workspace
      .getModalPanels()
      .find((panel) => panel.getElement().classList.contains("select-list-actions"));
    const actionList = actionPanel.getItem();
    const actionElement = actionList.getElement();
    assert.equal(actionPanel.isVisible(), true);
    assert.deepEqual(lumine.workspace.getModalTrail(), ["Servers", "Actions"]);
    assert.equal(actionElement.classList.contains("ide-session-menu"), false);
    assert.ok(
      actionList
        .getItems()
        .map(({ command }) => command)
        .includes("ide:restart-server"),
    );

    const finished = nextAction(list);
    lumine.commands.dispatch(actionElement, "ide:restart-server");
    assert.equal((await finished).status, "success");

    // Running an action returns to the server list first, so the handler finds
    // the server row it was chosen for still selected.
    assert.ok(
      main.manager.restart.mock.calls.some((call) => isDeepStrictEqual(call.arguments, [session])),
    );
    assert.equal(main.sessionMenu.serverListHost.isVisible(), true);
    assert.equal(actionPanel.isVisible(), false);
  });
});
