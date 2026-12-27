const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { verifyFile } = require("../../lib/installation/file-transfer");

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ide-transfer-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const file = path.join(root, "payload");
  const payload = Buffer.alloc(2 * 1024 * 1024 + 19, 42);
  payload.subarray(-19).fill(17);
  await fs.writeFile(file, payload);
  const digest = "sha256:" + crypto.createHash("sha256").update(payload).digest("hex");
  return { file, digest };
}

test("reuses the read buffer and verifies only the bytes read in the last block", async (t) => {
  const { file, digest } = await fixture(t);
  const handle = await fs.open(file, "r");
  t.mock.method(fs, "open", async () => handle);
  const read = t.mock.method(handle, "read");
  await verifyFile(file, digest);
  const blocks = read.mock.calls.map(({ arguments: [buffer] }) => buffer);
  assert.ok(blocks.length > 2);
  assert.equal(new Set(blocks).size, 1);
  assert.equal(handle.fd, -1);
});

test("closes a cancelled checksum read before the caller can remove staging", async (t) => {
  const { file, digest } = await fixture(t);
  const handle = await fs.open(file, "r");
  t.mock.method(fs, "open", async () => handle);
  const controller = new AbortController();
  const read = handle.read.bind(handle);
  t.mock.method(handle, "read", async (block) => {
    const result = await read(block);
    controller.abort();
    return result;
  });
  await assert.rejects(
    verifyFile(file, digest, controller.signal),
    (error) => error === controller.signal.reason,
  );
  assert.equal(handle.fd, -1);
  await fs.unlink(file);
});
