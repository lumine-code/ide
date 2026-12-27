const { describe, beforeEach, it, mock } = require("node:test");
const assert = require("node:assert/strict");
describe("TypeScript display signatures in IDE hover", () => {
  let renderDocumentationCodeBlock;
  const source =
    "(method) Array<string>.filter(predicate: (value: string, index: number, array: string[]) => unknown, thisArg?: any): string[] (+1 overload)";

  beforeEach(async () => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;

    await lumine.packages.activatePackage("language-typescript");
    ({ renderDocumentationCodeBlock } = require("../../lib/documentation-code-block"));
  });

  const render = (text) =>
    renderDocumentationCodeBlock({ text, language: "typescript", scopeName: "source.ts" });

  it("renders the TypeScript server's JavaScript hover with actual TypeScript scopes", async () => {
    const ContextHelpProvider = require("../../lib/providers/context-help-provider");
    const value = `\`\`\`typescript\n${source}\n\`\`\`\n\nReturns matching elements.`;
    const provider = new ContextHelpProvider({
      addCapabilityFragment() {},
      allGrammarScopes: () => ["source.js"],
      uriForEditor: () => "file:///hover.js",
      activeSessionsForEditor: async () => [
        {
          supports: () => true,
          request: async () => ({ contents: { kind: "markdown", value } }),
        },
      ],
    });
    const result = await provider.getHelp(
      { getGrammar: () => ({ scopeName: "source.js" }) },
      { row: 0, column: 0 },
    );
    assert.equal(result.contents.value, value);
    const pre = await result.contents.renderCodeBlock({
      text: source,
      language: "typescript",
      scopeName: "source.ts",
    });
    assert.ok(pre, "Expected a rendered code block");
    assert.equal(pre.textContent, source);
    assert.notEqual(pre.querySelector(".syntax--source.syntax--ts"), null);
    assert.equal(pre.querySelector(".syntax--attribute-name.syntax--method").textContent, "filter");
    assert.deepEqual(
      [...pre.querySelectorAll(".syntax--variable.syntax--parameter")].map(
        (span) => span.textContent,
      ),
      ["predicate", "value", "index", "array", "thisArg"],
    );
    assert.deepEqual(
      [...pre.querySelectorAll(".syntax--type.syntax--predefined")].map((span) => span.textContent),
      ["string", "string", "number", "string", "unknown", "any", "string"],
    );
    assert.equal(pre.querySelector(".syntax--type.syntax--builtin").textContent, "Array");
    assert.equal(pre.querySelector(".syntax--constant.syntax--numeric"), null);
  });

  it("parses generic receivers and method parameters without splitting nested type names", async () => {
    const text =
      "(method) Box<(x: ns.Item) => ns.Result>.map<U extends { value: string }>(value: U): Promise<U> (+2 overloads)";
    const pre = await render(text);
    assert.ok(pre, "Expected a rendered code block");
    assert.equal(pre.textContent, text);
    assert.equal(pre.querySelector(".syntax--attribute-name.syntax--method").textContent, "map");
    assert.equal(pre.querySelector(".syntax--type.syntax--builtin").textContent, "Promise");
    assert.equal(pre.querySelector(".syntax--type.syntax--predefined").textContent, "string");
  });

  it("recognizes every method in an unlabeled this type, including the first", async () => {
    const text = `this: {
    initialize(): void;
    activate({ signal, cause }?: {}): void;
    deactivate(): void;
    deserializeAboutView(state: any): any;
    ensureModel(): any;
    createModel(): any;
}`;
    const pre = await render(text);
    assert.ok(pre, "Expected a rendered code block");
    assert.equal(pre.textContent, text);
    assert.deepEqual(
      [...pre.querySelectorAll(".syntax--attribute-name.syntax--method")].map(
        (span) => span.textContent,
      ),
      [
        "initialize",
        "activate",
        "deactivate",
        "deserializeAboutView",
        "ensureModel",
        "createModel",
      ],
    );
    assert.equal(
      pre.querySelector(".syntax--variable.syntax--language.syntax--this").textContent,
      "this",
    );
    assert.equal(pre.querySelector(".syntax--variable.syntax--parameter").textContent, "state");
    assert.deepEqual(
      [...pre.querySelectorAll(".syntax--type.syntax--predefined")].map((span) => span.textContent),
      ["void", "void", "void", "any", "any", "any", "any"],
    );
    assert.equal(pre.querySelector(".syntax--support.syntax--function"), null);
  });

  it("recognizes named and composite this types without reinterpreting source expressions", async () => {
    for (const text of ["this: Renderer", "this: Renderer | undefined", "this: Array<string>"]) {
      const pre = await render(text);
      assert.notEqual(pre, null, text);
      if (!pre) continue;
      assert.equal(pre.textContent, text);
      assert.equal(
        pre.querySelector(".syntax--variable.syntax--language.syntax--this").textContent,
        "this",
      );
      assert.notEqual(pre.querySelector(".syntax--support.syntax--storage"), null);
    }
    assert.equal(await render("this.initialize();"), null);
    assert.equal(await render("this: { initialize(: }"), null);
  });

  it("uses the same projection path for properties, parameters and function declarations", async () => {
    for (const [text, selector, expected] of [
      ["(property) Map<string, ns.Item>.size: number", ".syntax--attribute-name", "size"],
      ["(parameter) path: string", ".syntax--variable.syntax--parameter", "path"],
      [
        "(function) function read(path: string): Promise<string>",
        ".syntax--entity.syntax--function",
        "read",
      ],
      ["(alias) const count: number", ".syntax--variable.syntax--assignment", "count"],
    ]) {
      const pre = await render(text);
      assert.notEqual(pre, null, text);
      if (!pre) continue;
      assert.equal(pre.textContent, text);
      assert.equal(pre.querySelector(selector).textContent, expected);
    }
  });

  it("preserves literal content safely and disposes every temporary editor", async () => {
    const build = mock.method(lumine.workspace, "buildTextEditor");
    const text = '(property) Foo.text: "<tag>𐐀</tag>"';
    const pre = await render(text);
    assert.equal(pre.textContent, text);
    assert.equal(pre.querySelector("tag"), null);
    assert.equal(
      build.mock.calls.every((call) => call.result.isDestroyed()),
      true,
    );
  });

  it("declines malformed signatures, ordinary code and other languages", async () => {
    assert.equal(await render("(method) Array<string>.filter(value: ):"), null);
    assert.equal(await render("const values: string[] = [];"), null);
    assert.equal(
      await renderDocumentationCodeBlock({ text: source, scopeName: "source.js" }),
      null,
    );
    assert.equal(
      await renderDocumentationCodeBlock({ text: source, scopeName: "source.cs" }),
      null,
    );
  });
});
