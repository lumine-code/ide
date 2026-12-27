const { describe, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
const preparation = require("../../lib/diagnostics/prepare-diagnostics");

describe("Cooperative diagnostic preparation", () => {
  let queued, ticks, options;
  beforeEach(() => {
    queued = new Set();
    ticks = 0;
    options = {
      budgetMs: 1,
      now: () => ticks++,
      schedule: (callback) => {
        queued.add(callback);
        return callback;
      },
      cancel: (callback) => queued.delete(callback),
    };
  });
  const next = () => {
    const callback = queued.values().next().value;
    queued.delete(callback);
    callback();
  };
  const drain = () => {
    while (queued.size) next();
  };

  it("processes only a bounded slice before giving another task a turn", async () => {
    let copies = 0;
    const items = Array.from({ length: 5 }, () => ({
      get message() {
        copies++;
        return "x";
      },
    }));
    const pending = preparation.prepare([{ items }], options);
    assert.equal(copies, 0);
    next();
    assert.equal(copies, 1);
    assert.equal(queued.size, 1);
    drain();
    assert.deepEqual(await pending, {
      diagnostics: Array(5).fill({ message: "x" }),
      omittedCount: 0,
    });
  });

  it("cancels a partially cloned report and releases its scheduled continuation", async () => {
    const controller = new AbortController();
    const pending = preparation.prepare([{ items: [{ a: 1 }, { a: 2 }] }], {
      ...options,
      signal: controller.signal,
    });
    next();
    assert.equal(queued.size, 1);
    controller.abort();
    assert.equal(queued.size, 0);
    assert.equal(await pending, null);
  });

  it("checks ownership after every item, including reentrant cloning callbacks", async () => {
    let current = true;
    const item = {
      get message() {
        current = false;
        return "changed owner";
      },
    };
    const pending = preparation.prepare([{ items: [item, { message: "later" }] }], {
      ...options,
      isCurrent: () => current,
    });
    next();
    assert.equal(await pending, null);
    assert.equal(queued.size, 0);
  });

  it("freezes report membership without sharing cloned diagnostics", async () => {
    const item = { data: { value: 1 } };
    const items = [item, item];
    const pending = preparation.prepare([{ items }], options);
    items.length = 0;
    drain();
    const { diagnostics: result } = await pending;
    assert.deepEqual(result, [item, item]);
    result[0].data.value++;
    assert.equal(result[1].data.value, 1);
    assert.equal(item.data.value, 1);
  });

  it("preserves duplicates within a provider across slice boundaries", async () => {
    const a = { message: "a" },
      b = { message: "b" };
    const pending = preparation.prepare([{ items: [a, a] }, { items: [a, b, b] }], options);
    drain();
    assert.deepEqual(await pending, { diagnostics: [a, a, b, b], omittedCount: 0 });
  });

  it("retains even a falsy thrown error as a rejection", async () => {
    const pending = preparation.prepare(
      [
        {
          items: [
            {
              get message() {
                throw null;
              },
            },
          ],
        },
      ],
      options,
    );
    let rejected = false;
    const observed = pending.catch((error) => {
      rejected = true;
      assert.equal(error, null);
    });
    drain();
    await observed;
    assert.equal(rejected, true);
    assert.equal(queued.size, 0);
  });
});
