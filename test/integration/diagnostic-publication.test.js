const { describe, beforeEach, it, mock, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const Session = require("../../lib/server-session");
const C = require("../../lib/protocol/converters");
const { DOCUMENT_LIMIT } = require("../../lib/diagnostics/diagnostic-budget");

describe("Diagnostic report publication", () => {
  const uri = "file:///diagnostic-publication.txt";
  let session, events;
  const diagnostic = (message) => ({
    message,
    range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
    data: { nested: { value: "original" } },
  });

  beforeEach(async () => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;
    events = [];
    session = Object.assign(Object.create(Session.prototype), {
      documentSync: {
        items: new Map([[C.uriKey(uri), { version: 3 }]]),
        isTemporaryDocumentUri: () => false,
      },
      diagnosticReports: new Map(),
      diagnosticRevision: 0,
      workspaceDiagnosticItemCount: 0,
      manager: {
        publishDiagnostics(owner, event, collected) {
          events.push({ owner, event, collected });
          return true;
        },
      },
    });
  });

  const reports = (sources) => {
    session.diagnosticReports.set(C.uriKey(uri), {
      uri,
      sources: new Map(sources.map((source, index) => [String(index), source])),
    });
  };

  it("preserves duplicates and independently owns their nested data without fingerprinting one provider", () => {
    const item = diagnostic("same");
    reports([{ document: { version: 3, items: [item, item] } }]);
    const stringify = mock.method(JSON, "stringify");
    const result = session.publishCollectedDiagnostics(uri, 3);
    const serializations = stringify.mock.callCount();
    assert.equal(result, true);
    assert.equal(serializations, 0);
    assert.equal(events.length, 1);
    const { owner, event, collected } = events[0];
    assert.equal(owner, session);
    assert.equal(collected, true);
    assert.deepEqual(event.diagnostics, [item, item]);
    event.diagnostics[0].data.nested.value = "changed by adapter";
    assert.equal(event.diagnostics[1].data.nested.value, "original");
    assert.equal(item.data.nested.value, "original");
  });

  it("deduplicates between providers while preserving duplicates inside their reports", () => {
    const same = diagnostic("same"),
      other = diagnostic("other");
    reports([
      { document: { version: 3, items: [same, same] } },
      { workspace: { version: 3, items: [structuredClone(same), other, other] } },
    ]);
    session.publishCollectedDiagnostics(uri, 3);
    assert.deepEqual(events[0].event.diagnostics, [same, same, other, other]);
    events[0].event.diagnostics[2].range.start.line = 10;
    assert.equal(events[0].event.diagnostics[3].range.start.line, 0);
    assert.equal(other.range.start.line, 0);
  });

  it("does not fingerprint a single current report when another provider is obsolete", () => {
    const item = diagnostic("current");
    reports([
      { document: { version: 2, items: [diagnostic("stale")] } },
      { document: { version: 3, items: [] } },
      { push: { version: 3, items: [item] }, document: { version: 3, items: [] } },
    ]);
    const stringify = mock.method(JSON, "stringify");
    session.publishCollectedDiagnostics(uri, 3);
    const serializations = stringify.mock.callCount();
    assert.equal(serializations, 0);
    assert.deepEqual(events[0].event.diagnostics, [item]);
  });

  it("still publishes a clearing report when no current provider remains", () => {
    reports([{ document: { version: 2, items: [diagnostic("stale")] } }]);
    session.publishCollectedDiagnostics(uri, 3);
    assert.deepEqual(events[0].event.diagnostics, []);
    assert.equal(events[0].event.omittedCount, 0);
  });

  it("bounds push admission before cloning and keeps more severe diagnostics, even at the end", async () => {
    const hint = { ...diagnostic("hint"), severity: 4 };
    const hints = Array(100_000).fill(hint);
    const dropped = hints.length - 4;
    // This would fail if admission or preparation inspected the item's payload.
    hints[dropped] = {
      severity: 4,
      get data() {
        throw new Error("omitted payload");
      },
    };
    const warning = { ...diagnostic("warning"), severity: 2 };
    const error = { ...diagnostic("error"), severity: 1 };
    const defaultSeverity = diagnostic("no severity");
    const input = [...hints, warning, error, defaultSeverity];
    assert.equal(
      await session.publishPushedDiagnostics({ uri, version: 3, diagnostics: input }),
      true,
    );
    assert.deepEqual(events[0].event.diagnostics, [
      ...Array(DOCUMENT_LIMIT - 3).fill(hint),
      warning,
      error,
      defaultSeverity,
    ]);
    assert.equal(events[0].event.omittedCount, input.length - DOCUMENT_LIMIT);
    const stored = session.diagnosticReports.get(C.uriKey(uri)).sources.get("push").push;
    assert.equal(stored.items.length, DOCUMENT_LIMIT);
    assert.equal(stored.omittedCount, input.length - DOCUMENT_LIMIT);
  });

  it("shares the document budget between current providers after deduplicating their retained items", async () => {
    const warning = { ...diagnostic("warning"), severity: 2 };
    const error = { ...diagnostic("error"), severity: 1 };
    const other = { ...diagnostic("other warning"), severity: 2 };
    reports([
      { push: { version: 3, items: Array(DOCUMENT_LIMIT).fill(warning), omittedCount: 12 } },
      { document: { version: 3, items: [structuredClone(warning), error, other] } },
    ]);
    assert.equal(await session.publishCollectedDiagnostics(uri, 3), true);
    assert.deepEqual(events[0].event.diagnostics, [
      ...Array(DOCUMENT_LIMIT - 1).fill(warning),
      error,
    ]);
    assert.equal(events[0].event.omittedCount, 14);
  });

  describe("cooperative preparation", () => {
    let editor;
    const large = () => Array.from({ length: DOCUMENT_LIMIT }, (_, i) => diagnostic(String(i)));
    const publish = (items, version = 3) =>
      session.publishDiagnosticReport(uri, { kind: "full", items }, version);

    beforeEach(() => {
      session.diagnosticGeneration = 0;
      session.workspaceDiagnosticStates = new Map();
      session.workspaceDiagnosticResultIds = new Map();
      session.diagnosticProviderDefinitions = new Map();
    });

    afterEach(() => {
      session.cancelDiagnosticPublications();
      editor?.destroy();
    });

    it("yields before cloning and publishes the complete independently owned report once", async () => {
      const items = large();
      items[1] = items[0];
      const pending = publish(items);
      assert.equal(pending instanceof Promise, true);
      assert.equal(events.length, 0);
      await Promise.resolve();
      assert.equal(events.length, 0);
      assert.equal(await pending, true);
      assert.equal(events.length, 1);
      assert.deepEqual(events[0].event.diagnostics, items);
      events[0].event.diagnostics[0].data.nested.value = "changed";
      assert.equal(events[0].event.diagnostics[1].data.nested.value, "original");
      assert.equal(items[0].data.nested.value, "original");
      assert.equal(session.diagnosticPublications.size, 0);
    });

    it("preserves provider deduplication across slices", async () => {
      const items = large().slice(0, -2);
      const extra = diagnostic("other provider");
      reports([
        { document: { version: 3, items } },
        { document: { version: 3, items: [...structuredClone(items), extra, extra] } },
      ]);
      assert.equal(await session.publishCollectedDiagnostics(uri, 3), true);
      assert.deepEqual(events[0].event.diagnostics, [...items, extra, extra]);
      assert.notEqual(events[0].event.diagnostics.at(-1), events[0].event.diagnostics.at(-2));
    });

    it("lets a synchronous clear supersede a pending large report", async () => {
      const items = large();
      const pending = publish([...items, ...items]);
      assert.equal(publish([]), true);
      assert.equal(await pending, false);
      assert.equal(events.length, 1);
      assert.deepEqual(events[0].event.diagnostics, []);
      assert.equal(events[0].event.omittedCount, 0);
    });

    it("only publishes the newest large report", async () => {
      const old = publish(large());
      const items = large().map((item) => ({ ...item, message: `new ${item.message}` }));
      const next = publish(items);
      assert.equal(await old, false);
      assert.equal(await next, true);
      assert.equal(events.length, 1);
      assert.deepEqual(events[0].event.diagnostics, items);
    });

    it("keeps an equal unchanged response from cancelling pending publication", async () => {
      const pending = publish(large());
      assert.equal(
        session.cacheDiagnosticReport(uri, { kind: "unchanged" }, 3, "static", "document"),
        true,
      );
      assert.equal(await pending, true);
      assert.equal(events.length, 1);
    });

    it("republishes a cancelled workspace snapshot when the accepted result is unchanged", async () => {
      editor = lumine.workspace.buildTextEditor();
      session.documents.get(C.uriKey(uri)).editor = editor;
      const items = large();
      const initial = session.processWorkspaceDiagnosticItems([
        { uri, version: null, kind: "full", resultId: "accepted", items: [...items, ...items] },
      ]);
      assert.deepEqual(session.previousWorkspaceDiagnosticResultIds(), [
        { uri, value: "accepted" },
      ]);
      editor.insertText("new source before preparation finishes");
      await initial;
      assert.equal(events.length, 0);

      await session.processWorkspaceDiagnosticItems([
        { uri, version: null, kind: "unchanged", resultId: "unchanged" },
      ]);
      assert.deepEqual(session.previousWorkspaceDiagnosticResultIds(), [
        { uri, value: "unchanged" },
      ]);
      assert.equal(events.length, 1);
      assert.deepEqual(events[0].event.diagnostics, items);
      assert.equal(events[0].event.omittedCount, DOCUMENT_LIMIT);
    });

    it("republishes retained pending diagnostics after an unrelated registration changes", async () => {
      session.diagnosticTimers = new Map();
      session.diagnosticProviders = () => [];
      session.refreshDiagnostics = () => {};
      const published = Promise.withResolvers();
      session.manager.publishDiagnostics = (_session, event) => {
        published.resolve(event);
        return true;
      };
      const items = large();
      const pending = publish([...items, ...items]);
      session.resetDiagnosticPullState(["unrelated"]);
      assert.equal(await pending, false);
      const event = await published.promise;
      assert.deepEqual(event.diagnostics, items);
      assert.equal(event.omittedCount, DOCUMENT_LIMIT);
    });

    it("rejects even an unversioned report after its open buffer changes", async () => {
      editor = lumine.workspace.buildTextEditor();
      const document = session.documents.get(C.uriKey(uri));
      document.editor = editor;
      const pending = publish(large(), null);
      editor.insertText("new source before the LSP version flush");
      assert.equal(document.version, 3);
      assert.equal(await pending, false);
      assert.equal(events.length, 0);
      assert.equal(session.diagnosticPublications.size, 0);
    });

    it("rejects pending work after the document version or owner changes", async () => {
      const document = session.documents.get(C.uriKey(uri));
      const changed = publish(large(), null);
      document.version++;
      assert.equal(await changed, false);
      const closed = publish(large(), null);
      session.documents.delete(C.uriKey(uri));
      assert.equal(await closed, false);
      session.documents.set(C.uriKey(uri), document);
      const replaced = publish(large(), null);
      session.documents.set(C.uriKey(uri), { ...document });
      assert.equal(await replaced, false);
      assert.equal(events.length, 0);
    });

    it("does not publish after adapter removal or session disposal", async () => {
      session.adapter = { id: "test" };
      session.manager.adapters = new Map([["test", session.adapter]]);
      const removed = publish(large());
      session.manager.adapters.delete("test");
      assert.equal(await removed, false);
      session.manager.adapters.set("test", session.adapter);
      const stopped = publish(large());
      session.disposeDiagnosticPullState();
      assert.equal(await stopped, false);
      assert.equal(events.length, 0);
    });

    it("cancels as soon as stopping begins, before asynchronous shutdown finishes", async () => {
      session.emitter = { emit() {} };
      session.manager.didChangeSession = () => {};
      const pending = publish(large());
      session.setState("stopping");
      assert.equal(session.diagnosticPublications.size, 0);
      assert.equal(await pending, false);
      assert.equal(events.length, 0);
    });

    it("rejects work whose notebook version or document projection changed", async () => {
      const document = session.documents.get(C.uriKey(uri));
      document.notebook = { version: 1 };
      const notebook = publish(large(), null);
      document.notebook.version++;
      assert.equal(await notebook, false);
      const projection = publish(large(), null);
      document.projection = {};
      assert.equal(await projection, false);
      assert.equal(events.length, 0);
    });

    it("keeps a report retryable if the same projection expires during preparation", async () => {
      const document = session.documents.get(C.uriKey(uri));
      let current = true;
      document.projection = { isCurrent: () => current };
      const pending = publish(large());
      await Promise.resolve();
      current = false;
      assert.equal(await pending, false);
      assert.equal(events.length, 0);
      const unchanged = { kind: "unchanged" };
      assert.equal(session.cacheDiagnosticReport(uri, unchanged, 3, "static", "document"), false);
      document.projection = { isCurrent: () => true };
      assert.equal(session.diagnosticReportChanges(uri, unchanged, 3, "static", "document"), true);
      assert.equal(await session.publishDiagnosticReport(uri, unchanged, 3), true);
      assert.equal(events.length, 1);
      assert.equal(events[0].event.diagnostics.length, DOCUMENT_LIMIT);
    });

    it("cancels pending work when its cached report is cleared", async () => {
      const pending = publish(large());
      session.clearDiagnosticReportsForUri(uri);
      assert.equal(await pending, false);
      assert.equal(events.length, 0);
      assert.equal(session.diagnosticPublications.size, 0);
    });

    it("observes clone failure while preserving the explicit caller's rejection", async () => {
      const failure = new Error("clone failed");
      const items = large();
      Object.defineProperty(items[5], "data", {
        enumerable: true,
        get() {
          throw failure;
        },
      });
      session.manager.log = mock.fn(() => {
        throw new Error("log failed");
      });
      let caught;
      try {
        await publish(items);
      } catch (error) {
        caught = error;
      }
      assert.equal(caught, failure);
      assert.notEqual(session.manager.log.mock.callCount(), 0);
      assert.equal(events.length, 0);
      assert.equal(session.diagnosticPublications.size, 0);
    });

    it("owns publication and asynchronous log failures without hiding rejection from callers", async () => {
      const failure = new Error("consumer failed");
      session.manager.publishDiagnostics = () => {
        throw failure;
      };
      session.manager.log = mock.fn(() => Promise.reject(new Error("log failed")));
      let caught;
      try {
        await publish(large());
      } catch (error) {
        caught = error;
      }
      assert.equal(caught, failure);
      assert.notEqual(session.manager.log.mock.callCount(), 0);
      assert.equal(session.diagnosticPublications.size, 0);
      await new Promise(setImmediate);
    });
  });
});
