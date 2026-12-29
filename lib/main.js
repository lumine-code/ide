const { CompositeDisposable, Disposable, ServiceSelection } = require("lumine");

class ServerStatusView {
  constructor({ manager, onDidClick, context }) {
    this.manager = manager;
    this.onDidClick = onDidClick;
    this.subscriptions = new CompositeDisposable();

    this.element = (context?.document ?? document).createElement("status-bar-tile");
    this.element.classList.add("ide-server-status");
    this.element.setAttribute("data-context-menu-boundary", "");
    // Keep an empty label and an uninitialized failure badge off the bar.
    // The theme gives the tile a flex display that overrides `hidden`.
    this.element.style.display = "none";

    this.icon = document.createElement("span");
    this.icon.classList.add("icon", "icon-radio-tower");
    this.element.appendChild(this.icon);

    this.label = document.createElement("span");
    this.label.classList.add("ide-server-label");
    this.element.appendChild(this.label);

    this.failed = document.createElement("span");
    this.failed.classList.add("ide-server-failed", "icon", "icon-alert");
    this.element.appendChild(this.failed);

    // One plain line per server. The tooltip re-appends its item node every
    // time it opens, so the content is mutated in place rather than the tooltip
    // being disposed and added again on each update.
    this.tooltipContent = document.createElement("div");
    this.tooltipContent.classList.add("ide-server-tooltip");
    this.tooltip = lumine.tooltips.add(this.element, {
      title: () => this.tooltipContent.textContent,
      html: false,
      keyBindingCommand: "ide:servers",
      keyBindingTarget: this.element,
    });

    const clickHandler = (event) => {
      if (event.button !== 0 || (process.platform === "darwin" && event.ctrlKey)) return;
      event.preventDefault();
      this.onDidClick?.(this.element);
    };
    this.element.addEventListener("click", clickHandler);
    this.subscriptions.add(
      new Disposable(() => this.element.removeEventListener("click", clickHandler)),
    );

    // Sessions appearing and disappearing are not signalled apart from their
    // state changes, so every event recomputes the whole list from the manager
    // instead of trying to diff it.
    this.subscriptions.add(
      this.manager.onDidChangeSession(() => this.update()),
      lumine.config.observe("ide.statusBar.enabled", (enabled) => {
        this.enabled = enabled !== false;
        if (this.enabled) this.update();
        else this.element.style.display = "none";
      }),
    );
  }

  // A restart reports stopping, stopped, and running within one tick; batching
  // collapses that burst into a single write.
  update() {
    if (!this.enabled || this.updateSubscription) return;
    this.updateSubscription = lumine.views.updateDocument(() => {
      this.updateSubscription = null;
      if (this.enabled) this.render(this.manager.allSessions());
    });
  }

  render(sessions) {
    let failed = 0,
      starting = 0;
    for (const session of sessions) {
      if (session.state === "failed") failed++;
      else if (session.state === "starting") starting++;
    }
    if (this.element.style.display) this.element.style.display = "";
    if (
      this.sessionCount === sessions.length &&
      this.failedCount === failed &&
      this.startingCount === starting
    )
      return;
    if (this.sessionCount !== sessions.length) {
      this.sessionCount = sessions.length;
      this.label.textContent = `IDE (${sessions.length})`;
    }
    if (this.failedCount !== failed) {
      this.failedCount = failed;
      this.failed.textContent = failed ? String(failed) : "";
      this.failed.hidden = failed === 0;
      this.element.classList.toggle("has-failed", failed > 0);
    }
    this.startingCount = starting;
    this.element.classList.toggle("has-starting", starting > 0);

    const states = [];
    if (starting) states.push(`${starting} starting`);
    if (failed) states.push(`${failed} failed`);
    this.tooltipContent.textContent = sessions.length
      ? `${sessions.length} language server${sessions.length === 1 ? "" : "s"}${states.length ? ` (${states.join(", ")})` : ""}. Click to view servers.`
      : "No language servers running. Click to view servers.";
  }

  destroy() {
    this.updateSubscription?.dispose();
    this.updateSubscription = null;
    this.subscriptions.dispose();
    this.tooltip?.dispose();
    this.tooltip = null;
    this.element.remove();
  }
}

// Keep the package entry point cheap. These modules own protocol adapters,
// child-process management, and UI views; loading them while the package is
// merely being discovered made every cold activation pay for all of them.
// `ensureProviderFacades()` publishes the synchronous service surface; the
// feature graph itself crosses the `ensureProviders()` boundary only for a
// language-server handshake or an actual operation.

let LanguageServerManager = null;

