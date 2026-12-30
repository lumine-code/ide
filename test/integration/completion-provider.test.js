const { describe, afterEach, it, mock } = require("node:test");
const assert = require("node:assert/strict");
const specDirectory = require("node:path").resolve(__dirname, "../../spec");
const path = require("path");
const { Emitter } = require("lumine");
const CompletionProvider = require("../../lib/completion-provider");
const useClock = require("../../spec/helpers/use-clock");

const filePath = path.join(specDirectory, "example.ts");

const stubEditor = (line = "con") => ({
  getPath: () => filePath,
  getGrammar: () => ({ scopeName: "source.ts", name: "TypeScript" }),
  getTextInBufferRange: ([start, end]) => line.slice(start[1], end[1]),
});

const sessionWith = (respond, capabilities = { completionProvider: {} }) => ({
  state: "running",
  capabilities,
  supports: () => true,
  capabilityOptions: (method) =>
    ({
      "textDocument/completion": capabilities.completionProvider,
      "textDocument/signatureHelp": capabilities.signatureHelpProvider,
      "textDocument/semanticTokens": capabilities.semanticTokensProvider,
      "textDocument/onTypeFormatting": capabilities.documentOnTypeFormattingProvider,
      "textDocument/codeAction": capabilities.codeActionProvider,
      "textDocument/rename": capabilities.renameProvider,
    })[method],
  requests: [],
  async request(method, params, options) {
    this.requests.push({ method, params, options });
    return respond(method, params, options);
  },
});

const managerWith = (...sessions) => ({
  addCapabilityFragment() {},
  uriForEditor: (editor) => {
    const editorPath = editor.getPath?.();
    return editorPath ? require("../../lib/protocol/converters").pathToUri(editorPath) : null;
  },
  allGrammarScopes: () => ["source.ts"],
  activeSessionsForEditor: async () => sessions.filter(Boolean),
  activeSessionForEditor: async () => sessions[0] || null,
  sessions: new Map(sessions.filter(Boolean).map((session, index) => [`key-${index}`, session])),
  allSessions() {
    return [...new Set(this.sessions.values())];
  },
});

// An item whose textEdit replaces exactly the typed prefix, as servers report.
const itemWithEdit = (label, endColumn) => ({
  label,
  textEdit: {
    range: { start: { line: 0, character: 0 }, end: { line: 0, character: endColumn } },
    newText: label,
  },
});

