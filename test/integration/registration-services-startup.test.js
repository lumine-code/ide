const { describe, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { createRequire } = require("node:module");
const { Disposable } = require("lumine");

describe("IDE registration service constructor ownership", () => {
  afterEach(async () => {
    if (lumine.packages.isPackageLoaded("ide")) await lumine.packages.unloadPackage("ide");
  });

  it("shares cold compatibility constructors and replaces them on package reload", async () => {
    const packagePath = lumine.packages.resolvePackagePath("ide");
    if (lumine.packages.isPackageLoaded("ide")) await lumine.packages.unloadPackage("ide");
    const firstRequire = createRequire(path.join(packagePath, "package.json"));
    const FileOperations = firstRequire("./lib/workspace/workspace-file-operations");
    const Bridge = firstRequire("./lib/diagnostics/linter-bridge");
    const first = await lumine.packages.activatePackage("ide");
    let main = first.mainModule;
    let beforeStep, afterStep;
    const fileEdge = main.consumeFileOperationsExecutor({
      onWillExecuteStep(callback) {
        beforeStep = callback;
        return new Disposable();
      },
      onDidExecuteStep(callback) {
        afterStep = callback;
        return new Disposable();
      },
    });
    const linterEdge = main.consumeLinterRegistry(() => ({ dispose() {} }));
    assert.equal(typeof beforeStep, "function");
    assert.equal(typeof afterStep, "function");
    assert.equal(main.manager.fileOperations.constructor, FileOperations);
    assert.equal(main.linterBridge.constructor, Bridge);
    assert.equal(
      firstRequire("./lib/registration-services").WorkspaceFileOperations,
      FileOperations,
    );
    assert.equal(firstRequire("./lib/registration-services").LinterBridge, Bridge);
    linterEdge.dispose();
    fileEdge.dispose();
    await lumine.packages.unloadPackage("ide");
    const current = await lumine.packages.activatePackage("ide");
    main = current.mainModule;
    const currentRequire = createRequire(path.join(current.path, "package.json"));
    const currentFileEdge = main.consumeFileOperationsExecutor({});
    const currentLinterEdge = main.consumeLinterRegistry(() => ({ dispose() {} }));
    assert.equal(
      main.manager.fileOperations.constructor,
      currentRequire("./lib/workspace/workspace-file-operations"),
    );
    assert.equal(main.linterBridge.constructor, currentRequire("./lib/diagnostics/linter-bridge"));
    assert.notEqual(main.manager.fileOperations.constructor, FileOperations);
    assert.notEqual(main.linterBridge.constructor, Bridge);
    currentLinterEdge.dispose();
    currentFileEdge.dispose();
  });

  it("shares cold helpers across reload and rejects invalid adapters synchronously", async () => {
    const packagePath = lumine.packages.resolvePackagePath("ide");
    if (lumine.packages.isPackageLoaded("ide")) await lumine.packages.unloadPackage("ide");
    const firstRequire = createRequire(path.join(packagePath, "package.json"));
    const watcherFaults = firstRequire("./lib/workspace/file-watchers").fileWatcherFaults;
    const characters = firstRequire("./lib/providers/provider-characters");
    const contract = firstRequire("./lib/adapter-contract");
    const selectionFaults = firstRequire("./lib/adapter-selection").selectionFaults;
    assert.equal(watcherFaults, contract.fileWatcherFaults);
    assert.equal(selectionFaults, contract.selectionFaults);
    assert.equal(characters, firstRequire("./lib/providers/provider-facades").providerCharacters);
    const first = await lumine.packages.activatePackage("ide");
    const ide = first.mainModule.provideIde();
    const adapter = {
      id: "helper-identity",
      displayName: "Helper Identity",
      grammarScopes: ["source.helper-identity"],
      resolveServer: async () => null,
    };
    assert.throws(() => ide.registerAdapter({ ...adapter, selectionPriority: "invalid" }), {
      message: /selectionPriority/,
    });
    assert.throws(() => ide.registerAdapter({ ...adapter, fileWatchers: [{ globPattern: "" }] }), {
      message: /fileWatchers/,
    });
    await lumine.packages.unloadPackage("ide");
    const current = await lumine.packages.activatePackage("ide");
    const currentRequire = createRequire(path.join(current.path, "package.json"));
    const currentContract = currentRequire("./lib/adapter-contract");
    assert.equal(
      currentRequire("./lib/workspace/file-watchers").fileWatcherFaults,
      currentContract.fileWatcherFaults,
    );
    assert.equal(
      currentRequire("./lib/adapter-selection").selectionFaults,
      currentContract.selectionFaults,
    );
    assert.equal(
      currentRequire("./lib/providers/provider-characters"),
      currentRequire("./lib/providers/provider-facades").providerCharacters,
    );
    assert.notEqual(currentContract.fileWatcherFaults, watcherFaults);
    assert.notEqual(currentContract.selectionFaults, selectionFaults);
    assert.notEqual(currentRequire("./lib/providers/provider-characters"), characters);
  });
});
