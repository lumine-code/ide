const { describe, beforeEach, afterEach, it, mock } = require("node:test");
const assert = require("node:assert/strict");
describe("Python signatures in hover documentation", () => {
  let items, renderDocumentationCodeBlock;

  beforeEach(async () => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;

    await lumine.packages.activatePackage("language-python");
    ({ renderDocumentationCodeBlock } = require("../../lib/documentation-code-block"));
    items = [];
  });

  afterEach(() => {
    for (const item of items) {
      for (const element of item.querySelectorAll("lumine-text-editor"))
        element.getModel().destroy();
      item.remove();
    }
  });

  async function render(source, language = "python") {
    const scopeName = language.includes(".")
      ? language
      : lumine.grammars.treeSitterGrammarForLanguageString(language)?.scopeName;
    const signature = await renderDocumentationCodeBlock({
      text: source,
      scopeName,
    });
    const item = document.createElement("div");
    if (signature) item.appendChild(signature);
    items.push(item);
    return item;
  }

  it("colors every constructor parameter consistently and preserves the class signature", async () => {
    const source = `class WindBridgeZ(
    q_pe: Unknown,
    α: Unknown,
    β: int,
    b_tot: float,
    d_tot: float,
    c_s: float = 1,
    c_d: float = 1,
    e_w: float = 0.25
)`;
    const item = await render(source);
    const signature = item.querySelector("pre");
    assert.notEqual(signature, null);
    if (!signature) return;
    assert.equal(signature.textContent, source);
    assert.deepEqual(
      [...signature.querySelectorAll(".syntax--variable.syntax--parameter.syntax--function")].map(
        (span) => span.textContent,
      ),
      ["q_pe", "α", "β", "b_tot", "d_tot", "c_s", "c_d", "e_w"],
    );
    assert.equal(signature.querySelector(".syntax--storage.syntax--class").textContent, "class");
    assert.equal(
      signature.querySelector(".syntax--entity.syntax--class").textContent,
      "WindBridgeZ",
    );
    assert.equal(signature.querySelector(".syntax--inherited-class"), null);
  });

  it("keeps nested annotations, defaults and all parameter names in their own roles", async () => {
    const source = `class DynSchema(
    common: Store,
    groups: dict[int, Store],
    lanes: dict[tuple[str, int], Store],
    models: bool = False,
    subs: bool = False
)`;
    const item = await render(source, "py");
    const signature = item.querySelector("pre");
    assert.notEqual(signature, null);
    if (!signature) return;
    assert.equal(signature.textContent, source);
    assert.deepEqual(
      [...signature.querySelectorAll(".syntax--variable.syntax--parameter.syntax--function")].map(
        (span) => span.textContent,
      ),
      ["common", "groups", "lanes", "models", "subs"],
    );
    assert.equal(
      signature.querySelectorAll(".syntax--constant.syntax--builtin.syntax--false").length,
      2,
    );
  });

  it("leaves real class declarations to the ordinary Python renderer", async () => {
    const source = "class Derived(Base):\n    pass";
    const item = await render(source);
    assert.equal(item.childElementCount, 0);
  });

  it("assigns Python definition scopes to labeled method signatures", async () => {
    const source = `(method) def _cache_input(
    mechanics: MechanicsSnapshot,
    family_batches: Mapping[str, FamilyInputBatch],
    point_idxs: IntArray | None = None
) -> CacheInput`;
    const item = await render(source);
    const signature = item.querySelector("pre");
    assert.notEqual(signature, null);
    if (!signature) return;
    assert.equal(signature.textContent, source);
    assert.equal(signature.querySelector(".syntax--storage.syntax--function").textContent, "def");
    assert.equal(
      signature.querySelector(".syntax--entity.syntax--name.syntax--function").textContent,
      "_cache_input",
    );
    assert.deepEqual(
      [...signature.querySelectorAll(".syntax--variable.syntax--parameter.syntax--function")].map(
        (span) => span.textContent,
      ),
      ["mechanics", "family_batches", "point_idxs"],
    );
    assert.equal(signature.querySelector(".syntax--function-annotation").textContent, "->");
    assert.equal(
      [...signature.querySelectorAll(".syntax--support.syntax--storage.syntax--type")].some(
        (span) => span.textContent === "CacheInput",
      ),
      true,
    );
  });

  it("uses the same grammar for function signatures with optional labels and async", async () => {
    for (const source of [
      "def calculate(α: float) -> float",
      "(function) def calculate(α: float) -> float",
      "(method) async def calculate(α: float) -> float",
    ]) {
      const signature = (await render(source)).querySelector("pre");
      assert.notEqual(signature, null, source);
      if (!signature) continue;
      assert.equal(signature.textContent, source);
      assert.equal(signature.querySelector(".syntax--storage.syntax--function").textContent, "def");
      assert.equal(
        signature.querySelector(".syntax--entity.syntax--name.syntax--function").textContent,
        "calculate",
      );
      assert.equal(
        signature.querySelector(".syntax--variable.syntax--parameter.syntax--function").textContent,
        "α",
      );
      if (source.includes("async")) {
        assert.equal(
          signature.querySelector(".syntax--keyword.syntax--async").textContent,
          "async",
        );
      }
    }
  });

  it("colors completion signatures with omitted parameters and nested callable return types", async () => {
    const source = `def limit(
    id: Unknown | None = None,
    func: Unknown | None = None,
    ...
) -> ((cls: Unknown) -> Unknown) | ((get: Unknown) -> ((cls: Unknown) -> Unknown)) | Unknown`;
    const signature = (await render(source)).querySelector("pre");
    assert.notEqual(signature, null);
    if (!signature) return;
    assert.equal(signature.textContent, source);
    assert.equal(signature.querySelector(".syntax--storage.syntax--function").textContent, "def");
    assert.equal(
      signature.querySelector(".syntax--entity.syntax--name.syntax--function").textContent,
      "limit",
    );
    assert.deepEqual(
      [...signature.querySelectorAll(".syntax--variable.syntax--parameter.syntax--function")].map(
        (span) => span.textContent,
      ),
      ["id", "func", "get"],
    );
    assert.equal(
      signature.querySelectorAll(".syntax--variable.syntax--language.syntax--cls").length,
      2,
    );
    assert.equal(signature.querySelectorAll(".syntax--function-annotation").length, 4);
    const unknowns = document.createTreeWalker(signature, NodeFilter.SHOW_TEXT);
    let node;
    let unknownCount = 0;
    while ((node = unknowns.nextNode())) {
      if (!node.textContent.includes("Unknown")) continue;
      unknownCount += node.textContent.match(/Unknown/g).length;
      assert.notEqual(
        node.parentElement.closest(".syntax--support.syntax--storage.syntax--type"),
        null,
      );
    }
    assert.equal(unknownCount, 8);
  });

  it("keeps callable annotations, Unicode parameters and string defaults in their grammar roles", async () => {
    const source = `def transform(
    callback: (α: tuple[int, str], β: str = "(..., ->)") -> list[Result] = None,
    value: str = "...",
    ...,
    name: str = "(value: Broken) -> Fake"
) -> dict[str, (item: Entry) -> Output | None]`;
    const signature = (await render(source)).querySelector("pre");
    assert.notEqual(signature, null);
    if (!signature) return;
    assert.equal(signature.textContent, source);
    assert.deepEqual(
      [...signature.querySelectorAll(".syntax--variable.syntax--parameter.syntax--function")].map(
        (span) => span.textContent,
      ),
      ["callback", "α", "β", "value", "name", "item"],
    );
    assert.equal(signature.querySelectorAll(".syntax--function-annotation").length, 3);
    // Token boundaries may split a quote from its contents. Assert the exact
    // contiguous source covered by the string scope, independent of spans.
    const leaves = document.createTreeWalker(signature, NodeFilter.SHOW_TEXT);
    const strings = [];
    let leaf;
    let current = "";
    while ((leaf = leaves.nextNode())) {
      if (leaf.parentElement.closest(".syntax--string.syntax--quoted")) {
        current += leaf.textContent;
      } else if (current) {
        strings.push(current.trimEnd());
        current = "";
      }
    }
    if (current) strings.push(current.trimEnd());
    assert.deepEqual(strings, ['"(..., ->)"', '"..."', '"(value: Broken) -> Fake"']);
  });

  it("rejects malformed callable displays rather than assigning guessed scopes", async () => {
    const source = "def broken(callback: (value: ) -> Unknown, ...) -> Result";
    assert.equal((await render(source)).childElementCount, 0);
  });

  it("keeps complete function declarations on the ordinary Python renderer", async () => {
    const source = "def calculate(value: float) -> float:\n    return value";
    const item = await render(source);
    assert.equal(item.childElementCount, 0);
  });

  it("preserves Unicode, string defaults and copyable text without retaining the parser editor", async () => {
    const build = mock.method(lumine.workspace, "buildTextEditor");
    const source = 'class R(𝛼: str = "<tag>(α)</tag>", *, β: int = 2)';
    const item = await render(source, "source.python");
    const signature = item.querySelector("pre");
    assert.equal(signature.textContent, source);
    assert.equal(signature.querySelector("tag"), null);
    assert.equal(signature.querySelector(".syntax--entity.syntax--class").textContent, "R");
    assert.deepEqual(
      [...signature.querySelectorAll(".syntax--variable.syntax--parameter.syntax--function")].map(
        (span) => span.textContent,
      ),
      ["𝛼", "β"],
    );
    assert.notEqual(build.mock.callCount(), 0);
    assert.equal(
      build.mock.calls.every((call) => call.result.isDestroyed()),
      true,
    );
  });

  it("falls back to the ordinary code block when the signature cannot be parsed", async () => {
    const build = mock.method(lumine.workspace, "buildTextEditor");
    const source = "class Broken(value: )";
    const item = await render(source);
    assert.equal(item.childElementCount, 0);
    assert.equal(build.mock.calls[0].result.isDestroyed(), true);
  });

  it("keeps class-like code in other languages on the ordinary renderer", async () => {
    const source = "class Example(value: Type)";
    const item = await render(source, "text");
    assert.equal(item.childElementCount, 0);
  });
});
