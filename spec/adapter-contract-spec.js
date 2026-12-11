const { validateAdapter } = require("../lib/adapter-contract");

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
      ["features", { completion: false }],
      ["features", { autocomplete: "false" }],
    ])
      expect(() => validateAdapter({ ...adapter(), [key]: value }))
        .withContext(`${key}: ${JSON.stringify(value)}`)
        .toThrowError(new RegExp(key));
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
    expect(() => validateAdapter(value)).not.toThrow();
    expect(value.documentSymbolScopes).toEqual([]);
  });

  it("validates a declarative stdio launch without resolving its bundled module", () => {
    const { resolveServer, ...identity } = adapter();
    const stdioServer = {
      configuredPathKey: "example.serverPath",
      bundledModule: jasmine.createSpy("resolve bundled module"),
      args: ["--stdio"],
      allowShellWrapper: true,
    };
    expect(() => validateAdapter({ ...identity, stdioServer })).not.toThrow();
    expect(stdioServer.bundledModule).not.toHaveBeenCalled();
    expect(() => validateAdapter({ ...identity, resolveServer, stdioServer })).toThrowError(
      /stdioServer.*resolveServer/,
    );
    for (const [key, value] of [
      ["configuredPathKey", " "],
      ["bundledModule", "server.js"],
      ["args", ["--stdio", "\0"]],
      ["allowShellWrapper", "true"],
    ])
      expect(() => validateAdapter({ ...identity, stdioServer: { ...stdioServer, [key]: value } }))
        .withContext(key)
        .toThrowError(new RegExp(`stdioServer\\.${key}`));
  });

  it("validates native executable names and an optional missing-server callback", () => {
    const { resolveServer: _resolveServer, ...identity } = adapter();
    const onMissingServer = jasmine.createSpy("report missing server");
    const stdioServer = {
      configuredPathKey: "example.serverPath",
      executableNames: ["example-lsp", "other.exe"],
      onMissingServer,
    };
    expect(() => validateAdapter({ ...identity, stdioServer })).not.toThrow();
    expect(onMissingServer).not.toHaveBeenCalled();
    for (const executableNames of [
      undefined,
      [],
      Array(1),
      [""],
      ["bin/example"],
      ["bin\\example"],
      ["\0"],
    ])
      expect(() =>
        validateAdapter({ ...identity, stdioServer: { ...stdioServer, executableNames } }),
      )
        .withContext(JSON.stringify(executableNames))
        .toThrowError(/executableNames/);
    for (const [key, value] of [
      ["bundledModule", () => "server.js"],
      ["allowShellWrapper", true],
      ["onMissingServer", null],
    ])
      expect(() => validateAdapter({ ...identity, stdioServer: { ...stdioServer, [key]: value } }))
        .withContext(key)
        .toThrowError(new RegExp(key));
  });

  it("accepts either file-name case policy without changing its declaration", () => {
    for (const caseSensitiveFileNames of [undefined, true, false]) {
      const value = { ...adapter(), caseSensitiveFileNames };
      expect(() => validateAdapter(value)).not.toThrow();
      expect(value.caseSensitiveFileNames).toBe(caseSensitiveFileNames);
    }
  });

  it("rejects malformed managed installs before installation or path handling", () => {
    for (const managedServer of [
      null,
      { source: "npm", packages: [""], module: "entry.js" },
      { source: "npm", packages: ["example"], module: {} },
      { source: "github-release", repository: "example/server", binary: 1 },
      { source: "github-release", repository: "example/server", binary: "nested\\server.exe" },
    ])
      expect(() => validateAdapter({ ...adapter(), managedServer })).toThrowError(/managedServer/);
  });
});
