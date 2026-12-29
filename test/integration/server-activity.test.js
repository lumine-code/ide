const useClock = require("../../spec/helpers/use-clock");
const { describe, beforeEach, afterEach, it, mock } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const ServerActivity = require("../../lib/servers/server-activity");
const LanguageServerManager = require("../../lib/language-server-manager");
const makeBusySignal = require("../../spec/helpers/busy-signal");

describe("Language server activity", () => {
  let activity, signal, session;

  beforeEach(() => {
    activity = new ServerActivity();
    signal = makeBusySignal();
    session = { adapter: { id: "test", displayName: "Test Server" } };
    activity.setBusySignal(signal);
  });

  afterEach(() => activity.dispose());

  it("keeps same-title tasks independent across tokens and project sessions", () => {
    const first = activity.begin(session, "a", { title: "Indexing" });
    activity.begin(session, "b", { title: "Indexing" });
    activity.begin({ adapter: session.adapter }, "a", { title: "Indexing" });
    assert.equal(signal.entries().length, 3);
    first.dispose();
    assert.equal(signal.entries().length, 2);
    assert.deepEqual(
      signal.entries().map(({ title }) => title),
      ["Test Server: Indexing", "Test Server: Indexing"],
    );
  });

  it("retires replaced tokens without letting an old handle remove the replacement", () => {
    const first = activity.begin(session, "a", { title: "Old phase" });
    const replacement = activity.begin(session, "a", { title: "New phase" });
    first.update({ title: "Stale phase" });
    first.dispose();
    assert.deepEqual(
      signal.entries().map(({ title }) => title),
      ["Test Server: New phase"],
    );
    assert.equal(signal.providers.size, 1);
    replacement.dispose();
    assert.deepEqual(signal.entries(), []);
    assert.equal(activity.operations.size, 0);
  });

  it("replays current details when the service arrives during work", () => {
    activity.setBusySignal(null);
    const task = activity.begin(session, "a", { title: "Indexing", percentage: 0 });
    task.update({ message: "First file" });
    activity.setBusySignal(signal);
    assert.equal(signal.entries()[0].title, "Test Server: Indexing (First file) — 0%");
    task.update({ percentage: 50 });
    assert.equal(signal.entries()[0].title, "Test Server: Indexing (First file) — 50%");
  });

  for (const stage of ["create", "add"]) {
    it(`keeps work available for replay if progress ${stage} fails`, (t) => {
      const failure = new Error("Cannot display progress");
      const report = t.mock.fn();
      const release = t.mock.fn();
      activity.onError = report;
      activity.setBusySignal({
        create() {
          if (stage === "create") throw failure;
          return {
            add() {
              throw failure;
            },
            dispose: release,
          };
        },
      });
      const operation = activity.begin(session, "one", { title: "Work" });
      assert.equal(report.mock.calls[0].arguments[1], failure);
      assert.equal(release.mock.callCount(), stage === "create" ? 0 : 1);
      activity.setBusySignal(signal);
      assert.equal(signal.entries().length, 1);
      operation.dispose();
      assert.equal(signal.providers.size, 0);
    });

    it(`keeps the replacement reporter when the busy service changes during ${stage}`, (t) => {
      const next = makeBusySignal();
      const handle = {
        add: t.mock.fn(() => activity.setBusySignal(next)),
        dispose: t.mock.fn(),
      };
      activity.setBusySignal({
        create() {
          if (stage === "create") activity.setBusySignal(next);
          return handle;
        },
      });
      const operation = activity.begin(session, "one", { title: "Work" });
      assert.equal(handle.dispose.mock.callCount(), 1);
      assert.equal(handle.add.mock.callCount(), stage === "create" ? 0 : 1);
      assert.equal(next.entries().length, 1);
      operation.dispose();
      assert.equal(next.providers.size, 0);
    });
  }

  it("replays through service replacement and does not resurrect finished tasks", () => {
    const task = activity.begin(session, "a", { title: "Indexing" });
    const replacement = makeBusySignal();
    activity.setBusySignal(null);
    assert.equal(signal.providers.size, 0);
    task.update({ message: "Halfway" });
    activity.setBusySignal(replacement);
    assert.equal(replacement.entries()[0].title, "Test Server: Indexing (Halfway)");
    activity.setBusySignal(null);
    task.dispose();
    activity.setBusySignal(signal);
    assert.deepEqual(signal.entries(), []);
  });

  it("suppresses quick requests and shows the latest details after the delay", (t) => {
    using clock = useClock(t);

    const quick = activity.begin(session, "quick", { title: "Hover", delay: 400 });
    quick.dispose();
    const slow = activity.begin(session, "slow", { title: "References", delay: 400 });
    slow.update({ message: "Scanning" });
    clock.tick(399);
    assert.equal(signal.created, 0);
    clock.tick(1);
    assert.equal(signal.entries()[0].title, "Test Server: References (Scanning)");
    assert.equal(signal.created, 1);
  });

  it("preserves start time when percentage or clickability changes", (t) => {
    using clock = useClock(t);

    const cancel = mock.fn();
    const task = activity.begin(session, "a", {
      title: "Indexing",
      percentage: 0,
      cancellable: true,
      cancel,
    });
    const started = signal.entries()[0].started;
    clock.tick(500);
    task.update({ percentage: 50, cancellable: false });
    assert.equal(signal.entries()[0].started, started);
    assert.equal(signal.entries()[0].options.onDidClick, null);
    task.update({ cancellable: true });
    signal.entries()[0].options.onDidClick();
    assert.equal(cancel.mock.callCount(), 1);
    assert.equal(signal.entries()[0].options.onDidClick, null);
    assert.equal(signal.entries().length, 1);
  });

  it("only updates visible progress when the rounded title or clickability changes", (t) => {
    const task = activity.begin(session, "a", { title: "Indexing", percentage: 10 });
    const [provider] = signal.providers;
    const changed = t.mock.method(provider, "changeTitle");
    for (let i = 0; i < 40; ++i) task.update({ percentage: 10 + i / 100 });
    assert.equal(changed.mock.callCount(), 0);
    task.update({ percentage: 10.6 });
    assert.equal(signal.titles[0], "Test Server: Indexing — 11%");
    task.update({ cancellable: true, cancel: () => assert.fail("outdated cancellation") });
    const click = signal.entries()[0].options.onDidClick;
    const cancel = t.mock.fn();
    task.update({ cancel });
    assert.equal(changed.mock.callCount(), 2);
    click();
    assert.equal(cancel.mock.callCount(), 1);
    task.dispose();
    assert.equal(changed.mock.callCount(), 3);
  });

  it("explains cancellation only while it is available and omits it from history", () => {
    const task = activity.begin(session, "a", {
      title: "Indexing",
      cancellable: true,
      cancel() {},
    });
    assert.equal(signal.entries()[0].title, "Test Server: Indexing");
    signal.entries()[0].options.onDidClick();
    assert.equal(signal.entries()[0].title, "Test Server: Indexing");
    task.update({ cancellable: true });
    assert.equal(signal.entries()[0].title, "Test Server: Indexing");
    task.dispose();
    assert.equal(signal.completed[0].title, "Test Server: Indexing");
  });

  it("omits cancellation hints from history when replacing the service", () => {
    activity.begin(session, "a", { title: "Indexing", cancellable: true, cancel() {} });
    const replacement = makeBusySignal();
    activity.setBusySignal(replacement);
    assert.equal(signal.completed[0].title, "Test Server: Indexing");
    assert.equal(replacement.entries()[0].title, "Test Server: Indexing");
  });

  it("ignores cancellation callbacks captured before a task ends", () => {
    const cancel = mock.fn();
    const task = activity.begin(session, "a", { title: "Indexing", cancellable: true, cancel });
    const click = signal.entries()[0].options.onDidClick;
    task.dispose();
    click();
    assert.equal(cancel.mock.callCount(), 0);
  });

  it("reports cancellation failures without dropping the active task", async () => {
    const error = new Error("Unable to cancel");
    activity.onError = mock.fn();
    activity.begin(session, "a", {
      title: "Indexing",
      cancellable: true,
      cancel: () => Promise.reject(error),
    });
    signal.entries()[0].options.onDidClick();
    await Promise.resolve();
    globalThis.assertCalledWith(activity.onError, session, error);
    assert.equal(signal.entries().length, 1);
  });

  it("clears one session including its delayed work and disposes global work", (t) => {
    using clock = useClock(t);

    activity.begin(session, "active", { title: "Indexing" });
    activity.begin(session, "delayed", { title: "References", delay: 400 });
    const other = { adapter: session.adapter };
    activity.begin(other, "active", { title: "Checking" });
    activity.begin(null, Symbol("install"), { title: "Installing a server" });
    activity.clear(session);
    clock.tick(400);
    assert.deepEqual(
      signal.entries().map(({ title }) => title),
      ["Test Server: Checking", "Installing a server"],
    );
    activity.dispose();
    assert.equal(signal.providers.size, 0);
    assert.equal(activity.operations.size, 0);
    activity.begin(session, "late", { title: "Stale" });
    assert.deepEqual(signal.entries(), []);
  });
});

