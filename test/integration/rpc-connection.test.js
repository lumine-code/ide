const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { PassThrough } = require("stream");
const fs = require("fs");
const os = require("os");
const path = require("path");
const RpcConnection = require("../../lib/protocol/rpc-connection");
const FileCancellationSender = require("../../lib/protocol/file-cancellation-sender");

function frame(message) {
  const body = Buffer.from(JSON.stringify(message));
  return Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`), body]);
}

// The bytes of every message written so far, split back into JSON-RPC objects.
function sent(writer) {
  const messages = [];
  let buffer = Buffer.concat(writer.chunks);
  while (true) {
    const boundary = buffer.indexOf("\r\n\r\n");
    if (boundary < 0) return messages;
    const length = Number(/Content-Length:\s*(\d+)/i.exec(buffer.subarray(0, boundary))[1]);
    const start = boundary + 4;
    if (buffer.length < start + length) return messages;
    messages.push(JSON.parse(buffer.subarray(start, start + length).toString("utf8")));
    buffer = buffer.subarray(start + length);
  }
}

// Inbound messages are queued and drained over several turns, so waiting a
// fixed number of them is a race. `flush` is only for asserting that something
// did *not* happen.
const flush = () => globalThis.timeoutPromise(25);

const waitUntil = (condition) =>
  globalThis.conditionPromise(condition, "the queued RPC messages", 5000, 5);

describe("RpcConnection", () => {
  let reader, writer, connection, logged;

  beforeEach(() => {
    reader = new PassThrough();
    writer = new PassThrough();
    writer.chunks = [];
    writer.on("data", (chunk) => writer.chunks.push(chunk));
    logged = [];
    const log = (message) => logged.push(message);
    connection = new RpcConnection(reader, writer, {
      logger: { error: log, warn: log, info: log, log },
    });
    connection.listen();
  });

  afterEach(() => connection.dispose());

  it("resolves responses and reports protocol errors", async () => {
    const first = connection.request("answer", { a: 1 });
    await waitUntil(() => sent(writer).length === 1);
    assert.deepEqual(sent(writer)[0], {
      jsonrpc: "2.0",
      id: 0,
      method: "answer",
      params: { a: 1 },
    });
    reader.write(frame({ jsonrpc: "2.0", id: 0, result: 42 }));
    assert.equal(await first, 42);

    const second = connection.request("fail", {});
    await waitUntil(() => sent(writer).length === 2);
    reader.write(frame({ jsonrpc: "2.0", id: 1, error: { code: -32000, message: "no" } }));
    await assert.rejects(second, { message: /no/ });
  });

  it("rejects invalid outgoing requests without retiring the connection or pending work", async () => {
    const pending = connection.request("answer");
    const circular = {};
    circular.self = circular;
    await assert.rejects(connection.request("invalid", circular), { message: /circular/ });
    await assert.rejects(connection.request("oversized", { values: Array(100_001).fill(null) }), {
      message: /transport allocation budget/,
    });
    assert.equal(connection.disposed, false);

    const next = connection.request("next", { value: 2 });
    await waitUntil(() => sent(writer).length === 2);
    const requests = sent(writer);
    assert.deepEqual(
      requests.map(({ method }) => method),
      ["answer", "next"],
    );
    reader.write(frame({ jsonrpc: "2.0", id: requests[0].id, result: 1 }));
    reader.write(frame({ jsonrpc: "2.0", id: requests[1].id, result: 2 }));
    assert.deepEqual(await Promise.all([pending, next]), [1, 2]);
  });

  it("omits params entirely when a request carries none", async () => {
    connection.request("shutdown").catch(() => {});
    await waitUntil(() => sent(writer).length === 1);
    assert.equal(sent(writer)[0].params, undefined);
  });

  it("uses UTF-8 byte length when sending", async () => {
    connection.notify("unicode", { text: "Łódź" });
    await waitUntil(() => writer.chunks.length > 0);
    const chunk = Buffer.concat(writer.chunks);
    const boundary = chunk.indexOf("\r\n\r\n");
    // Deliberately measured on the buffer: the declared length is in bytes,
    // and the string length of this body is four characters short of it.
    const body = chunk.subarray(boundary + 4);
    assert.ok(chunk.subarray(0, boundary).toString().includes(`Content-Length: ${body.length}`));
    assert.ok(body.length > body.toString().length);
    assert.equal(JSON.parse(body).params.text, "Łódź");
  });

  it("answers server requests and refuses unknown methods", async () => {
    connection.onRequest("sum", ({ a, b }) => a + b);
    reader.write(frame({ jsonrpc: "2.0", id: 7, method: "sum", params: { a: 2, b: 3 } }));
    reader.write(frame({ jsonrpc: "2.0", id: 8, method: "nope", params: {} }));
    await waitUntil(() => sent(writer).length === 2);
    const replies = sent(writer);
    assert.deepEqual(replies[0], { jsonrpc: "2.0", id: 7, result: 5 });
    assert.equal(replies[1].error.code, -32601);
  });

  it("routes notifications to their handler, and the rest to the catch-all", async () => {
    const handled = [];
    const other = [];
    connection.onNotification("known", (params) => handled.push(params));
    connection.onOtherNotification((method, params) => other.push([method, params]));
    reader.write(frame({ jsonrpc: "2.0", method: "known", params: { n: 1 } }));
    reader.write(frame({ jsonrpc: "2.0", method: "unknown", params: { n: 2 } }));
    await waitUntil(() => handled.length && other.length);
    assert.deepEqual(handled, [{ n: 1 }]);
    assert.deepEqual(other, [["unknown", { n: 2 }]]);
  });

  describe("cancellation", () => {
    it("sends $/cancelRequest and stops waiting for the answer", async () => {
      const controller = new AbortController();
      const pending = connection.request("slow", {}, { signal: controller.signal });
      await waitUntil(() => sent(writer).length === 1);
      controller.abort();
      await assert.rejects(pending);
      await waitUntil(() => sent(writer).some((message) => message.method === "$/cancelRequest"));
      const cancel = sent(writer).find((message) => message.method === "$/cancelRequest");
      assert.equal(cancel.params.id, 0);
    });

    it("abandons without $/cancelRequest when the caller asked it not to", async () => {
      const controller = new AbortController();
      const pending = connection.request(
        "slow",
        {},
        {
          signal: controller.signal,
          cancelOnServer: false,
        },
      );
      await waitUntil(() => sent(writer).length === 1);
      controller.abort();
      await assert.rejects(pending);
      await flush();
      assert.equal(
        sent(writer).some((message) => message.method === "$/cancelRequest"),
        false,
      );

      // The answer still arrives; nobody is waiting for it, and it must not
      // surface as an unhandled rejection or a second settle.
      reader.write(frame({ jsonrpc: "2.0", id: 0, result: [] }));
      await flush();
    });

    it("rejects an already-aborted request without sending it", async () => {
      const controller = new AbortController();
      controller.abort();
      await assert.rejects(connection.request("slow", {}, { signal: controller.signal }));
      await flush();
      assert.deepEqual(sent(writer), []);
    });

    it("uses and cleans up a file cancellation channel when configured", async () => {
      const fileReader = new PassThrough();
      const fileWriter = new PassThrough();
      fileWriter.chunks = [];
      fileWriter.on("data", (chunk) => fileWriter.chunks.push(chunk));
      const folder = path.join(
        os.tmpdir(),
        "ide-cancellation-spec",
        `${process.pid}-${Date.now()}`,
      );
      const fileConnection = new RpcConnection(fileReader, fileWriter, {
        fileCancellationFolder: folder,
      });
      fileConnection.listen();

      try {
        const controller = new AbortController();
        const pending = fileConnection.request("slow", {}, { signal: controller.signal });
        await waitUntil(() => sent(fileWriter).length === 1);
        controller.abort();
        await assert.rejects(pending);
        const marker = path.join(folder, "cancellation-0.tmp");
        await waitUntil(() => fs.existsSync(marker));
        assert.equal(
          sent(fileWriter).some((message) => message.method === "$/cancelRequest"),
          false,
        );

        fileReader.write(frame({ jsonrpc: "2.0", id: 0, result: null }));
        await waitUntil(() => !fs.existsSync(marker));
      } finally {
        fileConnection.dispose();
      }
      assert.equal(fs.existsSync(folder), false);
    });

    it("skips file deletion on ordinary responses and repeated cleanup", async (t) => {
      const folder = fs.mkdtempSync(path.join(os.tmpdir(), "ide-response-"));
      const sender = new FileCancellationSender(folder);
      const unlink = t.mock.method(fs, "unlinkSync");
      try {
        await sender.sendCancellation(null, 7);
        sender.cleanup(8);
        assert.equal(unlink.mock.callCount(), 0);
        sender.cleanup(7);
        sender.cleanup(7);
        assert.deepEqual(globalThis.callArgs(unlink), [[path.join(folder, "cancellation-7.tmp")]]);
      } finally {
        unlink.mock.restore();
        sender.dispose();
      }
    });

    it("leaves foreign files in a pre-existing cancellation directory alone", async () => {
      const folder = path.join(os.tmpdir(), "ide-cancellation-spec", `foreign-${Date.now()}`);
      fs.mkdirSync(folder, { recursive: true });
      const foreign = path.join(folder, "settings.json");
      fs.writeFileSync(foreign, "keep");
      const sender = new FileCancellationSender(folder);
      await sender.sendCancellation(null, 1);

      sender.dispose();

      assert.equal(fs.readFileSync(foreign, "utf8"), "keep");
      assert.equal(fs.existsSync(path.join(folder, "cancellation-1.tmp")), false);
      fs.rmSync(folder, { recursive: true, force: true });
    });
  });

  // Closing a language server writes to a process that is on its way out. The
  // write fails after the fact, and an unheard stream error is an uncaught
  // exception in the renderer rather than a reported one.
  describe("when the server breaks the pipe", () => {
    it("reports a write failure instead of throwing it", async () => {
      const errors = [];
      connection.onError((error) => errors.push(error));
      writer.destroy(Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
      await waitUntil(() => errors.length > 0);
      assert.ok(errors.map((error) => error.message).includes("write EPIPE"));
    });

    it("resolves a notification that could not be delivered", async () => {
      connection.dispose();
      await assert.doesNotReject(connection.notify("exit"));
      assert.ok(logged.join("\n").includes("Could not deliver exit"));
    });

    it("rejects a request made after disposal", async () => {
      connection.dispose();
      await assert.rejects(connection.request("anything", {}));
    });

    it("rejects a request write failure without a second unhandled rejection", async () => {
      const errors = [];
      const unhandled = [];
      const onUnhandled = (error) => unhandled.push(error);
      connection.onError((error) => errors.push(error));
      process.on("unhandledRejection", onUnhandled);

      try {
        writer.end();
        await assert.rejects(connection.request("anything", {}));
        await flush();

        assert.ok(errors.map((error) => error.message).includes("write after end"));
        assert.deepEqual(unhandled, []);
      } finally {
        process.removeListener("unhandledRejection", onUnhandled);
      }
    });
  });
});
