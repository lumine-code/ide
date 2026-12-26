const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { useServerFixture, receivedMessages } = require("../../spec/helpers/server-fixture");

const fixture = useServerFixture();

it("honors dynamic registrations in supports()", async () => {
  const session = await fixture.startSession({ capabilities: { hoverProvider: true } });
  await session.request("test/notify", {
    jsonrpc: "2.0",
    id: 999,
    method: "client/registerCapability",
    params: {
      registrations: [
        {
          id: "reg-1",
          method: "textDocument/formatting",
          registerOptions: { documentSelector: [{ language: "python" }] },
        },
      ],
    },
  });
  await globalThis.conditionPromise(() => fixture.manager.dynamicCapabilities.has(session));
  const pythonEditor = {
    getGrammar: () => ({ scopeName: "source.python", name: "Python" }),
    getPath: () => path.join(fixture.tempDir, "x.py"),
  };
  const jsEditor = {
    getGrammar: () => ({ scopeName: "source.js", name: "JavaScript" }),
    getPath: () => path.join(fixture.tempDir, "x.js"),
  };
  assert.equal(session.supports("textDocument/formatting", pythonEditor), true);
  assert.equal(session.supports("textDocument/formatting", jsEditor), false);
  assert.equal(session.supports("textDocument/hover", jsEditor), true);
  assert.equal(session.supports("textDocument/rename", jsEditor), false);
});

it("tells the two hierarchies apart in supports()", async () => {
  // Both are prepared by their own request and answered by their own
  // provider field, so a server that offers one must not appear to offer
  // the other. Only the `prepare` methods are mapped: the follow-up
  // requests are what a server registers dynamically under, and denying
  // those here would deny exactly the servers that register that way.
  const session = await fixture.startSession({ capabilities: { callHierarchyProvider: true } });
  const editor = {
    getGrammar: () => ({ scopeName: "source.js", name: "JavaScript" }),
    getPath: () => path.join(fixture.tempDir, "x.js"),
  };
  assert.equal(session.supports("textDocument/prepareCallHierarchy", editor), true);
  assert.equal(session.supports("textDocument/prepareTypeHierarchy", editor), false);
});

it("resolves capability options from a dynamic registration, then the static one", async () => {
  // Tinymist declares no semantic-token capability statically and registers
  // one instead, so its legend is reachable only through the registration.
  // Read from `capabilities` alone it is absent, and the feature renders
  // nothing while looking perfectly healthy.
  const legend = { tokenTypes: ["keyword"], tokenModifiers: [] };
  const session = await fixture.startSession({
    capabilities: { completionProvider: { triggerCharacters: ["."] } },
  });
  await session.request("test/notify", {
    jsonrpc: "2.0",
    id: 998,
    method: "client/registerCapability",
    params: {
      registrations: [
        { id: "reg-tokens", method: "textDocument/semanticTokens", registerOptions: { legend } },
      ],
    },
  });
  await globalThis.conditionPromise(() => fixture.manager.dynamicCapabilities.has(session));

  assert.equal(session.capabilities.semanticTokensProvider, undefined);
  assert.deepEqual(session.capabilityOptions("textDocument/semanticTokens").legend, legend);
  // The static capability still answers where there is no registration.
  assert.deepEqual(session.capabilityOptions("textDocument/completion").triggerCharacters, ["."]);
  // `true` says "served, with nothing to configure", which is not options.
  assert.equal(session.capabilityOptions("textDocument/hover"), undefined);
});

// Pyright wedges permanently on a cancelled find-all-references: the next one
// fails with "this._token.cancel is not a function" for the life of the
// server. Both methods here are ones a server supersedes or completes on its
// own, so there is nothing to gain by asking it to stop.
describe("cancelling an in-flight request", () => {
  for (const [method, options, notify] of [
    ["textDocument/references", {}, false],
    ["workspace/executeCommand", {}, false],
    ["textDocument/hover", {}, true],
    ["textDocument/references", { cancelOnServer: true }, true],
  ]) {
    const action = notify ? "sends $/cancelRequest for " : "silently abandons ";
    it(action + method + (options.cancelOnServer ? " on explicit request" : ""), async () => {
      const session = await fixture.startSession({ hang: [method] });
      const controller = new AbortController();
      const pending = session.request(method, {}, { signal: controller.signal, ...options });
      await globalThis.conditionPromise(
        async () => (await receivedMessages(session)).some((message) => message.method === method),
        method + " to reach the server",
      );
      controller.abort();
      await pending.catch(() => {});
      // The abort listener writes cancellation before this round trip.
      const received = await receivedMessages(session);
      assert.equal(
        received.some((message) => message.method === "$/cancelRequest"),
        notify,
      );
    });
  }
});
