const { describe, beforeEach, mock, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const ProviderFacades = require("../../lib/providers/provider-facades");

describe("Provider facade activation ownership", () => {
  let main, first, fresh, providers;
  beforeEach(() => {
    const result3 = [];
    const result2 = [];
    const result = [];
    providers = {
      codeFormatProvider: {
        canFormat: mock.fn(async () => true),
        formatFile: mock.fn(async () => result),
      },
      codeLensProvider: {
        codeLenses: mock.fn(async () => result2),
        resolveCodeLens: mock.fn(async () => null),
      },
      semanticTokensProvider: {
        semanticTokensInRange: mock.fn(async () => result3),
      },
    };
    main = {
      activationGeneration: 1,
      manager: { allGrammarScopes: () => ["source.js"] },
      ensureProviders: mock.fn(() => providers),
    };
    first = new ProviderFacades(main);
  });
  afterEach(() => {
    first.dispose();
    fresh?.dispose();
  });

  it("skips lazy provider activation for an already cancelled Hyperclick lookup", async () => {
    const suggestion = await first.hyperclick.getSuggestionForWord(
      {},
      "link",
      [
        [0, 0],
        [0, 4],
      ],
      {
        signal: AbortSignal.abort(),
      },
    );
    assert.equal(suggestion, undefined);
    assert.equal(main.ensureProviders.mock.callCount(), 0);
  });

  it("prevents retained formatting and invalidating services from reaching a later activation", async () => {
    const oldFormatting = first.codeFormatFile;
    const oldCodeLens = first.codeLens;
    const oldSemanticTokens = first.semanticTokens;
    first.dispose();
    main.activationGeneration++;
    fresh = new ProviderFacades(main);

    for (const invoke of [
      () => first.autocomplete.getSuggestionPreview({}),
      () => oldFormatting.canFormat({}),
      () => oldFormatting.formatEntireFile({}),
      () => oldCodeLens.codeLenses({}),
      () => oldCodeLens.resolveCodeLens({}),
      () => oldSemanticTokens.semanticTokensInRange({}, [0, 1]),
      () =>
        first.hyperclick.getSuggestionForWord({}, "link", [
          [0, 0],
          [0, 4],
        ]),
    ]) {
      assert.throws(invoke, (error) => error.name === "AbortError");
    }
    assert.equal(main.ensureProviders.mock.callCount(), 0);

    assert.equal(await fresh.codeFormatFile.canFormat({}), true);
    assert.deepEqual(await fresh.codeFormatFile.formatEntireFile({}), []);
    assert.deepEqual(await fresh.codeLens.codeLenses({}), []);
    assert.equal(fresh.codeLens.preserveMarkerOnReuse, true);
    assert.equal(await fresh.codeLens.resolveCodeLens({}), null);
    assert.deepEqual(await fresh.semanticTokens.semanticTokensInRange({}, [0, 1]), []);
    assert.notEqual(providers.codeFormatProvider.canFormat.mock.callCount(), 0);
    assert.notEqual(providers.codeLensProvider.codeLenses.mock.callCount(), 0);
  });

  it("checks the activation generation even before an old facade has been disposed", () => {
    main.activationGeneration++;
    assert.throws(
      () => first.codeLens.codeLenses({}),
      (error) => error.name === "AbortError",
    );
    assert.equal(main.ensureProviders.mock.callCount(), 0);
  });
});
