const { Emitter } = require("lumine");
const { pathToUri } = require("../../lib/protocol/converters");

function makeManager(session) {
  const emitter = new Emitter();
  return {
    fragments: [],
    addCapabilityFragment(fragment) {
      this.fragments.push(fragment);
    },
    allGrammarScopes: () => ["source.js"],
    editorsForSession: () => lumine.workspace.getTextEditors(),
    editorsForAdapter: () => lumine.workspace.getTextEditors(),
    uriForEditor(editor) {
      const file = editor.getPath?.();
      return file ? pathToUri(file) : null;
    },
    activeSessionForFeature: async () => session,
    onDidRequestRefresh: (fn) => emitter.on("refresh", fn),
    onDidChangeSession: (fn) => emitter.on("session", fn),
    onDidChangeFeatures: (fn) => emitter.on("features", fn),
    onDidChangeCapabilities: (fn) => emitter.on("capabilities", fn),
    requestRefresh: (target, kind) => emitter.emit("refresh", { session: target, kind }),
    changeSession: (target, state) => emitter.emit("session", { session: target, state }),
    changeCapabilities: (target) => emitter.emit("capabilities", { session: target }),
    changeFeatures: (adapter) => emitter.emit("features", { adapter }),
  };
}

function makeSession(respond = () => null, capabilities = {}) {
  let next;
  return {
    state: "running",
    capabilities,
    supports: () => true,
    capabilityOptions(method) {
      if (method === "textDocument/codeLens") return capabilities.codeLensProvider;
      if (method === "textDocument/semanticTokens") return capabilities.semanticTokensProvider;
    },
    requests: [],
    // Wait for the provider to reach the wire before cancelling or overtaking it.
    holdNextRequest() {
      if (next) throw new Error("The previous request has not been sent yet");
      const sent = Promise.withResolvers();
      const reply = Promise.withResolvers();
      next = { sent, reply };
      return { sent: sent.promise, resolve: reply.resolve };
    },
    request(method, params, options) {
      const request = { method, params, options };
      this.requests.push(request);
      if (next) {
        const { sent, reply } = next;
        next = null;
        sent.resolve(request);
        return reply.promise;
      }
      return Promise.resolve(respond(method, params, options));
    },
  };
}

module.exports = { makeManager, makeSession };
