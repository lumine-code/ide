const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const fetchWithRetry = require("../../lib/fetch-retry");
const { setTimeout: sleep } = require("node:timers/promises");

describe("Managed server bounded GET retries", () => {
  const reply = (status = 200) => ({
    status,
    ok: status >= 200 && status < 300,
    arrayBuffer: async () => Buffer.from("payload"),
  });
  it("retries transient HTTP responses with bounded backoff and consumes only success", async () => {
    for (const status of [429, 500, 502, 503, 504]) {
      let calls = 0;
      const delays = [];
      const result = await fetchWithRetry(
        async () => reply(++calls === 3 ? 200 : status),
        "https://server",
        {},
        (response) => response.arrayBuffer(),
        { delay: async (ms) => delays.push(ms) },
      );
      assert.equal(calls, 3);
      assert.deepEqual(delays, [250, 500]);
      assert.equal(Buffer.from(result.value).toString(), "payload");
    }
  });
  it("does not retry permanent HTTP errors or malformed metadata", async () => {
    for (const status of [400, 401, 403, 404, 410]) {
      let calls = 0;
      const result = await fetchWithRetry(async () => {
        calls++;
        return reply(status);
      }, "https://server");
      assert.equal(result.response.status, status);
      assert.equal(calls, 1);
    }
    let calls = 0;
    await assert.rejects(
      fetchWithRetry(
        async () => {
          calls++;
          return reply();
        },
        "https://server",
        {},
        () => {
          throw new SyntaxError("Malformed JSON");
        },
      ),
      SyntaxError,
    );
    assert.equal(calls, 1);
  });
  it("retries connection resets in headers and body but stops after three attempts", async () => {
    for (const body of [false, true]) {
      let calls = 0;
      const reset = Object.assign(new Error("Connection reset"), { code: "ECONNRESET" });
      await assert.rejects(
        fetchWithRetry(
          async () => {
            calls++;
            if (!body) throw reset;
            return reply();
          },
          "https://server",
          {},
          () => {
            throw reset;
          },
          { delay: async () => {} },
        ),
        { message: /reset/ },
      );
      assert.equal(calls, 3);
    }
  });
  it("times out unanswered headers while allowing an active body to outlast that deadline", async () => {
    let calls = 0;
    await assert.rejects(
      fetchWithRetry(
        () => {
          calls++;
          return new Promise(() => {});
        },
        "https://server",
        {},
        undefined,
        { headerTimeoutMs: 5, delay: async () => {} },
      ),
      { message: /response headers/ },
    );
    assert.equal(calls, 3);
    let signal;
    const result = await fetchWithRetry(
      async (_url, init) => {
        signal = init.signal;
        return reply();
      },
      "https://server",
      {},
      async () => {
        await sleep(25);
        return "large SDK";
      },
      { headerTimeoutMs: 5 },
    );
    assert.equal(result.value, "large SDK");
    assert.equal(signal.aborted, false);
  });
  it("preserves caller cancellation without retrying", async () => {
    const controller = new AbortController();
    let calls = 0;
    await assert.rejects(
      fetchWithRetry(
        async () => {
          calls++;
          controller.abort();
          throw Object.assign(new Error("reset after cancellation"), { code: "ECONNRESET" });
        },
        "https://server",
        { signal: controller.signal },
        undefined,
        { delay: async () => {} },
      ),
    );
    assert.equal(calls, 1);
  });

  for (const phase of ["headers", "body"]) {
    it(`ends an uncooperative ${phase} wait at the caller's abort`, async () => {
      const controller = new AbortController();
      const reason = new Error("Install retired");
      let entered;
      const started = new Promise((resolve) => (entered = resolve));
      let rejectLate;
      const hold = () => {
        entered();
        return new Promise((_, reject) => (rejectLate = reject));
      };
      let calls = 0;
      const request = fetchWithRetry(
        () => {
          calls++;
          return phase === "headers" ? hold() : reply();
        },
        "https://server",
        { signal: controller.signal },
        phase === "body" ? hold : undefined,
      );
      await started;
      controller.abort(reason);
      await assert.rejects(request, (actualError) => isDeepStrictEqual(actualError, reason));
      rejectLate(new Error("Late transport failure"));
      assert.equal(calls, 1);
    });
  }

  it("recognizes transport errors from another package realm", async () => {
    const error = require("node:vm").runInNewContext("new TypeError('fetch failed')");
    let calls = 0;
    await assert.rejects(
      fetchWithRetry(
        async () => {
          calls++;
          throw error;
        },
        "https://server",
        {},
        undefined,
        { delay: async () => {} },
      ),
    );
    assert.equal(calls, 3);
  });
  it("recognizes Chromium's exact transport error without retrying arbitrary TypeErrors", async () => {
    for (const [message, expectedCalls] of [
      ["Failed to fetch", 3],
      ["Cannot read properties of undefined", 1],
    ]) {
      const error = require("node:vm").runInNewContext(`new TypeError(${JSON.stringify(message)})`);
      let calls = 0;
      await assert.rejects(
        fetchWithRetry(
          async () => {
            calls++;
            throw error;
          },
          "https://server",
          {},
          undefined,
          { delay: async () => {} },
        ),
      );
      assert.equal(calls, expectedCalls);
    }
  });
  it("cancels retry backoff and never starts another request", async () => {
    const controller = new AbortController();
    let calls = 0;
    await assert.rejects(
      fetchWithRetry(
        async () => {
          calls++;
          return reply(503);
        },
        "https://server",
        { signal: controller.signal },
        undefined,
        {
          delay: () => {
            controller.abort();
            return new Promise(() => {});
          },
        },
      ),
    );
    assert.equal(calls, 1);
    await assert.rejects(
      fetchWithRetry(
        async () => {
          calls++;
          return reply();
        },
        "https://server",
        { signal: controller.signal },
      ),
    );
    assert.equal(calls, 1);
  });
});
