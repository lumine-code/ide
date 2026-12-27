const { describe, it, beforeEach, afterEach, mock } = require("node:test");
const assert = require("node:assert/strict");
const LanguageServerManager = require("../../lib/language-server-manager");
const C = require("../../lib/protocol/converters");

describe("LanguageServerManager diagnostics", () => {
  let manager;
  let session;
  const uri = "file:///project/main.test";

  beforeEach(() => {
    manager = new LanguageServerManager();
    // Keyed the way a real session keys it, so a server's own spelling of the
    // same file finds this document.
    session = { documents: new Map([[C.uriKey(uri), { version: 4 }]]) };
  });

  afterEach(() => manager.deactivate());

  it("accepts diagnostics for the current document version", () => {
    manager.publishDiagnostics(session, { uri, version: 4, diagnostics: [{ message: "current" }] });
    assert.equal(manager.diagnosticsFor(session, uri)[0].message, "current");
  });

  it("drops versioned diagnostics for any other document snapshot", () => {
    const published = mock.fn();
    manager.onDidPublishDiagnostics(published);
    manager.publishDiagnostics(session, { uri, version: 3, diagnostics: [{ message: "old" }] });
    manager.publishDiagnostics(session, { uri, version: 5, diagnostics: [{ message: "future" }] });

    assert.deepEqual(manager.diagnosticsFor(session, uri), []);
    assert.equal(published.mock.callCount(), 0);
  });

  it("accepts unversioned diagnostics and diagnostics for unopened files", () => {
    manager.publishDiagnostics(session, { uri, diagnostics: [{ message: "unversioned" }] });
    const unopened = "file:///project/other.test";
    manager.publishDiagnostics(session, {
      uri: unopened,
      version: 12,
      diagnostics: [{ message: "workspace" }],
    });

    assert.equal(manager.diagnosticsFor(session, uri)[0].message, "unversioned");
    assert.equal(manager.diagnosticsFor(session, unopened)[0].message, "workspace");
  });

  it("finds them again under the client's spelling of the same file", () => {
    // Pyright echoes `file:///c%3A/…DEMOUS~1/…` for the
    // `file:///C:/…DEMOUS%7E1/…` it was given. Stored under one and looked up
    // under the other, every lookup came back empty — which is what the
    // intentions provider reads to give a server the diagnostic it should fix,
    // so quick fixes were offered no context at all.
    const fromClient = "file:///C:/Users/DEMOUS%7E1/project/greeter.py";
    const fromServer = "file:///c%3A/Users/DEMOUS~1/project/greeter.py";
    const windows = { documents: new Map([[C.uriKey(fromClient), { version: 1 }]]) };

    manager.publishDiagnostics(windows, {
      uri: fromServer,
      diagnostics: [{ message: '"Path" is not defined' }],
    });

    assert.equal(manager.diagnosticsFor(windows, fromClient)[0].message, '"Path" is not defined');
    assert.deepEqual(manager.diagnosticCountFor(windows), { total: 1, files: 1 });
  });

  it("reports the server's own spelling back to consumers", () => {
    // The linter turns the URI it receives into a file path, so rewriting it to
    // the canonical key would hand it something that is not a URI at all.
    const published = [];
    manager.onDidPublishDiagnostics((event) => published.push(event.uri));
    const fromServer = "file:///c%3A/Users/DEMOUS~1/project/greeter.py";
    const windows = { documents: new Map() };

    manager.publishDiagnostics(windows, { uri: fromServer, diagnostics: [{ message: "x" }] });
    manager.clearDiagnosticsForSession(windows);

    assert.deepEqual(published, [fromServer, fromServer]);
  });

  it("lets the adapter have the last word on what its server reported", () => {
    // ide-json drops "Comments are not permitted in JSON" this way, rather than
    // hiding the comments from the server and having to put them back into
    // every edit that comes home.
    const seen = [];
    const filtered = {
      ...session,
      transformDiagnostics: (diagnostics, publishedUri, document) => {
        seen.push({ uri: publishedUri, version: document?.version });
        return diagnostics.filter(({ code }) => code !== 521);
      },
    };
    const published = [];
    manager.onDidPublishDiagnostics((event) => published.push(event.diagnostics));

    manager.publishDiagnostics(filtered, {
      uri,
      version: 4,
      diagnostics: [{ message: "Comments are not permitted in JSON.", code: 521 }, { code: 519 }],
    });

    // Stored, emitted and counted all read the filtered list: nothing keeps an
    // unfiltered copy that a consumer could reach instead.
    assert.deepEqual(manager.diagnosticsFor(filtered, uri), [{ code: 519 }]);
    assert.deepEqual(published, [[{ code: 519 }]]);
    assert.deepEqual(manager.diagnosticCountFor(filtered), { total: 1, files: 1 });
    assert.deepEqual(seen, [{ uri, version: 4 }]);
  });

  it("publishes what the server sent when no adapter filters it", () => {
    const untouched = { ...session, transformDiagnostics: () => undefined };
    manager.publishDiagnostics(untouched, { uri, version: 4, diagnostics: [{ code: 519 }] });
    assert.deepEqual(manager.diagnosticsFor(untouched, uri), [{ code: 519 }]);
  });
});

describe("LanguageServerManager server messages", () => {
  let manager, session;
  beforeEach(() => {
    manager = new LanguageServerManager();
    session = { adapter: { id: "test", displayName: "Test Language Server" } };
    mock.method(lumine.notifications, "addError", () => {});
    mock.method(lumine.notifications, "addWarning", () => {});
  });
  afterEach(() => manager.deactivate());

  it("keeps the server and its message in literal details", () => {
    manager.showMessage(2, "Configuration file reloaded.", session);
    const [message, options] = lumine.notifications.addWarning.mock.calls.at(-1).arguments;
    assert.equal(message, "Language server warning");
    assert.deepEqual(options, {
      detail: "Server: Test Language Server\n\nConfiguration file reloaded.",
      dismissable: true,
    });
  });

  it("collapses log output by default", () => {
    const addInfo = mock.method(lumine.notifications, "addInfo", () => {});
    const output = "First log line\nSecond log line";
    manager.showMessage(4, output, session);
    assert.deepEqual(globalThis.callArgs(addInfo), [
      [
        "Language server log",
        {
          detail: `Server: Test Language Server\n\n${output}`,
          detailCollapsed: true,
          dismissable: true,
        },
      ],
    ]);
  });

  it("still identifies a server it has no session for", () => {
    manager.showMessage(1, "Something failed.", undefined);
    const [message, options] = lumine.notifications.addError.mock.calls.at(-1).arguments;
    assert.equal(message, "Language server error");
    assert.equal(options.detail, "Server: Language server\n\nSomething failed.");
  });

  it("preserves plain server output without treating paths or lists as Markdown", () => {
    const output = [
      String.raw`Unable to read C:\data\[project]\_source_\model.py`,
      "* A server-supplied bullet",
      "<b>literal diagnostic</b>",
      "Closing sentence.",
    ].join("\r\n");
    manager.showMessage(1, output, session);
    const [message, options] = lumine.notifications.addError.mock.calls.at(-1).arguments;
    assert.equal(message, "Language server error");
    assert.equal(options.detail, `Server: Test Language Server\n\n${output}`);
    assert.equal(options.description, undefined);
  });
});