function getLanguageServerManager() {
  return (LanguageServerManager ||= require("./language-server-manager"));
}

// A request before the first server handshake needs just its own provider.
// The handshake itself still advertises all capabilities.
const providerFactories = {
  completionProvider(main) {
    const CompletionProvider = require("./completion-provider");
    const suggestionList = main.autocompleteSuggestionListSelection;
    return new CompletionProvider(main.manager, {
      activateSuggestionList: (editor) => suggestionList?.current?.activate(editor),
      toggleSignatureHelp: (editor) => main.hoverEdges?.at(-1)?.service.toggleSignatureHelp(editor),
    });
  },
  inlineCompletionProvider: (main) =>
    new (require("./providers/inline-completion-provider"))(main.manager),
  symbolProvider: (main) => new (require("./providers/symbol-provider"))(main.manager),
  contextHelpProvider: (main) => new (require("./providers/context-help-provider"))(main.manager),
  signatureProvider: (main) => new (require("./providers/signature-provider"))(main.manager),
  codeFormatProvider: (main) => new (require("./providers/code-format-provider"))(main.manager),
  referencesProvider: (main) => new (require("./providers/references-provider"))(main.manager),
  refactorProvider: (main) => new (require("./providers/refactor-provider"))(main.manager),
  intentionsProvider: (main) => new (require("./providers/intentions-provider"))(main.manager),
  codeLensProvider: (main) => new (require("./providers/code-lens-provider"))(main.manager),
  inlayHintsProvider: (main) => new (require("./providers/inlay-hints-provider"))(main.manager),
  semanticTokensProvider: (main) =>
    new (require("./providers/semantic-tokens-provider"))(main.manager),
  documentFeatures: (main) => new (require("./documents/document-features"))(main.manager),
};

function registerPreferredService(owner, field, service, select) {
  const edges = (owner[field] ??= []);
  const edge = { service };
  edges.push(edge);
  const release = () => {
    const index = edges.indexOf(edge);
    if (index < 0) return;
    const wasCurrent = owner[field] === edges && index === edges.length - 1;
    edges.splice(index, 1);
    if (wasCurrent) select?.(edges.at(-1)?.service ?? null);
  };
  try {
    select?.(service);
  } catch (error) {
    const failures = [error];
    try {
      release();
    } catch (rollbackError) {
      failures.push(rollbackError);
    }
    if (failures.length > 1)
      throw new AggregateError(failures, "Unable to connect service or restore its provider", {
        cause: error,
      });
    throw error;
  }
  return new Disposable(release);
}

