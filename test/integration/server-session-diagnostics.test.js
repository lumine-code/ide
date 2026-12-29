const { it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const C = require("../../lib/protocol/converters");
const { DOCUMENT_LIMIT } = require("../../lib/diagnostics/diagnostic-budget");
const { useServerFixture, receivedMessages } = require("../../spec/helpers/server-fixture");

const fixture = useServerFixture();

it("keeps the previous diagnostics while a replacement projection is pending", async () => {
  const file = path.join(fixture.tempDir, "example.js");
  fs.writeFileSync(file, "bad()");
  const uri = C.pathToUri(file);
  const requested = Promise.withResolvers();
  const release = Promise.withResolvers();
  let expired = false;
  const session = await fixture.startSession(
    { capabilities: { textDocumentSync: 2 } },
    {
      async getDocumentProjection(editor) {
        const revision = editor.getBuffer().getTextRevision();
        const text = editor.getText();
        if (text === "new()") {
          requested.resolve();
          await release.promise;
        }
        return {
          text,
          isCurrent: () => !expired && editor.getBuffer().getTextRevision() === revision,
          fromServerRange: (range) => range,
        };
      },
    },
  );
  const editor = await lumine.workspace.open(file);
  await session.openEditor(editor);
  const document = session.documents.get(uri);
  const { manager } = fixture;
  const reports = [];
  manager.onDidPublishDiagnostics(({ diagnostics }) =>
    reports.push(diagnostics.map(({ message }) => message)),
  );
  const push = (message) =>
    manager.publishDiagnostics(session, {
      uri,
      diagnostics: message
        ? [{ message, range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } } }]
        : [],
    });
  assert.equal(push("accepted"), true);
  editor.setText("new()");
  try {
    await requested.promise;
    assert.equal(push("obsolete"), false);
    assert.deepEqual(reports, [["accepted"]]);
    assert.equal(manager.diagnosticsFor(session, uri)[0].message, "accepted");
    const raw = session.diagnosticReports.get(C.uriKey(uri)).sources.get("push").push;
    assert.equal(raw.items[0].message, "accepted");
  } finally {
    release.resolve();
  }
  await session.waitForDocumentSync(document);
  assert.equal(push("new"), true);
  session.adapter.transformDiagnostics = (items) => {
    expired = true;
    return items;
  };
  assert.equal(push("expired during transform"), false);
  assert.equal(manager.diagnosticsFor(session, uri)[0].message, "new");
  assert.equal(push(null), true);
  assert.deepEqual(reports, [["accepted"], ["new"], []]);
});

it("pulls, refreshes, and clears diagnostics for a pull-only server", async () => {
  const filePath = path.join(fixture.tempDir, "diagnostic.js");
  const uri = require("url").pathToFileURL(filePath).href;
  fs.writeFileSync(filePath, "const broken = ;\n");
  const diagnostic = {
    range: {
      start: { line: 0, character: 15 },
      end: { line: 0, character: 16 },
    },
    severity: 1,
    message: "Expression expected.",
  };
  const session = await fixture.startSession({
    capabilities: { textDocumentSync: 2, diagnosticProvider: { identifier: "fake" } },
    responseSequences: {
      "textDocument/diagnostic": [
        { kind: "full", resultId: "one", items: [diagnostic] },
        { kind: "unchanged", resultId: "one" },
        { kind: "full", resultId: "two", items: [] },
      ],
    },
  });
  const editor = await lumine.workspace.open(filePath);
  await session.openEditor(editor);

  await globalThis.conditionPromise(
    () => fixture.manager.diagnosticsFor(session, uri).length === 1,
  );
  let received = await receivedMessages(session);
  let requests = received.filter((message) => message.method === "textDocument/diagnostic");
  assert.equal(requests.length, 1);
  assert.equal(requests[0].params.identifier, "fake");

  await session.request("test/notify", {
    jsonrpc: "2.0",
    id: 997,
    method: "workspace/diagnostic/refresh",
  });
  await globalThis.conditionPromise(
    async () =>
      (await receivedMessages(session)).filter(
        (message) => message.method === "textDocument/diagnostic",
      ).length > 1,
  );
  received = await receivedMessages(session);
  requests = received.filter((message) => message.method === "textDocument/diagnostic");
  assert.equal(requests.at(-1).params.previousResultId, "one");
  assert.deepEqual(fixture.manager.diagnosticsFor(session, uri), [diagnostic]);

  editor.setText("const fixed = true;\n");
  await globalThis.conditionPromise(async () => {
    const messages = await receivedMessages(session);
    return messages.filter(({ method }) => method === "textDocument/diagnostic").length > 2;
  });
  await globalThis.conditionPromise(
    () => fixture.manager.diagnosticsFor(session, uri).length === 0,
  );

  session.detachEditor(editor);
  assert.deepEqual(fixture.manager.diagnosticsFor(session, uri), []);
});

