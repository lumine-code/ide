import type { Disposable, Point, Range as LumineRange, TextEditor } from "lumine";

export type ServerTransport = "stdio" | "ipc" | "socket";
export interface ServerLaunch {
  command: string;
  args?: string[];
  /** Node runtime arguments for IPC launches; script arguments remain in args. */
  execArgv?: string[];
  cwd?: string;
  /** Undefined values remove an inherited environment variable. */
  env?: Record<string, string | undefined>;
  transport?: ServerTransport;
  host?: string;
  port?: number;
  version?: string;
  /** Features that can warrant waiting for this launch before initialize completes. */
  startupFeatures?: LanguageServerFeature[];
  /** Absolute directory for a file-based vscode-jsonrpc cancellation channel. */
  fileCancellationFolder?: string;
}
export type ServerCandidateKind = "executable" | "node" | "file" | "directory";
export type ServerCandidateSource = "configured" | "managed" | "bundled" | "discovered";
export interface ServerSelection<T = unknown> {
  /** Normalized absolute path, validated before the adapter's callback runs. */
  path: string;
  kind: ServerCandidateKind;
  source: ServerCandidateSource;
  /** Present only for a managed selection with a supplied version. */
  version?: string;
  /** The result of the adapter's validate callback, when it returned a value. */
  data?: T;
}
export interface ServerFindOptions {
  env?: Record<string, string | undefined>;
  cwd?: string;
  /** Override the platform used to scan PATH. */
  platform?: string;
  /** Include Windows .cmd and .bat wrappers; false by default. */
  allowShellWrapper?: boolean;
  signal?: AbortSignal;
}
export interface ServerSelectOptions<T = unknown> extends ServerFindOptions {
  configuredPath?: string | null;
  /** Read only after configuredPath is absent; corruption errors propagate. */
  managed?: (context: {
    signal?: AbortSignal;
  }) =>
    | { path: string; version?: string | null }
    | null
    | undefined
    | Promise<{ path: string; version?: string | null } | null | undefined>;
  /** A lazy bundled lookup runs only when configured and managed paths are absent. */
  bundledPath?: string | (() => string | null | undefined | Promise<string | null | undefined>);
  /** The candidate kind for managed, bundled and discovered paths; defaults to executable. */
  kind?: ServerCandidateKind;
  /** Defaults to kind; auto selects node for .js, .cjs and .mjs, otherwise executable. */
  configuredKind?: ServerCandidateKind | "auto";
  /** Tried in order before PATH names, and evaluated only during discovery. */
  candidates?: string[] | (() => string[] | Promise<string[]>);
  names?: string[];
  label?: string;
  /** Explicit, managed and bundled failures propagate; discovered failures try the next path. */
  validate?(
    path: string,
    context: { source: ServerCandidateSource; signal?: AbortSignal },
  ): T | Promise<T>;
}
export interface ServerFileOptions {
  kind?: ServerCandidateKind | "auto";
  label?: string;
  allowShellWrapper?: boolean;
  signal?: AbortSignal;
}
export interface ServerLaunchOptions extends Omit<ServerLaunch, "command"> {
  signal?: AbortSignal;
}
export interface ServerResolver {
  select<T = unknown>(options?: ServerSelectOptions<T>): Promise<ServerSelection<T> | null>;
  /** Finds every executable PATH candidate in order without blocking the renderer. */
  findExecutables(name: string, options?: ServerFindOptions): Promise<string[]>;
  /** Validates an absolute readable file/directory or executable and returns its normalized path. */
  validateFile(path: string, options?: ServerFileOptions): Promise<string>;
  /** Executable and node selections can launch directly; files and directories need an adapter launcher. */
  launch<T>(selection: ServerSelection<T>, options?: ServerLaunchOptions): Promise<ServerLaunch>;
  launch<T>(
    selection: ServerSelection<T> | null,
    options?: ServerLaunchOptions,
  ): Promise<ServerLaunch | null>;
  /** Forces the editor executable to run a Node entry, or prepares its IPC fork launch. */
  nodeEntry(
    path: string,
    args?: string[],
    options?: Omit<ServerLaunchOptions, "args">,
  ): Promise<ServerLaunch>;
}
export interface ServerResolutionContext {
  rootPath: string;
  projectPaths: string[];
  configDirPath: string;
  managedStoragePath: string;
  /** Lazy installed-copy lookup; caches the result or error for this startup attempt. */
  getManagedServer(): ManagedServerInstall | null;
  /** Shared path selection and launch helpers, guarded by this startup attempt. */
  resolver: ServerResolver;
  /** Aborted when startup is cancelled or superseded. */
  signal?: AbortSignal;
}
/** The resolved launch belongs to this settings generation, including during preflight. */
export interface ServerConfigurationContext {
  rootPath: string;
  rootUri: string;
  launch: ServerLaunch;
  resolver: ServerResolver;
  /** Available after preflight, for configuration pulls and subsequent pushes. */
  session?: LanguageServerSession;
}
export type ServerInstallationStatus =
  "waiting" | "checking" | "downloading" | "installing" | "failed" | null;
