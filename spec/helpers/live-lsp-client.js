const { spawn } = require("node:child_process");
const {
  createMessageConnection,
  StreamMessageReader,
  StreamMessageWriter,
} = require("vscode-jsonrpc/node");
const {
  configurationContext,
  workspaceConfiguration,
} = require("../../lib/workspace-configuration");

function withTimeout(promise, describe, timeout) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_resolve, reject) => {
      timer = setTimeout(
        () => reject(new Error(`${describe()} timed out after ${timeout}ms`)),
        timeout,
      );
    }),
  ]).finally(() => clearTimeout(timer));
}

// The adapters under test supply their own launch, server requests, capabilities
// and initialization. Keep this independent of ServerSession so the protocol
// tests also exercise servers without the editor's routing and synchronization.
class LspTestClient {
  constructor(
    adapter,
    rootPath,
    { timeout = 10000, shutdownTimeout = 2500, exitTimeout = 1000, killTimeout = 2500 } = {},
  ) {
    this.adapter = adapter;
    this.rootPath = rootPath;
    this.timeout = timeout;
    this.shutdownTimeout = shutdownTimeout;
    this.exitTimeout = exitTimeout;
    this.killTimeout = killTimeout;
    this.notifications = [];
    this.stderr = "";
  }

  connect(
    launch,
    { env = { ...process.env, ...launch.env }, cwd = launch.cwd || this.rootPath } = {},
  ) {
    if (this.connection) throw new Error("Stop the previous server before starting another.");
    this.launch = launch;
    this.stopPromise = null;
    this.forcedStop = undefined;
    this.shutdownError = undefined;
    const child = spawn(launch.command, launch.args || [], {
      cwd,
      env,
      windowsHide: true,
      stdio: "pipe",
    });
    this.child = child;
    const log = (message) => (this.stderr += `${message}\n`);
    child.stderr.on("data", (chunk) => (this.stderr += chunk.toString()));
    child.on("error", (error) => log(error.message));
    const connection = createMessageConnection(
      new StreamMessageReader(child.stdout),
      new StreamMessageWriter(child.stdin),
      { error: log, warn: log, info() {}, log() {} },
    );
    this.connection = connection;
    // Register before the first request. A failed spawn or an early exit must
    // also release outstanding requests, even if stop hasn't run yet.
    this.closed = new Promise((resolve) => {
      child.once("close", (code) => {
        connection.dispose();
        resolve(code);
      });
    });
    connection.onNotification((method, params) => this.recordNotification(method, params));
    connection.onRequest("workspace/configuration", ({ items }) => this.configuration(items));
  }

  recordNotification(method, params) {
    this.notifications.push({ method, params });
  }

  configurationContext(resolver) {
    return configurationContext(this.rootPath, this.launch, this.session, resolver);
  }

  configuration(items) {
    return workspaceConfiguration(this.adapter, items, this.configurationContext());
  }

  request(method, params, timeout = this.timeout) {
    return withTimeout(
      this.connection.sendRequest(method, params),
      () => `${this.adapter.displayName} ${method}; stderr: ${this.stderr}`,
      timeout,
    );
  }

  notify(method, params) {
    return this.connection.sendNotification(method, params);
  }

  open(uri, languageId, text, version = 1) {
    this.notify("textDocument/didOpen", {
      textDocument: { uri, languageId, version, text },
    });
  }

  change(uri, text, version = 2) {
    this.notify("textDocument/didChange", {
      textDocument: { uri, version },
      contentChanges: [{ text }],
    });
  }

  closeDocument(uri) {
    this.notify("textDocument/didClose", { textDocument: { uri } });
  }

  messages(method) {
    return this.notifications.filter((message) => message.method === method);
  }

  waitFor(check, label, timeout = this.timeout) {
    return globalThis.conditionPromise(
      check,
      () => label + "; stderr: " + this.stderr,
      timeout,
      25,
    );
  }

  stop() {
    if (!this.connection) return Promise.resolve();
    this.stopPromise ??= this.shutdown(this.connection, this.child, this.closed);
    return this.stopPromise;
  }

  async shutdown(connection, child, closed) {
    const running = () => child.pid != null && child.exitCode == null && child.signalCode == null;
    try {
      if (running()) {
        try {
          await withTimeout(
            connection.sendRequest("shutdown"),
            () => "shutdown",
            this.shutdownTimeout,
          );
          await withTimeout(connection.sendNotification("exit"), () => "exit", this.exitTimeout);
        } catch (error) {
          this.shutdownError = error.message;
          if (running()) child.kill();
        }
      }
      try {
        await withTimeout(closed, () => "server close", this.exitTimeout);
      } catch (error) {
        this.forcedStop = error.message;
        if (running()) child.kill("SIGKILL");
        await withTimeout(closed, () => "forced server close", this.killTimeout);
      }
    } catch (error) {
      // The final deadline can expire while a descendant still holds a pipe.
      connection.dispose();
      throw error;
    } finally {
      this.connection = null;
    }
  }
}

module.exports = { LspTestClient, withTimeout };
