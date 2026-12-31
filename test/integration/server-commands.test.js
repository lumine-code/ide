const { describe, it, mock } = require("node:test");
const assert = require("node:assert/strict");
const ServerSession = require("../../lib/server-session");
const IntentionsProvider = require("../../lib/providers/intentions-provider");
const CodeLensProvider = require("../../lib/providers/code-lens-provider");
const CompletionProvider = require("../../lib/completion-provider");
const LanguageServerManager = require("../../lib/language-server-manager");
const { canExecute } = require("../../lib/servers/server-commands");

function scopedCommands(t) {
  const manager = new LanguageServerManager();
  t.after(() => manager.deactivate());
  const session = new ServerSession(manager, { id: "custom:commands" }, __dirname, {});
  session.state = "running";
  session.capabilities = {
    codeLensProvider: { resolveProvider: true },
    codeActionProvider: { resolveProvider: true },
    executeCommandProvider: { commands: ["server.static"] },
  };
  manager.registerCapabilities(session, [
    {
      id: "js",
      method: "workspace/executeCommand",
      registerOptions: {
        commands: ["server.js"],
        documentSelector: [{ language: "javascript", scheme: "file" }],
      },
    },
    {
      id: "shared",
      method: "workspace/executeCommand",
      registerOptions: { commands: ["server.shared"] },
    },
  ]);
  t.mock.method(manager, "activeSessionsForEditor", async () => [session]);
  t.mock.method(manager, "sessionsForEditorWhenReady", () => [Promise.resolve(session)]);
  const editor = (scopeName) => ({ getGrammar: () => ({ scopeName }), getPath: () => __filename });
  const js = editor("source.js");
  const py = editor("source.python");
  const calls = [];
  const command = { command: "server.js", title: "JavaScript" };
  session.request = async (method, params) => {
    if (method === "workspace/executeCommand") calls.push(params.command);
    if (method === "textDocument/codeAction") return [command, { title: "Resolve", data: {} }];
    if (method === "codeAction/resolve") return { edit: { changes: {} }, command };
    if (method === "textDocument/codeLens") {
      const range = { start: { line: 0, character: 0 }, end: { line: 0, character: 4 } };
      return [{ range, command }, { range }];
    }
    if (method === "codeLens/resolve") return { command };
  };
  return { manager, session, js, py, calls };
}