export type DownloadedFileType = "uncompressed" | "gzip" | "gzip-tar" | "xz-tar" | "zip";
export interface GithubRelease {
  version: string;
  tag: string;
  assets: Array<{ name: string; url: string; size: number; digest?: string }>;
}
/**
 * The capabilities an adapter uses to fetch its own server. Named after
 * `zed_extension_api`, and handed to `installServer` rather than imported.
 *
 * Pass a published digest to `downloadFile`, or verify an existing file with
 * `verifyFileChecksum`, when a custom installer owns download verification.
 */
export interface InstallApi {
  /** Aborted when the installation ends or its adapter/client lifetime ends. */
  readonly signal: AbortSignal;
  resolver: ServerResolver;
  latestGithubRelease(
    repository: string,
    options?: { preRelease?: boolean; signal?: AbortSignal },
  ): Promise<GithubRelease>;
  githubReleaseByTag(
    repository: string,
    tag: string,
    options?: { signal?: AbortSignal },
  ): Promise<GithubRelease>;
  npmPackageLatestVersion(name: string, options?: { signal?: AbortSignal }): Promise<string>;
  npmPackageInstalledVersion(name: string, directory: string): string | null;
  npmInstallPackage(
    name: string,
    version: string,
    directory: string,
    options?: { signal?: AbortSignal },
  ): Promise<void>;
  downloadFile(
    url: string,
    destination: string,
    options?: { type?: DownloadedFileType; digest?: string; signal?: AbortSignal },
  ): Promise<string>;
  makeFileExecutable(path: string, options?: { signal?: AbortSignal }): Promise<void>;
  verifyFileChecksum(
    path: string,
    digest: string,
    options?: { signal?: AbortSignal },
  ): Promise<void>;
  setServerInstallationStatus(status: ServerInstallationStatus): void;
}
export interface ServerInstallContext {
  /** The staging directory to fill; it becomes the install directory. */
  storagePath: string;
  version: string | null;
  /** The same lifetime signal exposed by api.signal. */
  signal: AbortSignal;
  api: InstallApi;
  adapter: LanguageServerAdapter;
}
export interface AdapterInstallResult {
  version?: string;
  /** Executable to launch, relative to the install directory. */
  binary?: string;
  /** Entry module to launch, relative to the install directory. */
  module?: string;
}
export interface ManagedServerInstall {
  version: string | null;
  source: "github-release" | "npm" | "adapter";
  installedAt: string;
  directory: string;
  /** Absolute path of the executable, for a github-release source. */
  binaryPath: string | null;
  /** Absolute path of the entry module, for an npm source. */
  modulePath: string | null;
}
/**
 * Where an adapter's server can be fetched from, so the editor can install,
 * update and remove it. Optional: an adapter without one is never offered in
 * the Manage Servers list.
 */
export type ManagedServerDescriptor =
  | {
      source: "github-release";
      /** Shown wherever the server is named; defaults to the adapter's displayName. */
      displayName?: string;
      /** `owner/name` of the GitHub repository publishing the releases. */
      repository: string;
      /** Exact asset file name for this platform, or null when none is published. */
      assetFor(context: { platform: string; arch: string; version: string }): string | null;
      /** Stated, never inferred — `none` records a source that publishes no checksums. */
      checksum: "sha256-sidecar" | "none";
      /** Whether the release asset is extracted or installed as the executable itself. */
      assetType?: "archive" | "binary";
      /** Base name of the installed executable; located inside an archive when applicable. */
      binary: string;
      /** Leading path components to drop while extracting. Defaults to 0. */
      strip?: number;
    }
  | {
      source: "npm";
      displayName?: string;
      /** Registry packages to extract side by side; object entries pin their own version. */
      packages: Array<string | { name: string; version?: string }>;
      /** Entry module, relative to the install directory. */
      module: string;
      /** True when the adapter package also ships the server, so uninstall falls back. */
      bundled?: boolean;
    };
