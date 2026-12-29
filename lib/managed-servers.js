const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { Emitter, waitWithSignal } = require("lumine");
const InstallationStore = require("./installation/installation-store");
const InstallationController = require("./installation/installation-controller");
const combinedSignal = require("./combined-signal");
const LATEST_CACHE_MS = 10 * 60 * 1000;
const BINARY_SEARCH_DEPTH = 3;
const NPM_PACKAGE = /^(@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/i;
const npmPackageEntry = (entry) => (typeof entry === "string" ? { name: entry } : entry);

function npmOverridesFor(adapter) {
  return adapter.managedServer?.npmOverrides ?? adapter.installServerNpmOverrides;
}

function npmPolicy(adapter) {
  const overrides = npmOverridesFor(adapter);
  return overrides ? createHash("sha256").update(JSON.stringify(overrides)).digest("hex") : null;
}

function requiresReinstall(adapter, installed) {
  return (
    !!installed &&
    (adapter.managedServer?.source === "npm" || typeof adapter.installServer === "function") &&
    (installed.npmPolicy ?? null) !== npmPolicy(adapter)
  );
}

function compareVersions(a, b) {
  const compareNumeric = (first, second) => {
    const left = first.replace(/^0+(?=\d)/, "");
    const right = second.replace(/^0+(?=\d)/, "");
    if (left.length !== right.length) return left.length < right.length ? -1 : 1;
    return left === right ? 0 : left < right ? -1 : 1;
  };
  const parse = (value) => {
    const normalized = String(value ?? "")
      .replace(/^v/, "")
      .split("+", 1)[0];
    const calendar = normalized.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (calendar) {
      return { parts: calendar.slice(1), prerelease: null };
    }
    const separator = normalized.indexOf("-");
    const core = separator === -1 ? normalized : normalized.slice(0, separator);
    const prerelease = separator === -1 ? null : normalized.slice(separator + 1);
    return {
      parts: core.split(".").map((part) => part.match(/^\s*(\d+)/)?.[1] ?? "0"),
      prerelease,
    };
  };
  const left = parse(a);
  const right = parse(b);
  const length = Math.max(left.parts.length, right.parts.length);
  for (let index = 0; index < length; index += 1) {
    const first = left.parts[index] ?? "0";
    const second = right.parts[index] ?? "0";
    const difference =
      Number.isSafeInteger(Number(first)) && Number.isSafeInteger(Number(second))
        ? Number(first) - Number(second)
        : compareNumeric(first, second);
    if (difference) return difference;
  }
  if (left.prerelease === right.prerelease) return 0;
  if (!left.prerelease) return 1;
  if (!right.prerelease) return -1;
  const first = left.prerelease.split(".");
  const second = right.prerelease.split(".");
  for (let index = 0; index < Math.max(first.length, second.length); index++) {
    if (first[index] == null) return -1;
    if (second[index] == null) return 1;
    const a = first[index],
      b = second[index];
    if (a === b) continue;
    const aNumeric = /^\d+$/.test(a),
      bNumeric = /^\d+$/.test(b);
    if (aNumeric && bNumeric) {
      const difference = compareNumeric(a, b);
      if (difference) return difference;
    } else if (aNumeric !== bNumeric) {
      return aNumeric ? -1 : 1;
    } else {
      return a < b ? -1 : 1;
    }
  }
  return 0;
}

// Adapter policy and staging sit here; the controller owns operation lifetime,
// the store owns filesystem transactions, and sources own transfer protocols.
module.exports = class ManagedServers {
  constructor(manager, options = {}) {
    this.manager = manager;
    this.fetchUrl =
      options.fetchUrl || ((url, init) => fetch(url, { redirect: "follow", ...init }));
    this.fetchPolicy = options.fetchPolicy || {};
    this.githubToken = options.githubToken || "";
    this.storageRoot =
      options.storageRoot || path.join(lumine.getConfigDirPath(), "language-servers");
    this.store = new InstallationStore({ storageRoot: this.storageRoot });
    this._sources = null;
    this.latest = new Map();
    this.latestOwners = new Map();
    this.statuses = new Map();
    this.adapterScopes = new Map();
    this.emitter = new Emitter();
    this.disposed = false;
    this.controller = new InstallationController({
      assertActive: (adapter) => this.assertActive(adapter),
      acquire: (id, options) => this.store.acquire(id, options),
      setStatus: (id, status) => this.setInstallationStatus(id, status),
    });
    this.adapterSubscription = manager.onDidChangeAdapters(({ adapter, registered }) => {
      if (registered) return;
      this.controller.cancelAdapter(adapter);
      this.adapterScopes
        .get(adapter)
        ?.abort(new DOMException("The server adapter was unregistered", "AbortError"));
      this.adapterScopes.delete(adapter);
      this.latest.delete(adapter.id);
      this.latestOwners.delete(adapter.id);
    });
  }
  static manages(adapter) {
    return !!(adapter?.managedServer || typeof adapter?.installServer === "function");
  }
  get sources() {
    if (!this._sources) {
      const ServerReleaseSources = require("./installation/server-release-sources");
      this._sources = new ServerReleaseSources({
        fetchUrl: (...args) => this.fetchUrl(...args),
        fetchPolicy: this.fetchPolicy,
        githubToken: this.githubToken,
      });
    }
    return this._sources;
  }
  get signal() {
    return this.controller.signal;
  }
  assertActive(adapter) {
    this.signal.throwIfAborted();
    if (
      this.disposed ||
      this.manager.tearingDown ||
      (adapter && this.manager.adapters.get(adapter.id) !== adapter)
    )
      throw new DOMException("The server installation owner is no longer active", "AbortError");
  }
  scopeSignal(adapter, signal) {
    this.assertActive(adapter);
    if (!this.adapterScopes.has(adapter)) this.adapterScopes.set(adapter, new AbortController());
    return combinedSignal(
      combinedSignal(this.signal, this.adapterScopes.get(adapter).signal),
      signal,
    );
  }
  adapters() {
    return [...this.manager.adapters.values()].filter(ManagedServers.manages);
  }
  adapterFor(id) {
    this.assertActive();
    const adapter = this.manager.adapters.get(id);
    if (!ManagedServers.manages(adapter))
      throw new Error(`'${id}' does not declare a managed language server`);
    return adapter;
  }
  onDidChangeInstallation(callback) {
    return this.emitter.on("did-change-installation", callback);
  }
  installationStatus(id) {
    return this.statuses.get(id) ?? null;
  }
  setInstallationStatus(id, status) {
    if (this.disposed) return;
    if (status) this.statuses.set(id, status);
    else this.statuses.delete(id);
    this.emitter.emit("did-change-installation", { adapterId: id, status: status ?? null });
  }
  apiFor(adapter, operation, callerSignal) {
    const signal = this.scopeSignal(adapter, callerSignal || operation?.signal);
    const InstallApi = require("./installation/install-api");
    return new InstallApi(this, adapter, {
      signal,
      assertActive: () => {
        this.assertActive(adapter);
        operation?.assertActive();
      },
      setStatus: (status) => operation?.setStatus(status),
      retainStaging: (error, stop) => operation?.retainStaging(error, stop),
    });
  }
  directoryFor(adapter) {
    return this.store.directoryFor(adapter.id);
  }
  recordPath(adapter) {
    return path.join(this.directoryFor(adapter), "install.json");
  }
  installFor(adapter) {
    if (!ManagedServers.manages(adapter)) return null;
    const installed = this.store.read(adapter.id, { allowEmptyPayload: !!adapter.bundledServer });
    return requiresReinstall(adapter, installed) ? null : installed;
  }
  describe(adapter) {
    let installed, error;
    try {
      // The list can open during staging or receive a final status before
      // cleanup. Let the store validate our own lease just as for an update.
      const current = this.controller.current.get(adapter.id);
      const lease =
        current?.adapter === adapter &&
        !current.retainedStage &&
        !current.signal.aborted &&
        current.lease?.active
          ? current.lease
          : undefined;
      installed = this.store.read(adapter.id, {
        allowEmptyPayload: !!adapter.bundledServer,
        lease,
      });
    } catch (failure) {
      error = failure.message;
    }
    const latest = this.latest.get(adapter.id);
    const descriptor = adapter.managedServer || {};
    const reinstallRequired = requiresReinstall(adapter, installed);
    return {
      adapter,
      displayName:
        descriptor.displayName || adapter.managedServerDisplayName || adapter.displayName,
      source: descriptor.source || "adapter",
      hasFallback: !!descriptor.bundled || !!adapter.bundledServer,
      installed: installed?.version || null,
      hasInstall: !!installed,
      available: latest?.version || null,
      updatable:
        reinstallRequired ||
        !!(installed && latest && compareVersions(latest.version, installed.version) > 0),
      ...(reinstallRequired ? { reinstallRequired } : {}),
      status: this.installationStatus(adapter.id) || (error ? "failed" : null),
      ...(error ? { broken: true, error } : {}),
    };
  }
  async latestVersion(adapter, { force = false, signal, operation } = {}) {
    signal = this.scopeSignal(adapter, operation?.signal || signal);
    const cached = this.latest.get(adapter.id);
    if (
      !force &&
      this.latestOwners.get(adapter.id) === adapter &&
      cached &&
      Date.now() - cached.fetchedAt < LATEST_CACHE_MS
    )
      return cached;
    let found;
    try {
      found =
        adapter.managedServer?.source === "npm"
          ? await this.latestFromNpm(adapter, { signal })
          : adapter.managedServer
            ? await this.latestFromGithub(adapter, { signal })
            : await this.latestFromAdapter(adapter, { signal, operation });
    } catch (error) {
      signal.throwIfAborted();
      this.assertActive(adapter);
      if (error?.name === "AbortError") throw error;
      return null;
    }
    signal.throwIfAborted();
    this.assertActive(adapter);
    if (!found) return null;
    const entry = { ...found, fetchedAt: Date.now() };
    this.latest.set(adapter.id, entry);
    this.latestOwners.set(adapter.id, adapter);
    return entry;
  }
  async latestFromGithub(adapter, options) {
    const release = await this.githubRelease(adapter.managedServer.repository, "latest", options);
    return release?.tag_name
      ? { version: String(release.tag_name).replace(/^v/, ""), tag: release.tag_name }
      : null;
  }
  async latestFromAdapter(adapter, { signal, operation } = {}) {
    const version = await waitWithSignal(
      adapter.latestServerVersion?.(this.apiFor(adapter, operation, signal)),
      signal,
    );
    return version ? { version: String(version) } : null;
  }
  async latestFromNpm(adapter, options) {
    const { name } = npmPackageEntry(adapter.managedServer.packages[0]);
    const metadata = await this.npmMetadata(name, "latest", options);
    return metadata?.version ? { version: metadata.version } : null;
  }
  async install(id, options = {}) {
    const adapter = this.adapterFor(id);
    return this.controller.run(
      adapter,
      (operation, lease) => this.installWithin(adapter, options, operation, lease),
      options,
    );
  }
  async update(id, options = {}) {
    const adapter = this.adapterFor(id);
    return this.controller.run(
      adapter,
      async (operation, lease) => {
        operation.setStatus("checking");
        const latest = await this.latestVersion(adapter, { force: true, operation });
        operation.assertActive();
        const installed = this.store.read(adapter.id, {
          allowEmptyPayload: !!adapter.bundledServer,
          lease,
        });
        const reinstall = requiresReinstall(adapter, installed);
        const newer = latest && installed && compareVersions(latest.version, installed.version) > 0;
        if (latest && installed && !newer && !reinstall)
          return { upToDate: true, version: installed.version };
        if (reinstall && !newer && installed.version)
          return this.installWithin(adapter, options, operation, lease, {
            version: installed.version,
          });
        return this.installWithin(adapter, options, operation, lease, latest);
      },
      options,
    );
  }
  async uninstall(id, options = {}) {
    const adapter = this.adapterFor(id);
    return this.controller.run(
      adapter,
      async (operation, lease) => {
        operation.setStatus("installing");
        await this.mutateInstallation(adapter, operation, async (stop) => {
          await stop();
          await lease.uninstall();
        });
      },
      options,
    );
  }
  async installWithin(adapter, { version } = {}, operation, lease, resolved) {
    operation.setStatus("checking");
    resolved = version
      ? { version, tag: version }
      : resolved || (await this.latestVersion(adapter, { force: true, operation }));
    operation.assertActive();
    if (!resolved && adapter.managedServer)
      throw new Error(
        `Could not find out which version of ${adapter.managedServer.displayName || adapter.displayName} to install. Check the network connection and try again.`,
      );
    const stage = await lease.createStage();
    operation.assertActive();
    operation.setStatus("downloading");
    const record = adapter.managedServer
      ? adapter.managedServer.source === "npm"
        ? await this.stageNpm(adapter, stage, resolved, operation)
        : await this.stageGithubRelease(adapter, stage, resolved, operation)
      : await this.stageFromAdapter(adapter, stage, resolved, operation);
    operation.assertActive();
    operation.setStatus("installing");
    await this.mutateInstallation(adapter, operation, (stop) =>
      lease.replace(record, {
        allowEmptyPayload: !!adapter.bundledServer,
        validate: stop,
      }),
    );
    operation.assertActive();
    return record;
  }
  async stageFromAdapter(adapter, stage, resolved, operation) {
    const policy = await this.stageNpmOverrides(adapter, stage, operation);
    operation.assertActive();
    const returned = await adapter.installServer({
      storagePath: stage,
      version: resolved?.version ?? null,
      signal: operation.signal,
      api: this.apiFor(adapter, operation),
      adapter,
    });
    operation.assertActive();
    if (!returned?.binary && !returned?.module && !adapter.bundledServer)
      throw new Error(
        `${adapter.displayName} installed its server but did not say which file to launch; installServer must return a 'binary' or a 'module' path unless the adapter declares a bundledServer fallback.`,
      );
    return {
      ...returned,
      source: "adapter",
      version: returned?.version || resolved?.version || null,
      ...(policy ? { npmPolicy: policy } : {}),
      installedAt: new Date().toISOString(),
    };
  }
  async stageDownload(url, label, destination, operation, createCheck) {
    const { withDownload } = require("./installation/file-transfer");
    operation.assertActive();
    const { signal } = operation;
    await withDownload({
      destination,
      signal,
      createCheck,
      request: (consume) => this.download(url, label, { signal, consume }),
      publish: (file) => {
        operation.assertActive();
        return fs.promises.rename(file, destination);
      },
    });
    operation.assertActive();
  }

  async stageGithubRelease(adapter, stage, resolved, operation) {
    const descriptor = adapter.managedServer;
    const asset = descriptor.assetFor({
      platform: process.platform,
      arch: process.arch,
      version: resolved.version,
    });
    if (!asset)
      throw new Error(
        `${descriptor.displayName || adapter.displayName} publishes no build for ${process.platform}-${process.arch}.`,
      );
    if (typeof asset !== "string" || /[/\\\0]/.test(asset) || [".", ".."].includes(asset))
      throw new Error("The selected release asset must name one file inside staging.");

    const tag = resolved.tag || resolved.version;
    const url = `https://github.com/${descriptor.repository}/releases/download/${tag}/${asset}`;
    operation.assertActive();
    const digest = await this.releaseChecksum(url, descriptor.checksum, {
      signal: operation.signal,
    });
    const raw = descriptor.assetType === "binary";
    const file = path.join(stage, raw ? descriptor.binary : asset);
    await this.stageDownload(
      url,
      `${descriptor.displayName} ${resolved.version}`,
      file,
      operation,
      digest ? () => require("./installation/file-transfer").checksum(digest, asset) : null,
    );

    if (raw) {
      const binary = descriptor.binary;
      if (process.platform !== "win32") await fs.promises.chmod(file, 0o755);
      return {
        source: "github-release",
        version: resolved.version,
        repository: descriptor.repository,
        asset,
        assetType: "binary",
        checksum: descriptor.checksum,
        binary,
        installedAt: new Date().toISOString(),
      };
    }

    await this.extract(file, stage, asset, descriptor.strip ?? 0, {
      signal: operation.signal,
    });
    operation.assertActive();
    await this.remove(file);
    operation.assertActive();

    const binary = this.locateBinary(stage, descriptor.binary);
    if (!binary) throw new Error(`The downloaded archive does not contain '${descriptor.binary}'.`);
    if (process.platform !== "win32") await fs.promises.chmod(path.join(stage, binary), 0o755);

    return {
      source: "github-release",
      version: resolved.version,
      repository: descriptor.repository,
      asset,
      assetType: "archive",
      checksum: descriptor.checksum,
      binary,
      installedAt: new Date().toISOString(),
    };
  }

  async stageNpmOverrides(adapter, stage, operation) {
    const policy = npmPolicy(adapter);
    if (!policy) return null;
    operation.assertActive();
    await fs.promises.writeFile(
      path.join(stage, "package.json"),
      `${JSON.stringify({ private: true, overrides: npmOverridesFor(adapter) }, null, 2)}\n`,
      { flag: "wx", signal: operation.signal },
    );
    return policy;
  }

  async stageNpm(adapter, stage, resolved, operation) {
    const descriptor = adapter.managedServer;
    const policy = await this.stageNpmOverrides(adapter, stage, operation);
    const modules = path.join(stage, "node_modules");
    operation.assertActive();
    await fs.promises.mkdir(modules, { recursive: true });
    operation.assertActive();

    const installedPackages = [];
    let installedVersion = null;
    for (let index = 0; index < descriptor.packages.length; index++) {
      const entry = npmPackageEntry(descriptor.packages[index]);
      const { name } = entry;
      if (!NPM_PACKAGE.test(name))
        throw new Error(`The managed npm package name '${name}' is invalid.`);
      // The leading package follows the resolved server version. Companions
      // keep the historical `latest` default, while an object entry can pin a
      // compatible version or range explicitly.
      const wanted = entry.version || (index === 0 ? resolved.version : "latest");
      operation.assertActive();
      const metadata = await this.npmMetadata(name, wanted, { signal: operation.signal });
      if (index === 0) installedVersion = metadata.version;
      const tarball = metadata?.dist?.tarball;
      if (!tarball) throw new Error(`npm published no tarball for ${name}@${wanted}.`);

      operation.assertActive();
      const target = path.join(modules, ...name.split("/"));
      const archivePath = path.join(stage, `.${path.basename(name)}.tgz`);
      await this.stageDownload(tarball, `${name} ${metadata.version}`, archivePath, operation, () =>
        require("./installation/file-transfer").npmIntegrity(metadata.dist.integrity, name),
      );
      await fs.promises.mkdir(target, { recursive: true });
      operation.assertActive();
      // Every npm tarball wraps its files in a single package directory.
      await this.extract(archivePath, target, archivePath, 1, { signal: operation.signal });
      operation.assertActive();
      await this.remove(archivePath);
      operation.assertActive();

      // A tarball carries the package and nothing it depends on. Most language
      // servers have a real dependency tree, so unpacking alone would install
      // something that dies on its first `require` — npm is asked to complete
      // the tree, and only then. `pyright`, whose only dependency is an
      // optional one it works around, therefore still installs with no npm on
      // the machine at all.
      if (policy || Object.keys(metadata.dependencies || {}).length) {
        operation.setStatus("installing");
        await this.apiFor(adapter, operation).npmInstallPackage(name, metadata.version, stage);
      }
      installedPackages.push(name);
    }

    return {
      source: "npm",
      version: installedVersion || resolved.version,
      packages: installedPackages,
      checksum: "npm-integrity",
      ...(policy ? { npmPolicy: policy } : {}),
      module: descriptor.module,
      installedAt: new Date().toISOString(),
    };
  }

  locateBinary(root, name, depth = BINARY_SEARCH_DEPTH) {
    if (!name) return null;
    const walk = (directory, relative, remaining) => {
      let entries;
      try {
        entries = fs.readdirSync(directory, { withFileTypes: true });
      } catch {
        return null;
      }
      for (const entry of entries)
        if (entry.isFile() && entry.name === name) return path.join(relative, entry.name);
      if (remaining <= 1) return null;
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const found = walk(
          path.join(directory, entry.name),
          path.join(relative, entry.name),
          remaining - 1,
        );
        if (found) return found;
      }
      return null;
    };
    return walk(root, "", depth);
  }

  async stopSessions(adapter, operation) {
    operation.assertActive();
    const sessions = [
      ...new Set([...this.manager.allSessions(), ...(this.manager.knownSessions?.() || [])]),
    ].filter((session) => session.adapter === adapter);
    const results = await Promise.allSettled(
      sessions.map((session) => this.manager.disconnect(session)),
    );
    const failure = results.find((result) => result.status === "rejected");
    if (failure) throw failure.reason;
    operation.assertActive();
    if (sessions.some((session) => !this.manager.sessionPhysicallyExited(session)))
      throw new Error(
        `Cannot replace ${adapter.displayName}: its previous server process is still running.`,
      );
  }
  async mutateInstallation(adapter, operation, mutate) {
    let stopped = false,
      failed = true;
    try {
      await mutate(async () => {
        stopped = true;
        await this.stopSessions(adapter, operation);
        operation.assertActive();
      });
      failed = false;
    } finally {
      if (
        stopped &&
        !operation.signal.aborted &&
        !this.disposed &&
        this.manager.adapters.get(adapter.id) === adapter
      ) {
        // Failed stopping can leave a quarantined live process. Reattachment
        // remains guarded by the session controller and must not delay reporting
        // the installation error while waiting for that process to exit.
        if (failed) this.manager.scheduleReattachAll();
        else await this.manager.reattachAll();
      }
    }
  }
  remove(target) {
    return fs.promises.rm(target, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    });
  }
  sweep() {
    this.assertActive();
    return this.store.sweep({ signal: this.signal });
  }
  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.controller.dispose();
    this.adapterSubscription.dispose();
    this.statuses.clear();
    this.latest.clear();
    this.latestOwners.clear();
    this.emitter.dispose();
  }
};

// Thin public primitives remain observable for adapter hooks and specs; every
// implementation and its cancellation rules live in the source component.
for (const [name, position] of Object.entries({
  githubRelease: 2,
  githubReleases: 1,
  npmMetadata: 2,
  download: 2,
  releaseChecksum: 2,
  verify: 3,
  verifyIntegrity: 3,
  verifyDigest: 3,
  extract: 4,
  extractZip: 3,
})) {
  module.exports.prototype[name] = function (...args) {
    this.assertActive();
    const options = args[position] || {};
    const signal = combinedSignal(this.signal, options.signal);
    signal.throwIfAborted();
    args[position] = { ...options, signal };
    this.sources.fetchPolicy = this.fetchPolicy;
    return this.sources[name](...args);
  };
}
module.exports.prototype.toRelease = function (...args) {
  return this.sources.toRelease(...args);
};
module.exports.compareVersions = compareVersions;
Object.defineProperty(module.exports, "parseSidecar", {
  configurable: true,
  enumerable: true,
  get: () => require("./installation/server-release-sources").parseSidecar,
});
module.exports.npmPackageEntry = npmPackageEntry;
