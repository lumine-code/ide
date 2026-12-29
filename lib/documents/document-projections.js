const { Point, Range } = require("lumine");
const C = require("../protocol/converters");

const position = (value) => Point.fromObject([value.line, value.character]);
const range = (value) => Range.fromObject(C.rangeFromLsp(value));
const lspPoint = (value) => value && C.pointToPosition(Point.fromObject(value));
const lspRange = (value) => value && C.rangeToLsp(Range.fromObject(value));

class ExcludedPositionError extends Error {
  constructor() {
    super("Language server request is outside projected source");
    this.code = "PROJECTION_POSITION_EXCLUDED";
  }
}

class StaleProjectionError extends Error {
  constructor() {
    super("Language server projection is stale");
    this.code = "PROJECTION_STALE";
  }
}

function toServerRange(projection, value) {
  const original = range(value);
  if (original.isEmpty() && !projection.ownsPosition(original.start))
    throw new ExcludedPositionError();
  const mapped = lspRange(projection.toServerRange(original));
  if (!mapped) throw new ExcludedPositionError();
  return mapped;
}

function toServerParams(projection, params) {
  if (!projection) return params;
  if (!projection.isCurrent()) throw new StaleProjectionError();
  const next = { ...params };
  if (params.position) {
    const original = position(params.position);
    if (!projection.ownsPosition(original)) throw new ExcludedPositionError();
    next.position = lspPoint(projection.toServerPosition(original));
    if (!next.position) throw new ExcludedPositionError();
  }
  if (params.range) next.range = toServerRange(projection, params.range);
  if (params.ranges) next.ranges = params.ranges.map((value) => toServerRange(projection, value));
  if (params.positions) {
    next.positions = params.positions.map((value) => {
      const original = position(value);
      if (!projection.ownsPosition(original)) throw new ExcludedPositionError();
      const mapped = lspPoint(projection.toServerPosition(original));
      if (!mapped) throw new ExcludedPositionError();
      return mapped;
    });
  }
  if (params.context?.diagnostics) {
    next.context = {
      ...params.context,
      diagnostics: params.context.diagnostics.flatMap((item) => {
        const mapped = lspRange(projection.toServerRange(range(item.range)));
        return mapped ? [{ ...item, range: mapped }] : [];
      }),
    };
  }
  return next;
}

function fromServerRange(projection, value, { requireOwned = true } = {}) {
  if (!projection) return value;
  const mapped = projection.fromServerRange(range(value));
  if (!mapped || (requireOwned && projection.ownsRange?.(mapped) === false)) return null;
  return lspRange(mapped);
}

function mapDiagnostics(projection, diagnostics) {
  if (!projection) return diagnostics;
  if (!projection.isCurrent()) return [];
  return diagnostics.flatMap((item) => {
    const mapped = fromServerRange(projection, item.range);
    return mapped ? [{ ...item, range: mapped }] : [];
  });
}

// Read-only geometry may span a hidden body, as a symbol's enclosing range
// does. Selection anchors and token/diagnostic spans must belong to the projected language.
function mapReadResult(value, projectionForUri, uri, remember, deferChildren = false) {
  if (value == null || typeof value !== "object") return value;
  if (Array.isArray(value))
    return value
      .map((item) => mapReadResult(item, projectionForUri, uri, remember))
      .filter((item) => item != null);
  const targetUri = value.uri || value.targetUri || uri;
  const projection = projectionForUri(targetUri);
  const next = { ...value };
  for (const key of Object.keys(next)) {
    if (deferChildren && key === "children") continue;
    const item = next[key];
    if (["data", "arguments", "edit", "edits", "textEdit", "additionalTextEdits"].includes(key))
      continue;
    if (key === "position" && item?.line != null) {
      const mapped = projection ? projection.fromServerPosition(position(item)) : position(item);
      if (!mapped || projection?.ownsPosition(mapped) === false) return null;
      next[key] = lspPoint(mapped);
    } else if (
      [
        "range",
        "selectionRange",
        "targetRange",
        "targetSelectionRange",
        "originSelectionRange",
      ].includes(key) &&
      item?.start
    ) {
      const owner = key === "originSelectionRange" ? projectionForUri(uri) : projection;
      const mapped = fromServerRange(owner, item, {
        requireOwned: !["range", "targetRange"].includes(key),
      });
      if (!mapped) return null;
      next[key] = mapped;
    } else if (key === "fromRanges" && Array.isArray(item)) {
      next[key] = item.map((entry) => fromServerRange(projection, entry)).filter(Boolean);
    } else if (item && typeof item === "object") {
      next[key] = mapReadResult(item, projectionForUri, targetUri, remember);
    }
  }
  remember?.(next, value, projection);
  return next;
}

// A projected outline has to be mapped before the symbol provider sees it.
// Walk the hierarchy in bounded slices, dropping the entire subtree when
// its selection anchor is outside the projected language.
async function mapDocumentSymbols(items, projectionForUri, uri, remember, checkCurrent) {
  const output = [];
  const stack = [{ items, output, uri, index: 0 }];
  let checked = 0;
  let started = performance.now();
  while (stack.length) {
    const frame = stack.at(-1);
    if (frame.index === frame.items.length) {
      stack.pop();
      continue;
    }
    if (++checked % 64 === 0 && performance.now() - started >= 4) {
      await new Promise((resolve) => setImmediate(resolve));
      checkCurrent();
      started = performance.now();
    }
    const item = frame.items[frame.index++];
    const mapped = mapReadResult(item, projectionForUri, frame.uri, remember, true);
    if (mapped == null) continue;
    frame.output.push(mapped);
    if (Array.isArray(mapped.children)) {
      const children = mapped.children;
      mapped.children = [];
      if (children.length)
        stack.push({
          items: children,
          output: mapped.children,
          uri: mapped.uri || mapped.targetUri || frame.uri,
          index: 0,
        });
    }
  }
  checkCurrent();
  return output;
}

function emptyResult(method) {
  if (method.includes("semanticTokens")) return { data: [] };
  if (
    ["textDocument/hover", "textDocument/signatureHelp", "textDocument/prepareRename"].includes(
      method,
    )
  )
    return null;
  return [];
}

function usesOriginalText(projection) {
  return (
    projection?.isIdentity === true &&
    typeof projection.source === "string" &&
    typeof projection.text === "string" &&
    projection.source === projection.text
  );
}

module.exports = {
  ExcludedPositionError,
  StaleProjectionError,
  toServerParams,
  fromServerRange,
  mapDiagnostics,
  mapReadResult,
  mapDocumentSymbols,
  emptyResult,
  usesOriginalText,
};
