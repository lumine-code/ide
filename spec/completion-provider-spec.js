const path = require("path");
const { Emitter } = require("lumine");
const CompletionProvider = require("../lib/completion-provider");

const filePath = path.join(__dirname, "example.ts");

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
    return editorPath ? require("../lib/converters").pathToUri(editorPath) : null;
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
  beforeEach(() => jasmine.useRealClock());
  let provider, emitter;
  const deferred = () => {
    let resolve;
    const promise = new Promise((done) => (resolve = done));
    return { promise, resolve };
  };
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
    const older = deferred(),
      newer = deferred();
    const session = sessionWith(() => ({ items: [{ label: "console" }] }));
    const manager = managerWith(session);
    let invocation = 0;
    manager.activeSessionsForEditor = () => (++invocation === 1 ? older.promise : newer.promise);
    provider = new CompletionProvider(manager);
    const editor = stubEditor();
    const first = provider.getSuggestions(requestFor(editor, 1));
    const second = provider.getSuggestions(requestFor(editor, 2));
    newer.resolve([session]);
    expect((await second)[0].displayText).toBe("console");
    older.resolve([session]);
    expect(await first).toEqual([]);
    expect(session.requests.map(({ params }) => params.position.character)).toEqual([2]);
    expect(provider.cache.entries.get(session).items[0].displayText).toBe("console");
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
      expect(provider.cache.entries.has(session)).toBeTrue();
      const resolving = (provider.resolveController = new AbortController());
      editor.getGrammar = () => lumine.grammars.nullGrammar;
      emitter.emit(event);
      expect(provider.cache).toBeNull();
      expect(provider.cacheSubscription).toBeNull();
      expect(resolving.signal.aborted).toBeTrue();
      editor.getGrammar = () => real;
      emitter.emit(event);
      expect((await provider.getSuggestions(requestFor(editor))).length).toBe(1);
      expect(session.requests.length).toBe(2);
    });
  }

  it("copies the invocation point and tolerates an omitted prefix", async () => {
    const startup = deferred();
    const session = sessionWith(() => ({ items: [{ label: "console" }] }));
    const manager = managerWith(session);
    manager.activeSessionsForEditor = () => startup.promise;
    provider = new CompletionProvider(manager);
    const request = requestFor(stubEditor());
    delete request.prefix;
    const result = provider.getSuggestions(request);
    request.bufferPosition.column = 9;
    startup.resolve([session]);
    expect((await result).length).toBe(1);
    expect(session.requests[0].params.position.character).toBe(2);
  });

  it("publishes the ready server while another is starting and aborts on popup dismissal", async () => {
    const startup = deferred(),
      published = deferred();
    const session = sessionWith(() => [{ label: "console" }]);
    const slow = sessionWith(() => [{ label: "const" }]);
    const manager = managerWith(session, slow);
    const controller = new AbortController();
    manager.sessionsForEditorWhenReady = (_editor, { signal }) => {
      expect(signal.aborted).toBeFalse();
      return [Promise.resolve(session), startup.promise];
    };
    provider = new CompletionProvider(manager);
    const result = provider.getSuggestions({
      ...requestFor(stubEditor()),
      signal: controller.signal,
      publishSuggestions: published.resolve,
    });
    expect((await published.promise).map(({ text }) => text)).toEqual(["console"]);
    controller.abort();
    expect(await result).toEqual([]);
    expect(session.requests[0].options.signal.aborted).toBeTrue();
    startup.resolve(slow);
    await Promise.resolve();
    expect(slow.requests.length).toBe(0);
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
    expect((await automatic(3, "con")).map(({ text }) => text)).toEqual([
      "console",
      "const",
      "continue",
    ]);
    expect(complete.requests.length).toBe(1);
    expect(incomplete.requests[1].params.context).toEqual({ triggerKind: 3 });
    expect(failed.requests[1].params.context).toEqual({ triggerKind: 1 });
    await automatic(7, "con");
    expect(incomplete.requests[2].params.context).toEqual({ triggerKind: 1 });
    await provider.getSuggestions({ ...requestFor(editor, 7), prefix: "con" });
    expect(incomplete.requests[3].params.context).toEqual({ triggerKind: 1 });
  });

  it("abandons edited source even when the server ignores cancellation", async () => {
    emitter = new Emitter();
    const started = deferred(),
      reply = deferred();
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
    expect(signal.aborted).toBe(true);
    reply.resolve({ items: [{ label: "stale" }] });
    expect(await result).toEqual([]);
    expect(provider.cache).toBeNull();
  });

  it("cancels an outstanding lookup only once across edits and replacement", async () => {
    emitter = new Emitter();
    const startup = deferred();
    const session = sessionWith(() => ({ items: [{ label: "console" }] }));
    const manager = managerWith(session);
    manager.activeSessionsForEditor = () => startup.promise;
    provider = new CompletionProvider(manager);
    const editor = stubEditor();
    editor.getBuffer = () => ({ onDidChange: (callback) => emitter.on("change", callback) });
    const first = provider.getSuggestions(requestFor(editor));
    const abort = spyOn(provider.abortController, "abort").and.callThrough();
    emitter.emit("change");
    emitter.emit("change");
    const second = provider.getSuggestions(requestFor(editor));
    expect(abort.calls.count()).toBe(1);
    startup.resolve([session]);
    expect(await first).toEqual([]);
    expect((await second).length).toBe(1);
    expect(session.requests.length).toBe(1);
  });

  it("sends the latest automatic lookup after a bounded slot, not after a typing pause", async () => {
    const started = deferred(),
      reply = deferred();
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
    expect(session.requests.length).toBe(1);
    const third = provider.getSuggestions({ ...request, bufferPosition: { row: 0, column: 4 } });
    expect(await second).toEqual([]);
    await new Promise((resolve) => setTimeout(resolve, 70));
    expect(session.requests.map(({ params }) => params.position.character)).toEqual([2, 4]);
    reply.resolve({ items: [{ label: "console" }] });
    expect(await first).toEqual([]);
    expect((await third).length).toBe(1);
  });

  it("does not delay manual invocation, trigger characters or complete cached results", async () => {
    const session = sessionWith(() => ({ items: [{ label: "console" }] }), {
      completionProvider: { triggerCharacters: ["."] },
    });
    provider = new CompletionProvider(managerWith(session));
    const wait = spyOn(provider, "waitForAutomaticRequest").and.callThrough();
    const editor = stubEditor("co.");
    await provider.getSuggestions(requestFor(editor));
    expect(wait).not.toHaveBeenCalled();
    await provider.getSuggestions({ ...requestFor(editor), activatedManually: false });
    expect(session.requests.length).toBe(1);
    expect(wait).not.toHaveBeenCalled();
    provider.cache = null;
    await provider.getSuggestions({
      ...requestFor(editor, 3),
      prefix: "",
      activatedManually: false,
    });
    expect(session.requests.length).toBe(2);
    expect(wait).not.toHaveBeenCalled();
  });

  it("cancels startup and releases a cached editor when disposed", async () => {
    const startup = deferred();
    const session = sessionWith(() => ({ items: [{ label: "console" }] }));
    const manager = managerWith(session);
    provider = new CompletionProvider(manager);
    const editor = stubEditor();
    const subscription = { dispose: jasmine.createSpy("dispose") };
    editor.onDidDestroy = () => subscription;
    await provider.getSuggestions(requestFor(editor));
    manager.activeSessionsForEditor = () => startup.promise;
    const result = provider.getSuggestions(requestFor(editor));
    const signal = provider.abortController.signal;
    provider.dispose();
    expect(signal.aborted).toBe(true);
    expect(subscription.dispose).toHaveBeenCalled();
    expect(provider.cache).toBeNull();
    startup.resolve([session]);
    expect(await result).toEqual([]);
    expect(session.requests.length).toBe(1);
  });

  it("rejects a superseded resolve reply even when the server ignores its signal", async () => {
    const replies = [deferred(), deferred()];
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
    expect((await second).description).toBe("fresh");
    replies[0].resolve({ label: "console", documentation: "stale" });
    expect(await first).toBe(suggestion);
    expect(provider.cache.entries.get(session).items[0].description).toBeUndefined();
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
    expect(suggestion.descriptionMarkdown).toBe("**bold** and `code`");
    expect(typeof suggestion.descriptionCodeBlockRenderer).toBe("function");
    // The plain field stays populated: it is what the popup measures and what
    // any text-only consumer reads.
    expect(suggestion.description).toBe("**bold** and `code`");
  });

  it("leaves plaintext documentation as plain text", async () => {
    const suggestion = await suggestionFor({
      label: "console",
      documentation: { kind: "plaintext", value: "**not bold**" },
    });
    expect(suggestion.descriptionMarkdown).toBeUndefined();
    expect(suggestion.descriptionCodeBlockRenderer).toBeUndefined();
    expect(suggestion.description).toBe("**not bold**");
  });

  it("leaves string documentation as plain text", async () => {
    const suggestion = await suggestionFor({ label: "console", documentation: "plain" });
    expect(suggestion.descriptionMarkdown).toBeUndefined();
    expect(suggestion.description).toBe("plain");
  });

  it("maps labelDetails onto the detail and the right label", async () => {
    const suggestion = await suggestionFor({
      label: "readFile",
      labelDetails: { detail: "(path: string): Buffer", description: "node:fs" },
    });
    expect(suggestion.displayText).toBe("readFile");
    expect(suggestion.displayTextDetail).toBe("(path: string): Buffer");
    expect(suggestion.rightLabel).toBe("node:fs");
  });

  it("passes through the fields autocomplete now understands", async () => {
    const suggestion = await suggestionFor({
      label: "<console>",
      filterText: "console",
      preselect: true,
      commitCharacters: ["(", "."],
    });
    expect(suggestion.filterText).toBe("console");
    expect(suggestion.preselect).toBe(true);
    expect(suggestion.commitCharacters).toEqual(["(", "."]);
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
    expect(byLabel.inherited.commitCharacters).toEqual(["("]);
    // An item's own list wins over the default.
    expect(byLabel.own.commitCharacters).toEqual(["."]);
  });

  it("strikes through a deprecated item", async () => {
    // The 3.15 tag and the boolean it replaced both mean the same thing, and
    // servers in the field still send either.
    expect((await suggestionFor({ label: "old", tags: [1] })).className).toBe("ide-strike");
    expect((await suggestionFor({ label: "old", deprecated: true })).className).toBe("ide-strike");
    expect((await suggestionFor({ label: "current" })).className).toBeUndefined();
    // Tag 1 is the only deprecation tag; anything else must not strike.
    expect((await suggestionFor({ label: "current", tags: [2] })).className).toBeUndefined();
  });

  it("passes the insert-text mode through, including from the list defaults", async () => {
    expect((await suggestionFor({ label: "asIs", insertTextMode: 1 })).insertTextMode).toBe(1);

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
    expect(byLabel.inherited.insertTextMode).toBe(2);
    expect(byLabel.own.insertTextMode).toBe(1);
  });

  it("advertises insert-text mode support", () => {
    const completion = CompletionProvider.capabilities.textDocument.completion;
    expect(completion.completionItem.insertTextModeSupport.valueSet).toEqual([1, 2]);
    expect(completion.completionList.itemDefaults).toContain("insertTextMode");
  });

  it("advertises deprecated tag support", () => {
    const completionItem = CompletionProvider.capabilities.textDocument.completion.completionItem;
    expect(completionItem.tagSupport.valueSet).toEqual([1]);
  });

  it("advertises labelDetails support", () => {
    const completionItem = CompletionProvider.capabilities.textDocument.completion.completionItem;
    expect(completionItem.labelDetailsSupport).toBe(true);
    expect(completionItem.resolveSupport.properties).toContain("labelDetails");
  });

  it("advertises commit character support", () => {
    const completion = CompletionProvider.capabilities.textDocument.completion;
    expect(completion.completionItem.commitCharactersSupport).toBe(true);
    // A server is free to send the list once for the whole response rather
    // than repeating it on every item.
    expect(completion.completionList.itemDefaults).toContain("commitCharacters");
  });
});

