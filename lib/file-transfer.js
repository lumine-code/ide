const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { pipeline } = require("node:stream/promises");
const { createGunzip } = require("node:zlib");

function checksum(digest, name) {
  const match = /^([a-z0-9-]+):([0-9a-f]+)$/i.exec(String(digest || ""));
  if (!match) throw new Error(`Unreadable checksum for ${name}.`);
  const [, algorithm, expected] = match;
  let hash;
  try {
    hash = crypto.createHash(algorithm);
  } catch (error) {
    throw new Error(`Unsupported checksum algorithm '${algorithm}' for ${name}.`, { cause: error });
  }
  return {
    update(chunk) {
      hash.update(chunk);
    },
    verify() {
      if (hash.digest("hex") !== expected.toLowerCase())
        throw new Error(`${name} does not match its published checksum and was discarded.`);
    },
  };
}

async function verifyFile(file, digest, signal) {
  signal?.throwIfAborted();
  const check = checksum(digest, path.basename(file));
  for await (const chunk of fs.createReadStream(file, { signal })) check.update(chunk);
  check.verify();
}

// The destination can include new directories. Stage on the same volume without
// creating the requested tree until the complete payload has been verified.
async function temporaryDirectory(parent, signal) {
  for (;;) {
    signal?.throwIfAborted();
    try {
      return await fs.promises.mkdtemp(path.join(parent, ".download-"));
    } catch (error) {
      if (error.code !== "ENOENT" || path.dirname(parent) === parent) throw error;
      parent = path.dirname(parent);
    }
  }
}

async function withDownload({ destination, suffix, signal, digest, request, publish }) {
  const name = path.basename(destination);
  let directory, file, writing;
  const receive = async (body) => {
    signal?.throwIfAborted();
    const check = digest ? checksum(digest, name) : null;
    const buffered = Buffer.isBuffer(body);
    if (buffered && check) {
      check.update(body);
      check.verify();
    }
    directory ??= await temporaryDirectory(path.dirname(destination), signal);
    signal?.throwIfAborted();
    // A retry starts a new digest and truncates the previous partial file.
    file = path.join(directory, "payload" + (suffix || ""));
    if (buffered) return fs.promises.writeFile(file, body, { signal, mode: 0o600 });
    await pipeline(
      body,
      async function* (chunks) {
        for await (const chunk of chunks) {
          check?.update(chunk);
          yield chunk;
        }
      },
      fs.createWriteStream(file, { mode: 0o600 }),
      { signal },
    );
    check?.verify();
  };

  try {
    const payload = await request((body) => (writing = receive(body)));
    // A transport without a response stream can return an already buffered asset.
    if (payload !== undefined) await receive(payload);
    if (!file) throw new Error(`Missing response body for ${name}.`);
    if (suffix === ".gz") {
      const output = path.join(directory, "uncompressed");
      await pipeline(
        fs.createReadStream(file),
        createGunzip(),
        fs.createWriteStream(output, { mode: 0o600 }),
        { signal },
      );
      file = output;
    }
    signal?.throwIfAborted();
    return await publish(file);
  } finally {
    // Network cancellation can settle the request before the writer closes.
    // The owner must wait for that close before retiring its staging directory.
    await writing?.catch(() => {});
    if (directory)
      await fs.promises.rm(directory, {
        recursive: true,
        force: true,
        maxRetries: 10,
        retryDelay: 100,
      });
  }
}

module.exports = { checksum, verifyFile, withDownload };
