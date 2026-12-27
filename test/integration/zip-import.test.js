const { describe, beforeEach, afterEach, it, mock } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pipeline } = require("node:stream/promises");
const { ZipFile } = require("yazl");

describe("ZIP decoder native import boundary", () => {
  let root, runtime, extract;
  beforeEach(async () => {
    await lumine.packages.activatePackage("ide");
    runtime = require("../../lib/installation/zip-runtime");
    extract = require("../../lib/installation/extract-zip");
    root = fs.mkdtempSync(path.join(os.tmpdir(), "ide-zip-import-"));
  });
  afterEach(async () => {
    await lumine.packages.deactivatePackage("ide");
    fs.rmSync(root, { recursive: true, force: true });
  });
  it("shares the native decoder import and its CommonJS identity", async () => {
    const first = runtime.load();
    assert.equal(runtime.load(), first);
    assert.equal(await first, require("yauzl"));
  });
  it("rejects cancellation during import before opening archives or staging files", async () => {
    const actual = await runtime.load();
    let finishImport;
    const loadResult = new Promise((resolve) => {
      finishImport = resolve;
    });
    mock.method(runtime, "load", () => loadResult);
    const opening = mock.method(actual, "openPromise", () => {});
    const creating = mock.method(fs.promises, "mkdir", () => {});
    const owner = new AbortController();
    const request = extract("unused.zip", path.join(root, "destination"), 0, {
      signal: owner.signal,
    });
    owner.abort();
    finishImport(actual);
    await assert.rejects(request, (actualError) =>
      isDeepStrictEqual(actualError, owner.signal.reason),
    );
    assert.equal(opening.mock.callCount(), 0);
    assert.equal(creating.mock.callCount(), 0);
  });
  it("can retry a decoder failure and extract actual ZIP bytes without leftover staging", async () => {
    const archive = path.join(root, "source.zip");
    const writer = new ZipFile();
    writer.addBuffer(Buffer.from("verified bytes"), "release/folder/tool.txt");
    writer.end();
    await pipeline(writer.outputStream, fs.createWriteStream(archive));
    const actualLoad = runtime.load.bind(runtime);
    let first = true;
    mock.method(runtime, "load", () => {
      if (first) {
        first = false;
        return Promise.reject(new Error("Cannot import ZIP decoder"));
      }
      return actualLoad();
    });
    const destination = path.join(root, "destination");
    await assert.rejects(extract(archive, destination, 1), {
      message: "Cannot import ZIP decoder",
    });
    assert.equal(fs.existsSync(destination), false);
    await extract(archive, destination, 1);
    assert.equal(
      fs.readFileSync(path.join(destination, "folder", "tool.txt"), "utf8"),
      "verified bytes",
    );
  });
});
