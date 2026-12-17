const { CompositeDisposable } = require("lumine");

// The state chip is a plain `.badge`, so its shape and colors come from the UI
// theme. `installed` maps to no variant on purpose: a server that is simply
// present should read as neutral, not as a success the user has to acknowledge.
const STATE_BADGES = {
  waiting: "badge-info",
  update: "badge-info",
  missing: "badge-warning",
  // What is happening right now outranks what is installed, and reads the same
  // for every adapter however it acquires its server.
  checking: "badge-info",
  downloading: "badge-info",
  installing: "badge-info",
  failed: "badge-error",
};

const STATE_LABELS = {
  waiting: "waiting…",
  update: "update",
  missing: "not installed",
  checking: "checking…",
  downloading: "downloading…",
  installing: "installing…",
  failed: "failed",
};
const hasInstall = (entry) => entry.hasInstall ?? Boolean(entry.installed);

// Lists every language server the editor can install, whether or not one is
// running — which is the gap this view exists to close. `ide:servers` is
// keyed on live sessions, so a server that has never resolved appears nowhere
// in it, and "the thing I want is not installed" was invisible.
//
// Everything that acts on a row is an explicit list action with its command
// metadata and keystroke.
module.exports = class ManagedServersView {
  constructor(main, window = lumine.workspace.getMainWindow()) {
    this.main = main;
    this.subscriptions = new CompositeDisposable();
    this.listHost = lumine.workspace.addSelectList(
      {
        // Installation controls already stay open after every action.
        supportsKeepOpen: false,
        items: [],
        emptyMessage: "No installable language servers are registered",
        getItemId: (item) => item.id,
        search: { getFilterText: (item) => `${item.label} ${item.detail || ""}` },
        renderItem: (item) => this.renderItem(item),
        source: { mode: "snapshot", load: () => this.items() },
        commands: {
          "ide:install-server": {
            description: "Download and install the selected server.",
            didDispatch: (event) =>
              this.act((id) => this.main.installServer(id), event.detail.item.entry),
          },
          "ide:update-server": {
            description: "Update the selected server and its dependencies.",
            didDispatch: (event) =>
              this.act((id) => this.main.updateServer(id), event.detail.item.entry),
          },
          "ide:uninstall-server": {
            description: "Remove the copy the editor installed.",
            didDispatch: (event) => this.uninstall(event.detail.item.entry),
          },
          "ide:check-server-updates": {
            description: "Look up the newest release of every installable server.",
            didDispatch: () => this.checkForUpdates(),
          },
        },
        actions: [
          {
            command: "ide:install-server",
            context: "item",
            when: ({ item }) => !hasInstall(item.entry),
            primary: ({ item }) => !hasInstall(item.entry),
            disposition: "stay",
            dispatch: "local",
            group: "install",
          },
          {
            command: "ide:update-server",
            context: "item",
            when: ({ item }) => hasInstall(item.entry),
            primary: ({ item }) => hasInstall(item.entry),
            disposition: "stay",
            dispatch: "local",
            group: "install",
          },
          {
            command: "ide:uninstall-server",
            context: "item",
            when: ({ item }) => hasInstall(item.entry) || item.entry.broken,
            disposition: "stay",
            dispatch: "local",
            group: "install",
            tone: "danger",
          },
          {
            command: "ide:check-server-updates",
            context: "dialog",
            disposition: "stay",
            dispatch: "local",
            group: "updates",
          },
        ],
      },
      {
        window,
        className: "ide-managed-servers",
        crumb: "Manage Servers",
      },
    );
    this.list = this.listHost.getModel();
    this.subscriptions.add(
      // An install reports as it goes, so the row follows it rather than
      // freezing on the opening snapshot.
      this.managed().onDidChangeInstallation(() => this.refresh()),
    );
  }

  managed() {
    return this.main.managedServers;
  }

  items() {
    return this.managed()
      .adapters()
      .map((adapter) => this.managed().describe(adapter))
      .sort((a, b) => a.displayName.localeCompare(b.displayName))
      .map((entry) => ({
        id: entry.adapter.id,
        label: entry.displayName,
        detail: this.describe(entry),
        state:
          entry.status ||
          (entry.updatable ? "update" : hasInstall(entry) || entry.hasFallback ? null : "missing"),
        entry,
      }));
  }

  // What the row says about itself. An adapter whose package also ships the
  // server has no "missing" state to report — uninstalling only drops back to
  // the copy that came with it — so it says which copy is in use instead.
  describe(entry) {
    if (entry.error) return entry.error;
    if (entry.reinstallRequired) return `${entry.installed} · reinstall required`;
    if (entry.updatable) return `${entry.installed} · ${entry.available} available`;
    if (entry.installed) return `${entry.installed} · installed`;
    if (hasInstall(entry)) return "installed · version unknown";
    if (entry.hasFallback) return "bundled with the package";
    return entry.available ? `${entry.available} available · not installed` : "not installed";
  }

  renderItem(item) {
    return {
      primary: item.label,
      secondary: item.detail,
      trailing: [
        item.state && {
          text: STATE_LABELS[item.state] ?? item.state,
          className: `ide-managed-state badge ${STATE_BADGES[item.state] ?? ""}`.trim(),
        },
      ],
    };
  }

  // The list stays open while an install runs: the row it belongs to is the
  // context for whatever the action reports, and closing would take that away.
  async act(work, target) {
    if (!target || this.destroyed) return;
    try {
      await work(target.adapter.id);
    } catch {
      // Reported where the action ran, with the reason it failed.
    }
    await this.refresh();
  }

  async uninstall(entry) {
    if (!entry || this.destroyed) return;
    if (!hasInstall(entry) && !entry.broken) {
      return this.list.setInfoMessage(`${entry.displayName} has no managed copy to remove`);
    }
    try {
      await this.managed().uninstall(entry.adapter.id);
      if (this.destroyed) return;
      await this.list.setInfoMessage(
        entry.hasFallback
          ? `Removed the managed ${entry.displayName}; the copy that ships with the package is back in use`
          : `Removed ${entry.displayName}`,
      );
    } catch (error) {
      if (!this.destroyed && error?.name !== "AbortError")
        lumine.notifications.addError(`Could not remove ${entry.displayName}`, {
          detail: error.message,
          dismissable: true,
        });
    }
    await this.refresh();
  }

  // One lookup per adapter, run together. Failures are already swallowed by
  // `latestVersion`, so an offline machine simply learns nothing new rather
  // than raising one dialog per server.
  async checkForUpdates() {
    if (this.destroyed) return;
    await this.list.setInfoMessage("Checking for updates…");
    const adapters = this.managed().adapters();
    await Promise.allSettled(
      adapters.map((adapter) => this.managed().latestVersion(adapter, { force: true })),
    );
    if (this.destroyed) return;
    const items = this.items();
    const behind = items.filter((item) => item.entry.updatable).length;
    await this.list.setItems(items);
    await this.list.setInfoMessage(
      behind
        ? `${behind} ${behind === 1 ? "server has" : "servers have"} a newer release`
        : "Every installed server is up to date",
    );
  }

  // Stable IDs keep the selected adapter in place when its row is rebuilt.
  refresh() {
    if (this.destroyed || !this.listHost.isVisible()) return Promise.resolve();
    return this.list.setItems(this.items());
  }

  async toggle() {
    if (this.listHost.isVisible()) return this.listHost.hide();
    return this.listHost.show();
  }

  destroy() {
    this.destroyed = true;
    this.subscriptions.dispose();
    return this.listHost.destroy();
  }
};
