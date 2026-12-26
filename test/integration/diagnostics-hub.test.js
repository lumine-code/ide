const { describe, mock, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("ide diagnostics presentation", () => {
  let main;
  let edges;
  const target = () => lumine.views.getView(lumine.workspace);
  const connect = (hub) => {
    const edge = main.consumeLinterHub(hub);
    edges.push(edge);
    return edge;
  };
  const provider = () => ({
    canShowProjectView: mock.fn(() => true),
    showProjectView: mock.fn(() => true),
  });

  beforeEach(async () => {
    await lumine.packages.activatePackage("ide");
    main = lumine.packages.getActivePackage("ide").mainModule;
    edges = [];
  });

  afterEach(async () => {
    for (const edge of edges) edge.dispose();
    await lumine.packages.deactivatePackage("ide");
  });

  it("opens the supplied project view without dispatching another package's command", () => {
    const hub = provider();
    connect(hub);
    mock.method(lumine.commands, "dispatch");
    assert.equal(lumine.commands.canDispatch(target(), "ide:show-problems"), true);
    assert.equal(main.showProblems(), true);
    assert.equal(hub.showProjectView.mock.callCount(), 1);
    assert.equal(lumine.commands.dispatch.mock.callCount(), 0);
    hub.canShowProjectView.mock.mockImplementation(() => false);
    assert.equal(lumine.commands.canDispatch(target(), "ide:show-problems"), false);
    assert.equal(main.showProblems(), false);
    assert.equal(hub.showProjectView.mock.callCount(), 1);
  });

  it("disables the action while the hub is absent without suggesting a named package", () => {
    const edge = connect(provider());
    mock.method(lumine.notifications, "addInfo", () => {});
    mock.method(lumine.commands, "invalidateAvailability");
    edge.dispose();
    assert.notEqual(lumine.commands.invalidateAvailability.mock.callCount(), 0);
    assert.equal(lumine.commands.canDispatch(target(), "ide:show-problems"), false);
    assert.equal(main.showProblems(), false);
    assert.equal(lumine.notifications.addInfo.mock.callCount(), 0);
  });

  it("does not let an old edge detach a replacement hub", () => {
    const first = provider();
    const oldEdge = connect(first);
    const second = provider();
    connect(second);
    oldEdge.dispose();
    main.showProblems();
    assert.equal(first.showProjectView.mock.callCount(), 0);
    assert.equal(second.showProjectView.mock.callCount(), 1);
  });

  it("restores the previous live hub when the newest hub disconnects", () => {
    const first = provider();
    connect(first);
    const current = provider();
    current.canShowProjectView.mock.mockImplementation(() => false);
    const newest = connect(current);
    assert.equal(lumine.commands.canDispatch(target(), "ide:show-problems"), false);
    assert.equal(main.showProblems(), false);
    assert.equal(first.showProjectView.mock.callCount(), 0);

    newest.dispose();
    assert.equal(lumine.commands.canDispatch(target(), "ide:show-problems"), true);
    assert.equal(main.showProblems(), true);
    assert.equal(first.showProjectView.mock.callCount(), 1);
  });

  it("releases retained hub calls on deactivation without detaching a later activation", async () => {
    const oldHub = provider();
    const oldEdge = connect(oldHub);
    await lumine.packages.deactivatePackage("ide");
    assert.equal(main.showProblems(), false);
    await lumine.packages.activatePackage("ide");
    main = lumine.packages.getActivePackage("ide").mainModule;
    const current = provider();
    connect(current);
    oldEdge.dispose();
    main.showProblems();
    assert.equal(oldHub.showProjectView.mock.callCount(), 0);
    assert.equal(current.showProjectView.mock.callCount(), 1);
  });
});
