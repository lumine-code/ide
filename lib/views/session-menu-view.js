const { CompositeDisposable } = require("lumine");

// The state chip is a plain `.badge`, so its shape and colors come from the UI
// theme rather than from this package. `stopped` maps to no variant on purpose:
// the neutral pill is what an idle server should read as.
const STATE_BADGES = {
  running: "badge-success",
  starting: "badge-warning",
  stopping: "badge-warning",
  failed: "badge-error",
};

// A server advertises each feature as a `<feature>Provider` field, so the field
// names are the feature list once the suffix is off.
const PROVIDER_SUFFIX = /Provider$/;

// Stands in the message line from the moment the details open, so the first
// copy replaces a line that is already there rather than pushing the rows down.
const COPY_HINT = "Confirm a row to copy its value";

// Lists every language server the window is running — not only the one serving
// the active editor — so any session can be inspected or acted on from
// anywhere. Confirming a server steps into its details; everything that acts on
// one is an explicit list action with its command metadata and keystroke.
module.exports = class SessionMenuView {
  constructor(main, window = lumine.workspace.getMainWindow()) {
    this.main = main;
    this.destroyed = false;
    this.detailsRequest = 0;
    this.subscriptions = new CompositeDisposable();
    // Commands can arrive between a restart and the next list paint.
    const withSession = (action) => (event) => {
      const session = this.main.manager.sessions.get(event.detail.item.id);
      if (session) return action(session);
    };
    // Each step has its own model and modal host, which the modal flow chains.
    this.serverListHost = lumine.workspace.addSelectList(
      {
        // Server controls already stay open or advance to another view.
        supportsKeepOpen: false,
        items: [],
        emptyMessage: "No language servers are running",
        getItemId: (item) => item.id,
        search: { getFilterText: (item) => `${item.label} ${item.detail || ""}` },
        renderItem: (item) => this.renderServerItem(item),
        source: { mode: "snapshot", load: () => this.serverItems() },
        commands: {
          "ide:show-details": {
            description: "Show what the selected server reports about itself.",
            didDispatch: withSession((session) => this.showDetails(session)),
          },
          "ide:restart-server": {
            description: "Restart the selected server without leaving the list.",
            didDispatch: withSession((session) => this.run(this.main.manager.restart(session))),
          },
          "ide:stop-server": {
            description: "Stop the selected server until a matching editor opens again.",
            didDispatch: withSession((session) => this.run(this.main.manager.disconnect(session))),
          },
          "ide:show-server-log": {
            description: "Open the selected server's log in a new editor.",
            didDispatch: withSession((session) =>
              this.run(this.main.showLogForAdapter(session.adapter.id)),
            ),
          },
        },
        actions: [
          {
            command: "ide:show-details",
            context: "item",
            primary: true,
            disposition: "push",
            dispatch: "local",
            group: "inspect",
          },
          {
            command: "ide:restart-server",
            context: "item",
            disposition: "stay",
            dispatch: "local",
            group: "server",
          },
          {
            command: "ide:stop-server",
            context: "item",
            disposition: "stay",
            dispatch: "local",
            group: "server",
          },
          {
            command: "ide:show-server-log",
            context: "item",
            disposition: "stay",
            dispatch: "local",
            group: "inspect",
          },
          {
            command: "ide:show-problems",
            context: "dialog",
            disposition: "stay",
            dispatch: "workspace",
            group: "inspect",
          },
        ],
      },
      {
        window,
        className: "ide-session-menu",
        crumb: "Servers",
      },
    );
    this.serverList = this.serverListHost.getModel();
    // Not the menu's class: the package keymap binds the server actions under
    // it, and none of them means anything here.
    this.detailsListHost = lumine.workspace.addSelectList(
      {
        supportsKeepOpen: false,
        items: [],
        getItemId: (item) => item.label,
        search: { getFilterText: (item) => `${item.label} ${item.value}` },
        renderItem: (item) => this.renderDetail(item),
        commands: {
          "ide:copy-server-detail": {
            description: "Copy the selected server detail.",
            didDispatch: (event) => this.copyDetail(event.detail.item),
          },
        },
        actions: [
          {
            command: "ide:copy-server-detail",
            context: "item",
            primary: true,
            disposition: "stay",
            dispatch: "local",
          },
        ],
      },
      { window, className: "ide-session-details" },
    );
    this.detailsList = this.detailsListHost.getModel();
    this.subscriptions.add(
      this.serverListHost.onDidHide(() => this.detailsRequest++),
      this.serverListHost.onDidCancel(() => this.detailsRequest++),
      this.detailsListHost.onDidHide(() => this.detailsRequest++),
      this.detailsListHost.onDidCancel(() => this.detailsRequest++),
      // Restarting and stopping happen with the list still open, so the rows
      // have to follow the server rather than freeze on the opening snapshot.
      this.main.manager.onDidChangeSession(() => {
        if (this.pendingRefresh || !this.serverListHost.isVisible()) return;
        this.pendingRefresh = lumine.views.updateDocument(() => this.refresh(true));
      }),
      // A flow resume is deliberately not a new source opening. Rebuild here
      // so a server that appeared while its details were open is visible.
      this.serverListHost.onDidResume(() => this.refresh(true)),
    );
  }

  // The state goes in the trailing block, so the states line up down the right
  // edge instead of each one trailing a name of a different length.
  renderServerItem(item) {
    return {
      primary: item.label,
      secondary: item.detail,
      trailing: [
        item.state && {
          text: item.state,
          className: `ide-session-state badge ${STATE_BADGES[item.state] ?? ""}`.trim(),
        },
      ],
    };
  }

  // Same shape for the detail rows: the label reads down the left edge and the
  // values line up on the right.
  renderDetail(item) {
    return {
      primary: item.label,
      className: "ide-session-detail",
      trailing: [{ text: item.value, className: "ide-session-value" }],
    };
  }

  // What the server actually covers, named as such. A bare path cannot say
  // whether it is the project, one root among several, or the directory of a
  // loose file — and naming a server after the folder that happened to start
  // it is a lie for anything serving more than one.
  scopeOf(session) {
    const scope = this.main.manager.scopeFor(session);
    if (scope === "file") {
      // The folder is only the file's directory; the file is what was opened.
      const files = [...(session.documents?.values() || [])]
        .map((document) => document.editor?.getPath())
        .filter(Boolean);
      if (files.length)
        return { label: files.length > 1 ? `Files (${files.length})` : "File", files };
      return { label: "File", files: [...session.folders] };
    }
    const folders = this.main.manager.foldersFor(session);
    if (scope === "workspace") return { label: "Workspace", files: folders };
    if (scope === "directory") return { label: "Directory", files: folders };
    return { label: folders.length > 1 ? `Roots (${folders.length})` : "Root", files: folders };
  }

  describeScope(session) {
    const { label, files } = this.scopeOf(session);
    const paths = files.length ? files : [session.rootPath];
    return `${label} · ${paths.join(", ")}`;
  }

  // The active editor's servers come first: they are the ones the user is
  // most likely acting on.
  serverItems() {
    // A session can serve several roots. Keep its first route as the stable
    // row ID in one traversal of the manager's flat route map.
    const ids = new Map();
    for (const [id, session] of this.main.manager.sessions) {
      if (!ids.has(session)) ids.set(session, id);
    }
    if (!ids.size) return [];
    const editor = lumine.workspace.getActiveTextEditor();
    const serving = new Set(editor ? this.main.manager.sessionsForEditor(editor) : []);
    return [...ids.keys()]
      .sort(
        (a, b) =>
          (serving.has(a) ? 0 : 1) - (serving.has(b) ? 0 : 1) ||
          a.adapter.displayName.localeCompare(b.adapter.displayName),
      )
      .map((session) => ({
        // A restart hands the session's keys to a replacement object, so the
        // key identifies the row across one and the identity does not.
        id: ids.get(session),
        label: session.adapter.displayName,
        detail: this.describeScope(session),
        state: session.state,
        session,
      }));
  }

  // Everything the session knows about itself that a bug report or a "why is
  // this server not answering" would ask for. A row with nothing to report is
  // left out rather than shown empty.
  detailItems(session) {
    const rows = [];
    const add = (label, value) => {
      if (value) rows.push({ label, value: String(value) });
    };
    const { launch, serverInfo, capabilities = {} } = session;

    add(
      "State",
      session.restartCount
        ? `${session.state} · restarted ${session.restartCount}×`
        : session.state,
    );
    add("Scope", this.describeScope(session));
    add("Server", serverInfo && [serverInfo.name, serverInfo.version].filter(Boolean).join(" "));
    // The pid says which process to look at in a task manager; the transport
    // says what the connection to it is. Only a session that was given a launch
    // has either — `stdio` is the default the launch is read with, not a guess
    // to make on a session that has none.
    add(
      "Process",
      launch &&
        [session.process?.pid && `pid ${session.process.pid}`, launch.transport || "stdio"]
          .filter(Boolean)
          .join(" · "),
    );
    add("Command", launch && [launch.command, ...(launch.args || [])].filter(Boolean).join(" "));
    // Stringified here rather than in `add`, so a server holding no documents
    // still reports the zero.
    add("Documents", session.documents && String(session.documents.size));
    const diagnostics = this.main.manager.diagnosticCountFor(session);
    add(
      "Diagnostics",
      diagnostics.total &&
        `${diagnostics.total} in ${diagnostics.files} ${diagnostics.files === 1 ? "file" : "files"}`,
    );
    add(
      "Capabilities",
      Object.keys(capabilities)
        .filter((key) => PROVIDER_SUFFIX.test(key) && capabilities[key])
        .map((key) => key.replace(PROVIDER_SUFFIX, ""))
        .sort()
        .join(", "),
    );
    return rows;
  }

  // Acting on a server keeps the list open, so a failure has to be reported
  // where the user can still see the row it belongs to.
  run(promise) {
    return Promise.resolve(promise).catch((error) =>
      lumine.notifications.addError("Language server action failed", {
        detail: error.message,
        persistent: true,
      }),
    );
  }

  // A restart can report several states before paint. Even when the final
  // text is unchanged, actions must be rebound to a replacement session.
  refresh(skipUnchanged = false) {
    this.pendingRefresh?.dispose();
    this.pendingRefresh = null;
    if (this.destroyed || !this.serverListHost.isVisible()) return Promise.resolve();
    const items = this.serverItems();
    if (skipUnchanged) {
      const previous = this.serverList.getItems();
      if (
        previous.length === items.length &&
        previous.every(
          (row, i) =>
            row.session === items[i].session &&
            row.id === items[i].id &&
            row.state === items[i].state &&
            row.label === items[i].label &&
            row.detail === items[i].detail,
        )
      )
        return Promise.resolve();
    }
    return this.serverList.setItems(items, { preserveViewport: true });
  }

  // The details show themselves as a flow step: the visible server list becomes
  // the trail root, and Shift-Escape or a crumb click returns to it.
  async showDetails(session) {
    if (!session || this.destroyed) return false;
    const request = ++this.detailsRequest;
    const isCurrent = () => !this.destroyed && request === this.detailsRequest;
    try {
      await this.detailsList.setItems(this.detailItems(session));
      if (!isCurrent()) return false;
      await this.detailsList.setInfoMessage(COPY_HINT);
      if (!isCurrent()) return false;
      return this.detailsListHost.show({ crumb: session.adapter.displayName });
    } catch (error) {
      if (!isCurrent()) return false;
      throw error;
    }
  }

  // The panel stays open: a value is read as often as it is copied, and losing
  // the rest of the details to take one line is a poor trade.
  copyDetail(item) {
    lumine.clipboard.write(item.value);
    // A status rather than the info line: it expires by itself and the copy
    // hint comes back underneath, where overwriting the hint left the panel
    // saying "Copied Command" for as long as it stayed open.
    return this.detailsList.setStatus({ message: `Copied ${item.label}`, duration: 2000 });
  }

  async toggle() {
    if (this.serverListHost.isVisible()) return this.serverListHost.hide();
    if (this.detailsListHost.isVisible()) return this.detailsListHost.hide();
    return this.serverListHost.show();
  }

  destroy() {
    if (this.destroyPromise) return this.destroyPromise;
    this.destroyed = true;
    this.detailsRequest++;
    this.pendingRefresh?.dispose();
    this.subscriptions.dispose();
    return (this.destroyPromise = Promise.all([
      this.serverListHost.destroy(),
      this.detailsListHost.destroy(),
    ]));
  }
};
