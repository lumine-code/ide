const { describe, beforeEach, afterEach, it, mock } = require("node:test");
const assert = require("node:assert/strict");
const windowService = require("../../spec/helpers/window-service");
const { publishSession } = require("../../spec/helpers/session-fixtures");
const path = require("node:path");
const { createRequire } = require("node:module");

describe("ide status-bar item", () => {
  let main, view, tiles;

  const fakeStatusBar = () => ({
    addRightTile(options) {
      const tile = {
        ...options,
        destroyed: false,
        destroy() {
          this.destroyed = true;
          options.item.remove();
        },
      };
      tiles.push(tile);
      lumine.workspace.getElement().appendChild(options.item);
      return tile;
    },
  });

  // Teardown takes whatever is left in the map through one of these — `stop` on
  // deactivation, `kill` on unload — so a double stands in for a session only if
  // it answers both.
  const stubSession = (state, id = "stub", rootPath = "/project") => ({
    adapter: { id, displayName: `${id} Server` },
    rootPath,
    state,
    stop() {},
    kill() {},
  });

  // The batched write is flushed by hand so the assertions stay synchronous.
  const flush = () => lumine.views.performDocumentUpdate();

  const addSession = (session) => {
    publishSession(main.manager, session);
    flush();
  };

  beforeEach(async () => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    lumine.config.set("ide.statusBar.enabled", true);
    await lumine.packages.activatePackage("ide");
    main = lumine.packages.getActivePackage("ide").mainModule;
    tiles = [];
    main.consumeStatusBar(windowService(fakeStatusBar()));
    view = main.serverStatus;
    flush();
  });

  afterEach(async () => {
    await lumine.packages.deactivatePackage("ide");
  });

  it("stays in place while no server is running", () => {
    // A tile that comes and goes shifts every neighbour, and zero is itself an
    // answer to "is a server up for this file?".
    assert.equal(view.element.style.display, "");
    assert.equal(view.label.textContent, "IDE (0)");
    assert.equal(
      view.tooltipContent.textContent,
      "No language servers running. Click to view servers.",
    );
  });

  it("shares its compatibility constructor and replaces it after a package reload", async () => {
    const first = lumine.packages.getActivePackage("ide");
    const firstRequire = createRequire(path.join(first.path, "package.json"));
    const previous = main.ServerStatusView;
    assert.equal(view.constructor, previous);
    assert.equal(firstRequire("./lib/views/server-status-view"), previous);
    assert.ok(!Object.keys(main).includes("ServerStatusView"));
    await lumine.packages.unloadPackage("ide");
    const coldRequire = createRequire(path.join(first.path, "package.json"));
    const coldConstructor = coldRequire("./lib/views/server-status-view");
    assert.notEqual(coldConstructor, previous);
    const current = await lumine.packages.activatePackage("ide");
    main = current.mainModule;
    main.consumeStatusBar(windowService(fakeStatusBar()));
    view = main.serverStatus;
    flush();
    const currentRequire = createRequire(path.join(current.path, "package.json"));
    assert.equal(view.constructor, main.ServerStatusView);
    assert.equal(currentRequire("./lib/views/server-status-view"), main.ServerStatusView);
    assert.equal(main.ServerStatusView, coldConstructor);
    assert.notEqual(main.ServerStatusView, previous);
    assert.equal(view.label.textContent, "IDE (0)");
    assert.equal(view.element.style.display, "");
  });

  it("counts the servers once they appear", () => {
    addSession(stubSession("running"));
    assert.equal(view.element.style.display, "");
    assert.equal(view.label.textContent, "IDE (1)");
    assert.equal(view.failed.hidden, true);
  });

  it("recomputes from the manager, so a session that goes away is dropped", () => {
    const session = stubSession("running");
    addSession(session);

    // Only the state change is reported; the removal itself never is.
    main.manager.forget(session);
    session.state = "stopped";
    main.manager.didChangeSession(session);
    flush();

    assert.equal(view.label.textContent, "IDE (0)");
    assert.equal(view.element.style.display, "");
  });

  it("uses the code-intelligence slot between editor modes and file identity", () => {
    assert.equal(tiles[0].priority, 250);
  });

  it("badges the failed servers", () => {
    addSession(stubSession("failed"));
    assert.equal(view.element.classList.contains("has-failed"), true);
    assert.equal(view.failed.hidden, false);
    assert.equal(view.failed.textContent, "1");
  });

  it("marks a starting server without counting it as a failure", () => {
    addSession(stubSession("starting"));
    assert.equal(view.element.classList.contains("has-starting"), true);
    assert.equal(view.element.classList.contains("has-failed"), false);
  });

  it("keeps a restarting server in the count", () => {
    const session = stubSession("running");
    addSession(session);
    session.state = "stopping";
    main.manager.didChangeSession(session);
    flush();
    assert.equal(view.label.textContent, "IDE (1)");
  });

  it("coalesces a restart without replacing unchanged status text", (t) => {
    const session = stubSession("running");
    addSession(session);
    const observer = new MutationObserver(() => {});
    t.after(() => observer.disconnect());
    const options = { attributes: true, childList: true, characterData: true, subtree: true };
    observer.observe(view.element, options);
    observer.observe(view.tooltipContent, options);
    const writes = new Set();
    for (const state of ["stopping", "starting", "running"]) {
      session.state = state;
      main.manager.didChangeSession(session);
      writes.add(view.updateSubscription);
    }
    flush();
    assert.deepEqual([writes.size, observer.takeRecords().length], [1, 0]);
  });

  it("skips session work while disabled and shows the latest count on enable", (t) => {
    lumine.config.set("ide.statusBar.enabled", false);
    main.consumeStatusBar(windowService(fakeStatusBar()));
    view = main.serverStatus;
    assert.equal(view.element.style.display, "none");
    const render = t.mock.method(view, "render");
    addSession(stubSession("failed"));
    addSession(stubSession("running", "other"));
    assert.equal(render.mock.callCount(), 0);
    lumine.config.set("ide.statusBar.enabled", true);
    flush();
    assert.equal(view.label.textContent, "IDE (2)");
    assert.equal(view.failed.textContent, "1");
    assert.equal(view.element.style.display, "");
  });

  it("counts every server, not just the first per adapter", () => {
    addSession(stubSession("running", "zeta"));
    addSession(stubSession("failed", "alpha"));
    assert.equal(view.label.textContent, "IDE (2)");
    assert.equal(view.failed.textContent, "1");
  });

  it("summarizes server state and the primary action in one tooltip", () => {
    addSession(stubSession("running", "zeta"));
    addSession(stubSession("starting", "alpha"));
    assert.equal(
      view.tooltipContent.textContent,
      "2 language servers (1 starting). Click to view servers.",
    );
  });

  it("opens the session menu on a left click only", async () => {
    await main.ensureCustomServers();
    const menu = main.getSessionMenu();
    mock.method(menu, "toggle", () => {});
    view.element.dispatchEvent(new MouseEvent("click", { button: 2 }));
    assert.equal(menu.toggle.mock.callCount(), 0);

    view.element.dispatchEvent(new MouseEvent("click", { button: 0 }));
    await Promise.resolve();
    assert.notEqual(menu.toggle.mock.callCount(), 0);
  });

  it("stays hidden while the setting is off", () => {
    addSession(stubSession("running"));
    lumine.config.set("ide.statusBar.enabled", false);
    flush();
    assert.equal(view.element.style.display, "none");

    lumine.config.set("ide.statusBar.enabled", true);
    flush();
    assert.equal(view.element.style.display, "");
  });

  it("replaces the item when the status bar is consumed twice", () => {
    main.consumeStatusBar(windowService(fakeStatusBar()));
    assert.equal(tiles.length, 2);
    assert.equal(tiles[0].destroyed, true);
    assert.equal(tiles[1].destroyed, false);
  });
});
