const { describe, beforeEach, afterEach, it, mock } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const tar = require("tar");
const InstallApi = require("../../lib/install-api");
const LanguageServerManager = require("../../lib/language-server-manager");
const ManagedServers = require("../../lib/managed-servers");
const { compareVersions, parseSidecar } = ManagedServers;

const sha256 = (buffer) => crypto.createHash("sha256").update(buffer).digest("hex");
const integrityOf = (buffer) =>
  `sha512-${crypto.createHash("sha512").update(buffer).digest("base64")}`;

// A response of the shape `fetch` returns, for whichever body the route serves.
const respond = (body) => ({
  ok: true,
  status: 200,
  json: async () => JSON.parse(Buffer.isBuffer(body) ? body.toString("utf8") : body),
  text: async () => (Buffer.isBuffer(body) ? body.toString("utf8") : String(body)),
  arrayBuffer: async () => {
    const buffer = Buffer.isBuffer(body) ? body : Buffer.from(String(body));
    return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
  },
});
const missing = (status = 404) => ({
  ok: false,
  status,
  json: async () => ({}),
  text: async () => "",
  arrayBuffer: async () => new ArrayBuffer(0),
});

describe("ManagedServers", () => {
  let manager, managed, storageRoot, scratch, routes, requested;

  // Builds a gzipped tar of `files` — a map of relative path to contents — so
  // extraction, binary location and the swap are all exercised for real rather
  // than stubbed.
  const tarball = async (files) => {
    const source = fs.mkdtempSync(path.join(scratch, "src-"));
    for (const [relative, contents] of Object.entries(files)) {
      const target = path.join(source, relative);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, contents);
    }
    const archive = path.join(scratch, `archive-${Object.keys(routes).length}.tar.gz`);
    await tar.c({ file: archive, cwd: source, gzip: true }, fs.readdirSync(source));
    const buffer = fs.readFileSync(archive);
    fs.rmSync(archive, { force: true });
    return buffer;
  };

  const adapterFor = (managedServer) => ({
    id: "ide-test",
    displayName: "Test Server",
    grammarScopes: ["source.test"],
    resolveServer: async () => null,
    managedServer,
  });

  const githubDescriptor = (overrides = {}) => ({
    source: "github-release",
    displayName: "Testlang",
    repository: "example/testlang",
    assetFor: () => "testlang-x86_64.tar.gz",
    checksum: "sha256-sidecar",
    binary: "testlang",
    ...overrides,
  });

  const npmDescriptor = (overrides = {}) => ({
    source: "npm",
    displayName: "Testpkg",
    packages: ["testpkg"],
    module: "node_modules/testpkg/server.js",
    ...overrides,
  });

  const register = (descriptor) => {
    const adapter = adapterFor(descriptor);
    manager.registerAdapter(adapter);
    return adapter;
  };

  beforeEach(() => {
    manager = new LanguageServerManager();
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), "managed-servers-"));
    storageRoot = path.join(scratch, "language-servers");
    routes = {};
    requested = [];
    managed = new ManagedServers(manager, {
      storageRoot,
      fetchUrl: async (url) => {
        requested.push(url);
        const route = routes[url];
        if (route === undefined) return missing();
        return typeof route === "function" ? route() : respond(route);
      },
    });
    manager.setManagedServers(managed);
  });

  afterEach(async () => {
    await manager.deactivate();
    fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  describe("compareVersions", () => {
    it("orders by numeric segment", () => {
      assert.ok(compareVersions("1.2.0", "1.10.0") < 0);
      assert.ok(compareVersions("2.0.0", "1.9.9") > 0);
      assert.equal(compareVersions("1.2.3", "1.2.3"), 0);
    });

    it("ignores a leading v and treats missing segments as zero", () => {
      assert.equal(compareVersions("v1.2.0", "1.2"), 0);
    });

    it("sorts a prerelease before the release it precedes", () => {
      assert.ok(compareVersions("1.1.0-rc.1", "1.1.0") < 0);
      assert.ok(compareVersions("1.1.0", "1.1.0-rc.1") > 0);
    });

    it("orders calendar-versioned releases by their complete date", () => {
      assert.ok(compareVersions("2026-02-08", "2026-02-01") > 0);
      assert.ok(compareVersions("2026-01-28", "2026-02-01") < 0);
      assert.equal(compareVersions("2026-02-08", "2026-02-08"), 0);
    });

    it("compares numeric prerelease identifiers rather than their spelling", () => {
      assert.ok(compareVersions("1.1.0-rc.10", "1.1.0-rc.2") > 0);
      assert.ok(compareVersions("1.1.0-beta.2", "1.1.0-beta.11") < 0);
      assert.ok(compareVersions("1.1.0-999", "1.1.0-0a") < 0);
    });

    it("keeps the SemVer prerelease precedence chain in order", () => {
      const versions = ["alpha", "alpha.1", "alpha.beta", "beta", "beta.2", "beta.11", "rc.1"];
      for (let index = 1; index < versions.length; index++) {
        assert.ok(compareVersions(`1.0.0-${versions[index - 1]}`, `1.0.0-${versions[index]}`) < 0);
      }
      assert.ok(compareVersions("1.0.0-alpha.1", "1.0.0-alpha.1.0") < 0);
    });

    it("ignores build metadata, including hyphens and numeric-looking fields", () => {
      assert.equal(compareVersions("1.2.3+build-10", "1.2.3+build-2"), 0);
      assert.equal(compareVersions("1.2.3+build-10", "1.2.3"), 0);
      assert.equal(compareVersions("1.2.3-rc.2+build.99", "v1.2.3-rc.2+other"), 0);
    });

    it("does not round long numeric identifiers while comparing them", () => {
      assert.ok(compareVersions("1.0.0-10000000000000000", "1.0.0-9999999999999999") > 0);
      assert.ok(compareVersions("9007199254740993.0.0", "9007199254740992.0.0") > 0);
    });

    it("offers newer prereleases and does not offer an older prerelease as an update", () => {
      const adapter = register(githubDescriptor());
      const readResult = { version: "1.1.0-rc.2" };
      const installed = mock.method(managed.store, "read", () => readResult);
      managed.latest.set(adapter.id, { version: "1.1.0-rc.10" });
      assert.equal(managed.describe(adapter).updatable, true);
      const result = { version: "1.1.0-rc.10" };
      installed.mock.mockImplementation(() => result);
      managed.latest.set(adapter.id, { version: "1.1.0-rc.2" });
      assert.equal(managed.describe(adapter).updatable, false);
    });
  });

  it("passes a latest lookup's cancellation into the adapter API", async () => {
    const controller = new AbortController();
    let hookSignal;
    const adapter = {
      id: "ide-abortable-latest",
      displayName: "Abortable latest",
      grammarScopes: ["source.test"],
      resolveServer: async () => null,
      installServer: async () => ({}),
      latestServerVersion: (api) => {
        hookSignal = api.signal;
        return new Promise((_resolve, reject) => {
          hookSignal.addEventListener("abort", () => reject(hookSignal.reason), { once: true });
        });
      },
    };
    manager.registerAdapter(adapter);
    const pending = managed.latestVersion(adapter, { signal: controller.signal });
    const reason = new DOMException("The version lookup was canceled", "AbortError");
    controller.abort(reason);
    await assert.rejects(pending, (actualError) => isDeepStrictEqual(actualError, reason));
    assert.equal(hookSignal.aborted, true);
    assert.equal(hookSignal.reason, reason);
    assert.equal(managed.latest.has(adapter.id), false);
  });

  describe("parseSidecar", () => {
    it("reads a bare digest and the sha256sum two-column form", () => {
      const digest = "a".repeat(64);
      assert.equal(parseSidecar(digest), digest);
      assert.equal(parseSidecar(`${digest}  testlang-x86_64.tar.gz\n`), digest);
      assert.equal(parseSidecar("not a digest"), null);
    });
  });

  describe("descriptor validation", () => {
    it("rejects a github-release descriptor that states no checksum policy", () => {
      assert.throws(
        () => manager.registerAdapter(adapterFor(githubDescriptor({ checksum: undefined }))),
        { message: /managedServer\.checksum/ },
      );
    });

    it("rejects a malformed versioned npm package entry", () => {
      assert.throws(
        () =>
          manager.registerAdapter(
            adapterFor(npmDescriptor({ packages: ["testpkg", { name: "companion", version: 2 }] })),
          ),
        { message: /managedServer\.packages/ },
      );
    });

    it("rejects malformed or non-exact npm overrides", () => {
      for (const npmOverrides of [
        "1.0.0",
        { testpkg: [] },
        { "testpkg@file:../testpkg": { dependency: "2.0.0" } },
        { testpkg: { dependency: "^2.0.0" } },
        { testpkg: { dependency: "file:../dependency" } },
        { testpkg: { "invalid package": "2.0.0" } },
      ])
        assert.throws(() => manager.registerAdapter(adapterFor(npmDescriptor({ npmOverrides }))), {
          message: /managedServer\.npmOverrides/,
        });
    });

    it("accepts custom npm overrides only with an installer and exact replacements", () => {
      const npmOverrides = { "testpkg@^1.0.0": { "@fixture/dependency": "2.0.0" } };
      assert.throws(
        () =>
          manager.registerAdapter({
            ...adapterFor(undefined),
            installServerNpmOverrides: npmOverrides,
          }),
        { message: /installServerNpmOverrides/ },
      );
      assert.throws(
        () =>
          manager.registerAdapter({
            ...adapterFor(undefined),
            installServer: async () => ({ module: "server.js" }),
            installServerNpmOverrides: { testpkg: { dependency: "^2.0.0" } },
          }),
        { message: /installServerNpmOverrides/ },
      );
      assert.throws(
        () =>
          manager.registerAdapter({
            ...adapterFor(undefined),
            installServer: async () => ({ module: "server.js" }),
            installServerNpmOverrides: { ".": "1.0.1" },
          }),
        { message: /installServerNpmOverrides/ },
      );
    });

    it("rejects a github-release descriptor with no assetFor or binary", () => {
      assert.throws(
        () => manager.registerAdapter(adapterFor(githubDescriptor({ assetFor: undefined }))),
        { message: /managedServer\.assetFor/ },
      );
      assert.throws(
        () => manager.registerAdapter(adapterFor(githubDescriptor({ binary: undefined }))),
        { message: /managedServer\.binary/ },
      );
      assert.throws(
        () => manager.registerAdapter(adapterFor(githubDescriptor({ binary: "../testlang" }))),
        { message: /managedServer\.binary/ },
      );
    });

    it("rejects an unknown github release asset type", () => {
      assert.throws(
        () => manager.registerAdapter(adapterFor(githubDescriptor({ assetType: "directory" }))),
        { message: /managedServer\.assetType/ },
      );
    });

    it("rejects an npm descriptor with no packages or module", () => {
      assert.throws(() => manager.registerAdapter(adapterFor(npmDescriptor({ packages: [] }))), {
        message: /managedServer\.packages/,
      });
      assert.throws(
        () => manager.registerAdapter(adapterFor(npmDescriptor({ module: undefined }))),
        { message: /managedServer\.module/ },
      );
    });

    it("rejects an unknown source", () => {
      assert.throws(() => manager.registerAdapter(adapterFor({ source: "ftp", binary: "x" })), {
        message: /managedServer\.source/,
      });
    });

    it("accepts an adapter with no descriptor at all", () => {
      assert.doesNotThrow(() => manager.registerAdapter(adapterFor(undefined)));
    });
  });

  describe("installing from a GitHub release", () => {
    const url =
      "https://github.com/example/testlang/releases/download/v1.2.3/testlang-x86_64.tar.gz";

    const serveRelease = async (files) => {
      const archive = await tarball(files);
      routes["https://api.github.com/repos/example/testlang/releases/latest"] = JSON.stringify({
        tag_name: "v1.2.3",
      });
      routes[url] = archive;
      routes[`${url}.sha256`] = `${sha256(archive)}  testlang-x86_64.tar.gz\n`;
      return archive;
    };

    it("downloads, verifies and installs, finding a binary nested in the archive", async () => {
      await serveRelease({ "testlang-1.2.3/testlang": "#!/bin/sh\n" });
      const adapter = register(githubDescriptor());

      const record = await managed.install("ide-test");

      assert.equal(record.version, "1.2.3");
      assert.equal(record.source, "github-release");
      assert.equal(record.binary, path.join("testlang-1.2.3", "testlang"));

      const install = managed.installFor(adapter);
      assert.equal(install.version, "1.2.3");
      assert.equal(fs.existsSync(install.binaryPath), true);
      assert.equal(install.modulePath, null);
      // The record is written inside the install so it moves with it.
      assert.equal(fs.existsSync(path.join(storageRoot, "ide-test", "install.json")), true);
    });

    it("finds a binary sitting at the archive root", async () => {
      await serveRelease({ testlang: "#!/bin/sh\n" });
      const adapter = register(githubDescriptor());
      await managed.install("ide-test");
      assert.equal(
        managed.installFor(adapter).binaryPath,
        path.join(storageRoot, "ide-test", "testlang"),
      );
    });

    it("installs a raw release executable under the declared binary name", async () => {
      const asset = "testlang-linux-x64";
      const rawUrl = `https://github.com/example/testlang/releases/download/v1.2.3/${asset}`;
      const payload = Buffer.from("native executable");
      routes["https://api.github.com/repos/example/testlang/releases/latest"] = JSON.stringify({
        tag_name: "v1.2.3",
      });
      routes[rawUrl] = payload;
      const adapter = register(
        githubDescriptor({
          assetFor: () => asset,
          assetType: "binary",
          checksum: "none",
        }),
      );

      const record = await managed.install("ide-test");

      assert.equal(record.asset, asset);
      assert.equal(record.assetType, "binary");
      assert.equal(record.binary, "testlang");
      assert.deepEqual(fs.readFileSync(managed.installFor(adapter).binaryPath), payload);
      if (process.platform !== "win32")
        assert.notEqual(fs.statSync(managed.installFor(adapter).binaryPath).mode & 0o111, 0);
    });

    it("requests exactly the asset name the descriptor computed", async () => {
      await serveRelease({ testlang: "x" });
      // The tinymist release carries `tinymist-docs-tool-<target>` assets beside
      // the server's own, so a prefix match would fetch the wrong one.
      register(githubDescriptor({ assetFor: () => "testlang-x86_64.tar.gz" }));
      await managed.install("ide-test");
      assert.ok(requested.includes(url));
    });

    it("discards a download whose checksum does not match and installs nothing", async () => {
      await serveRelease({ testlang: "x" });
      routes[`${url}.sha256`] = `${"b".repeat(64)}  testlang-x86_64.tar.gz\n`;
      const adapter = register(githubDescriptor());

      await assert.rejects(managed.install("ide-test"), { message: /published checksum/ });

      assert.equal(managed.installFor(adapter), null);
      assert.equal(fs.existsSync(path.join(storageRoot, "ide-test")), false);
      assert.deepEqual(fs.readdirSync(path.join(storageRoot, ".transactions", "ide-test")), []);
    });

    it("skips verification only when the descriptor says the source publishes none", async () => {
      await serveRelease({ testlang: "x" });
      delete routes[`${url}.sha256`];
      register(githubDescriptor({ checksum: "none" }));
      await assert.doesNotReject(managed.install("ide-test"));
      assert.ok(!requested.includes(`${url}.sha256`));
    });

    it("reports a platform the source publishes no build for", async () => {
      await serveRelease({ testlang: "x" });
      register(githubDescriptor({ assetFor: () => null }));
      await assert.rejects(managed.install("ide-test"), { message: /publishes no build/ });
    });

    it("reports an archive that does not contain the declared binary", async () => {
      await serveRelease({ "testlang-1.2.3/something-else": "x" });
      register(githubDescriptor());
      await assert.rejects(managed.install("ide-test"), { message: /does not contain/ });
    });

    it("keeps the previous install when the swap fails", async () => {
      await serveRelease({ testlang: "first" });
      const adapter = register(githubDescriptor());
      await managed.install("ide-test");
      const target = path.join(storageRoot, "ide-test");
      assert.equal(fs.readFileSync(path.join(target, "testlang"), "utf8"), "first");

      await serveRelease({ testlang: "second" });
      // Fail the move of the staged tree into place, after the old install has
      // already been set aside — the one window where the previous copy is not
      // where it belongs.
      const rename = fs.promises.rename;
      mock.method(fs.promises, "rename", (from, to) => {
        if (path.basename(from) === "stage" && to === target)
          return Promise.reject(new Error("swap interrupted"));
        return rename(from, to);
      });

      await assert.rejects(managed.install("ide-test"), { message: /swap interrupted/ });

      assert.equal(fs.readFileSync(path.join(target, "testlang"), "utf8"), "first");
      assert.equal(managed.installFor(adapter).version, "1.2.3");
    });
  });

  describe("installing from npm", () => {
    const metadataUrl = "https://registry.npmjs.org/testpkg/1.1.411";
    const latestUrl = "https://registry.npmjs.org/testpkg/latest";
    const tarballUrl = "https://registry.npmjs.org/testpkg/-/testpkg-1.1.411.tgz";

    const servePackage = async (files, dependencies) => {
      // npm wraps every published tree in a single `package/` directory.
      const archive = await tarball(files);
      const metadata = {
        version: "1.1.411",
        dist: { tarball: tarballUrl, integrity: integrityOf(archive) },
        dependencies,
      };
      routes[latestUrl] = JSON.stringify(metadata);
      routes[metadataUrl] = JSON.stringify(metadata);
      routes[tarballUrl] = archive;
      return archive;
    };

    it("lays each package out under one node_modules", async () => {
      await servePackage({ "package/server.js": "module.exports = 1;\n" });
      const adapter = register(npmDescriptor());

      const record = await managed.install("ide-test");

      assert.equal(record.source, "npm");
      assert.equal(record.version, "1.1.411");
      const install = managed.installFor(adapter);
      assert.equal(install.binaryPath, null);
      assert.equal(
        install.modulePath,
        path.join(storageRoot, "ide-test", "node_modules", "testpkg", "server.js"),
      );
      assert.equal(fs.existsSync(install.modulePath), true);
    });

    for (const [label, latestVersion, previousOverrides] of [
      ["the same version", "1.1.411"],
      ["an older version", "1.0.0", { "testpkg@^1.0.0": { "@fixture/dependency": "1.0.1" } }],
      ["no version", null],
    ]) {
      it(`reinstalls a stale copy with current npm overrides when latest reports ${label}`, async () => {
        const server = "module.exports = 1;\n";
        const npmOverrides = { "testpkg@^1.0.0": { ".": "1.0.1", "@fixture/dependency": "2.0.0" } };
        await servePackage({ "package/server.js": server }, { "@fixture/dependency": "^1.0.0" });
        const npmInstall = mock.method(InstallApi.prototype, "npmInstallPackage", async () => {});
        const previousAdapter = register(
          npmDescriptor({ bundled: true, npmOverrides: previousOverrides }),
        );
        await managed.install(previousAdapter.id);
        const previousInstall = managed.installFor(previousAdapter);
        const recordPath = managed.recordPath(previousAdapter);
        const previousPolicy = JSON.parse(fs.readFileSync(recordPath, "utf8")).npmPolicy;
        if (previousOverrides) assert.match(previousPolicy, /^[a-f0-9]{64}$/);
        else assert.equal(previousPolicy, undefined);
        await manager.unregisterAdapter(previousAdapter);

        const adapter = register(npmDescriptor({ bundled: true, npmOverrides }));
        assert.equal(managed.installFor(adapter), null);
        assert.equal(manager.adapterContext(adapter, scratch).getManagedServer(), null);
        assert.equal(fs.readFileSync(previousInstall.modulePath, "utf8"), server);
        assert.partialDeepStrictEqual(managed.describe(adapter), {
          installed: "1.1.411",
          hasInstall: true,
          available: null,
          reinstallRequired: true,
          updatable: true,
        });

        if (latestVersion) routes[latestUrl] = JSON.stringify({ version: latestVersion });
        else delete routes[latestUrl];
        npmInstall.mock.resetCalls();
        npmInstall.mock.mockImplementation(async (name, version, stage) => {
          assert.equal(name, "testpkg");
          assert.equal(version, "1.1.411");
          assert.notEqual(stage, previousInstall.directory);
          assert.deepEqual(JSON.parse(fs.readFileSync(path.join(stage, "package.json"), "utf8")), {
            private: true,
            overrides: npmOverrides,
          });
          assert.equal(
            fs.readFileSync(path.join(stage, adapter.managedServer.module), "utf8"),
            server,
          );
        });

        const record = await managed.update(adapter.id);
        assert.equal(npmInstall.mock.callCount(), 1);
        assert.equal(record.version, "1.1.411");
        assert.match(record.npmPolicy, /^[a-f0-9]{64}$/);
        assert.notEqual(record.npmPolicy, previousPolicy);
        assert.equal(JSON.parse(fs.readFileSync(recordPath, "utf8")).npmPolicy, record.npmPolicy);
        assert.equal(
          manager.adapterContext(adapter, scratch).getManagedServer()?.modulePath,
          previousInstall.modulePath,
        );
        assert.equal(managed.describe(adapter).updatable, false);

        routes[latestUrl] = routes[metadataUrl];
        assert.deepEqual(await managed.update(adapter.id), { upToDate: true, version: "1.1.411" });
        assert.equal(npmInstall.mock.callCount(), 1);
      });
    }

    it("pins a companion package to its own descriptor version", async () => {
      await servePackage({ "package/server.js": "module.exports = 1;\n" });
      const companionArchive = await tarball({ "package/index.js": "module.exports = 2;\n" });
      const companionMetadata = {
        version: "2.4.0",
        dist: {
          tarball: "https://registry.npmjs.org/companion/-/companion-2.4.0.tgz",
          integrity: integrityOf(companionArchive),
        },
      };
      routes["https://registry.npmjs.org/companion"] = JSON.stringify({
        versions: {
          "2.4.0": companionMetadata,
          "3.0.0": {
            version: "3.0.0",
            dist: {
              tarball: "https://registry.npmjs.org/companion/-/companion-3.0.0.tgz",
            },
          },
        },
      });
      routes[companionMetadata.dist.tarball] = companionArchive;
      register(
        npmDescriptor({
          packages: ["testpkg", { name: "companion", version: "^2.0.0" }],
        }),
      );

      const record = await managed.install("ide-test");

      assert.deepEqual(record.packages, ["testpkg", "companion"]);
      assert.ok(requested.includes("https://registry.npmjs.org/companion"));
      assert.ok(requested.includes(companionMetadata.dist.tarball));
      assert.ok(!requested.includes("https://registry.npmjs.org/companion/%5E2.0.0"));
      assert.ok(!requested.includes("https://registry.npmjs.org/companion/-/companion-3.0.0.tgz"));
      assert.equal(
        fs.readFileSync(
          path.join(storageRoot, "ide-test", "node_modules", "companion", "index.js"),
          "utf8",
        ),
        "module.exports = 2;\n",
      );
    });

    it("discards a package that does not match its integrity hash", async () => {
      await servePackage({ "package/server.js": "x" });
      const metadata = JSON.parse(routes[metadataUrl]);
      metadata.dist.integrity = `sha512-${Buffer.from("wrong").toString("base64")}`;
      routes[metadataUrl] = JSON.stringify(metadata);
      const adapter = register(npmDescriptor());

      await assert.rejects(managed.install("ide-test"), { message: /integrity hash/ });
      assert.equal(managed.installFor(adapter), null);
    });

    it("refuses a package the registry publishes no integrity hash for", async () => {
      await servePackage({ "package/server.js": "x" });
      const metadata = JSON.parse(routes[metadataUrl]);
      delete metadata.dist.integrity;
      routes[metadataUrl] = JSON.stringify(metadata);
      register(npmDescriptor());
      await assert.rejects(managed.install("ide-test"), { message: /no integrity hash/ });
    });
  });

  describe("npm overrides for a custom installer", () => {
    for (const [label, latestOnUpdate] of [
      ["the same version", "4.10.0"],
      ["no version", null],
    ]) {
      it(`reinstalls a legacy copy when the installer reports ${label}`, async () => {
        const installedVersion = "4.10.0";
        const module = "server.js";
        const previousAdapter = {
          ...adapterFor(undefined),
          latestServerVersion: async () => installedVersion,
          installServer: async ({ storagePath, version }) => {
            fs.writeFileSync(path.join(storagePath, module), "module.exports = 'previous';\n");
            return { module, version };
          },
        };
        manager.registerAdapter(previousAdapter);
        const legacyRecord = await managed.install(previousAdapter.id);
        assert.equal(legacyRecord.npmPolicy, undefined);
        const legacyInstall = managed.installFor(previousAdapter);
        await manager.unregisterAdapter(previousAdapter);

        let latestVersion = latestOnUpdate;
        const npmOverrides = { "testpkg@^1.0.0": { "@fixture/dependency": "2.0.0" } };
        const install = mock.fn(async ({ storagePath, version }) => {
          assert.notEqual(storagePath, legacyInstall.directory);
          assert.equal(version, installedVersion);
          assert.deepEqual(
            JSON.parse(fs.readFileSync(path.join(storagePath, "package.json"), "utf8")),
            {
              private: true,
              overrides: npmOverrides,
            },
          );
          assert.ok(fs.readFileSync(legacyInstall.modulePath, "utf8").includes("previous"));
          fs.writeFileSync(path.join(storagePath, module), "module.exports = 'current';\n");
          return { module, version };
        });
        const adapter = {
          ...adapterFor(undefined),
          latestServerVersion: async () => latestVersion,
          installServer: install,
          installServerNpmOverrides: npmOverrides,
        };
        manager.registerAdapter(adapter);

        assert.equal(manager.adapterContext(adapter, scratch).getManagedServer(), null);
        assert.partialDeepStrictEqual(managed.describe(adapter), {
          installed: installedVersion,
          reinstallRequired: true,
          updatable: true,
        });

        const record = await managed.update(adapter.id);
        assert.equal(record.source, "adapter");
        assert.equal(record.version, installedVersion);
        assert.match(record.npmPolicy, /^[a-f0-9]{64}$/);
        const current = manager.adapterContext(adapter, scratch).getManagedServer();
        assert.equal(current.npmPolicy, record.npmPolicy);
        assert.ok(fs.readFileSync(current.modulePath, "utf8").includes("current"));
        assert.equal(managed.describe(adapter).updatable, false);

        latestVersion = installedVersion;
        assert.deepEqual(await managed.update(adapter.id), {
          upToDate: true,
          version: installedVersion,
        });
        assert.equal(install.mock.callCount(), 1);
      });
    }
  });

  describe("resolution and removal", () => {
    const url =
      "https://github.com/example/testlang/releases/download/v1.2.3/testlang-x86_64.tar.gz";

    const install = async () => {
      const archive = await tarball({ testlang: "#!/bin/sh\n" });
      routes["https://api.github.com/repos/example/testlang/releases/latest"] = JSON.stringify({
        tag_name: "v1.2.3",
      });
      routes[url] = archive;
      routes[`${url}.sha256`] = sha256(archive);
      const adapter = register(githubDescriptor());
      await managed.install("ide-test");
      return adapter;
    };

    it("hands the install to resolveServer through the adapter context", async () => {
      const adapter = await install();
      const context = manager.adapterContext(adapter, scratch);
      assert.equal(context.getManagedServer().version, "1.2.3");
      assert.equal(
        context.getManagedServer().binaryPath,
        path.join(storageRoot, "ide-test", "testlang"),
      );
      // The pre-existing field keeps its meaning: where this adapter's files go.
      assert.equal(
        context.managedStoragePath.endsWith(path.join("language-servers", "ide-test")),
        true,
      );
    });

    it("reports no install once it is removed, leaving nothing behind", async () => {
      const adapter = await install();
      await managed.uninstall("ide-test");
      assert.equal(managed.installFor(adapter), null);
      assert.equal(fs.existsSync(path.join(storageRoot, "ide-test")), false);
      assert.equal(manager.adapterContext(adapter, scratch).getManagedServer(), null);
    });

    it("reports a record whose payload has gone missing", async () => {
      const adapter = await install();
      fs.rmSync(path.join(storageRoot, "ide-test", "testlang"), { force: true });
      assert.throws(() => managed.installFor(adapter), { message: /ide-test.*testlang/i });
    });

    it("refuses to act on an adapter that declares no managed server", () => {
      manager.registerAdapter({
        id: "plain",
        displayName: "Plain",
        grammarScopes: ["source.plain"],
        resolveServer: async () => null,
      });
      assert.throws(() => managed.adapterFor("plain"), { message: /does not declare/ });
      assert.deepEqual(managed.adapters(), []);
    });

    it("does not reinstall when the newest release is already installed", async () => {
      await install();
      const record = await managed.update("ide-test");
      assert.equal(record.upToDate, true);
      assert.equal(record.version, "1.2.3");
    });

    it("installs the newer release when there is one", async () => {
      await install();
      const archive = await tarball({ testlang: "newer" });
      const next =
        "https://github.com/example/testlang/releases/download/v1.3.0/testlang-x86_64.tar.gz";
      routes["https://api.github.com/repos/example/testlang/releases/latest"] = JSON.stringify({
        tag_name: "v1.3.0",
      });
      routes[next] = archive;
      routes[`${next}.sha256`] = sha256(archive);

      const record = await managed.update("ide-test");

      assert.equal(record.version, "1.3.0");
      assert.equal(
        fs.readFileSync(path.join(storageRoot, "ide-test", "testlang"), "utf8"),
        "newer",
      );
    });
  });

  describe("release lookup", () => {
    it("resolves to null rather than throwing when the lookup fails", async () => {
      const adapter = register(githubDescriptor());
      routes["https://api.github.com/repos/example/testlang/releases/latest"] = () => missing(403);
      assert.equal(await managed.latestVersion(adapter), null);
    });

    it("caches a lookup so opening the list twice costs one request", async () => {
      const adapter = register(githubDescriptor());
      routes["https://api.github.com/repos/example/testlang/releases/latest"] = JSON.stringify({
        tag_name: "v1.2.3",
      });
      await managed.latestVersion(adapter);
      await managed.latestVersion(adapter);
      assert.equal(requested.length, 1);
    });

    it("describes an adapter that has never been looked up or installed", () => {
      const adapter = register(githubDescriptor());
      assert.partialDeepStrictEqual(managed.describe(adapter), {
        displayName: "Testlang",
        installed: null,
        available: null,
        updatable: false,
        hasFallback: false,
      });
    });

    it("marks an adapter whose package ships the server as having a fallback", () => {
      const adapter = register(npmDescriptor({ bundled: true }));
      assert.equal(managed.describe(adapter).hasFallback, true);
    });
  });

  describe("staging leftovers", () => {
    it("preserves legacy stage and backup trees whose ownership cannot be established", async () => {
      fs.mkdirSync(path.join(storageRoot, ".stage-ide-test-1-1"), { recursive: true });
      fs.mkdirSync(path.join(storageRoot, ".backup-ide-test-1-1"), { recursive: true });
      fs.mkdirSync(path.join(storageRoot, "ide-test"), { recursive: true });

      await managed.sweep();

      assert.deepEqual(
        fs
          .readdirSync(storageRoot)
          .filter((name) => ![".locks", ".transactions"].includes(name))
          .sort(),
        [".backup-ide-test-1-1", ".stage-ide-test-1-1", "ide-test"],
      );
    });

    it("does not recover an unowned legacy backup over a missing installation", async () => {
      const backup = path.join(storageRoot, `.backup-ide-test-${process.pid}-1`);
      fs.mkdirSync(backup, { recursive: true });
      fs.writeFileSync(path.join(backup, "install.json"), "{}\n");
      fs.mkdirSync(path.join(storageRoot, `.stage-ide-test-${process.pid}-1`), {
        recursive: true,
      });

      await managed.sweep();

      assert.equal(fs.existsSync(path.join(storageRoot, "ide-test")), false);
      assert.equal(fs.existsSync(path.join(backup, "install.json")), true);
      assert.deepEqual(
        fs
          .readdirSync(storageRoot)
          .filter((name) => ![".locks", ".transactions"].includes(name))
          .sort(),
        [`.backup-ide-test-${process.pid}-1`, `.stage-ide-test-${process.pid}-1`],
      );
    });

    it("is a no-op when nothing has ever been installed", async () => {
      await assert.doesNotReject(managed.sweep());
    });
  });

  describe("zip extraction", () => {
    const zip = async (files) => {
      const archive = path.join(scratch, "server.zip");
      const writer = new (require("yazl").ZipFile)();
      for (const [name, value] of Object.entries(files))
        writer.addBuffer(Buffer.from(value.text ?? value), name, { mode: value.mode ?? 0o100644 });
      writer.end();
      await require("stream/promises").pipeline(writer.outputStream, fs.createWriteStream(archive));
      return archive;
    };

    it("rejects a malformed ZIP with a rejected promise", async () => {
      const archive = path.join(scratch, "broken.zip");
      fs.writeFileSync(archive, "not a zip archive");
      await assert.rejects(managed.extract(archive, path.join(scratch, "unzip"), "broken.zip"));
    });

    it("rejects an archive kind it does not handle", async () => {
      // Every outcome of extract() is a rejection, never a synchronous throw.
      const destination = fs.mkdtempSync(path.join(scratch, "unknown-"));
      await assert.rejects(managed.extract(path.join(scratch, "x.rar"), destination, "x.rar"), {
        message: /Unsupported archive/,
      });
    });

    it("extracts nested ZIP files and Unicode names without a system archive tool", async () => {
      const destination = fs.mkdtempSync(path.join(scratch, "unzip-"));
      const archive = await zip({ "lib/server.dll": "server", "lib/żółć😀.json": "unicode" });
      await managed.extract(archive, destination, "testlang.zip");
      assert.equal(fs.readFileSync(path.join(destination, "lib/server.dll"), "utf8"), "server");
      assert.equal(fs.readFileSync(path.join(destination, "lib/żółć😀.json"), "utf8"), "unicode");
    });

    it("strips archive components and preserves executable permissions", async () => {
      const archive = await zip({ "release/bin/server": { text: "#!/bin/sh\n", mode: 0o100755 } });
      const destination = path.join(scratch, "unzip");
      await managed.extract(archive, destination, "server.zip", 1);
      const file = path.join(destination, "bin", "server");
      assert.equal(fs.readFileSync(file, "utf8"), "#!/bin/sh\n");
      if (process.platform !== "win32") assert.equal(fs.statSync(file).mode & 0o111, 0o111);
    });

    it("rejects symlink entries instead of extracting outside staging", async () => {
      const archive = await zip({ link: { text: "../outside", mode: 0o120777 } });
      await assert.rejects(managed.extract(archive, path.join(scratch, "unzip"), "server.zip"), {
        message: /not a regular file/,
      });
    });

    it("refuses an existing directory link and leaves its target untouched", async () => {
      const destination = path.join(scratch, "unzip");
      const outside = path.join(scratch, "outside");
      fs.mkdirSync(destination);
      fs.mkdirSync(outside);
      fs.symlinkSync(
        outside,
        path.join(destination, "lib"),
        process.platform === "win32" ? "junction" : "dir",
      );
      const archive = await zip({ "lib/server": "payload" });
      await assert.rejects(managed.extract(archive, destination, "server.zip"), {
        message: /Unsafe ZIP directory/,
      });
      assert.deepEqual(fs.readdirSync(outside), []);
    });

    it("refuses traversal names from an otherwise valid ZIP", async () => {
      const archive = await zip({ "xxx/server": "payload" });
      const bytes = fs.readFileSync(archive);
      let offset = 0;
      while ((offset = bytes.indexOf(Buffer.from("xxx/server"), offset)) !== -1) {
        bytes.write("../server", offset, "ascii");
        offset += 9;
      }
      fs.writeFileSync(archive, bytes);
      await assert.rejects(managed.extract(archive, path.join(scratch, "unzip"), "server.zip"));
      assert.equal(fs.existsSync(path.join(scratch, "server")), false);
    });
  });
});
