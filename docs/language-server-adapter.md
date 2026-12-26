# Writing a language-server adapter

An adapter package teaches the minimal `ide` protocol hub how to launch and configure a language server. The adapter owns server discovery and server-specific settings; `ide` owns sessions, LSP synchronization and routing into editor services, while frontend packages own presentation.

## Registering

Consume the `ide` service as shown in the [registration contract](ide.md#registration), then register an adapter through the shared resolver:

```js
module.exports = {
  consumeIde(ide) {
    return ide.registerAdapter({
      id: "ide-example",
      displayName: "Example Language Server",
      grammarScopes: ["source.example"],
      restartKeyPaths: ["ide-example.serverPath"],
      async resolveServer(context) {
        const selected = await context.resolver.select({
          configuredPath: lumine.config.get("ide-example.serverPath"),
          managed: () => {
            const installed = context.getManagedServer();
            return installed ? { path: installed.binaryPath, version: installed.version } : null;
          },
          kind: "executable",
          names: ["example-ls"],
          signal: context.signal,
        });
        if (!selected) {
          ide.reportMissingServer("ide-example", {
            description: "Install Example Language Server or choose its Server Path.",
          });
          return null;
        }
        return context.resolver.launch(selected, {
          args: ["--stdio"],
          cwd: context.rootPath,
          signal: context.signal,
        });
      },
    });
  },
};
```

Returning the registration disposable from the consumer unregisters the adapter and stops its sessions when either package deactivates.

The canonical contract, optional hooks and service methods live in [the `ide` contract](ide.md); exact TypeScript shapes live in [`lib/main.d.ts`](../lib/main.d.ts). Keep detailed API descriptions there rather than copying them into an adapter.

Language-server hover responses reach [`context-help.provider`](https://github.com/lumine-code/documentation-view/blob/master/docs/context-help.provider.md) through `ide`. `documentation-view` aggregates and renders them for its persistent dock and for `hover` tooltips; adapters do not need separate panel or hover providers. Signature help continues through the separate `hover.signature-provider` service.

## Architecture boundaries

Adapters register through `ide`; they do not consume filesystem executors, tree-view internals, hover panels or other frontend services themselves. The [client behavior contract](ide.md#behavior) owns document edits, optional `file-operations.executor` staging, and the separate user-operation boundary supplied by `tree-view.file-operations`. The user-facing [file operation guide](language-servers.md#file-operations) explains when reference updates are requested.

Preparation hooks must honor their cancellation signal. The hub applies its shared 30-second default deadline and rechecks the captured operation and document snapshots before applying staged edits; [the contract](ide.md#behavior) defines cancellation, expiry and guard ownership.

## What the adapter owns

- `id`, `displayName` and `grammarScopes` identify the adapter and the editors it serves.
- Set `caseSensitiveFileNames: false` when the server treats file names as case-insensitive. The hub then shares one wire document across file URI aliases; omitted or `true` preserves case distinctions. Other URI schemes retain their exact identities.
- Declare `stdioServer` for a bundled Node server or a native executable with static arguments and a project working directory. Supply the bundled module from the adapter package or a list of native command names on `PATH`. The IDE tries configured and managed paths first. See the [server resolution contract](ide.md#server-resolution).
- `resolveServer(context)` returns a validated launch or `null` after reporting how to install a missing server. Use `context.resolver` for path selection and launch construction, and put every command argument in `args`. Native selection rejects Windows `.cmd` and `.bat` wrappers by default; an adapter deliberately handling a wrapper opts into `allowShellWrapper`, while custom-server commands retain the client's explicit Windows wrapper route.
- `languageIdForScope(scopeName, {editor, filePath})`, initialization options, settings, protocol-extension hooks and document transforms are optional; use only the hooks the server needs. The editor context lets one grammar scope distinguish file variants such as `.js` and `.jsx`.
- `shouldStartForEditor(editor, { rootPath })` optionally gates automatic session startup and folder adoption when an editor's grammar matches. Returning `false` keeps that editor from starting a session for the root. An existing session on the route may still attach it, and explicit starts still use the adapter's resolver.
- `getInitializedNotifications({session, rootPath, rootUri})` may return `{method, params}` notifications that must follow the initial settings push, such as `css/customDataChanged`.
- Use the default `"project-root"` scope for servers that work from project folders. `"file-directory"` starts one server per directory of the files it serves. `"workspace"` starts one server for the entire window. In `"project-root"` mode, servers advertising multi-root support can share a process across project folders.

## Settings and feature switches

Declare options in the package's `configSchema` in the shape the server expects. Use `getSettings` and `settingsKeyPaths` for live settings. Put options needed for server resolution or initialization in `restartKeyPaths`. The key declared by `stdioServer.configuredPathKey` already triggers restarts. Omit empty editor values so project configuration remains authoritative. The [configuration hook contract](ide.md#configuration-and-adapter-hooks) defines the current `{rootPath, rootUri, launch, resolver, session?}` context and how to retain launch-dependent state safely across concurrent roots and replacements.

Put feature switches under `configSchema.features` and declare only capabilities in the server's `initialize` response. The [feature contract](ide.md#features) owns their vocabulary and scoped resolution. Disable work inside the server only when that cannot defeat a grammar-scoped true override elsewhere in the same session.

## Resolving and managing the server

Use the shared [server resolver](ide.md#server-resolution) for configured, managed, bundled and discovered candidates. Its contract defines lazy managed lookup, validation failure handling, absolute selections, runtime/payload separation, Node launches, Windows shell-wrapper opt-ins and startup cancellation. Keep SDK probes in `validate(path, {source, signal})` and reuse their results as `selection.data` when constructing arguments and environment overrides.

Select a JavaScript entry with `kind: "node"` and use `launch`, or call `nodeEntry` directly. Use `configuredKind: "auto"` when an explicit server path may select either a native executable or a `.js`, `.cjs` or `.mjs` entry. An adapter receives shared resolver code through the service rather than importing another package's runtime.

Declare a [managed server](ide.md#managed-servers) when a GitHub-release asset or npm package descriptor can model its installation. Name each platform's exact asset and checksum policy. An npm companion can use `{name, version}` to stay inside a compatible range: TypeScript 7, for example, cannot replace the TypeScript 6 runtime expected by the current servers. `ide-basedpyright` and `ide-typescript` use `source: "npm"` with `bundled: true`, so removing a managed upgrade restores their shipped dependency.

Use `installServer` for several binaries or an unusual release layout; `ide-bash` is the fleet example. The hub owns staging, replacement, rollback, installation leases and status reporting. The adapter owns checksum verification when using the low-level download primitive. Custom hooks receive `{storagePath, version, api, adapter, signal}`; forward that signal to adapter-owned subprocesses, downloads and probes, and check it before direct writes. [Installation lifetime rules](ide.md#fetching-your-own-server) define cancellation and retained helper expiry.

Call [`reportMissingServer`](ide.md#saying-the-server-is-missing) and return `null` when discovery finds no server. Preserve errors from a broken configured or managed selection so users can repair or remove that installation. A configured payload bypasses unrelated managed records; choosing only Java, Ruby, PowerShell or Rscript does not replace the independently selected server payload.

## Testing an adapter

Exercise the shared resolver with a configured payload and a throwing managed getter, a broken explicit or managed selection, an unsupported candidate followed by a usable one, and cancellation during a probe. Verify resolution order and each supported platform's exact asset name.

Declare `ide` in `specPackages`. In live protocol tests, extend `LspTestClient` from the active IDE package's `spec/helpers/live-lsp-client` module. Resolve the launch through the adapter, call `this.connect(launch)`, register any server requests and call `this.connection.listen()` before initializing the server. Keep capabilities, initialization options and assertions about language features in the adapter. The client handles configuration requests, notification history, document changes and process cleanup.

Register cleanup before starting the server. Await `client.stop()` before removing the fixture or launching a second session. It waits for the server to close its streams and cancels outstanding deadlines. Check an observable language feature for readiness when a server indexes files or starts a separate build process after initialization.

Run editor routing and package reload tests through the actual IDE service as well. A native server may be unavailable locally. Keep a required run against the pinned, checksum-verified release so these cases stay covered.
