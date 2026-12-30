const { FEATURES } = require("./features");
const NPM_PACKAGE = /^(@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/i;

function validNpmOverrides(overrides, ancestors = new Set(), semver) {
  if (!overrides || typeof overrides !== "object" || ancestors.has(overrides)) return false;
  const prototype = Object.getPrototypeOf(overrides);
  if (prototype !== Object.prototype && prototype !== null) return false;
  const entries = Object.entries(overrides);
  if (!entries.length) return false;
  // Keep validation synchronous without loading a second copy of semver
  // when the first adapter registers. Older hosts and Node use our dependency.
  semver ??= globalThis.lumine?.packages?.getInstallationTools?.()?.semver ?? require("semver");
  const { valid, validRange } = semver;
  ancestors.add(overrides);
  const validEntries = entries.every(([selector, replacement]) => {
    if (selector === ".")
      return ancestors.size > 1 && typeof replacement === "string" && !!valid(replacement);
    const split = selector.lastIndexOf("@");
    const name = split > 0 ? selector.slice(0, split) : selector;
    const range = split > 0 ? selector.slice(split + 1).trim() : null;
    if (!NPM_PACKAGE.test(name) || (range !== null && (!range || !validRange(range)))) return false;
    return typeof replacement === "string"
      ? !!valid(replacement)
      : validNpmOverrides(replacement, ancestors, semver);
  });
  ancestors.delete(overrides);
  return validEntries;
}

function selectionFaults(adapter) {
  const faults = [];
  if (
    adapter.exclusiveGroup !== undefined &&
    (typeof adapter.exclusiveGroup !== "string" || !adapter.exclusiveGroup.trim())
  )
    faults.push("exclusiveGroup");
  if (
    adapter.selectionPriority !== undefined &&
    (typeof adapter.selectionPriority !== "number" || !Number.isFinite(adapter.selectionPriority))
  )
    faults.push("selectionPriority");
  return faults;
}

const validGlob = (glob) => {
  if (typeof glob === "string") return glob.length > 0;
  if (!glob || typeof glob !== "object" || typeof glob.pattern !== "string" || !glob.pattern)
    return false;
  const base = typeof glob.baseUri === "string" ? glob.baseUri : glob.baseUri?.uri;
  try {
    return typeof base === "string" && new URL(base).protocol === "file:";
  } catch {
    return false;
  }
};
const fileWatcherFaults = (adapter) => {
  if (adapter?.fileWatchers === undefined) return [];
  if (
    !Array.isArray(adapter.fileWatchers) ||
    adapter.fileWatchers.some(
      (watcher) =>
        !watcher ||
        !validGlob(watcher.globPattern) ||
        (watcher.kind !== undefined &&
          (!Number.isInteger(watcher.kind) || watcher.kind < 1 || watcher.kind > 7)),
    )
  )
    return ["fileWatchers"];
  return [];
};

// What is wrong with an adapter's `managedServer`, if it declares one. Checked
// at registration rather than at install time: a descriptor is static data, and
// a typo in it should not wait until a user asks for the install to surface.
function managedServerFaults(adapter) {
  const descriptor = adapter?.managedServer;
  const fetchesItsOwn = typeof adapter?.installServer === "function";
  const faults = [];
  if (
    adapter?.installServerNpmOverrides !== undefined &&
    (!fetchesItsOwn || !validNpmOverrides(adapter.installServerNpmOverrides))
  )
    faults.push("installServerNpmOverrides");
  // Two ways in, and an adapter that declares both leaves it ambiguous which
  // one fills the staging directory.
  if (descriptor && fetchesItsOwn) return [...faults, "managedServer with installServer"];
  if (descriptor === undefined) return faults;
  if (!descriptor || typeof descriptor !== "object" || Array.isArray(descriptor))
    return [...faults, "managedServer"];
  const named = (key) => `managedServer.${key}`;
  if (
    descriptor.npmOverrides !== undefined &&
    (descriptor.source !== "npm" || !validNpmOverrides(descriptor.npmOverrides))
  )
    faults.push(named("npmOverrides"));
  if (descriptor.source === "npm") {
    if (!Array.isArray(descriptor.packages) || !descriptor.packages.length)
      faults.push(named("packages"));
    else if (
      descriptor.packages.some(
        (entry) =>
          !(
            nonemptyString(entry) ||
            (entry &&
              typeof entry === "object" &&
              nonemptyString(entry.name) &&
              (entry.version === undefined || nonemptyString(entry.version)))
          ),
      )
    )
      faults.push(named("packages"));
    if (!nonemptyString(descriptor.module)) faults.push(named("module"));
    if (descriptor.bundled !== undefined && typeof descriptor.bundled !== "boolean")
      faults.push(named("bundled"));
  } else if (descriptor.source === "github-release") {
    if (!nonemptyString(descriptor.repository)) faults.push(named("repository"));
    if (typeof descriptor.assetFor !== "function") faults.push(named("assetFor"));
    if (
      !nonemptyString(descriptor.binary) ||
      /[/\\]/.test(descriptor.binary) ||
      [".", ".."].includes(descriptor.binary)
    )
      faults.push(named("binary"));
    if (descriptor.assetType !== undefined && !["archive", "binary"].includes(descriptor.assetType))
      faults.push(named("assetType"));
    if (
      descriptor.strip !== undefined &&
      (!Number.isInteger(descriptor.strip) || descriptor.strip < 0)
    )
      faults.push(named("strip"));
    // Stated, never inferred: a source that publishes nothing to verify against
    // has to say so, so the gap is visible in the adapter rather than here.
    if (!["sha256-sidecar", "none"].includes(descriptor.checksum)) faults.push(named("checksum"));
  } else {
    faults.push(named("source"));
  }
  return faults;
}

const nonemptyString = (value) => typeof value === "string" && !!value.trim();
const stringList = (value, allowEmpty = true) =>
  Array.isArray(value) && (allowEmpty || value.length > 0) && value.every(nonemptyString);

function serverResolutionFaults({ resolveServer, stdioServer }) {
  if (stdioServer === undefined)
    return typeof resolveServer === "function" ? [] : ["resolveServer"];
  if (resolveServer !== undefined) return ["stdioServer with resolveServer"];
  if (!stdioServer || typeof stdioServer !== "object" || Array.isArray(stdioServer))
    return ["stdioServer"];

  const {
    configuredPathKey,
    bundledModule,
    executableNames,
    args,
    allowShellWrapper,
    onMissingServer,
  } = stdioServer;
  const faults = [];
  if (!nonemptyString(configuredPathKey)) faults.push("stdioServer.configuredPathKey");
  if ((bundledModule === undefined) === (executableNames === undefined))
    faults.push("stdioServer requires exactly one of bundledModule or executableNames");
  if (bundledModule !== undefined && typeof bundledModule !== "function")
    faults.push("stdioServer.bundledModule");
  if (
    executableNames !== undefined &&
    (!Array.isArray(executableNames) ||
      executableNames.length === 0 ||
      [...executableNames].some((name) => !nonemptyString(name) || /[/\\\0]/.test(name)))
  )
    faults.push("stdioServer.executableNames");
  if (
    args !== undefined &&
    (!Array.isArray(args) || args.some((arg) => typeof arg !== "string" || arg.includes("\0")))
  )
    faults.push("stdioServer.args");
  if (
    allowShellWrapper !== undefined &&
    (typeof allowShellWrapper !== "boolean" || executableNames !== undefined)
  )
    faults.push("stdioServer.allowShellWrapper");
  if (onMissingServer !== undefined && typeof onMissingServer !== "function")
    faults.push("stdioServer.onMissingServer");
  return faults;
}

const HOOKS = [
  "languageIdForScope",
  "shouldStartForEditor",
  "getInitializationOptions",
  "getSettings",
  "getInitializedNotifications",
  "getWorkspaceConfiguration",
  "handleServerRequest",
  "handleServerNotification",
  "isFeatureAvailable",
  "installServer",
  "latestServerVersion",
  "transformDocumentText",
  "restoreDocumentText",
  "transformDiagnostics",
  "transformServerCapabilities",
  "prepareRequest",
  "searchWorkspaceSymbols",
  "getDocumentationCodeBlockProjection",
  "prepareMemberCompletions",
  "needsDocumentTransform",
  "getDocumentProjection",
  "formatProjectedDocument",
  "resolveRenameTarget",
];

function validateAdapter(adapter) {
  const value = adapter && typeof adapter === "object" ? adapter : {};
  const faults = ["id", "displayName"].filter((key) => !nonemptyString(value[key]));
  if (!stringList(value.grammarScopes, false)) faults.push("grammarScopes");
  if (
    value.caseSensitiveFileNames !== undefined &&
    typeof value.caseSensitiveFileNames !== "boolean"
  )
    faults.push("caseSensitiveFileNames");
  if (
    value.documentSymbolScopes !== undefined &&
    (!stringList(value.documentSymbolScopes) ||
      value.documentSymbolScopes.some(
        (scope) => !Array.isArray(value.grammarScopes) || !value.grammarScopes.includes(scope),
      ))
  )
    faults.push("documentSymbolScopes");
  for (const key of HOOKS)
    if (value[key] !== undefined && typeof value[key] !== "function") faults.push(key);
  for (const key of ["settingsKeyPaths", "restartKeyPaths"])
    if (value[key] !== undefined && !stringList(value[key])) faults.push(key);
  for (const key of ["languageId", "featuresKeyPath", "managedServerDisplayName"])
    if (value[key] !== undefined && !nonemptyString(value[key])) faults.push(key);
  if (
    value.sessionScope !== undefined &&
    !["project-root", "file-directory", "workspace"].includes(value.sessionScope)
  )
    faults.push("sessionScope");
  if (
    value.features !== undefined &&
    (!value.features ||
      typeof value.features !== "object" ||
      Array.isArray(value.features) ||
      Object.entries(value.features).some(
        ([key, enabled]) => !FEATURES.includes(key) || typeof enabled !== "boolean",
      ))
  )
    faults.push("features");
  faults.push(
    ...serverResolutionFaults(value),
    ...managedServerFaults(value),
    ...selectionFaults(value),
    ...fileWatcherFaults(value),
  );
  if (faults.length) throw new TypeError(`Invalid language-server adapter: ${faults.join(", ")}`);
}

module.exports = { validateAdapter };

Object.defineProperties(module.exports, {
  selectionFaults: { value: selectionFaults },
  fileWatcherFaults: { value: fileWatcherFaults },
});
