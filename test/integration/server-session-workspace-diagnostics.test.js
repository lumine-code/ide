const { it, mock } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const path = require("node:path");
const fs = require("node:fs");
const ServerSession = require("../../lib/server-session");
const C = require("../../lib/protocol/converters");
const { DOCUMENT_LIMIT, WORKSPACE_LIMIT } = require("../../lib/diagnostics/diagnostic-budget");
const { useServerFixture, receivedMessages } = require("../../spec/helpers/server-fixture");

const fixture = useServerFixture();

it("pulls workspace diagnostics when they are enabled in any grammar scope", async () => {
  const adapter = {
    id: "ide-a",
    displayName: "Scoped",
    grammarScopes: ["source.js"],
    resolveServer: async () => null,
  };
  const session = new ServerSession(fixture.manager, adapter, fixture.tempDir, {});
  session.state = "running";
  session.capabilities = { diagnosticProvider: { workspaceDiagnostics: true } };
  lumine.config.set("ide-a.features.diagnostics", false);
  lumine.config.set("ide-a.features.diagnostics", true, { scopeSelector: ".source.js" });

  assert.equal(session.supportsWorkspaceDiagnostics(), true);
  const selectGrammarAsyncResult = { scopeName: "source.js" };
  mock.method(lumine.grammars, "selectGrammarAsync", async () => selectGrammarAsyncResult);
  assert.equal(
    await fixture.manager.featureEnabledForPath(adapter, "diagnostics", "unopened.js"),
    true,
  );

  lumine.config.unset("ide-a.features.diagnostics", { scopeSelector: ".source.js" });
  lumine.config.unset("ide-a.features.diagnostics");
});

it("keeps document and workspace diagnostic result ids in separate streams", async () => {
  const uri = C.pathToUri(path.join(fixture.tempDir, "separate-result-ids.js"));
  const session = fixture.createSession();
  session.state = "running";
  session.publishDiagnosticReport(uri, { kind: "full", resultId: "document-1", items: [] });
  assert.deepEqual(session.previousWorkspaceDiagnosticResultIds(), []);

  await session.processWorkspaceDiagnosticItems([
    { uri, version: null, kind: "full", resultId: "workspace-1", items: [] },
  ]);

  assert.deepEqual(session.previousWorkspaceDiagnosticResultIds(), [{ uri, value: "workspace-1" }]);

  session.workspaceDiagnosticResultIds.clear();
  session.documents.set(C.uriKey(uri), { uri, version: 2, subscriptions: { dispose() {} } });
  await session.processWorkspaceDiagnosticItems([
    { uri, version: 1, kind: "full", resultId: "stale-workspace", items: [] },
  ]);
  assert.deepEqual(session.previousWorkspaceDiagnosticResultIds(), []);
});

it("holds one workspace budget across partial batches, providers and unchanged refreshes", async () => {
  const session = fixture.createSession();
  session.state = "running";
  fixture.manager.adapters.set(session.adapter.id, session.adapter);
  const report = (index, size = DOCUMENT_LIMIT) => ({
    uri: C.pathToUri(path.join(fixture.tempDir, `workspace-budget-${index}.js`)),
    kind: "full",
    resultId: `workspace-${index}`,
    items: Array(size).fill({ message: `diagnostic ${index}` }),
  });
  const reports = Array.from({ length: WORKSPACE_LIMIT / DOCUMENT_LIMIT }, (_, index) =>
    report(index),
  );
  const first = reports[0];
  const overflow = report("overflow");
  const entry = (uri) => fixture.manager.diagnostics.get(session)?.get(C.uriKey(uri));
  await session.processWorkspaceDiagnosticItems(reports.slice(0, 1));
  await session.processWorkspaceDiagnosticItems(reports.slice(1), "dynamic:other");
  await session.processWorkspaceDiagnosticItems([overflow]);
  assert.equal(session.workspaceDiagnosticItemCount, WORKSPACE_LIMIT);
  assert.deepEqual(entry(overflow.uri).diagnostics, []);
  assert.equal(entry(overflow.uri).omittedCount, DOCUMENT_LIMIT);
  assert.ok(
    session.previousWorkspaceDiagnosticResultIds("static").some((item) =>
      isDeepStrictEqual(item, {
        uri: overflow.uri,
        value: overflow.resultId,
      }),
    ),
  );

  // At capacity, a full replacement can reuse its own slots and free the rest.
  await session.processWorkspaceDiagnosticItems([{ ...first, items: [{ message: "new" }] }]);
  assert.deepEqual(entry(first.uri).diagnostics, [{ message: "new" }]);
  assert.equal(session.workspaceDiagnosticItemCount, WORKSPACE_LIMIT - DOCUMENT_LIMIT + 1);
  const unchanged = { uri: overflow.uri, kind: "unchanged", resultId: "still-overflow" };
  const admitted = entry(overflow.uri);
  await session.processWorkspaceDiagnosticItems([unchanged]);
  await session.processWorkspaceDiagnosticItems([overflow], "static", () => false);
  assert.equal(entry(overflow.uri), admitted);
  assert.ok(
    session.previousWorkspaceDiagnosticResultIds("static").some((item) =>
      isDeepStrictEqual(item, {
        uri: overflow.uri,
        value: unchanged.resultId,
      }),
    ),
  );

  session.clearDiagnosticReportsForUri(first.uri);
  await session.processWorkspaceDiagnosticItems([overflow]);
  assert.equal(entry(overflow.uri).diagnostics.length, DOCUMENT_LIMIT);
  assert.equal(entry(overflow.uri).omittedCount, 0);
  assert.equal(session.workspaceDiagnosticItemCount, WORKSPACE_LIMIT);
  session.resetDiagnosticPullState(["other"]);
  assert.equal(session.workspaceDiagnosticItemCount, DOCUMENT_LIMIT);
  assert.deepEqual(session.previousWorkspaceDiagnosticResultIds(), [
    { uri: overflow.uri, value: overflow.resultId },
  ]);
});