describe("CompletionProvider request ownership", () => {
  let provider, emitter;
  const requestFor = (editor, column = 2) => ({
    editor,
    bufferPosition: { row: 0, column },
    prefix: "co",
    activatedManually: true,
  });
  afterEach(() => {
    provider?.dispose();
    emitter?.dispose();
  });

  it("owns the lookup before waiting for server startup", async () => {
    const older = Promise.withResolvers(),
      newer = Promise.withResolvers();
    const session = sessionWith(() => ({ items: [{ label: "console" }] }));
    const manager = managerWith(session);
    let invocation = 0;
    manager.activeSessionsForEditor = () => (++invocation === 1 ? older.promise : newer.promise);
    provider = new CompletionProvider(manager);
    const editor = stubEditor();
    const first = provider.getSuggestions(requestFor(editor, 1));
    const second = provider.getSuggestions(requestFor(editor, 2));
    newer.resolve([session]);
    assert.equal((await second)[0].displayText, "console");
    older.resolve([session]);
    assert.deepEqual(await first, []);
    assert.deepEqual(
      session.requests.map(({ params }) => params.position.character),
      [2],
    );
    assert.equal(provider.cache.entries.get(session).items[0].displayText, "console");
  });

  for (const event of ["grammar", "path"]) {
    it(`releases settled source caches and resolve work on ${event} retirement`, async () => {
      emitter = new Emitter();
      const session = sessionWith(() => ({ items: [{ label: "console" }] }));
      provider = new CompletionProvider(managerWith(session));
      const editor = stubEditor();
      editor.getText = () => "co";
      editor.onDidChangeGrammar = (callback) => emitter.on("grammar", callback);
      editor.onDidChangePath = (callback) => emitter.on("path", callback);
      const real = editor.getGrammar();
      await provider.getSuggestions(requestFor(editor));
      assert.equal(provider.cache.entries.has(session), true);
      const resolving = (provider.resolveController = new AbortController());
      editor.getGrammar = () => lumine.grammars.nullGrammar;
      emitter.emit(event);
      assert.equal(provider.cache, null);
      assert.equal(provider.cacheSubscription, null);
      assert.equal(resolving.signal.aborted, true);
      editor.getGrammar = () => real;
      emitter.emit(event);
      assert.equal((await provider.getSuggestions(requestFor(editor))).length, 1);
      assert.equal(session.requests.length, 2);
    });
  }

  it("copies the invocation point and tolerates an omitted prefix", async () => {
    const startup = Promise.withResolvers();
    const session = sessionWith(() => ({ items: [{ label: "console" }] }));
    const manager = managerWith(session);
    manager.activeSessionsForEditor = () => startup.promise;
    provider = new CompletionProvider(manager);
    const request = requestFor(stubEditor());
    delete request.prefix;
    const result = provider.getSuggestions(request);
    request.bufferPosition.column = 9;
    startup.resolve([session]);
    assert.equal((await result).length, 1);
    assert.equal(session.requests[0].params.position.character, 2);
  });

  it("publishes the ready server while another is starting and aborts on popup dismissal", async () => {
    const startup = Promise.withResolvers(),
      published = Promise.withResolvers();
    const session = sessionWith(() => [{ label: "console" }]);
    const slow = sessionWith(() => [{ label: "const" }]);
    const manager = managerWith(session, slow);
    const controller = new AbortController();
    manager.sessionsForEditorWhenReady = (_editor, { signal }) => {
      assert.equal(signal.aborted, false);
      return [Promise.resolve(session), startup.promise];
    };
    provider = new CompletionProvider(manager);
    const result = provider.getSuggestions({
      ...requestFor(stubEditor()),
      signal: controller.signal,
      publishSuggestions: published.resolve,
    });
    assert.deepEqual(
      (await published.promise).map(({ text }) => text),
      ["console"],
    );
    controller.abort();
    assert.deepEqual(await result, []);
    assert.equal(session.requests[0].options.signal.aborted, true);
    startup.resolve(slow);
    await Promise.resolve();
    assert.equal(slow.requests.length, 0);
  });

  it("keeps the selected source stable across a delayed server response and caches its details", async () => {
    const startup = Promise.withResolvers();
    const publication = Promise.withResolvers();
    const fast = sessionWith(
      (method) =>
        method === "completionItem/resolve"
          ? { label: "console", documentation: "Console documentation" }
          : [{ label: "console" }],
      { completionProvider: { resolveProvider: true } },
    );
    const slow = sessionWith(() => [{ label: "config" }]);
    const manager = managerWith(fast, slow);
    manager.sessionsForEditorWhenReady = () => [fast, startup.promise];
    provider = new CompletionProvider(manager);
    const request = requestFor(stubEditor());
    const final = provider.getSuggestions({ ...request, publishSuggestions: publication.resolve });
    const [selected] = await publication.promise;
    const detailed = await provider.getSuggestionDetailsOnSelect(selected);
    startup.resolve(slow);
    const items = await final;
    assert.deepEqual(
      items.map((item) => item.text),
      ["config", "console"],
    );
    assert.ok(items[1] === selected, "Autocomplete should recognize its already resolved row");
    const cached = await provider.getSuggestions({ ...request, activatedManually: false });
    assert.ok(cached[1] === detailed, "The next request should reuse the resolved documentation");
  });

  it("retries only the incomplete or failed source and scopes incomplete triggers to the word", async () => {
    const complete = sessionWith(() => [{ label: "console" }]);
    const incomplete = sessionWith(() => ({ isIncomplete: true, items: [{ label: "const" }] }));
    const failed = sessionWith(() => {
      if (failed.requests.length === 1) throw new Error("indexing");
      return [{ label: "continue" }];
    });
    provider = new CompletionProvider(managerWith(complete, incomplete, failed));
    const editor = stubEditor("con con");
    const automatic = (column, prefix) =>
      provider.getSuggestions({
        editor,
        bufferPosition: { row: 0, column },
        prefix,
        triggerKind: 1,
      });
    await automatic(2, "co");
    assert.deepEqual(
      (await automatic(3, "con")).map(({ text }) => text),
      ["console", "const", "continue"],
    );
    assert.equal(complete.requests.length, 1);
    assert.deepEqual(incomplete.requests[1].params.context, { triggerKind: 3 });
    assert.deepEqual(failed.requests[1].params.context, { triggerKind: 1 });
    await automatic(7, "con");
    assert.deepEqual(incomplete.requests[2].params.context, { triggerKind: 1 });
    await provider.getSuggestions({ ...requestFor(editor, 7), prefix: "con" });
    assert.deepEqual(incomplete.requests[3].params.context, { triggerKind: 1 });
  });

  it("abandons edited source even when the server ignores cancellation", async () => {
    emitter = new Emitter();
    const started = Promise.withResolvers(),
      reply = Promise.withResolvers();
    const session = sessionWith((_method, _params, { signal }) => {
      started.resolve(signal);
      return reply.promise;
    });
    provider = new CompletionProvider(managerWith(session));
    const editor = stubEditor();
    editor.getBuffer = () => ({ onDidChange: (callback) => emitter.on("change", callback) });
    const result = provider.getSuggestions(requestFor(editor));
    const signal = await started.promise;
    emitter.emit("change");
    assert.equal(signal.aborted, true);
    reply.resolve({ items: [{ label: "stale" }] });
    assert.deepEqual(await result, []);
    assert.equal(provider.cache, null);
  });

  it("cancels an outstanding lookup only once across edits and replacement", async () => {
    emitter = new Emitter();
    const startup = Promise.withResolvers();
    const session = sessionWith(() => ({ items: [{ label: "console" }] }));
    const manager = managerWith(session);
    manager.activeSessionsForEditor = () => startup.promise;
    provider = new CompletionProvider(manager);
    const editor = stubEditor();
    editor.getBuffer = () => ({ onDidChange: (callback) => emitter.on("change", callback) });
    const first = provider.getSuggestions(requestFor(editor));
    const abort = mock.method(provider.abortController, "abort");
    emitter.emit("change");
    emitter.emit("change");
    const second = provider.getSuggestions(requestFor(editor));
    assert.equal(abort.mock.callCount(), 1);
    startup.resolve([session]);
    assert.deepEqual(await first, []);
    assert.equal((await second).length, 1);
    assert.equal(session.requests.length, 1);
  });

  it("sends the latest automatic lookup at the end of the current throttle interval", async (t) => {
    using clock = useClock(t);
    t.mock.method(performance, "now", () => Date.now());
    const started = Promise.withResolvers(),
      reply = Promise.withResolvers();
    const session = sessionWith((_method, _params, { signal }) => {
      started.resolve(signal);
      return reply.promise;
    });
    provider = new CompletionProvider(managerWith(session));
    const editor = stubEditor();
    const request = { ...requestFor(editor), activatedManually: false };
    const first = provider.getSuggestions(request);
    await started.promise;
    const second = provider.getSuggestions({ ...request, bufferPosition: { row: 0, column: 3 } });
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(session.requests.length, 1);
    clock.tick(25);
    const third = provider.getSuggestions({ ...request, bufferPosition: { row: 0, column: 4 } });
    assert.deepEqual(await second, []);
    await globalThis.flushMicrotasks();
    clock.tick(24);
    await globalThis.flushMicrotasks();
    assert.equal(session.requests.length, 1);
    clock.tick(1);
    await globalThis.flushMicrotasks();
    assert.deepEqual(
      session.requests.map(({ params }) => params.position.character),
      [2, 4],
    );
    reply.resolve({ items: [{ label: "console" }] });
    assert.deepEqual(await first, []);
    assert.equal((await third).length, 1);
  });

  it("does not delay manual invocation, trigger characters or complete cached results", async () => {
    const session = sessionWith(() => ({ items: [{ label: "console" }] }), {
      completionProvider: { triggerCharacters: ["."] },
    });
    provider = new CompletionProvider(managerWith(session));
    const wait = mock.method(provider, "waitForAutomaticRequest");
    const editor = stubEditor("co.");
    await provider.getSuggestions(requestFor(editor));
    assert.equal(wait.mock.callCount(), 0);
    await provider.getSuggestions({ ...requestFor(editor), activatedManually: false });
    assert.equal(session.requests.length, 1);
    assert.equal(wait.mock.callCount(), 0);
    provider.cache = null;
    await provider.getSuggestions({
      ...requestFor(editor, 3),
      prefix: "",
      activatedManually: false,
    });
    assert.equal(session.requests.length, 2);
    assert.equal(wait.mock.callCount(), 0);
  });

  it("cancels startup and releases a cached editor when disposed", async () => {
    const startup = Promise.withResolvers();
    const session = sessionWith(() => ({ items: [{ label: "console" }] }));
    const manager = managerWith(session);
    provider = new CompletionProvider(manager);
    const editor = stubEditor();
    const subscription = { dispose: mock.fn() };
    editor.onDidDestroy = () => subscription;
    await provider.getSuggestions(requestFor(editor));
    manager.activeSessionsForEditor = () => startup.promise;
    const result = provider.getSuggestions(requestFor(editor));
    const signal = provider.abortController.signal;
    provider.dispose();
    assert.equal(signal.aborted, true);
    assert.notEqual(subscription.dispose.mock.callCount(), 0);
    assert.equal(provider.cache, null);
    startup.resolve([session]);
    assert.deepEqual(await result, []);
    assert.equal(session.requests.length, 1);
  });

  it("rejects a superseded resolve reply even when the server ignores its signal", async () => {
    const replies = [Promise.withResolvers(), Promise.withResolvers()];
    let next = 0;
    const session = sessionWith(
      (method) =>
        method === "completionItem/resolve"
          ? replies[next++].promise
          : { items: [{ label: "console" }] },
      { completionProvider: { resolveProvider: true } },
    );
    provider = new CompletionProvider(managerWith(session));
    const [suggestion] = await provider.getSuggestions(requestFor(stubEditor()));
    const first = provider.getSuggestionDetailsOnSelect(suggestion);
    const second = provider.getSuggestionDetailsOnSelect({ ...suggestion });
    replies[1].resolve({ label: "console", documentation: "fresh" });
    assert.equal((await second).description, "fresh");
    replies[0].resolve({ label: "console", documentation: "stale" });
    assert.equal(await first, suggestion);
    assert.equal(provider.cache.entries.get(session).items[0].description, undefined);
  });
});

