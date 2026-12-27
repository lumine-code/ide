const RefreshingProvider = require("./refreshing-provider");

// Keep server-controlled arrays bounded when spreading into a native call.
const MAX_SPLICE_ARGUMENTS = 1024;

// The LSP 3.17 standard names, advertised so a server knows which of its own
// classifications this client understands. What each name means visually is the
// consumer's business, not this file's.
const STANDARD_TOKEN_TYPES = [
  "namespace",
  "type",
  "class",
  "enum",
  "interface",
  "struct",
  "typeParameter",
  "parameter",
  "variable",
  "property",
  "enumMember",
  "event",
  "function",
  "method",
  "macro",
  "keyword",
  "modifier",
  "comment",
  "string",
  "number",
  "regexp",
  "operator",
  "decorator",
];
const STANDARD_TOKEN_MODIFIERS = [
  "declaration",
  "definition",
  "readonly",
  "static",
  "deprecated",
  "abstract",
  "async",
  "modification",
  "documentation",
  "defaultLibrary",
];

const SEMANTIC_TOKENS_CAPABILITIES = {
  textDocument: {
    semanticTokens: {
      dynamicRegistration: true,
      requests: { full: { delta: true }, range: true },
      tokenTypes: STANDARD_TOKEN_TYPES,
      tokenModifiers: STANDARD_TOKEN_MODIFIERS,
      formats: ["relative"],
      augmentsSyntaxTokens: true,
      overlappingTokenSupport: false,
      multilineTokenSupport: false,
    },
  },
  workspace: { semanticTokens: { refreshSupport: true } },
};