describe("language-server command capabilities", () => {
  it("applies document selectors to direct and resolved code lenses", async (t) => {
    const { manager, js, py, calls } = scopedCommands(t);
    const provider = new CodeLensProvider(manager);
    t.after(() => provider.dispose());
    const foreign = await provider.codeLenses(py);
    assert.equal(foreign.length, 1);
    assert.equal(await provider.resolveCodeLens(foreign[0]), null);
    const [active, placeholder] = await provider.codeLenses(js);
    await active.execute();
    const resolved = await provider.resolveCodeLens(placeholder);
    await resolved.execute();
    assert.deepEqual(calls, ["server.js", "server.js"]);
  });

  it("checks a repeated lens command once per list and again when selected", async (t) => {
    const { manager, session, js, py, calls } = scopedCommands(t);
    const provider = new CodeLensProvider(manager);
    t.after(() => provider.dispose());
    const items = Array.from({ length: 1000 }, (_, line) => ({
      range: { start: { line, character: 0 }, end: { line, character: 1 } },
      command: { title: "Run", command: "server.js", arguments: [line] },
    }));
    const request = session.request;
    session.request = (method, params) =>
      method === "textDocument/codeLens" ? Promise.resolve(items) : request(method, params);
    const selectors = t.mock.method(manager, "selectorMatches");
    const lenses = await provider.codeLenses(js);
    assert.equal(lenses.length, items.length);
    assert.equal(selectors.mock.callCount(), 1);
    assert.equal((await provider.codeLenses(py)).length, 0);
    assert.equal(selectors.mock.callCount(), 2);
    await lenses[999].execute();
    assert.equal(selectors.mock.callCount(), 3);
    assert.deepEqual(calls, ["server.js"]);
  });

  it("checks a completion's inserting editor and keeps unrestricted commands available", (t) => {
    const { manager, session, js, py, calls } = scopedCommands(t);
    const provider = new CompletionProvider(manager);
    t.after(() => provider.dispose());
    const insert = (editor, command) =>
      provider.onDidInsertSuggestion({
        editor,
        suggestion: { _lspSession: session, _lspItem: { command: { command } } },
      });
    insert(py, "server.js");
    insert(js, "server.js");
    insert(py, "server.shared");
    insert(py, "server.static");
    assert.deepEqual(calls, ["server.js", "server.shared", "server.static"]);
    assert.equal(canExecute(session, "server.shared"), true);
    assert.equal(canExecute(session, "server.static"), true);
  });

  it("filters bare and resolved intentions and checks the command again after a workspace edit", async (t) => {
    const { manager, session, js, py, calls } = scopedCommands(t);
    const provider = new IntentionsProvider(manager);
    const actions = (textEditor) =>
      provider.getIntentions({ textEditor, bufferPosition: { row: 0, column: 0 } });
    const applied = t.mock.method(manager, "applyWorkspaceEdit", async () => {
      manager.unregisterCapabilities(session, [{ id: "js" }]);
      return true;
    });
    t.mock.method(lumine.notifications, "addWarning", () => {});
    const foreign = await actions(py);
    assert.deepEqual(
      foreign.map((item) => item.title),
      ["Resolve"],
    );
    await foreign[0].selected();
    assert.equal(applied.mock.callCount(), 0);
    const [direct, lazy] = await actions(js);
    await direct.selected();
    await lazy.selected();
    await direct.selected();
    assert.equal(applied.mock.callCount(), 1);
    assert.deepEqual(calls, ["server.js"]);
  });

  it("combines static and independently registered command sets and honours removal", () => {
    const registrations = new Map([
      [
        "first",
        { method: "workspace/executeCommand", registerOptions: { commands: ["server.first"] } },
      ],
      [
        "second",
        { method: "workspace/executeCommand", registerOptions: { commands: ["server.second"] } },
      ],
    ]);
    const session = {
      capabilities: { executeCommandProvider: { commands: ["server.static"] } },
      manager: { dynamicCapabilities: new Map(), selectorMatches: () => true },
    };
    session.manager.dynamicCapabilities.set(session, registrations);
    const allowed = (command) => ServerSession.prototype.canExecuteCommand.call(session, command);
    assert.equal(allowed("server.static"), true);
    assert.equal(allowed("server.first"), true);
    assert.equal(allowed("server.second"), true);
    assert.equal(allowed("roslyn.client.fixAllCodeAction"), false);
    registrations.delete("first");
    assert.equal(allowed("server.first"), false);
    assert.equal(allowed("server.second"), true);
  });

  it("does not expose capabilities from a different document selector", () => {
    const session = {
      capabilities: {},
      manager: { dynamicCapabilities: new Map(), selectorMatches: () => false },
    };
    session.manager.dynamicCapabilities.set(
      session,
      new Map([
        [
          "php",
          {
            method: "workspace/executeCommand",
            registerOptions: { commands: ["server.php"], documentSelector: [{ language: "php" }] },
          },
        ],
      ]),
    );
    assert.equal(ServerSession.prototype.canExecuteCommand.call(session, "server.php", {}), false);
  });

  it("filters client commands from actions while keeping edit-based fixes", async () => {
    const calls = [];
    const session = {
      capabilities: { executeCommandProvider: { commands: [] } },
      supports: () => true,
      request: async (method) => {
        calls.push(method);
        return [
          { title: "Fix all", command: { command: "roslyn.client.fixAllCodeAction" } },
          { title: "Fix syntax", edit: { changes: {} } },
        ];
      },
    };
    const manager = {
      addCapabilityFragment() {},
      activeSessionsForEditor: async () => [session],
      uriForEditor: () => "file:///project/example.cs",
      diagnosticsFor: () => [],
    };
    const provider = new IntentionsProvider(manager);
    const actions = await provider.getIntentions({
      textEditor: {},
      bufferPosition: { row: 0, column: 0 },
    });
    assert.deepEqual(
      actions.map(({ title }) => title),
      ["Fix syntax"],
    );
    assert.deepEqual(calls, ["textDocument/codeAction"]);
  });

  it("rejects a client command discovered during resolve before applying any edit", async () => {
    const applied = [];
    const calls = [];
    const session = {
      capabilities: { executeCommandProvider: { commands: [] } },
      capabilityOptions: () => ({ resolveProvider: true }),
      request: async (method) => {
        calls.push(method);
        return { edit: { changes: {} }, command: { command: "client.only" } };
      },
    };
    const provider = new IntentionsProvider({
      addCapabilityFragment() {},
      applyWorkspaceEdit: async (edit) => {
        applied.push(edit);
        return true;
      },
    });
    mock.method(lumine.notifications, "addWarning", () => {});
    await provider.applyAction(session, { title: "Late command", data: {} });
    assert.deepEqual(applied, []);
    assert.deepEqual(calls, ["codeAction/resolve"]);
    assert.notEqual(lumine.notifications.addWarning.mock.callCount(), 0);
  });
});
