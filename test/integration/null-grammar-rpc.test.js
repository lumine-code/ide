const { describe, beforeEach, mock, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const ServerSession = require("../../lib/server-session");

describe("semantic RPC targets without a grammar", () => {
  let editor, grammar, session;
  const uri = "file:///semantic-target/selected.test";
  const params = () => ({ textDocument: { uri } });
  const settle = async () => {
    for (let index = 0; index < 40; index++) await Promise.resolve();
  };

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
    let finishPrevious;
    session.adapter.prepareRequest = mock.fn(
      (
        (values) => () =>
          values.shift()
      )([new Promise((resolve) => (finishPrevious = resolve)), undefined]),
    );
    let previousSettled = false;
    const previous = session.request("textDocument/documentSymbol", params()).then(
      (response) => {
        previousSettled = true;
        return { response };
      },
      (error) => {
        previousSettled = true;
        return { error };
      },
    );
    await settle();
    assert.equal(session.adapter.prepareRequest.mock.callCount(), 1);
    editor.setGrammar(lumine.grammars.nullGrammar);
    editor.setGrammar(grammar);
    await settle();
    assert.equal(previousSettled, true);
    await session.request("textDocument/documentSymbol", params());
    finishPrevious();
    assert.equal((await previous).error?.code, "PROJECTION_STALE");
    await settle();
    assert.equal(session.requestWithProgress.mock.callCount(), 1);
  });

  it("does not convert an abandoned response after the target selected None", async () => {
    let finishPrevious;
    const convert = mock.fn((result) => result);
    session.adapter.prepareRequest = () => ({ mapResult: convert });
    session.requestWithProgress.mock.mockImplementation(
      (
        (values) => () =>
          values.shift()
      )([
        new Promise((resolve) => (finishPrevious = resolve)),
        Promise.resolve({ value: "fresh" }),
      ]),
    );
    const previous = session
      .request("textDocument/documentSymbol", params())
      .catch((error) => error);
    await settle();
    editor.setGrammar(lumine.grammars.nullGrammar);
    editor.setGrammar(grammar);
    assert.deepEqual(await session.request("textDocument/documentSymbol", params()), {
      value: "fresh",
    });
    finishPrevious({ value: "obsolete" });
    assert.equal((await previous).code, "PROJECTION_STALE");
    await settle();
    assert.equal(convert.mock.callCount(), 1);
  });
});
