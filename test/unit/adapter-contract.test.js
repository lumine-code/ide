const { describe, it, mock } = require("node:test");
const assert = require("node:assert/strict");
const { validateAdapter } = require("../../lib/adapter-contract");

describe("language-server adapter contract", () => {
  const adapter = () => ({
    id: "example",
    displayName: "Example Server",
    grammarScopes: ["source.example"],
    resolveServer: async () => null,
  });

  it("validates static routing and configuration before installing observers", () => {
    for (const [key, value] of [
      ["id", 1],
      ["displayName", " "],
      ["grammarScopes", ["source.example", null]],
      ["grammarScopes", [""]],
      ["caseSensitiveFileNames", "false"],
      ["caseSensitiveFileNames", null],
      ["sessionScope", "root"],
      ["settingsKeyPaths", "example"],
      ["restartKeyPaths", [""]],
      ["getSettings", {}],
      ["getWorkspaceConfiguration", null],
      ["getDocumentProjection", true],
      ["prepareMemberCompletions", {}],
      ["features", { completion: false }],
      ["features", { autocomplete: "false" }],
    ])
      assert.throws(
        () => validateAdapter({ ...adapter(), [key]: value }),
        new RegExp(key),
        `${key}: ${JSON.stringify(value)}`,
      );
  });

  it("accepts canonical configuration and optional hooks without changing identity", () => {
    const value = {
      ...adapter(),
      getSettings: async () => ({ example: { enabled: false } }),
      settingsKeyPaths: ["example"],
      restartKeyPaths: ["example.serverPath"],
      sessionScope: "project-root",
      documentSymbolScopes: [],
      features: { autocomplete: false, hover: true },
    };
    assert.doesNotThrow(() => validateAdapter(value));
    assert.deepEqual(value.documentSymbolScopes, []);
  });

  it("validates a declarative stdio launch without resolving its bundled module", () => {
    const { resolveServer, ...identity } = adapter();
    const stdioServer = {
      configuredPathKey: "example.serverPath",
      bundledModule: mock.fn(),
      args: ["--stdio"],
      allowShellWrapper: true,
    };
    assert.doesNotThrow(() => validateAdapter({ ...identity, stdioServer }));
    assert.equal(stdioServer.bundledModule.mock.callCount(), 0);
    assert.throws(() => validateAdapter({ ...identity, resolveServer, stdioServer }), {
      message: /stdioServer.*resolveServer/,
    });
    for (const [key, value] of [
      ["configuredPathKey", " "],
      ["bundledModule", "server.js"],
      ["args", ["--stdio", "\0"]],
      ["allowShellWrapper", "true"],
    ])
      assert.throws(
        () => validateAdapter({ ...identity, stdioServer: { ...stdioServer, [key]: value } }),
        new RegExp(`stdioServer\\.${key}`),
        key,
      );
  });

  it("validates native executable names and an optional missing-server callback", () => {
    const { resolveServer: _resolveServer, ...identity } = adapter();
    const onMissingServer = mock.fn();
    const stdioServer = {
      configuredPathKey: "example.serverPath",
      executableNames: ["example-lsp", "other.exe"],
      onMissingServer,
    };
    assert.doesNotThrow(() => validateAdapter({ ...identity, stdioServer }));
    assert.equal(onMissingServer.mock.callCount(), 0);
    for (const executableNames of [
      undefined,
      [],
      Array(1),
      [""],
      ["bin/example"],
      ["bin\\example"],
      ["\0"],
    ])
      assert.throws(
        () => validateAdapter({ ...identity, stdioServer: { ...stdioServer, executableNames } }),
        { message: /executableNames/ },
        JSON.stringify(executableNames),
      );
    for (const [key, value] of [
      ["bundledModule", () => "server.js"],
      ["allowShellWrapper", true],
      ["onMissingServer", null],
    ])
      assert.throws(
        () => validateAdapter({ ...identity, stdioServer: { ...stdioServer, [key]: value } }),
        new RegExp(key),
        key,
      );
  });

  it("accepts either file-name case policy without changing its declaration", () => {
    for (const caseSensitiveFileNames of [undefined, true, false]) {
      const value = { ...adapter(), caseSensitiveFileNames };
      assert.doesNotThrow(() => validateAdapter(value));
      assert.equal(value.caseSensitiveFileNames, caseSensitiveFileNames);
    }
  });

  it("shares version checks across nested overrides and supports older hosts and Node", (t) => {
    const original = Object.getOwnPropertyDescriptor(globalThis, "lumine");
    t.after(() => {
      if (original) Object.defineProperty(globalThis, "lumine", original);
      else delete globalThis.lumine;
    });
    const semver = require("semver");
    const shared = { valid: t.mock.fn(semver.valid), validRange: t.mock.fn(semver.validRange) };
    const validate = (version) =>
      validateAdapter({
        ...adapter(),
        managedServer: {
          source: "npm",
          packages: ["example"],
          module: "example.js",
          npmOverrides: { "example@^0.5.0-alpha.6": { nested: version } },
        },
      });
    for (const host of [undefined, {}, { semver: shared }]) {
      if (host) globalThis.lumine = { packages: { getInstallationTools: () => host } };
      else delete globalThis.lumine;
      assert.doesNotThrow(() => validate("1.2.3"));
      assert.throws(() => validate("^1.2.3"), /managedServer\.npmOverrides/);
    }
    assert.equal(shared.valid.mock.callCount(), 2);
    assert.equal(shared.validRange.mock.callCount(), 2);
  });

  it("rejects malformed managed installs before installation or path handling", () => {
    for (const managedServer of [
      null,
      { source: "npm", packages: [""], module: "entry.js" },
      { source: "npm", packages: ["example"], module: {} },
      { source: "github-release", repository: "example/server", binary: 1 },
      { source: "github-release", repository: "example/server", binary: "nested\\server.exe" },
    ])
      assert.throws(() => validateAdapter({ ...adapter(), managedServer }), {
        message: /managedServer/,
      });
  });
});
