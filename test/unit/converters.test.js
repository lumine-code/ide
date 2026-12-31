const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const C = require("../../lib/protocol/converters");

describe("ide converters", () => {
  it("round trips file paths through encoded file URIs", () => {
    const filePath = path.resolve("a folder", "file #1.ts");
    assert.equal(C.uriToPath(C.pathToUri(filePath)), filePath);
  });
  it("converts editor and protocol ranges", () => {
    const range = { start: { row: 1, column: 2 }, end: { row: 3, column: 4 } };
    assert.deepEqual(C.rangeFromLsp(C.rangeToLsp(range)), [
      [1, 2],
      [3, 4],
    ]);
  });
  describe("uriKey", () => {
    // The same file has more than one correct URI. Pyright echoes back
    // `file:///c%3A/…DEMOUS~1/…` for the `file:///C:/…DEMOUS%7E1/…` it was
    // given, and as raw strings those are two different map keys.
    it("agrees across the spellings a server may choose", () => {
      const client = "file:///C:/Users/DEMOUS%7E1/AppData/Local/project/greeter.py";
      const server = "file:///c%3A/Users/DEMOUS~1/AppData/Local/project/greeter.py";
      assert.notEqual(client, server);
      assert.equal(C.uriKey(client), C.uriKey(server));
    });
    it("folds only the drive letter", () => {
      // Everything after it is a path the filesystem may well distinguish.
      assert.equal(C.uriKey("file:///c:/Project/File.py"), C.uriKey("file:///C:/Project/File.py"));
      assert.notEqual(
        C.uriKey("file:///C:/Project/File.py"),
        C.uriKey("file:///C:/project/file.py"),
      );
    });
    it("agrees whichever platform decoded the URI", () => {
      // A Windows file URI decodes to `C:\…` on Windows and to `/C:/…`
      // everywhere else. Both shapes have to fold the same way, or the key
      // matches a server's spelling on one platform and not the other — which
      // is exactly what the first version of this did.
      assert.equal(C.uriKey("file:///c:/x.py"), C.uriKey("file:///C:/x.py"));
    });
    it("keeps paths with no drive intact, including a one-letter directory", () => {
      for (const uri of ["file:///home/user/x.py", "file:///c/data/x.py", "file:///home/%78.py"]) {
        // Windows cannot decode a drive-less file URI, so its original spelling is the key.
        const expected =
          process.platform === "win32" ? uri : decodeURIComponent(uri.slice("file://".length));
        assert.equal(C.uriKey(uri), expected);
      }
      assert.notEqual(C.uriKey("file:///c/data/x.py"), C.uriKey("file:///C/data/x.py"));
    });
    it("keeps malformed escapes as distinct keys without discarding the diagnostic batch", () => {
      for (const uri of ["file:///C:/project/%ZZ.py", "file:///C:/project/broken%.py"])
        assert.equal(C.uriKey(uri), uri);
    });
    it("keeps a non-file URI as it is, and never returns undefined", () => {
      assert.equal(C.uriKey("untitled:Untitled-1"), "untitled:Untitled-1");
      assert.equal(C.uriKey(undefined), "");
    });
    it("is idempotent, so a key can be re-keyed harmlessly", () => {
      const key = C.uriKey("file:///C:/Project/File.py");
      assert.equal(C.uriKey(key), key);
    });
    it("agrees across the spellings a server may choose for a cell URI", () => {
      // Cell URIs are re-spelled the same way file URIs are: the key is
      // rebuilt from the decoded notebook path plus the fragment.
      const client = "vscode-notebook-cell:///C:/Users/DEMOUS%7E1/project/nb.ipynb#cell-1";
      const server = "vscode-notebook-cell:///c%3A/Users/DEMOUS~1/project/nb.ipynb#cell-1";
      assert.notEqual(client, server);
      assert.equal(C.uriKey(client), C.uriKey(server));
      // Different cells of one notebook stay different keys.
      assert.notEqual(C.uriKey(`${client.slice(0, -1)}2`), C.uriKey(client));
    });
    it("keeps the path and fragment separate when a notebook key is used again", () => {
      const file = path.resolve("a # b", "report%20.ipynb");
      for (const id of ["C1", "C%23", "C#", "C/", "ą%25", "x%ZZ", "x%"]) {
        const key = C.uriKey(C.cellUri(file, id));
        C.uriKey(C.cellUri(path.resolve("another.ipynb"), id));
        assert.equal(C.uriKey(key), key);
        assert.deepEqual(C.parseCellUri(key), { notebookPath: file, cellId: id });
      }
      const nested = C.cellUri(file + "#other.ipynb", "C");
      const literal = C.cellUri(file, "other.ipynb#C");
      assert.notEqual(C.uriKey(nested), C.uriKey(literal));
      assert.notEqual(C.uriKey(C.cellUri(file, "C%23")), C.uriKey(C.cellUri(file, "C#")));
    });
  });

  describe("cell URIs", () => {
    it("round trips a notebook path and cell id", () => {
      const notebookPath = path.resolve("a folder", "note book #1.ipynb");
      const uri = C.cellUri(notebookPath, "1f3a-b2");
      assert.equal(uri.startsWith("vscode-notebook-cell:"), true);
      assert.deepEqual(C.parseCellUri(uri), { notebookPath, cellId: "1f3a-b2" });
    });
    it("declines anything that is not a cell URI", () => {
      assert.equal(C.parseCellUri("file:///C:/x.ipynb"), null);
      assert.equal(C.parseCellUri("vscode-notebook-cell:///C:/x.ipynb"), null);
      assert.equal(C.parseCellUri(undefined), null);
    });
    it("keeps the notebook's own path component so servers can resolve it", () => {
      const notebookPath = path.resolve("proj", "nb.ipynb");
      const fileHalf = C.pathToUri(notebookPath).slice("file:".length);
      assert.equal(C.cellUri(notebookPath, "c1"), `vscode-notebook-cell:${fileHalf}#c1`);
    });
  });

  it("maps every LSP completion kind, unshifted", () => {
    // The kinds that used to be shifted by one: 20 read as "constant",
    // 21 as "struct", 22 as "event".
    assert.equal(C.completionKind(20), "enum-member");
    assert.equal(C.completionKind(21), "constant");
    assert.equal(C.completionKind(22), "struct");
    assert.equal(C.completionKind(23), "event");
    assert.equal(C.completionKind(25), "type-parameter");
    // And the seven that were missing entirely.
    for (const kind of [1, 11, 16, 18, 19, 24]) {
      assert.notEqual(C.completionKind(kind), "value");
    }
    // Every kind in the 3.17 table resolves to a distinct name.
    const names = [];
    for (let kind = 1; kind <= 25; kind++) names.push(C.completionKind(kind));
    assert.equal(new Set(names).size, 25);
  });
});
