const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const clone = require("../../lib/diagnostics/clone-diagnostic");

describe("Diagnostic snapshots", () => {
  it("copies protocol values, sparse arrays and optional fields without losing primitive distinctions", () => {
    const input = {
      message: "😀 diagnostic",
      range: { start: { line: 1, character: 2 }, end: { line: 3, character: 4 } },
      data: {
        missing: undefined,
        empty: null,
        negativeZero: -0,
        infinity: Infinity,
        nan: NaN,
        big: 3n,
      },
      related: new Array(3),
    };
    input.related[0] = 1;
    input.related[2] = 3;
    input.related.extra = "metadata";
    const output = clone(input);
    assert.deepEqual(output, structuredClone(input));
    assert.equal(Object.is(output.data.negativeZero, -0), true);
    assert.equal(1 in output.related, false);
    assert.equal(Object.hasOwn(output.data, "missing"), true);
    output.range.start.line = 9;
    assert.equal(input.range.start.line, 1);
  });

  it("retains aliases and cycles within one snapshot while owning separate snapshots independently", () => {
    const shared = { value: 1 };
    const input = { first: shared, second: shared };
    input.self = input;
    shared.owner = input;
    const first = clone(input),
      second = clone(input);
    assert.equal(first.self, first);
    assert.equal(first.first, first.second);
    assert.equal(first.first.owner, first);
    assert.notEqual(first.first, second.first);
    assert.notEqual(first.first, shared);
  });

  it("copies a __proto__ data property without changing the target prototype", () => {
    const input = Object.create(null);
    input.__proto__ = { injected: true };
    const output = clone(input);
    assert.equal(Object.getPrototypeOf(output), Object.prototype);
    assert.equal(Object.hasOwn(output, "__proto__"), true);
    assert.deepEqual(output.__proto__, { injected: true });
    assert.equal(output.injected, undefined);
  });

  it("ignores non-enumerable and symbol properties just like structuredClone", () => {
    const input = { visible: 1, [Symbol("hidden")]: () => {} };
    Object.defineProperty(input, "hidden", { value: () => {} });
    assert.deepEqual(clone(input), { visible: 1 });
  });

  it("defines data properties without invoking inherited setters", () => {
    const key = "diagnosticSnapshotTestField";
    const previous = Object.getOwnPropertyDescriptor(Object.prototype, key);
    let writes = 0;
    Object.defineProperty(Object.prototype, key, {
      configurable: true,
      set() {
        writes++;
      },
    });
    try {
      const input = JSON.parse('{"diagnosticSnapshotTestField":{"value":1}}');
      const output = clone(input);
      assert.equal(Object.hasOwn(output, key), true);
      assert.deepEqual(output[key], { value: 1 });
      assert.equal(writes, 0);
    } finally {
      if (previous) Object.defineProperty(Object.prototype, key, previous);
      else delete Object.prototype[key];
    }
  });

  it("evaluates accessors exactly once when falling back to native cloning", () => {
    let reads = 0;
    const input = {
      first: { plain: true },
      get data() {
        reads++;
        return { value: "from getter" };
      },
    };
    assert.deepEqual(clone(input), { first: { plain: true }, data: { value: "from getter" } });
    assert.equal(reads, 1);
  });

  it("preserves non-protocol values through the native clone", () => {
    const bytes = new Uint8Array([1, 2, 3]);
    const input = {
      date: new Date(1234),
      regexp: /value/gi,
      map: new Map([["key", { value: 1 }]]),
      set: new Set([1, 2]),
      bytes,
    };
    input.regexp.lastIndex = 4;
    const output = clone(input);
    assert.equal(output.date.getTime(), 1234);
    assert.equal(output.regexp.source, "value");
    assert.equal(output.regexp.flags, "gi");
    assert.equal(output.regexp.lastIndex, 0);
    assert.deepEqual(output.map.get("key"), { value: 1 });
    assert.deepEqual([...output.set], [1, 2]);
    output.bytes[0] = 9;
    assert.equal(bytes[0], 1);
  });

  it("preserves native failures for unsupported values without inspecting proxy traps", () => {
    let traps = 0;
    const proxy = new Proxy(
      {},
      {
        ownKeys() {
          traps++;
          return [];
        },
      },
    );
    for (const value of [() => {}, Symbol("value"), { data: new WeakMap() }, proxy]) {
      let error;
      try {
        clone(value);
      } catch (failure) {
        error = failure;
      }
      assert.equal(error?.name, "DataCloneError");
    }
    assert.equal(traps, 0);
  });

  it("copies deeply nested diagnostic data without recursive traversal", () => {
    const input = {};
    let tail = input;
    for (let index = 0; index < 5000; index++) tail = tail.child = {};
    tail.value = "leaf";
    let output = clone(input);
    for (let index = 0; index < 5000; index++) output = output.child;
    assert.equal(output.value, "leaf");
  });
});