it("pulls workspace diagnostics with previous result ids", async () => {
  const uri = C.pathToUri(path.join(fixture.tempDir, "workspace-error.js"));
  const diagnostic = {
    range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
    message: "workspace error",
  };
  const session = await fixture.startSession({
    capabilities: {
      diagnosticProvider: { identifier: "workspace", workspaceDiagnostics: true },
    },
    responseSequences: {
      "workspace/diagnostic": [
        { items: [{ uri, version: null, kind: "full", resultId: "w1", items: [diagnostic] }] },
        { items: [{ uri, version: null, kind: "unchanged", resultId: "w2" }] },
      ],
    },
  });
  await globalThis.conditionPromise(
    () => fixture.manager.diagnosticsFor(session, uri).length === 1,
  );

  session.refreshDiagnostics();
  await globalThis.conditionPromise(async () => {
    const received = await receivedMessages(session);
    return received.filter(({ method }) => method === "workspace/diagnostic").length >= 2;
  });

  const requests = (await receivedMessages(session)).filter(
    ({ method }) => method === "workspace/diagnostic",
  );
  assert.equal(requests[0].params.identifier, "workspace");
  assert.deepEqual(requests[0].params.previousResultIds, []);
  assert.deepEqual(requests[1].params.previousResultIds, [{ uri, value: "w1" }]);
  assert.deepEqual(fixture.manager.diagnosticsFor(session, uri), [diagnostic]);
  assert.deepEqual(session.previousWorkspaceDiagnosticResultIds(), [{ uri, value: "w2" }]);
});

it("keeps truncated pull diagnostics and their result ID until the server replaces them", async () => {
  const filePath = path.join(fixture.tempDir, "truncated-pull.js");
  const uri = C.pathToUri(filePath);
  fs.writeFileSync(filePath, "const broken = ;\n");
  const items = [
    ...Array(DOCUMENT_LIMIT).fill({ message: "hint", severity: 4 }),
    { message: "error" },
  ];
  const session = await fixture.startSession({
    capabilities: { textDocumentSync: 2, diagnosticProvider: {} },
    responseSequences: {
      "textDocument/diagnostic": [
        { kind: "full", resultId: "full", items },
        { kind: "unchanged", resultId: "same" },
        { kind: "full", resultId: "clear", items: [] },
      ],
    },
  });
  fixture.manager.adapters.set(session.adapter.id, session.adapter);
  const editor = await lumine.workspace.open(filePath);
  await session.openEditor(editor);
  const entry = () => fixture.manager.diagnostics.get(session)?.get(C.uriKey(uri));
  const document = session.documents.get(C.uriKey(uri));
  await globalThis.conditionPromise(() => entry()?.omittedCount === 1);
  assert.equal(entry().diagnostics.length, DOCUMENT_LIMIT);
  assert.deepEqual(entry().diagnostics.at(-1), { message: "error" });
  const initial = entry();

  await session.pullDiagnostics(document);
  assert.equal(entry(), initial);
  assert.equal(document.diagnosticResultId, "same");

  await session.pullDiagnostics(document);
  assert.deepEqual(entry().diagnostics, []);
  assert.equal(entry().omittedCount, 0);
  const requests = (await receivedMessages(session)).filter(
    ({ method }) => method === "textDocument/diagnostic",
  );
  assert.deepEqual(
    requests.map(({ params }) => params.previousResultId),
    [undefined, "full", "same"],
  );
});

