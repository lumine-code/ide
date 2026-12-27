const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const {
  notebookSyncMatches,
  selectorLanguages,
  diffCellOrder,
} = require("../../lib/notebooks/notebook-sync");
const { RUFF_SYNC, BASEDPYRIGHT_SYNC } = require("../../spec/helpers/notebook-selectors");

describe("notebook sync selectors", () => {
  const jupyterPython = {
    notebookType: "jupyter-notebook",
    cellLanguageIds: ["python"],
  };
  it("matches the cells-only shape ruff advertises", () => {
    assert.equal(notebookSyncMatches(RUFF_SYNC, jupyterPython), true);
    assert.equal(
      notebookSyncMatches(RUFF_SYNC, { ...jupyterPython, cellLanguageIds: ["r"] }),
      false,
    );
  });
  it("matches the notebook-plus-cells shape basedpyright advertises", () => {
    assert.equal(notebookSyncMatches(BASEDPYRIGHT_SYNC, jupyterPython), true);
    assert.equal(
      notebookSyncMatches(BASEDPYRIGHT_SYNC, {
        ...jupyterPython,
        notebookType: "other-notebook",
      }),
      false,
    );
  });
  it("declines a server that advertises no notebook sync at all", () => {
    assert.equal(notebookSyncMatches(undefined, jupyterPython), false);
    assert.equal(notebookSyncMatches({}, jupyterPython), false);
  });
  for (const entry of [null, false, 1, [], {}, { notebook: [] }, { cells: {} }, { cells: null }]) {
    it(
      "ignores an invalid selector alongside valid cell selectors: " + JSON.stringify(entry),
      () => {
        const sync = { notebookSelector: [entry, ...RUFF_SYNC.notebookSelector] };
        assert.equal(notebookSyncMatches(sync, jupyterPython), true);
        assert.equal(
          notebookSyncMatches(sync, { ...jupyterPython, cellLanguageIds: ["r"] }),
          false,
        );
        assert.deepEqual([...selectorLanguages(sync, jupyterPython)], ["python"]);
      },
    );
  }
  it("honors notebook globs and wildcard filters", () => {
    const wildcard = {
      notebookSelector: [
        {
          notebook: { notebookType: "*", scheme: "*", pattern: "**/books/**" },
          cells: [{ language: "*" }],
        },
      ],
    };
    assert.equal(
      notebookSyncMatches(wildcard, {
        ...jupyterPython,
        filePath: path.join("C:", "work", "books", "one.ipynb"),
      }),
      true,
    );
    assert.equal(
      notebookSyncMatches(wildcard, {
        ...jupyterPython,
        filePath: path.join("C:", "work", "notes", "one.ipynb"),
      }),
      false,
    );
  });
  it("matches parentheses literally in notebook paths supplied to server filters", () => {
    const options = {
      notebookSelector: [{ notebook: { pattern: "**/(books)/*.ipynb" } }],
    };
    assert.equal(
      notebookSyncMatches(options, { ...jupyterPython, filePath: "work/(books)/one.ipynb" }),
      true,
    );
    assert.equal(
      notebookSyncMatches(options, { ...jupyterPython, filePath: "work/books/one.ipynb" }),
      false,
    );
  });
  it("unites cell languages only across selectors matching this notebook", () => {
    const options = {
      notebookSelector: [
        { notebook: "jupyter-notebook", cells: [{ language: "python" }] },
        { notebook: "jupyter-notebook", cells: [{ language: "javascript" }] },
        { notebook: "quarto", cells: [{ language: "r" }] },
      ],
    };
    const context = {
      notebookType: "jupyter-notebook",
      filePath: path.join("C:", "work", "one.ipynb"),
      cellLanguageIds: ["javascript"],
    };
    assert.equal(notebookSyncMatches(options, context), true);
    assert.deepEqual([...selectorLanguages(options, context)], ["python", "javascript"]);
    assert.equal(notebookSyncMatches(options, { ...context, cellLanguageIds: ["r"] }), false);
  });
});

describe("diffCellOrder", () => {
  it("reports no change for identical orders", () => {
    const diff = diffCellOrder(["a", "b"], ["a", "b"]);
    assert.equal(diff.changed, false);
    assert.deepEqual(diff.added, []);
    assert.deepEqual(diff.removed, []);
  });
  it("reconstructs every ordering and membership change among three cells", () => {
    const orders = [
      "",
      "a",
      "b",
      "c",
      "ab",
      "ac",
      "ba",
      "bc",
      "ca",
      "cb",
      "abc",
      "acb",
      "bac",
      "bca",
      "cab",
      "cba",
    ].map((ids) => Object.freeze([...ids]));
    for (const previous of orders) {
      for (const next of orders) {
        const { changed, splice, added, removed } = diffCellOrder(previous, next);
        const result = previous.toSpliced(splice.start, splice.deleteCount, ...splice.ids);
        assert.deepEqual(result, next);
        assert.equal(changed, previous.join("") !== next.join(""));
        assert.deepEqual(
          added,
          next.filter((id) => !previous.includes(id)),
        );
        assert.deepEqual(
          removed,
          previous.filter((id) => !next.includes(id)),
        );
      }
    }
  });
  it("expresses an append as a tail splice", () => {
    const diff = diffCellOrder(["a"], ["a", "b"]);
    assert.deepEqual(diff.splice, { start: 1, deleteCount: 0, ids: ["b"] });
    assert.deepEqual(diff.added, ["b"]);
  });
  it("expresses a removal as a deleting splice", () => {
    const diff = diffCellOrder(["a", "b", "c"], ["a", "c"]);
    assert.deepEqual(diff.splice, { start: 1, deleteCount: 1, ids: [] });
    assert.deepEqual(diff.removed, ["b"]);
  });
  it("expresses a reorder without opening or closing anything", () => {
    const diff = diffCellOrder(["a", "b", "c"], ["c", "a", "b"]);
    assert.deepEqual(diff.added, []);
    assert.deepEqual(diff.removed, []);
    assert.equal(diff.changed, true);
    assert.equal(diff.splice.start, 0);
    assert.equal(diff.splice.deleteCount, 3);
    assert.deepEqual(diff.splice.ids, ["c", "a", "b"]);
  });
});
