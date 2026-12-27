const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const specDirectory = require("node:path").resolve(__dirname, "../../spec");
const fs = require("fs");
const path = require("path");

describe("ide package assets", () => {
  const manifest = require("../../package.json");

  it("ships one grouped Packages submenu for every workspace command", () => {
    assert.ok(manifest.files.includes("menus"));
    const menu = JSON.parse(fs.readFileSync(path.join(specDirectory, "..", "menus", "main.json")));
    assert.deepEqual(Object.keys(menu), ["menu", "context-menu"]);
    const packageMenu = menu.menu.find((item) => item.label === "Packages").submenu[0];
    assert.equal(packageMenu.label, "IDE");
    const groups = [[]];
    for (const item of packageMenu.submenu) {
      if (item.type === "separator") groups.push([]);
      else groups.at(-1).push(item.command);
    }
    assert.deepEqual(groups, [
      ["ide:format", "ide:show-problems"],
      [
        "ide:fold-server-ranges",
        "ide:expand-selection-range",
        "ide:select-linked-ranges",
        "ide:color-presentation",
      ],
      [
        "ide:servers",
        "ide:manage-servers",
        "ide:restart",
        "ide:show-log",
        "ide:open-custom-servers-file",
      ],
    ]);
    assert.equal(packageMenu.submenu.at(-1).label, "Open Custom Servers File");
  });

  it("provides document links through the hyperclick service", () => {
    assert.equal(
      manifest.providedServices["hyperclick.provider"].versions["1.0.0"],
      "provideHyperclick",
    );
  });

  it("provides context help separately from signature help", () => {
    assert.equal(
      manifest.providedServices["context-help.provider"].versions["1.0.0"],
      "provideContextHelp",
    );
    assert.equal(manifest.providedServices["hover.provider"], undefined);
    assert.equal(
      manifest.providedServices["hover.signature-provider"].versions["1.0.0"],
      "provideHoverSignature",
    );
  });
});
