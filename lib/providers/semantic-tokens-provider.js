const RefreshingProvider = require("./refreshing-provider");
const { setImmediate: yieldTurn } = require("node:timers/promises");

// Keep server-controlled arrays bounded when spreading into a native call.
const MAX_SPLICE_ARGUMENTS = 1024;
const RECORD_WIDTH = 5;
const CHECK_RECORDS = 256;
const MAX_RECORDS_PER_TURN = 8192;
const DECODE_SLICE_MS = 3;

function checkProjection(projection) {
  if (projection && !projection.isCurrent()) {
    const { StaleProjectionError } = require("../documents/document-projections");
    throw new StaleProjectionError();
  }
}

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
    // Drop this request's base on a bad delta. A rejection preserves the
    // current paint, and the next request can recover with a full result.
    let data;
    try {
      data = result?.edits ? this.applyEdits(reusable?.data, result.edits) : result?.data || [];
    } catch (error) {
      if (this.caches.get(editor) === reusable) this.caches.delete(editor);
      throw error;
    }
    const tokens = await this.decode(
      data,
      options.legend,
      session.responseProjection?.(result),
      () => !signal?.aborted && current() && epoch === this.epoch,
    );
    if (!tokens || signal?.aborted || !current() || epoch !== this.epoch) return null;
    if (generation === this.requestGenerations.get(editor)) {
      if (result?.resultId && options.full?.delta)
        this.caches.set(editor, { session, uri, data, resultId: result.resultId, epoch });
      else this.caches.delete(editor);
    }
    return tokens;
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
    return this.decode(
      result?.data || [],
      options.legend,
      session.responseProjection?.(result),
      () => !signal?.aborted && current() && epoch === this.epoch,
    );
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
  decode(data, legend, projection, current) {
    checkProjection(projection);
    const types = legend?.tokenTypes || [];
    const modifiers = legend?.tokenModifiers || [];
    const total = Math.floor(data.length / RECORD_WIDTH);
    const tokens = new Array(total);
    let row = 0;
    let column = 0;
    let count = 0;
    let offset = 0;
    const readThrough = (end) => {
      for (; offset < end; offset++) {
        const i = offset * RECORD_WIDTH;
        if (data[i] > 0) {
          row += data[i];
          column = data[i + 1];
        } else {
          column += data[i + 1];
        }
        // Even an excluded token advances the relative wire position. Map
        // before allocating a token so each visible record is built only once.
        let startRow = row;
        let startColumn = column;
        let length = data[i + 2];
        if (projection) {
          const mapped = projection.fromServerRange([
            [row, column],
            [row, column + length],
          ]);
          if (!mapped || projection.ownsRange?.(mapped) === false) continue;
          startRow = mapped.start.row;
          startColumn = mapped.start.column;
          length = mapped.end.column - startColumn;
        }
        let bits = data[i + 4];
        const names = [];
        // Stop after the last set bit. Shifting a mask by 32 would wrap back
        // to bit zero for servers with a long modifier legend.
        for (let bit = 0; bits && bit < modifiers.length; bit++) {
          if (bits & 1) names.push(modifiers[bit]);
          bits >>>= 1;
        }
        tokens[count++] = {
          row: startRow,
          column: startColumn,
          length,
          type: types[data[i + 3]] ?? null,
          modifiers: names,
        };
      }
    };
    if (current && total > CHECK_RECORDS) return readInTurns();
    readThrough(total);
    tokens.length = count;
    return tokens;

    // Keep a single wire cursor across turns. Hidden tokens advance it too.
    // Neither a partial array nor its delta base may escape on cancellation.
    async function readInTurns() {
      while (offset < total) {
        const stop = Math.min(total, offset + MAX_RECORDS_PER_TURN);
        const deadline = performance.now() + DECODE_SLICE_MS;
        do {
          readThrough(Math.min(stop, offset + CHECK_RECORDS));
        } while (offset < stop && performance.now() < deadline);
        if (offset < total) await yieldTurn();
        if (!current()) return null;
        checkProjection(projection);
      }
      tokens.length = count;
      return tokens;
    }
  }
  // All edits address the same original array. Walk it once, even when the
  // server sends many small edits at distant offsets.
  applyEdits(data, edits) {
    if (!edits.length) return data || [];
    const source = data || [];
    const ordered = edits.length === 1 ? edits : edits.toSorted((a, b) => b.start - a.start);
    let length = source.length;
    let limit = source.length;
    for (const { start, deleteCount, data: replacement } of ordered) {
      if (
        !Number.isSafeInteger(start) ||
        start < 0 ||
        !Number.isSafeInteger(deleteCount) ||
        deleteCount < 0 ||
        start + deleteCount > limit
      )
        throw new RangeError("Invalid semantic token delta");
      length += (replacement?.length ?? 0) - deleteCount;
      limit = start;
    }
    // A single short replacement needs just one immutable native copy.
    // Large insertions and multiple edits use the bounded-argument pass below.
    if (edits.length === 1 && Array.isArray(source)) {
      const { start, deleteCount } = edits[0];
      const inserted = edits[0].data ?? [];
      if (inserted.length <= MAX_SPLICE_ARGUMENTS)
        return source.toSpliced(start, deleteCount, ...inserted);
    }
    const next = new Array(length);
    let offset = source.length;
    for (const edit of ordered) {
      const end = edit.start + edit.deleteCount;
      while (offset > end) next[--length] = source[--offset];
      for (let index = (edit.data?.length ?? 0) - 1; index >= 0; index--)
        next[--length] = edit.data[index];
      offset = edit.start;
    }
    while (offset > 0) next[--length] = source[--offset];
    return next;
  }
};
