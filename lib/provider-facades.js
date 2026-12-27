const { CompositeDisposable, Disposable } = require("lumine");

// A service belongs to one activation. A callback retained by a consumer after
// its edge disappears must never act on a subsequently activated manager.
function createIdeService(owner) {
  const manager = owner.manager;
  const generation = owner.activationGeneration;
  const methods = {
    getServerResolver: () => manager.serverResolver,
    registerAdapter: (adapter) => manager.registerAdapter(adapter),
    adaptersForEditor: (editor) => manager.adaptersForEditor(editor),
    getDocumentAvailability: (editor) => manager.documentAvailabilityForEditor(editor),
    onDidChangeDocumentAvailability: (callback) =>
      manager.onDidChangeDocumentAvailability(callback),
    onDidChangeAdapters: (fn) => manager.onDidChangeAdapters(fn),
    sessionForEditor: (editor) => manager.sessionForEditor(editor),
    activeSessionForEditor: (editor) => manager.activeSessionForEditor(editor),
    activeSessionsForEditor: (editor, options) => manager.activeSessionsForEditor(editor, options),
    requestForDocument: (editor, options) =>
      require("./document-request")(
        manager,
        editor,
        options,
        () =>
          owner.activationGeneration === generation &&
          owner.manager === manager &&
          !manager.tearingDown,
      ),
    activeSessionForFeature: (editor, method, feature) =>
      manager.activeSessionForFeature(editor, method, feature),
    getSessions: () => manager.allSessions(),
    onDidChangeSession: (fn) => manager.onDidChangeSession(fn),
    onDidChangeCapabilities: (fn) => manager.onDidChangeCapabilities(fn),
    onDidPublishDiagnostics: (fn) => manager.onDidPublishDiagnostics(fn),
    createProjectDiagnostics: (adapterId, delegate) => {
      const ProjectDiagnostics = require("./project-diagnostics");
      return new ProjectDiagnostics(manager, adapterId, delegate);
    },
    onDidChangeFeatures: (fn) => manager.onDidChangeFeatures(fn),
    featureEnabled: (adapter, feature, editor) => manager.featureEnabled(adapter, feature, editor),
    onDidLog: (fn) => manager.onDidLog(fn),
    request: (editor, method, params, options) =>
      manager.sessionForEditor(editor)?.request(method, params, options),
    restart: (session) => manager.restart(session),
    stop: (session) => manager.disconnect(session),
    getLog: (adapterId) => manager.getLog(adapterId),
    // Managed servers. An adapter reaches for these to offer an install where
    // it would otherwise only report the server missing; the same calls back
    // the Manage Servers list.
    reportMissingServer: (adapterId, options) => owner.reportMissingServer(adapterId, options),
    installServer: (adapterId, options) => owner.installServer(adapterId, options),
    updateServer: (adapterId, options) => owner.updateServer(adapterId, options),
    uninstallServer: (adapterId, options) => owner.uninstallServer(adapterId, options),
    managedServer: (adapterId) =>
      owner.ensureManagedServers().installFor(manager.adapters.get(adapterId)),
    serverInstallationStatus: (adapterId) =>
      owner.ensureManagedServers().installationStatus(adapterId),
    onDidChangeServerInstallation: (fn) => owner.ensureManagedServers().onDidChangeInstallation(fn),
    applyWorkspaceEdit: (edit, label, session) => manager.applyWorkspaceEdit(edit, label, session),
    willCreateFiles: (payload) => manager.willCreateFiles(payload),
    willRenameFiles: (payload) => manager.willRenameFiles(payload),
    willDeleteFiles: (payload) => manager.willDeleteFiles(payload),
    didCreateFiles: (payload) => manager.didCreateFiles(payload),
    didRenameFiles: (payload) => manager.didRenameFiles(payload),
    didDeleteFiles: (payload) => manager.didDeleteFiles(payload),
    // Notebook documents. `openNotebookDocument` is the bridge a notebook UI
    // drives — jupyter-view itself — and the rest of LSP follows:
    // sync, routing of the cell editors through every provider, and cell
    // diagnostics landing against the notebook.
    openNotebookDocument: (descriptor) => owner.ensureNotebookDocuments().open(descriptor),
    adaptersForNotebook: (filePath) => owner.notebookDocuments?.adaptersForNotebook(filePath) ?? [],
    cellUri: (notebookPath, cellId) => require("./converters").cellUri(notebookPath, cellId),
    parseCellUri: (uri) => require("./converters").parseCellUri(uri),
    openNotebook: (session, notebook, cells) => session.openNotebook(notebook, cells),
    changeNotebook: (session, notebook, change) => session.changeNotebook(notebook, change),
    saveNotebook: (session, notebook) => session.saveNotebook(notebook),
    closeNotebook: (session, notebook, cells) => session.closeNotebook(notebook, cells),
  };
  return {
    supportsNotebookTextSources: true,
    supportsManagedNpmOverrides: true,
    supportsInstallServerNpmOverrides: true,
    ...Object.fromEntries(
      Object.entries(methods).map(([name, method]) => [
        name,
        (...args) => {
          if (
            owner.activationGeneration !== generation ||
            owner.manager !== manager ||
            manager.tearingDown
          )
            throw new DOMException("The ide service is no longer active", "AbortError");
          return method(...args);
        },
      ]),
    ),
  };
}

