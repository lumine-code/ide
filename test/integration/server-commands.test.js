const { describe, it, mock } = require("node:test");
const assert = require("node:assert/strict");
const ServerSession = require("../../lib/server-session");
const IntentionsProvider = require("../../lib/providers/intentions-provider");

describe("language-server command capabilities", () => {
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
