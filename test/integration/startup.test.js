const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");

describe("IDE startup boundaries", () => {
  it("initializes one requested provider before a complete, repeatable server handshake", async (t) => {
    let main = (await lumine.packages.activatePackage("ide")).mainModule;
    try {
      const facade = main.provideCodeLens();
      const changed = t.mock.fn();
      const subscription = facade.onDidInvalidate(changed);
      assert.equal(main.manager._controllerHost, undefined);
      const lens = main.ensureProviders("codeLensProvider").codeLensProvider;
      assert.ok(!main.symbolProvider && !main.completionProvider);
      lens.invalidate();
      assert.equal(changed.mock.callCount(), 1);
      const capabilities = main.manager.buildClientCapabilities();
      assert.equal(main.codeLensProvider, lens);
      assert.ok(main.symbolProvider && main.completionProvider);
      assert.deepEqual(main.manager.buildClientCapabilities(), capabilities);
      lens.invalidate();
      assert.equal(changed.mock.callCount(), 2);
      subscription.dispose();
      await lumine.packages.deactivatePackage("ide");
      main = (await lumine.packages.activatePackage("ide")).mainModule;
      assert.deepEqual(main.manager.buildClientCapabilities(), capabilities);
      assert.notEqual(main.codeLensProvider, lens);
      assert.throws(() => facade.codeLenses(), { name: "AbortError" });
    } finally {
      await lumine.packages.deactivatePackage("ide");
    }
  });

  it("registers managed adapters without loading session, edit or installation runtimes", () => {
    const deferredModules = [
      require.resolve("../../lib/server-session"),
      require.resolve("../../lib/session/session-controller"),
      require.resolve("../../lib/workspace/workspace-edits"),
      require.resolve("../../lib/documents/workspace-documents"),
      require.resolve("../../lib/diagnostics/diagnostic-scope-cache"),
      require.resolve("../../lib/servers/server-activity"),
      require.resolve("../../lib/protocol/converters"),
      require.resolve("../../lib/diagnostics/linter-messages"),
      require.resolve("../../lib/language-ids"),
      require.resolve("../../lib/protocol/capabilities"),
      require.resolve("../../lib/server-resolver"),
      require.resolve("../../lib/managed-servers"),
      require.resolve("../../lib/installation/installation-store"),
      require.resolve("../../lib/installation/installation-controller"),
      require.resolve("../../lib/combined-signal"),
      require.resolve("../../lib/workspace/file-operation-preparation"),
      require.resolve("../../lib/workspace/workspace-file-operations-runtime"),
      require.resolve("../../lib/language-server-manager-runtime"),
      require.resolve("../../lib/completion-provider"),
      require.resolve("../../lib/providers/inline-completion-provider"),
      require.resolve("../../lib/providers/signature-provider"),
      require.resolve("../../lib/documentation-code-block"),
      require.resolve("../../lib/workspace/workspace-file-operations"),
      require.resolve("../../lib/diagnostics/linter-bridge"),
      require.resolve("../../lib/diagnostics/linter-bridge-runtime"),
      require.resolve("../../lib/adapter-selection"),
      require.resolve("../../lib/workspace/file-watchers"),
      require.resolve("../../lib/providers/provider-characters"),
    ];
    const script = `
const assert = require("node:assert/strict");
const Module = require("node:module");
const api = require(${JSON.stringify(require.resolve("lumine"))});
const originalLoad = Module._load;
Module._load = function(specifier, ...args) {
  return specifier === "lumine" ? api : originalLoad.call(this, specifier, ...args);
};
const subscribe = () => new api.Disposable();
global.lumine = {
  config: { get: () => undefined, onDidChange: subscribe, onDidChangeConfiguration: subscribe },
  commands: { add: subscribe, invalidateAvailability() {} },
  grammars: { onDidAddGrammar: subscribe, onDidUpdateGrammar: subscribe, onDidRemoveGrammar: subscribe },
  project: { getPaths: () => [], onDidChangePaths: subscribe, onDidChangeFiles: subscribe, onDidInvalidateFiles: subscribe },
  workspace: { getTextEditors: () => [], observeTextEditors: subscribe, observeTextEditorBuffers: subscribe },
  window: { onWillDestroy: subscribe },
};
(async () => {
  const main = require(${JSON.stringify(require.resolve("../../lib/main"))});
  main.initialize();
  main.activate();
  await Promise.resolve();
  assert.equal(main.manager._fileOperations, null);
  const busySignal = {};
  main.manager.setBusySignal(busySignal);
  assert.equal(main.manager._busySignal, busySignal);
  assert.equal(main.manager._activity, null);
  main.manager.setBusySignal(null);
  const completion = main.provideAutocomplete();
  const inlineCompletion = main.provideInlineCompletion();
  const signature = main.provideHoverSignature();
  assert.deepEqual([...completion.triggerCharacters], []);
  assert.equal(inlineCompletion.canProvideInlineCompletions({}), false);
  inlineCompletion.onDidInvalidateInlineCompletions(() => {}).dispose();
  assert.deepEqual([...signature.triggerCharacters], []);
  assert.deepEqual([...signature.retriggerCharacters], []);
  main.manager.sessions.set("metadata", {
    state: "running",
    capabilityOptions: method => method === "textDocument/completion"
      ? { triggerCharacters: [".", ":", "."] }
      : { triggerCharacters: ["("], retriggerCharacters: [","] },
  });
  assert.deepEqual([...completion.triggerCharacters], [".", ":"]);
  assert.deepEqual([...signature.triggerCharacters], ["("]);
  assert.deepEqual([...signature.retriggerCharacters], [","]);
  main.manager.sessions.clear();
  assert.notEqual(main._providersReady, true);
  let beforeStep, afterStep;
  main.manager.setFileOperationsExecutor({
    onWillExecuteStep(callback) { beforeStep = callback; return new api.Disposable(); },
    onDidExecuteStep(callback) { afterStep = callback; return new api.Disposable(); },
  });
  assert.equal(typeof beforeStep, "function");
  assert.equal(typeof afterStep, "function");
  const service = main.provideIde();
  assert.equal(main.provideIde(), service);
  const adapter = {
    id: "startup-test", displayName: "Startup Test", grammarScopes: ["source.startup"],
    resolveServer: async () => null,
    managedServer: { source: "npm", packages: ["startup-test"], module: "server.js" },
  };
  const registered = service.registerAdapter(adapter);
  assert.equal(main.manager.adapters.get(adapter.id), adapter);
  const budgetPath = ${JSON.stringify(require.resolve("../../lib/documents/document-budget"))};
  assert.equal(require.cache[budgetPath], undefined);
  assert.equal(service.getDocumentAvailability(null).reason, "closed");
  assert.ok(require.cache[budgetPath]);
  assert.equal(main.manager.budgetSubscription, undefined);
  assert.equal(main.managedServers, undefined);
  let delegates = 0;
  const linterConnection = main.consumeLinterRegistry(() => {
    delegates++;
    return { dispose() {} };
  });
  assert.equal(delegates, 1);
  assert.equal(require.cache[${JSON.stringify(require.resolve("../../lib/workspace/workspace-paths"))}], undefined);
  const projectDiagnostics = service.createProjectDiagnostics("startup-test", { setAllMessages() {} });
  projectDiagnostics.setAllMessages([]);
  projectDiagnostics.dispose();
  main.manager.fileOperations.routeEvents([{ action: "updated", path: "C:/startup/test.js" }]);
  linterConnection.dispose();
  registered.dispose();
  await main.deactivate();
  assert.throws(() => service.getSessions(), { name: "AbortError" });
  assert.throws(() => completion.triggerCharacters, { name: "AbortError" });
  for (const filename of ${JSON.stringify(deferredModules)}) {
    assert.equal(require.cache[filename], undefined, filename + " loaded before an IDE operation");
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
`;
    const result = spawnSync(process.execPath, ["-e", script], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
      encoding: "utf8",
      timeout: 15000,
      windowsHide: true,
    });
    assert.equal(result.status, 0, result.stderr || result.error?.message);
  });
});
