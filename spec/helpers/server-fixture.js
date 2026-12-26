const { beforeEach, afterEach } = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const LanguageServerManager = require("../../lib/language-server-manager");
const ServerSession = require("../../lib/server-session");
const FIXTURE = path.join(__dirname, "../fixtures/fake-server.js");

function useServerFixture() {
  const fixture = { createSession, startSession };
  beforeEach(async (t) => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ide-session-"));
    // The editor releases its remaining document watchers during the outer
    // afterEach hook. Remove the project only once those hooks have finished.
    t.after(() =>
      fs.promises.rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }),
    );
    fixture.tempDir = tempDir;
    fixture.manager = new LanguageServerManager();
    fixture.sessions = new Set();
    const grammar = await lumine.packages.activatePackage("language-text");
    await grammar.resourceLoadPromise;
  });
  afterEach(async () => {
    try {
      for (const session of fixture.sessions) await session.stop();
    } finally {
      await fixture.manager.deactivate();
    }
  });
  function createSession(config = {}, adapterExtras = {}, startup = null) {
    const ipc = config.transport === "ipc";
    const launch = {
      command: ipc ? FIXTURE : process.execPath,
      args: ipc ? [JSON.stringify(config)] : [FIXTURE, JSON.stringify(config)],
      env: { ELECTRON_RUN_AS_NODE: "1" },
      transport: config.transport || "stdio",
    };
    const adapter = {
      id: "fake",
      displayName: "Fake Server",
      grammarScopes: ["source.js"],
      resolveServer: () => launch,
      ...adapterExtras,
    };
    const session = new ServerSession(fixture.manager, adapter, fixture.tempDir, launch, startup);
    fixture.sessions.add(session);
    return session;
  }

  async function startSession(...args) {
    const session = createSession(...args);
    await session.start();
    return session;
  }
  return fixture;
}
const receivedMessages = (session) => session.request("test/getReceived");
module.exports = { useServerFixture, receivedMessages, FIXTURE };
