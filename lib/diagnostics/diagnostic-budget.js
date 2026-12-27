const DOCUMENT_LIMIT = 256;
const WORKSPACE_LIMIT = 4096;

// Match the linter's default of error when severity is missing. Among equally
// severe entries, keep the earliest ones and publish in the original order.
function severityRank(item) {
  switch (item?.severity) {
    case 2:
      return 1;
    case 3:
      return 2;
    case 4:
      return 3;
    default:
      return 0;
  }
}

class DiagnosticSelection {
  constructor(limit) {
    this.limit = limit;
    this.buckets = [[], [], [], []];
    this.count = 0;
  }

  add(item) {
    const bucket = this.buckets[severityRank(item)];
    if (bucket.length < this.limit) bucket.push({ item, index: this.count });
    this.count++;
  }

  get filledWithErrors() {
    return this.buckets[0].length === this.limit;
  }

  finish() {
    const kept = [];
    for (const bucket of this.buckets)
      for (const candidate of bucket) {
        if (kept.length === this.limit) break;
        kept.push(candidate);
      }
    return kept.sort((left, right) => left.index - right.index).map(({ item }) => item);
  }
}

function retainDiagnosticReport(items, limit) {
  if (!Array.isArray(items)) return { items: [], omittedCount: 0 };
  if (items.length <= limit) return { items: items.slice(), omittedCount: 0 };
  const selection = new DiagnosticSelection(limit);
  for (let index = 0; index < items.length && !selection.filledWithErrors; index++)
    selection.add(items[index]);
  return { items: selection.finish(), omittedCount: items.length - limit };
}

module.exports = { DOCUMENT_LIMIT, WORKSPACE_LIMIT, DiagnosticSelection, retainDiagnosticReport };
