const windowService = require("./helpers/window-service");
const path = require("node:path");
const { createRequire } = require("node:module");
const { CompositeDisposable, Disposable } = require("lumine");
const fakeStatusBar = (tiles) => ({
  addRightTile(options) {
    const tile = {
      ...options,
      destroyed: false,
      destroy() {
        this.destroyed = true;
      },
    };
    tiles.push(tile);
    return tile;
  },
});
const makeBusySignal = require("./helpers/busy-signal");
const { publishSession } = require("./helpers/session-fixtures");

describe("ide package", () => {
  beforeEach(async () => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;
    await lumine.packages.activatePackage("ide");
  });

  afterEach(async () => {
    await lumine.packages.deactivatePackage("ide");
  });

  it("exposes the versioned language-server service", () => {
    const main = lumine.packages.getActivePackage("ide").mainModule;
    const service = main.provideIde();
    expect(typeof service.registerAdapter).toBe("function");
    expect(typeof service.adaptersForEditor).toBe("function");
    expect(typeof service.onDidChangeAdapters).toBe("function");
    expect(typeof service.createProjectDiagnostics).toBe("function");
    expect(typeof service.sessionForEditor).toBe("function");
    expect(typeof service.activeSessionsForEditor).toBe("function");
    expect(typeof service.requestForDocument).toBe("function");
    expect(typeof service.activeSessionForFeature).toBe("function");
    expect(typeof service.applyWorkspaceEdit).toBe("function");
    expect(typeof service.willCreateFiles).toBe("function");
    expect(typeof service.willRenameFiles).toBe("function");
    expect(typeof service.willDeleteFiles).toBe("function");
    expect(typeof service.didCreateFiles).toBe("function");
    expect(typeof service.didRenameFiles).toBe("function");
    expect(typeof service.didDeleteFiles).toBe("function");
    const hyperclick = main.provideHyperclick();
    expect(hyperclick.providerName).toBe("ide");
    expect(typeof hyperclick.getSuggestionForWord).toBe("function");
  });

  it("publishes one service per activation and refuses retained calls after reactivation", async () => {
    let main = lumine.packages.getActivePackage("ide").mainModule;
    const previous = main.provideIde();
    expect(main.provideIde()).toBe(previous);
    await lumine.packages.deactivatePackage("ide");
    expect(() => previous.getSessions()).toThrowError(/no longer active/);
    await lumine.packages.activatePackage("ide");
    main = lumine.packages.getActivePackage("ide").mainModule;
    const current = main.provideIde();
    expect(current).not.toBe(previous);
    expect(() => previous.registerAdapter({})).toThrowError(/no longer active/);
    expect(current.getSessions()).toEqual([]);
  });

  it("cancels lazy server bootstrap instead of resuming a command in a later activation", async () => {
    const main = lumine.packages.getActivePackage("ide").mainModule;
    let finish;
    const pack = lumine.packages.getActivePackage("ide");
    const CustomServers = createRequire(path.join(pack.path, "package.json"))(
      "./lib/custom-servers",
    );
    spyOn(CustomServers.prototype, "activate").and.callFake(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const resumed = jasmine.createSpy("resumed");
    const pending = main.ensureCustomServers().then(resumed, (error) => error);
    const command = main.withCustomServers(resumed);
    await lumine.packages.deactivatePackage("ide");
    await lumine.packages.activatePackage("ide");
    finish();
    const result = await pending;
    expect(result?.name).toBe("AbortError");
    expect(await command).toBeUndefined();
    expect(resumed).not.toHaveBeenCalled();
  });

  describe("reporting a missing server", () => {
    const adapterFor = (managedServer) => ({
      id: "ide-missing",
      displayName: "Missing Language Server",
      grammarScopes: ["source.missing"],
      resolveServer: async () => null,
      managedServer,
    });
    const descriptor = {
      source: "github-release",
      displayName: "Missingtool",
      repository: "example/missingtool",
      assetFor: () => null,
      checksum: "none",
      binary: "missingtool",
    };
    let main, service;

    beforeEach(() => {
      main = lumine.packages.getActivePackage("ide").mainModule;
      service = main.provideIde();
      lumine.notifications.clear();
    });

    it("warns rather than errors, since an adapter with no server is not broken", () => {
      service.registerAdapter(adapterFor(descriptor));
      const notification = service.reportMissingServer("ide-missing", { description: "why" });
      expect(notification.getType()).toBe("warning");
      expect(notification.getMessage()).toBe("Unable to find Missingtool");
    });

    it("says it once per window however many editors ask", () => {
      service.registerAdapter(adapterFor(descriptor));
      service.reportMissingServer("ide-missing");
      expect(service.reportMissingServer("ide-missing")).toBe(null);
      expect(lumine.notifications.getNotifications().length).toBe(1);
    });

    it("offers Install only when the adapter says where to get the server", () => {
      service.registerAdapter(adapterFor(descriptor));
      const withSource = service.reportMissingServer("ide-missing");
      expect(withSource.getOptions().buttons.map(({ text }) => text)).toEqual([
        "Install Missingtool",
        "Never Ask Again",
      ]);
    });

    it("offers Install for an adapter that manages its server with an install hook", () => {
      const adapter = adapterFor(undefined);
      adapter.managedServerDisplayName = "Missing Toolchain";
      adapter.installServer = async () => ({ binary: "missing-tool" });
      service.registerAdapter(adapter);

      const notification = service.reportMissingServer("ide-missing");

      expect(notification.getOptions().buttons.map(({ text }) => text)).toEqual([
        "Install Missing Toolchain",
        "Never Ask Again",
      ]);
    });

    it("offers only the opt-out when there is nowhere to install from", () => {
      service.registerAdapter(adapterFor(undefined));
      const notification = service.reportMissingServer("ide-missing");
      expect(notification.getOptions().buttons.map(({ text }) => text)).toEqual([
        "Never Ask Again",
      ]);
    });

    it("stays silent once Never Ask Again has been pressed", () => {
      service.registerAdapter(adapterFor(descriptor));
      const notification = service.reportMissingServer("ide-missing");
      notification.getOptions().buttons.at(-1).onDidClick();
      // Written to the package's settings, so it survives a reload and can be
      // undone on the page it belongs to.
      expect(lumine.config.get("ide-missing.notifyWhenMissing")).toBe(false);

      main.missingReported.clear();
      expect(service.reportMissingServer("ide-missing")).toBe(null);
      lumine.config.unset("ide-missing.notifyWhenMissing");
    });

    // A notification button dismisses nothing on its own, and both of these are
    // terminal, so a banner still asking the question is the whole of what the
    // user sees after answering it.
    it("closes itself once Never Ask Again has been pressed", () => {
      service.registerAdapter(adapterFor(descriptor));
      const notification = service.reportMissingServer("ide-missing");
      notification.getOptions().buttons.at(-1).onDidClick();
      expect(notification.isDismissed()).toBe(true);
      lumine.config.unset("ide-missing.notifyWhenMissing");
    });

    it("closes itself once Install has been pressed", () => {
      service.registerAdapter(adapterFor(descriptor));
      spyOn(main, "installServer").and.returnValue(Promise.resolve());
      const notification = service.reportMissingServer("ide-missing");
      notification.getOptions().buttons.at(0).onDidClick();
      expect(main.installServer).toHaveBeenCalledWith("ide-missing");
      expect(notification.isDismissed()).toBe(true);
    });

    it("is armed again once a session for that adapter starts", () => {
      service.registerAdapter(adapterFor(descriptor));
      service.reportMissingServer("ide-missing");
      expect(main.missingReported.has("ide-missing")).toBe(true);
      // A session exists only because resolveServer found something, so a
      // server removed later is reported once more rather than staying silent.
      main.manager.didChangeSession({ adapter: { id: "ide-missing" }, state: "starting" });
      expect(main.missingReported.has("ide-missing")).toBe(false);
    });

    it("ignores an adapter that is not registered", () => {
      expect(service.reportMissingServer("ide-not-registered")).toBe(null);
    });
  });

  it("keeps document operations out of its workspace command surface", () => {
    const commands = lumine.commands.findCommands({
      target: lumine.views.getView(lumine.workspace),
    });
    expect(commands.map(({ name }) => name)).toContain("ide:show-problems");
    expect(commands.map(({ name }) => name)).toContain("ide:restart");
    expect(commands.map(({ name }) => name)).toContain("ide:servers");
    const editor = lumine.workspace.buildTextEditor();
    try {
      for (const name of [
        "ide:format",
        "ide:fold-server-ranges",
        "ide:expand-selection-range",
        "ide:select-linked-ranges",
        "ide:color-presentation",
      ]) {
        expect(commands.map(({ name }) => name)).not.toContain(name);
        expect(lumine.commands.canDispatch(editor.getElement(), name)).toBe(true);
      }
    } finally {
      editor.destroy();
    }
  });

  it("satisfies the autocomplete provider contract", () => {
    const main = lumine.packages.getActivePackage("ide").mainModule;
    const provider = main.provideAutocomplete();
    // autocomplete rejects a provider outright when these are misnamed, and
    // the rejection is only visible at runtime.
    expect(typeof provider.scopeSelector).toBe("string");
    expect(provider.scopeSelector.length).toBeGreaterThan(0);
    expect(provider.selector).toBeUndefined();
    expect(provider.disableForSelector).toBeUndefined();
    expect(typeof provider.getSuggestions).toBe("function");
  });

  it("routes an embedded editor's request to the latest live suggestion-list registration", async () => {
    if (lumine.packages.isPackageActive("autocomplete"))
      await lumine.packages.deactivatePackage("autocomplete");
    const main = lumine.packages.getActivePackage("ide").mainModule;
    const provider = main.provideAutocomplete();
    const activeEditor = await lumine.workspace.open();
    const embeddedEditor = lumine.workspace.buildTextEditor();
    const earlierActivate = jasmine.createSpy("earlierActivate");
    const latestActivate = jasmine.createSpy("latestActivate");
    const earlierService = { activate: earlierActivate, cancel() {} };
    const latestService = { activate: latestActivate, cancel() {} };
    const completionProvider = main.completionProvider;
    const hub = lumine.packages.serviceHub;
    const stale = hub.provide("autocomplete.suggestion-list", "1.0.0", earlierService);
    const earlier = hub.provide("autocomplete.suggestion-list", "1.0.0", earlierService);
    const executeOnServer = jasmine.createSpy("executeOnServer");
    const request = {
      editor: embeddedEditor,
      suggestion: {
        _lspItem: { command: { command: "editor.action.triggerSuggest" } },
        _lspSession: { request: executeOnServer },
      },
    };
    const cleanup = hub.consume(
      "spec.suggestion-list-cleanup",
      "^1.0.0",
      () => new Disposable(() => provider.onDidInsertSuggestion(request)),
    );
    const publications = { registrations: new CompositeDisposable() };
    hub.provideForActivation("spec.suggestion-list-cleanup", { "1.0.0": {} }, publications);
    hub.provideForActivation(
      "autocomplete.suggestion-list",
      { "1.0.0": latestService },
      publications,
    );
    try {
      expect(main.completionProvider).toBe(completionProvider);
      expect(lumine.workspace.getActiveTextEditor()).toBe(activeEditor);
      stale.dispose();
      provider.onDidInsertSuggestion(request);
      expect(earlierActivate).not.toHaveBeenCalled();
      expect(latestActivate).toHaveBeenCalledOnceWith(embeddedEditor);

      publications.registrations.dispose();
      expect(earlierActivate).toHaveBeenCalledOnceWith(embeddedEditor);
      expect(latestActivate).toHaveBeenCalledOnceWith(embeddedEditor);

      earlier.dispose();
      expect(hub.hasProvider("autocomplete.suggestion-list", "^1.0.0")).toBeFalse();
      provider.onDidInsertSuggestion(request);
      expect(earlierActivate).toHaveBeenCalledOnceWith(embeddedEditor);
      expect(latestActivate).toHaveBeenCalledOnceWith(embeddedEditor);
      expect(executeOnServer).not.toHaveBeenCalled();
    } finally {
      cleanup.dispose();
      stale.dispose();
      earlier.dispose();
      publications.registrations.dispose();
      embeddedEditor.destroy();
      activeEditor.destroy();
    }
  });

  it("routes an embedded editor's completion to the latest live Hover registration", async () => {
    if (lumine.packages.isPackageActive("hover")) await lumine.packages.deactivatePackage("hover");
    const main = lumine.packages.getActivePackage("ide").mainModule;
    const provider = main.provideAutocomplete();
    const activeEditor = await lumine.workspace.open();
    const embeddedEditor = lumine.workspace.buildTextEditor();
    const earlierToggle = jasmine.createSpy("earlierToggle");
    const latestToggle = jasmine.createSpy("latestToggle").and.returnValue(Promise.resolve());
    const earlierService = { toggleSignatureHelp: earlierToggle };
    const hub = lumine.packages.serviceHub;
    const stale = hub.provide("hover", "1.0.0", earlierService);
    const earlier = hub.provide("hover", "1.0.0", earlierService);
    const latest = hub.provide("hover", "1.0.0", { toggleSignatureHelp: latestToggle });
    const executeOnServer = jasmine.createSpy("executeOnServer");
    const request = {
      editor: embeddedEditor,
      suggestion: {
        _lspItem: { command: { command: "editor.action.triggerParameterHints" } },
        _lspSession: { request: executeOnServer },
      },
    };
    spyOn(lumine.commands, "dispatch");
    try {
      expect(lumine.workspace.getActiveTextEditor()).toBe(activeEditor);
      stale.dispose();
      expect(provider.onDidInsertSuggestion(request)).toBeUndefined();
      expect(earlierToggle).not.toHaveBeenCalled();
      expect(latestToggle).toHaveBeenCalledOnceWith(embeddedEditor);

      latest.dispose();
      provider.onDidInsertSuggestion(request);
      expect(earlierToggle).toHaveBeenCalledOnceWith(embeddedEditor);
      expect(latestToggle).toHaveBeenCalledOnceWith(embeddedEditor);

      earlier.dispose();
      expect(hub.hasProvider("hover", "^1.0.0")).toBeFalse();
      provider.onDidInsertSuggestion(request);
      expect(earlierToggle).toHaveBeenCalledOnceWith(embeddedEditor);
      expect(latestToggle).toHaveBeenCalledOnceWith(embeddedEditor);
      expect(lumine.commands.dispatch).not.toHaveBeenCalled();
      expect(executeOnServer).not.toHaveBeenCalled();
    } finally {
      stale.dispose();
      earlier.dispose();
      latest.dispose();
      embeddedEditor.destroy();
      activeEditor.destroy();
    }
  });

  it("publishes a stable autocomplete facade", () => {
    const main = lumine.packages.getActivePackage("ide").mainModule;
    const first = main.provideAutocomplete();

    expect(main.provideAutocomplete()).toBe(first);
    expect(typeof first.getSuggestions).toBe("function");
  });

  it("publishes separate stable symbol facades without loading the providers", () => {
    const main = lumine.packages.getActivePackage("ide").mainModule;
    spyOn(main, "ensureProviders").and.callThrough();
    const document = main.provideDocumentSymbolProvider();
    const workspace = main.provideWorkspaceSymbolProvider();
    const definition = main.provideDefinitionProvider();
    expect(main.provideDocumentSymbolProvider()).toBe(document);
    expect(main.provideWorkspaceSymbolProvider()).toBe(workspace);
    expect(main.provideDefinitionProvider()).toBe(definition);
    expect(typeof document.getDocumentSymbols).toBe("function");
    expect(typeof document.getDocumentSymbolSources).toBe("function");
    expect(typeof document.onDidInvalidateDocumentSymbols).toBe("function");
    expect(typeof workspace.searchWorkspaceSymbols).toBe("function");
    expect(typeof workspace.onDidInvalidateWorkspaceSymbols).toBe("function");
    expect(typeof definition.getDefinitions).toBe("function");
    expect(main.ensureProviders).not.toHaveBeenCalled();
  });

  it("keeps all four formatting eligibility checks behind the lazy facade", async () => {
    const main = lumine.packages.getActivePackage("ide").mainModule;
    const canFormat = jasmine.createSpy("canFormat").and.resolveTo(true);
    spyOn(main, "ensureProviders").and.returnValue({ codeFormatProvider: { canFormat } });
    const services = [
      [main.provideCodeFormatRange(), "formatRange"],
      [main.provideCodeFormatFile(), "formatFile"],
      [main.provideCodeFormatOnType(), "formatOnType"],
      [main.provideCodeFormatOnSave(), "formatOnSave"],
    ];
    expect(main.ensureProviders).not.toHaveBeenCalled();
    const editor = {},
      request = { isCurrent: () => true };
    for (const [service, method] of services) {
      expect(await service.canFormat(editor, request)).toBe(true);
      expect(canFormat).toHaveBeenCalledWith(editor, method, request);
    }
  });

  describe("formatting through code-format", () => {
    let main, editors;

    beforeEach(() => {
      main = lumine.packages.getActivePackage("ide").mainModule;
      editors = [];
    });

    afterEach(() => {
      for (const editor of editors) editor.destroy();
    });

    it("formats the editor that dispatched the command with an explicit language-server provider", async () => {
      const clicked = await lumine.workspace.open();
      const active = await lumine.workspace.open();
      editors.push(clicked, active);
      const executor = { formatEditor: jasmine.createSpy("formatEditor").and.resolveTo(true) };
      main.consumeCodeFormatExecutor(executor);
      spyOn(main, "ensureProviders").and.callThrough();

      await main.format({ target: lumine.views.getView(clicked) });

      expect(executor.formatEditor).toHaveBeenCalledWith(clicked, {
        provider: "ide",
        reason: "manual",
        range: clicked.getBuffer().getRange(),
      });
      expect(main.ensureProviders).not.toHaveBeenCalled();
    });

    it("warns when the hub is missing or no language server can format the file", async () => {
      const editor = await lumine.workspace.open();
      editors.push(editor);
      const warning = spyOn(lumine.notifications, "addWarning");
      const activeExecutor = spyOnProperty(main, "codeFormatExecutor", "get").and.returnValue(null);

      await main.format();
      expect(warning).toHaveBeenCalledWith(
        "Language-server formatting requires active code-format.",
      );

      activeExecutor.and.callThrough();
      main.consumeCodeFormatExecutor({ formatEditor: async () => false });
      await main.format();
      expect(warning).toHaveBeenCalledWith("No language-server formatter available for this file.");
    });

    it("stays silent when the hub cancels an obsolete formatting request", async () => {
      const editor = await lumine.workspace.open();
      editors.push(editor);
      const warning = spyOn(lumine.notifications, "addWarning");
      main.consumeCodeFormatExecutor({ formatEditor: async () => null });

      await main.format();

      expect(warning).not.toHaveBeenCalled();
    });

    it("reports executor failures and releases service edges independently", async () => {
      const editor = await lumine.workspace.open();
      editors.push(editor);
      const executor = {
        formatEditor: async () => {
          throw new Error("server failed");
        },
      };
      const original = main.codeFormatExecutor;
      const first = main.consumeCodeFormatExecutor(executor);
      const second = main.consumeCodeFormatExecutor(executor);
      first.dispose();
      expect(main.codeFormatExecutor).toBe(executor);
      const failure = spyOn(lumine.notifications, "addError");

      await main.format();

      expect(failure).toHaveBeenCalledWith("Language-server formatting failed.", {
        detail: "server failed",
        dismissable: true,
      });
      second.dispose();
      expect(main.codeFormatExecutor).toBe(original);
    });

    it("keeps an in-flight format while later commands use the restored executor", async () => {
      const editor = await lumine.workspace.open();
      editors.push(editor);
      const { constructor: ServiceHub } = lumine.packages.serviceHub;
      const hub = new ServiceHub();
      hub.consume("code-format.executor", "^1.0.0", main.consumeCodeFormatExecutor.bind(main));
      const pending = Promise.withResolvers();
      const earlier = { formatEditor: jasmine.createSpy("earlier format").and.resolveTo(true) };
      const latest = {
        formatEditor: jasmine.createSpy("latest format").and.returnValue(pending.promise),
      };
      const dispatch = () => lumine.commands.dispatch(editor.getElement(), "ide:format");
      try {
        hub.provide("code-format.executor", "1.0.0", earlier);
        const latestEdge = hub.provide("code-format.executor", "1.0.0", latest);
        const warning = spyOn(lumine.notifications, "addWarning");
        const started = dispatch();
        expect(latest.formatEditor).toHaveBeenCalledTimes(1);
        expect(earlier.formatEditor).not.toHaveBeenCalled();

        latestEdge.dispose();
        await dispatch();
        expect(earlier.formatEditor).toHaveBeenCalledTimes(1);

        pending.resolve(false);
        await started;
        expect(latest.formatEditor).toHaveBeenCalledTimes(1);
        expect(warning).toHaveBeenCalledOnceWith(
          "No language-server formatter available for this file.",
        );
      } finally {
        pending.resolve(null);
        hub.clear();
      }
    });
  });

  it("consumes a service name that no other provided service nests under", () => {
    const { consumedServices } = lumine.packages.getLoadedPackage("ide").metadata;
    // A service named "x.y" is stored at the key path ["x"]["y"], so it is
    // also handed to consumers of "x". Consuming both names would receive the
    // wrong value depending on registration order.
    const names = Object.keys(consumedServices);
    for (const name of names) {
      const parent = name.split(".")[0];
      if (parent === name) continue;
      expect(names).not.toContain(parent);
    }
  });

  it("prepares tree-view renames only when reference updates are requested", async () => {
    const main = lumine.packages.getActivePackage("ide").mainModule;
    const callbacks = new Map();
    const service = { supportsStagedPreparations: () => true };
    for (const name of [
      "onWillCreateFiles",
      "onWillRenameFiles",
      "onWillDeleteFiles",
      "onDidCreateFiles",
      "onDidRenameFiles",
      "onDidDeleteFiles",
    ]) {
      service[name] = (callback) => {
        callbacks.set(name, callback);
        return { dispose: () => callbacks.delete(name) };
      };
    }
    let release;
    const waiting = new Promise((resolve) => (release = resolve));
    const will = spyOn(main.manager, "prepareRenameFiles").and.returnValue(waiting);
    const did = spyOn(main.manager, "didRenameFiles");
    const registration = main.consumeTreeViewFileOperations(service);
    const payload = { files: [{ oldPath: "before", newPath: "after" }] };

    for (const ordinary of [payload, { ...payload, updateReferences: false }])
      expect(callbacks.get("onWillRenameFiles")(ordinary)).toBe(true);
    expect(will).not.toHaveBeenCalled();

    const referenceUpdate = { ...payload, updateReferences: true };
    const preparation = callbacks.get("onWillRenameFiles")(referenceUpdate);
    let settled = false;
    preparation.then(() => (settled = true));
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(will.calls.count()).toBe(1);
    expect(will.calls.mostRecent().args[0].files).toBe(referenceUpdate.files);
    expect(will.calls.mostRecent().args[0].updateReferences).toBe(true);
    expect(typeof will.calls.mostRecent().args[0].signal.addEventListener).toBe("function");
    const stage = {
      hasEdits: () => true,
      commit: jasmine.createSpy("commit").and.resolveTo(true),
      dispose: jasmine.createSpy("dispose"),
    };
    release(stage);
    expect(await preparation).toBe(stage);
    expect(stage.commit).not.toHaveBeenCalled();

    callbacks.get("onDidRenameFiles")(payload);

    expect(did).toHaveBeenCalledWith(payload);
    const direct = spyOn(main.manager, "willRenameFiles").and.resolveTo(true);
    expect(await main.provideIde().willRenameFiles(payload)).toBe(true);
    expect(direct).toHaveBeenCalledOnceWith(payload);
    registration.dispose();
    expect(callbacks.size).toBe(0);
  });

  for (const hasEdits of [true, false]) {
    it(`${hasEdits ? "refuses edits" : "accepts empty preparations"} from a tree service without staging`, async () => {
      const main = lumine.packages.getActivePackage("ide").mainModule;
      const callbacks = new Map();
      const service = {};
      for (const name of [
        "onWillCreateFiles",
        "onWillRenameFiles",
        "onWillDeleteFiles",
        "onDidCreateFiles",
        "onDidRenameFiles",
        "onDidDeleteFiles",
      ]) {
        service[name] = (callback) => {
          callbacks.set(name, callback);
          return { dispose: () => callbacks.delete(name) };
        };
      }
      const stage = {
        hasEdits: () => hasEdits,
        commit: jasmine.createSpy("commit"),
        dispose: jasmine.createSpy("dispose"),
      };
      spyOn(main.manager, "prepareRenameFiles").and.resolveTo(stage);
      const warning = spyOn(lumine.notifications, "addWarning");
      const registration = main.consumeTreeViewFileOperations(service);
      const allowed = await callbacks.get("onWillRenameFiles")({
        files: [],
        updateReferences: true,
      });

      expect(allowed).toBe(!hasEdits);
      expect(stage.commit).not.toHaveBeenCalled();
      expect(stage.dispose).toHaveBeenCalledOnceWith();
      expect(warning.calls.count()).toBe(hasEdits ? 1 : 0);
      registration.dispose();
    });
  }

  it("hands the neutral file-operation executor to the manager", () => {
    const main = lumine.packages.getActivePackage("ide").mainModule;
    const executor = { prepare() {} };
    const registration = main.consumeFileOperationsExecutor(executor);

    expect(main.manager.fileOperations.executor).toBe(executor);
    registration.dispose();
    expect(main.manager.fileOperations.executor).toBe(null);
  });

  it("ignores queued file notifications from a replaced tree-view service edge", () => {
    const main = lumine.packages.getActivePackage("ide").mainModule;
    const serviceFor = () => {
      const callbacks = new Map();
      const service = {};
      for (const name of [
        "onWillCreateFiles",
        "onWillRenameFiles",
        "onWillDeleteFiles",
        "onDidCreateFiles",
        "onDidRenameFiles",
        "onDidDeleteFiles",
      ]) {
        service[name] = (callback) => {
          callbacks.set(name, callback);
          return { dispose: () => callbacks.delete(name) };
        };
      }
      return { service, callbacks };
    };
    const previous = serviceFor();
    const oldEdge = main.consumeTreeViewFileOperations(previous.service);
    const queued = previous.callbacks.get("onDidCreateFiles");
    const current = serviceFor();
    const currentEdge = main.consumeTreeViewFileOperations(current.service);
    const did = spyOn(main.manager, "didCreateFiles");
    const payload = { files: [{ path: "created" }] };

    oldEdge.dispose();
    queued(payload);
    expect(did).not.toHaveBeenCalled();
    current.callbacks.get("onDidCreateFiles")(payload);
    expect(did).toHaveBeenCalledOnceWith(payload);
    currentEdge.dispose();
  });

  it("keeps a renewed file-operation edge when the same executor is supplied again", () => {
    const main = lumine.packages.getActivePackage("ide").mainModule;
    const executor = { prepare() {} };
    const previous = main.consumeFileOperationsExecutor(executor);
    const current = main.consumeFileOperationsExecutor(executor);

    previous.dispose();
    expect(main.manager.fileOperations.executor).toBe(executor);
    current.dispose();
    expect(main.manager.fileOperations.executor).toBe(null);
  });

  it("restores the previous registered file-operation executor for subsequent requests", () => {
    const main = lumine.packages.getActivePackage("ide").mainModule;
    const hub = lumine.packages.serviceHub;
    const earlier = { prepare() {} };
    const later = { prepare() {} };
    const first = hub.provide("file-operations.executor", "1.0.0", earlier);
    const second = hub.provide("file-operations.executor", "1.0.0", later);
    let duplicate;
    try {
      expect(main.manager.fileOperations.executor).toBe(later);
      second.dispose();
      expect(main.manager.fileOperations.executor).toBe(earlier);

      duplicate = hub.provide("file-operations.executor", "1.0.0", earlier);
      duplicate.dispose();
      expect(main.manager.fileOperations.executor).toBe(earlier);
      first.dispose();
      expect(main.manager.fileOperations.executor).toBeNull();
    } finally {
      duplicate?.dispose();
      second.dispose();
      first.dispose();
    }
  });

  it("takes only the transient half of busy-signal", () => {
    const main = lumine.packages.getActivePackage("ide").mainModule;
    const signal = makeBusySignal();
    const original = main.busySignal;
    const registration = main.consumeBusySignal({
      create: () => signal.create(),
      // The running servers have a status item of their own now; asking for a
      // background zone would mean the old mirroring path came back.
      createBackground: () => {
        throw new Error("createBackground must not be called");
      },
    });
    const task = main.manager.beginActivity(null, "test", { title: "Checking" });
    expect(signal.entries().map(({ title }) => title)).toEqual(["Checking"]);

    // Dropping the service unhooks the manager rather than leaving a stale
    // provider it would keep reporting into.
    registration.dispose();
    expect(main.manager.activity.busySignal).toBe(original);
    expect(signal.providers.size).toBe(0);
    task.dispose();
  });

  it("keeps current busy-signal attached when an older registration is disposed", () => {
    const main = lumine.packages.getActivePackage("ide").mainModule;
    const oldSignal = makeBusySignal();
    const nextSignal = makeBusySignal();
    const oldRegistration = main.consumeBusySignal(oldSignal);
    const task = main.manager.beginActivity(null, "test", { title: "Checking" });
    const nextRegistration = main.consumeBusySignal(nextSignal);
    oldRegistration.dispose();
    expect(oldSignal.providers.size).toBe(0);
    expect(main.manager.activity.busySignal).toBe(nextSignal);
    expect(nextSignal.entries().map(({ title }) => title)).toEqual(["Checking"]);
    task.dispose();
    nextRegistration.dispose();
  });

  it("keeps managed installation activity across service replacement", async () => {
    const main = lumine.packages.getActivePackage("ide").mainModule;
    let installationChanged;
    const following = { dispose: jasmine.createSpy("stop following installation") };
    main.managedServers = {
      disposed: false,
      onDidChangeInstallation(callback) {
        installationChanged = callback;
        return following;
      },
      dispose() {
        this.disposed = true;
      },
    };
    spyOn(main, "ensureManagedServers").and.returnValue(main.managedServers);
    main.manager.adapters.set("test-install", { displayName: "Test Server" });
    const oldSignal = makeBusySignal();
    const nextSignal = makeBusySignal();
    const oldRegistration = main.consumeBusySignal(oldSignal);
    let finish;
    const pending = new Promise((resolve) => (finish = resolve));
    const report = jasmine.createSpy("report installation");
    const work = main.runManaged("test-install", "Installing", report)(() => pending);
    expect(oldSignal.entries()[0].title).toBe("Installing Test Server");
    const nextRegistration = main.consumeBusySignal(nextSignal);
    installationChanged({ adapterId: "other", status: "downloading" });
    installationChanged({ adapterId: "test-install", status: "unpacking" });
    expect(nextSignal.entries()[0].title).toBe("Unpacking Test Server");
    nextRegistration.dispose();
    expect(nextSignal.providers.size).toBe(0);
    expect(oldSignal.entries()[0].title).toBe("Unpacking Test Server");
    finish({ version: "1.0.0" });
    await work;
    expect(report).toHaveBeenCalledWith("Test Server", { version: "1.0.0" });
    expect(following.dispose).toHaveBeenCalledTimes(1);
    expect(oldSignal.providers.size).toBe(0);
    oldRegistration.dispose();
  });

  it("adds its status-bar item to the code-intelligence band", () => {
    const main = lumine.packages.getActivePackage("ide").mainModule;
    const tiles = [];
    const registration = main.consumeStatusBar(windowService(fakeStatusBar(tiles)));
    expect(tiles.length).toBe(1);
    // Outside source control (310) on the right panel.
    expect(tiles[0].priority).toBe(250);
    expect(tiles[0].item).toBe(main.serverStatus.element);

    registration.dispose();
    expect(tiles[0].destroyed).toBe(true);
    expect(main.serverStatus).toBe(null);
  });

  it("keeps the current status item when a previous service edge is disposed", () => {
    const main = lumine.packages.getActivePackage("ide").mainModule;
    const tiles = [];
    const previous = main.consumeStatusBar(windowService(fakeStatusBar(tiles)));
    const current = main.consumeStatusBar(windowService(fakeStatusBar(tiles)));
    const view = main.serverStatus;

    previous.dispose();
    expect(tiles[0].destroyed).toBe(true);
    expect(tiles[1].destroyed).toBe(false);
    expect(main.serverStatus).toBe(view);
    current.dispose();
    expect(tiles[1].destroyed).toBe(true);
    expect(main.serverStatus).toBe(null);
  });

  it("removes the status-bar item on deactivation", async () => {
    const main = lumine.packages.getActivePackage("ide").mainModule;
    const tiles = [];
    // The disposable consumeStatusBar returns belongs to the status-bar
    // package, so it never fires when this package deactivates.
    main.consumeStatusBar(windowService(fakeStatusBar(tiles)));
    await lumine.packages.deactivatePackage("ide");
    expect(tiles[0].destroyed).toBe(true);
  });

  it("publishes LSP diagnostics through linter.registry", () => {
    const main = lumine.packages.getActivePackage("ide").mainModule;
    const adapter = {
      id: "test:linter-mapping",
      displayName: "Mapping Language Server",
      grammarScopes: ["source.linter-test"],
      resolveServer: async () => null,
    };
    main.manager.registerAdapter(adapter);
    let indieConfig;
    const delegate = {
      batches: [],
      setMessages(filePath, messages) {
        this.batches.push({ filePath, messages });
      },
      dispose() {},
    };
    const registration = main.consumeLinterRegistry((config) => {
      indieConfig = config;
      return delegate;
    });
    const filePath = require("path").resolve("project", "main.ts");
    main.manager.publishDiagnostics(
      { adapter },
      {
        uri: require("url").pathToFileURL(filePath).href,
        diagnostics: [
          {
            range: { start: { line: 0, character: 1 }, end: { line: 0, character: 2 } },
            severity: 2,
            message: "Example warning",
          },
          // The full path is what matters here: the hub validates this batch
          // unconditionally, so a hint that it rejected would drop the warning
          // above along with it.
          {
            range: { start: { line: 1, character: 0 }, end: { line: 1, character: 4 } },
            severity: 4,
            tags: [1],
            message: "Unused import",
          },
        ],
      },
    );
    expect(delegate.batches[0].filePath).toBe(filePath);
    expect(delegate.batches[0].messages[0].severity).toBe("warning");
    expect(delegate.batches[0].messages[1].severity).toBe("hint");
    expect(delegate.batches[0].messages[1].tags).toEqual(["unnecessary"]);
    expect(indieConfig.markerInvalidation).toBe("never");
    registration.dispose();
  });

  it("publishes workspace diagnostics for unopened files and preserves unchanged reports", async () => {
    const main = lumine.packages.getActivePackage("ide").mainModule;
    const batches = [];
    const registration = main.consumeLinterRegistry(() => ({
      setMessages: (filePath, messages) => batches.push({ filePath, messages }),
      dispose() {},
    }));
    const adapter = {
      id: "workspace-diagnostics",
      displayName: "Workspace Diagnostics",
      grammarScopes: ["source.ts"],
      resolveServer: async () => null,
    };
    main.manager.registerAdapter(adapter);
    const ServerSession = require("../lib/server-session");
    const session = new ServerSession(main.manager, adapter, "C:\\project", {});
    const filePath = require("path").resolve("project", "unopened.ts");
    const uri = require("url").pathToFileURL(filePath).href;
    const diagnostic = {
      range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
      message: "workspace error",
    };

    await session.processWorkspaceDiagnosticItems([
      { uri, version: null, kind: "full", resultId: "w1", items: [diagnostic] },
    ]);
    await session.processWorkspaceDiagnosticItems([
      { uri, version: null, kind: "unchanged", resultId: "w2" },
    ]);

    await conditionPromise(() => batches.length === 1);
    expect(batches.length).toBe(1);
    expect(batches[0].filePath).toBe(filePath);
    expect(batches[0].messages.map(({ excerpt }) => excerpt)).toEqual(["workspace error"]);
    expect(session.previousWorkspaceDiagnosticResultIds()).toEqual([{ uri, value: "w2" }]);

    await session.processWorkspaceDiagnosticItems([
      { uri, version: null, kind: "full", resultId: "w3", items: [] },
    ]);
    expect(batches.at(-1)).toEqual({ filePath, messages: [] });
    registration.dispose();
  });

  it("aggregates cell diagnostics per notebook and evicts cell by cell", () => {
    const main = lumine.packages.getActivePackage("ide").mainModule;
    const C = require("../lib/converters");
    const delegate = {
      batches: [],
      setMessages(filePath, messages) {
        this.batches.push({ filePath, messages });
      },
      dispose() {},
    };
    const registration = main.consumeLinterRegistry(() => delegate);
    const notebookPath = require("path").resolve("proj", "nb.ipynb");
    // Cell c2 sits at index 2 — a markdown cell between them — so the linter
    // cell numbers are full-list based, not code-cell based.
    const record = {
      filePath: notebookPath,
      notebookType: "jupyter-notebook",
      cellIndexOf: (id) => ({ c1: 0, c2: 2 })[id] ?? -1,
    };
    const editorA = { getRootScopeDescriptor: () => null };
    const editorB = { getRootScopeDescriptor: () => null };
    main.manager.workspaceDocuments.bind(editorA, {
      editor: editorA,
      uri: C.cellUri(notebookPath, "c1"),
      cellId: "c1",
      record,
    });
    main.manager.workspaceDocuments.bind(editorB, {
      editor: editorB,
      uri: C.cellUri(notebookPath, "c2"),
      cellId: "c2",
      record,
    });
    const diagnostic = (message) => ({
      range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
      severity: 1,
      message,
    });
    const adapter = {
      id: "test:notebook-diagnostics",
      displayName: "Notebook Language Server",
      grammarScopes: ["source.linter-test"],
      resolveServer: async () => null,
    };
    main.manager.registerAdapter(adapter);
    const session = { adapter };

    main.manager.publishDiagnostics(session, {
      uri: C.cellUri(notebookPath, "c1"),
      diagnostics: [diagnostic("one")],
    });
    main.manager.publishDiagnostics(session, {
      uri: C.cellUri(notebookPath, "c2"),
      diagnostics: [diagnostic("two")],
    });
    // One batch per publish, each carrying the WHOLE notebook: the delegate
    // replaces a file's bucket, so per-cell batches would erase each other.
    const combined = delegate.batches[delegate.batches.length - 1];
    expect(combined.filePath).toBe(notebookPath);
    expect(combined.messages.length).toBe(2);
    expect(combined.messages.map((m) => m.location.cell).sort()).toEqual([1, 3]);
    expect(combined.messages.every((m) => m.location.file === notebookPath)).toBe(true);
    expect(combined.messages.every((m) => m.location.buffer === undefined)).toBe(true);

    // An empty publish evicts that cell and keeps the rest.
    main.manager.publishDiagnostics(session, {
      uri: C.cellUri(notebookPath, "c1"),
      diagnostics: [],
    });
    const after = delegate.batches[delegate.batches.length - 1];
    expect(after.filePath).toBe(notebookPath);
    expect(after.messages.length).toBe(1);
    expect(after.messages[0].location.cell).toBe(3);

    main.manager.workspaceDocuments.unbind(editorA);
    main.manager.workspaceDocuments.unbind(editorB);
    registration.dispose();
  });

  it("keeps a replacement session's truncated cell report when an older session is cleared", () => {
    const main = lumine.packages.getActivePackage("ide").mainModule;
    const C = require("../lib/converters");
    const notebookPath = require("path").resolve("proj", "replacement.ipynb");
    const uri = C.cellUri(notebookPath, "cell");
    const editor = { getRootScopeDescriptor: () => null };
    main.manager.workspaceDocuments.bind(editor, {
      editor,
      uri,
      cellId: "cell",
      record: { filePath: notebookPath, cellIndexOf: () => 0 },
    });
    const delegate = { setMessages: jasmine.createSpy("setMessages"), dispose() {} };
    const registration = main.consumeLinterRegistry(() => delegate);
    const adapter = {
      id: "test:replacement-cell",
      displayName: "Cell Language Server",
      grammarScopes: ["source.linter-test"],
      resolveServer: async () => null,
    };
    main.manager.registerAdapter(adapter);
    const previous = { adapter };
    const current = { adapter };
    const report = (session, message) =>
      main.manager.publishDiagnostics(session, {
        uri,
        diagnostics: [
          {
            range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
            severity: 1,
            message,
          },
        ],
      });

    report(previous, "previous");
    main.manager.publishDiagnostics(current, { uri, diagnostics: [], omittedCount: 42 });
    main.manager.clearDiagnosticsForSession(previous);
    expect(delegate.setMessages.calls.mostRecent().args).toEqual([
      notebookPath,
      [],
      { omittedCount: 42 },
    ]);
    main.manager.clearDiagnosticsForSession(current);
    expect(delegate.setMessages.calls.mostRecent().args).toEqual([
      notebookPath,
      [],
      { omittedCount: 0 },
    ]);
    main.manager.workspaceDocuments.unbind(editor);
    registration.dispose();
  });

  it("says why a server that keeps dying has stopped, and offers its log", async () => {
    // The whole point is that the reason is in the log and nothing said to look
    // there, so the notification is only useful if it carries the way in.
    const main = lumine.packages.getActivePackage("ide").mainModule;
    spyOn(lumine.notifications, "addError");
    spyOn(main, "showLogForAdapter");
    lumine.config.set("ide.restartLimit", 1);

    const session = {
      adapter: { id: "ide-example", displayName: "Example Language Server" },
      // The failure run, which is what the notification counts: one restart
      // that died again is what used the single restart this allows.
      failureCount: 1,
      restartCount: 1,
      runningSince: null,
      state: "failed",
    };
    // Through the manager, so this covers the subscription rather than the
    // method: deleting the wiring in activate() has to fail this.
    publishSession(main.manager, session);
    main.manager.scheduleRestart(session);

    expect(lumine.notifications.addError).toHaveBeenCalled();
    const [title, options] = lumine.notifications.addError.calls.mostRecent().args;
    expect(title).toContain("Example Language Server");
    expect(options.description).toContain("restarted 1 time");
    expect(options.buttons.map((button) => button.text)).toEqual(["Open Log"]);

    options.buttons[0].onDidClick();
    expect(main.showLogForAdapter).toHaveBeenCalledWith("ide-example");
    lumine.config.unset("ide.restartLimit");
  });

  const gaveUp = () => ({
    adapter: { id: "ide-example", displayName: "Example Language Server" },
    failureCount: 1,
  });

  it("opens server logs with the plain-text grammar", async () => {
    const main = lumine.packages.getActivePackage("ide").mainModule;
    await lumine.packages.activatePackage("language-text");
    spyOn(main.manager, "getLog").and.returnValue("server log");

    const editor = await main.showLogForAdapter("ide-example");

    expect(editor.getText()).toBe("server log");
    expect(editor.getGrammar().scopeName).toBe("text.plain");
  });

  // A notification button dismisses nothing on its own, and this banner sits
  // over the workspace center the log opens into.
  it("closes the banner it raised once the log it pointed at is open", async () => {
    const main = lumine.packages.getActivePackage("ide").mainModule;
    lumine.notifications.clear();
    const editor = await lumine.workspace.open();
    spyOn(main, "showLogForAdapter").and.returnValue(Promise.resolve(editor));

    main.reportServerGaveUp(gaveUp());
    const notification = lumine.notifications.getNotifications().at(-1);
    await notification.getOptions().buttons[0].onDidClick();
    expect(main.showLogForAdapter).toHaveBeenCalledWith("ide-example");
    expect(notification.isDismissed()).toBe(true);
  });

  // An open can decline, e.g. when the workspace center is full, and then the
  // notification is the one record left of what happened.
  it("keeps the banner up when the log could not be opened", async () => {
    const main = lumine.packages.getActivePackage("ide").mainModule;
    lumine.notifications.clear();
    spyOn(main, "showLogForAdapter").and.returnValue(Promise.resolve());

    main.reportServerGaveUp(gaveUp());
    const notification = lumine.notifications.getNotifications().at(-1);
    await notification.getOptions().buttons[0].onDidClick();
    expect(notification.isDismissed()).toBe(false);
  });
});