export interface DocumentTextContext {
  editor: TextEditor;
  uri: string;
}
/** A settled analysis copy whose mappings never mutate the source editor. */
export interface DocumentProjection {
  source: string;
  text: string;
  /** True only when text is the exact original source, with original UTF-16 coordinates. */
  readonly isIdentity?: boolean;
  isCurrent(): boolean;
  ownsPosition(point: Point | [number, number]): boolean;
  ownsRange?(range: LumineRange | [[number, number], [number, number]]): boolean;
  toServerPosition(point: Point | [number, number]): Point | null;
  fromServerPosition(point: Point | [number, number]): Point | null;
  toServerRange(range: LumineRange | [[number, number], [number, number]]): LumineRange | null;
  fromServerRange(range: LumineRange | [[number, number], [number, number]]): LumineRange | null;
  mapEdits(
    edits: Array<{ oldRange: LumineRange | [[number, number], [number, number]]; newText: string }>,
  ): Array<{ oldRange: LumineRange; newText: string }> | null;
}
/** A restored file/save result independently validated by code-format before one application. */
export interface ProjectedFormatPlan {
  text: string;
  edits: Array<{ oldRange: LumineRange; newText: string }>;
  isCurrent(): boolean;
}
/** An LSP diagnostic, as the server sent it. */
export interface Diagnostic {
  range: { start: { line: number; character: number }; end: { line: number; character: number } };
  message: string;
  severity?: number;
  code?: string | number;
  source?: string;
  tags?: number[];
  [key: string]: unknown;
}
/** A capability an adapter can switch off for its own server. */
export type LanguageServerFeature =
  | "diagnostics"
  | "autocomplete"
  | "inlineCompletion"
  | "hover"
  | "signature"
  | "definition"
  | "references"
  | "callHierarchy"
  | "typeHierarchy"
  | "symbols"
  | "format"
  | "rename"
  | "codeActions"
  | "inlayHints"
  | "codeLens"
  | "semanticTokens";
