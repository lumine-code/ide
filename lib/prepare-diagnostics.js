const { setImmediate, clearImmediate } = require("node:timers");
const cloneDiagnostic = require("./clone-diagnostic");
const { DOCUMENT_LIMIT, DiagnosticSelection } = require("./diagnostic-budget");

const ASYNC_THRESHOLD = 128;
const SLICE_MS = 4;

class Collector {
  constructor(reports) {
    this.reports = reports;
    this.reportIndex = 0;
    this.itemIndex = 0;
    this.diagnostics = [];
    this.seen = reports.filter(({ items }) => items.length).length > 1 ? new Map() : null;
    this.omittedCount = reports.reduce((sum, report) => sum + (report.omittedCount ?? 0), 0);
    const size = reports.reduce((sum, report) => sum + report.items.length, 0);
    this.selection = size > DOCUMENT_LIMIT ? new DiagnosticSelection(DOCUMENT_LIMIT) : null;
  }

  step() {
    while (this.reportIndex < this.reports.length) {
      const items = this.reports[this.reportIndex].items;
      if (this.itemIndex >= items.length) {
        this.reportIndex++;
        this.itemIndex = 0;
        continue;
      }
      const item = items[this.itemIndex++];
      if (this.seen) {
        const key = JSON.stringify(item);
        const provider = this.seen.get(key);
        // Preserve duplicates inside a provider, but not between providers.
        if (provider !== undefined && provider !== this.reportIndex) return true;
        if (provider === undefined) this.seen.set(key, this.reportIndex);
      }
      if (this.selection) this.selection.add(item);
      // Repeated references must also have independent adapter-owned data.
      else this.diagnostics.push(cloneDiagnostic(item));
      return true;
    }
    if (this.selection) {
      const { selection } = this;
      const items = selection.finish();
      this.omittedCount += selection.count - items.length;
      this.selection = null;
      this.seen = null;
      this.reports = [{ items }];
      this.reportIndex = this.itemIndex = 0;
      return true;
    }
    return false;
  }

  result() {
    return { diagnostics: this.diagnostics, omittedCount: this.omittedCount };
  }
}

function collect(reports) {
  const collector = new Collector(reports);
  while (collector.step());
  return collector.result();
}

// Yield between diagnostics, including before the first slice. One diagnostic
// remains atomic: native structured cloning cannot be interrupted mid-item.
function prepare(
  reports,
  {
    signal,
    isCurrent = () => true,
    budgetMs = SLICE_MS,
    now = () => performance.now(),
    schedule = setImmediate,
    cancel = clearImmediate,
  } = {},
) {
  const collector = new Collector(
    reports.map(({ items, omittedCount }) => ({ items: items.slice(), omittedCount })),
  );
  return new Promise((resolve, reject) => {
    let timer,
      finished = false;
    const finish = (value, failed = false) => {
      if (finished) return;
      finished = true;
      if (timer !== undefined) cancel(timer);
      signal?.removeEventListener("abort", abort);
      if (failed) reject(value);
      else resolve(value);
    };
    const abort = () => finish(null);
    const step = () => {
      timer = undefined;
      try {
        if (signal?.aborted || !isCurrent()) return finish(null);
        const deadline = now() + budgetMs;
        do {
          if (!collector.step()) return finish(collector.result());
          if (signal?.aborted || !isCurrent()) return finish(null);
        } while (now() < deadline);
        timer = schedule(step);
      } catch (error) {
        finish(error, true);
      }
    };
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    else {
      try {
        timer = schedule(step);
      } catch (error) {
        finish(error, true);
      }
    }
  });
}

module.exports = { ASYNC_THRESHOLD, SLICE_MS, collect, prepare };