describe("CompletionProvider item mapping", () => {
  const suggestionFor = async (item) => {
    const provider = new CompletionProvider(managerWith(sessionWith(() => ({ items: [item] }))));
    const suggestions = await provider.getSuggestions({
      editor: stubEditor("con"),
      bufferPosition: { row: 0, column: 2 },
      prefix: "co",
    });
    return suggestions[0];
  };

  it("renders markdown documentation as markdown", async () => {
    const suggestion = await suggestionFor({
      label: "console",
      documentation: { kind: "markdown", value: "**bold** and `code`" },
    });
    assert.equal(suggestion.descriptionMarkdown, "**bold** and `code`");
    assert.equal(typeof suggestion.descriptionCodeBlockRenderer, "function");
    // The plain field stays populated: it is what the popup measures and what
    // any text-only consumer reads.
    assert.equal(suggestion.description, "**bold** and `code`");
  });

  it("leaves plaintext documentation as plain text", async () => {
    const suggestion = await suggestionFor({
      label: "console",
      documentation: { kind: "plaintext", value: "**not bold**" },
    });
    assert.equal(suggestion.descriptionMarkdown, undefined);
    assert.equal(suggestion.descriptionCodeBlockRenderer, undefined);
    assert.equal(suggestion.description, "**not bold**");
  });

  it("leaves string documentation as plain text", async () => {
    const suggestion = await suggestionFor({ label: "console", documentation: "plain" });
    assert.equal(suggestion.descriptionMarkdown, undefined);
    assert.equal(suggestion.description, "plain");
  });

  it("maps labelDetails onto the detail and the right label", async () => {
    const suggestion = await suggestionFor({
      label: "readFile",
      labelDetails: { detail: "(path: string): Buffer", description: "node:fs" },
    });
    assert.equal(suggestion.displayText, "readFile");
    assert.equal(suggestion.displayTextDetail, "(path: string): Buffer");
    assert.equal(suggestion.rightLabel, "node:fs");
  });

  it("passes through the fields autocomplete now understands", async () => {
    const suggestion = await suggestionFor({
      label: "<console>",
      filterText: "console",
      preselect: true,
      commitCharacters: ["(", "."],
    });
    assert.equal(suggestion.filterText, "console");
    assert.equal(suggestion.preselect, true);
    assert.deepEqual(suggestion.commitCharacters, ["(", "."]);
  });

  it("inherits commit characters from the list defaults", async () => {
    const provider = new CompletionProvider(
      managerWith(
        sessionWith(() => ({
          itemDefaults: { commitCharacters: ["("] },
          items: [{ label: "own", commitCharacters: ["."] }, { label: "inherited" }],
        })),
      ),
    );
    const suggestions = await provider.getSuggestions({
      editor: stubEditor("con"),
      bufferPosition: { row: 0, column: 2 },
      prefix: "co",
    });
    const byLabel = Object.fromEntries(suggestions.map((s) => [s.displayText, s]));
    assert.deepEqual(byLabel.inherited.commitCharacters, ["("]);
    // An item's own list wins over the default.
    assert.deepEqual(byLabel.own.commitCharacters, ["."]);
  });

  it("strikes through a deprecated item", async () => {
    // The 3.15 tag and the boolean it replaced both mean the same thing, and
    // servers in the field still send either.
    assert.equal((await suggestionFor({ label: "old", tags: [1] })).className, "ide-strike");
    assert.equal((await suggestionFor({ label: "old", deprecated: true })).className, "ide-strike");
    assert.equal((await suggestionFor({ label: "current" })).className, undefined);
    // Tag 1 is the only deprecation tag; anything else must not strike.
    assert.equal((await suggestionFor({ label: "current", tags: [2] })).className, undefined);
  });

  it("passes the insert-text mode through, including from the list defaults", async () => {
    assert.equal((await suggestionFor({ label: "asIs", insertTextMode: 1 })).insertTextMode, 1);

    const provider = new CompletionProvider(
      managerWith(
        sessionWith(() => ({
          itemDefaults: { insertTextMode: 2 },
          items: [{ label: "inherited" }, { label: "own", insertTextMode: 1 }],
        })),
      ),
    );
    const suggestions = await provider.getSuggestions({
      editor: stubEditor("con"),
      bufferPosition: { row: 0, column: 2 },
      prefix: "co",
    });
    const byLabel = Object.fromEntries(suggestions.map((s) => [s.displayText, s]));
    assert.equal(byLabel.inherited.insertTextMode, 2);
    assert.equal(byLabel.own.insertTextMode, 1);
  });

  it("advertises insert-text mode support", () => {
    const completion = CompletionProvider.capabilities.textDocument.completion;
    assert.deepEqual(completion.completionItem.insertTextModeSupport.valueSet, [1, 2]);
    assert.ok(completion.completionList.itemDefaults.includes("insertTextMode"));
  });

  it("advertises deprecated tag support", () => {
    const completionItem = CompletionProvider.capabilities.textDocument.completion.completionItem;
    assert.deepEqual(completionItem.tagSupport.valueSet, [1]);
  });

  it("advertises labelDetails support", () => {
    const completionItem = CompletionProvider.capabilities.textDocument.completion.completionItem;
    assert.equal(completionItem.labelDetailsSupport, true);
    assert.ok(completionItem.resolveSupport.properties.includes("labelDetails"));
  });

  it("advertises commit character support", () => {
    const completion = CompletionProvider.capabilities.textDocument.completion;
    assert.equal(completion.completionItem.commitCharactersSupport, true);
    // A server is free to send the list once for the whole response rather
    // than repeating it on every item.
    assert.ok(completion.completionList.itemDefaults.includes("commitCharacters"));
  });
});

describe("CompletionProvider trigger characters", () => {
  const runningWith = (...triggerCharacters) =>
    sessionWith(() => ({ items: [] }), { completionProvider: { triggerCharacters } });

  it("unions the characters of every running session", () => {
    const provider = new CompletionProvider(managerWith(runningWith("."), runningWith(".", "<")));
    assert.deepEqual([...provider.triggerCharacters], [".", "<"]);
  });

  it("ignores sessions that are not running", () => {
    const starting = runningWith("@");
    starting.state = "starting";
    const provider = new CompletionProvider(managerWith(runningWith("."), starting));
    assert.deepEqual([...provider.triggerCharacters], ["."]);
  });

  it("ignores a server that advertises none", () => {
    const provider = new CompletionProvider(
      managerWith(sessionWith(() => ({ items: [] }), { completionProvider: {} })),
    );
    assert.deepEqual([...provider.triggerCharacters], []);
  });

  it("answers from the sessions running now, not those running at registration", () => {
    const manager = managerWith();
    const provider = new CompletionProvider(manager);
    assert.deepEqual([...provider.triggerCharacters], []);

    // Servers start well after the provider is handed to autocomplete, which
    // reads this getter on every keystroke for exactly that reason.
    manager.sessions.set("late", runningWith("."));
    assert.deepEqual([...provider.triggerCharacters], ["."]);

    manager.sessions.delete("late");
    assert.deepEqual([...provider.triggerCharacters], []);
  });
});

