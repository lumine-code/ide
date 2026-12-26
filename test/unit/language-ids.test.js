const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

const { languageIdForEditor } = require("../../lib/language-ids");

describe("languageIdForEditor", () => {
  const editorWith = (scopeName, name, filePath) => ({
    getGrammar: () => ({ scopeName, name }),
    getPath: () => filePath,
  });
  for (const [scope, name, id] of [
    ["source.python", "Python", "python"],
    ["source.js", "JavaScript", "javascript"],
    ["text.tex.latex", "LaTeX", "latex"],
  ]) {
    it("maps " + scope + " through the language ID table", () => {
      assert.equal(languageIdForEditor({}, editorWith(scope, name)), id);
    });
  }
  it("prefers the adapter scope override, then the table, then the blanket id", () => {
    const adapter = {
      languageId: "blanket",
      languageIdForScope: (scope) => (scope === "source.custom" ? "custom" : undefined),
    };
    assert.equal(languageIdForEditor(adapter, editorWith("source.custom", "Custom")), "custom");
    assert.equal(languageIdForEditor(adapter, editorWith("source.python", "Python")), "python");
    assert.equal(languageIdForEditor(adapter, editorWith("source.unknown", "Unknown")), "blanket");
    assert.equal(languageIdForEditor({}, editorWith("source.unknown", "Unknown")), "unknown");
  });
  it("distinguishes JSX files that share the JavaScript grammar scope", () => {
    assert.equal(
      languageIdForEditor({}, editorWith("source.js", "JavaScript", "view.jsx")),
      "javascriptreact",
    );
    assert.equal(
      languageIdForEditor({}, editorWith("source.js", "JavaScript", "module.mjs")),
      "javascript",
    );
  });
  it("hands the editor and file path to an adapter scope override", () => {
    const editor = editorWith("source.js", "JavaScript", "component.jsx");
    const adapter = {
      languageIdForScope: (scope, context) =>
        scope === "source.js" && context.editor === editor && context.filePath.endsWith(".jsx")
          ? "adapter-jsx"
          : undefined,
    };
    assert.equal(languageIdForEditor(adapter, editor), "adapter-jsx");
  });
});