function providerCharacters(manager, method, key) {
  const characters = new Set();
  for (const session of manager?.allSessions() || []) {
    if (session.state !== "running") continue;
    for (const character of session.capabilityOptions(method)?.[key] || [])
      characters.add(character);
  }
  return characters;
}

class Relay {
  constructor() {
    this.listeners = new Set();
  }

  subscribe(callback) {
    this.listeners.add(callback);
    return new Disposable(() => this.listeners.delete(callback));
  }

  emit(value) {
    for (const callback of [...this.listeners]) callback(value);
  }

  clear() {
    this.listeners.clear();
  }
}

// Stable service objects published synchronously during package activation.
// Their shape is sufficient for consumer-side validation and registration;
// provider modules are reached only when a consumer performs real work.
module.exports = class ProviderFacades {
  constructor(main) {
    this.main = main;
    this.generation = main.activationGeneration;
    this.connections = null;
    this.relays = {
      inlineCompletion: new Relay(),
      symbols: new Relay(),
      workspaceSymbols: new Relay(),
      codeLens: new Relay(),
      inlayHints: new Relay(),
      semanticTokens: new Relay(),
    };

    const provider = (name) => this.provider(name);
    const grammarScopes = () => this.activeMain().manager?.allGrammarScopes() ?? [];
    const characters = (method, key) => providerCharacters(this.activeMain().manager, method, key);

    this.autocomplete = {
      scopeSelector: ".source, .text",
      inclusionPriority: 2,
      suggestionPriority: 2,
      excludeLowerPriority: false,
      filterSuggestions: true,
      get triggerCharacters() {
        return characters("textDocument/completion", "triggerCharacters");
      },
      getSuggestions: (...args) => provider("completionProvider").getSuggestions(...args),
      getSuggestionDetailsOnSelect: (...args) =>
        provider("completionProvider").getSuggestionDetailsOnSelect(...args),
      onDidInsertSuggestion: (...args) =>
        provider("completionProvider").onDidInsertSuggestion(...args),
    };
    this.inlineCompletion = {
      name: "Language Server",
      packageName: "ide",
      priority: 2,
      canProvideInlineCompletions: (editor) =>
        Boolean(
          editor &&
          !editor.isReadOnly?.() &&
          this.activeMain()
            .manager?.peekSessionsForEditor(editor)
            .some(
              (session) =>
                session.state === "running" &&
                session.supports("textDocument/inlineCompletion", editor),
            ),
        ),
      onDidInvalidateInlineCompletions: (callback) =>
        this.relays.inlineCompletion.subscribe(callback),
      getInlineCompletions: (...args) =>
        provider("inlineCompletionProvider").getInlineCompletions(...args),
    };

    this.documentSymbols = {
      name: "Language Server",
      packageName: "ide",
      onDidInvalidateDocumentSymbols: (callback) => this.relays.symbols.subscribe(callback),
      getDocumentSymbolSources: (...args) =>
        provider("symbolProvider").getDocumentSymbolSources(...args),
      getDocumentSymbols: (...args) => provider("symbolProvider").getDocumentSymbols(...args),
    };
    this.workspaceSymbols = {
      name: "Language Server",
      packageName: "ide",
      onDidInvalidateWorkspaceSymbols: (callback) =>
        this.relays.workspaceSymbols.subscribe(callback),
      searchWorkspaceSymbols: (...args) =>
        provider("symbolProvider").searchWorkspaceSymbols(...args),
    };
    this.definitions = {
      name: "Language Server",
      packageName: "ide",
      canProvideDefinitions: (...args) => provider("symbolProvider").canProvideDefinitions(...args),
      getDefinitions: (...args) => provider("symbolProvider").getDefinitions(...args),
    };

    this.contextHelp = {
      name: "Language Server",
      packageName: "ide",
      priority: 2,
      get grammarScopes() {
        return grammarScopes();
      },
      getHelp: (...args) => provider("contextHelpProvider").getHelp(...args),
    };

    this.signature = {
      name: "Language Server",
      packageName: "ide",
      priority: 2,
      get grammarScopes() {
        return grammarScopes();
      },
      get triggerCharacters() {
        return characters("textDocument/signatureHelp", "triggerCharacters");
      },
      get retriggerCharacters() {
        return characters("textDocument/signatureHelp", "retriggerCharacters");
      },
      getSignature: (...args) => provider("signatureProvider").getSignature(...args),
    };

    this.codeFormatRange = this.codeFormatFacade("formatRange", "formatCode", grammarScopes, {
      formatCodeRanges: (...args) => provider("codeFormatProvider").formatRanges(...args),
    });
    this.codeFormatFile = this.codeFormatFacade("formatFile", "formatEntireFile", grammarScopes);
    this.codeFormatOnType = this.codeFormatFacade(
      "formatOnType",
      "formatAtPosition",
      grammarScopes,
      { keepCursorPosition: false },
    );
    this.codeFormatOnSave = this.codeFormatFacade("formatOnSave", "formatOnSave", grammarScopes);

    this.references = {
      name: "Language Server",
      packageName: "ide",
      get grammarScopes() {
        return grammarScopes();
      },
      isEditorSupported: (editor) => !!this.activeMain().manager?.adapterForEditor(editor),
      findReferences: (...args) => provider("referencesProvider").findReferences(...args),
    };

    this.refactor = {
      priority: 2,
      packageName: "ide",
      get grammarScopes() {
        return grammarScopes();
      },
      rename: (...args) => provider("refactorProvider").rename(...args),
      prepareRename: (...args) => provider("refactorProvider").prepareRename(...args),
    };

    this.intentions = {
      get grammarScopes() {
        return grammarScopes();
      },
      getIntentions: (...args) => provider("intentionsProvider").getIntentions(...args),
    };

    this.codeLens = this.invalidatingFacade({
      relay: this.relays.codeLens,
      providerName: "codeLensProvider",
      operation: "codeLenses",
      grammarScopes,
      extraMethods: ["resolveCodeLens"],
    });
    this.inlayHints = this.invalidatingFacade({
      relay: this.relays.inlayHints,
      providerName: "inlayHintsProvider",
      operation: "inlayHints",
      grammarScopes,
    });
    this.semanticTokens = this.invalidatingFacade({
      relay: this.relays.semanticTokens,
      providerName: "semanticTokensProvider",
      operation: "semanticTokens",
      grammarScopes,
      extraMethods: ["semanticTokensInRange"],
    });

    this.hyperclick = {
      priority: 2,
      providerName: "ide",
      getSuggestionForWord: (editor, _text, range, { signal } = {}) => {
        if (signal?.aborted) return Promise.resolve();
        return provider("documentFeatures").documentLink(editor, range, signal);
      },
    };
  }

  get ide() {
    return (this._ide ??= createIdeService(this.activeMain()));
  }

  activeMain() {
    if (!this.main || this.main.activationGeneration !== this.generation)
      throw new DOMException("The ide provider is no longer active", "AbortError");
    return this.main;
  }

  provider(name) {
    return this.activeMain().ensureProviders()[name];
  }

  codeFormatFacade(providerMethod, serviceMethod, grammarScopes, extra = {}) {
    return {
      priority: 2,
      packageName: "ide",
      get grammarScopes() {
        return grammarScopes();
      },
      canFormat: (editor, request) =>
        this.provider("codeFormatProvider").canFormat(editor, providerMethod, request),
      [serviceMethod]: (...args) => this.provider("codeFormatProvider")[providerMethod](...args),
      ...extra,
    };
  }

  invalidatingFacade({ relay, providerName, operation, grammarScopes, extraMethods = [] }) {
    const facade = {
      name: "Language Server",
      packageName: "ide",
      priority: 2,
      get grammarScopes() {
        return grammarScopes();
      },
      onDidInvalidate: (callback) => relay.subscribe(callback),
      [operation]: (...args) => this.provider(providerName)[operation](...args),
    };
    for (const method of extraMethods) {
      facade[method] = (...args) => this.provider(providerName)[method](...args);
    }
    return facade;
  }

  connect(main = this.main) {
    this.disconnect();
    this.connections = new CompositeDisposable(
      main.inlineCompletionProvider.onDidInvalidate((event) =>
        this.relays.inlineCompletion.emit(event),
      ),
      main.symbolProvider.onDidInvalidateDocumentSymbols((event) =>
        this.relays.symbols.emit(event),
      ),
      main.symbolProvider.onDidInvalidateWorkspaceSymbols((event) =>
        this.relays.workspaceSymbols.emit(event),
      ),
      main.codeLensProvider.onDidInvalidate((event) => this.relays.codeLens.emit(event)),
      main.inlayHintsProvider.onDidInvalidate((event) => this.relays.inlayHints.emit(event)),
      main.semanticTokensProvider.onDidInvalidate((event) =>
        this.relays.semanticTokens.emit(event),
      ),
    );
  }

  disconnect() {
    this.connections?.dispose();
    this.connections = null;
  }

  dispose() {
    this.disconnect();
    for (const relay of Object.values(this.relays)) relay.clear();
    this._ide = null;
    this.main = null;
  }
};

Object.defineProperty(module.exports, "providerCharacters", { value: providerCharacters });