it("yields during workspace bursts while preserving ordered result IDs", async () => {
  const session = fixture.createSession();
  session.state = "running";
  const reports = Array.from({ length: 10000 }, (_, index) => ({
    uri: C.pathToUri(path.join(fixture.tempDir, `workspace-${index}.js`)),
    version: null,
    kind: "full",
    resultId: `result-${index}`,
    items: [],
  }));
  let observedCount;
  const heartbeat = new Promise((resolve) =>
    setImmediate(() => {
      observedCount = session.diagnosticReports.size;
      resolve();
    }),
  );
  const first = session.processWorkspaceDiagnosticItems(reports);
  const next = session.processWorkspaceDiagnosticItems([
    { uri: reports[0].uri, version: null, kind: "unchanged", resultId: "latest" },
  ]);
  await heartbeat;
  assert.ok(observedCount < reports.length);
  await Promise.all([first, next]);
  assert.equal(session.previousWorkspaceDiagnosticResultIds().length, reports.length);
  assert.equal(
    session.workspaceDiagnosticStates.get("static").resultIds.get(C.uriKey(reports[0].uri)).value,
    "latest",
  );
});

it("abandons remaining workspace slices after diagnostic teardown", async () => {
  const session = fixture.createSession();
  session.state = "running";
  const reports = Array.from({ length: 10000 }, (_, index) => ({
    uri: C.pathToUri(path.join(fixture.tempDir, `retired-${index}.js`)),
    kind: "full",
    resultId: `retired-${index}`,
    items: [],
  }));
  const pending = session.processWorkspaceDiagnosticItems(reports);
  session.disposeDiagnosticPullState();
  fixture.manager.clearDiagnosticsForSession(session);
  await pending;
  assert.equal(session.diagnosticReports.size, 0);
  assert.deepEqual(session.previousWorkspaceDiagnosticResultIds(), []);
  assert.deepEqual(fixture.manager.allDiagnostics(), []);
});

it("stores accepted reports before a feature switch cancels a workspace slice", async () => {
  const session = fixture.createSession();
  session.state = "running";
  const reports = Array.from({ length: 10000 }, (_, index) => ({
    uri: C.pathToUri(path.join(fixture.tempDir, `cancel-switch-${index}.js`)),
    kind: "full",
    resultId: `switch-${index}`,
    items: [{ message: `error-${index}` }],
  }));
  let enabled = true;
  const pending = session.processWorkspaceDiagnosticItems(reports, "static", () => enabled);
  enabled = false;
  await pending;
  const accepted = session.previousWorkspaceDiagnosticResultIds();
  assert.ok(accepted.length > 0);
  assert.ok(accepted.length < reports.length);
  for (const { uri } of accepted)
    assert.equal(fixture.manager.diagnosticsFor(session, uri).length, 1);
  enabled = true;
  await session.processWorkspaceDiagnosticItems(
    accepted.map(({ uri, value }) => ({
      uri,
      kind: "unchanged",
      resultId: value,
    })),
    "static",
    () => enabled,
  );
  assert.deepEqual(fixture.manager.diagnosticsFor(session, reports[0].uri), [
    { message: "error-0" },
  ]);
});

it("does not pull diagnostics while the adapter feature is disabled", async () => {
  const filePath = path.join(fixture.tempDir, "quiet.js");
  fs.writeFileSync(filePath, "const fine = true;\n");
  const session = await fixture.startSession(
    {
      capabilities: { textDocumentSync: 2, diagnosticProvider: {} },
      responses: {
        "textDocument/diagnostic": { kind: "full", items: [] },
      },
    },
    { features: { diagnostics: false } },
  );
  const editor = await lumine.workspace.open(filePath);
  await session.openEditor(editor);
  await globalThis.timeoutPromise(250);

  const received = await receivedMessages(session);
  assert.equal(
    received.some(({ method }) => method === "textDocument/diagnostic"),
    false,
  );
});
