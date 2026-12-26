const { describe, it, mock } = require("node:test");
const assert = require("node:assert/strict");
const {
  configurationContext,
  readSettings,
  sectionValue,
  workspaceConfiguration,
} = require("../../lib/workspace-configuration");
const C = require("../../lib/converters");
const path = require("path");

describe("adapter workspace configuration", () => {
  it("resolves only own dotted settings and preserves false, zero and empty strings", () => {
    const settings = { language: { enabled: false, size: 0, label: "" } };
    assert.equal(sectionValue(settings, "language.enabled"), false);
    assert.equal(sectionValue(settings, "language.size"), 0);
    assert.equal(sectionValue(settings, "language.label"), "");
    for (const section of ["missing", "toString", "language.constructor", "language..size"])
      assert.equal(sectionValue(settings, section), null, section);
    assert.equal(sectionValue(settings), settings);
    assert.equal(sectionValue(Object.create({ inherited: 1 }), "inherited"), null);
  });

  it("reads one async settings snapshot for all sections in a request", async () => {
    const context = { rootPath: "root", launch: { command: "server" } };
    const result = {
      language: { enabled: true, size: 2 },
    };
    const getSettings = mock.fn(async () => result);
    assert.deepEqual(
      await workspaceConfiguration(
        { getSettings },
        [{ section: "language" }, { section: "language.size" }, { section: "missing" }],
        context,
      ),
      [{ enabled: true, size: 2 }, 2, null],
    );
    assert.deepEqual(
      getSettings.mock.calls.map((call) => call.arguments),
      [[context]],
    );
  });

  it("lets an override answer aliases and resources without falling back to editor config", async () => {
    const context = { rootPath: "root", launch: { command: "server" } };
    const getSettings = mock.fn();
    const getWorkspaceConfiguration = mock.fn(async (section) =>
      section === "alias" ? false : undefined,
    );
    assert.deepEqual(
      await workspaceConfiguration(
        { getSettings, getWorkspaceConfiguration },
        [{ section: "alias", scopeUri: "file:///document" }, { section: "editor.tabLength" }],
        context,
      ),
      [false, null],
    );
    assert.deepEqual(getWorkspaceConfiguration.mock.calls[0].arguments, [
      "alias",
      "file:///document",
      context,
    ]);
    assert.equal(getSettings.mock.callCount(), 0);
  });

  it("uses getSettings as the canonical push source", async () => {
    const getWorkspaceConfiguration = mock.fn();
    assert.deepEqual(await readSettings({ getWorkspaceConfiguration }, {}), {});
    assert.equal(getWorkspaceConfiguration.mock.callCount(), 0);
    assert.deepEqual(await workspaceConfiguration({}, [{ section: "editor" }], {}), [null]);
  });

  it("binds settings context to the resolved launch and adds the session only once available", () => {
    const rootPath = path.resolve("settings-project");
    const launch = { command: "server" };
    const session = {};
    assert.deepEqual(configurationContext(rootPath, launch), {
      rootPath,
      rootUri: C.pathToUri(rootPath),
      launch,
    });
    assert.equal(configurationContext(rootPath, launch, session).session, session);
  });
});
