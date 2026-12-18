const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const tar = require("tar");
const InstallApi = require("../lib/install-api");
const LanguageServerManager = require("../lib/language-server-manager");
const ManagedServers = require("../lib/managed-servers");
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
      expect(compareVersions("1.2.0", "1.10.0")).toBeLessThan(0);
      expect(compareVersions("2.0.0", "1.9.9")).toBeGreaterThan(0);
      expect(compareVersions("1.2.3", "1.2.3")).toBe(0);
    });

    it("ignores a leading v and treats missing segments as zero", () => {
      expect(compareVersions("v1.2.0", "1.2")).toBe(0);
    });

    it("sorts a prerelease before the release it precedes", () => {
      expect(compareVersions("1.1.0-rc.1", "1.1.0")).toBeLessThan(0);
      expect(compareVersions("1.1.0", "1.1.0-rc.1")).toBeGreaterThan(0);
    });

    it("orders calendar-versioned releases by their complete date", () => {
      expect(compareVersions("2026-02-08", "2026-02-01")).toBeGreaterThan(0);
      expect(compareVersions("2026-01-28", "2026-02-01")).toBeLessThan(0);
      expect(compareVersions("2026-02-08", "2026-02-08")).toBe(0);
    });

    it("compares numeric prerelease identifiers rather than their spelling", () => {
      expect(compareVersions("1.1.0-rc.10", "1.1.0-rc.2")).toBeGreaterThan(0);
      expect(compareVersions("1.1.0-beta.2", "1.1.0-beta.11")).toBeLessThan(0);
      expect(compareVersions("1.1.0-999", "1.1.0-0a")).toBeLessThan(0);
    });

    it("keeps the SemVer prerelease precedence chain in order", () => {
      const versions = ["alpha", "alpha.1", "alpha.beta", "beta", "beta.2", "beta.11", "rc.1"];
      for (let index = 1; index < versions.length; index++) {
        expect(
          compareVersions(`1.0.0-${versions[index - 1]}`, `1.0.0-${versions[index]}`),
        ).toBeLessThan(0);
      }
      expect(compareVersions("1.0.0-alpha.1", "1.0.0-alpha.1.0")).toBeLessThan(0);
    });

    it("ignores build metadata, including hyphens and numeric-looking fields", () => {
      expect(compareVersions("1.2.3+build-10", "1.2.3+build-2")).toBe(0);
      expect(compareVersions("1.2.3+build-10", "1.2.3")).toBe(0);
      expect(compareVersions("1.2.3-rc.2+build.99", "v1.2.3-rc.2+other")).toBe(0);
    });

    it("does not round long numeric identifiers while comparing them", () => {
      expect(compareVersions("1.0.0-10000000000000000", "1.0.0-9999999999999999")).toBeGreaterThan(
        0,
      );
      expect(compareVersions("9007199254740993.0.0", "9007199254740992.0.0")).toBeGreaterThan(0);
    });

    it("offers newer prereleases and does not offer an older prerelease as an update", () => {
      const adapter = register(githubDescriptor());
      const installed = spyOn(managed.store, "read").and.returnValue({ version: "1.1.0-rc.2" });
      managed.latest.set(adapter.id, { version: "1.1.0-rc.10" });
      expect(managed.describe(adapter).updatable).toBe(true);
      installed.and.returnValue({ version: "1.1.0-rc.10" });
      managed.latest.set(adapter.id, { version: "1.1.0-rc.2" });
      expect(managed.describe(adapter).updatable).toBe(false);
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
    await expectAsync(pending).toBeRejectedWith(reason);
    expect(hookSignal.aborted).toBe(true);
    expect(hookSignal.reason).toBe(reason);
    expect(managed.latest.has(adapter.id)).toBe(false);
  });

  describe("parseSidecar", () => {
    it("reads a bare digest and the sha256sum two-column form", () => {
      const digest = "a".repeat(64);
      expect(parseSidecar(digest)).toBe(digest);
      expect(parseSidecar(`${digest}  testlang-x86_64.tar.gz\n`)).toBe(digest);
      expect(parseSidecar("not a digest")).toBe(null);
    });
  });

  describe("descriptor validation", () => {
    it("rejects a github-release descriptor that states no checksum policy", () => {
      expect(() =>
        manager.registerAdapter(adapterFor(githubDescriptor({ checksum: undefined }))),
      ).toThrowError(/managedServer\.checksum/);
    });

    it("rejects a malformed versioned npm package entry", () => {
      expect(() =>
        manager.registerAdapter(
          adapterFor(npmDescriptor({ packages: ["testpkg", { name: "companion", version: 2 }] })),
        ),
      ).toThrowError(/managedServer\.packages/);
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
        expect(() =>
          manager.registerAdapter(adapterFor(npmDescriptor({ npmOverrides }))),
        ).toThrowError(/managedServer\.npmOverrides/);
    });

    it("accepts custom npm overrides only with an installer and exact replacements", () => {
      const npmOverrides = { "testpkg@^1.0.0": { "@fixture/dependency": "2.0.0" } };
      expect(() =>
        manager.registerAdapter({
          ...adapterFor(undefined),
          installServerNpmOverrides: npmOverrides,
        }),
      ).toThrowError(/installServerNpmOverrides/);
      expect(() =>
        manager.registerAdapter({
          ...adapterFor(undefined),
          installServer: async () => ({ module: "server.js" }),
          installServerNpmOverrides: { testpkg: { dependency: "^2.0.0" } },
        }),
      ).toThrowError(/installServerNpmOverrides/);
      expect(() =>
        manager.registerAdapter({
          ...adapterFor(undefined),
          installServer: async () => ({ module: "server.js" }),
          installServerNpmOverrides: { ".": "1.0.1" },
        }),
      ).toThrowError(/installServerNpmOverrides/);
    });

    it("rejects a github-release descriptor with no assetFor or binary", () => {
      expect(() =>
        manager.registerAdapter(adapterFor(githubDescriptor({ assetFor: undefined }))),
      ).toThrowError(/managedServer\.assetFor/);
      expect(() =>
        manager.registerAdapter(adapterFor(githubDescriptor({ binary: undefined }))),
      ).toThrowError(/managedServer\.binary/);
      expect(() =>
        manager.registerAdapter(adapterFor(githubDescriptor({ binary: "../testlang" }))),
      ).toThrowError(/managedServer\.binary/);
    });

    it("rejects an unknown github release asset type", () => {
      expect(() =>
        manager.registerAdapter(adapterFor(githubDescriptor({ assetType: "directory" }))),
      ).toThrowError(/managedServer\.assetType/);
    });

    it("rejects an npm descriptor with no packages or module", () => {
      expect(() =>
        manager.registerAdapter(adapterFor(npmDescriptor({ packages: [] }))),
      ).toThrowError(/managedServer\.packages/);
      expect(() =>
        manager.registerAdapter(adapterFor(npmDescriptor({ module: undefined }))),
      ).toThrowError(/managedServer\.module/);
    });

    it("rejects an unknown source", () => {
      expect(() =>
        manager.registerAdapter(adapterFor({ source: "ftp", binary: "x" })),
      ).toThrowError(/managedServer\.source/);
    });

    it("accepts an adapter with no descriptor at all", () => {
      expect(() => manager.registerAdapter(adapterFor(undefined))).not.toThrow();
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

      expect(record.version).toBe("1.2.3");
      expect(record.source).toBe("github-release");
      expect(record.binary).toBe(path.join("testlang-1.2.3", "testlang"));

      const install = managed.installFor(adapter);
      expect(install.version).toBe("1.2.3");
      expect(fs.existsSync(install.binaryPath)).toBe(true);
      expect(install.modulePath).toBe(null);
      // The record is written inside the install so it moves with it.
      expect(fs.existsSync(path.join(storageRoot, "ide-test", "install.json"))).toBe(true);
    });

    it("finds a binary sitting at the archive root", async () => {
      await serveRelease({ testlang: "#!/bin/sh\n" });
      const adapter = register(githubDescriptor());
      await managed.install("ide-test");
      expect(managed.installFor(adapter).binaryPath).toBe(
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

      expect(record.asset).toBe(asset);
      expect(record.assetType).toBe("binary");
      expect(record.binary).toBe("testlang");
      expect(fs.readFileSync(managed.installFor(adapter).binaryPath)).toEqual(payload);
      if (process.platform !== "win32")
        expect(fs.statSync(managed.installFor(adapter).binaryPath).mode & 0o111).not.toBe(0);
    });

    it("requests exactly the asset name the descriptor computed", async () => {
      await serveRelease({ testlang: "x" });
      // The tinymist release carries `tinymist-docs-tool-<target>` assets beside
      // the server's own, so a prefix match would fetch the wrong one.
      register(githubDescriptor({ assetFor: () => "testlang-x86_64.tar.gz" }));
      await managed.install("ide-test");
      expect(requested).toContain(url);
    });

    it("discards a download whose checksum does not match and installs nothing", async () => {
      await serveRelease({ testlang: "x" });
      routes[`${url}.sha256`] = `${"b".repeat(64)}  testlang-x86_64.tar.gz\n`;
      const adapter = register(githubDescriptor());

      await expectAsync(managed.install("ide-test")).toBeRejectedWithError(/published checksum/);

      expect(managed.installFor(adapter)).toBe(null);
      expect(fs.existsSync(path.join(storageRoot, "ide-test"))).toBe(false);
      expect(fs.readdirSync(path.join(storageRoot, ".transactions", "ide-test"))).toEqual([]);
    });

    it("skips verification only when the descriptor says the source publishes none", async () => {
      await serveRelease({ testlang: "x" });
      delete routes[`${url}.sha256`];
      register(githubDescriptor({ checksum: "none" }));
      await expectAsync(managed.install("ide-test")).toBeResolved();
      expect(requested).not.toContain(`${url}.sha256`);
    });

    it("reports a platform the source publishes no build for", async () => {
      await serveRelease({ testlang: "x" });
      register(githubDescriptor({ assetFor: () => null }));
      await expectAsync(managed.install("ide-test")).toBeRejectedWithError(/publishes no build/);
    });

    it("reports an archive that does not contain the declared binary", async () => {
      await serveRelease({ "testlang-1.2.3/something-else": "x" });
      register(githubDescriptor());
      await expectAsync(managed.install("ide-test")).toBeRejectedWithError(/does not contain/);
    });

    it("keeps the previous install when the swap fails", async () => {
      await serveRelease({ testlang: "first" });
      const adapter = register(githubDescriptor());
      await managed.install("ide-test");
      const target = path.join(storageRoot, "ide-test");
      expect(fs.readFileSync(path.join(target, "testlang"), "utf8")).toBe("first");

      await serveRelease({ testlang: "second" });
      // Fail the move of the staged tree into place, after the old install has
      // already been set aside — the one window where the previous copy is not
      // where it belongs.
      const rename = fs.promises.rename;
      spyOn(fs.promises, "rename").and.callFake((from, to) => {
        if (path.basename(from) === "stage" && to === target)
          return Promise.reject(new Error("swap interrupted"));
        return rename(from, to);
      });

      await expectAsync(managed.install("ide-test")).toBeRejectedWithError(/swap interrupted/);

      expect(fs.readFileSync(path.join(target, "testlang"), "utf8")).toBe("first");
      expect(managed.installFor(adapter).version).toBe("1.2.3");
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

      expect(record.source).toBe("npm");
      expect(record.version).toBe("1.1.411");
      const install = managed.installFor(adapter);
      expect(install.binaryPath).toBe(null);
      expect(install.modulePath).toBe(
        path.join(storageRoot, "ide-test", "node_modules", "testpkg", "server.js"),
      );
      expect(fs.existsSync(install.modulePath)).toBe(true);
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
        const npmInstall = spyOn(InstallApi.prototype, "npmInstallPackage").and.resolveTo();
        const previousAdapter = register(
          npmDescriptor({ bundled: true, npmOverrides: previousOverrides }),
        );
        await managed.install(previousAdapter.id);
        const previousInstall = managed.installFor(previousAdapter);
        const recordPath = managed.recordPath(previousAdapter);
        const previousPolicy = JSON.parse(fs.readFileSync(recordPath, "utf8")).npmPolicy;
        if (previousOverrides) expect(previousPolicy).toMatch(/^[a-f0-9]{64}$/);
        else expect(previousPolicy).toBeUndefined();
        await manager.unregisterAdapter(previousAdapter);

        const adapter = register(npmDescriptor({ bundled: true, npmOverrides }));
        expect(managed.installFor(adapter)).toBeNull();
        expect(manager.adapterContext(adapter, scratch).getManagedServer()).toBeNull();
        expect(fs.readFileSync(previousInstall.modulePath, "utf8")).toBe(server);
        expect(managed.describe(adapter)).toEqual(
          jasmine.objectContaining({
            installed: "1.1.411",
            hasInstall: true,
            available: null,
            reinstallRequired: true,
            updatable: true,
          }),
        );

        if (latestVersion) routes[latestUrl] = JSON.stringify({ version: latestVersion });
        else delete routes[latestUrl];
        npmInstall.calls.reset();
        npmInstall.and.callFake(async (name, version, stage) => {
          expect(name).toBe("testpkg");
          expect(version).toBe("1.1.411");
          expect(stage).not.toBe(previousInstall.directory);
          expect(JSON.parse(fs.readFileSync(path.join(stage, "package.json"), "utf8"))).toEqual({
            private: true,
            overrides: npmOverrides,
          });
          expect(fs.readFileSync(path.join(stage, adapter.managedServer.module), "utf8")).toBe(
            server,
          );
        });

        const record = await managed.update(adapter.id);
        expect(npmInstall).toHaveBeenCalledTimes(1);
        expect(record.version).toBe("1.1.411");
        expect(record.npmPolicy).toMatch(/^[a-f0-9]{64}$/);
        expect(record.npmPolicy).not.toBe(previousPolicy);
        expect(JSON.parse(fs.readFileSync(recordPath, "utf8")).npmPolicy).toBe(record.npmPolicy);
        expect(manager.adapterContext(adapter, scratch).getManagedServer()?.modulePath).toBe(
          previousInstall.modulePath,
        );
        expect(managed.describe(adapter).updatable).toBe(false);

        routes[latestUrl] = routes[metadataUrl];
        expect(await managed.update(adapter.id)).toEqual({ upToDate: true, version: "1.1.411" });
        expect(npmInstall).toHaveBeenCalledTimes(1);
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

      expect(record.packages).toEqual(["testpkg", "companion"]);
      expect(requested).toContain("https://registry.npmjs.org/companion");
      expect(requested).toContain(companionMetadata.dist.tarball);
      expect(requested).not.toContain("https://registry.npmjs.org/companion/%5E2.0.0");
      expect(requested).not.toContain("https://registry.npmjs.org/companion/-/companion-3.0.0.tgz");
      expect(
        fs.readFileSync(
          path.join(storageRoot, "ide-test", "node_modules", "companion", "index.js"),
          "utf8",
        ),
      ).toBe("module.exports = 2;\n");
    });

    it("discards a package that does not match its integrity hash", async () => {
      await servePackage({ "package/server.js": "x" });
      const metadata = JSON.parse(routes[metadataUrl]);
      metadata.dist.integrity = `sha512-${Buffer.from("wrong").toString("base64")}`;
      routes[metadataUrl] = JSON.stringify(metadata);
      const adapter = register(npmDescriptor());

      await expectAsync(managed.install("ide-test")).toBeRejectedWithError(/integrity hash/);
      expect(managed.installFor(adapter)).toBe(null);
    });

    it("refuses a package the registry publishes no integrity hash for", async () => {
      await servePackage({ "package/server.js": "x" });
      const metadata = JSON.parse(routes[metadataUrl]);
      delete metadata.dist.integrity;
      routes[metadataUrl] = JSON.stringify(metadata);
      register(npmDescriptor());
      await expectAsync(managed.install("ide-test")).toBeRejectedWithError(/no integrity hash/);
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
        expect(legacyRecord.npmPolicy).toBeUndefined();
        const legacyInstall = managed.installFor(previousAdapter);
        await manager.unregisterAdapter(previousAdapter);

        let latestVersion = latestOnUpdate;
        const npmOverrides = { "testpkg@^1.0.0": { "@fixture/dependency": "2.0.0" } };
        const install = jasmine
          .createSpy("custom installer")
          .and.callFake(async ({ storagePath, version }) => {
            expect(storagePath).not.toBe(legacyInstall.directory);
            expect(version).toBe(installedVersion);
            expect(
              JSON.parse(fs.readFileSync(path.join(storagePath, "package.json"), "utf8")),
            ).toEqual({
              private: true,
              overrides: npmOverrides,
            });
            expect(fs.readFileSync(legacyInstall.modulePath, "utf8")).toContain("previous");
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

        expect(manager.adapterContext(adapter, scratch).getManagedServer()).toBeNull();
        expect(managed.describe(adapter)).toEqual(
          jasmine.objectContaining({
            installed: installedVersion,
            reinstallRequired: true,
            updatable: true,
          }),
        );

        const record = await managed.update(adapter.id);
        expect(record.source).toBe("adapter");
        expect(record.version).toBe(installedVersion);
        expect(record.npmPolicy).toMatch(/^[a-f0-9]{64}$/);
        const current = manager.adapterContext(adapter, scratch).getManagedServer();
        expect(current.npmPolicy).toBe(record.npmPolicy);
        expect(fs.readFileSync(current.modulePath, "utf8")).toContain("current");
        expect(managed.describe(adapter).updatable).toBe(false);

        latestVersion = installedVersion;
        expect(await managed.update(adapter.id)).toEqual({
          upToDate: true,
          version: installedVersion,
        });
        expect(install).toHaveBeenCalledTimes(1);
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
      expect(context.getManagedServer().version).toBe("1.2.3");
      expect(context.getManagedServer().binaryPath).toBe(
        path.join(storageRoot, "ide-test", "testlang"),
      );
      // The pre-existing field keeps its meaning: where this adapter's files go.
      expect(context.managedStoragePath.endsWith(path.join("language-servers", "ide-test"))).toBe(
        true,
      );
    });

    it("reports no install once it is removed, leaving nothing behind", async () => {
      const adapter = await install();
      await managed.uninstall("ide-test");
      expect(managed.installFor(adapter)).toBe(null);
      expect(fs.existsSync(path.join(storageRoot, "ide-test"))).toBe(false);
      expect(manager.adapterContext(adapter, scratch).getManagedServer()).toBe(null);
    });

    it("reports a record whose payload has gone missing", async () => {
      const adapter = await install();
      fs.rmSync(path.join(storageRoot, "ide-test", "testlang"), { force: true });
      expect(() => managed.installFor(adapter)).toThrowError(/ide-test.*testlang/i);
    });

    it("refuses to act on an adapter that declares no managed server", () => {
      manager.registerAdapter({
        id: "plain",
        displayName: "Plain",
        grammarScopes: ["source.plain"],
        resolveServer: async () => null,
      });
      expect(() => managed.adapterFor("plain")).toThrowError(/does not declare/);
      expect(managed.adapters()).toEqual([]);
    });

    it("does not reinstall when the newest release is already installed", async () => {
      await install();
      const record = await managed.update("ide-test");
      expect(record.upToDate).toBe(true);
      expect(record.version).toBe("1.2.3");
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

      expect(record.version).toBe("1.3.0");
      expect(fs.readFileSync(path.join(storageRoot, "ide-test", "testlang"), "utf8")).toBe("newer");
    });
  });

  describe("release lookup", () => {
    it("resolves to null rather than throwing when the lookup fails", async () => {
      const adapter = register(githubDescriptor());
      routes["https://api.github.com/repos/example/testlang/releases/latest"] = () => missing(403);
      expect(await managed.latestVersion(adapter)).toBe(null);
    });

    it("caches a lookup so opening the list twice costs one request", async () => {
      const adapter = register(githubDescriptor());
      routes["https://api.github.com/repos/example/testlang/releases/latest"] = JSON.stringify({
        tag_name: "v1.2.3",
      });
      await managed.latestVersion(adapter);
      await managed.latestVersion(adapter);
      expect(requested.length).toBe(1);
    });

    it("describes an adapter that has never been looked up or installed", () => {
      const adapter = register(githubDescriptor());
      expect(managed.describe(adapter)).toEqual(
        jasmine.objectContaining({
          displayName: "Testlang",
          installed: null,
          available: null,
          updatable: false,
          hasFallback: false,
        }),
      );
    });

    it("marks an adapter whose package ships the server as having a fallback", () => {
      const adapter = register(npmDescriptor({ bundled: true }));
      expect(managed.describe(adapter).hasFallback).toBe(true);
    });
  });

  describe("staging leftovers", () => {
    it("preserves legacy stage and backup trees whose ownership cannot be established", async () => {
      fs.mkdirSync(path.join(storageRoot, ".stage-ide-test-1-1"), { recursive: true });
      fs.mkdirSync(path.join(storageRoot, ".backup-ide-test-1-1"), { recursive: true });
      fs.mkdirSync(path.join(storageRoot, "ide-test"), { recursive: true });

      await managed.sweep();

      expect(
        fs
          .readdirSync(storageRoot)
          .filter((name) => ![".locks", ".transactions"].includes(name))
          .sort(),
      ).toEqual([".backup-ide-test-1-1", ".stage-ide-test-1-1", "ide-test"]);
    });

    it("does not recover an unowned legacy backup over a missing installation", async () => {
      const backup = path.join(storageRoot, `.backup-ide-test-${process.pid}-1`);
      fs.mkdirSync(backup, { recursive: true });
      fs.writeFileSync(path.join(backup, "install.json"), "{}\n");
      fs.mkdirSync(path.join(storageRoot, `.stage-ide-test-${process.pid}-1`), {
        recursive: true,
      });

      await managed.sweep();

      expect(fs.existsSync(path.join(storageRoot, "ide-test"))).toBe(false);
      expect(fs.existsSync(path.join(backup, "install.json"))).toBe(true);
      expect(
        fs
          .readdirSync(storageRoot)
          .filter((name) => ![".locks", ".transactions"].includes(name))
          .sort(),
      ).toEqual([`.backup-ide-test-${process.pid}-1`, `.stage-ide-test-${process.pid}-1`]);
    });

    it("is a no-op when nothing has ever been installed", async () => {
      await expectAsync(managed.sweep()).toBeResolved();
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
      await expectAsync(
        managed.extract(archive, path.join(scratch, "unzip"), "broken.zip"),
      ).toBeRejected();
    });

    it("rejects an archive kind it does not handle", async () => {
      // Every outcome of extract() is a rejection, never a synchronous throw.
      const destination = fs.mkdtempSync(path.join(scratch, "unknown-"));
      await expectAsync(
        managed.extract(path.join(scratch, "x.rar"), destination, "x.rar"),
      ).toBeRejectedWithError(/Unsupported archive/);
    });

    it("extracts nested ZIP files and Unicode names without a system archive tool", async () => {
      const destination = fs.mkdtempSync(path.join(scratch, "unzip-"));
      const archive = await zip({ "lib/server.dll": "server", "lib/żółć😀.json": "unicode" });
      await managed.extract(archive, destination, "testlang.zip");
      expect(fs.readFileSync(path.join(destination, "lib/server.dll"), "utf8")).toBe("server");
      expect(fs.readFileSync(path.join(destination, "lib/żółć😀.json"), "utf8")).toBe("unicode");
    });

    it("strips archive components and preserves executable permissions", async () => {
      const archive = await zip({ "release/bin/server": { text: "#!/bin/sh\n", mode: 0o100755 } });
      const destination = path.join(scratch, "unzip");
      await managed.extract(archive, destination, "server.zip", 1);
      const file = path.join(destination, "bin", "server");
      expect(fs.readFileSync(file, "utf8")).toBe("#!/bin/sh\n");
      if (process.platform !== "win32") expect(fs.statSync(file).mode & 0o111).toBe(0o111);
    });

    it("rejects symlink entries instead of extracting outside staging", async () => {
      const archive = await zip({ link: { text: "../outside", mode: 0o120777 } });
      await expectAsync(
        managed.extract(archive, path.join(scratch, "unzip"), "server.zip"),
      ).toBeRejectedWithError(/not a regular file/);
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
      await expectAsync(managed.extract(archive, destination, "server.zip")).toBeRejectedWithError(
        /Unsafe ZIP directory/,
      );
      expect(fs.readdirSync(outside)).toEqual([]);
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
      await expectAsync(
        managed.extract(archive, path.join(scratch, "unzip"), "server.zip"),
      ).toBeRejected();
      expect(fs.existsSync(path.join(scratch, "server"))).toBe(false);
    });
  });
});
