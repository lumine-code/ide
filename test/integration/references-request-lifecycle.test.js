const { describe, beforeEach, afterEach, it, mock } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const { Emitter, Point } = require("lumine");
const ReferencesProvider = require("../../lib/providers/references-provider");
const Projections = require("../../lib/documents/document-projections");
const RpcConnection = require("../../lib/protocol/rpc-connection");
const { PassThrough } = require("stream");

describe("References request lifecycle", () => {
  let emitter, provider, editor;
  const uri = "file:///references-lifecycle.ipy";
  const location = {
    uri,
    range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } },
  };
  beforeEach(() => {
    emitter = new Emitter();
    const text = "value = 1";
    const buffer = {
      lineLengthForRow: () => text.length,
      getTextInRange: ([[, start], [, end]]) => text.slice(start, end),
      onDidChange: (callback) => emitter.on("text", callback),
    };
    editor = {
      getBuffer: () => buffer,
      isDestroyed: () => false,
      onDidChangePath: (callback) => emitter.on("path", callback),
      onDidChangeGrammar: (callback) => emitter.on("grammar", callback),
      onDidChangeCursorPosition: (callback) => emitter.on("cursor", callback),
      onDidDestroy: (callback) => emitter.on("destroy", callback),
    };
  });
  afterEach(() => {
    provider?.dispose();
    emitter.dispose();
  });
  const createProvider = (activeSessionsForEditor) =>
    new ReferencesProvider({
      addCapabilityFragment() {},
      activeSessionsForEditor,
      uriForEditor: () => uri,
      resolveUri: () => ({ kind: "file", path: "references-lifecycle.ipy" }),
    });
  const session = (request) => ({ supports: () => true, request });

  it("keeps a panel lookup in one window alive during highlighting in another", async () => {
    const workspace = lumine.workspace;
    const local = await workspace.open();
    const extra = await workspace.openEditorWindow({ show: false });
    const remote = workspace.buildTextEditor();
    extra.getEditorContainer().getActivePane().activateItem(remote, { activatePane: true });
    const outbound = new PassThrough();
    const inbound = new PassThrough();
    const connection = RpcConnection.stdio({ stdout: inbound, stdin: outbound });
    const server = RpcConnection.stdio({ stdout: outbound, stdin: inbound });
    const started = Promise.withResolvers(),
      reply = Promise.withResolvers();
    server.onRequest("textDocument/references", ({ position }) => {
      if (position.character !== 1) return [location];
      started.resolve();
      return reply.promise;
    });
    connection.listen();
    server.listen();
    provider = createProvider(async () => [session(connection.request.bind(connection))]);
    try {
      const panel = provider.findReferences(local, new Point(0, 1), { intent: "panel" });
      await started.promise;
      const highlight = await provider.findReferences(remote, new Point(0, 2), {
        intent: "highlight",
      });
      assert.equal(highlight?.references.length, 1);
      const otherPanel = await provider.findReferences(remote, new Point(0, 2), {
        intent: "panel",
      });
      assert.equal(otherPanel?.references.length, 1);
      reply.resolve([location]);
      assert.equal((await panel)?.references.length, 1);
    } finally {
      reply.resolve([location]);
      provider.dispose();
      connection.dispose();
      server.dispose();
      await workspace.discardEditorWindows();
    }
  });

  it("keeps a panel's captured position when highlighting follows a moved cursor", async () => {
    const panelReply = Promise.withResolvers(),
      highlightReply = Promise.withResolvers(),
      highlightStarted = Promise.withResolvers();
    const server = session((_method, { position }, { signal }) => {
      if (position.character === 1) return panelReply.promise;
      highlightStarted.resolve(signal);
      return highlightReply.promise;
    });
    provider = createProvider(async () => [server]);
    const panel = provider.findReferences(editor, new Point(0, 1), { intent: "panel" });
    const highlight = provider.findReferences(editor, new Point(0, 2), { intent: "highlight" });
    const highlightSignal = await highlightStarted.promise;
    emitter.emit("cursor");
    assert.equal(highlightSignal.aborted, true);
    assert.equal(await highlight, null);
    panelReply.resolve([location]);
    assert.equal((await panel)?.references.length, 1);
    highlightReply.resolve([location]);
  });

  for (const phase of ["startup", "RPC"]) {
    it(`propagates a caller abort during ${phase} without waiting for a stalled reply`, async () => {
      const held = Promise.withResolvers(),
        started = Promise.withResolvers();
      const server = session((_method, _params, { signal }) => {
        started.resolve(signal);
        return held.promise;
      });
      provider = createProvider((_editor, { signal }) => {
        if (phase === "RPC") return [server];
        started.resolve(signal);
        return held.promise;
      });
      const controller = new AbortController();
      const reference = provider.findReferences(editor, new Point(0, 1), {
        signal: controller.signal,
      });
      const signal = await started.promise;
      try {
        const reason = new Error("Reference lookup was retired by its caller");
        controller.abort(reason);
        assert.equal(signal.reason, reason);
        assert.equal(await reference, null);
      } finally {
        held.resolve(phase === "RPC" ? [location] : [server]);
      }
    });
  }

  it("does not let an older readiness wait cancel or send a newer lookup", async () => {
    const older = Promise.withResolvers(),
      newer = Promise.withResolvers();
    let readiness = 0;
    const asked = [];
    const server = session(async (_method, params) => {
      asked.push(params.position.character);
      return [location];
    });
    provider = createProvider(() => (++readiness === 1 ? older.promise : newer.promise));
    const first = provider.findReferences(editor, new Point(0, 1));
    const second = provider.findReferences(editor, new Point(0, 2));
    newer.resolve([server]);
    assert.equal((await second).references.length, 1);
    older.resolve([server]);
    assert.equal(await first, null);
    assert.deepEqual(asked, [2]);
  });

  it("copies the requested point before waiting for sessions", async () => {
    const readiness = Promise.withResolvers(),
      asked = [];
    provider = createProvider(() => readiness.promise);
    const point = new Point(0, 2);
    const request = provider.findReferences(editor, point);
    point.column = 9;
    readiness.resolve([
      session(async (_method, params) => {
        asked.push(params.position.character);
        return [location];
      }),
    ]);
    assert.equal((await request).symbolName, "value");
    assert.deepEqual(asked, [2]);
  });

  it("observes buffer cursor changes when the editor exposes that channel", async () => {
    editor.onDidChangeCursorBufferPosition = (callback) => emitter.on("buffer-cursor", callback);
    const readiness = Promise.withResolvers();
    const active = mock.fn(() => readiness.promise);
    provider = createProvider(active);
    const result = provider.findReferences(editor, new Point(0, 2));
    const { signal } = active.mock.calls.at(-1).arguments[1];

    emitter.emit("cursor");
    assert.equal(signal.aborted, false);
    emitter.emit("buffer-cursor");
    assert.equal(signal.aborted, true);

    const result3 = [location];
    const request = mock.fn(async () => result3);
    readiness.resolve([session(request)]);
    assert.equal(await result, null);
    assert.equal(request.mock.callCount(), 0);
  });

  it("cancels startup and releases request subscriptions when disposed", async () => {
    const readiness = Promise.withResolvers();
    const result2 = [location];
    const request = mock.fn(async () => result2);
    const active = mock.fn(() => readiness.promise);
    const subscription = emitter.on("destroy", () => {});
    mock.method(subscription, "dispose");
    mock.method(editor, "onDidDestroy", () => subscription);
    provider = createProvider(active);
    const result = provider.findReferences(editor, new Point(0, 2));
    const { signal } = active.mock.calls.at(-1).arguments[1];
    provider.dispose();
    assert.equal(signal.aborted, true);
    assert.notEqual(subscription.dispose.mock.callCount(), 0);
    assert.equal(await result, null);
    readiness.resolve([session(request)]);
    assert.equal(request.mock.callCount(), 0);
    assert.equal(await provider.findReferences(editor, new Point(0, 2)), null);
  });

  for (const event of ["text", "path", "grammar", "cursor", "destroy"]) {
    it(`abandons ${event} changes during RPC even if the server ignores the signal`, async () => {
      const started = Promise.withResolvers(),
        reply = Promise.withResolvers();
      let signal;
      provider = createProvider(async () => [
        session(async (_method, _params, options) => {
          signal = options.signal;
          started.resolve();
          return reply.promise;
        }),
      ]);
      const request = provider.findReferences(editor, new Point(0, 2));
      await started.promise;
      emitter.emit(event);
      assert.equal(signal.aborted, true);
      reply.resolve([location]);
      assert.equal(await request, null);
    });
  }

  it("abandons a text change before RPC and releases completed request listeners", async () => {
    const result2 = [location];
    const readiness = Promise.withResolvers(),
      request = mock.fn(async () => result2);
    const active = mock.fn(() => readiness.promise);
    provider = createProvider(active);
    const result = provider.findReferences(editor, new Point(0, 2));
    const first = active.mock.calls.at(-1).arguments[1].signal;
    emitter.emit("text");
    readiness.resolve([session(request)]);
    assert.equal(await result, null);
    assert.equal(request.mock.callCount(), 0);
    const result4 = [session(request)];
    active.mock.mockImplementation(async () => result4);
    const completed = provider.findReferences(editor, new Point(0, 2));
    const current = active.mock.calls.at(-1).arguments[1].signal;
    assert.equal((await completed).references.length, 1);
    emitter.emit("text");
    assert.equal(first.aborted, true);
    assert.equal(current.aborted, false);
  });

  it("treats only tagged stale projections as cancellation and preserves genuine failures", async () => {
    provider = createProvider(async () => [
      session(async () => {
        throw new Projections.StaleProjectionError();
      }),
    ]);
    assert.equal(await provider.findReferences(editor, new Point(0, 2)), null);
    for (const error of [
      new Error("Language server projection is stale"),
      Object.assign(new Error("Pending response rejected since connection got disposed"), {
        code: -32097,
      }),
      "server failed",
      null,
    ]) {
      provider = createProvider(async () => [
        session(async () => {
          throw error;
        }),
      ]);
      await assert.rejects(provider.findReferences(editor, new Point(0, 2)), (actualError) =>
        isDeepStrictEqual(actualError, error),
      );
    }
  });

  it("cancels the other RPCs while reporting the first server failure", async () => {
    const failure = new Error("server references failed");
    let remainingSignal;
    const pending = session((_method, _params, { signal }) => {
      remainingSignal = signal;
      return new Promise((_, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    });
    const broken = session(() => {
      throw failure;
    });
    provider = createProvider(async () => [pending, broken]);
    await assert.rejects(provider.findReferences(editor, new Point(0, 2)), (actualError) =>
      isDeepStrictEqual(actualError, failure),
    );
    assert.equal(remainingSignal.aborted, true);
  });

  for (const state of ["stopping", "stopped", "failed"]) {
    it(`abandons a ${state} server before JSON-RPC disposal rejects its pending response`, async () => {
      const reader = new PassThrough();
      const writer = new PassThrough();
      writer.resume();
      const connection = new RpcConnection(reader, writer);
      const lifecycle = new Emitter();
      const started = Promise.withResolvers();
      let signal;
      const server = {
        state: "running",
        supports: () => true,
        onDidChangeState: (callback) => lifecycle.on("state", callback),
        request(method, params, options) {
          signal = options.signal;
          const pending = connection.request(method, params, options);
          started.resolve();
          return pending;
        },
      };
      connection.listen();
      provider = createProvider(async () => [server]);
      try {
        const pending = provider.findReferences(editor, new Point(0, 2));
        await started.promise;
        if (state === "failed") connection.dispose();
        server.state = state;
        lifecycle.emit("state", { session: server, state });
        connection.dispose();
        assert.equal(await pending, null);
        assert.equal(signal.aborted, true);
      } finally {
        connection.dispose();
        lifecycle.dispose();
      }
    });
  }

  it("does not send references to a session retired during readiness", async () => {
    const result = [location];
    const request = mock.fn(async () => result);
    provider = createProvider(async () => [{ ...session(request), state: "stopping" }]);
    assert.equal(await provider.findReferences(editor, new Point(0, 2)), null);
    assert.equal(request.mock.callCount(), 0);
  });

  it("releases server listeners after successful lookups and uses a replacement session", async () => {
    const lifecycle = new Emitter();
    const subscriptions = [];
    const server = {
      ...session(async () => [location]),
      state: "running",
      onDidChangeState(callback) {
        const subscription = lifecycle.on("state", callback);
        mock.method(subscription, "dispose");
        subscriptions.push(subscription);
        return subscription;
      },
    };
    provider = createProvider(async () => [server]);
    try {
      assert.equal((await provider.findReferences(editor, new Point(0, 2))).references.length, 1);
      assert.equal(subscriptions.length, 1);
      assert.notEqual(subscriptions[0].dispose.mock.callCount(), 0);
      server.state = "stopped";
      lifecycle.emit("state", { session: server, state: "stopped" });
      const replacement = { ...session(async () => [location]), state: "running" };
      provider.manager.activeSessionsForEditor = async () => [replacement];
      assert.equal((await provider.findReferences(editor, new Point(0, 2))).references.length, 1);
    } finally {
      lifecycle.dispose();
    }
  });
});
