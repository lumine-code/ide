const { describe, beforeEach, afterEach, it, mock } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const windowService = require("../../spec/helpers/window-service");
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
const makeBusySignal = require("../../spec/helpers/busy-signal");
const { publishSession } = require("../../spec/helpers/session-fixtures");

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
    assert.equal(typeof service.registerAdapter, "function");
    assert.equal(typeof service.adaptersForEditor, "function");
    assert.equal(typeof service.onDidChangeAdapters, "function");
    assert.equal(typeof service.createProjectDiagnostics, "function");
    assert.equal(typeof service.sessionForEditor, "function");
    assert.equal(typeof service.activeSessionsForEditor, "function");
    assert.equal(typeof service.requestForDocument, "function");
    assert.equal(typeof service.activeSessionForFeature, "function");
    assert.equal(typeof service.applyWorkspaceEdit, "function");
    assert.equal(typeof service.willCreateFiles, "function");
    assert.equal(typeof service.willRenameFiles, "function");
    assert.equal(typeof service.willDeleteFiles, "function");
    assert.equal(typeof service.didCreateFiles, "function");
    assert.equal(typeof service.didRenameFiles, "function");
    assert.equal(typeof service.didDeleteFiles, "function");
    const hyperclick = main.provideHyperclick();
    assert.equal(hyperclick.providerName, "ide");
    assert.equal(typeof hyperclick.getSuggestionForWord, "function");
  });

  it("publishes one service per activation and refuses retained calls after reactivation", async () => {
    let main = lumine.packages.getActivePackage("ide").mainModule;
    const previous = main.provideIde();
    assert.equal(main.provideIde(), previous);
    await lumine.packages.deactivatePackage("ide");
    assert.throws(() => previous.getSessions(), { message: /no longer active/ });
    await lumine.packages.activatePackage("ide");
    main = lumine.packages.getActivePackage("ide").mainModule;
    const current = main.provideIde();
    assert.notEqual(current, previous);
    assert.throws(() => previous.registerAdapter({}), { message: /no longer active/ });
    assert.deepEqual(current.getSessions(), []);
  });

  it("cancels lazy server bootstrap instead of resuming a command in a later activation", async () => {
    const main = lumine.packages.getActivePackage("ide").mainModule;
    let finish;
    const pack = lumine.packages.getActivePackage("ide");
    const CustomServers = createRequire(path.join(pack.path, "package.json"))(
      "./lib/custom-servers",
    );
    mock.method(
      CustomServers.prototype,
      "activate",
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const resumed = mock.fn();
    const pending = main.ensureCustomServers().then(resumed, (error) => error);
    const command = main.withCustomServers(resumed);
    await lumine.packages.deactivatePackage("ide");
    await lumine.packages.activatePackage("ide");
    finish();
    const result = await pending;
    assert.equal(result?.name, "AbortError");
    assert.equal(await command, undefined);
    assert.equal(resumed.mock.callCount(), 0);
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
      assert.equal(notification.getType(), "warning");
      assert.equal(notification.getMessage(), "Unable to find Missingtool");
    });

    it("says it once per window however many editors ask", () => {
      service.registerAdapter(adapterFor(descriptor));
      service.reportMissingServer("ide-missing");
      assert.equal(service.reportMissingServer("ide-missing"), null);
      assert.equal(lumine.notifications.getNotifications().length, 1);
    });

    it("offers Install only when the adapter says where to get the server", () => {
      service.registerAdapter(adapterFor(descriptor));
      const withSource = service.reportMissingServer("ide-missing");
      assert.deepEqual(
        withSource.getOptions().buttons.map(({ text }) => text),
        ["Install Missingtool", "Never Ask Again"],
      );
    });

    it("offers Install for an adapter that manages its server with an install hook", () => {
      const adapter = adapterFor(undefined);
      adapter.managedServerDisplayName = "Missing Toolchain";
      adapter.installServer = async () => ({ binary: "missing-tool" });
      service.registerAdapter(adapter);

      const notification = service.reportMissingServer("ide-missing");

      assert.deepEqual(
        notification.getOptions().buttons.map(({ text }) => text),
        ["Install Missing Toolchain", "Never Ask Again"],
      );
    });

    it("offers only the opt-out when there is nowhere to install from", () => {
      service.registerAdapter(adapterFor(undefined));
      const notification = service.reportMissingServer("ide-missing");
      assert.deepEqual(
        notification.getOptions().buttons.map(({ text }) => text),
        ["Never Ask Again"],
      );
    });

    it("stays silent once Never Ask Again has been pressed", () => {
      service.registerAdapter(adapterFor(descriptor));
      const notification = service.reportMissingServer("ide-missing");
      notification.getOptions().buttons.at(-1).onDidClick();
      // Written to the package's settings, so it survives a reload and can be
      // undone on the page it belongs to.
      assert.equal(lumine.config.get("ide-missing.notifyWhenMissing"), false);

      main.missingReported.clear();
      assert.equal(service.reportMissingServer("ide-missing"), null);
      lumine.config.unset("ide-missing.notifyWhenMissing");
    });

    // A notification button dismisses nothing on its own, and both of these are
    // terminal, so a banner still asking the question is the whole of what the
    // user sees after answering it.
    it("closes itself once Never Ask Again has been pressed", () => {
      service.registerAdapter(adapterFor(descriptor));
      const notification = service.reportMissingServer("ide-missing");
      notification.getOptions().buttons.at(-1).onDidClick();
      assert.equal(notification.isDismissed(), true);
      lumine.config.unset("ide-missing.notifyWhenMissing");
    });

    it("closes itself once Install has been pressed", () => {
      service.registerAdapter(adapterFor(descriptor));
      const installServerResult = Promise.resolve();
      mock.method(main, "installServer", () => installServerResult);
      const notification = service.reportMissingServer("ide-missing");
      notification.getOptions().buttons.at(0).onDidClick();
      assert.ok(
        main.installServer.mock.calls.some((call) =>
          isDeepStrictEqual(call.arguments, ["ide-missing"]),
        ),
      );
      assert.equal(notification.isDismissed(), true);
    });

    it("is armed again once a session for that adapter starts", () => {
      service.registerAdapter(adapterFor(descriptor));
      service.reportMissingServer("ide-missing");
      assert.equal(main.missingReported.has("ide-missing"), true);
      // A session exists only because resolveServer found something, so a
      // server removed later is reported once more rather than staying silent.
      main.manager.didChangeSession({ adapter: { id: "ide-missing" }, state: "starting" });
      assert.equal(main.missingReported.has("ide-missing"), false);
    });

    it("ignores an adapter that is not registered", () => {
      assert.equal(service.reportMissingServer("ide-not-registered"), null);
    });
  });

  it("keeps document operations out of its workspace command surface", () => {
    const commands = lumine.commands.findCommands({
      target: lumine.views.getView(lumine.workspace),
    });
    assert.ok(commands.map(({ name }) => name).includes("ide:show-problems"));
    assert.ok(commands.map(({ name }) => name).includes("ide:restart"));
    assert.ok(commands.map(({ name }) => name).includes("ide:servers"));
    const editor = lumine.workspace.buildTextEditor();
    try {
      for (const name of [
        "ide:format",
        "ide:fold-server-ranges",
        "ide:expand-selection-range",
        "ide:select-linked-ranges",
        "ide:color-presentation",
      ]) {
        assert.ok(!commands.map(({ name }) => name).includes(name));
        assert.equal(lumine.commands.canDispatch(editor.getElement(), name), true);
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
    assert.equal(typeof provider.scopeSelector, "string");
    assert.ok(provider.scopeSelector.length > 0);
    assert.equal(provider.selector, undefined);
    assert.equal(provider.disableForSelector, undefined);
    assert.equal(typeof provider.getSuggestions, "function");
  });

  it("routes an embedded editor's request to the latest live suggestion-list registration", async () => {
    if (lumine.packages.isPackageActive("autocomplete"))
      await lumine.packages.deactivatePackage("autocomplete");
    const main = lumine.packages.getActivePackage("ide").mainModule;
    const provider = main.provideAutocomplete();
    const activeEditor = await lumine.workspace.open();
    const embeddedEditor = lumine.workspace.buildTextEditor();
    const earlierActivate = mock.fn();
    const latestActivate = mock.fn();
    const earlierService = { activate: earlierActivate, cancel() {} };
    const latestService = { activate: latestActivate, cancel() {} };
    const completionProvider = main.completionProvider;
    const hub = lumine.packages.serviceHub;
    const stale = hub.provide("autocomplete.suggestion-list", "1.0.0", earlierService);
    const earlier = hub.provide("autocomplete.suggestion-list", "1.0.0", earlierService);
    const executeOnServer = mock.fn();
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
      assert.equal(main.completionProvider, completionProvider);
      assert.equal(lumine.workspace.getActiveTextEditor(), activeEditor);
      stale.dispose();
      provider.onDidInsertSuggestion(request);
      assert.equal(earlierActivate.mock.callCount(), 0);
      assert.deepEqual(
        latestActivate.mock.calls.map((call) => call.arguments),
        [[embeddedEditor]],
      );

      publications.registrations.dispose();
      assert.deepEqual(
        earlierActivate.mock.calls.map((call) => call.arguments),
        [[embeddedEditor]],
      );
      assert.deepEqual(
        latestActivate.mock.calls.map((call) => call.arguments),
        [[embeddedEditor]],
      );

      earlier.dispose();
      assert.equal(hub.hasProvider("autocomplete.suggestion-list", "^1.0.0"), false);
      provider.onDidInsertSuggestion(request);
      assert.deepEqual(
        earlierActivate.mock.calls.map((call) => call.arguments),
        [[embeddedEditor]],
      );
      assert.deepEqual(
        latestActivate.mock.calls.map((call) => call.arguments),
        [[embeddedEditor]],
      );
      assert.equal(executeOnServer.mock.callCount(), 0);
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
    const earlierToggle = mock.fn();
    const result = Promise.resolve();
    const latestToggle = mock.fn(() => result);
    const earlierService = { toggleSignatureHelp: earlierToggle };
    const hub = lumine.packages.serviceHub;
    const stale = hub.provide("hover", "1.0.0", earlierService);
    const earlier = hub.provide("hover", "1.0.0", earlierService);
    const latest = hub.provide("hover", "1.0.0", { toggleSignatureHelp: latestToggle });
    const executeOnServer = mock.fn();
    const request = {
      editor: embeddedEditor,
      suggestion: {
        _lspItem: { command: { command: "editor.action.triggerParameterHints" } },
        _lspSession: { request: executeOnServer },
      },
    };
    mock.method(lumine.commands, "dispatch", () => {});
    try {
      assert.equal(lumine.workspace.getActiveTextEditor(), activeEditor);
      stale.dispose();
      assert.equal(provider.onDidInsertSuggestion(request), undefined);
      assert.equal(earlierToggle.mock.callCount(), 0);
      assert.deepEqual(
        latestToggle.mock.calls.map((call) => call.arguments),
        [[embeddedEditor]],
      );

      latest.dispose();
      provider.onDidInsertSuggestion(request);
      assert.deepEqual(
        earlierToggle.mock.calls.map((call) => call.arguments),
        [[embeddedEditor]],
      );
      assert.deepEqual(
        latestToggle.mock.calls.map((call) => call.arguments),
        [[embeddedEditor]],
      );

      earlier.dispose();
      assert.equal(hub.hasProvider("hover", "^1.0.0"), false);
      provider.onDidInsertSuggestion(request);
      assert.deepEqual(
        earlierToggle.mock.calls.map((call) => call.arguments),
        [[embeddedEditor]],
      );
      assert.deepEqual(
        latestToggle.mock.calls.map((call) => call.arguments),
        [[embeddedEditor]],
      );
      assert.equal(lumine.commands.dispatch.mock.callCount(), 0);
      assert.equal(executeOnServer.mock.callCount(), 0);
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

    assert.equal(main.provideAutocomplete(), first);
    assert.equal(typeof first.getSuggestions, "function");
  });

  it("publishes separate stable symbol facades without loading the providers", () => {
    const main = lumine.packages.getActivePackage("ide").mainModule;
    mock.method(main, "ensureProviders");
    const document = main.provideDocumentSymbolProvider();
    const workspace = main.provideWorkspaceSymbolProvider();
    const definition = main.provideDefinitionProvider();
    assert.equal(main.provideDocumentSymbolProvider(), document);
    assert.equal(main.provideWorkspaceSymbolProvider(), workspace);
    assert.equal(main.provideDefinitionProvider(), definition);
    assert.equal(typeof document.getDocumentSymbols, "function");
    assert.equal(typeof document.getDocumentSymbolSources, "function");
    assert.equal(typeof document.onDidInvalidateDocumentSymbols, "function");
    assert.equal(typeof workspace.searchWorkspaceSymbols, "function");
    assert.equal(typeof workspace.onDidInvalidateWorkspaceSymbols, "function");
    assert.equal(typeof definition.getDefinitions, "function");
    assert.equal(main.ensureProviders.mock.callCount(), 0);
  });

  it("keeps all four formatting eligibility checks behind the lazy facade", async () => {
    const main = lumine.packages.getActivePackage("ide").mainModule;
    const canFormat = mock.fn(async () => true);
    const ensureProvidersResult = { codeFormatProvider: { canFormat } };
    mock.method(main, "ensureProviders", () => ensureProvidersResult);
    const services = [
      [main.provideCodeFormatRange(), "formatRange"],
      [main.provideCodeFormatFile(), "formatFile"],
      [main.provideCodeFormatOnType(), "formatOnType"],
      [main.provideCodeFormatOnSave(), "formatOnSave"],
    ];
    assert.equal(main.ensureProviders.mock.callCount(), 0);
    const editor = {},
      request = { isCurrent: () => true };
    for (const [service, method] of services) {
      assert.equal(await service.canFormat(editor, request), true);
      assert.ok(
        canFormat.mock.calls.some((call) =>
          isDeepStrictEqual(call.arguments, [editor, method, request]),
        ),
      );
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
      const executor = { formatEditor: mock.fn(async () => true) };
      main.consumeCodeFormatExecutor(executor);
      mock.method(main, "ensureProviders");

      await main.format({ target: lumine.views.getView(clicked) });

      assert.ok(
        executor.formatEditor.mock.calls.some((call) =>
          isDeepStrictEqual(call.arguments, [
            clicked,
            {
              provider: "ide",
              reason: "manual",
              range: clicked.getBuffer().getRange(),
            },
          ]),
        ),
      );
      assert.equal(main.ensureProviders.mock.callCount(), 0);
    });

    it("warns when the hub is missing or no language server can format the file", async () => {
      const editor = await lumine.workspace.open();
      editors.push(editor);
      const warning = mock.method(lumine.notifications, "addWarning", () => {});
      const activeExecutor = mock.getter(main, "codeFormatExecutor", () => null);

      await main.format();
      assert.ok(
        warning.mock.calls.some((call) =>
          isDeepStrictEqual(call.arguments, [
            "Language-server formatting requires active code-format.",
          ]),
        ),
      );

      activeExecutor.mock.restore();
      main.consumeCodeFormatExecutor({ formatEditor: async () => false });
      await main.format();
      assert.ok(
        warning.mock.calls.some((call) =>
          isDeepStrictEqual(call.arguments, [
            "No language-server formatter available for this file.",
          ]),
        ),
      );
    });

    it("stays silent when the hub cancels an obsolete formatting request", async () => {
      const editor = await lumine.workspace.open();
      editors.push(editor);
      const warning = mock.method(lumine.notifications, "addWarning", () => {});
      main.consumeCodeFormatExecutor({ formatEditor: async () => null });

      await main.format();

      assert.equal(warning.mock.callCount(), 0);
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
      assert.equal(main.codeFormatExecutor, executor);
      const failure = mock.method(lumine.notifications, "addError", () => {});

      await main.format();

      assert.ok(
        failure.mock.calls.some((call) =>
          isDeepStrictEqual(call.arguments, [
            "Language-server formatting failed.",
            {
              detail: "server failed",
              dismissable: true,
            },
          ]),
        ),
      );
      second.dispose();
      assert.equal(main.codeFormatExecutor, original);
    });

    it("keeps an in-flight format while later commands use the restored executor", async () => {
      const editor = await lumine.workspace.open();
      editors.push(editor);
      const { constructor: ServiceHub } = lumine.packages.serviceHub;
      const hub = new ServiceHub();
      hub.consume("code-format.executor", "^1.0.0", main.consumeCodeFormatExecutor.bind(main));
      const pending = Promise.withResolvers();
      const earlier = { formatEditor: mock.fn(async () => true) };
      const latest = {
        formatEditor: mock.fn(() => pending.promise),
      };
      const dispatch = () => lumine.commands.dispatch(editor.getElement(), "ide:format");
      try {
        hub.provide("code-format.executor", "1.0.0", earlier);
        const latestEdge = hub.provide("code-format.executor", "1.0.0", latest);
        const warning = mock.method(lumine.notifications, "addWarning", () => {});
        const started = dispatch();
        assert.equal(latest.formatEditor.mock.callCount(), 1);
        assert.equal(earlier.formatEditor.mock.callCount(), 0);

        latestEdge.dispose();
        await dispatch();
        assert.equal(earlier.formatEditor.mock.callCount(), 1);

        pending.resolve(false);
        await started;
        assert.equal(latest.formatEditor.mock.callCount(), 1);
        assert.deepEqual(
          warning.mock.calls.map((call) => call.arguments),
          [["No language-server formatter available for this file."]],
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
      assert.ok(!names.includes(parent));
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
    const will = mock.method(main.manager, "prepareRenameFiles", () => waiting);
    const did = mock.method(main.manager, "didRenameFiles", () => {});
    const registration = main.consumeTreeViewFileOperations(service);
    const payload = { files: [{ oldPath: "before", newPath: "after" }] };

    for (const ordinary of [payload, { ...payload, updateReferences: false }])
      assert.equal(callbacks.get("onWillRenameFiles")(ordinary), true);
    assert.equal(will.mock.callCount(), 0);

    const referenceUpdate = { ...payload, updateReferences: true };
    const preparation = callbacks.get("onWillRenameFiles")(referenceUpdate);
    let settled = false;
    preparation.then(() => (settled = true));
    await Promise.resolve();
    assert.equal(settled, false);
    assert.equal(will.mock.callCount(), 1);
    assert.equal(will.mock.calls.at(-1).arguments[0].files, referenceUpdate.files);
    assert.equal(will.mock.calls.at(-1).arguments[0].updateReferences, true);
    assert.equal(typeof will.mock.calls.at(-1).arguments[0].signal.addEventListener, "function");
    const stage = {
      hasEdits: () => true,
      commit: mock.fn(async () => true),
      dispose: mock.fn(),
    };
    release(stage);
    assert.equal(await preparation, stage);
    assert.equal(stage.commit.mock.callCount(), 0);

    callbacks.get("onDidRenameFiles")(payload);

    assert.ok(did.mock.calls.some((call) => isDeepStrictEqual(call.arguments, [payload])));
    const direct = mock.method(main.manager, "willRenameFiles", async () => true);
    assert.equal(await main.provideIde().willRenameFiles(payload), true);
    assert.deepEqual(
      direct.mock.calls.map((call) => call.arguments),
      [[payload]],
    );
    registration.dispose();
    assert.equal(callbacks.size, 0);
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
        commit: mock.fn(),
        dispose: mock.fn(),
      };
      mock.method(main.manager, "prepareRenameFiles", async () => stage);
      const warning = mock.method(lumine.notifications, "addWarning", () => {});
      const registration = main.consumeTreeViewFileOperations(service);
      const allowed = await callbacks.get("onWillRenameFiles")({
        files: [],
        updateReferences: true,
      });

      assert.equal(allowed, !hasEdits);
      assert.equal(stage.commit.mock.callCount(), 0);
      assert.deepEqual(
        stage.dispose.mock.calls.map((call) => call.arguments),
        [[]],
      );
      assert.equal(warning.mock.callCount(), hasEdits ? 1 : 0);
      registration.dispose();
    });
  }

  it("hands the neutral file-operation executor to the manager", () => {
    const main = lumine.packages.getActivePackage("ide").mainModule;
    const executor = { prepare() {} };
    const registration = main.consumeFileOperationsExecutor(executor);

    assert.equal(main.manager.fileOperations.executor, executor);
    registration.dispose();
    assert.equal(main.manager.fileOperations.executor, null);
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
    const did = mock.method(main.manager, "didCreateFiles", () => {});
    const payload = { files: [{ path: "created" }] };

    oldEdge.dispose();
    queued(payload);
    assert.equal(did.mock.callCount(), 0);
    current.callbacks.get("onDidCreateFiles")(payload);
    assert.deepEqual(
      did.mock.calls.map((call) => call.arguments),
      [[payload]],
    );
    currentEdge.dispose();
  });

  it("keeps a renewed file-operation edge when the same executor is supplied again", () => {
    const main = lumine.packages.getActivePackage("ide").mainModule;
    const executor = { prepare() {} };
    const previous = main.consumeFileOperationsExecutor(executor);
    const current = main.consumeFileOperationsExecutor(executor);

    previous.dispose();
    assert.equal(main.manager.fileOperations.executor, executor);
    current.dispose();
    assert.equal(main.manager.fileOperations.executor, null);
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
      assert.equal(main.manager.fileOperations.executor, later);
      second.dispose();
      assert.equal(main.manager.fileOperations.executor, earlier);

      duplicate = hub.provide("file-operations.executor", "1.0.0", earlier);
      duplicate.dispose();
      assert.equal(main.manager.fileOperations.executor, earlier);
      first.dispose();
      assert.equal(main.manager.fileOperations.executor, null);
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
    assert.deepEqual(
      signal.entries().map(({ title }) => title),
      ["Checking"],
    );

    // Dropping the service unhooks the manager rather than leaving a stale
    // provider it would keep reporting into.
    registration.dispose();
    assert.equal(main.manager.activity.busySignal, original);
    assert.equal(signal.providers.size, 0);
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
    assert.equal(oldSignal.providers.size, 0);
    assert.equal(main.manager.activity.busySignal, nextSignal);
    assert.deepEqual(
      nextSignal.entries().map(({ title }) => title),
      ["Checking"],
    );
    task.dispose();
    nextRegistration.dispose();
  });

  it("keeps managed installation activity across service replacement", async () => {
    const main = lumine.packages.getActivePackage("ide").mainModule;
    let installationChanged;
    const following = { dispose: mock.fn() };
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
    const ensureManagedServersResult = main.managedServers;
    mock.method(main, "ensureManagedServers", () => ensureManagedServersResult);
    main.manager.adapters.set("test-install", { displayName: "Test Server" });
    const oldSignal = makeBusySignal();
    const nextSignal = makeBusySignal();
    const oldRegistration = main.consumeBusySignal(oldSignal);
    let finish;
    const pending = new Promise((resolve) => (finish = resolve));
    const report = mock.fn();
    const work = main.runManaged("test-install", "Installing", report)(() => pending);
    assert.equal(oldSignal.entries()[0].title, "Installing Test Server");
    const nextRegistration = main.consumeBusySignal(nextSignal);
    installationChanged({ adapterId: "other", status: "downloading" });
    installationChanged({ adapterId: "test-install", status: "unpacking" });
    assert.equal(nextSignal.entries()[0].title, "Unpacking Test Server");
    nextRegistration.dispose();
    assert.equal(nextSignal.providers.size, 0);
    assert.equal(oldSignal.entries()[0].title, "Unpacking Test Server");
    finish({ version: "1.0.0" });
    await work;
    assert.ok(
      report.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, ["Test Server", { version: "1.0.0" }]),
      ),
    );
    assert.equal(following.dispose.mock.callCount(), 1);
    assert.equal(oldSignal.providers.size, 0);
    oldRegistration.dispose();
  });

  it("adds its status-bar item to the code-intelligence band", () => {
    const main = lumine.packages.getActivePackage("ide").mainModule;
    const tiles = [];
    const registration = main.consumeStatusBar(windowService(fakeStatusBar(tiles)));
    assert.equal(tiles.length, 1);
    // Outside source control (310) on the right panel.
    assert.equal(tiles[0].priority, 250);
    assert.equal(tiles[0].item, main.serverStatus.element);

    registration.dispose();
    assert.equal(tiles[0].destroyed, true);
    assert.equal(main.serverStatus, null);
  });

  it("keeps the current status item when a previous service edge is disposed", () => {
    const main = lumine.packages.getActivePackage("ide").mainModule;
    const tiles = [];
    const previous = main.consumeStatusBar(windowService(fakeStatusBar(tiles)));
    const current = main.consumeStatusBar(windowService(fakeStatusBar(tiles)));
    const view = main.serverStatus;

    previous.dispose();
    assert.equal(tiles[0].destroyed, true);
    assert.equal(tiles[1].destroyed, false);
    assert.equal(main.serverStatus, view);
    current.dispose();
    assert.equal(tiles[1].destroyed, true);
    assert.equal(main.serverStatus, null);
  });

  it("removes the status-bar item on deactivation", async () => {
    const main = lumine.packages.getActivePackage("ide").mainModule;
    const tiles = [];
    // The disposable consumeStatusBar returns belongs to the status-bar
    // package, so it never fires when this package deactivates.
    main.consumeStatusBar(windowService(fakeStatusBar(tiles)));
    await lumine.packages.deactivatePackage("ide");
    assert.equal(tiles[0].destroyed, true);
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
    assert.equal(delegate.batches[0].filePath, filePath);
    assert.equal(delegate.batches[0].messages[0].severity, "warning");
    assert.equal(delegate.batches[0].messages[1].severity, "hint");
    assert.deepEqual(delegate.batches[0].messages[1].tags, ["unnecessary"]);
    assert.equal(indieConfig.markerInvalidation, "never");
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
    const ServerSession = require("../../lib/server-session");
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
    assert.equal(batches.length, 1);
    assert.equal(batches[0].filePath, filePath);
    assert.deepEqual(
      batches[0].messages.map(({ excerpt }) => excerpt),
      ["workspace error"],
    );
    assert.deepEqual(session.previousWorkspaceDiagnosticResultIds(), [{ uri, value: "w2" }]);

    await session.processWorkspaceDiagnosticItems([
      { uri, version: null, kind: "full", resultId: "w3", items: [] },
    ]);
    assert.deepEqual(batches.at(-1), { filePath, messages: [] });
    registration.dispose();
  });

  it("aggregates cell diagnostics per notebook and evicts cell by cell", () => {
    const main = lumine.packages.getActivePackage("ide").mainModule;
    const C = require("../../lib/converters");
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
    assert.equal(combined.filePath, notebookPath);
    assert.equal(combined.messages.length, 2);
    assert.deepEqual(combined.messages.map((m) => m.location.cell).sort(), [1, 3]);
    assert.equal(
      combined.messages.every((m) => m.location.file === notebookPath),
      true,
    );
    assert.equal(
      combined.messages.every((m) => m.location.buffer === undefined),
      true,
    );

    // An empty publish evicts that cell and keeps the rest.
    main.manager.publishDiagnostics(session, {
      uri: C.cellUri(notebookPath, "c1"),
      diagnostics: [],
    });
    const after = delegate.batches[delegate.batches.length - 1];
    assert.equal(after.filePath, notebookPath);
    assert.equal(after.messages.length, 1);
    assert.equal(after.messages[0].location.cell, 3);

    main.manager.workspaceDocuments.unbind(editorA);
    main.manager.workspaceDocuments.unbind(editorB);
    registration.dispose();
  });

  it("keeps a replacement session's truncated cell report when an older session is cleared", () => {
    const main = lumine.packages.getActivePackage("ide").mainModule;
    const C = require("../../lib/converters");
    const notebookPath = require("path").resolve("proj", "replacement.ipynb");
    const uri = C.cellUri(notebookPath, "cell");
    const editor = { getRootScopeDescriptor: () => null };
    main.manager.workspaceDocuments.bind(editor, {
      editor,
      uri,
      cellId: "cell",
      record: { filePath: notebookPath, cellIndexOf: () => 0 },
    });
    const delegate = { setMessages: mock.fn(), dispose() {} };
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
    assert.deepEqual(delegate.setMessages.mock.calls.at(-1).arguments, [
      notebookPath,
      [],
      { omittedCount: 42 },
    ]);
    main.manager.clearDiagnosticsForSession(current);
    assert.deepEqual(delegate.setMessages.mock.calls.at(-1).arguments, [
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
    mock.method(lumine.notifications, "addError", () => {});
    mock.method(main, "showLogForAdapter", () => {});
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

    assert.notEqual(lumine.notifications.addError.mock.callCount(), 0);
    const [title, options] = lumine.notifications.addError.mock.calls.at(-1).arguments;
    assert.ok(title.includes("Example Language Server"));
    assert.ok(options.description.includes("restarted 1 time"));
    assert.deepEqual(
      options.buttons.map((button) => button.text),
      ["Open Log"],
    );

    options.buttons[0].onDidClick();
    assert.ok(
      main.showLogForAdapter.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, ["ide-example"]),
      ),
    );
    lumine.config.unset("ide.restartLimit");
  });

  const gaveUp = () => ({
    adapter: { id: "ide-example", displayName: "Example Language Server" },
    failureCount: 1,
  });

  it("opens server logs with the plain-text grammar", async () => {
    const main = lumine.packages.getActivePackage("ide").mainModule;
    await lumine.packages.activatePackage("language-text");
    mock.method(main.manager, "getLog", () => "server log");

    const editor = await main.showLogForAdapter("ide-example");

    assert.equal(editor.getText(), "server log");
    assert.equal(editor.getGrammar().scopeName, "text.plain");
  });

  // A notification button dismisses nothing on its own, and this banner sits
  // over the workspace center the log opens into.
  it("closes the banner it raised once the log it pointed at is open", async () => {
    const main = lumine.packages.getActivePackage("ide").mainModule;
    lumine.notifications.clear();
    const editor = await lumine.workspace.open();
    const showLogForAdapterResult = Promise.resolve(editor);
    mock.method(main, "showLogForAdapter", () => showLogForAdapterResult);

    main.reportServerGaveUp(gaveUp());
    const notification = lumine.notifications.getNotifications().at(-1);
    await notification.getOptions().buttons[0].onDidClick();
    assert.ok(
      main.showLogForAdapter.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, ["ide-example"]),
      ),
    );
    assert.equal(notification.isDismissed(), true);
  });

  // An open can decline, e.g. when the workspace center is full, and then the
  // notification is the one record left of what happened.
  it("keeps the banner up when the log could not be opened", async () => {
    const main = lumine.packages.getActivePackage("ide").mainModule;
    lumine.notifications.clear();
    const showLogForAdapterResult = Promise.resolve();
    mock.method(main, "showLogForAdapter", () => showLogForAdapterResult);

    main.reportServerGaveUp(gaveUp());
    const notification = lumine.notifications.getNotifications().at(-1);
    await notification.getOptions().buttons[0].onDidClick();
    assert.equal(notification.isDismissed(), false);
  });
});
