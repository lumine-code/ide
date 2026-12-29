const { describe, mock, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { CompositeDisposable, Disposable } = require("lumine");

describe("ide linter registry lifecycle", () => {
  let main, registrations, converters, sessions;
  const adapterFor = (id, options = {}) => ({
    id: `test:${id}`,
    displayName: `${id} Language Server`,
    grammarScopes: ["source.linter-registry-test"],
    resolveServer: async () => null,
    ...options,
  });
  const registry = () => {
    const delegates = [];
    const register = mock.fn((config) => {
      const delegate = {
        config,
        setMessages: mock.fn(),
        dispose: mock.fn(),
      };
      delegates.push(delegate);
      return delegate;
    });
    return { register, delegates };
  };
  const diagnostic = (message) => ({
    range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
    severity: 1,
    message,
  });
  const publish = (
    adapter,
    message,
    uri = converters.pathToUri(path.resolve("main.sample")),
    omittedCount = 0,
  ) => {
    if (!sessions.has(adapter)) sessions.set(adapter, { adapter });
    return main.manager.publishDiagnostics(sessions.get(adapter), {
      uri,
      diagnostics: message ? [diagnostic(message)] : [],
      omittedCount,
    });
  };
  const registerAdapter = (adapter) => {
    registrations.add(main.manager.registerAdapter(adapter));
    return adapter;
  };
  const connect = (service) => {
    const registration = lumine.packages.serviceHub.provide(
      "linter.registry",
      "1.0.0",
      service.register,
    );
    registrations.add(registration);
    return registration;
  };

  beforeEach(async () => {
    await lumine.packages.activatePackage("ide");
    main = lumine.packages.getActivePackage("ide").mainModule;
    converters = require("../../lib/protocol/converters");
    registrations = new CompositeDisposable();
    sessions = new Map();
  });

  afterEach(async () => {
    registrations.dispose();
    await lumine.packages.deactivatePackage("ide");
  });

  it("registers existing adapters before their first report, including disabled diagnostics", () => {
    registerAdapter(adapterFor("existing"));
    registerAdapter(adapterFor("disabled", { features: { diagnostics: false } }));
    const service = registry();

    connect(service);

    assert.deepEqual(
      service.delegates.map(({ config }) => config),
      [
        { name: "existing Language Server", markerInvalidation: "never" },
        { name: "disabled Language Server", markerInvalidation: "never" },
      ],
    );
    assert.equal(
      service.delegates.every((delegate) => delegate.setMessages.mock.callCount() === 0),
      true,
    );
  });

  it("registers new adapters and preserves one delegate across selection and diagnostic events", () => {
    const service = registry();
    connect(service);
    const adapter = registerAdapter(adapterFor("new"));
    main.manager.emitter.emit("did-change-adapters", {
      adapter,
      registered: true,
      selectionChanged: true,
    });
    publish(adapter, "first");
    publish(adapter, "second");

    assert.equal(service.register.mock.callCount(), 1);
    assert.equal(service.delegates[0].setMessages.mock.callCount(), 2);
    assert.equal(
      service.delegates[0].setMessages.mock.calls.at(-1).arguments[1][0].excerpt,
      "second",
    );
  });

  it("keeps disabled diagnostics stored and republishes them when that feature is enabled", () => {
    const adapter = registerAdapter(adapterFor("disabled", { features: { diagnostics: false } }));
    publish(adapter, "stored");
    const service = registry();
    connect(service);
    const delegate = service.delegates[0];
    assert.deepEqual(delegate.setMessages.mock.calls.at(-1).arguments[1], []);

    adapter.features.diagnostics = true;
    main.manager.emitter.emit("did-change-features", { adapter });
    assert.equal(delegate.setMessages.mock.calls.at(-1).arguments[1][0].excerpt, "stored");

    adapter.features.diagnostics = false;
    main.manager.emitter.emit("did-change-features", { adapter });
    assert.deepEqual(delegate.setMessages.mock.calls.at(-1).arguments[1], []);
    assert.equal(main.manager.allDiagnostics()[0].diagnostics[0].message, "stored");
    assert.equal(service.register.mock.callCount(), 1);
  });

  it("combines cell omission counts and hides the count of a disabled cell", () => {
    const notebookPath = path.resolve("mixed-cells.ipynb");
    const enabledEditor = { getRootScopeDescriptor: () => null };
    const siblingEditor = { getRootScopeDescriptor: () => null };
    const record = {
      filePath: notebookPath,
      cellIndexOf: (id) => ({ enabled: 0, sibling: 1 })[id] ?? -1,
    };
    for (const [cellId, editor] of [
      ["enabled", enabledEditor],
      ["sibling", siblingEditor],
    ]) {
      main.manager.workspaceDocuments.bind(editor, {
        editor,
        uri: converters.cellUri(notebookPath, cellId),
        cellId,
        record,
      });
    }
    let siblingEnabled = true;
    const adapter = registerAdapter(
      adapterFor("mixed-cells", {
        isFeatureAvailable: (feature, editor) =>
          feature !== "diagnostics" || editor !== siblingEditor || siblingEnabled,
      }),
    );
    const service = registry();
    connect(service);
    const delegate = service.delegates[0];
    const enabledUri = converters.cellUri(notebookPath, "enabled");
    const siblingUri = converters.cellUri(notebookPath, "sibling");
    publish(adapter, "enabled error", enabledUri, 10);
    publish(adapter, null, siblingUri, 20);
    const snapshot = () => {
      const [, messages, { omittedCount }] = delegate.setMessages.mock.calls.at(-1).arguments;
      return { excerpts: messages.map((message) => message.excerpt), omittedCount };
    };
    assert.deepEqual(snapshot(), { excerpts: ["enabled error"], omittedCount: 30 });

    siblingEnabled = false;
    main.manager.emitter.emit("did-change-features", { adapter });
    assert.deepEqual(snapshot(), { excerpts: ["enabled error"], omittedCount: 10 });
    siblingEnabled = true;
    main.manager.emitter.emit("did-change-features", { adapter });
    assert.deepEqual(snapshot(), { excerpts: ["enabled error"], omittedCount: 30 });

    main.manager.workspaceDocuments.unbind(siblingEditor);
    publish(adapter, null, siblingUri);
    assert.deepEqual(snapshot(), { excerpts: ["enabled error"], omittedCount: 10 });
    main.manager.workspaceDocuments.unbind(enabledEditor);
  });

  it("reprojects a notebook reorder once without publishing mixed cell positions or redundant clears", () => {
    const filePath = path.resolve("reordered.ipynb");
    const ids = ["a", "b", "c"];
    const record = { filePath, cellIndexOf: (id) => ids.indexOf(id) };
    const uris = ids.map((cellId) => {
      const editor = { getRootScopeDescriptor: () => null };
      const uri = converters.cellUri(filePath, cellId);
      main.manager.workspaceDocuments.bind(editor, { editor, uri, cellId, record });
      registrations.add(new Disposable(() => main.manager.workspaceDocuments.unbind(editor)));
      return uri;
    });
    const adapter = registerAdapter(adapterFor("reordered"));
    const service = registry();
    connect(service);
    const delegate = service.delegates[0];
    publish(adapter, "first", uris[0], 5);
    publish(adapter, "second", uris[1], 2);
    const snapshot = () => {
      const [, messages, { omittedCount }] = delegate.setMessages.mock.calls.at(-1).arguments;
      return { cells: messages.map(({ location }) => location.cell), omittedCount };
    };
    const replay = () =>
      main.manager.republishStoredDiagnostics(
        sessions.get(adapter),
        uris.map((uri) => converters.uriKey(uri)),
      );
    assert.deepEqual(snapshot(), { cells: [1, 2], omittedCount: 7 });
    publish(adapter, null, uris[2]);
    replay();
    assert.equal(delegate.setMessages.mock.callCount(), 2);
    ids.splice(0, 2, "b", "a");
    replay();
    assert.equal(delegate.setMessages.mock.callCount(), 3);
    assert.deepEqual(snapshot(), { cells: [2, 1], omittedCount: 7 });
    publish(adapter, null, uris[1]);
    assert.deepEqual(snapshot(), { cells: [2], omittedCount: 5 });
    publish(adapter, null, uris[0]);
    publish(adapter, null, uris[0]);
    assert.equal(delegate.setMessages.mock.callCount(), 5);
    assert.deepEqual(snapshot(), { cells: [], omittedCount: 0 });
    assert.equal(main.linterBridge.notebookBuckets.has(adapter.id), false);
  });

  it("reconnects a registry with current snapshots after diagnostics changed while disconnected", () => {
    const adapter = registerAdapter(adapterFor("reconnected"));
    const previous = registry();
    const edge = connect(previous);
    publish(adapter, "before disconnect");
    edge.dispose();
    assert.equal(previous.delegates[0].dispose.mock.callCount(), 1);
    publish(adapter, "while disconnected");

    const next = registry();
    connect(next);

    assert.equal(previous.delegates[0].setMessages.mock.callCount(), 1);
    assert.equal(next.register.mock.callCount(), 1);
    const messages = next.delegates[0].setMessages.mock.calls.at(-1).arguments[1];
    assert.equal(messages[0].excerpt, "while disconnected");
  });

  it("keeps a newer cell report published while checking feature availability", () => {
    const filePath = path.resolve("reentrant.ipynb");
    const cellId = "one";
    const uri = converters.cellUri(filePath, cellId);
    const editor = { getRootScopeDescriptor: () => null };
    const record = { filePath, cellIndexOf: () => 0 };
    main.manager.workspaceDocuments.bind(editor, { editor, uri, cellId, record });
    registrations.add(new Disposable(() => main.manager.workspaceDocuments.unbind(editor)));
    let replaced = false;
    const adapter = registerAdapter(
      adapterFor("reentrant", {
        isFeatureAvailable(feature) {
          if (feature === "diagnostics" && !replaced) {
            replaced = true;
            publish(adapter, "replacement", uri);
          }
          return true;
        },
      }),
    );
    const service = registry();
    connect(service);
    publish(adapter, "obsolete", uri);
    const delegate = service.delegates[0];
    assert.equal(delegate.setMessages.mock.callCount(), 1);
    assert.equal(delegate.setMessages.mock.calls[0].arguments[1][0].excerpt, "replacement");
  });

  it("does not let a replaced registry's disposable detach the current service", () => {
    const adapter = registerAdapter(adapterFor("replacement"));
    const previous = registry();
    const oldEdge = connect(previous);
    publish(adapter, "old service");
    const next = registry();
    const nextEdge = connect(next);
    oldEdge.dispose();
    publish(adapter, "current service");

    assert.equal(previous.delegates[0].dispose.mock.callCount(), 1);
    assert.equal(next.delegates[0].dispose.mock.callCount(), 0);
    assert.equal(
      next.delegates[0].setMessages.mock.calls.at(-1).arguments[1][0].excerpt,
      "current service",
    );
    nextEdge.dispose();
    assert.equal(next.delegates[0].dispose.mock.callCount(), 1);
  });

  it("rebuilds the previous live bridge and publishes only current diagnostics to it", () => {
    const adapter = registerAdapter(adapterFor("fallback"));
    const earlier = registry();
    const first = connect(earlier);
    publish(adapter, "before replacement");
    const later = registry();
    const second = connect(later);
    publish(adapter, "with replacement");

    second.dispose();
    assert.equal(earlier.delegates.length, 2);
    const [retired, restored] = earlier.delegates;
    const detached = later.delegates[0];
    assert.equal(retired.dispose.mock.callCount(), 1);
    assert.equal(detached.dispose.mock.callCount(), 1);
    assert.equal(
      restored.setMessages.mock.calls.at(-1).arguments[1][0].excerpt,
      "with replacement",
    );

    publish(adapter, "after restoration");
    assert.equal(
      restored.setMessages.mock.calls.at(-1).arguments[1][0].excerpt,
      "after restoration",
    );
    assert.equal(
      retired.setMessages.mock.calls.at(-1).arguments[1][0].excerpt,
      "before replacement",
    );
    assert.equal(
      detached.setMessages.mock.calls.at(-1).arguments[1][0].excerpt,
      "with replacement",
    );
    first.dispose();
    assert.equal(restored.dispose.mock.callCount(), 1);
    assert.equal(main.linterBridge, null);
  });

  it("does not rebuild a bridge when two leases register the same registry function", () => {
    registerAdapter(adapterFor("identical"));
    const service = registry();
    const first = connect(service);
    const second = connect(service);
    const bridge = main.linterBridge;

    second.dispose();
    assert.equal(main.linterBridge, bridge);
    assert.equal(service.register.mock.callCount(), 1);
    assert.equal(service.delegates[0].dispose.mock.callCount(), 0);
    first.dispose();
    assert.equal(service.delegates[0].dispose.mock.callCount(), 1);
    assert.equal(main.linterBridge, null);
  });

  it("removes notebook buckets on unregistration and rejects diagnostics from the removed generation", async () => {
    const notebookPath = path.resolve("test", "nb.ipynb");
    const record = {
      filePath: notebookPath,
      notebookType: "jupyter-notebook",
      cellIndexOf: (id) => ({ c1: 0, c2: 1 })[id] ?? -1,
    };
    for (const cellId of ["c1", "c2"]) {
      const editor = { getRootScopeDescriptor: () => null };
      const manager = main.manager;
      manager.workspaceDocuments.bind(editor, {
        editor,
        uri: converters.cellUri(notebookPath, cellId),
        cellId,
        record,
      });
      registrations.add(new Disposable(() => manager.workspaceDocuments.unbind(editor)));
    }
    const oldAdapter = registerAdapter(adapterFor("notebook"));
    const service = registry();
    connect(service);
    publish(oldAdapter, "old cell", converters.cellUri(notebookPath, "c1"));
    assert.equal(main.linterBridge.notebookBuckets.has(oldAdapter.id), true);

    await main.manager.unregisterAdapter(oldAdapter);
    assert.equal(service.delegates[0].dispose.mock.callCount(), 1);
    assert.equal(main.linterBridge.delegates.has(oldAdapter.id), false);
    assert.equal(main.linterBridge.notebookBuckets.has(oldAdapter.id), false);
    publish(oldAdapter, "late old cell", converters.cellUri(notebookPath, "c1"));
    assert.equal(service.register.mock.callCount(), 1);

    const nextAdapter = registerAdapter(adapterFor("notebook"));
    publish(oldAdapter, "late old generation", converters.cellUri(notebookPath, "c1"));
    assert.equal(service.delegates[1].setMessages.mock.callCount(), 0);
    publish(nextAdapter, "new cell", converters.cellUri(notebookPath, "c2"));
    const messages = service.delegates[1].setMessages.mock.calls.at(-1).arguments[1];
    assert.deepEqual(
      messages.map(({ excerpt }) => excerpt),
      ["new cell"],
    );
    assert.equal(messages[0].location.cell, 2);

    const reconnected = registry();
    connect(reconnected);
    const restored = reconnected.delegates[0].setMessages.mock.calls.at(-1).arguments[1];
    assert.deepEqual(
      restored.map(({ excerpt }) => excerpt),
      ["new cell"],
    );
  });

  it("disposes its delegates on package deactivation even when the service edge remains", async () => {
    registerAdapter(adapterFor("deactivated"));
    const service = registry();
    const edge = connect(service);

    await lumine.packages.deactivatePackage("ide");

    assert.equal(service.delegates[0].dispose.mock.callCount(), 1);
    edge.dispose();
    assert.equal(service.delegates[0].dispose.mock.callCount(), 1);
  });
  it("releases an adapter generation's revisions and queued presentation when it is removed", async () => {
    const adapter = registerAdapter(adapterFor("released-generation"));
    const service = registry();
    connect(service);
    const bridge = main.linterBridge;
    main.manager.emitter.emit("did-change-features", { adapter });
    assert.equal(bridge.featureRevisions.has(adapter), true);
    mock.method(main.manager, "featureEnabledForPath", async () => true);
    publish(adapter, "queued old generation");
    await Promise.resolve();
    assert.equal(bridge.ready.size, 1);
    assert.equal(bridge.pending.has(adapter), true);
    assert.equal(bridge.owners.has(adapter), true);

    await main.manager.unregisterAdapter(adapter);
    assert.equal(bridge.featureRevisions.has(adapter), false);
    assert.equal(bridge.pending.has(adapter), false);
    assert.equal(bridge.owners.has(adapter), false);
    assert.equal(bridge.ready.size, 0);
    assert.equal(bridge.presentationTimer, null);
    assert.equal(service.delegates[0].dispose.mock.callCount(), 1);

    const replacement = registerAdapter(adapterFor("released-generation"));
    main.manager.emitter.emit("did-change-features", { adapter });
    assert.equal(bridge.featureRevisions.has(adapter), false);
    publish(replacement, "current generation");
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(service.delegates[0].setMessages.mock.callCount(), 0);
    assert.equal(
      service.delegates[1].setMessages.mock.calls.at(-1).arguments[1][0].excerpt,
      "current generation",
    );
  });

  it("coalesces pending presentation and does not convert disabled diagnostics", async () => {
    const adapter = registerAdapter(adapterFor("async"));
    const service = registry();
    connect(service);
    const completions = [];
    mock.method(
      main.manager,
      "featureEnabledForPath",
      () => new Promise((resolve) => completions.push(resolve)),
    );
    const convert = mock.method(
      require("../../lib/diagnostics/linter-messages"),
      "toLinterMessages",
    );
    publish(adapter, null, undefined, 90000);
    publish(adapter, "latest", undefined, 1400);
    completions[0](true);
    completions[1](false);
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(convert.mock.callCount(), 0);
    assert.deepEqual(globalThis.callArgs(service.delegates[0].setMessages), [
      [path.resolve("main.sample"), [], { omittedCount: 0 }],
    ]);
    assert.equal(main.manager.allDiagnostics()[0].diagnostics[0].message, "latest");

    main.manager.emitter.emit("did-change-features", { adapter });
    completions[2](true);
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(
      service.delegates[0].setMessages.mock.calls.at(-1).arguments[1][0].excerpt,
      "latest",
    );
    assert.deepEqual(service.delegates[0].setMessages.mock.calls.at(-1).arguments[2], {
      omittedCount: 1400,
    });
  });

  it("rejects late scope results after a clear or registry disposal", async () => {
    const adapter = registerAdapter(adapterFor("stale"));
    const service = registry();
    const edge = connect(service);
    let complete;
    mock.method(
      main.manager,
      "featureEnabledForPath",
      () =>
        new Promise((resolve) => {
          complete = resolve;
        }),
    );
    publish(adapter, "old");
    publish(adapter, null);
    complete(true);
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(service.delegates[0].setMessages.mock.callCount(), 1);
    assert.deepEqual(service.delegates[0].setMessages.mock.calls.at(-1).arguments[1], []);
    publish(adapter, "disposed");
    edge.dispose();
    complete(true);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(service.delegates[0].setMessages.mock.callCount(), 1);
  });

  it("cannot clear a replacement session's pending report from the previous process", async () => {
    const adapter = registerAdapter(adapterFor("restart"));
    const service = registry();
    connect(service);
    let complete;
    mock.method(
      main.manager,
      "featureEnabledForPath",
      () =>
        new Promise((resolve) => {
          complete = resolve;
        }),
    );
    publish(adapter, "previous");
    const previous = sessions.get(adapter);
    sessions.set(adapter, { adapter });
    publish(adapter, "replacement");
    main.manager.clearDiagnosticsForSession(previous);
    complete(true);
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(service.delegates[0].setMessages.mock.callCount(), 1);
    assert.equal(
      service.delegates[0].setMessages.mock.calls.at(-1).arguments[1][0].excerpt,
      "replacement",
    );
  });
});
