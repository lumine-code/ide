const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { mergeHoverValues, splitSections } = require("../../lib/providers/hover-merge");

describe("hover merging", () => {
  it("splits fenced blocks and prose into sections", () => {
    const sections = splitSections("intro\n\n```py\nfoo()\n\nbar()\n```\n\ntail");
    // A blank line inside a fence does not end the block.
    assert.deepEqual(sections, ["intro", "```py\nfoo()\n\nbar()\n```", "tail"]);
  });

  it("keeps everything when servers say different things", () => {
    assert.equal(
      mergeHoverValues(["the type", "the lint rule"]),
      "the type\n\n---\n\nthe lint rule",
    );
  });

  it("drops a repeated section but keeps what only one server adds", () => {
    const checker = "```python\n(function) load(path: str) -> str\n```\n\nReads the file.";
    const linter = "```python\n(function) load(path: str) -> str\n```\n\nPLW1514: no encoding.";
    assert.equal(
      mergeHoverValues([checker, linter]),
      "```python\n(function) load(path: str) -> str\n```\n\nReads the file.\n\n---\n\nPLW1514: no encoding.",
    );
  });

  it("matches sections across differences in fencing and whitespace", () => {
    // The same signature, once fenced and once as bare prose with padding.
    assert.equal(
      mergeHoverValues(["```ts\nconst x: number\n```", "const   x:  number"]),
      "```ts\nconst x: number\n```",
    );
  });

  it("omits a server whose every section was already said", () => {
    assert.equal(mergeHoverValues(["shared", "shared"]), "shared");
  });

  it("treats horizontal rules as section boundaries rather than content", () => {
    assert.equal(mergeHoverValues(["a\n\n---\n\nb", "b"]), "a\n\nb");
  });

  it("ignores empty answers", () => {
    assert.equal(mergeHoverValues([null, "", "only"]), "only");
    assert.equal(mergeHoverValues([]), "");
  });

  it("reports the original owner of surviving sections after deduplication", () => {
    const sections = [];
    mergeHoverValues([null, "```python\nshared()\n```", "shared()\n\nunique"], {
      onSection: (section, index) => sections.push({ section, index }),
    });
    assert.deepEqual(sections, [
      { section: "```python\nshared()\n```", index: 1 },
      { section: "unique", index: 2 },
    ]);
  });
});
