const { describe, beforeEach, afterEach, it, mock } = require("node:test");
const assert = require("node:assert/strict");
const specDirectory = require("node:path").resolve(__dirname, "../../spec");
const fs = require("fs");
const os = require("os");
const path = require("path");
const LanguageServerManager = require("../../lib/language-server-manager");
const RefactorProvider = require("../../lib/providers/refactor-provider");
const SymbolProvider = require("../../lib/providers/symbol-provider");
const ReferencesProvider = require("../../lib/providers/references-provider");
const C = require("../../lib/protocol/converters");

const FIXTURE = path.join(specDirectory, "fixtures", "fake-server.js");
const until = (condition) =>
  globalThis.conditionPromise(condition, "an untitled document session", 10000, 25);

describe("Unsaved language-server documents", () => {
  let manager, editor, tempDir;

  beforeEach(async () => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;

    manager = new LanguageServerManager();
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "lumine-untitled-"));
    lumine.project.setPaths([tempDir]);
    await lumine.project.getWatcherPromise(tempDir);
    editor = await lumine.workspace.open();
    manager.activate();
  });

  afterEach(async () => {
    await manager.deactivate();
    editor?.destroy();
    lumine.project.setPaths([]);
    await lumine.fileWatchClient.settlePendingTeardown();
    // Windows can finish deleting a watched file after its handle closes.
    // Retry only fixture removal, and still fail if cleanup cannot complete.
    await fs.promises.rm(tempDir, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    });
  });

  const register = (config = {}) => {
    const adapter = {
      id: "untitled-test",
      displayName: "Untitled Test Server",
      grammarScopes: [editor.getGrammar().scopeName, "text.html.basic"],
      languageId: "html",
      languageIdForScope: () => "html",
      resolveServer: () => ({
        command: process.execPath,
        args: [
          FIXTURE,
          JSON.stringify({
            ...config,
            capabilities: { textDocumentSync: 2, ...config.capabilities },
          }),
        ],
        env: { ELECTRON_RUN_AS_NODE: "1" },
      }),
    };
    manager.registerAdapter(adapter);
    return adapter;
  };

  it("assigns distinct stable URIs and resolves edits to the existing buffer", async () => {
    const uri = manager.uriForEditor(editor);
    const other = { getPath: () => null };
    assert.equal(uri.startsWith("untitled:"), true);
    assert.equal(manager.uriForEditor(editor), uri);
    assert.notEqual(manager.uriForEditor(other), uri);
    assert.deepEqual(manager.resolveUri(uri), { kind: "untitled", editor });
    assert.equal(await manager.workspaceEdits.editorForWorkspaceEdit(uri), editor);
    const result = await manager.applyWorkspaceEdit({
      changes: {
        [uri]: [
          {
            range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
            newText: "<div>",
          },
        ],
      },
    });
    assert.equal(result, true);
    assert.equal(editor.getText(), "<div>");
    assert.equal(editor.getPath(), undefined);
  });

  it("opens and updates an unsaved buffer, then closes it when saved", async () => {
    const uri = manager.uriForEditor(editor);
    const adapter = register();
    await manager.attachEditor(editor);
    const session = await until(async () => {
      const active = await manager.activeSessionsForEditor(editor);
      if (active.length === 1) return active[0];
    });
    assert.equal(manager.sessionsForEditor(editor)[0], session);
    const received = () => session.request("test/getReceived");
    const didOpen = (await received()).filter(
      (message) => message.method === "textDocument/didOpen",
    );
    assert.equal(didOpen.length, 1);
    assert.equal(didOpen[0].params.textDocument.uri, uri);
    assert.equal(didOpen[0].params.textDocument.languageId, "html");
    assert.equal(manager.controllerForSession(session).explicitDemand, false);

    editor.setText("<div>");
    await until(async () =>
      (await received()).some((message) => message.method === "textDocument/didChange"),
    );
    const target = path.join(tempDir, "saved.html");
    await editor.saveAs(target);
    await until(async () => session.documents.has(C.uriKey(C.pathToUri(target))));
    const messages = await received();
    const close = messages.findIndex(
      (message) =>
        message.method === "textDocument/didClose" && message.params.textDocument.uri === uri,
    );
    const open = messages.findIndex(
      (message) =>
        message.method === "textDocument/didOpen" &&
        message.params.textDocument.uri === C.pathToUri(target),
    );
    assert.ok(close > -1);
    assert.ok(open > close);
    assert.equal(session.documents.has(C.uriKey(uri)), false);
    assert.equal(manager.resolveUri(uri), null);
    assert.deepEqual(manager.sessionsForEditor(editor), [session]);
    assert.equal(manager.rootForEditor(editor, adapter), tempDir);
  });

  it("releases the document identity and demand when the scratch editor closes", async () => {
    const uri = manager.uriForEditor(editor);
    register();
    await manager.attachEditor(editor);
    const session = await until(async () => {
      const active = await manager.activeSessionsForEditor(editor);
      if (active.length === 1) return active[0];
    });
    assert.equal(manager.sessionsForEditor(editor)[0], session);
    editor.destroy();
    assert.equal(manager.resolveUri(uri), null);
    assert.equal(session.documents.has(C.uriKey(uri)), false);
    assert.deepEqual(manager.sessionsForEditor(editor), []);
  });

  it("uses the working directory without a project and follows a new project root", () => {
    const adapter = { sessionScope: "project-root" };
    const getPathsResult = [];
    mock.method(lumine.project, "getPaths", () => getPathsResult);
    assert.equal(manager.rootForEditor(editor, adapter), process.cwd());
    const result = [tempDir];
    lumine.project.getPaths.mock.mockImplementation(() => result);
    assert.equal(manager.rootForEditor(editor, adapter), tempDir);
  });

  it("carries a grammar extension and replaces its URI when the language changes", () => {
    let fileTypes = ["sass"];
    const scratch = { getPath: () => null, getGrammar: () => ({ fileTypes }) };
    const sassUri = manager.uriForEditor(scratch);
    assert.equal(sassUri.startsWith("untitled:"), true);
    assert.equal(sassUri.endsWith(".sass"), true);
    assert.equal(manager.uriForEditor(scratch), sassUri);
    fileTypes = ["*.unsupported", "html"];
    const htmlUri = manager.uriForEditor(scratch);
    assert.equal(htmlUri.endsWith(".html"), true);
    assert.equal(manager.resolveUri(sassUri), null);
    assert.deepEqual(manager.resolveUri(htmlUri), { kind: "untitled", editor: scratch });
  });

  for (const shape of ["changes", "documentChanges"]) {
    it(`applies a rename to the existing unsaved editor through ${shape}`, async () => {
      editor.setText("<div></div>");
      const uri = manager.uriForEditor(editor);
      const edits = [
        {
          range: { start: { line: 0, character: 1 }, end: { line: 0, character: 4 } },
          newText: "section",
        },
        {
          range: { start: { line: 0, character: 7 }, end: { line: 0, character: 10 } },
          newText: "section",
        },
      ];
      const edit =
        shape === "changes"
          ? { changes: { [uri]: edits } }
          : { documentChanges: [{ textDocument: { uri, version: 1 }, edits }] };
      register({
        capabilities: { renameProvider: true },
        responses: { "textDocument/rename": edit },
      });
      await manager.attachEditor(editor);
      const provider = new RefactorProvider(manager);

      const result = await provider.rename(editor, { row: 0, column: 2 }, "section");
      assert.equal(result.outcome, "applied");
      assert.equal(editor.getText(), "<section></section>");
      assert.equal(editor.getPath(), undefined);
      assert.equal(manager.uriForEditor(editor), uri);
      assert.equal(lumine.workspace.getTextEditors().filter((item) => item === editor).length, 1);
    });
  }

  it("previews a scratch rename without applying it", async () => {
    editor.setText("<div></div>");
    const uri = manager.uriForEditor(editor);
    const edit = {
      changes: {
        [uri]: [
          {
            range: { start: { line: 0, character: 1 }, end: { line: 0, character: 4 } },
            newText: "section",
          },
        ],
      },
    };
    register({
      capabilities: { renameProvider: true },
      responses: { "textDocument/rename": edit },
    });
    await manager.attachEditor(editor);
    mock.method(manager, "applyWorkspaceEdit");
    const provider = new RefactorProvider(manager);

    const result = await provider.rename(editor, { row: 0, column: 2 }, "section", {
      dryRun: true,
    });
    assert.equal(result.outcome, "edits");
    assert.equal(result.externalTargets, true);
    assert.equal(result.edits.size, 0);
    assert.equal(manager.applyWorkspaceEdit.mock.callCount(), 0);
    assert.equal(editor.getText(), "<div></div>");
  });

  it("keeps local scratch symbols and omits pathless cross-document navigation", async () => {
    const uri = manager.uriForEditor(editor);
    const provider = new SymbolProvider(manager);
    const range = { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } };
    const symbol = { name: "section", kind: 8, range, selectionRange: range };
    try {
      assert.equal((await provider.convert([symbol], uri))[0].name, "section");
      assert.deepEqual(await provider.convert([{ ...symbol, location: { uri, range } }]), []);
      assert.deepEqual(provider.locations([{ uri, range }]), []);
      const fileUri = C.pathToUri(path.join(tempDir, "saved.html"));
      assert.equal(
        provider.locations([{ uri: fileUri, range }])[0].path,
        path.join(tempDir, "saved.html"),
      );
    } finally {
      provider.destroy();
    }
  });

  it("omits scratch reference locations that the references panel cannot represent", async () => {
    editor.setText("const value = 1;");
    const uri = manager.uriForEditor(editor);
    const range = { start: { line: 0, character: 6 }, end: { line: 0, character: 11 } };
    const filePath = path.join(tempDir, "saved.js");
    register({
      capabilities: { referencesProvider: true },
      responses: {
        "textDocument/references": [
          { uri, range },
          { uri: C.pathToUri(filePath), range },
        ],
      },
    });
    await manager.attachEditor(editor);
    const provider = new ReferencesProvider(manager);
    const result = await provider.findReferences(editor, { row: 0, column: 8 });
    assert.equal(result.references.length, 1);
    assert.equal(result.references[0].path, filePath);
  });
});
