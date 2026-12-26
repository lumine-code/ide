const { describe, beforeEach, afterEach, it, mock } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
describe("IDE status action menu", () => {
  let main, view, lease;
  beforeEach(async () => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    main = (await lumine.packages.activatePackage("ide")).mainModule;
    lease = main.consumeStatusBar({
      observeWindows: (create) =>
        create(
          {
            addRightTile({ item }) {
              lumine.workspace.getElement().appendChild(item);
              return { destroy: () => item.remove() };
            },
          },
          { window: lumine.workspace.getMainWindow(), document },
        ),
    });
    view = main.serverStatus;
  });
  afterEach(async () => {
    lease.dispose();
    await lumine.packages.deactivatePackage("ide");
  });
  it("includes the primary server picker and related management actions", () => {
    assert.deepEqual(
      lumine.contextMenu.templateForElement(view.element).map((item) => item.command),
      ["ide:servers", "ide:manage-servers", "ide:show-problems"],
    );
    const dispatch = mock.method(lumine.commands, "dispatch", () => {});
    view.element.dispatchEvent(new MouseEvent("click", { button: 2 }));
    assert.equal(dispatch.mock.callCount(), 0);
    view.element.click();
    assert.ok(
      dispatch.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, [view.element, "ide:servers"]),
      ),
    );
  });
});