it("retries cancelled diagnostics unless the server declines another request", async () => {
  const filePath = path.join(fixture.tempDir, "retry.js");
  const uri = C.pathToUri(filePath);
  fs.writeFileSync(filePath, "const value = 1;\n");
  const session = await fixture.startSession({
    capabilities: { textDocumentSync: 2, diagnosticProvider: { identifier: "retry" } },
    errorSequencesByIdentifier: {
      "textDocument/diagnostic": {
        retry: [
          { code: -32802, message: "Loading project" },
          null,
          { code: -32802, message: "No retry", data: { retriggerRequest: false } },
        ],
      },
    },
    responses: { "textDocument/diagnostic": { kind: "full", resultId: "first", items: [] } },
  });
  const editor = await lumine.workspace.open(filePath);
  await session.openEditor(editor);
  const document = session.documents.get(uri);
  await globalThis.conditionPromise(() => document.diagnosticResultId === "first");
  await session.pullDiagnostics(document);
  const requests = (await receivedMessages(session)).filter(
    ({ method }) => method === "textDocument/diagnostic",
  );
  assert.deepEqual(
    requests.map(({ params }) => params.previousResultId),
    [undefined, undefined, "first"],
  );
});

it("retries workspace diagnostics with a fresh token and already accepted partial result IDs", async () => {
  const uri = C.pathToUri(path.join(fixture.tempDir, "retry-workspace.js"));
  const session = await fixture.startSession({
    capabilities: { diagnosticProvider: { identifier: "retry", workspaceDiagnostics: true } },
    errorSequencesByIdentifier: {
      "workspace/diagnostic": { retry: [{ code: -32802, message: "Loading project" }, null] },
    },
    workspaceDiagnosticPartialsByIdentifier: {
      retry: [
        { items: [{ uri, version: null, kind: "full", resultId: "partial", items: [] }] },
        null,
      ],
    },
    responses: { "workspace/diagnostic": { items: [] } },
  });
  await globalThis.conditionPromise(async () => {
    const requests = (await receivedMessages(session)).filter(
      ({ method }) => method === "workspace/diagnostic",
    );
    return requests.length === 2 && !session.workspaceDiagnosticPromise;
  });
  const requests = (await receivedMessages(session)).filter(
    ({ method }) => method === "workspace/diagnostic",
  );
  assert.deepEqual(requests[0].params.previousResultIds, []);
  assert.deepEqual(requests[1].params.previousResultIds, [{ uri, value: "partial" }]);
  assert.notEqual(requests[1].params.partialResultToken, requests[0].params.partialResultToken);
});

it("bounds previous workspace diagnostic IDs without evicting accepted results", async () => {
  const session = await fixture.startSession({
    responses: { "workspace/diagnostic": { items: [] } },
  });
  session.capabilities.diagnosticProvider = { workspaceDiagnostics: true };
  const ids = session.workspaceDiagnosticState().resultIds;
  for (let index = 0; index < 17_000; index++) {
    const uri = `file:///workspace/${index}.js`;
    ids.set(uri, { uri, value: `report-${index}` });
  }
  await session.pullWorkspaceDiagnostics();
  const request = (await receivedMessages(session)).find(
    ({ method }) => method === "workspace/diagnostic",
  );
  assert.ok(request.params.previousResultIds.length > 16_000);
  assert.ok(request.params.previousResultIds.length < ids.size);
  assert.equal(ids.size, 17_000);
  assert.equal(session.connection.disposed, false);
});

