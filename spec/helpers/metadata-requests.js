const assert = require("node:assert/strict");
const { it } = require("node:test");

function holdBody(reader) {
  const started = Promise.withResolvers();
  const body = Promise.withResolvers();
  return {
    response: {
      ok: true,
      [reader]() {
        started.resolve();
        return body.promise;
      },
    },
    reading: started.promise,
    resolve: body.resolve,
  };
}

// The adapter owns the response format and any provenance or fallback policy.
// Resolve its current server after activation, including after a package reload.
function verifyMetadataCancellation({ packageName, lookup, reader, body }) {
  const response = () => ({ ok: true, [reader]: async () => body });

  it("does not fetch metadata for an already cancelled request", async (t) => {
    const fetch = t.mock.method(global, "fetch", async () => response());
    const reason = new Error("cancelled lookup");
    await assert.rejects(lookup(AbortSignal.abort(reason)), reason);
    assert.equal(fetch.mock.callCount(), 0);
  });

  it("rejects a cancelled lookup even when fetch completes later", async (t) => {
    const controller = new AbortController();
    const held = Promise.withResolvers();
    const fetch = t.mock.method(global, "fetch", () => held.promise);
    const pending = lookup(controller.signal);
    assert.equal(fetch.mock.callCount(), 1);
    const reason = new Error("cancelled fetch");
    controller.abort(reason);
    held.resolve(response());
    await assert.rejects(pending, reason);
  });

  for (const deadline of [false, true]) {
    const title = deadline
      ? "keeps the 30-second deadline through metadata body parsing"
      : "rejects cancellation while the metadata body is pending";
    it(title, async (t) => {
      const caller = new AbortController();
      const timeout = new AbortController();
      const clock = t.mock.method(AbortSignal, "timeout", () => timeout.signal);
      const held = holdBody(reader);
      t.mock.method(global, "fetch", async () => held.response);
      const pending = lookup(caller.signal);
      await held.reading;
      const reason = new Error(deadline ? "metadata deadline" : "cancelled body");
      (deadline ? timeout : caller).abort(reason);
      held.resolve(body);
      await assert.rejects(pending, reason);
      assert.deepEqual(globalThis.callArgs(clock), [[30000]]);
    });
  }

  for (const mode of ["caller cancellation", "adapter withdrawal"]) {
    it(`cancels the managed metadata transport on ${mode}`, async (t) => {
      await lumine.packages.deactivatePackage(packageName);
      const ide = (await lumine.packages.activatePackage("ide")).mainModule;
      await lumine.packages.activatePackage(packageName);
      const managed = ide.ensureManagedServers();
      const adapter = managed.adapterFor(packageName);
      const resolveVersion = t.mock.method(adapter, "latestServerVersion");
      const controller = new AbortController();
      const sent = Promise.withResolvers();
      const reply = Promise.withResolvers();
      t.mock.method(global, "fetch", (_url, { signal }) => {
        sent.resolve(signal);
        return reply.promise;
      });
      const result = managed.latestVersion(adapter, { force: true, signal: controller.signal });
      const signal = await sent.promise;
      assert.equal(signal.aborted, false);
      const cancelled = assert.rejects(result);
      const transport = assert.rejects(resolveVersion.mock.calls.at(-1).result);
      if (mode === "caller cancellation") controller.abort();
      else await lumine.packages.deactivatePackage(packageName);
      await cancelled;
      assert.equal(signal.aborted, true);
      // The manager can stop waiting before the adapter consumes the late reply.
      reply.resolve(response());
      await transport;
      assert.equal(managed.latest.has(packageName), false);
    });
  }
}

module.exports = { holdBody, verifyMetadataCancellation };
