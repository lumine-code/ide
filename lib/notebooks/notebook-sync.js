const { matchesLspGlob } = require("../protocol/lsp-glob");

// Whether these sync options cover a notebook of this type with any of these
// cell languages. Handles both published shapes: ruff's cells-only selector
// and basedpyright's notebook-plus-cells selector.
function notebookFilterMatches(filter, { notebookType, filePath }) {
  if (typeof filter === "string") return filter === "*" || filter === notebookType;
  if (!filter || typeof filter !== "object" || Array.isArray(filter)) return false;
  if (filter.notebookType && filter.notebookType !== "*" && filter.notebookType !== notebookType)
    return false;
  if (filter.scheme && filter.scheme !== "*" && filter.scheme !== "file") return false;
  return !filter.pattern || matchesLspGlob(filePath, filter.pattern);
}

function matchingNotebookSelectors(syncOptions, context) {
  const selectors = syncOptions?.notebookSelector;
  if (!Array.isArray(selectors) || !selectors.length) return [];
  // A malformed entry must neither abort synchronization nor silently select
  // all cells alongside a valid, more restrictive selector.
  return selectors.filter((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
    if (entry.cells !== undefined && !Array.isArray(entry.cells)) return false;
    if (entry.notebook === undefined) return entry.cells !== undefined;
    return notebookFilterMatches(entry.notebook, context);
  });
}

function notebookSyncMatches(syncOptions, context) {
  const entries = matchingNotebookSelectors(syncOptions, context);
  return entries.some(
    (entry) =>
      entry.cells === undefined ||
      entry.cells.some(
        (cell) => cell?.language === "*" || context.cellLanguageIds.includes(cell?.language),
      ),
  );
}

// The languages a selector accepts, or null for "every cell of the notebook".
function selectorLanguages(syncOptions, context) {
  const entries = matchingNotebookSelectors(syncOptions, context);
  const languages = new Set();
  for (const entry of entries) {
    if (entry.cells === undefined) return null;
    for (const cell of entry.cells || []) {
      if (cell?.language === "*") return null;
      if (cell?.language) languages.add(cell.language);
    }
  }
  return languages;
}

// One contiguous splice covering the difference between two id orders, plus
// which ids entered and left. A type flip falls out naturally: the id leaves
// one projection and enters the other.
function diffCellOrder(previousIds, nextIds) {
  let start = 0;
  const shortest = Math.min(previousIds.length, nextIds.length);
  while (start < shortest && previousIds[start] === nextIds[start]) start++;
  let previousEnd = previousIds.length;
  let nextEnd = nextIds.length;
  while (
    previousEnd > start &&
    nextEnd > start &&
    previousIds[previousEnd - 1] === nextIds[nextEnd - 1]
  ) {
    previousEnd--;
    nextEnd--;
  }
  const changed = previousEnd > start || nextEnd > start;
  // Mounting and retiring editors usually keeps the entire wire order.
  // Only allocate membership indexes when some part of it changed.
  const previousSet = changed && new Set(previousIds);
  const nextSet = changed && new Set(nextIds);
  return {
    changed,
    splice: { start, deleteCount: previousEnd - start, ids: nextIds.slice(start, nextEnd) },
    added: changed ? nextIds.filter((id) => !previousSet.has(id)) : [],
    removed: changed ? previousIds.filter((id) => !nextSet.has(id)) : [],
  };
}

module.exports = { notebookSyncMatches, selectorLanguages, diffCellOrder };