describe("CompletionProvider resolve and commands", () => {
  const resolvingProvider = (respond, options) => {
    const session = sessionWith(respond, {
      completionProvider: { resolveProvider: true },
    });
    return { session, provider: new CompletionProvider(managerWith(session), options) };
  };

  const selectFirst = async (provider, session) => {
    const suggestions = await provider.getSuggestions({
      editor: stubEditor("con"),
      bufferPosition: { row: 0, column: 2 },
      prefix: "co",
    });
    session.requests.length = 0;
    return suggestions[0];
  };

  it("keeps fields the resolve response leaves out", async () => {
    const { session, provider } = resolvingProvider((method) =>
      method === "completionItem/resolve"
        ? // A sparse response: only documentation came back.
          { label: "console", documentation: "docs" }
        : {
            items: [
              {
                label: "console",
                detail: "the console",
                additionalTextEdits: [
                  {
                    range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
                    newText: "import x\n",
                  },
                ],
              },
            ],
          },
    );
    const first = await selectFirst(provider, session);
    assert.equal(first.additionalTextEdits.length, 1);

    const detailed = await provider.getSuggestionDetailsOnSelect(first);
    assert.equal(detailed.description, "docs");
    // Spreading the sparse response wholesale would drop both of these.
    assert.equal(detailed.leftLabel, "the console");
    assert.equal(detailed.additionalTextEdits.length, 1);
  });

  it("resolves an item only once", async () => {
    const { session, provider } = resolvingProvider((method) =>
      method === "completionItem/resolve"
        ? { label: "console", documentation: "docs" }
        : { items: [{ label: "console" }] },
    );
    const first = await selectFirst(provider, session);
    const detailed = await provider.getSuggestionDetailsOnSelect(first);
    await provider.getSuggestionDetailsOnSelect(detailed);
    assert.equal(session.requests.length, 1);
  });

  it("keeps newly resolved signatures out of the completion rows and in their documentation", async () => {
    const { session, provider } = resolvingProvider((method, item) =>
      method === "completionItem/resolve"
        ? { label: item.label, detail: `(alias) const ${item.label}: string` }
        : { items: [{ label: "console" }, { label: "constant" }] },
    );
    const [first, second] = await provider.getSuggestions({
      editor: stubEditor(),
      bufferPosition: { row: 0, column: 2 },
      prefix: "co",
    });
    for (const suggestion of [first, second]) {
      const detailed = await provider.getSuggestionDetailsOnSelect(suggestion);
      assert.equal(detailed.leftLabel, undefined);
      assert.equal(detailed.description, `(alias) const ${suggestion.displayText}: string`);
      assert.equal(suggestion.leftLabel, undefined);
    }
    assert.equal(
      provider.cache.entries
        .get(session)
        .items.every((suggestion) => suggestion.leftLabel === undefined),
      true,
    );
    assert.equal(
      session.requests.filter(({ method }) => method === "completionItem/resolve").length,
      2,
    );
  });

  it("keeps the original row label while composing a changed signature with plain documentation", async () => {
    for (const documentation of [
      "Console documentation.",
      { kind: "plaintext", value: "Console documentation." },
    ]) {
      const { session, provider } = resolvingProvider((method) =>
        method === "completionItem/resolve"
          ? { label: "console", detail: "const console: Console", documentation }
          : { items: [{ label: "console", detail: "Console" }] },
      );
      const first = await selectFirst(provider, session);
      const detailed = await provider.getSuggestionDetailsOnSelect(first);
      assert.equal(detailed.leftLabel, "Console");
      assert.equal(detailed.description, "const console: Console\n\nConsole documentation.");
      assert.equal(detailed.descriptionMarkdown, undefined);
    }
  });

  it("shows a signature without repeating an unchanged initial row label", async () => {
    const { session, provider } = resolvingProvider((method) =>
      method === "completionItem/resolve"
        ? { label: "console", detail: "Console", documentation: "Console documentation." }
        : { items: [{ label: "console", detail: "Console" }] },
    );
    const detailed = await provider.getSuggestionDetailsOnSelect(
      await selectFirst(provider, session),
    );
    assert.equal(detailed.leftLabel, "Console");
    assert.equal(detailed.description, "Console documentation.");
  });

  it("renders a resolved signature as literal TypeScript with empty Markdown documentation", async () => {
    const signature = "const value: `prefix```suffix`";
    const { session, provider } = resolvingProvider((method) =>
      method === "completionItem/resolve"
        ? { label: "console", detail: signature, documentation: { kind: "markdown", value: "" } }
        : { items: [{ label: "console" }] },
    );
    const detailed = await provider.getSuggestionDetailsOnSelect(
      await selectFirst(provider, session),
    );
    assert.equal(detailed.leftLabel, undefined);
    assert.equal(detailed.description, signature);
    assert.equal(detailed.descriptionMarkdown, `\`\`\`\`typescript\n${signature}\n\`\`\`\``);
    assert.equal(typeof detailed.descriptionCodeBlockRenderer, "function");
  });

  it("combines a typed JavaScript signature with the server's Markdown documentation", async () => {
    const { provider } = resolvingProvider((method) =>
      method === "completionItem/resolve"
        ? {
            label: "console",
            detail: "const console: Console",
            documentation: { kind: "markdown", value: "**Console** documentation." },
          }
        : { items: [{ label: "console" }] },
    );
    const editor = stubEditor();
    editor.getGrammar = () => ({ scopeName: "source.js", name: "JavaScript" });
    const [first] = await provider.getSuggestions({
      editor,
      bufferPosition: { row: 0, column: 2 },
      prefix: "co",
    });
    const detailed = await provider.getSuggestionDetailsOnSelect(first);
    assert.equal(detailed.description, "const console: Console\n\n**Console** documentation.");
    assert.equal(
      detailed.descriptionMarkdown,
      "```typescript\nconst console: Console\n```\n\n**Console** documentation.",
    );
    assert.equal(typeof detailed.descriptionCodeBlockRenderer, "function");
  });

  it("clears old documentation while retaining a newly resolved signature", async () => {
    for (const documentation of [null, "", { kind: "markdown", value: "" }]) {
      const { session, provider } = resolvingProvider((method) =>
        method === "completionItem/resolve"
          ? { label: "console", detail: "const console: Console", documentation }
          : {
              items: [
                {
                  label: "console",
                  documentation: { kind: "markdown", value: "**Old documentation**" },
                },
              ],
            },
      );
      const detailed = await provider.getSuggestionDetailsOnSelect(
        await selectFirst(provider, session),
      );
      assert.equal(detailed.description, "const console: Console");
      assert.ok(!(detailed.descriptionMarkdown || "").includes("Old documentation"));
      if (documentation?.kind === "markdown") {
        assert.ok(detailed.descriptionMarkdown.includes("const console: Console"));
      } else {
        assert.equal(detailed.descriptionMarkdown, undefined);
        assert.equal(detailed.descriptionCodeBlockRenderer, undefined);
      }
    }
  });

  it("attaches the shared renderer when resolving Markdown documentation", async () => {
    const { session, provider } = resolvingProvider((method) =>
      method === "completionItem/resolve"
        ? {
            label: "console",
            documentation: {
              kind: "markdown",
              value: "```typescript\n(parameter) value: string\n```",
            },
          }
        : { items: [{ label: "console" }] },
    );
    const first = await selectFirst(provider, session);
    assert.equal(first.descriptionCodeBlockRenderer, undefined);
    const detailed = await provider.getSuggestionDetailsOnSelect(first);
    assert.equal(typeof detailed.descriptionCodeBlockRenderer, "function");
    assert.ok(detailed.descriptionMarkdown.includes("(parameter) value: string"));
  });

  it("replaces old Markdown and its renderer when resolve explicitly supplies plain or empty documentation", async () => {
    for (const documentation of [
      { kind: "plaintext", value: "Plain documentation." },
      "Plain documentation.",
      { kind: "markdown", value: "" },
      null,
    ]) {
      const { session, provider } = resolvingProvider((method) =>
        method === "completionItem/resolve"
          ? { label: "console", documentation }
          : {
              items: [
                {
                  label: "console",
                  documentation: { kind: "markdown", value: "**Old documentation**" },
                },
              ],
            },
      );
      const first = await selectFirst(provider, session);
      assert.equal(typeof first.descriptionCodeBlockRenderer, "function");
      const detailed = await provider.getSuggestionDetailsOnSelect(first);
      assert.equal(detailed.descriptionMarkdown, undefined);
      assert.equal(detailed.descriptionCodeBlockRenderer, undefined);
      assert.equal(
        detailed.description,
        typeof documentation === "string" ? documentation : documentation?.value,
      );
    }
  });

  it("preserves Markdown and its renderer when resolve omits documentation", async () => {
    const { session, provider } = resolvingProvider((method) =>
      method === "completionItem/resolve"
        ? { label: "console", detail: "resolved detail" }
        : {
            items: [
              { label: "console", documentation: { kind: "markdown", value: "**Documentation**" } },
            ],
          },
    );
    const first = await selectFirst(provider, session);
    const detailed = await provider.getSuggestionDetailsOnSelect(first);
    assert.equal(detailed.leftLabel, undefined);
    assert.equal(detailed.description, "resolved detail\n\n**Documentation**");
    assert.equal(
      detailed.descriptionMarkdown,
      "```typescript\nresolved detail\n```\n\n**Documentation**",
    );
    assert.equal(detailed.descriptionCodeBlockRenderer, first.descriptionCodeBlockRenderer);
  });

  it("cancels a resolve that the next selection supersedes", async () => {
    const details = Promise.withResolvers();
    const signals = [];
    const { session, provider } = resolvingProvider(async (method, _params, options) => {
      if (method !== "completionItem/resolve") return { items: [{ label: "console" }] };
      signals.push(options.signal);
      await details.promise;
      if (options.signal.aborted) throw new Error("cancelled");
      return { label: "console", documentation: "docs" };
    });
    const first = await selectFirst(provider, session);

    const stale = provider.getSuggestionDetailsOnSelect(first);
    const fresh = provider.getSuggestionDetailsOnSelect({ ...first });
    details.resolve();
    assert.deepEqual(
      signals.map((signal) => signal.aborted),
      [true, false],
    );
    // The superseded request resolves to the item it was given, unchanged.
    assert.equal((await stale).description, undefined);
    assert.equal((await fresh).description, "docs");
  });

  it("routes a request to reopen suggestions to the editor that inserted the completion", async () => {
    const result = Promise.resolve();
    const activateSuggestionList = mock.fn(() => result);
    const { session, provider } = resolvingProvider(
      () => ({
        items: [{ label: "console", command: { command: "editor.action.triggerSuggest" } }],
      }),
      { activateSuggestionList },
    );
    const suggestion = await selectFirst(provider, session);
    const editor = { getPath: () => filePath };
    mock.method(lumine.commands, "dispatch", () => {});

    assert.equal(provider.onDidInsertSuggestion({ editor, suggestion }), undefined);
    globalThis.assertCalledWith(activateSuggestionList, editor);
    assert.equal(lumine.commands.dispatch.mock.callCount(), 0);
    assert.equal(session.requests.length, 0);
  });

  it("reports a server command that fails", async () => {
    const { session, provider } = resolvingProvider((method) => {
      if (method === "workspace/executeCommand") throw new Error("no such command");
      return { items: [{ label: "console", command: { command: "server.doThing" } }] };
    });
    const suggestion = await selectFirst(provider, session);

    provider.onDidInsertSuggestion({ editor: stubEditor("con"), suggestion });
    const warning = await globalThis.conditionPromise(
      () =>
        lumine.notifications
          .getNotifications()
          .find((n) => n.getMessage() === "Language server command failed"),
      "a failed completion command warning",
    );
    assert.equal(warning.getDetail(), "Command: server.doThing\n\nno such command");
  });
});

