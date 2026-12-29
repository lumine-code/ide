const RefreshingProvider = require("./refreshing-provider");
const C = require("../protocol/converters");
const { canExecute } = require("../servers/server-commands");

const CODE_LENS_CAPABILITIES = {
  textDocument: { codeLens: { dynamicRegistration: true } },
  workspace: { codeLens: { refreshSupport: true } },
};

// Serves the code-lens.provider contract from textDocument/codeLens. The
// package that consumes it owns the rendering; this owns the protocol — which
// session answers, how a lens is resolved, and what a click executes.
module.exports = class CodeLensProvider extends RefreshingProvider {
  static capabilities = CODE_LENS_CAPABILITIES;
  constructor(manager) {
    super(manager, CODE_LENS_CAPABILITIES, "codeLens");
    // Only failed refetches reuse lens objects. Their live markers have
    // followed edits since the server supplied the cached ranges.
    this.preserveMarkerOnReuse = true;
    // Only unresolved lenses need their original LSP payload and cache slot.
    this.sources = new WeakMap();
    // What was last served for an editor, so a request that fails transiently
    // leaves the lenses on screen instead of blanking them.
    this.lastResults = new WeakMap();
    this.requests = new WeakMap();
  }
  async codeLenses(editor) {
    if (this.disposed) return null;
    const sourceCurrent = this.captureEditor(editor);
    if (!sourceCurrent()) return null;
    const request = {};
    const epoch = this.epoch;
    this.requests.set(editor, request);
    const isCurrent = () =>
      sourceCurrent() && this.epoch === epoch && this.requests.get(editor) === request;
    const session = await this.manager.activeSessionForFeature(editor, "textDocument/codeLens");
    if (!isCurrent()) return null;
    const uri = session && this.manager.uriForEditor(editor);
    if (!uri) {
      this.lastResults.delete(editor);
      return null;
    }
    const cached = this.lastResults.get(editor);
    if (cached && (cached.session !== session || cached.uri !== uri || cached.epoch !== epoch))
      this.lastResults.delete(editor);
    let lenses;
    try {
      lenses = await session.request("textDocument/codeLens", { textDocument: { uri } });
    } catch {
      // A server reindexing rejects with ContentModified often enough that
      // clearing the row on every failure would read as flicker.
      return isCurrent() ? (this.lastResults.get(editor)?.result.slice() ?? null) : null;
    }
    if (!isCurrent()) return null;
    const canResolve = !!session.capabilityOptions("textDocument/codeLens", editor)
      ?.resolveProvider;
    // Keep the displayed commands live during a refetch. Only a successful
    // replacement retires the previous list and its outstanding resolutions.
    const current = () =>
      sourceCurrent() && this.epoch === epoch && this.lastResults.get(editor)?.request === request;
    // Many rows can name the same command with different arguments. Match
    // its selector once for this synchronous batch and again at execution.
    const commands = lenses?.length > 1 ? new Map() : null;
    const result = [];
    for (const lsp of lenses || []) {
      const lens = this.toCodeLens(lsp, session, current, editor, commands);
      if (!lens) continue;
      if (canResolve && lens.title == null)
        this.sources.set(lens, { lsp, session, current, editor, index: result.length });
      result.push(lens);
    }
    if (!isCurrent()) return null;
    this.lastResults.set(editor, { session, uri, epoch, request, result });
    return result.slice();
  }
  async resolveCodeLens(lens) {
    const source = this.sources.get(lens);
    if (!source?.current()) return null;
    const cached = this.lastResults.get(source.editor).result[source.index];
    if (cached !== lens) return cached;
    if (source.pending) return source.pending;
    try {
      source.pending = this.resolvePlaceholder(source);
      return await source.pending;
    } finally {
      source.pending = null;
    }
  }
  async resolvePlaceholder({ lsp, session, current, editor, index }) {
    const resolved = await session.request("codeLens/resolve", lsp, { editor });
    if (!current() || !resolved?.command) return null;
    // A server may answer without echoing the range back; the one it was asked
    // about is still the right place for the lens.
    const lens = this.toCodeLens(
      { ...resolved, range: resolved.range || lsp.range },
      session,
      current,
      editor,
    );
    if (!lens || !current()) return null;
    // A transient failure must replay the visible label, not a placeholder.
    // Published arrays are snapshots, so update only the private fallback.
    this.lastResults.get(editor).result[index] = lens;
    return lens;
  }
  toCodeLens(lsp, session, current, editor, commands) {
    if (!lsp?.range) return null;
    const lens = { range: C.rangeFromLsp(lsp.range) };
    const { command } = lsp;
    if (command) {
      if (command.command) {
        let allowed = commands?.get(command.command);
        if (allowed == null) {
          allowed = canExecute(session, command.command, editor);
          commands?.set(command.command, allowed);
        }
        if (!allowed) return null;
      }
      lens.title = command.title ?? "";
      // A lens whose command names nothing is a label the server wants shown,
      // not something to run.
      if (command.command)
        lens.execute = () =>
          current() && canExecute(session, command.command, editor)
            ? session.request(
                "workspace/executeCommand",
                {
                  command: command.command,
                  arguments: command.arguments,
                },
                { editor },
              )
            : Promise.resolve(null);
    }
    return lens;
  }
  invalidateEditor(editor) {
    this.lastResults.delete(editor);
    this.requests.delete(editor);
  }
  dispose() {
    super.dispose();
    this.sources = new WeakMap();
    this.lastResults = new WeakMap();
    this.requests = new WeakMap();
  }
};