it("publishes partial workspace diagnostic reports through the same funnel", async () => {
  const uri = C.pathToUri(path.join(fixture.tempDir, "partial-error.js"));
  const diagnostic = {
    range: { start: { line: 1, character: 0 }, end: { line: 1, character: 1 } },
    message: "partial error",
  };
  const session = await fixture.startSession({
    capabilities: { diagnosticProvider: { workspaceDiagnostics: true } },
    workspaceDiagnosticPartial: {
      items: [{ uri, version: null, kind: "full", resultId: "partial", items: [diagnostic] }],
    },
    responses: { "workspace/diagnostic": { items: [] } },
  });

  await globalThis.conditionPromise(
    () => fixture.manager.diagnosticsFor(session, uri).length === 1,
  );

  assert.deepEqual(fixture.manager.diagnosticsFor(session, uri), [diagnostic]);
  assert.deepEqual(session.previousWorkspaceDiagnosticResultIds(), [{ uri, value: "partial" }]);
});

it("starts workspace diagnostics from a dynamic diagnostic registration", async () => {
  const uri = C.pathToUri(path.join(fixture.tempDir, "dynamic-workspace-error.js"));
  const session = await fixture.startSession({
    responses: {
      "workspace/diagnostic": {
        items: [{ uri, version: null, kind: "full", resultId: "dynamic", items: [] }],
      },
    },
  });
  await session.request("test/notify", {
    jsonrpc: "2.0",
    id: 991,
    method: "client/registerCapability",
    params: {
      registrations: [
        {
          id: "dynamic-diagnostics",
          method: "textDocument/diagnostic",
          registerOptions: {
            identifier: "dynamic-workspace",
            workspaceDiagnostics: true,
          },
        },
      ],
    },
  });

  await globalThis.conditionPromise(async () =>
    (await receivedMessages(session)).some(
      ({ method, params }) =>
        method === "workspace/diagnostic" && params.identifier === "dynamic-workspace",
    ),
  );
  assert.deepEqual(session.previousWorkspaceDiagnosticResultIds(), [{ uri, value: "dynamic" }]);
});

it("uses a dynamic diagnostic identifier and clears its report when the document closes", async () => {
  const filePath = path.join(fixture.tempDir, "dynamic-document-error.js");
  const uri = C.pathToUri(filePath);
  fs.writeFileSync(filePath, "bad();\n");
  const diagnostic = {
    range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } },
    message: "bad call",
  };
  const session = await fixture.startSession({
    capabilities: { textDocumentSync: 2 },
    responses: {
      "textDocument/diagnostic": { kind: "full", resultId: "dynamic-1", items: [diagnostic] },
    },
  });
  const editor = await lumine.workspace.open(filePath);
  await session.openEditor(editor);
  await session.request("test/notify", {
    jsonrpc: "2.0",
    id: 992,
    method: "client/registerCapability",
    params: {
      registrations: [
        {
          id: "dynamic-document-diagnostics",
          method: "textDocument/diagnostic",
          registerOptions: { identifier: "dynamic-document" },
        },
      ],
    },
  });

  await globalThis.conditionPromise(
    () => fixture.manager.diagnosticsFor(session, uri).length === 1,
  );
  const pull = (await receivedMessages(session)).find(
    ({ method, params }) =>
      method === "textDocument/diagnostic" && params.identifier === "dynamic-document",
  );
  assert.notEqual(pull, undefined);

  editor.destroy();
  assert.deepEqual(fixture.manager.diagnosticsFor(session, uri), []);
});