describe("CompletionProvider duplicate server data", () => {
  const request = {
    editor: stubEditor("<"),
    bufferPosition: { row: 0, column: 1 },
    prefix: "<",
  };

  it("avoids serializing unique labels and shares suffix and Markdown work within an adapter", async (t) => {
    const data = { toJSON: t.mock.fn(() => "unique") };
    const item = (label) => ({
      label,
      data,
      documentation: { kind: "markdown", value: "**Documentation**" },
      textEdit: {
        insert: itemWithEdit(label, 1).textEdit.range,
        replace: itemWithEdit(label, 3).textEdit.range,
        newText: label,
      },
    });
    const session = sessionWith(() => [item("link"), item("list")]);
    session.adapter = { getDocumentationCodeBlockProjection() {} };
    const provider = new CompletionProvider(managerWith(session));
    t.after(() => provider.dispose());
    lumine.config.set("autocomplete.consumeSuffix", true);
    const read = t.mock.method(lumine.config, "get");
    const [first, second] = await provider.getSuggestions(request);
    assert.equal(
      globalThis.callArgs(read).filter(([key]) => key === "autocomplete.consumeSuffix").length,
      1,
    );
    assert.equal(data.toJSON.mock.callCount(), 0);
    assert.equal(first.textEdit.range[1][1], 3);
    assert.equal(second.textEdit.range[1][1], 3);
    assert.equal(first.descriptionCodeBlockRenderer, second.descriptionCodeBlockRenderer);
    lumine.config.set("autocomplete.consumeSuffix", false);
    const [refreshed] = await provider.getSuggestions({ ...request, activatedManually: true });
    assert.equal(first.descriptionCodeBlockRenderer, refreshed.descriptionCodeBlockRenderer);
    assert.equal(refreshed.textEdit.range[1][1], 1);
  });

  it("merges identical insertions from one server and keeps available documentation", async () => {
    const item = itemWithEdit("link", 1);
    const session = sessionWith(() => ({
      items: [item, { ...item, documentation: { kind: "markdown", value: "A stylesheet link." } }],
    }));
    const provider = new CompletionProvider(managerWith(session));
    const suggestions = await provider.getSuggestions(request);
    assert.equal(suggestions.length, 1);
    assert.equal(suggestions[0].descriptionMarkdown, "A stylesheet link.");
    assert.equal(typeof suggestions[0].descriptionCodeBlockRenderer, "function");
  });

  it("preserves distinct edits, resolve identities and overload signatures", async () => {
    const item = itemWithEdit("link", 1);
    const session = sessionWith(() => ({
      items: [
        item,
        { ...item, textEdit: { ...item.textEdit, newText: 'link href="$1"' } },
        { ...item, data: { symbol: 1 } },
        { ...item, data: { symbol: 2 } },
        { ...item, detail: "(path: string)" },
        { ...item, detail: "(path: URL)" },
      ],
    }));
    const provider = new CompletionProvider(managerWith(session));
    assert.equal((await provider.getSuggestions(request)).length, 6);
  });

  it("keeps identical suggestions from independent servers on their original sessions", async () => {
    const response = () => ({ items: [itemWithEdit("link", 1)] });
    const first = sessionWith(response);
    const second = sessionWith(response);
    const provider = new CompletionProvider(managerWith(first, second));
    const suggestions = await provider.getSuggestions(request);
    assert.equal(suggestions.length, 2);
    assert.deepEqual(
      suggestions.map((item) => item._lspSession),
      [first, second],
    );
  });
});

