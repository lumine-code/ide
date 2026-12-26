const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const ContextHelpProvider = require("../../lib/context-help-provider");

describe("IDE context-help rendering through the tooltip", () => {
  let editor, registration, documentationPackage;

  beforeEach(async () => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;

    globalThis.attachToDOM(lumine.views.getView(lumine.workspace));
    await lumine.packages.activatePackage("language-javascript");
    await lumine.packages.activatePackage("language-typescript");
    await lumine.packages.activatePackage("language-python");
    documentationPackage = await lumine.packages.activatePackage("documentation-view");
    await lumine.packages.activatePackage("hover");
    editor = await lumine.workspace.open("hover.js");
    editor.setText("values.filter(Boolean)");
    editor.setCursorBufferPosition([0, 9]);
  });

  afterEach(async () => {
    registration?.dispose();
    await lumine.packages.deactivatePackage("hover");
    await lumine.packages.deactivatePackage("documentation-view");
    editor?.destroy();
  });

  async function show(language, text, { panel = false } = {}) {
    const value = `\`\`\`${language}\n${text}\n\`\`\`\n\nDocumentation stays intact.`;
    const provider = new ContextHelpProvider({
      addCapabilityFragment() {},
      allGrammarScopes: () => ["source.js"],
      uriForEditor: () => "file:///hover.js",
      activeSessionsForEditor: async () => [
        {
          adapter: require("../../spec/helpers/documentation-adapter")(),
          supports: () => true,
          request: async () => ({ contents: { kind: "markdown", value } }),
        },
      ],
    });
    registration = documentationPackage.mainModule.consumeContextHelp(provider);
    if (panel) {
      const main = documentationPackage.mainModule;
      const result = await main
        .provideContextHelpRegistry()
        .request(editor, editor.getCursorBufferPosition());
      const view = await main.provideContextHelpPanel().show(result);
      return view.element;
    }
    lumine.commands.dispatch(editor.getElement(), "hover:toggle");
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      const overlay = editor
        .getOverlayDecorations()
        .find((decoration) => decoration.getProperties().class === "hover-overlay");
      if (overlay) return overlay.getProperties().item;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error("IDE hover did not render");
  }

  it("uses TypeScript scopes for a TypeScript signature returned about JavaScript", async () => {
    const source =
      "(method) Array<string>.filter(predicate: (value: string) => unknown, thisArg?: any): string[] (+1 overload)";
    const item = await show("typescript", source);
    const pre = item.querySelector("pre");
    assert.notEqual(pre, null);
    if (!pre) return;
    assert.equal(pre.textContent, source);
    assert.notEqual(pre.querySelector(".syntax--source.syntax--ts"), null);
    assert.equal(pre.querySelector(".syntax--variable.syntax--parameter").textContent, "predicate");
    assert.equal(pre.querySelector(".syntax--type.syntax--predefined").textContent, "string");
    assert.ok(item.textContent.includes("Documentation stays intact."));
  });

  it("renders the same projected documentation in the retained panel without a tooltip", async () => {
    const source = "(method) Array<string>.filter(predicate: (value: string) => unknown): string[]";
    const item = await show("typescript", source, { panel: true });
    const pre = item.querySelector("pre");
    assert.notEqual(pre, null);
    if (!pre) return;
    assert.equal(pre.textContent, source);
    assert.equal(pre.querySelector(".syntax--attribute-name.syntax--method").textContent, "filter");
    assert.equal(pre.querySelector(".syntax--variable.syntax--parameter").textContent, "predicate");
    assert.ok(item.textContent.includes("Documentation stays intact."));
    assert.equal(
      editor
        .getOverlayDecorations()
        .some((decoration) => decoration.getProperties().class === "hover-overlay"),
      false,
    );
  });

  it("retains Python signature highlighting through the same language-neutral service", async () => {
    const source = "(method) def _cache_input(value: IntArray | None) -> CacheInput";
    const item = await show("python", source);
    const pre = item.querySelector("pre");
    assert.notEqual(pre, null);
    if (!pre) return;
    assert.equal(pre.textContent, source);
    assert.equal(pre.querySelector(".syntax--storage.syntax--function").textContent, "def");
    assert.equal(pre.querySelector(".syntax--entity.syntax--function").textContent, "_cache_input");
  });

  it("renders Python console examples with continuation prompts and neutral output", async () => {
    const source = `>>> def double(value):
...     return value * 2
...
>>> double(3)
6
>>> # another example
>>> double(4)
8`;
    const item = await show("pycon", source);
    const pre = item.querySelector("pre");
    assert.notEqual(pre, null);
    if (!pre) return;
    assert.equal(pre.textContent, source);
    assert.notEqual(pre.querySelector(".syntax--source.syntax--python"), null);
    assert.equal(pre.querySelector(".syntax--storage.syntax--function").textContent, "def");
    assert.equal(pre.querySelector(".syntax--entity.syntax--function").textContent, "double");
    assert.equal(pre.querySelector(".syntax--comment").textContent, "# another example");
    assert.deepEqual(
      [...pre.querySelectorAll(".syntax--punctuation.syntax--definition.syntax--prompt")].map(
        (span) => span.textContent,
      ),
      [">>>", "...", "...", ">>>", ">>>", ">>>"],
    );
    assert.deepEqual(
      [...pre.querySelectorAll(".syntax--constant.syntax--numeric")].map(
        (span) => span.textContent,
      ),
      ["2", "3", "4"],
    );
    assert.ok(item.textContent.includes("Documentation stays intact."));
  });

  it("renders an unlabeled this type as method declarations through the IDE provider", async () => {
    const source = "this: { initialize(): void; activate(): void; }";
    const item = await show("typescript", source);
    const pre = item.querySelector("pre");
    assert.notEqual(pre, null);
    if (!pre) return;
    assert.equal(pre.textContent, source);
    assert.deepEqual(
      [...pre.querySelectorAll(".syntax--attribute-name.syntax--method")].map(
        (span) => span.textContent,
      ),
      ["initialize", "activate"],
    );
  });
});
