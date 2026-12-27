const { it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { relativePath } = require("../../lib/workspace/workspace-paths");

it("distinguishes a root and a two-dot child from a sibling with the same prefix", () => {
  const parent = path.resolve("workspace");
  assert.equal(relativePath(parent, parent + path.sep + "."), "");
  const child = path.join("..config", "example.js");
  assert.equal(relativePath(parent, path.join(parent, child)), child);
  assert.equal(relativePath(parent, path.resolve("workspace-sibling", "other.js")), null);
  assert.equal(relativePath(parent, path.dirname(parent)), null);
});

it("respects native case and volume rules for file operations", () => {
  const parent = path.resolve("workspace");
  const child = path.join(parent, "folder", "model.js");
  if (process.platform === "win32") {
    assert.equal(relativePath(parent.toUpperCase(), child), path.join("folder", "model.js"));
    const drive = parent[0].toLowerCase() === "d" ? "C" : "D";
    assert.equal(relativePath(parent, drive + ":\\other\\file.js"), null);
  } else {
    assert.equal(relativePath(parent.toUpperCase(), child), null);
  }
});
