const { describe, beforeEach, afterEach, it, mock } = require("node:test");
const assert = require("node:assert/strict");
const ServerSession = require("../../lib/server-session");

describe("request-local LSP partial results", () => {
  let session;
  beforeEach(() => {
    session = new ServerSession({}, { id: "partial", grammarScopes: [] }, "", {});
    session.state = "running";
    session.connection = {};
  });
  afterEach(() => session.cancelPartialRequests());

  it("preserves packet order and awaits asynchronous conversion before completing", async () => {
    const order = [];
    let release;
    const blocked = new Promise((resolve) => {
      release = resolve;
    });
    session.request = async (_method, params) => {
      const consume = session.partialResults.get(params.partialResultToken);
      consume(1);
      consume(2);
      return "complete";
    };
    let completed = false;
    const pending = session
      .requestWithPartialResults(
        "test",
        {},
        {
          onPartialResult: async (value) => {
            order.push(value);
            if (value === 1) await blocked;
          },
        },
      )
      .then((value) => {
        completed = true;
        return value;
      });
    await Promise.resolve();
    await Promise.resolve();
    assert.deepEqual(order, [1]);
    assert.equal(completed, false);
    release();
    assert.equal(await pending, "complete");
    assert.deepEqual(order, [1, 2]);
    assert.equal(session.partialResults.size, 0);
    assert.equal(session.partialRequestControllers.size, 0);
  });

  const waitingRequest = (_method, _params, { signal }) =>
    new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });

  it("removes cancelled routing and refuses already queued late packets", async () => {
    session.request = waitingRequest;
    const controller = new AbortController();
    const received = [];
    const pending = session.requestWithPartialResults(
      "test",
      {},
      {
        signal: controller.signal,
        onPartialResult: (value) => received.push(value),
      },
    );
    const consume = [...session.partialResults.values()][0];
    controller.abort(new Error("superseded"));
    consume("late");
    await assert.rejects(pending, { message: "superseded" });
    assert.deepEqual(received, []);
    assert.equal(session.partialResults.size, 0);
  });

  it("aborts the outstanding RPC when packet validation fails", async () => {
    session.request = waitingRequest;
    const pending = session.requestWithPartialResults(
      "test",
      {},
      {
        onPartialResult: () => {
          throw new Error("invalid packet");
        },
      },
    );
    [...session.partialResults.values()][0]({});
    await assert.rejects(pending, { message: "invalid packet" });
    assert.equal(session.partialResults.size, 0);
  });

  it("settles cancellation after the RPC has ended while an asynchronous packet is still pending", async () => {
    let release;
    const blocked = new Promise((resolve) => {
      release = resolve;
    });
    let consume;
    session.request = async (_method, params) => {
      consume = session.partialResults.get(params.partialResultToken);
      consume(1);
      consume(2);
      return "complete";
    };
    const controller = new AbortController();
    const received = [];
    const pending = session.requestWithPartialResults(
      "test",
      {},
      {
        signal: controller.signal,
        onPartialResult: async (value) => {
          received.push(value);
          await blocked;
        },
      },
    );
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    assert.deepEqual(received, [1]);
    controller.abort(new Error("cancel during conversion"));
    await assert.rejects(pending, { message: "cancel during conversion" });
    assert.equal(session.partialResults.size, 0);
    assert.equal(session.partialRequestControllers.size, 0);
    consume(3);
    release();
    await Promise.resolve();
    await Promise.resolve();
    assert.deepEqual(received, [1]);
  });

  it("teardown cancels waiting requests and discards queued work", async () => {
    session.request = waitingRequest;
    const consume = mock.fn();
    const pending = session.requestWithPartialResults("test", {}, { onPartialResult: consume });
    [...session.partialResults.values()][0]("queued");
    session.cancelPartialRequests();
    session.state = "stopped";
    await assert.rejects(pending, {
      message: "Language server session stopped during partial results",
    });
    assert.equal(consume.mock.callCount(), 0);
    assert.equal(session.partialResults.size, 0);
    assert.equal(session.partialRequestControllers.size, 0);
  });

  it("retains the document-version guard while asynchronous packets drain after the RPC response", async () => {
    const uri = "file:///C:/partial.dat";
    const editor = { isDestroyed: () => false };
    const document = { uri, version: 1, editor, editors: new Set([editor]) };
    session.documents.set(uri, document);
    mock.method(session.documentSync, "waitForDocumentSync", async () => {});
    mock.method(session.documentSync, "isCurrentDocument", (value) => value === document);
    mock.method(session.documentSync, "editorForUri", () => editor);
    mock.method(session.documentSync, "useEditor", () => {});
    let release;
    const blocked = new Promise((resolve) => {
      release = resolve;
    });
    let entered;
    const callbackEntered = new Promise((resolve) => {
      entered = resolve;
    });
    mock.method(session, "requestWithProgress", async (_method, params) => {
      session.partialResults.get(params.partialResultToken)("packet");
      return [];
    });
    const pending = session.request(
      "textDocument/documentSymbol",
      { textDocument: { uri } },
      {
        onPartialResult: async () => {
          entered();
          await blocked;
        },
      },
    );
    await callbackEntered;
    document.version++;
    release();
    await assert.rejects(pending, { message: "Language server projection is stale" });
    assert.equal(session.partialResults.size, 0);
  });
});