describe("CompletionProvider trigger characters", () => {
  const runningWith = (...triggerCharacters) =>
    sessionWith(() => ({ items: [] }), { completionProvider: { triggerCharacters } });

  it("unions the characters of every running session", () => {
    const provider = new CompletionProvider(managerWith(runningWith("."), runningWith(".", "<")));
    expect([...provider.triggerCharacters]).toEqual([".", "<"]);
  });

  it("ignores sessions that are not running", () => {
    const starting = runningWith("@");
    starting.state = "starting";
    const provider = new CompletionProvider(managerWith(runningWith("."), starting));
    expect([...provider.triggerCharacters]).toEqual(["."]);
  });

  it("ignores a server that advertises none", () => {
    const provider = new CompletionProvider(
      managerWith(sessionWith(() => ({ items: [] }), { completionProvider: {} })),
    );
    expect([...provider.triggerCharacters]).toEqual([]);
  });

  it("answers from the sessions running now, not those running at registration", () => {
    const manager = managerWith();
    const provider = new CompletionProvider(manager);
    expect([...provider.triggerCharacters]).toEqual([]);

    // Servers start well after the provider is handed to autocomplete, which
    // reads this getter on every keystroke for exactly that reason.
    manager.sessions.set("late", runningWith("."));
    expect([...provider.triggerCharacters]).toEqual(["."]);

    manager.sessions.delete("late");
    expect([...provider.triggerCharacters]).toEqual([]);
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
    expect(first.additionalTextEdits.length).toBe(1);

    const detailed = await provider.getSuggestionDetailsOnSelect(first);
    expect(detailed.description).toBe("docs");
    // Spreading the sparse response wholesale would drop both of these.
    expect(detailed.leftLabel).toBe("the console");
    expect(detailed.additionalTextEdits.length).toBe(1);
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
    expect(session.requests.length).toBe(1);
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
      expect(detailed.leftLabel).toBeUndefined();
      expect(detailed.description).toBe(`(alias) const ${suggestion.displayText}: string`);
      expect(suggestion.leftLabel).toBeUndefined();
    }
    expect(
      provider.cache.entries
        .get(session)
        .items.every((suggestion) => suggestion.leftLabel === undefined),
    ).toBe(true);
    expect(
      session.requests.filter(({ method }) => method === "completionItem/resolve").length,
    ).toBe(2);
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
      expect(detailed.leftLabel).toBe("Console");
      expect(detailed.description).toBe("const console: Console\n\nConsole documentation.");
      expect(detailed.descriptionMarkdown).toBeUndefined();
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
    expect(detailed.leftLabel).toBe("Console");
    expect(detailed.description).toBe("Console documentation.");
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
    expect(detailed.leftLabel).toBeUndefined();
    expect(detailed.description).toBe(signature);
    expect(detailed.descriptionMarkdown).toBe(`\`\`\`\`typescript\n${signature}\n\`\`\`\``);
    expect(typeof detailed.descriptionCodeBlockRenderer).toBe("function");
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
    expect(detailed.description).toBe("const console: Console\n\n**Console** documentation.");
    expect(detailed.descriptionMarkdown).toBe(
      "```typescript\nconst console: Console\n```\n\n**Console** documentation.",
    );
    expect(typeof detailed.descriptionCodeBlockRenderer).toBe("function");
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
      expect(detailed.description).toBe("const console: Console");
      expect(detailed.descriptionMarkdown || "").not.toContain("Old documentation");
      if (documentation?.kind === "markdown") {
        expect(detailed.descriptionMarkdown).toContain("const console: Console");
      } else {
        expect(detailed.descriptionMarkdown).toBeUndefined();
        expect(detailed.descriptionCodeBlockRenderer).toBeUndefined();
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
    expect(first.descriptionCodeBlockRenderer).toBeUndefined();
    const detailed = await provider.getSuggestionDetailsOnSelect(first);
    expect(typeof detailed.descriptionCodeBlockRenderer).toBe("function");
    expect(detailed.descriptionMarkdown).toContain("(parameter) value: string");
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
      expect(typeof first.descriptionCodeBlockRenderer).toBe("function");
      const detailed = await provider.getSuggestionDetailsOnSelect(first);
      expect(detailed.descriptionMarkdown).toBeUndefined();
      expect(detailed.descriptionCodeBlockRenderer).toBeUndefined();
      expect(detailed.description).toBe(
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
    expect(detailed.leftLabel).toBeUndefined();
    expect(detailed.description).toBe("resolved detail\n\n**Documentation**");
    expect(detailed.descriptionMarkdown).toBe(
      "```typescript\nresolved detail\n```\n\n**Documentation**",
    );
    expect(detailed.descriptionCodeBlockRenderer).toBe(first.descriptionCodeBlockRenderer);
  });

  it("cancels a resolve that the next selection supersedes", async () => {
    const { session, provider } = resolvingProvider(async (method, _params, options) => {
      if (method !== "completionItem/resolve") return { items: [{ label: "console" }] };
      await new Promise((resolve) => setTimeout(resolve, 0));
      if (options?.signal?.aborted) throw new Error("cancelled");
      return { label: "console", documentation: "docs" };
    });
    const first = await selectFirst(provider, session);
    jasmine.useRealClock();

    const stale = provider.getSuggestionDetailsOnSelect(first);
    const fresh = provider.getSuggestionDetailsOnSelect({ ...first });
    // The superseded request resolves to the item it was given, unchanged.
    expect((await stale).description).toBeUndefined();
    expect((await fresh).description).toBe("docs");
  });

  it("routes a request to reopen suggestions to the editor that inserted the completion", async () => {
    const activateSuggestionList = jasmine
      .createSpy("activateSuggestionList")
      .and.returnValue(Promise.resolve());
    const { session, provider } = resolvingProvider(
      () => ({
        items: [{ label: "console", command: { command: "editor.action.triggerSuggest" } }],
      }),
      { activateSuggestionList },
    );
    const suggestion = await selectFirst(provider, session);
    const editor = { getPath: () => filePath };
    spyOn(lumine.commands, "dispatch");

    expect(provider.onDidInsertSuggestion({ editor, suggestion })).toBeUndefined();
    expect(activateSuggestionList).toHaveBeenCalledWith(editor);
    expect(lumine.commands.dispatch).not.toHaveBeenCalled();
    expect(session.requests.length).toBe(0);
  });

  it("reports a server command that fails", async () => {
    const { session, provider } = resolvingProvider((method) => {
      if (method === "workspace/executeCommand") throw new Error("no such command");
      return { items: [{ label: "console", command: { command: "server.doThing" } }] };
    });
    const suggestion = await selectFirst(provider, session);
    jasmine.useRealClock();

    provider.onDidInsertSuggestion({ editor: stubEditor("con"), suggestion });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const warning = lumine.notifications
      .getNotifications()
      .find((n) => n.getMessage() === "Language server command failed");
    expect(warning).toBeDefined();
    expect(warning.getDetail()).toBe("Command: server.doThing\n\nno such command");
  });
});

describe("CompletionProvider duplicate server data", () => {
  const request = {
    editor: stubEditor("<"),
    bufferPosition: { row: 0, column: 1 },
    prefix: "<",
  };

  it("merges identical insertions from one server and keeps available documentation", async () => {
    const item = itemWithEdit("link", 1);
    const session = sessionWith(() => ({
      items: [item, { ...item, documentation: { kind: "markdown", value: "A stylesheet link." } }],
    }));
    const provider = new CompletionProvider(managerWith(session));
    const suggestions = await provider.getSuggestions(request);
    expect(suggestions.length).toBe(1);
    expect(suggestions[0].descriptionMarkdown).toBe("A stylesheet link.");
    expect(typeof suggestions[0].descriptionCodeBlockRenderer).toBe("function");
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
    expect((await provider.getSuggestions(request)).length).toBe(6);
  });

  it("keeps identical suggestions from independent servers on their original sessions", async () => {
    const response = () => ({ items: [itemWithEdit("link", 1)] });
    const first = sessionWith(response);
    const second = sessionWith(response);
    const provider = new CompletionProvider(managerWith(first, second));
    const suggestions = await provider.getSuggestions(request);
    expect(suggestions.length).toBe(2);
    expect(suggestions.map((item) => item._lspSession)).toEqual([first, second]);
  });
});

describe("CompletionProvider caching", () => {
  beforeEach(() => jasmine.useRealClock());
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
    expect(session.requests.map(({ method }) => method)).toEqual([
      "textDocument/completion",
      "completionItem/resolve",
    ]);
    expect(renewed).not.toBe(detailed);
    expect(renewed.leftLabel).toBeUndefined();
    expect(renewed.description).toBe(detailed.description);
    expect(renewed.descriptionMarkdown).toBe(detailed.descriptionMarkdown);
    expect(renewed.descriptionCodeBlockRenderer).toBe(detailed.descriptionCodeBlockRenderer);
    expect(renewed._resolved).toBe(true);
    provider.dispose();
  });

  it("keeps a grown plain-text edit when resolve only fills in documentation", async () => {
    const session = sessionWith(
      (method) =>
        method === "completionItem/resolve"
          ? { label: "console", documentation: "Console documentation" }
          : { items: [itemWithEdit("console", 2)] },
      { completionProvider: { resolveProvider: true } },
    );
    const provider = new CompletionProvider(managerWith(session));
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
    expect(detailed.textEdit.range).toEqual([
      [0, 0],
      [0, 3],
    ]);
    expect(detailed.description).toBe("Console documentation");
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
    expect(first[0].textEdit.range).toEqual([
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
    expect(session.requests.length).toBe(1);
    expect(second[0].textEdit.range).toEqual([
      [0, 0],
      [0, 3],
    ]);
    expect(second[0].textEdit.newText).toBe("console");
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
    expect(third[0].textEdit.range).toEqual([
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
    expect(second[0].textEdit).toBeUndefined();
    expect(second[0].text).toBe("console");
  });

  it("does not cache the empty result of a superseded request", async () => {
    let release, markStarted;
    const started = new Promise((resolve) => {
      markStarted = resolve;
    });
    const gate = new Promise((resolve) => {
      release = resolve;
    });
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
    expect(await stale).toEqual([]);
    expect(fresh.length).toBe(1);

    // The aborted request must not have replaced the good cache with an empty
    // one, which would starve every later keystroke of this word.
    const next = await provider.getSuggestions({
      editor,
      bufferPosition: { row: 0, column: 4 },
      prefix: "cons",
    });
    expect(next.length).toBe(1);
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
    expect(result[0].textEdit.range[1]).toEqual([0, 7]);

    lumine.config.set("autocomplete.consumeSuffix", false);
    provider = new CompletionProvider(managerWith(sessionWith(() => ({ items: [insertReplace] }))));
    result = await provider.getSuggestions({
      editor,
      bufferPosition: { row: 0, column: 2 },
      prefix: "co",
    });
    expect(result[0].textEdit.range[1]).toEqual([0, 2]);
  });

  it("delegates narrowing to autocomplete and supplies the server's order", async () => {
    const session = sessionWith(() => ({
      items: [
        { label: "setFontName", sortText: "b" },
        { label: "unrelated", sortText: "a" },
      ],
    }));
    const provider = new CompletionProvider(managerWith(session));
    expect(provider.filterSuggestions).toBe(true);
    const editor = stubEditor("sfn");

    const first = await provider.getSuggestions({
      editor,
      bufferPosition: { row: 0, column: 1 },
      prefix: "s",
    });
    expect(first.map((s) => s.sortText)).toEqual(["a", "b"]);

    // The cache path must hand back everything: filtering here on a substring
    // would drop `setFontName` for the subsequence query `sfn`, which the
    // scorer in autocomplete is what should judge.
    const cached = await provider.getSuggestions({
      editor,
      bufferPosition: { row: 0, column: 3 },
      prefix: "sfn",
    });
    expect(session.requests.length).toBe(1);
    expect(cached.length).toBe(2);
  });

  it("does not cache when every server failed", async () => {
    const session = sessionWith(() => {
      throw new Error("server exploded");
    });
    const provider = new CompletionProvider(managerWith(session));
    const editor = stubEditor("con");
    expect(
      await provider.getSuggestions({
        editor,
        bufferPosition: { row: 0, column: 2 },
        prefix: "co",
      }),
    ).toEqual([]);
    // A cached failure would stop the next keystroke from asking again.
    await provider.getSuggestions({ editor, bufferPosition: { row: 0, column: 3 }, prefix: "con" });
    expect(session.requests.length).toBe(2);
  });
});