describe("CompletionProvider member previews", () => {
  async function setup(t, { prefix = "math.", legacy = false, adapter, members } = {}) {
    const grammar = await lumine.packages.activatePackage("language-text");
    await grammar.resourceLoadPromise;
    const directory = globalThis.createTempDirectory("ide-member-");
    const editor = await lumine.workspace.open(path.join(directory, "source.txt"));
    t.after(() => editor.destroy());
    editor.setText(`# 😀\r\n${prefix} + 1\r\n`);
    editor.setCursorBufferPosition([1, prefix.length]);
    const session = sessionWith(() =>
      session.requests.length === 1
        ? {
            isIncomplete: true,
            items: members ?? [
              { label: "sqrt" },
              { label: "sin", command: { command: "server.run", title: "Run" } },
            ],
          }
        : { items: [{ label: "sqrt", detail: "fresh" }] },
    );
    session.adapter = adapter;
    const manager = managerWith(session);
    manager.sessionsForEditor = () => [session];
    const uri = manager.uriForEditor(editor);
    const document = { editor };
    session.documents = new Map([[uri, document]]);
    const provider = new CompletionProvider(manager);
    t.after(() => provider.dispose());
    const refine = t.mock.fn();
    const complete = (word, refineSuggestions = legacy ? undefined : refine) =>
      provider.getSuggestions({
        editor,
        bufferPosition: editor.getCursorBufferPosition(),
        prefix: word,
        activatedManually: word === "",
        triggerKind: 1,
        refineSuggestions,
      });
    const original = await complete("");
    editor.insertText("sqr");
    const preview = (previous = original[0], word = "sqr") =>
      provider.getSuggestionPreview({
        editor,
        bufferPosition: editor.getCursorBufferPosition(),
        prefix: word,
        previous,
      });
    return { editor, provider, session, uri, document, original, refine, complete, preview };
  }

  it("previews only names before syntax settles and recognizes only the matching fresh response", async (t) => {
    const adapter = {
      prepareMemberCompletions: (items) => ({
        detailsAreInformational: true,
        refine: (prefix) => items.filter((item) => item.label.startsWith(prefix)),
      }),
    };
    const { editor, session, original, preview, complete } = await setup(t, {
      adapter,
      members: [
        { label: "sqrt", kind: 3, sortText: "1", data: { private: true }, documentation: "old" },
        { label: "sin", kind: 3 },
      ],
    });
    assert.equal(preview({ ...original[0] }), null);
    const first = preview();
    assert.equal(first.items.length, 1);
    const [row] = first.items;
    const { _lspSession, ...shown } = row;
    assert.ok(_lspSession === session, "Keep the identity of the originating session");
    assert.deepEqual(shown, { text: "sqrt", displayText: "sqrt", type: "function", sortText: "1" });
    assert.equal(first.owns(row), false);
    assert.equal(first.owns(original[0]), false);
    editor.insertText("t");
    const next = preview(row, "sqrt");
    const [fresh] = await complete("sqrt");
    assert.equal(session.requests.length, 1);
    assert.equal(first.owns(fresh), false);
    assert.equal(next.owns({ ...fresh }), false);
    assert.equal(next.owns(fresh), true);
    const repeat = preview(fresh, "sqrt");
    assert.equal(repeat.owns(fresh), false);
    assert.equal(next.owns(fresh), false);
    const [repeated] = await complete("sqrt");
    assert.equal(repeat.owns(repeated), true);
    editor.backspace();
    assert.equal(repeat.owns(repeated), false);
    assert.equal(preview(repeated).items[0].text, "sqrt");
  });

  it("retires a preview when capabilities, the document or the active session change", async (t) => {
    const { provider, session, editor, uri, preview, complete } = await setup(t, {
      adapter: {
        prepareMemberCompletions: (items) => ({
          detailsAreInformational: true,
          refine: () => items,
        }),
      },
      members: [{ label: "sqrt" }],
    });
    const { owns } = preview();
    const [word] = await complete("sqr");
    assert.equal(owns(word), true);
    const options = session.capabilities.completionProvider;
    session.capabilities.completionProvider = {};
    assert.equal(owns(word), false);
    assert.equal(preview(), null);
    session.capabilities.completionProvider = options;
    const current = provider.manager.sessionsForEditor;
    provider.manager.sessionsForEditor = () => [];
    assert.equal(owns(word), false);
    assert.equal(preview(), null);
    provider.manager.sessionsForEditor = current;
    session.documents.set(uri, { editor });
    assert.equal(owns(word), false);
    assert.equal(preview(), null);
  });

  it("uses a certified dot list for successive prefixes without waiting for the server", async (t) => {
    const members = [{ label: "sqrt" }, { label: "isqrt" }, { label: "sin" }];
    const adapter = {
      prepareMemberCompletions: t.mock.fn((items, { position }) => ({
        detailsAreInformational: true,
        refine(prefix) {
          return items
            .filter((item) => item.label.includes(prefix))
            .map((item) => ({
              ...item,
              data: {
                position: { line: position.line, character: position.character + prefix.length },
              },
            }));
        },
      })),
    };
    const { editor, complete, session, provider, refine, uri } = await setup(t, {
      adapter,
      members,
    });
    const first = await complete("sqr");
    assert.deepEqual(
      first.map((item) => item.text),
      ["isqrt", "sqrt"],
    );
    assert.ok(first.every((item) => item.detailsAreInformational));
    assert.deepEqual(first[0]._lspItem.data.position, { line: 1, character: 8 });
    editor.insertText("t");
    const second = await complete("sqrt");
    assert.deepEqual(second[0]._lspItem.data.position, { line: 1, character: 9 });
    assert.equal(first[0]._lspItem.data.position.character, 8);
    assert.equal(members[0].data, undefined);
    assert.equal(session.requests.length, 1);
    assert.equal(refine.mock.callCount(), 0);
    assert.equal(adapter.prepareMemberCompletions.mock.callCount(), 1);
    assert.equal(adapter.prepareMemberCompletions.mock.calls[0].arguments[1].uri, uri);
    await provider.getSuggestions({
      editor,
      activatedManually: true,
      bufferPosition: editor.getCursorBufferPosition(),
      prefix: "sqrt",
    });
    assert.equal(session.requests.length, 2);
    assert.equal(session.requests[1].params.context.triggerKind, 1);
  });

  for (const reason of [
    "overload",
    "command",
    "edit",
    "snippet",
    "other edit",
    "stale document",
    "rejection",
    "unrelated name",
    "new command",
    "error",
  ]) {
    it(`uses the server for an unsafe member refinement: ${reason}`, async (t) => {
      const members = [{ label: "sqrt" }];
      if (reason === "overload") members.push({ label: "sqrt", detail: "overload" });
      if (reason === "command") members[0].command = { command: "after" };
      if (reason === "edit") members.push(itemWithEdit("sqr", 5));
      if (reason === "snippet") members[0].insertTextFormat = 2;
      const adapter = {
        prepareMemberCompletions(items, { prefix }) {
          if (prefix) return null;
          return {
            detailsAreInformational: true,
            refine() {
              if (reason === "rejection") return null;
              if (reason === "unrelated name") return [{ label: "elsewhere" }];
              if (reason === "new command")
                return [{ label: "sqrt", command: { command: "after" } }];
              if (reason === "error") throw new Error("Cannot filter");
              return items;
            },
          };
        },
      };
      const { editor, complete, session, uri, refine, preview } = await setup(t, {
        adapter,
        members,
      });
      if (reason === "other edit")
        editor.setTextInBufferRange(
          [
            [1, 0],
            [1, 1],
          ],
          "p",
        );
      if (reason === "stale document") session.documents.set(uri, { editor });
      assert.equal(preview(), null);
      const results = await complete("sqr");
      assert.equal(session.requests.length, 2);
      if (reason === "rejection") assert.equal(refine.mock.callCount(), 0);
      assert.equal(results[0].leftLabel, "fresh");
      assert.equal(results[0].detailsAreInformational, undefined);
    });
  }

  it("can insert a complete member list's ordinary word before the first documentation request", async (t) => {
    const { editor, provider, session } = await setup(t);
    const options = { resolveProvider: true };
    session.capabilityOptions = () => options;
    session.adapter = {
      prepareMemberCompletions: t.mock.fn(() => ({ detailsAreInformational: true })),
    };
    const send = t.mock.method(session, "request", async (method) =>
      method === "textDocument/completion" ? [{ label: "sqrt" }] : { documentation: "Square root" },
    );
    const [item] = await provider.getSuggestions({
      editor,
      bufferPosition: editor.getCursorBufferPosition(),
      prefix: "sqr",
      activatedManually: true,
    });
    assert.equal(item.detailsAreInformational, true);
    assert.equal(session.adapter.prepareMemberCompletions.mock.calls[0].arguments[1].prefix, "sqr");
    const paints = [];
    const dispose = t.mock.fn();
    t.mock.method(lumine.views, "afterNextPaint", (callback) => {
      paints.push(callback);
      return { dispose };
    });
    const controller = new AbortController();
    const pending = provider.getSuggestionDetailsOnSelect(item, { signal: controller.signal });
    assert.equal(send.mock.callCount(), 1);
    controller.abort();
    await pending;
    paints.shift()();
    assert.equal(dispose.mock.callCount(), 1);
    assert.equal(send.mock.callCount(), 1);

    // A paint alone must not start a resolve in the middle of a burst.
    const nextKey = new AbortController();
    const brief = provider.getSuggestionDetailsOnSelect(item, { signal: nextKey.signal });
    paints.shift()();
    await globalThis.flushMicrotasks(12);
    assert.equal(send.mock.callCount(), 1);
    nextKey.abort();
    await brief;
    assert.equal(send.mock.callCount(), 1);

    const [uri, original] = session.documents.entries().next().value;
    const replaced = provider.getSuggestionDetailsOnSelect(item);
    session.documents.set(uri, { editor });
    paints.shift()();
    await replaced;
    assert.equal(send.mock.callCount(), 1);
    session.documents.set(uri, original);

    const reading = provider.getSuggestionDetailsOnSelect(item);
    paints.shift()();
    assert.equal((await reading).description, "Square root");
    assert.equal(send.mock.callCount(), 2);

    const stale = provider.getSuggestionDetailsOnSelect(item);
    editor.insertText("t");
    paints.shift()();
    await stale;
    assert.equal(send.mock.callCount(), 2);

    const sent = Promise.withResolvers();
    const answer = Promise.withResolvers();
    send.mock.mockImplementation(() => {
      sent.resolve();
      return answer.promise;
    });
    const late = provider.getSuggestionDetailsOnSelect(item);
    paints.shift()();
    await sent.promise;
    session.documents.set(uri, { editor });
    answer.resolve({ documentation: "Retired" });
    assert.ok((await late) === item, "Ignore details for a replaced document");
  });

  it("does not reuse a complete informational result for another receiver", async (t) => {
    const { editor, provider, session } = await setup(t);
    session.adapter = { prepareMemberCompletions: () => ({ detailsAreInformational: true }) };
    const send = t.mock.method(session, "request", async () =>
      editor.getText().includes("math.") ? [{ label: "sqrt" }] : [],
    );
    const complete = (activatedManually, prefix) =>
      provider.getSuggestions({
        editor,
        bufferPosition: editor.getCursorBufferPosition(),
        prefix,
        activatedManually,
      });
    const [word] = await complete(true, "sqr");
    assert.equal(word.detailsAreInformational, true);
    editor.setTextInBufferRange(
      [
        [1, 0],
        [1, 4],
      ],
      "time",
    );
    editor.insertText("t");
    assert.deepEqual(await complete(false, "sqrt"), []);
    assert.equal(send.mock.callCount(), 2);
  });

  it("previews only ordinary words of the current server and still requests fresh results", async (t) => {
    const { session, complete, original, document, uri, provider } = await setup(t);
    const order = [];
    let owns;
    const results = await complete("sqr", (accepts) => {
      owns = accepts;
      order.push(session.requests.length);
    });
    assert.deepEqual(order, [1]);
    assert.equal(session.requests.length, 2);
    assert.deepEqual(session.requests[1].params.context, { triggerKind: 3 });
    assert.deepEqual(session.requests[1].params.position, { line: 1, character: 8 });
    assert.equal(results[0].leftLabel, "fresh");
    const command = original.find((row) => row.text === "sin");
    const word = original.find((row) => row.text === "sqrt");
    assert.equal(owns(command), false);
    assert.equal(owns(word), true);
    assert.equal(owns({ ...word, _lspSession: {} }), false);
    assert.equal(owns(results[0]), true);
    session.documents.set(uri, { editor: document.editor });
    assert.equal(owns(results[0]), false);
    session.documents.set(uri, document);
    session.state = "stopped";
    assert.equal(owns(results[0]), false);
    session.state = "running";
    provider.dispose();
    assert.equal(owns(results[0]), false);
  });

  for (const change of ["receiver", "suffix", "inserted text", "document", "alias", "non-member"]) {
    it(`requests fresh results without a preview for a changed ${change}`, async (t) => {
      const { editor, document, session, uri, complete, refine } = await setup(
        t,
        change === "non-member" ? { prefix: "let  " } : {},
      );
      if (change === "document") session.documents.set(uri, { editor });
      if (change === "alias") {
        const alias = lumine.workspace.buildTextEditor();
        t.after(() => alias.destroy());
        alias.setText(editor.getText());
        document.editor = alias;
      }
      const column = { receiver: 0, suffix: 11, "inserted text": 6 }[change];
      if (column != null)
        editor.setTextInBufferRange(
          [
            [1, column],
            [1, column + 1],
          ],
          "x",
        );
      const results = await complete("sqr");
      assert.equal(refine.mock.callCount(), 0);
      assert.equal(session.requests.length, 2);
      assert.equal(results[0].leftLabel, "fresh");
    });
  }

  it("still refreshes incomplete results for a consumer without the preview callback", async (t) => {
    const { session, complete } = await setup(t, { legacy: true });
    const results = await complete("sqr");
    assert.equal(results[0].leftLabel, "fresh");
    assert.equal(session.requests.length, 2);
    assert.deepEqual(session.requests[1].params.context, { triggerKind: 3 });
  });

  it("does not start an RPC if showing the preview synchronously disposes the provider", async (t) => {
    const { provider, complete, session } = await setup(t);
    assert.deepEqual(await complete("sqr", () => provider.dispose()), []);
    assert.equal(session.requests.length, 1);
    assert.equal(provider.cache, null);
  });
});

