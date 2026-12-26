// The two selector shapes verified against real servers.
const RUFF_SYNC = { notebookSelector: [{ cells: [{ language: "python" }] }], save: false };
const BASEDPYRIGHT_SYNC = {
  notebookSelector: [
    {
      notebook: { scheme: "file", notebookType: "jupyter-notebook" },
      cells: [{ language: "python" }],
    },
  ],
  save: true,
};

module.exports = { RUFF_SYNC, BASEDPYRIGHT_SYNC };