module.exports = {
  provideBackgroundTips() {
    return {
      packageName: "ide",
      tips: [
        "{% if keys['ide:servers'] %}You can see every language server that is running, and restart any of them, with {{ 'ide:servers' | keystroke }}{% else %}Lumine speaks the Language Server Protocol. Install an ide package for your language to get completions, diagnostics, and go-to-definition.{% endif %}",
      ],
    };
  },

  activationGeneration: 0,
  // Load only the manager's registration and document bookkeeping. Sessions,
  // protocol capabilities, resolution and workspace edits load on first use.
  initialize() {
    getLanguageServerManager();
  },
  ensureProviderFacades() {
    if (!this._providerFacades) {
      const ProviderFacades = require("./providers/provider-facades");
      this._providerFacades = new ProviderFacades(this);
      for (const name of Object.keys(providerFactories))
        if (this[name]) this._providerFacades.connect(name, this[name]);
    }
    return this._providerFacades;
  },
  ensureNotebookDocuments() {
    if (this.notebookDocuments) return this.notebookDocuments;
    if (!this.manager) throw new Error("ide notebooks require an active manager");
    const NotebookDocuments = require("./notebooks/notebook-documents");
    this.notebookDocuments = new NotebookDocuments(this.manager);
    this.manager.setNotebookDocuments(this.notebookDocuments);
    return this.notebookDocuments;
  },
  ensureManagedServers({ sweep = false } = {}) {
    if (this.managedServers) {
      if (sweep && !this._managedServersSwept) {
        this.sweepManagedServers(this.managedServers);
        this._managedServersSwept = true;
      }
      return this.managedServers;
    }
    if (!this.manager) throw new Error("ide server management requires an active manager");
    const ManagedServers = require("./managed-servers");
    this.managedServers = new ManagedServers(this.manager);
    this.manager.setManagedServers(this.managedServers);
    if (sweep) {
      // A stage or backup left by a killed install would otherwise sit in the
      // storage directory for good; nothing has been launched from it yet.
      this.sweepManagedServers(this.managedServers);
      this._managedServersSwept = true;
    }
    return this.managedServers;
  },
  sweepManagedServers(managed) {
    managed.sweep().catch((error) => {
      if (!managed.disposed && error?.name !== "AbortError")
        lumine.notifications.addError("Could not recover language server installations", {
          detail: error.message,
          persistent: true,
        });
    });
  },
  ensureCustomServers({ signal } = {}) {
    if (this._customServersReady) return this._customServersReady;
    if (!this.manager) throw new Error("custom servers require an active manager");
    const manager = this.manager;
    const generation = this.activationGeneration;
    const controller = (this._customServersController = new AbortController());
    const bootstrapSignal = signal
      ? AbortSignal.any([signal, controller.signal])
      : controller.signal;
    const CustomServers = require("./servers/custom-servers");
    const customServers = (this.customServers = new CustomServers(this.manager));
    // Publish the promise before calling activate(): load() registers adapters
    // synchronously, and that registration can schedule a reattach which asks
    // for the same bootstrap again.
    let resolveReady;
    let rejectReady;
    this._customServersReady = new Promise((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    Promise.resolve(customServers.activate({ signal: bootstrapSignal })).then(
      () => {
        if (
          this.activationGeneration !== generation ||
          this.manager !== manager ||
          customServers.disposed
        )
          rejectReady(new DOMException("Language server bootstrap was cancelled", "AbortError"));
        else resolveReady();
      },
      (error) => {
        if (this.customServers === customServers) {
          customServers.dispose();
          this.customServers = null;
          this._customServersReady = null;
          this._customServersController = null;
        }
        rejectReady(error);
      },
    );
    return this._customServersReady;
  },
  async withCustomServers(action) {
    const generation = this.activationGeneration;
    try {
      await this.ensureCustomServers();
      if (generation === this.activationGeneration) return action();
    } catch (error) {
      if (error.name !== "AbortError") throw error;
    }
  },
  ensureProviders(requested) {
    if (this._providersReady) return this;
    if (!this.manager) throw new Error("ide providers require an active manager");
    for (const name of requested ? [requested] : Object.keys(providerFactories)) {
      if (this[name]) continue;
      const provider = (this[name] = providerFactories[name](this));
      this._providerFacades?.connect(name, provider);
    }
    if (!requested) this._providersReady = true;
    return this;
  },
  activate({ signal } = {}) {
    const generation = ++this.activationGeneration;
    signal?.throwIfAborted();
    this.autocompleteSuggestionListSelection = new ServiceSelection();
    const manager = (this.manager = new (getLanguageServerManager())());
    const busy = new ServiceSelection({
      onDidChange: (service) => manager.setBusySignal(service ?? null, busy),
    });
    this.busySelection = busy;
    manager.setFileOperationsExecutor(this.fileOperationsExecutor || null);
    manager.setCapabilityInitializer(() => this.ensureProviders());
    manager.setAdapterInitializer(() => this.ensureCustomServers());
    manager.setManagedServersInitializer(() => this.ensureManagedServers());
    // The manager's activation observes every open editor and project root.
    // Constructing it is part of the synchronous service contract, but the
    // observer sweep can wait until the current package batch has completed.
    queueMicrotask(() => {
      if (generation !== this.activationGeneration || this.manager !== manager) return;
      manager.activate();
    });
    this.uiSubscriptions = new CompositeDisposable();
    this.uiSubscriptions.add(
      this.manager.onDidExhaustRestarts(({ session }) => this.reportServerGaveUp(session)),
      this.manager.onDidChangeSession(() => lumine.commands.invalidateAvailability()),
      this.manager.onDidChangeAdapters(() => lumine.commands.invalidateAvailability()),
      // A session exists only because resolveServer found something, so this is
      // the signal that the server is no longer missing. Re-arming the notice
      // means a later removal is reported once more instead of staying silent.
      this.manager.onDidChangeSession(({ session }) =>
        this.missingReported?.delete(session.adapter.id),
      ),
      lumine.commands.add("lumine-workspace", {
        "ide:servers": {
          description: "List the language servers now running, and act on one.",
          modal: "Servers",
          didDispatch: (event) =>
            this.withCustomServers(() => this.getSessionMenu(event.context?.window).toggle()),
        },
        "ide:manage-servers": {
          description: "Install, update or remove the servers the editor fetches.",
          modal: "Manage Servers",
          didDispatch: (event) =>
            this.withCustomServers(() => this.getManagedMenu(event.context?.window).toggle()),
        },
        "ide:show-problems": {
          description: "Open the panel listing every diagnostic the servers report.",
          isAvailable: () => this.linterHub?.canShowProjectView() === true,
          didDispatch: () => this.showProblems(),
        },
        "ide:restart": {
          description: "Restart the language server serving this file.",
          isAvailable: (event) =>
            this.manager.peekSessionsForEditor(this.editorForCommand(event)).length > 0,
          didDispatch: (event) => this.restart(event),
        },
        "ide:show-log": {
          description: "Open the log of what this file's server has sent and received.",
          isAvailable: (event) =>
            this.manager.peekSessionsForEditor(this.editorForCommand(event)).length > 0,
          didDispatch: (event) => this.showLog(event),
        },
        "ide:open-custom-servers-file": {
          description: "Open the file that declares your own server commands.",
          didDispatch: () => this.withCustomServers(() => this.customServers?.openFile()),
        },
      }),
      lumine.commands.add("lumine-text-editor:not([mini])", {
        "ide:fold-server-ranges": {
          description: "Fold every range the language server reports for this file.",
          didDispatch: (event) => {
            const editor = this.editorForCommand(event);
            if (editor)
              return this.ensureProviders("documentFeatures").documentFeatures.foldRanges(editor);
          },
        },
        "ide:expand-selection-range": {
          description: "Expand each selection to its next language-server range.",
          didDispatch: (event) => {
            const editor = this.editorForCommand(event);
            if (editor)
              return this.ensureProviders(
                "documentFeatures",
              ).documentFeatures.expandSelectionRanges(editor);
          },
        },
        "ide:select-linked-ranges": {
          description: "Select every range linked to the symbol under the cursor.",
          didDispatch: (event) => {
            const editor = this.editorForCommand(event);
            if (editor)
              return this.ensureProviders("documentFeatures").documentFeatures.selectLinkedRanges(
                editor,
              );
          },
        },
      }),
      lumine.commands.add("lumine-text-editor:not([mini]):not([readonly])", {
        "ide:format": {
          description: "Format this file with whatever its language server offers.",
          didDispatch: (event) => this.format(event),
        },
        "ide:color-presentation": {
          description: "Choose a language-server spelling for the color under the cursor.",
          modal: "Color Presentations",
          didDispatch: (event) => {
            const editor = this.editorForCommand(event);
            if (editor)
              return this.ensureProviders("documentFeatures").documentFeatures.colorPresentations(
                editor,
              );
          },
        },
      }),
    );
    signal?.throwIfAborted();
  },
  async deactivate() {
    this.activationGeneration++;
    this.autocompleteSuggestionListSelection?.dispose();
    this.autocompleteSuggestionListSelection = null;
    this.managedServers?.dispose();
    this.manager?.setAdapterInitializer(null);
    this.manager?.setManagedServersInitializer(null);
    // Before the manager stops the sessions: closing notebooks sends the
    // didClose notifications while the connections still exist.
    this.notebookDocuments?.dispose();
    this.notebookDocuments = null;
    this.treeFileOperationSubscriptions?.dispose();
    this.treeFileOperationSubscriptions = null;
    this.symbolProvider?.destroy();
    this.symbolProvider = null;
    this.codeLensProvider?.dispose();
    this.codeLensProvider = null;
    this.inlayHintsProvider?.dispose();
    this.inlayHintsProvider = null;
    this.semanticTokensProvider?.dispose();
    this.semanticTokensProvider = null;
    this.documentFeatures?.destroy();
    this.documentFeatures = null;
    this.completionProvider?.dispose();
    this.completionProvider = null;
    this.inlineCompletionProvider?.dispose();
    this.inlineCompletionProvider = null;
    this.contextHelpProvider = null;
    this.signatureProvider = null;
    this.codeFormatProvider = null;
    this.referencesProvider?.dispose();
    this.referencesProvider = null;
    this.refactorProvider = null;
    this.intentionsProvider = null;
    this._providerFacades?.dispose();
    this._providerFacades = null;
    this._customServersController?.abort();
    this._customServersController = null;
    this.customServers?.dispose();
    this.customServers = null;
    this._customServersReady = null;
    for (const record of this.sessionMenus?.values() ?? []) {
      record.lease.dispose();
      record.view.destroy();
    }
    this.sessionMenus?.clear();
    this._sessionMenu = null;
    for (const record of this.managedMenus?.values() ?? []) {
      record.lease.dispose();
      record.view.destroy();
    }
    this.managedMenus?.clear();
    this._managedMenu = null;
    this.managedServers = null;
    this._managedServersSwept = false;
    // The module object outlives a deactivate/activate cycle, so a Set left
    // here would silence the notice for the rest of the process — a reload
    // would look like the opt-out had been pressed.
    this.missingReported = null;
    // Before the manager stops every session: each stop reports a state change
    // the status item would render into a detached element.
    this.teardownStatusBar();
    this.hoverEdges = null;
    this.linterRegistryEdges = null;
    this.linterBridge?.dispose();
    this.linterBridge = null;
    const hadLinterHub = this.linterHub !== null;
    this.linterHubEdges = null;
    this.busySelection?.dispose();
    this.busySelection = null;
    this.codeFormatExecutorEdges = null;
    if (hadLinterHub) lumine.commands.invalidateAvailability();
    this.manager?.setBusySignal(null);
    this.fileOperationsExecutorEdges = null;
    this.uiSubscriptions?.dispose();
    await this.manager?.deactivate();
    this.manager = null;
    this._providersReady = false;
  },
  provideIde() {
    return this.ensureProviderFacades().ide;
  },
  provideAutocomplete() {
    return this.ensureProviderFacades().autocomplete;
  },
  provideInlineCompletion() {
    return this.ensureProviderFacades().inlineCompletion;
  },
  provideDocumentSymbolProvider() {
    return this.ensureProviderFacades().documentSymbols;
  },
  provideWorkspaceSymbolProvider() {
    return this.ensureProviderFacades().workspaceSymbols;
  },
  provideDefinitionProvider() {
    return this.ensureProviderFacades().definitions;
  },
  provideContextHelp() {
    return this.ensureProviderFacades().contextHelp;
  },
  provideHoverSignature() {
    return this.ensureProviderFacades().signature;
  },
  provideCodeFormatRange() {
    return this.ensureProviderFacades().codeFormatRange;
  },
  provideCodeFormatFile() {
    return this.ensureProviderFacades().codeFormatFile;
  },
  provideCodeFormatOnType() {
    return this.ensureProviderFacades().codeFormatOnType;
  },
  provideCodeFormatOnSave() {
    return this.ensureProviderFacades().codeFormatOnSave;
  },
  provideFindReferences() {
    return this.ensureProviderFacades().references;
  },
  provideRefactor() {
    return this.ensureProviderFacades().refactor;
  },
  provideIntentionsList() {
    return this.ensureProviderFacades().intentions;
  },
  provideCodeLens() {
    return this.ensureProviderFacades().codeLens;
  },
  provideInlayHints() {
    return this.ensureProviderFacades().inlayHints;
  },
  provideSemanticTokens() {
    return this.ensureProviderFacades().semanticTokens;
  },
  provideHyperclick() {
    return this.ensureProviderFacades().hyperclick;
  },
  get sessionMenu() {
    return this.getSessionMenu();
  },
  getWindowMenu(window, recordsName, field, path) {
    window ??= lumine.workspace.getMainWindow();
    this[recordsName] ??= new Map();
    let record = this[recordsName].get(window);
    if (!record) {
      const View = require(path),
        view = new View(this, window);
      const lease = window.onWillDestroy(() => {
        this[recordsName].delete(window);
        lease.dispose();
        view.destroy();
      });
      record = { view, lease };
      this[recordsName].set(window, record);
      if (window.isMain()) this[field] = view;
    }
    return record.view;
  },
  getSessionMenu(window) {
    return this.getWindowMenu(window, "sessionMenus", "_sessionMenu", "./views/session-menu-view");
  },
  getManagedMenu(window) {
    this.ensureManagedServers({ sweep: true });
    return this.getWindowMenu(
      window,
      "managedMenus",
      "_managedMenu",
      "./views/managed-servers-view",
    );
  },

  consumeAutocompleteSuggestionList(service, delivery) {
    return this.autocompleteSuggestionListSelection?.add(service, delivery) ?? new Disposable();
  },

  consumeHover(service) {
    const edges = (this.hoverEdges ??= []);
    const edge = { service };
    edges.push(edge);
    return new Disposable(() => {
      const index = edges.indexOf(edge);
      if (index >= 0) edges.splice(index, 1);
    });
  },

  consumeStatusBar(service) {
    return service.observeWindows(
      (scopedStatusBar, context) => this.consumeWindowStatusBar(scopedStatusBar, context),
      { deferUntilVisible: true },
    );
  },

  consumeWindowStatusBar(statusBar, context) {
    // status-bar can be reactivated while this package stays up, which calls
    // the consumer again; tear the previous item down rather than orphan it.
    this.teardownStatusBar();
    this.serverStatus = new ServerStatusView({
      manager: this.manager,
      onDidClick: (element) => lumine.commands.dispatch(element, "ide:servers"),
      context,
    });
    // Code-intelligence band, outside source control, see the priority
    // convention in packages/status-bar/README.md.
    this.serverStatusTile = statusBar.addRightTile({
      item: this.serverStatus.element,
      priority: 250,
    });
    const registration = (this.statusBarRegistration = {});
    return new Disposable(() => {
      if (this.statusBarRegistration === registration) this.teardownStatusBar();
    });
  },
  // The disposable above belongs to the status-bar package and never fires on
  // our own deactivation, so both paths call this and it has to be safe twice.
  teardownStatusBar() {
    this.statusBarRegistration = null;
    this.serverStatusTile?.destroy();
    this.serverStatusTile = null;
    this.serverStatus?.destroy();
    this.serverStatus = null;
  },
  // The manager owns transient operations, including work-done progress and
  // delayed request activity. Running servers have a status item of their own.
  get busySignal() {
    return this.busySelection?.current ?? null;
  },
  consumeBusySignal(service, delivery) {
    return this.busySelection?.add(service, delivery) ?? new Disposable();
  },
  get fileOperationsExecutor() {
    return this.fileOperationsExecutorEdges?.at(-1)?.service ?? null;
  },
  consumeFileOperationsExecutor(executor) {
    const manager = this.manager;
    return registerPreferredService(this, "fileOperationsExecutorEdges", executor, (current) => {
      if (this.manager === manager) manager?.setFileOperationsExecutor(current);
    });
  },
  get codeFormatExecutor() {
    return this.codeFormatExecutorEdges?.at(-1)?.service ?? null;
  },
  consumeCodeFormatExecutor(executor) {
    return registerPreferredService(this, "codeFormatExecutorEdges", executor);
  },
  consumeLinterRegistry(registerIndie) {
    if (typeof registerIndie !== "function")
      throw new TypeError("Expected a linter registry function.");
    const manager = this.manager;
    return registerPreferredService(this, "linterRegistryEdges", registerIndie, (current) =>
      this.selectLinterRegistry(manager, current),
    );
  },
  selectLinterRegistry(manager, registerIndie) {
    if (this.manager !== manager || this.linterBridge?.registerIndie === registerIndie) return;
    const previous = this.linterBridge;
    this.linterBridge = null;
    previous?.dispose();
    const isCurrent = () =>
      this.manager === manager && this.linterRegistryEdges?.at(-1)?.service === registerIndie;
    if (!registerIndie || !isCurrent() || this.linterBridge) return;
    const { LinterBridge } = require("./registration-services");
    const bridge = new LinterBridge(manager, registerIndie);
    if (isCurrent() && !this.linterBridge) this.linterBridge = bridge;
    else bridge.dispose();
  },
  get linterHub() {
    return this.linterHubEdges?.at(-1)?.service ?? null;
  },
  consumeLinterHub(hub) {
    return registerPreferredService(this, "linterHubEdges", hub, () => {
      lumine.commands.invalidateAvailability();
    });
  },
  consumeTreeViewFileOperations(service) {
    this.treeFileOperationSubscriptions?.dispose();
    const manager = this.manager;
    const controller = new AbortController();
    const current = () => !controller.signal.aborted && this.manager === manager;
    const prepare = async (method, payload) => {
      if (!current() || !manager) return false;
      const signal = payload.signal
        ? AbortSignal.any([payload.signal, controller.signal])
        : controller.signal;
      const preparation = await manager[method]({ ...payload, signal });
      if (!preparation) return false;
      if (!current() || signal.aborted) {
        preparation.dispose();
        return false;
      }
      if (!preparation.hasEdits()) {
        preparation.dispose();
        return true;
      }
      if (service.supportsStagedPreparations?.() === true) return preparation;
      preparation.dispose();
      lumine.notifications.addWarning("Update Tree View before preparing file references", {
        detail: "This Tree View version cannot safely defer reference edits until its guards pass.",
        persistent: true,
      });
      return false;
    };
    const subscriptions = new CompositeDisposable(
      new Disposable(() => controller.abort()),
      service.onWillCreateFiles((payload) => prepare("prepareCreateFiles", payload)),
      service.onWillRenameFiles((payload) =>
        !current()
          ? false
          : payload.updateReferences === true
            ? prepare("prepareRenameFiles", payload)
            : true,
      ),
      service.onWillDeleteFiles((payload) => prepare("prepareDeleteFiles", payload)),
      service.onDidCreateFiles((payload) => current() && manager?.didCreateFiles(payload)),
      service.onDidRenameFiles((payload) => current() && manager?.didRenameFiles(payload)),
      service.onDidDeleteFiles((payload) => current() && manager?.didDeleteFiles(payload)),
    );
    this.treeFileOperationSubscriptions = subscriptions;
    return new Disposable(() => {
      if (this.treeFileOperationSubscriptions !== subscriptions) return;
      subscriptions.dispose();
      this.treeFileOperationSubscriptions = null;
    });
  },
  // The diagnostics hub routes this request to every UI offering a project
  // view. The UI's package name and command surface are its own decisions.
  showProblems() {
    const hub = this.linterHub;
    if (hub?.canShowProjectView()) return hub.showProjectView();
    return false;
  },
  editorForCommand(event) {
    const direct = lumine.workspace.getTextEditorForElement(event?.target, { includeMini: false });
    if (direct) return direct;
    const context = event?.context;
    if (context)
      return (
        context.embeddedEditor ??
        context.editor ??
        context.window?.getEditorContainer?.()?.getActiveEmbeddedTextEditor?.() ??
        null
      );
    return (
      lumine.workspace.getActiveEmbeddedTextEditor() ??
      lumine.workspace.getActiveTextEditor() ??
      null
    );
  },
  active(event) {
    const editor = this.editorForCommand(event);
    return { editor, session: editor && this.manager.sessionForEditor(editor) };
  },
  // Restarts every server serving the active editor, since more than one can
  // be attached to it.
  async restart(event) {
    const editor = this.editorForCommand(event);
    if (!editor) return;
    const sessions = this.manager.sessionsForEditor(editor);
    await Promise.all(sessions.map((session) => this.manager.restart(session)));
  },
  // Says once, per window, that an adapter could not find its server.
  //
  // A warning rather than an error: the package is not broken, it simply has
  // nothing to run, and a red banner for an optional tool the user may never
  // have wanted is the loudest possible way to say something minor. Every
  // adapter routes through here so the wording, the dedupe and the opt-out are
  // one implementation instead of one per package — four of them said this in
  // four separate copies before.
  reportMissingServer(adapterId, { description } = {}) {
    const adapter = this.manager.adapters.get(adapterId);
    if (!adapter) return null;
    const manages = adapter.managedServer || typeof adapter.installServer === "function";
    // Undeclared reads as undefined, which must not silence the notice — only
    // an explicit `false`, which is what Never Ask Again writes.
    if (lumine.config.get(`${adapterId}.notifyWhenMissing`) === false) return null;
    const ManagedServers = manages ? require("./managed-servers") : null;
    if (manages) this.ensureManagedServers();
    this.missingReported ??= new Set();
    if (this.missingReported.has(adapterId)) return null;
    this.missingReported.add(adapterId);

    const name =
      adapter.managedServer?.displayName || adapter.managedServerDisplayName || adapter.displayName;
    // A notification button dismisses nothing on its own — `notification-element`
    // calls `onDidClick` and leaves the banner where it is — so every answer here
    // closes it. Both buttons are terminal: the install reports its own progress
    // in a notification of its own, and the opt-out has nothing further to say,
    // so a banner still asking the question is the only thing on screen saying
    // whether the click registered.
    let notification;
    const answer = (act) => () => {
      notification?.dismiss();
      act();
    };
    const buttons = [];
    if (ManagedServers?.manages(adapter)) {
      buttons.push({
        text: `Install ${name}`,
        // Progress and failure are reported by the install itself.
        onDidClick: answer(() => this.installServer(adapterId).catch(() => {})),
      });
    }
    buttons.push({
      text: "Never Ask Again",
      // Written to the package's own settings rather than kept in memory, so it
      // survives a reload and can be undone on the page it belongs to.
      onDidClick: answer(() => lumine.config.set(`${adapterId}.notifyWhenMissing`, false)),
    });
    notification = lumine.notifications.addWarning(`Unable to find ${name}`, {
      description,
      persistent: true,
      buttons,
    });
    return notification;
  },
  installServer(adapterId, options) {
    const managed = this.ensureManagedServers({ sweep: true });
    return this.runManaged(adapterId, "Installing", (name, record, noticeOptions) =>
      lumine.notifications.addSuccess(`${name} ${record.version} installed`, noticeOptions),
    )(() => managed.install(adapterId, options));
  },
  updateServer(adapterId, options) {
    const managed = this.ensureManagedServers({ sweep: true });
    return this.runManaged(adapterId, "Updating", (name, record, noticeOptions) =>
      record.upToDate
        ? lumine.notifications.addInfo(`${name} is already at ${record.version}`, noticeOptions)
        : lumine.notifications.addSuccess(`${name} updated to ${record.version}`, noticeOptions),
    )(() => managed.update(adapterId, options));
  },
  uninstallServer(adapterId, options) {
    return this.ensureManagedServers({ sweep: true }).uninstall(adapterId, options);
  },
  // Downloading a server takes long enough that silence reads as a hang, so the
  // work is announced while it runs — through busy-signal where that package is
  // present, and through a notification the rest of the time.
  runManaged(adapterId, verb, report) {
    const managed = this.ensureManagedServers({ sweep: true });
    const manager = this.manager;
    const generation = this.activationGeneration;
    const current = () =>
      this.manager === manager && this.activationGeneration === generation && !managed.disposed;
    return async (work) => {
      const adapter = this.manager.adapters.get(adapterId);
      const name =
        adapter?.managedServer?.displayName ||
        adapter?.managedServerDisplayName ||
        adapter?.displayName ||
        adapterId;
      let title = `${verb} ${name}`;
      const sequence = Symbol("server installation");
      const activity = this.manager.beginActivity(null, sequence, { title });
      const noticeOptions = this.busySignal ? undefined : { sequence };
      const pending = noticeOptions && lumine.notifications.addInfo(`${title}…`, noticeOptions);
      // The same status the Manage Servers row shows, so the status bar says
      // which part is slow rather than one label for the whole thing. The
      // payload's own `adapterId` is renamed on the way in: shadowing the one
      // this was called with would make the guard compare a value to itself.
      const following = managed.onDidChangeInstallation(({ adapterId: changed, status }) => {
        if (changed !== adapterId || !status) return;
        const next = `${status[0].toUpperCase()}${status.slice(1)} ${name}`;
        if (next === title) return;
        activity.update({ title: next });
        title = next;
      });
      try {
        const record = await work();
        if (!current()) throw new DOMException("Server installation was cancelled", "AbortError");
        report(name, record, noticeOptions);
        return record;
      } catch (error) {
        if (current() && error?.name !== "AbortError")
          lumine.notifications.addError(`${verb} ${name} failed`, {
            ...noticeOptions,
            detail: error.message,
            persistent: true,
          });
        throw error;
      } finally {
        following.dispose();
        activity.dispose();
        pending?.dismiss();
      }
    };
  },
  async format(event) {
    const editor = this.editorForCommand(event);
    if (!editor) return;
    const executor = this.codeFormatExecutor;
    if (!executor) {
      lumine.notifications.addWarning("Language-server formatting requires active code-format.");
      return;
    }
    try {
      const handled = await executor.formatEditor(editor, {
        reason: "manual",
        provider: "ide",
        range: editor.getBuffer().getRange(),
      });
      if (handled === false)
        lumine.notifications.addWarning("No language-server formatter available for this file.");
    } catch (error) {
      lumine.notifications.addError("Language-server formatting failed.", {
        detail: error.message,
        persistent: true,
      });
    }
  },
  async showLog(event) {
    const { session } = this.active(event);
    if (!session) return;
    return this.showLogForAdapter(session.adapter.id);
  },
  // A server that keeps dying leaves its reason in the log and nowhere else — a
  // panic, a missing dependency, a rejected option. Without this the only sign
  // was a status item reading "failed", which does not say to go and look.
  reportServerGaveUp(session) {
    const { adapter, failureCount } = session;
    const notification = lumine.notifications.addError(
      `${adapter.displayName} stopped unexpectedly`,
      {
        description: failureCount
          ? `It was restarted ${failureCount} ${failureCount === 1 ? "time" : "times"} and exited again each time, so it will not be restarted any more. Its log says why.`
          : "Automatic restarts are turned off, so it will not be started again. Its log says why it stopped.",
        persistent: true,
        // Restarting it again is the session menu's job; this is about saying why.
        buttons: [
          {
            text: "Open Log",
            // A notification button dismisses nothing on its own, and this one
            // sits over the workspace center the log opens into — so it closes
            // once the log is on screen, which is the moment the banner has
            // said everything it had to say. Only then: an open that declines
            // leaves the notification as the one record of what happened.
            onDidClick: async () => {
              if (await this.showLogForAdapter(adapter.id)) notification.dismiss();
            },
          },
        ],
      },
    );
  },
  // Returns the editor the log went into, or nothing when the open declined —
  // the notification's Open Log button reads that to decide whether it may go.
  async showLogForAdapter(adapterId) {
    const editor = await lumine.workspace.open();
    // An open can decline, e.g. when the workspace center is full.
    if (!editor) return;
    editor.setText(this.manager.getLog(adapterId));
    if (!lumine.grammars.assignLanguageMode(editor, "text.plain")) {
      lumine.grammars.assignLanguageMode(editor, null);
    }
    return editor;
  },
};

Object.defineProperty(module.exports, "ServerStatusView", { value: ServerStatusView });
