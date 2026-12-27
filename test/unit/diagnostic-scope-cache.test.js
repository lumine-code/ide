const { describe, afterEach, it, mock } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const DiagnosticScopeCache = require("../../lib/diagnostics/diagnostic-scope-cache");

describe("closed-file diagnostic scopes", () => {
  let cache;
  const file = (name) => path.resolve("diagnostic-scopes", name);
  const tick = () => new Promise((resolve) => setImmediate(resolve));
  afterEach(() => cache?.dispose());

  it("shares concurrent reads and limits the number of active files", async () => {
    const resolve = new Map();
    const select = mock.fn((filePath) => new Promise((done) => resolve.set(filePath, done)));
    cache = new DiagnosticScopeCache(select, { concurrency: 2 });
    const first = cache.get(file("a.js"));
    assert.equal(cache.get(file("a.js")), first);
    const second = cache.get(file("b.js"));
    const third = cache.get(file("c.py"));
    await tick();
    assert.equal(select.mock.callCount(), 2);
    resolve.get(file("a.js"))({ scopeName: "source.js" });
    assert.equal(await first, "source.js");
    await tick();
    assert.equal(select.mock.callCount(), 3);
    resolve.get(file("b.js"))({ scopeName: "source.js" });
    resolve.get(file("c.py"))({ scopeName: "source.python" });
    await Promise.all([second, third]);
    assert.equal(await cache.get(file("a.js")), "source.js");
    assert.equal(select.mock.callCount(), 3);
  });

  it("evicts the least recently used scope without caching file contents", async () => {
    const result = { scopeName: "source.js" };
    const select = mock.fn(async () => result);
    cache = new DiagnosticScopeCache(select, { limit: 2 });
    await cache.get(file("a.js"));
    await cache.get(file("b.js"));
    await cache.get(file("a.js"));
    await cache.get(file("c.js"));
    await cache.get(file("a.js"));
    assert.equal(select.mock.callCount(), 3);
    await cache.get(file("b.js"));
    assert.equal(select.mock.callCount(), 4);
    assert.equal(cache.cache.size, 2);
  });

  it("invalidates a directory and its pending reads without touching a similarly named sibling", async () => {
    let complete;
    const select = mock.fn((filePath) =>
      filePath === file("dir/pending.js")
        ? new Promise((done) => {
            complete = done;
          })
        : Promise.resolve({ scopeName: "source.js" }),
    );
    cache = new DiagnosticScopeCache(select);
    await cache.get(file("dir/a.js"));
    await cache.get(file("directory/b.js"));
    const pending = cache.get(file("dir/pending.js")).catch((error) => error.name);
    await tick();
    const invalidated = cache.invalidate([file("dir")]);
    assert.equal(invalidated.size, 2);
    assert.equal(await pending, "AbortError");
    const signal = select.mock.calls.at(-1).arguments[1].signal;
    assert.equal(signal.aborted, true);
    complete({ scopeName: "obsolete.scope" });
    await tick();
    assert.equal(cache.cache.has(cache.key(file("dir/pending.js"))), false);
    await cache.get(file("directory/b.js"));
    assert.equal(select.mock.callCount(), 3);
  });

  it("cancels queued work and cannot start another read after disposal", async () => {
    let complete;
    const select = mock.fn(
      () =>
        new Promise((done) => {
          complete = done;
        }),
    );
    cache = new DiagnosticScopeCache(select, { concurrency: 1 });
    const first = cache.get(file("a.js")).catch((error) => error.name);
    const queued = cache.get(file("b.js")).catch((error) => error.name);
    await tick();
    cache.dispose();
    assert.equal(await first, "AbortError");
    assert.equal(await queued, "AbortError");
    complete({ scopeName: "source.js" });
    await tick();
    assert.equal(select.mock.callCount(), 1);
    assert.equal(await cache.get(file("c.js")).catch((error) => error.name), "AbortError");
  });
});
