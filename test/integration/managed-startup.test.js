const { describe, beforeEach, afterEach, it, mock } = require("node:test");
const assert = require("node:assert/strict");
const specDirectory = require("node:path").resolve(__dirname, "../../spec");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { Disposable } = require("lumine");

describe("managed server registration", () => {
  let ManagedServers, managed, manager, sourceLoads, apiLoads, Sources, Api;

  beforeEach(() => {
    sourceLoads = 0;
    apiLoads = 0;
    Sources = class {
      static parseSidecar = () => "checksum";
      constructor(options) {
        Object.assign(this, options);
      }
    };
    Api = class {
      constructor(owner, adapter, options) {
        Object.assign(this, { owner, adapter, options });
      }
    };
    const filename = path.join(specDirectory, "../lib/managed-servers.js");
    const isolatedModule = { exports: {} };
    vm.runInNewContext(fs.readFileSync(filename, "utf8"), {
      module: isolatedModule,
      AbortController,
      AbortSignal,
      DOMException,
      require: (request) => {
        if (request === "./installation/server-release-sources") {
          sourceLoads++;
          return Sources;
        }
        if (request === "./installation/install-api") {
          apiLoads++;
          return Api;
        }
        return require(
          request.startsWith(".") ? path.join(path.dirname(filename), request) : request,
        );
      },
    });
    ManagedServers = isolatedModule.exports;
    manager = {
      adapters: new Map(),
      onDidChangeAdapters: () => new Disposable(),
    };
    managed = new ManagedServers(manager, { storageRoot: path.resolve(specDirectory, "fixtures") });
  });

  afterEach(() => managed.dispose());

  it("keeps installed-server lookup synchronous without loading release or install code", () => {
    const adapter = { id: "ide-test", managedServer: { source: "npm" } };
    const installed = { version: "1.0.0", modulePath: "/installed/server.js" };
    mock.method(managed.store, "read", () => installed);
    assert.equal(managed.installFor(adapter), installed);
    assert.deepEqual(structuredClone(globalThis.callArgs(managed.store.read)), [
      ["ide-test", { allowEmptyPayload: false }],
    ]);
    assert.equal(sourceLoads, 0);
    assert.equal(apiLoads, 0);
    managed.dispose();
    assert.equal(managed.controller.disposed, true);
    assert.equal(sourceLoads, 0);
    assert.equal(apiLoads, 0);
  });

  it("creates the release client once and preserves its parse helper identity", () => {
    const sources = managed.sources;
    assert.equal(managed.sources, sources);
    assert.equal(sourceLoads, 1);
    assert.equal(ManagedServers.parseSidecar, Sources.parseSidecar);
    assert.equal(apiLoads, 0);
  });

  it("loads the adapter installation API only when an operation requests it", () => {
    const adapter = { id: "ide-test", managedServer: { source: "npm" } };
    manager.adapters.set(adapter.id, adapter);
    const api = managed.apiFor(adapter);
    assert.ok(api instanceof Api);
    assert.equal(api.options.signal.aborted, false);
    assert.equal(apiLoads, 1);
    assert.equal(sourceLoads, 0);
    managed.dispose();
    assert.equal(api.options.signal.aborted, true);
  });
});