it("does not reuse diagnostic result ids after a dynamic provider is replaced", async () => {
  const filePath = path.join(fixture.tempDir, "dynamic-provider-change.js");
  const uri = C.pathToUri(filePath);
  fs.writeFileSync(filePath, "bad();\n");
  const session = await fixture.startSession({
    capabilities: { textDocumentSync: 2 },
    responseSequences: {
      "textDocument/diagnostic": [
        { kind: "full", resultId: "provider-one-result", items: [] },
        { kind: "full", resultId: "provider-two-result", items: [] },
      ],
    },
  });
  const editor = await lumine.workspace.open(filePath);
  await session.openEditor(editor);
  const registration = (id, identifier) => ({
    jsonrpc: "2.0",
    id,
    method: "client/registerCapability",
    params: {
      registrations: [
        {
          id: `diagnostics-${identifier}`,
          method: "textDocument/diagnostic",
          registerOptions: { identifier },
        },
      ],
    },
  });
  await session.request("test/notify", registration(993, "provider-one"));
  await globalThis.conditionPromise(() =>
    [...session.documents.values()].some(
      (document) => document.diagnosticResultId === "provider-one-result",
    ),
  );
  session.workspaceDiagnosticResultIds.set("old", { uri: "file:///old", value: "old" });
  const pushed = {
    range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } },
    message: "pushed independently",
  };
  fixture.manager.publishDiagnostics(session, { uri, diagnostics: [pushed] });

  await session.request("test/notify", {
    jsonrpc: "2.0",
    id: 994,
    method: "client/unregisterCapability",
    params: {
      unregisterations: [{ id: "diagnostics-provider-one", method: "textDocument/diagnostic" }],
    },
  });
  assert.deepEqual(fixture.manager.diagnosticsFor(session, uri), [pushed]);
  await session.request("test/notify", registration(995, "provider-two"));

  await globalThis.conditionPromise(async () =>
    (await receivedMessages(session)).some(
      ({ method, params }) =>
        method === "textDocument/diagnostic" && params.identifier === "provider-two",
    ),
  );
  const second = (await receivedMessages(session)).find(
    ({ method, params }) =>
      method === "textDocument/diagnostic" && params.identifier === "provider-two",
  );
  assert.equal(second.params.previousResultId, undefined);
  assert.equal(session.workspaceDiagnosticResultIds.size, 0);
});

it("hands a pulled diagnostic report to the adapter with the editor it belongs to", async () => {
  const filePath = path.join(fixture.tempDir, "filtered.js");
  fs.writeFileSync(filePath, "one\n");
  const contexts = [];
  const session = await fixture.startSession(
    {
      capabilities: { textDocumentSync: 2, diagnosticProvider: {} },
      responses: {
        "textDocument/diagnostic": {
          kind: "full",
          items: [{ message: "dropped", code: 521 }, { message: "kept" }],
        },
      },
    },
    {
      transformDiagnostics: (diagnostics, context) => {
        contexts.push(context);
        return diagnostics.filter(({ code }) => code !== 521);
      },
    },
  );
  const editor = await lumine.workspace.open(filePath);
  await session.openEditor(editor);
  await globalThis.conditionPromise(
    () => contexts.length > 0,
    "the adapter to receive a diagnostic report",
  );

  assert.deepEqual(
    fixture.manager.diagnosticsFor(session, session.documents.values().next().value.uri),
    [{ message: "kept" }],
  );
  assert.equal(contexts[0].editor, editor);
  assert.equal(contexts[0].session, session);
  assert.ok(contexts[0].uri.includes("filtered.js"));
});

it("keeps adapter replacements within the admitted diagnostic slots", async () => {
  const uri = C.pathToUri(path.join(fixture.tempDir, "transformed-diagnostics.js"));
  const session = await fixture.startSession(
    {},
    {
      transformDiagnostics(items) {
        items.push({ message: "error replacing a hint", severity: 1 });
        return items;
      },
    },
  );
  assert.equal(
    fixture.manager.publishDiagnostics(session, {
      uri,
      diagnostics: [{ message: "hint", severity: 4 }],
    }),
    true,
  );
  const entry = fixture.manager.diagnostics.get(session).get(C.uriKey(uri));
  assert.deepEqual(entry.diagnostics, [{ message: "error replacing a hint", severity: 1 }]);
  assert.equal(entry.omittedCount, 1);
});
