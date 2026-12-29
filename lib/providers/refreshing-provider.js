const { Emitter, CompositeDisposable } = require("lumine");
const Budget = require("../documents/document-budget");
const { METHOD_FEATURES } = require("../features");

// Each editor owns a generation, including while its first session lookup
// is pending. The epoch is reserved for provider-wide invalidations.
module.exports = class RefreshingProvider {
  constructor(manager, capabilities, refreshKind, { editorScoped = true } = {}) {
    this.manager = manager;
    manager.addCapabilityFragment(capabilities);
    this.name = "Language Server";
    this.packageName = "ide";
    this.priority = 2;
    this.epoch = 0;
    this.disposed = false;
    this.editorContexts = new WeakMap();
    this.emitter = new Emitter();
    const invalidate = (event) => this.invalidate(editorScoped ? event : undefined);
    const method = `textDocument/${refreshKind}`;
    // A lens can become actionable when its command is registered later.
    const methods = refreshKind === "codeLens" ? [method, "workspace/executeCommand"] : [method];
    this.subscriptions = new CompositeDisposable(
      manager.onDidRequestRefresh((event) => {
        if (event.kind === refreshKind) invalidate(event);
      }),
      manager.onDidChangeSession((event) => {
        if (event.state !== "starting") invalidate(event);
      }),
      manager.onDidChangeFeatures(invalidate, METHOD_FEATURES[method]),
      manager.onDidChangeCapabilities(invalidate, ...methods),
    );
    if (editorScoped && manager.onDidChangeDocumentAvailability)
      this.subscriptions.add(
        manager.onDidChangeDocumentAvailability(({ editor }) => {
          const context = this.editorContexts.get(editor);
          if (context) this.refreshEditorContext(editor, context);
        }),
      );
  }

  get grammarScopes() {
    return this.manager.allGrammarScopes();
  }

  captureEditor(editor) {
    if (!editor || this.disposed || editor.isDestroyed?.()) return () => false;
    let context = this.editorContexts.get(editor);
    if (!context) {
      context = { generation: 0 };
      this.editorContexts.set(editor, context);
      const watches = new CompositeDisposable();
      this.subscriptions.add(watches);
      const refresh = () => this.refreshEditorContext(editor, context);
      for (const event of ["onDidChangeGrammar", "onDidChangePath"]) {
        const subscription = editor[event]?.(refresh);
        if (subscription) watches.add(subscription);
      }
      // The manager already checks a shared buffer once per edit. An embedded
      // editor or a request before activation may still need a local watch.
      if (!this.manager.watchedDocumentAvailability?.(editor)) {
        const local = new CompositeDisposable();
        watches.add(local);
        const check = () => {
          if (this.manager.watchedDocumentAvailability?.(editor)) local.dispose();
          refresh();
        };
        const sizeChanges = editor.getBuffer?.()?.onDidChangeText?.(check);
        if (sizeChanges) local.add(sizeChanges);
        local.add(lumine.config.onDidChange(Budget.SETTING, check));
      }
      const destroyed = editor.onDidDestroy?.(() => {
        context.generation++;
        this.invalidateEditor?.(editor);
        this.editorContexts.delete(editor);
        this.subscriptions.remove(watches);
        watches.dispose();
      });
      if (destroyed) watches.add(destroyed);
    }
    // A consumer's grammar listener may start its replacement request before
    // this provider's listener runs. Read the installed context here as well,
    // so that listener cannot invalidate the replacement a second time.
    this.refreshEditorContext(editor, context);
    if (!context.available) return () => false;
    const generation = context.generation;
    return () =>
      !this.disposed &&
      this.editorContexts.get(editor) === context &&
      context.generation === generation &&
      (!context.watched?.available ||
        context.watched === this.manager.watchedDocumentAvailability(editor)) &&
      !editor.isDestroyed?.() &&
      Budget.editorAvailable(editor);
  }

  refreshEditorContext(editor, context) {
    const mode = editor.getBuffer?.()?.getLanguageMode?.();
    const grammar = editor.getGrammar?.();
    const scope = grammar?.scopeName;
    const none = grammar === lumine.grammars.nullGrammar;
    const available = Budget.editorAvailable(editor);
    const path = editor.getPath?.();
    // A listener can restore the budget synchronously, before another
    // provider sees the refusal. Its old results must still be retired.
    const watched = this.manager.watchedDocumentAvailability?.(editor);
    const restored =
      available && watched?.available && context.watched?.available && context.watched !== watched;
    context.watched = watched;
    const availabilityChanged = context.ready && (context.available !== available || restored);
    if (
      context.ready &&
      context.mode === mode &&
      context.scope === scope &&
      context.none === none &&
      !availabilityChanged &&
      context.path === path
    )
      return;
    Object.assign(context, { ready: true, mode, scope, none, path, available });
    context.generation++;
    this.invalidateEditor?.(editor);
    if (availabilityChanged) this.emitter.emit("invalidate", { editor });
  }

  onDidInvalidate(callback) {
    return this.emitter.on("invalidate", callback);
  }

  invalidate({ session, adapter } = {}) {
    if (!session && !adapter) {
      this.epoch++;
      this.emitter.emit("invalidate", {});
      return;
    }

    const editors = session
      ? this.manager.editorsForSession(session)
      : this.manager.editorsForAdapter(adapter);
    // Retire every affected request and cache before a synchronous listener
    // can start a replacement. A newly eligible editor needs a notification
    // even when it has never sent a request through this provider.
    for (const editor of editors) {
      const context = this.editorContexts.get(editor);
      if (!context) continue;
      context.generation++;
      this.invalidateEditor?.(editor);
    }
    for (const editor of editors) {
      if (!editor.isDestroyed?.()) this.emitter.emit("invalidate", { editor });
    }
  }

  dispose() {
    this.disposed = true;
    this.epoch++;
    this.subscriptions.dispose();
    this.editorContexts = new WeakMap();
    this.emitter.dispose();
  }
};
