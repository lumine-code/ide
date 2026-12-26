const { describe, beforeEach, mock, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const ServerSession = require("../../lib/server-session");

describe("semantic RPC targets without a grammar", () => {
  let editor, grammar, session;
  const uri = "file:///semantic-target/selected.test";
  const params = () => ({ textDocument: { uri } });

  beforeEach(async () => {
    const pack = await lumine.packages.activatePackage("language-text");
    await pack.resourceLoadPromise;
    editor = lumine.workspace.buildTextEditor();
    editor.setText("source");
    grammar = editor.getGrammar();
    const manager = {
      editorForDiagnosticUri: (_session, target) => (target === uri ? editor : null),
    };
    session = new ServerSession(manager, {}, "/project", {});
    session.state = "running";
    const requestWithProgressResult = { value: "response" };
    mock.method(session, "requestWithProgress", async () => requestWithProgressResult);
  });

  afterEach(() => {
    session.documentSync.dispose();
    session.subscriptions.dispose();
    session.emitter.dispose();
    editor.destroy();
  });

  it("refuses a known None target before source preparation and resumes for its real override", async () => {
    session.adapter.prepareRequest = mock.fn(() => {
      editor.getText();
    });
    editor.setGrammar(lumine.grammars.nullGrammar);
    const read = mock.method(editor, "getText");
    await assert.rejects(session.request("textDocument/documentSymbol", params()));
    assert.equal(session.adapter.prepareRequest.mock.callCount(), 0);
    assert.equal(session.requestWithProgress.mock.callCount(), 0);
    assert.equal(read.mock.callCount(), 0);
    editor.setGrammar(grammar);
    assert.deepEqual(await session.request("textDocument/documentSymbol", params()), {
      value: "response",
    });
    assert.equal(session.requestWithProgress.mock.callCount(), 1);
  });

  it("keeps requests for unknown or closed target URIs available", async () => {
    editor.setGrammar(lumine.grammars.nullGrammar);
    assert.deepEqual(
      await session.request("textDocument/documentSymbol", {
        textDocument: { uri: "file:///semantic-target/closed.test" },
      }),
      { value: "response" },
    );
    assert.equal(session.requestWithProgress.mock.callCount(), 1);
  });

  it("retires a target invocation during preparation even when the same grammar returns", async () => {
    const preparing = Promise.withResolvers();
    const prepared = Promise.withResolvers();
    session.adapter.prepareRequest = mock.fn();
    session.adapter.prepareRequest.mock.mockImplementationOnce((_method, _params, { signal }) => {
      preparing.resolve(signal);
      return prepared.promise;
    });
    const worker = mock.method(session, "requestWithSource");
    const previous = session.request("textDocument/documentSymbol", params());
    const signal = await preparing.promise;
    assert.equal(session.adapter.prepareRequest.mock.callCount(), 1);
    editor.setGrammar(lumine.grammars.nullGrammar);
    editor.setGrammar(grammar);
    assert.equal(signal.aborted, true);
    await assert.rejects(previous, { code: "PROJECTION_STALE" });
    assert.equal(session.requestWithProgress.mock.callCount(), 0);

    assert.deepEqual(await session.request("textDocument/documentSymbol", params()), {
      value: "response",
    });
    prepared.resolve();
    await assert.rejects(worker.mock.calls[0].result, { code: "PROJECTION_STALE" });
    assert.equal(session.requestWithProgress.mock.callCount(), 1);
  });

  it("does not convert an abandoned response after the target selected None", async () => {
    const sent = Promise.withResolvers();
    const reply = Promise.withResolvers();
    const convert = mock.fn((result) => result);
    session.adapter.prepareRequest = () => ({ mapResult: convert });
    session.requestWithProgress.mock.mockImplementation(async () => ({ value: "fresh" }));
    session.requestWithProgress.mock.mockImplementationOnce((_method, _params, { signal }) => {
      sent.resolve(signal);
      return reply.promise;
    });
    const worker = mock.method(session, "requestWithSource");
    const previous = session.request("textDocument/documentSymbol", params());
    const signal = await sent.promise;
    editor.setGrammar(lumine.grammars.nullGrammar);
    editor.setGrammar(grammar);
    assert.equal(signal.aborted, true);
    await assert.rejects(previous, { code: "PROJECTION_STALE" });
    assert.deepEqual(await session.request("textDocument/documentSymbol", params()), {
      value: "fresh",
    });

    // The caller has already been released. Let the server's late reply
    // finish the underlying request before checking the conversion boundary.
    reply.resolve({ value: "obsolete" });
    await assert.rejects(worker.mock.calls[0].result, { code: "PROJECTION_STALE" });
    assert.deepEqual(globalThis.callArgs(convert), [[{ value: "fresh" }]]);
  });
});