describe("CompletionProvider caching", () => {
  it("retains resolved documentation and the original row label when an identity cache is renewed", async () => {
    let source = "co";
    const grammar = { scopeName: "source.ts", name: "TypeScript" };
    const languageMode = {};
    const projectionFor = (text) => ({
      isIdentity: true,
      text,
      source: text,
      isCurrent: () => source === text,
    });
    const originalProjection = projectionFor(source);
    const session = sessionWith(
      (method) =>
        method === "completionItem/resolve"
          ? {
              label: "console",
              detail: "const console: Console",
              documentation: { kind: "markdown", value: "Console documentation." },
              projection: originalProjection,
            }
          : { items: [{ label: "console" }], projection: originalProjection },
      { completionProvider: { resolveProvider: true } },
    );
    session.responseProjection = (result) => result.projection;
    session.mapCompletionItem = (item) => item;
    session.currentDocumentProjection = async () => projectionFor(source);
    session.canRenewCompletionResponse = () => true;
    session.renewCompletionItem = (item, _editor, _uri, projection) => ({ ...item, projection });
    session.rememberCompletionResponse = (result, _editor, _uri, projection) => {
      result.projection = projection;
    };
    const editor = stubEditor();
    editor.getText = () => source;
    editor.getGrammar = () => grammar;
    editor.getBuffer = () => ({
      characterIndexForPosition: (position) => position.column,
      getLanguageMode: () => languageMode,
    });
    const provider = new CompletionProvider(managerWith(session));
    const [first] = await provider.getSuggestions({
      editor,
      bufferPosition: { row: 0, column: 2 },
      prefix: "co",
    });
    const detailed = await provider.getSuggestionDetailsOnSelect(first);
    source = "con";
    const [renewed] = await provider.getSuggestions({
      editor,
      bufferPosition: { row: 0, column: 3 },
      prefix: "con",
    });
    assert.deepEqual(
      session.requests.map(({ method }) => method),
      ["textDocument/completion", "completionItem/resolve"],
    );
    assert.notEqual(renewed, detailed);
    assert.equal(renewed.leftLabel, undefined);
    assert.equal(renewed.description, detailed.description);
    assert.equal(renewed.descriptionMarkdown, detailed.descriptionMarkdown);
    assert.equal(renewed.descriptionCodeBlockRenderer, detailed.descriptionCodeBlockRenderer);
    assert.equal(renewed._resolved, true);
    provider.dispose();
  });

  it("keeps a grown plain-text edit when resolve only fills in documentation", async () => {
    const command = { command: "editor.action.triggerSuggest" };
    const activateSuggestionList = mock.fn();
    const session = sessionWith(
      (method) =>
        method === "completionItem/resolve"
          ? { label: "console", documentation: "Console documentation" }
          : { items: [{ ...itemWithEdit("console", 2), command, insertText: "console.log" }] },
      { completionProvider: { resolveProvider: true } },
    );
    const provider = new CompletionProvider(managerWith(session), { activateSuggestionList });
    const editor = stubEditor("con");
    await provider.getSuggestions({ editor, bufferPosition: { row: 0, column: 2 }, prefix: "co" });
    const grown = (
      await provider.getSuggestions({
        editor,
        bufferPosition: { row: 0, column: 3 },
        prefix: "con",
      })
    )[0];
    const detailed = await provider.getSuggestionDetailsOnSelect(grown);
    assert.deepEqual(detailed.textEdit.range, [
      [0, 0],
      [0, 3],
    ]);
    assert.equal(detailed.description, "Console documentation");
    assert.equal(detailed.text, "console.log");
    provider.onDidInsertSuggestion({ editor, suggestion: detailed });
    assert.equal(activateSuggestionList.mock.callCount(), 1);
    provider.dispose();
  });
  it("keeps resolved details and anchored edits when a server echoes the original range", async (t) => {
    const additionalTextEdits = [
      {
        range: { start: { line: 0, character: 3 }, end: { line: 0, character: 9 } },
        newText: "tail",
      },
      {
        range: { start: { line: 1, character: 3 }, end: { line: 1, character: 9 } },
        newText: "later",
      },
    ];
    const session = sessionWith(
      (method, item) =>
        method === "completionItem/resolve"
          ? { ...item, documentation: "Console documentation", additionalTextEdits }
          : [itemWithEdit("console", 2)],
      { completionProvider: { resolveProvider: true } },
    );
    const provider = new CompletionProvider(managerWith(session));
    t.after(() => provider.dispose());
    const editor = stubEditor("cons");
    const complete = async (prefix) =>
      (
        await provider.getSuggestions({
          editor,
          bufferPosition: { row: 0, column: prefix.length },
          prefix,
        })
      )[0];
    await complete("co");
    const detailed = await provider.getSuggestionDetailsOnSelect(await complete("con"));
    assert.equal(detailed.textEdit.range[1][1], 3);
    assert.deepEqual(detailed.additionalTextEdits[0].range, [
      [0, 4],
      [0, 10],
    ]);
    for (const prefix of ["cons", "co"]) {
      const cached = await complete(prefix);
      assert.equal(cached.description, "Console documentation");
      assert.equal(cached.textEdit.range[1][1], prefix.length);
      assert.deepEqual(cached.additionalTextEdits[0].range, [
        [0, prefix.length + 1],
        [0, prefix.length + 7],
      ]);
      assert.deepEqual(cached.additionalTextEdits[1].range, [
        [1, 3],
        [1, 9],
      ]);
      await provider.getSuggestionDetailsOnSelect(cached);
    }
    assert.equal(session.requests.length, 2);
  });
  it("grows the cached edit range as the user keeps typing", async () => {
    const session = sessionWith(() => ({
      isIncomplete: false,
      items: [itemWithEdit("console", 2)],
    }));
    const provider = new CompletionProvider(managerWith(session));
    const editor = stubEditor("con");

    // First request at column 2, having typed "co".
    const first = await provider.getSuggestions({
      editor,
      bufferPosition: { row: 0, column: 2 },
      prefix: "co",
    });
    assert.deepEqual(first[0].textEdit.range, [
      [0, 0],
      [0, 2],
    ]);

    // One more character: the cache answers, but the replaced span must now
    // cover "con" too. Leaving it at column 2 inserts "console" over "co" and
    // strands the "n", producing "consolen".
    const second = await provider.getSuggestions({
      editor,
      bufferPosition: { row: 0, column: 3 },
      prefix: "con",
    });
    assert.equal(session.requests.length, 1);
    assert.deepEqual(second[0].textEdit.range, [
      [0, 0],
      [0, 3],
    ]);
    assert.equal(second[0].textEdit.newText, "console");
  });

  it("re-anchors from the original range rather than compounding", async () => {
    const session = sessionWith(() => ({ items: [itemWithEdit("console", 2)] }));
    const provider = new CompletionProvider(managerWith(session));
    const editor = stubEditor("cons");
    await provider.getSuggestions({ editor, bufferPosition: { row: 0, column: 2 }, prefix: "co" });
    await provider.getSuggestions({ editor, bufferPosition: { row: 0, column: 3 }, prefix: "con" });
    const third = await provider.getSuggestions({
      editor,
      bufferPosition: { row: 0, column: 4 },
      prefix: "cons",
    });
    assert.deepEqual(third[0].textEdit.range, [
      [0, 0],
      [0, 4],
    ]);
  });

  it("leaves suggestions without an edit range untouched", async () => {
    const session = sessionWith(() => ({ items: [{ label: "console" }] }));
    const provider = new CompletionProvider(managerWith(session));
    const editor = stubEditor("con");
    await provider.getSuggestions({ editor, bufferPosition: { row: 0, column: 2 }, prefix: "co" });
    const second = await provider.getSuggestions({
      editor,
      bufferPosition: { row: 0, column: 3 },
      prefix: "con",
    });
    assert.equal(second[0].textEdit, undefined);
    assert.equal(second[0].text, "console");
  });

  it("does not cache the empty result of a superseded request", async () => {
    const { promise: started, resolve: markStarted } = Promise.withResolvers();
    const { promise: gate, resolve: release } = Promise.withResolvers();
    const session = sessionWith(async (_method, _params, options) => {
      // The first request hangs until the second one has aborted it.
      if (session.requests.length === 1) {
        markStarted();
        await gate;
        if (options.signal.aborted) throw new Error("cancelled");
      }
      return { items: [itemWithEdit("console", 3)] };
    });
    const provider = new CompletionProvider(managerWith(session));
    const editor = stubEditor("con");

    const stale = provider.getSuggestions({
      editor,
      bufferPosition: { row: 0, column: 2 },
      prefix: "co",
    });
    await started;
    const fresh = await provider.getSuggestions({
      editor,
      bufferPosition: { row: 0, column: 3 },
      prefix: "con",
    });
    release();
    assert.deepEqual(await stale, []);
    assert.equal(fresh.length, 1);

    // The aborted request must not have replaced the good cache with an empty
    // one, which would starve every later keystroke of this word.
    const next = await provider.getSuggestions({
      editor,
      bufferPosition: { row: 0, column: 4 },
      prefix: "cons",
    });
    assert.equal(next.length, 1);
  });

  it("picks the insert or replace range according to consumeSuffix", async () => {
    const insertReplace = {
      label: "console",
      textEdit: {
        insert: { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } },
        replace: { start: { line: 0, character: 0 }, end: { line: 0, character: 7 } },
        newText: "console",
      },
    };
    const editor = stubEditor("console");

    lumine.config.set("autocomplete.consumeSuffix", true);
    let provider = new CompletionProvider(
      managerWith(sessionWith(() => ({ items: [insertReplace] }))),
    );
    let result = await provider.getSuggestions({
      editor,
      bufferPosition: { row: 0, column: 2 },
      prefix: "co",
    });
    // Replacing the whole identifier is what consuming the suffix means;
    // taking `insert` here strands "nsole" and yields "consolensole".
    assert.deepEqual(result[0].textEdit.range[1], [0, 7]);

    lumine.config.set("autocomplete.consumeSuffix", false);
    provider = new CompletionProvider(managerWith(sessionWith(() => ({ items: [insertReplace] }))));
    result = await provider.getSuggestions({
      editor,
      bufferPosition: { row: 0, column: 2 },
      prefix: "co",
    });
    assert.deepEqual(result[0].textEdit.range[1], [0, 2]);
  });

  it("delegates narrowing to autocomplete and supplies the server's order", async () => {
    const session = sessionWith(() => ({
      items: [
        { label: "setFontName", sortText: "b" },
        { label: "unrelated", sortText: "a" },
      ],
    }));
    const provider = new CompletionProvider(managerWith(session));
    assert.equal(provider.filterSuggestions, true);
    const editor = stubEditor("sfn");

    const first = await provider.getSuggestions({
      editor,
      bufferPosition: { row: 0, column: 1 },
      prefix: "s",
    });
    assert.deepEqual(
      first.map((s) => s.sortText),
      ["a", "b"],
    );

    // The cache path must hand back everything: filtering here on a substring
    // would drop `setFontName` for the subsequence query `sfn`, which the
    // scorer in autocomplete is what should judge.
    const cached = await provider.getSuggestions({
      editor,
      bufferPosition: { row: 0, column: 3 },
      prefix: "sfn",
    });
    assert.equal(session.requests.length, 1);
    assert.equal(cached.length, 2);
  });

  it("does not cache when every server failed", async () => {
    const session = sessionWith(() => {
      throw new Error("server exploded");
    });
    const provider = new CompletionProvider(managerWith(session));
    const editor = stubEditor("con");
    assert.deepEqual(
      await provider.getSuggestions({
        editor,
        bufferPosition: { row: 0, column: 2 },
        prefix: "co",
      }),
      [],
    );
    // A cached failure would stop the next keystroke from asking again.
    await provider.getSuggestions({ editor, bufferPosition: { row: 0, column: 3 }, prefix: "con" });
    assert.equal(session.requests.length, 2);
  });
});