// Serves the semantic-tokens.provider contract from textDocument/semanticTokens.
// The package that consumes it owns the rendering and the budgets; this owns
// the protocol — which session answers, whether a delta may be asked for, and
// the legend that turns packed indices into names.
module.exports = class SemanticTokensProvider extends RefreshingProvider {
  static capabilities = SEMANTIC_TOKENS_CAPABILITIES;
  constructor(manager) {
    super(manager, SEMANTIC_TOKENS_CAPABILITIES, "semanticTokens");
    // The packed result a delta would be computed against, per editor. Held
    // weakly: an entry is only worth what its editor is, and both go together.
    this.caches = new WeakMap();
    // A refresh or range request can overtake a pending full request. Only the
    // newest request for an editor may publish a whole-document delta base.
    this.requestGenerations = new WeakMap();
  }
  async semanticTokens(editor, { signal, preferRange } = {}) {
    if (this.disposed || signal?.aborted) return null;
    const current = this.captureEditor(editor);
    if (!current()) return null;
    const epoch = this.epoch;
    const generation = this.beginRequest(editor);
    const context = await this.contextFor(editor, signal);
    if (!context || signal?.aborted || !current() || epoch !== this.epoch) return null;
    const { session, options, uri } = context;
    if (!options.full || (preferRange && options.range)) return null;
    const cached = this.caches.get(editor);
    const reusable =
      cached?.epoch === epoch && cached.session === session && cached.uri === uri ? cached : null;
    const textDocument = { uri };
    let result;
    // Not caught: a request that fails transiently — a server reindexing —
    // rejects, and the contract reads that as "leave what is on screen alone".
    if (reusable?.resultId && options.full?.delta) {
      result = await session.request(
        "textDocument/semanticTokens/full/delta",
        { textDocument, previousResultId: reusable.resultId },
        { signal },
      );
    } else {
      result = await session.request(
        "textDocument/semanticTokens/full",
        { textDocument },
        { signal },
      );
    }
    if (signal?.aborted || !current() || epoch !== this.epoch) return null;
    const data = result?.edits ? this.applyEdits(reusable?.data, result.edits) : result?.data || [];
    if (generation === this.requestGenerations.get(editor)) {
      this.caches.set(editor, {
        session,
        uri,
        data,
        resultId: result?.resultId || null,
        epoch,
      });
    }
    return this.mapTokens(this.decode(data, options.legend), session.responseProjection?.(result));
  }
  async semanticTokensInRange(editor, [startRow, endRow], { signal } = {}) {
    if (this.disposed || signal?.aborted) return null;
    const current = this.captureEditor(editor);
    if (!current()) return null;
    const epoch = this.epoch;
    this.beginRequest(editor);
    // Asking for a range means the whole document was too much to render, so
    // neither a stored result nor an outstanding full request may restore a
    // delta base.
    this.caches.delete(editor);
    const context = await this.contextFor(editor, signal);
    if (!context || signal?.aborted || !current() || epoch !== this.epoch) return null;
    const { session, options, uri } = context;
    if (!options.range) return null;
    const eof =
      editor.getEndBufferPosition?.() ??
      editor.getEofBufferPosition?.() ??
      editor.getBuffer?.()?.getEndPosition?.();
    const start =
      eof && startRow > eof.row
        ? { line: eof.row, character: eof.column }
        : { line: startRow, character: 0 };
    const end =
      eof && endRow + 1 > eof.row
        ? { line: eof.row, character: eof.column }
        : { line: endRow + 1, character: 0 };
    const result = await session.request(
      "textDocument/semanticTokens/range",
      { textDocument: { uri }, range: { start, end } },
      { signal },
    );
    if (signal?.aborted || !current() || epoch !== this.epoch) return null;
    return this.mapTokens(
      this.decode(result?.data || [], options.legend),
      session.responseProjection?.(result),
    );
  }
  mapTokens(tokens, projection) {
    if (!projection) return tokens;
    if (!projection.isCurrent()) return [];
    return tokens.flatMap((token) => {
      const mapped = projection.fromServerRange([
        [token.row, token.column],
        [token.row, token.column + token.length],
      ]);
      if (!mapped || projection.ownsRange?.(mapped) === false) return [];
      return [
        {
          ...token,
          row: mapped.start.row,
          column: mapped.start.column,
          length: mapped.end.column - mapped.start.column,
        },
      ];
    });
  }
  invalidateEditor(editor) {
    this.caches.delete(editor);
    this.requestGenerations.set(editor, (this.requestGenerations.get(editor) || 0) + 1);
  }
  dispose() {
    super.dispose();
    this.caches = new WeakMap();
    this.requestGenerations = new WeakMap();
  }
  beginRequest(editor) {
    const generation = (this.requestGenerations.get(editor) || 0) + 1;
    this.requestGenerations.set(editor, generation);
    return generation;
  }
  // The session that classifies this editor, with the options it registered.
  // Without a legend nothing can be named, so there is nothing to serve.
  async contextFor(editor, signal) {
    const session = await this.manager.activeSessionForFeature(
      editor,
      "textDocument/semanticTokens",
      undefined,
      { signal },
    );
    if (!session) return null;
    const uri = this.manager.uriForEditor(editor);
    if (!uri) return null;
    const options = session.capabilityOptions("textDocument/semanticTokens", editor);
    if (!options?.legend) return null;
    return { session, options, uri };
  }
  // Decodes the packed relative uint array
  // (deltaLine/deltaStart/length/type/modifiers) into absolute positions, and
  // resolves the legend indices to the names the contract carries.
  decode(data, legend) {
    const types = legend?.tokenTypes || [];
    const modifiers = legend?.tokenModifiers || [];
    const tokens = new Array(Math.floor(data.length / 5));
    let row = 0;
    let column = 0;
    for (let i = 0; i + 4 < data.length; i += 5) {
      if (data[i] > 0) {
        row += data[i];
        column = data[i + 1];
      } else {
        column += data[i + 1];
      }
      const bits = data[i + 4];
      const names = [];
      if (bits) {
        for (let bit = 0; bit < modifiers.length; bit++)
          if (bits & (1 << bit)) names.push(modifiers[bit]);
      }
      tokens[i / 5] = {
        row,
        column,
        length: data[i + 2],
        type: types[data[i + 3]] ?? null,
        modifiers: names,
      };
    }
    return tokens;
  }
  // All edits address the same original array. Walk it once, even when the
  // server sends many small edits at distant offsets.
  applyEdits(data, edits) {
    if (!edits.length) return data || [];
    const source = data || [];
    // A single short replacement needs just one immutable native copy.
    // Large insertions and multiple edits use the bounded-argument pass below.
    if (edits.length === 1 && Array.isArray(source)) {
      const { start, deleteCount } = edits[0];
      const inserted = edits[0].data ?? [];
      if (inserted.length <= MAX_SPLICE_ARGUMENTS)
        return source.toSpliced(start, deleteCount, ...inserted);
    }
    const next = [];
    let offset = source.length;
    for (const edit of [...edits].sort((a, b) => b.start - a.start)) {
      const end = edit.start + edit.deleteCount;
      while (offset > end) next.push(source[--offset]);
      for (let index = (edit.data?.length ?? 0) - 1; index >= 0; index--)
        next.push(edit.data[index]);
      offset = Math.min(offset, edit.start);
    }
    while (offset > 0) next.push(source[--offset]);
    return next.reverse();
  }
};