describe("Language server progress adapter", () => {
  let manager, signal, session;

  beforeEach(() => {
    manager = new LanguageServerManager();
    signal = makeBusySignal();
    manager.setBusySignal(signal);
    session = {
      adapter: { id: "test", displayName: "Test Server" },
      progressTitles: new Map(),
      clientProgressTokens: new Map(),
      retiredProgressTokens: new Set(),
      notify: mock.fn(),
    };
  });

  afterEach(() => {
    manager.activity.dispose();
    manager.emitter.dispose();
  });

  const progress = (session, token, value) => ({ session, params: { token, value } });
  const send = (manager, event) => manager.handleProgress(event.session, event.params);

  it("retains the busy service until real work and preserves synchronous replacement", () => {
    assert.equal(manager._activity, null);
    const task = manager.beginActivity(session, "lazy", { title: "Indexing" });
    assert.deepEqual(
      signal.entries().map(({ title }) => title),
      ["Test Server: Indexing"],
    );
    const replacement = makeBusySignal();
    manager.setBusySignal(replacement);
    assert.deepEqual(signal.entries(), []);
    assert.deepEqual(
      replacement.entries().map(({ title }) => title),
      ["Test Server: Indexing"],
    );
    manager.setBusySignal(null);
    assert.deepEqual(replacement.entries(), []);
    task.dispose();
    assert.equal(replacement.providers.size, 0);
  });

  it("retires an unused busy service without creating activity during teardown", () => {
    assert.equal(manager._activity, null);
    manager.killAllSessions();
    manager.setBusySignal(makeBusySignal());
    assert.equal(manager._busySignal, null);
    assert.equal(manager._activity, null);
    assert.deepEqual(signal.entries(), []);
  });

  it("includes begin details, percentage-only reports and final messages", () => {
    send(
      manager,
      progress(session, "a", {
        kind: "begin",
        title: "Indexing",
        message: "Scanning",
        percentage: 0,
      }),
    );
    assert.equal(signal.entries()[0].title, "Test Server: Indexing (Scanning) — 0%");
    send(manager, progress(session, "a", { kind: "report", percentage: 50 }));
    assert.equal(signal.entries()[0].title, "Test Server: Indexing (Scanning) — 50%");
    send(manager, progress(session, "a", { kind: "end", message: "Completed" }));
    assert.deepEqual(signal.entries(), []);
    assert.equal(signal.completed[0].title, "Test Server: Indexing (Completed) — 50%");
    assert.equal(session.progressTitles.size, 0);
  });

  it("routes cancellable server work to work-done cancellation", () => {
    send(manager, progress(session, 0, { kind: "begin", title: "Indexing", cancellable: true }));
    signal.entries()[0].options.onDidClick();
    globalThis.assertCalledWith(session.notify, "window/workDoneProgress/cancel", { token: 0 });
    assert.equal(signal.entries().length, 1);
  });

  it("merges client-owned progress into the request and preserves its cancellation policy", (t) => {
    using clock = useClock(t);

    const cancel = mock.fn();
    session.clientProgressTokens.set("a", { title: "References", cancellable: false, cancel });
    const task = manager.beginActivity(session, "a", {
      title: "References",
      cancellable: false,
      cancel,
      delay: 400,
    });
    send(manager, progress(session, "a", { kind: "begin", title: "", cancellable: true }));
    send(manager, progress(session, "a", { kind: "report", message: "Searching", percentage: 20 }));
    clock.tick(400);
    assert.equal(signal.providers.size, 1);
    assert.equal(signal.entries()[0].title, "Test Server: References (Searching) — 20%");
    assert.equal(signal.entries()[0].options.onDidClick, null);
    task.dispose();
    assert.equal(signal.providers.size, 0);
  });

  it("creates explicit progress for a client token without a fallback task", (t) => {
    using clock = useClock(t);

    const cancel = mock.fn();
    session.clientProgressTokens.set("a", { title: "Checking", cancellable: true, cancel });
    send(
      manager,
      progress(session, "a", { kind: "begin", title: "Diagnostics", cancellable: true }),
    );
    clock.tick(400);
    assert.equal(signal.entries()[0].title, "Test Server: Diagnostics");
    signal.entries()[0].options.onDidClick();
    assert.equal(cancel.mock.callCount(), 1);
    assert.equal(session.notify.mock.callCount(), 0);
  });

  it("ignores late progress for retired requests", (t) => {
    using clock = useClock(t);

    session.retiredProgressTokens.add("a");
    send(manager, progress(session, "a", { kind: "begin", title: "Too late" }));
    clock.tick(400);
    assert.deepEqual(signal.entries(), []);
    assert.equal(session.progressTitles.size, 0);
  });

  it("ignores generated client tokens even after their retirement tombstone is evicted", (t) => {
    using clock = useClock(t);

    for (const token of ["ide-request-evicted", "ide-start-evicted"]) {
      send(manager, progress(session, token, { kind: "begin", title: "Too late" }));
    }
    clock.tick(400);
    assert.deepEqual(signal.entries(), []);
    assert.equal(session.progressTitles.size, 0);
    assert.equal(manager.activity.operations.size, 0);
  });

  it("ignores progress once a session is stopping, stopped or failed", () => {
    for (const state of ["stopping", "stopped", "failed"]) {
      session.state = state;
      send(manager, progress(session, state, { kind: "begin", title: "Too late" }));
      send(manager, progress(session, state, { kind: "report", message: "Late report" }));
    }
    assert.deepEqual(signal.entries(), []);
    assert.equal(session.progressTitles.size, 0);
  });

  it("cleans repeated begins and ignores reports without a matching begin", () => {
    send(manager, progress(session, "a", { kind: "begin", title: "Old phase" }));
    send(manager, progress(session, "a", { kind: "begin", title: "New phase" }));
    send(manager, progress(session, "unknown", { kind: "report", message: "Untracked" }));
    send(manager, progress(session, "a", { kind: "end" }));
    manager.clearProgress(session);
    assert.deepEqual(signal.entries(), []);
    assert.equal(signal.providers.size, 0);
    assert.equal(session.progressTitles.size, 0);
  });

  it("tracks slow server preparation before a session exists", async (t) => {
    using clock = useClock(t);

    const controller = manager.createController(
      session.adapter,
      require("path").resolve("activity-project"),
    );
    let finish;
    const prepareStartupSnapshotResult = new Promise((resolve) => (finish = resolve));
    mock.method(controller, "prepareStartupSnapshot", () => prepareStartupSnapshotResult);
    const pending = controller.prepareStartup(1, 2);
    clock.tick(400);
    assert.equal(signal.entries()[0].title, "Test Server: Preparing server");
    const args = controller.prepareStartupSnapshot.mock.calls.at(-1).arguments;
    assert.deepEqual(args.slice(0, 2), [1, 2]);
    assert.equal(args[2].aborted, false);
    assert.equal(typeof args[2].throwIfAborted, "function");
    const prepared = { stale: true };
    finish(prepared);
    assert.equal(await pending, prepared);
    assert.equal(signal.providers.size, 0);
    assert.equal(manager.activity.operations.size, 0);
  });

  it("clears failed preparation and replays it when the service arrives late", async (t) => {
    using clock = useClock(t);

    const controller = manager.createController(
      session.adapter,
      require("path").resolve("activity-project"),
    );
    const error = new Error("Resolver failed");
    let fail;
    manager.setBusySignal(null);
    const prepareStartupSnapshotResult = new Promise((_resolve, reject) => (fail = reject));
    mock.method(controller, "prepareStartupSnapshot", () => prepareStartupSnapshotResult);
    const pending = controller.prepareStartup(1, 2);
    clock.tick(400);
    manager.setBusySignal(signal);
    assert.equal(signal.entries()[0].title, "Test Server: Preparing server");
    fail(error);
    await assert.rejects(pending, (actualError) => isDeepStrictEqual(actualError, error));
    assert.equal(signal.providers.size, 0);
    assert.equal(manager.activity.operations.size, 0);
  });
});