export interface DocumentationCodeBlock {
  text: string;
  scopeName?: string;
  language?: string;
}
/** Parseable source with UTF-16 spans mapped back to unchanged documentation. */
export interface DocumentationCodeBlockProjection {
  scopeName: string;
  text: string;
  regions: Array<{
    start: number;
    end: number;
    /** Source offset in the projection, or explicit scopes for a display-only span. */
    projectedStart?: number;
    scopes?: string[];
  }>;
  /** Called with the Tree-sitter root after an error-free parse. */
  validate(root: any): boolean;
}
export type StdioServer = {
  /** Configuration key for a server path override; changing it restarts the server. */
  configuredPathKey: string;
  args?: string[];
  /** Report a missing server synchronously after all applicable sources are absent. */
  onMissingServer?(): void;
} & (
  | {
      /** Resolve a Node fallback from the adapter package after configured and managed paths are absent. */
      bundledModule(): string | Promise<string>;
      executableNames?: never;
      /** Permit a configured .cmd or .bat launcher on Windows. Defaults to false. */
      allowShellWrapper?: boolean;
    }
  | {
      /** Native executable names to look for on PATH after configured and managed paths are absent. */
      executableNames: string[];
      bundledModule?: never;
      allowShellWrapper?: never;
    }
);
export type LanguageServerAdapter = {
  id: string;
  displayName: string;
  /** Blanket LSP languageId fallback; prefer languageIdForScope or the built-in scope table. */
  languageId?: string;
  /** Per-grammar languageId override, consulted before the built-in scope table. */
  languageIdForScope?(
    scopeName: string,
    context: { editor: TextEditor; filePath: string | null },
  ): string | undefined;
  grammarScopes: string[];
  /** False merges file URI/path aliases regardless of case; omitted/true preserves case. Non-file URIs remain distinct. */
  caseSensitiveFileNames?: boolean;
  /** Whole-document symbol ownership; defaults to grammarScopes. A subset, or [] to expose no document source. Other features and workspace symbols remain independent. */
  documentSymbolScopes?: string[];
  documentSelector?: Array<{ language?: string; scheme?: string; pattern?: string }>;
  sessionScope?: "project-root" | "file-directory" | "workspace";
  /** Gate automatic session creation or folder adoption for this editor. Existing sessions may still attach it. */
  shouldStartForEditor?(
    editor: TextEditor,
    context: { rootPath: string },
  ): boolean | Promise<boolean>;
  /** Select one applicable adapter in this group without excluding unrelated servers. */
  exclusiveGroup?: string;
  /** Higher wins within an exclusive group after configured preferred adapter IDs. */
  selectionPriority?: number;
  /** Standard filesystem notifications required by clients of servers that do not register watchers. */
  fileWatchers?: Array<{
    globPattern: string | { baseUri: string | { uri: string; name?: string }; pattern: string };
    kind?: number;
  }>;
  /** Opt in to the editor installing, updating and removing this server. */
  managedServer?: ManagedServerDescriptor;
  /** Name of a custom-managed toolchain when it differs from the language server. */
  managedServerDisplayName?: string;
  /** The package ships the server even when a managed install contains companion tools only. */
  bundledServer?: boolean;
  /**
   * Fetch the server yourself, for a shape no descriptor models — several
   * binaries, an unusual release layout. Mutually exclusive with
   * `managedServer`; declaring both is rejected at registration. Fill
   * `storagePath` and return where to launch from; the hub stages, swaps,
   * records and reports around you exactly as it does for a descriptor.
   */
  installServer?(context: ServerInstallContext): Promise<AdapterInstallResult>;
  /** The version the list should compare against, when you fetch your own. */
  latestServerVersion?(api: InstallApi): Promise<string | null>;
  getInitializationOptions?(context: ServerConfigurationContext): unknown | Promise<unknown>;
  /** Canonical settings tree, pushed after initialize and used for dotted configuration pulls. */
  getSettings?(context: ServerConfigurationContext): unknown | Promise<unknown>;
  /** Notifications sent after initialized and the initial settings push. */
  getInitializedNotifications?(context: {
    session: LanguageServerSession;
    rootPath: string;
    rootUri: string;
  }):
    | Array<{ method: string; params?: unknown }>
    | Promise<Array<{ method: string; params?: unknown }>>;
  /** Config key paths whose changes re-push getSettings() to running sessions. */
  settingsKeyPaths?: string[];
  /** Config key paths read while resolving or initializing; changes restart every server. */
  restartKeyPaths?: string[];
  /** Optional authoritative override for aliases or resource-specific settings; absent values become null. */
  getWorkspaceConfiguration?(
    section: string | undefined,
    resource: string | undefined,
    context: ServerConfigurationContext,
  ): unknown | Promise<unknown>;
  /** Handle a server-specific JSON-RPC request not implemented by the LSP core. */
  handleServerRequest?(
    method: string,
    params: unknown,
    context: { session: LanguageServerSession },
  ): unknown | Promise<unknown>;
  /** Observe a server-specific notification while it is also emitted by the session. */
  handleServerNotification?(
    method: string,
    params: unknown,
    context: { session: LanguageServerSession },
  ): void | Promise<void>;
  /**
   * Fallback feature switches, for an adapter with no config namespace to hold
   * them. A package declares them under `features` in its `package.json`
   * instead, where the user can change them; those win over these.
   */
  features?: Partial<Record<LanguageServerFeature, boolean>>;
  /** Share feature settings between adapters owned by the same package. */
  featuresKeyPath?: string;
  /** Refuse a feature the adapter cannot safely provide for this document. */
  isFeatureAvailable?(
    feature: LanguageServerFeature,
    context?: TextEditor | { getRootScopeDescriptor(): { getScopesArray(): string[] } | string[] },
  ): boolean;
  /** Opt into immediate insertion and optional exact local refinement for plain member names. */
  prepareMemberCompletions?(
    items: ReadonlyArray<Readonly<Record<string, unknown>>>,
    context: {
      session: LanguageServerSession;
      uri: string;
      position: { line: number; character: number };
      prefix: string;
    },
  ): {
    detailsAreInformational: true;
    refine?(prefix: string): Array<Record<string, unknown>> | null;
  } | null;
  /** Project a code block from this server's hover or completion documentation. */
  getDocumentationCodeBlockProjection?(
    block: DocumentationCodeBlock,
  ): DocumentationCodeBlockProjection | null | Promise<DocumentationCodeBlockProjection | null>;
  /** Reversibly adapt editor text before synchronizing it to the server. */
  transformDocumentText?(text: string, context: DocumentTextContext): string;
  /** Preserve incremental sync for documents that need no adaptation. */
  needsDocumentTransform?(editor?: TextEditor): boolean;
  /** Prepare an immutable snapshot after grammar settlement; unavailable projections must reject. */
  getDocumentProjection?(
    editor: TextEditor,
    context: { uri: string; signal?: AbortSignal },
  ): Promise<DocumentProjection>;
  /** Format isolated Python blocks and return already restored source-coordinate edits. */
  formatProjectedDocument?(
    editor: TextEditor,
    projection: DocumentProjection,
    context: {
      uri: string;
      method: "file" | "range" | "save";
      range?: LumineRange;
      options: { tabSize: number; insertSpaces: boolean };
      signal?: AbortSignal;
      session: LanguageServerSession;
      /** Captured before the client's first await, including adapter queue waits. */
      isInvocationCurrent?: () => boolean;
    },
  ): Promise<Array<{ oldRange: LumineRange; newText: string }> | ProjectedFormatPlan | null>;
  /** Restore transformed text in formatting and workspace edits from the server. */
  restoreDocumentText?(text: string, context: DocumentTextContext): string;
  /** Filter or rewrite what the server reported, before anything else sees it. */
  transformDiagnostics?(
    diagnostics: Diagnostic[],
    context: { editor?: TextEditor; uri: string; session: LanguageServerSession },
  ): Diagnostic[];
  transformServerCapabilities?(capabilities: Record<string, unknown>): Record<string, unknown>;
  /** Search only projects already activated in this session; never starts a server or opens files. Defaults to workspace/symbol. */
  searchWorkspaceSymbols?(
    query: string,
    context: { session: LanguageServerSession; signal?: AbortSignal },
  ): Promise<
    Array<{
      name: string;
      kind: number;
      containerName?: string;
      location: {
        uri: string;
        range: {
          start: { line: number; character: number };
          end: { line: number; character: number };
        };
      };
    }>
  >;
  /** Adapt a request after document projection and restore its result to UTF-16 wire coordinates. */
  prepareRequest?(
    method: string,
    params: unknown,
    context: {
      session: LanguageServerSession;
      editor?: TextEditor;
      signal?: AbortSignal;
      /** Immutable open/temporary document snapshots; closed files remain adapter-owned. */
      getDocument(
        uri: string,
      ): { uri: string; text: string; version: number; isCurrent(): boolean } | null;
    },
  ):
    | { params?: unknown; mapResult?(result: any): unknown | Promise<unknown> }
    | void
    | Promise<{ params?: unknown; mapResult?(result: any): unknown | Promise<unknown> } | void>;
  /** Resolve a canonical rename declaration using source-coordinate LSP locations. */
  resolveRenameTarget?(
    target: { uri: string; position: { line: number; character: number } },
    context: { session: LanguageServerSession; editor?: TextEditor; signal?: AbortSignal },
  ):
    | { uri: string; position: { line: number; character: number } }
    | null
    | undefined
    | Promise<{ uri: string; position: { line: number; character: number } } | null | undefined>;
} & (
  | {
      resolveServer(context: ServerResolutionContext): Promise<ServerLaunch | null>;
      stdioServer?: never;
    }
  | { stdioServer: StdioServer; resolveServer?: never }
);
export interface RequestOptions {
  /** Aborting settles the request locally, whatever the server does next. */
  signal?: AbortSignal;
  /** Intended source owner when document URI aliases share one wire document. Defaults to the editor matching the request URI. */
  editor?: TextEditor;
  /**
   * Send `$/cancelRequest` when the signal aborts. Defaults to `true`; pass
   * `false` to abandon the request without telling the server about it.
   */
  cancelOnServer?: boolean;
  /** Consume raw LSP partial results in wire order; the request awaits asynchronous consumers. */
  onPartialResult?(value: unknown): void | Promise<void>;
}
export interface NavigationSymbol {
  name: string;
  tag?: string;
  path: string | null;
  position: [number, number];
  range?: [[number, number], [number, number]];
  context?: string;
  /** Notebook cell navigation remains relative to the cell. */
  cell?: number;
  uri?: string;
}
export type WorkspaceNavigationSymbol =
  | NavigationSymbol
  | (Omit<NavigationSymbol, "position" | "range"> & {
      resolveLocation(options?: {
        signal?: AbortSignal;
        timeoutMs?: number;
      }): Promise<NavigationSymbol | null>;
    });
