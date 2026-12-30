// Only the server adapter can certify that a member list has complete
// insertion data and that a smaller set is equivalent to another RPC.
// Validate the transport shape independently on both sides of that hook.
const MAX_MEMBERS = 256;

function plainNames(items, original) {
  if (!Array.isArray(items) || !items.length || items.length > MAX_MEMBERS) return null;
  const names = new Map();
  for (const item of items) {
    if (
      typeof item?.label !== "string" ||
      !item.label ||
      names.has(item.label) ||
      item.command ||
      item.textEdit ||
      item.insertText != null ||
      item.insertTextFormat != null ||
      item.textEditText != null ||
      item.insertTextMode != null ||
      item.labelDetails ||
      item.additionalTextEdits?.length ||
      item.commitCharacters?.length ||
      (item.filterText != null && item.filterText !== item.label) ||
      (original && (!original.has(item.label) || original.get(item.label) !== item.kind))
    )
      return null;
    names.set(item.label, item.kind);
  }
  return names;
}

module.exports = function prepareMembers(suggestions, session, uri, position, prefix) {
  const adapter = session.adapter;
  if (!adapter?.prepareMemberCompletions || suggestions.length > MAX_MEMBERS) return null;
  const items = suggestions.map((suggestion) => suggestion._lspItem);
  const names = plainNames(items);
  if (!names) return null;
  let policy;
  try {
    policy = adapter.prepareMemberCompletions(items, { session, uri, position, prefix });
  } catch {
    // A failed optimization must leave the normal server response usable.
    return null;
  }
  if (policy?.detailsAreInformational !== true) return null;
  for (const suggestion of suggestions) suggestion.detailsAreInformational = true;
  // Only an empty prefix gives us the complete set at the dot. Never
  // narrow the result of a previous narrow operation.
  if (prefix || typeof policy.refine !== "function") return { refine: null };
  // Keep the seed, its previews and its authoritative refinements in the
  // same family without retaining a response through any selected row.
  const sources = new WeakMap();
  for (const suggestion of suggestions) sources.set(suggestion, null);
  return {
    sources,
    rememberDetails(source, detailed) {
      if (sources.has(source) && plainNames([detailed._lspItem], names))
        sources.set(detailed, sources.get(source));
    },
    refine(nextPrefix) {
      const refined = policy.refine(nextPrefix);
      return plainNames(refined, names) ? refined : null;
    },
  };
};
