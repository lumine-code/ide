const { describe, beforeEach, it, mock } = require("node:test");
const assert = require("node:assert/strict");
describe("Python doctest documentation blocks", () => {
  let renderDocumentationCodeBlock, adapter;

  beforeEach(async () => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;

    await lumine.packages.activatePackage("language-python");
    ({ renderDocumentationCodeBlock } = require("../../lib/documentation-code-block"));
    adapter = require("../../spec/helpers/documentation-adapter")();
  });

  const render = (text, options = {}) =>
    renderDocumentationCodeBlock(
      { text, language: "", scopeName: "text.plain", ...options },
      adapter,
    );

  function expectNeutralText(pre, text) {
    const start = pre.textContent.lastIndexOf(text);
    assert.ok(start >= 0);
    if (start < 0) return;
    const end = start + text.length;
    const walker = document.createTreeWalker(pre, NodeFilter.SHOW_TEXT);
    let offset = 0;
    let node;
    while ((node = walker.nextNode())) {
      const nextOffset = offset + node.textContent.length;
      if (offset < end && nextOffset > start) {
        assert.equal(node.parentElement.className, "syntax--source syntax--python", text);
      }
      offset = nextOffset;
    }
  }

  it("recognizes an unlabeled docstring example and keeps prompts and output copyable", async () => {
    const source = `>>> from bacadra import units as U
>>>
>>> # direct unit usage
>>> length = 5 * U.m
>>> print(length)
5 m`;
    const build = mock.method(lumine.workspace, "buildTextEditor");
    const pre = await render(source);
    assert.ok(pre, "Expected a rendered code block");
    assert.equal(pre.textContent, source);
    assert.equal(pre.querySelector(".syntax--keyword.syntax--import").textContent, "from");
    assert.equal(pre.querySelector(".syntax--comment").textContent, "# direct unit usage");
    assert.equal(pre.querySelector(".syntax--support.syntax--builtin").textContent, "print");
    assert.equal(pre.querySelector(".syntax--punctuation.syntax--prompt").textContent, ">>>");
    expectNeutralText(pre, "5 m");
    assert.equal(
      build.mock.calls.every((call) => call.result.isDestroyed()),
      true,
    );
  });

  it("parses continuation indentation while leaving transcript output neutral", async () => {
    const source = `>>> def twice(α):
...     return α * 2
...
>>> twice(3)
6
... output elided
>>> print("<tag>")
<tag>`;
    const pre = await render(source);
    assert.ok(pre, "Expected a rendered code block");
    assert.equal(pre.textContent, source);
    assert.equal(pre.querySelector(".syntax--storage.syntax--function").textContent, "def");
    assert.equal(pre.querySelector(".syntax--variable.syntax--parameter").textContent, "α");
    assert.equal(pre.querySelector(".syntax--keyword.syntax--return").textContent, "return");
    assert.equal(pre.querySelectorAll(".syntax--punctuation.syntax--prompt").length, 5);
    assert.equal(pre.querySelector("tag"), null);
    expectNeutralText(pre, "6\n... output elided");
    expectNeutralText(pre, "<tag>");
  });

  it("keeps lookalike prompts and Python-shaped stdout out of the grammar", async () => {
    const source = `>>> print(True)
...word
>>>> output
True
def fake(value):
>>> print(2)
2`;
    const pre = await render(source);
    assert.ok(pre, "Expected a rendered code block");
    assert.equal(pre.textContent, source);
    assert.equal(pre.querySelectorAll(".syntax--punctuation.syntax--prompt").length, 2);
    assert.equal(pre.querySelector(".syntax--entity.syntax--function"), null);
    expectNeutralText(pre, "...word\n>>>> output\nTrue\ndef fake(value):");
    expectNeutralText(pre, "2");
  });

  it("preserves leading indentation, CRLF and astral identifiers", async () => {
    const source = "  >>> 𝛼 = 2\r\n  >>> print(𝛼)\r\n  2";
    const pre = await render(source);
    assert.ok(pre, "Expected a rendered code block");
    assert.equal(pre.textContent, source);
    assert.equal(pre.querySelector(".syntax--constant.syntax--numeric").textContent, "2");
    assert.equal(pre.querySelector(".syntax--support.syntax--builtin").textContent, "print");
  });

  it("handles Python and console fences through the same projection", async () => {
    for (const options of [
      { language: "python", scopeName: "source.python" },
      { language: "py", scopeName: "source.python" },
      { language: "source.python.ipy", scopeName: "source.python.ipy" },
      { language: "pycon" },
      { language: "python-console" },
    ]) {
      const pre = await render(">>> print(2)\n2", options);
      assert.notEqual(pre, null, JSON.stringify(options));
      assert.equal(pre?.querySelector(".syntax--support.syntax--builtin")?.textContent, "print");
    }
  });

  it("leaves explicit text and other language fences to their renderer", async () => {
    for (const options of [
      { language: "text" },
      { language: "javascript", scopeName: "source.js" },
      { language: "bash", scopeName: "source.shell" },
    ]) {
      assert.equal(await render(">>> print(2)", options), null);
    }
    assert.equal(await render("Prose mentions >>> print(2).\n>>> print(2)"), null);
  });

  it("falls back safely for an unparseable transcript and destroys its temporary editor", async () => {
    const build = mock.method(lumine.workspace, "buildTextEditor");
    assert.equal(await render(">>> def broken(:\n...     pass"), null);
    assert.notEqual(build.mock.callCount(), 0);
    if (build.mock.callCount() > 0) assert.equal(build.mock.calls[0].result.isDestroyed(), true);
  });

  it("does not infer Python console syntax without the originating adapter", async () => {
    for (const language of ["", "pycon", "python-console", "python"]) {
      assert.equal(
        await renderDocumentationCodeBlock({
          text: ">>> print(2)\n2",
          language,
          scopeName: language === "python" ? "source.python" : "text.plain",
        }),
        null,
      );
    }
  });
});