export interface DocumentSymbolSource {
  id: string;
  name: string;
  shortLabel: "LS";
  score: 1;
  state: "ready" | "starting" | "unavailable";
  message?: string;
}
export interface InlineCompletion {
  text: string;
  snippet?: string;
  range?: LumineRange | [[number, number], [number, number]];
  filterText?: string;
  isApplicable?(): boolean;
  didAccept?(): void | Promise<void>;
}
export interface InlineCompletionProvider {
  name: string;
  packageName: string;
  priority: number;
  canProvideInlineCompletions(editor: TextEditor): boolean;
  onDidInvalidateInlineCompletions(callback: (event: { editor?: TextEditor }) => void): Disposable;
  getInlineCompletions(request: {
    editor: TextEditor;
    bufferPosition: Point;
    triggerKind: "invoked" | "automatic" | 1 | 2;
    signal?: AbortSignal;
  }): Promise<InlineCompletion[]>;
}
export interface DocumentSymbolProvider {
  name: string;
  packageName: string;
  getDocumentSymbolSources(
    editor: TextEditor,
    options?: { signal?: AbortSignal },
  ): DocumentSymbolSource[];
  getDocumentSymbols(
    editor: TextEditor,
    options: { sourceId: string; signal?: AbortSignal; timeoutMs?: number },
  ): Promise<NavigationSymbol[] | null>;
  onDidInvalidateDocumentSymbols(
    callback: (event: { editor: TextEditor | null }) => void,
  ): Disposable;
}
export interface WorkspaceSymbolProvider {
  name: string;
  packageName: string;
  onDidInvalidateWorkspaceSymbols(callback: () => void): Disposable;
  searchWorkspaceSymbols(
    query: string,
    options?: {
      paths?: string[];
      signal?: AbortSignal;
      deferLocations?: boolean;
      onSymbols?(symbols: WorkspaceNavigationSymbol[]): void;
      onStatus?(status: {
        state: "ready" | "unavailable" | "starting" | "partial" | "error";
        message?: string;
      }): void;
    },
  ): Promise<WorkspaceNavigationSymbol[]>;
}
export interface DefinitionProvider {
  name: string;
  packageName: string;
  canProvideDefinitions(editor: TextEditor, request?: { signal?: AbortSignal }): Promise<boolean>;
  getDefinitions(
    editor: TextEditor,
    options?: {
      range?: LumineRange | [[number, number], [number, number]];
      signal?: AbortSignal;
      timeoutMs?: number;
    },
  ): Promise<NavigationSymbol[] | null>;
}
export interface HyperclickSuggestion {
  range: LumineRange | LumineRange[];
  callback(): void | Promise<unknown>;
}
export interface DocumentLinkHyperclickProvider {
  priority: number;
  providerName: string;
  getSuggestionForWord(
    editor: TextEditor,
    text: string,
    range: LumineRange,
    options?: { signal?: AbortSignal },
  ): Promise<HyperclickSuggestion | undefined>;
}
export interface LanguageServerSession {
  adapter: LanguageServerAdapter;
  rootPath: string;
  state: "starting" | "running" | "failed" | "stopping" | "stopped";
  capabilities: Record<string, any>;
  launch: ServerLaunch;
  folders: Set<string>;
  serverInfo?: { name: string; version?: string };
  restartCount: number;
  failureCount: number;
  /**
   * True when the session serves the request method for the editor, honoring
   * dynamic registrations and the adapter's feature switches. `feature` names
   * the switch for the requests that serve more than one consumer; it is
   * derived from the method otherwise.
   */
  supports(method: string, editor?: TextEditor, feature?: LanguageServerFeature): boolean;
  capabilityOptions(method: string, editor?: TextEditor): Record<string, any> | undefined;
  /** Whether the server advertised this command through static or dynamic registration. */
  canExecuteCommand(command: string, editor?: TextEditor): boolean;
  request(method: string, params?: unknown, options?: RequestOptions): Promise<any>;
  /** Serialize isolated, non-file-backed analysis documents and close each in finally. */
  withTemporaryDocument<T>(
    item: { uri: string; languageId: string; text: string },
    callback: (uri: string) => Promise<T>,
    options?: { signal?: AbortSignal },
  ): Promise<T>;
  currentDocumentProjection(editor: TextEditor): Promise<DocumentProjection | null>;
  responseProjection(result: object): DocumentProjection | null;
  notify(method: string, params?: unknown): void;
  onDidChangeState(
    callback: (event: { session: LanguageServerSession; state: string; error?: Error }) => void,
  ): Disposable;
  onNotification(
    callback: (event: { session: LanguageServerSession; method: string; params?: unknown }) => void,
  ): Disposable;
}
export interface FileOperationEntry {
  path: string;
  isDirectory?: boolean;
}
export interface FileOperationPayload {
  paths: string[];
  entries?: FileOperationEntry[];
  signal?: AbortSignal;
}
export interface RenameFileOperationPayload {
  files: Array<{ oldPath: string; newPath: string; isDirectory?: boolean }>;
  /** Tree-view requests reference preparation only when this is true. */
  updateReferences?: boolean;
  signal?: AbortSignal;
}
export interface LanguageServerService {
  /** Metadata-only availability; limit and length count UTF-16 units, not file bytes. */
  getDocumentAvailability(editor: TextEditor): Readonly<{
    available: boolean;
    reason: "closed" | "no-grammar" | "size-limit" | "transport-limit" | null;
    length: number | null;
    limit: number;
  }>;
  /** Invalidates document features when grammar or synchronization eligibility changes. */
  onDidChangeDocumentAvailability(
    callback: (event: {
      editor: TextEditor;
      available: boolean;
      reason: "closed" | "no-grammar" | "size-limit" | "transport-limit" | null;
      length: number | null;
      limit: number;
    }) => void,
  ): Disposable;
  registerAdapter(adapter: LanguageServerAdapter): Disposable;
  /** Shared resolution helpers for work outside a startup attempt. */
  getServerResolver(): ServerResolver;
  adaptersForEditor(editor: TextEditor): LanguageServerAdapter[];
  onDidChangeAdapters(
    callback: (event: {
      adapter: LanguageServerAdapter;
      registered: boolean;
      selectionChanged?: boolean;
    }) => void,
  ): Disposable;
  sessionForEditor(editor: TextEditor): LanguageServerSession | null;
  /** Resolves once the session finished starting; null when absent, failed, or not running. */
  activeSessionForEditor(editor: TextEditor): Promise<LanguageServerSession | null>;
  /** Every running session serving that editor, in adapter registration order. */
  activeSessionsForEditor(
    editor: TextEditor,
    options?: { adapterId?: string; signal?: AbortSignal },
  ): Promise<LanguageServerSession[]>;
  /** Routes through the selected adapter after document synchronization; rejects stale source generations. */
  requestForDocument<T = unknown>(
    editor: TextEditor,
    options: {
      adapterId?: string;
      method: string;
      params?:
        | Record<string, unknown>
        | unknown[]
        | null
        | ((document: Readonly<{ uri: string; version: number; text: string }>) => unknown);
      feature?: LanguageServerFeature;
      signal?: AbortSignal;
      validate?(document: Readonly<{ uri: string; version: number; text: string }>): boolean;
    },
  ): Promise<{
    result: T;
    document: Readonly<{ uri: string; version: number; text: string }>;
    isCurrent(): boolean;
  } | null>;
  /**
   * The first running session that serves `method`, honouring dynamic
   * registrations and the adapter's feature switches. Prefer this over
   * `sessionForEditor` whenever more than one server can serve a grammar.
   */
  activeSessionForFeature(
    editor: TextEditor,
    method: string,
    feature?: LanguageServerFeature,
  ): Promise<LanguageServerSession | null>;
  getSessions(): LanguageServerSession[];
  onDidChangeSession(
    callback: (event: { session: LanguageServerSession; state: string; error?: Error }) => void,
  ): Disposable;
  onDidChangeCapabilities(
    callback: (event: { session: LanguageServerSession }) => void,
  ): Disposable;
  onDidPublishDiagnostics(callback: (event: object) => void): Disposable;
  /** Retains manual scan findings, yielding only to live diagnostics for the same document or cell. */
  createProjectDiagnostics(
    adapterId: string,
    delegate: { setAllMessages(messages: object[], options?: object): void },
  ): {
    getMessages(): object[];
    setAllMessages(
      messages: object[],
      options?: object,
      notebookSnapshots?: ReadonlyMap<string, string>,
    ): void;
    dispose(): void;
  };
  /** Fires when one of an adapter's feature switches changes. */
  onDidChangeFeatures(callback: (event: { adapter: LanguageServerAdapter }) => void): Disposable;
  /** Whether `feature` is switched on for that adapter, in that editor's scope. */
  featureEnabled(
    adapter: LanguageServerAdapter,
    feature: LanguageServerFeature,
    editor?: TextEditor,
  ): boolean;
  onDidLog(
    callback: (event: { session: LanguageServerSession; message: unknown }) => void,
  ): Disposable;
  /**
   * Sends a request through the FIRST session serving that editor, with no
   * capability check. Where several servers can serve a grammar, pick one with
   * `activeSessionForFeature` and call its own `request()` instead — a request
   * carrying an opaque `data` from an earlier reply is only meaningful to the
   * server that produced it.
   */
  request(
    editor: TextEditor,
    method: string,
    params?: unknown,
    options?: RequestOptions,
  ): Promise<any> | undefined;
  /** Resolves with the final replacement, or null when stale, cancelled, or unavailable. */
  restart(session: LanguageServerSession): Promise<LanguageServerSession | null>;
  /** Removes the logical server from routing and waits for every in-flight generation to stop. */
  stop(session: LanguageServerSession): Promise<void>;
  getLog(adapterId: string): string;
  /**
   * Report, once per window, that this adapter could not find its server.
   * Silent when the package's own `notifyWhenMissing` setting is `false`, which
   * is what the notification's Never Ask Again button writes.
   */
  reportMissingServer(adapterId: string, options?: { description?: string }): object | null;
  /** Fetch and install this adapter's server; reports progress and failure itself. */
  installServer(
    adapterId: string,
    options?: { version?: string; signal?: AbortSignal },
  ): Promise<object>;
  /** Install the newest release, or resolve unchanged when already current. */
  updateServer(adapterId: string, options?: { signal?: AbortSignal }): Promise<object>;
  /** Remove only the managed copy; a PATH or bundled server is left alone. */
  uninstallServer(adapterId: string, options?: { signal?: AbortSignal }): Promise<void>;
  managedServer(adapterId: string): ManagedServerInstall | null;
  /** What is happening to that adapter's server right now, or null. */
  serverInstallationStatus(adapterId: string): ServerInstallationStatus;
  onDidChangeServerInstallation(
    fn: (event: { adapterId: string; status: ServerInstallationStatus }) => void,
  ): Disposable;
  applyWorkspaceEdit(
    edit: object,
    label?: string,
    session?: LanguageServerSession,
  ): Promise<boolean>;
  willCreateFiles(payload: FileOperationPayload): Promise<boolean>;
  willRenameFiles(payload: RenameFileOperationPayload): Promise<boolean>;
  willDeleteFiles(payload: FileOperationPayload): Promise<boolean>;
  didCreateFiles(payload: FileOperationPayload): void;
  didRenameFiles(payload: RenameFileOperationPayload): void;
  didDeleteFiles(payload: FileOperationPayload): void;
  /**
   * Opens a notebook for language servers: each capable session receives LSP
   * notebook sync, the cell editors route through every provider, and cell
   * diagnostics land against the notebook path with 1-based cell numbers.
   * Resolves to null for a notebook without a path — open again on first save.
   * The bridge is path-immutable: dispose and reopen on a save-as.
   */
  openNotebookDocument(descriptor: NotebookDocumentDescriptor): NotebookBridge | null;
  readonly supportsNotebookTextSources?: true;
  /**
   * The adapters serving an open notebook, for a consumer deciding whether to
   * stand down. Empty when no bridge is open or its sessions are stopped or
   * failed; coverage returns when a replacement actually opens the notebook.
   */
  adaptersForNotebook(filePath: string): LanguageServerAdapter[];
  /** The `vscode-notebook-cell:` URI for a cell of a notebook. */
  cellUri(notebookPath: string, cellId: string): string;
  parseCellUri(uri: string): { notebookPath: string; cellId: string } | null;
  openNotebook(session: LanguageServerSession, notebook: object, cells?: object[]): void;
  changeNotebook(session: LanguageServerSession, notebook: object, change: object): void;
  saveNotebook(session: LanguageServerSession, notebook: object): void;
  closeNotebook(session: LanguageServerSession, notebook: object, cells?: object[]): void;
}
export interface NotebookCellDescriptor {
  /** Stable unique id; also the cell URI's fragment. */
  id: string;
  kind: "code" | "markup";
  /**
   * The live editors showing this cell, one per split view; the first drives
   * content sync and receives workspace edits. May be absent while a view is
   * still building — pass the cell again through `updateCells` when it lands.
   */
  editors?: TextEditor[];
  /** Single-editor shorthand for `editors`. */
  editor?: TextEditor;
  /** Grammar scope resolving the cell's LSP language id. */
  scopeName?: string;
  /** Fallback text for a cell whose editor has not been built yet. */
  text?: string;
  /** Immutable TextBuffer.getTextSnapshot() fallback; checked by length before materialization. */
  textSource?: Readonly<{ length: number; toString(): string }>;
}
export interface NotebookDocumentDescriptor {
  filePath: string;
  /** Defaults to "jupyter-notebook". */
  notebookType?: string;
  /** The notebook's FULL ordered cell list, markup cells included. */
  cells?: NotebookCellDescriptor[];
  metadata?: object;
  /** Reveals a cell for server-initiated navigation; range is cell-relative. */
  show?(target: { cellId: string; range?: [number, number][]; takeFocus?: boolean }): void;
  /** Materializes a cell editor for a workspace edit, without focusing it. */
  editorForCell?(cellId: string): TextEditor | null;
}
export interface NotebookBridge {
  notebookUri: string;
  uriForCell(cellId: string): string;
  /** Resolves when the initial attach pass has finished. */
  attached: Promise<void>;
  /** Reconcile to a new full ordered cell list after earlier open/update work completes. */
  updateCells(cells: NotebookCellDescriptor[]): Promise<void>;
  /** Ordered after cell synchronization, and forwarded only when the server supports save. */
  didSave(): Promise<void> | void;
  dispose(): void;
}
