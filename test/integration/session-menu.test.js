const { describe, beforeEach, afterEach, it, mock } = require("node:test");
const assert = require("node:assert/strict");
const { publishSession } = require("../../spec/helpers/session-fixtures");

describe("ide session menu", () => {
  let main, menu;

  const stubSession = (state, id = "stub", rootPath = "/project", folders = [rootPath]) => ({
    adapter: { id, displayName: `${id} Server` },
    rootPath,
    state,
    folders: new Set(folders),
    // Teardown takes whatever is left in the map through one of these — `stop`
    // on deactivation, `kill` on unload.
    stop() {},
    kill() {},
  });

  const render = async (item) => {
    await menu.serverList.setItems([{ id: "rendered-server", session: {}, ...item }]);
    return menu.serverList.getElement().querySelector("li");
  };
  const renderDetail = async (item) => {
    await menu.detailsList.setItems([item]);
    return menu.detailsList.getElement().querySelector("li");
  };

  beforeEach(async () => {
    await lumine.packages.activatePackage("ide");
    main = lumine.packages.getActivePackage("ide").mainModule;
    menu = main.sessionMenu;
  });

  afterEach(async () => {
    await lumine.packages.deactivatePackage("ide");
  });

  it("puts the state in the trailing block of the primary line", async () => {
    const element = await render({
      label: "stub Server",
      detail: "/project",
      state: "running",
    });
    const trailing = element.querySelector(".primary-line > .trailing-block");
    assert.notEqual(trailing, null);

    const badge = trailing.querySelector(".ide-session-state");
    assert.equal(badge.textContent, "running");
    // The name stays in the primary text, so the ellipsis truncates it and not
    // the state.
    assert.equal(element.querySelector(".primary-text").textContent, "stub Server");
  });

  it("renders the state as a themed badge, one variant per state", async () => {
    const badgeFor = async (state) =>
      (await render({ label: "stub Server", state })).querySelector(".ide-session-state");

    assert.deepEqual(
      [...(await badgeFor("running")).classList],
      ["ide-session-state", "badge", "badge-success"],
    );
    assert.equal((await badgeFor("starting")).classList.contains("badge-warning"), true);
    assert.equal((await badgeFor("stopping")).classList.contains("badge-warning"), true);
    assert.equal((await badgeFor("failed")).classList.contains("badge-error"), true);
    // An idle server gets the plain neutral pill, not a variant.
    assert.deepEqual([...(await badgeFor("stopped")).classList], ["ide-session-state", "badge"]);
  });

  it("renders the root path as a second line the theme dims", async () => {
    const element = await render({
      label: "stub Server",
      detail: "/project",
      state: "running",
    });
    assert.equal(element.classList.contains("two-lines"), true);
    assert.equal(element.querySelector(".secondary-line").textContent, "/project");
  });

  it("puts a detail's value in the trailing block, so the values line up", async () => {
    const element = await renderDetail({
      label: "Command",
      value: "pyright-langserver --stdio",
    });
    assert.equal(element.querySelector(".primary-text").textContent, "Command");

    // The value carries its own class: the trailing block is floated and would
    // otherwise run a long command line off the edge of the card.
    const value = element.querySelector(".trailing-block .ide-session-value");
    assert.equal(value.textContent, "pyright-langserver --stdio");
  });

  it("hosts the list in the view's own panel, so a click outside cancels it", async () => {
    assert.equal(menu.serverListHost.isVisible(), false);
    await menu.toggle();
    assert.equal(menu.serverListHost.isVisible(), true);
    assert.equal(menu.serverListHost.getPanel().getItem(), menu.serverList);

    menu.serverListHost.cancel();
    assert.equal(menu.serverListHost.isVisible(), false);
  });

  it("clears the previous query when it reopens", async () => {
    await menu.toggle();
    menu.serverList.getQueryEditor().setText("pyright");
    await menu.toggle();
    await menu.toggle();
    assert.equal(menu.serverList.getQuery(), "");
  });

  it("names every folder a server answers for, not the one that started it", () => {
    const shared = stubSession("running", "pyright", "/project", ["/project", "/work/tools"]);
    publishSession(main.manager, shared);
    publishSession(main.manager, shared, "/work/tools");
    const getPathsResult = ["/project", "/work/tools"];
    mock.method(lumine.project, "getPaths", () => getPathsResult);

    const [item, ...rest] = menu.serverItems();
    // One entry for one server, however many folders it took on.
    assert.deepEqual(rest, []);
    assert.equal(item.detail, "Roots (2) · /project, /work/tools");
  });

  it("collects each server's first route without rescanning all routes per row", (t) => {
    for (let index = 0; index < 24; index++)
      publishSession(main.manager, stubSession("running", `server-${index}`));
    const scan = t.mock.method(main.manager, "keysFor");
    const rows = menu.serverItems();
    assert.equal(rows.length, 24);
    for (const row of rows)
      assert.ok(main.manager.sessions.get(row.id) === row.session, "The row names a live route");
    assert.equal(scan.mock.callCount(), 0);
  });

  it("shows the whole project for a workspace-scoped server", () => {
    const session = stubSession("running", "wide", "/project");
    session.adapter.sessionScope = "workspace";
    publishSession(main.manager, session);
    const getPathsResult = ["/one", "/two"];
    mock.method(lumine.project, "getPaths", () => getPathsResult);

    // Its own rootPath is just whichever folder came first.
    assert.equal(menu.serverItems()[0].detail, "Workspace · /one, /two");
  });

  it("calls a single project folder a root", () => {
    publishSession(main.manager, stubSession("running"));
    const getPathsResult = ["/project"];
    mock.method(lumine.project, "getPaths", () => getPathsResult);
    assert.equal(menu.serverItems()[0].detail, "Root · /project");
  });

  it("names the file for a server started outside the project", () => {
    // No project folder contains it, so the session is rooted at the file's own
    // directory — the directory is an implementation detail, the file is not.
    const session = stubSession("running", "loose", "/tmp/scratch");
    session.documents = new Map([["uri", { editor: { getPath: () => "/tmp/scratch/notes.py" } }]]);
    publishSession(main.manager, session);
    const getPathsResult = ["/project"];
    mock.method(lumine.project, "getPaths", () => getPathsResult);

    assert.equal(menu.serverItems()[0].detail, "File · /tmp/scratch/notes.py");
  });

  it("falls back to the directory when the loose file has no path yet", () => {
    const session = stubSession("running", "loose", "/tmp/scratch");
    publishSession(main.manager, session);
    const getPathsResult = ["/project"];
    mock.method(lumine.project, "getPaths", () => getPathsResult);

    assert.equal(menu.serverItems()[0].detail, "File · /tmp/scratch");
  });

  it("lists the servers of the active editor first", () => {
    const other = stubSession("running", "zeta");
    const serving = stubSession("running", "alpha");
    publishSession(main.manager, other);
    publishSession(main.manager, serving);
    const sessionsForEditorResult = [other];
    mock.method(main.manager, "sessionsForEditor", () => sessionsForEditorResult);
    const getActiveTextEditorResult = {};
    mock.method(lumine.workspace, "getActiveTextEditor", () => getActiveTextEditorResult);

    assert.deepEqual(
      menu.serverItems().map((item) => item.label),
      ["zeta Server", "alpha Server"],
    );
  });

  describe("stepping into a server's details", () => {
    let session;

    beforeEach(() => {
      session = stubSession("running", "pyright");
      session.serverInfo = { name: "basedpyright", version: "1.31.0" };
      session.launch = { command: "basedpyright-langserver", args: ["--stdio"] };
      session.process = { pid: 24180 };
      session.capabilities = {
        hoverProvider: true,
        definitionProvider: {},
        renameProvider: false,
      };
      session.documents = new Map([
        ["file:///a.py", {}],
        ["file:///b.py", {}],
      ]);
      publishSession(main.manager, session);
      main.manager.diagnostics.set(
        session,
        new Map([
          ["file:///a.py", { diagnostics: [{}, {}, {}] }],
          ["file:///b.py", { diagnostics: [] }],
        ]),
      );
      const getPathsResult = ["/project"];
      mock.method(lumine.project, "getPaths", () => getPathsResult);
    });

    it("routes a confirmed server row into showDetails", async () => {
      mock.method(menu, "showDetails", () => {});
      await menu.toggle();
      assert.equal(menu.serverList.getItemCount(), 1);

      assert.equal((await menu.serverList.confirmSelection()).status, "success");
      globalThis.assertCalledWith(menu.showDetails, session);
    });

    it("shows the details as a flow step named after the server", async () => {
      await menu.toggle();
      await menu.showDetails(session);

      assert.equal(menu.serverListHost.isVisible(), false);
      assert.equal(menu.detailsListHost.isVisible(), true);
      assert.deepEqual(lumine.workspace.getModalTrail(), ["Servers", "pyright Server"]);
      assert.deepEqual(
        menu.detailsList.getItems().map((item) => item.label),
        [
          "State",
          "Scope",
          "Server",
          "Process",
          "Command",
          "Documents",
          "Diagnostics",
          "Capabilities",
        ],
      );
    });

    for (const phase of ["setItems", "setInfoMessage"]) {
      for (const abort of ["cancel", "destroy"]) {
        it(`does not reopen details after ${abort} while ${phase} is pending`, async () => {
          await menu.toggle();
          const update = menu.detailsList[phase].bind(menu.detailsList);
          let release;
          const blocked = mock.method(menu.detailsList, phase, async (...args) => {
            await update(...args);
            await new Promise((resolve) => {
              release = resolve;
            });
          });
          const show = mock.method(menu.detailsListHost, "show");
          const opening = menu.showDetails(session);
          await conditionPromise(() => release != null);
          if (abort === "destroy") await menu.destroy();
          else menu.serverListHost.cancel();
          release();
          await assert.deepEqual(await opening, false);
          assert.equal(show.mock.callCount(), 0);
          if (abort === "cancel") {
            blocked.mock.mockImplementation(update);
            await menu.toggle();
            await menu.showDetails(session);
            assert.equal(menu.detailsListHost.isVisible(), true);
          }
        });
      }
    }

    it("reports what the session knows about itself", () => {
      const values = new Map(menu.detailItems(session).map((item) => [item.label, item.value]));

      assert.equal(values.get("State"), "running");
      assert.equal(values.get("Server"), "basedpyright 1.31.0");
      assert.equal(values.get("Process"), "pid 24180 · stdio");
      assert.equal(values.get("Command"), "basedpyright-langserver --stdio");
      assert.equal(values.get("Documents"), "2");
      // A document whose diagnostics were cleared keeps its entry, and is not
      // a file with problems.
      assert.equal(values.get("Diagnostics"), "3 in 1 file");
      // Only what the server actually advertised, with the suffix off. A
      // capability the server declared false is not one it has.
      assert.equal(values.get("Capabilities"), "definition, hover");
    });

    it("says how often a server has been restarted out from under the user", () => {
      session.restartCount = 2;
      const [state] = menu.detailItems(session);
      assert.equal(state.value, "running · restarted 2×");
    });

    it("leaves out the rows a session has nothing to report for", () => {
      const bare = stubSession("starting", "bare");
      assert.deepEqual(
        menu.detailItems(bare).map((item) => item.label),
        ["State", "Scope"],
      );
    });

    it("copies a confirmed value and stays open to show what it took", async (t) => {
      await menu.toggle();
      await menu.showDetails(session);

      const command = menu.detailsList.getItems().find((item) => item.label === "Command");
      await menu.detailsList.selectItem(command);
      t.mock.timers.enable({ apis: ["setTimeout"] });
      assert.equal((await menu.detailsList.confirmSelection()).status, "success");

      assert.equal(lumine.clipboard.read(), "basedpyright-langserver --stdio");
      assert.equal(menu.detailsListHost.isVisible(), true);
      assert.equal(
        menu.detailsList.getElement().querySelector(".status-message").textContent,
        "Copied Command",
      );

      // It takes itself down, and the copy hint is still underneath.
      t.mock.timers.tick(2000);
      t.mock.timers.reset();
      await conditionPromise(() =>
        Boolean(menu.detailsList.getElement().querySelector(".info-message")),
      );
      assert.equal(
        menu.detailsList.getElement().querySelector(".info-message").textContent,
        "Confirm a row to copy its value",
      );
    });

    it("returns to a freshly built server list on back navigation", async () => {
      await menu.toggle();
      await menu.showDetails(session);

      // A server that appeared while the details were open must be in the
      // list the back navigation re-shows.
      publishSession(main.manager, stubSession("starting", "late"));

      assert.equal(lumine.workspace.popModal(), true);
      assert.equal(menu.serverListHost.isVisible(), true);
      assert.deepEqual(
        menu.serverList.getItems().map((item) => item.label),
        ["late Server", "pyright Server"],
      );
      assert.deepEqual(lumine.workspace.getModalTrail(), ["Servers"]);
    });
  });

  describe("acting on a server from the list", () => {
    let first, second;

    beforeEach(async () => {
      // Sorted by display name, so `alpha` is the row above `zeta`.
      first = stubSession("running", "alpha");
      second = stubSession("running", "zeta");
      publishSession(main.manager, first);
      publishSession(main.manager, second);
      const getPathsResult = ["/project"];
      mock.method(lumine.project, "getPaths", () => getPathsResult);
      await menu.toggle();
    });

    it("acts on the row the selection is on, not on the first one", async () => {
      const restartResult = Promise.resolve(second);
      mock.method(main.manager, "restart", () => restartResult);
      await menu.serverList.selectIndex(1);

      assert.equal((await menu.serverList.runAction("ide:restart-server")).status, "success");
      globalThis.assertCalledWith(main.manager.restart, second);

      const disconnectResult = Promise.resolve();
      mock.method(main.manager, "disconnect", () => disconnectResult);
      assert.equal((await menu.serverList.runAction("ide:stop-server")).status, "success");
      globalThis.assertCalledWith(main.manager.disconnect, second);

      const showLogForAdapterResult = Promise.resolve();
      mock.method(main, "showLogForAdapter", () => showLogForAdapterResult);
      assert.equal((await menu.serverList.runAction("ide:show-server-log")).status, "success");
      globalThis.assertCalledWith(main.showLogForAdapter, "zeta");
    });

    it("keeps the list open and reports a failure where the row still is", async () => {
      const restartResult = Promise.reject(new Error("no such command"));
      mock.method(main.manager, "restart", () => restartResult);
      mock.method(lumine.notifications, "addError", () => {});

      await menu.run(main.manager.restart(first));

      assert.equal(menu.serverListHost.isVisible(), true);
      assert.equal(
        lumine.notifications.addError.mock.calls.at(-1).arguments[0],
        "Language server action failed",
      );
    });

    it("repaints the open list on a state change, keeping the selection put", async () => {
      await menu.serverList.selectIndex(1);
      assert.equal(menu.serverList.getSelectedItem().session, second);

      // What a restart reports: the row's own session object is replaced, and
      // only the key it is filed under carries the identity across.
      const replacement = stubSession("starting", "zeta");
      publishSession(main.manager, replacement);
      await menu.refresh();

      assert.deepEqual(
        menu.serverList.getItems().map((item) => item.state),
        ["running", "starting"],
      );
      assert.equal(menu.serverList.getSelectedItem().session, replacement);
    });

    it("publishes only the final session snapshot and skips unchanged rows", async (t) => {
      await menu.serverList.selectIndex(1);
      const publish = t.mock.method(menu.serverList, "setItems");
      for (const state of ["stopping", "starting", "running"]) {
        second.state = state;
        main.manager.didChangeSession(second);
      }
      lumine.views.performDocumentUpdate();
      const unchanged = publish.mock.callCount();
      const replacement = stubSession("running", "zeta");
      publishSession(main.manager, replacement);
      main.manager.didChangeSession(replacement);
      lumine.views.performDocumentUpdate();
      assert.deepEqual([unchanged, publish.mock.callCount()], [0, 1]);
      assert.ok(menu.serverList.getSelectedItem().session === replacement, "Use the new session");
    });

    it("resolves the selected server again for a command before the pending refresh", async (t) => {
      await menu.serverList.selectIndex(1);
      const replacement = stubSession("running", "zeta");
      publishSession(main.manager, replacement);
      const stop = t.mock.method(main.manager, "disconnect", async () => {});
      await menu.serverList.runAction("ide:stop-server");
      assert.ok(stop.mock.calls[0]?.arguments[0] === replacement, "Stop the current server");
    });

    it("keeps a manually scrolled server list in place during a passive update", async () => {
      globalThis.attachToDOM(lumine.workspace.getElement());
      for (let index = 0; index < 24; index++)
        publishSession(main.manager, stubSession("running", `server-${index}`));
      const list = menu.serverList;
      const scroller = list.getElement().querySelector('ol[role="listbox"]');
      scroller.style.cssText = "height: 100px; max-height: 100px; overflow-y: auto";
      await menu.refresh();
      await list.selectIndex(0);
      scroller.scrollTop = 300;
      const top = scroller.scrollTop;
      assert.ok(top > 0, "The list must overflow");
      first.state = "starting";
      await menu.refresh();
      assert.equal(list.getSelectedItem().state, "starting");
      assert.equal(scroller.scrollTop, top);
    });

    it("leaves a hidden list alone, so reopening it is what rebuilds the rows", async () => {
      await menu.toggle();
      mock.method(menu, "serverItems", () => {});

      await menu.refresh();
      assert.equal(menu.serverItems.mock.callCount(), 0);
    });
  });
});
