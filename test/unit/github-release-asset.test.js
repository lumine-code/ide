const { describe, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const crypto = require("node:crypto");
const download = require("../../lib/installation/github-release-asset");
const ServerReleaseSources = require("../../lib/installation/server-release-sources");

describe("Exact GitHub release asset transfer", () => {
  const bytes = Buffer.from("full official archive fixture");
  const asset = {
    apiUrl: "https://api.github.com/repos/example/server/releases/assets/123",
    size: bytes.length,
    digest: `sha256:${crypto.createHash("sha256").update(bytes).digest("hex")}`,
  };
  const token = "fixture-token-not-a-credential";
  const controlledTiming = () => {
    let now = 0;
    let nextTimer = 0;
    const pending = new Map();
    const delays = [];
    return {
      delays,
      now: () => now,
      setTimeout(callback, delay) {
        const id = ++nextTimer;
        delays.push(delay);
        pending.set(id, { callback, deadline: now + delay });
        return id;
      },
      clearTimeout(id) {
        pending.delete(id);
      },
      advance(elapsed) {
        now += elapsed;
        for (const [id, timer] of pending) {
          if (timer.deadline <= now) {
            pending.delete(id);
            timer.callback();
          }
        }
      },
      pendingTimers: () => pending.size,
    };
  };
  let server;

  afterEach(async () => {
    if (server) {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      server = null;
    }
  });
  const fixture = async (handler) => {
    const calls = [];
    server = http.createServer(handler);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    return {
      calls,
      request(url, options, callback) {
        calls.push({ url, headers: options.headers });
        return http.get(
          {
            hostname: "127.0.0.1",
            port: server.address().port,
            path: new URL(url).hostname === "api.github.com" ? "/api" : "/storage",
            ...options,
          },
          callback,
        );
      },
    };
  };
  for (const host of ["release-assets.githubusercontent.com", "objects.githubusercontent.com"])
    it(`strips the API credential before real HTTP transfer from ${host}`, async () => {
      const incoming = [];
      const { request, calls } = await fixture((req, res) => {
        incoming.push({ path: req.url, authorization: req.headers.authorization });
        if (req.url === "/api") {
          res.writeHead(302, { Location: `https://${host}/archive` });
          res.end();
        } else res.end(bytes);
      });
      assert.deepEqual(await download(asset, { request, token }), bytes);
      assert.equal(calls.length, 2);
      assert.equal(calls[0].headers.Authorization, `Bearer ${token}`);
      assert.deepEqual(calls[1].headers, {});
      assert.deepEqual(incoming, [
        { path: "/api", authorization: `Bearer ${token}` },
        { path: "/storage", authorization: undefined },
      ]);
    });
  it("keeps anonymous runtime requests anonymous", async () => {
    const { request, calls } = await fixture((_req, res) => res.end(bytes));
    assert.deepEqual(await download(asset, { request }), bytes);
    assert.equal(calls[0].headers.Authorization, undefined);
  });

  it("streams a fallback asset without accepting a partial or mismatched response", async () => {
    const { request } = await fixture((_req, res) => res.end(bytes));
    const received = [];
    const consume = async (chunks) => {
      for await (const chunk of chunks) received.push(chunk);
    };
    assert.equal(await download(asset, { request, consume }), undefined);
    assert.deepEqual(Buffer.concat(received), bytes);
    await assert.rejects(
      download({ ...asset, digest: `sha256:${"0".repeat(64)}` }, { request, consume }),
      /published size and SHA-256/,
    );
    await assert.rejects(
      download({ ...asset, size: bytes.length - 1 }, { request, consume }),
      /exceeds its published size/,
    );
    await assert.rejects(download(asset, { request, consume: async () => {} }), /incomplete/);
  });
  for (const location of [
    "http://release-assets.githubusercontent.com/archive",
    "https://untrusted.example/archive",
    "https://api.github.com/other",
    "https://user@release-assets.githubusercontent.com/archive",
    "https://release-assets.githubusercontent.com:8443/archive",
  ])
    it(`refuses a redirect outside the exact HTTPS storage boundary: ${location}`, async () => {
      const { request, calls } = await fixture((_req, res) => {
        res.writeHead(302, { Location: location });
        res.end();
      });
      await assert.rejects(download(asset, { request, token }), { message: /outside/ });
      assert.equal(calls.length, 1);
    });
  for (const change of [
    { digest: `sha256:${"0".repeat(64)}` },
    { size: bytes.length - 1 },
    { size: bytes.length + 1 },
  ])
    it(`rejects real streamed bytes with incorrect published identity: ${JSON.stringify(change)}`, async () => {
      const { request } = await fixture((_req, res) => res.end(bytes));
      await assert.rejects(download({ ...asset, ...change }, { request }), {
        message: /published/,
      });
    });
  it("bounds redirects and sends credentials only on the first exact API request", async () => {
    const { request, calls } = await fixture((_req, res) => {
      res.writeHead(302, { Location: "https://release-assets.githubusercontent.com/again" });
      res.end();
    });
    await assert.rejects(download(asset, { request, token }), { message: /too many/ });
    assert.equal(calls.length, 4);
    assert.equal(
      calls.slice(1).every((call) => Object.keys(call.headers).length === 0),
      true,
    );
  });
  for (const status of [403, 404, 504])
    it(`propagates API HTTP ${status} without retries`, async () => {
      const { request, calls } = await fixture((_req, res) => {
        res.writeHead(status);
        res.end();
      });
      await assert.rejects(download(asset, { request }), {
        message: `The GitHub release asset answered HTTP ${status}.`,
      });
      assert.equal(calls.length, 1);
    });
  it("limits response headers while permitting an active body past that deadline", async () => {
    const timing = controlledTiming();
    let releaseBody;
    const transport = await fixture((_req, res) => {
      res.writeHead(200);
      res.flushHeaders();
      releaseBody = () => res.end(bytes);
    });
    const request = (url, options, callback) =>
      transport.request(url, options, (reply) => {
        callback(reply);
        assert.equal(timing.pendingTimers(), 0);
        timing.advance(75);
        releaseBody();
      });
    assert.deepEqual(await download(asset, { request, headerTimeoutMs: 50, timing }), bytes);
    assert.equal(timing.now(), 75);
  });
  it("closes an unanswered request at the header deadline", async () => {
    const { request, calls } = await fixture(() => {});
    await assert.rejects(download(asset, { request, headerTimeoutMs: 10 }), {
      message: /release asset headers/,
    });
    assert.equal(calls.length, 1);
  });
  it("shares one header budget across the API and storage redirect", async () => {
    const timing = controlledTiming();
    const transport = await fixture((req, res) => {
      if (req.url === "/api") {
        res.writeHead(302, { Location: "https://release-assets.githubusercontent.com/archive" });
        res.end();
      } else {
        timing.advance(70);
        res.end(bytes);
      }
    });
    const request = (url, options, callback) =>
      transport.request(url, options, (reply) => {
        if (new URL(url).hostname === "api.github.com") timing.advance(70);
        callback(reply);
      });
    await assert.rejects(download(asset, { request, headerTimeoutMs: 100, timing }), {
      message: /release asset headers/,
    });
    assert.equal(transport.calls.length, 2);
    assert.deepEqual(timing.delays, [100, 30]);
    assert.equal(timing.now(), 140);
  });
  it("honors caller cancellation both before requests and during a live body", async () => {
    const controller = new AbortController();
    const { request, calls } = await fixture((_req, res) => {
      res.writeHead(200);
      res.flushHeaders();
      controller.abort(new DOMException("Caller cancelled", "AbortError"));
    });
    await assert.rejects(download(asset, { request, signal: controller.signal }));
    assert.equal(calls.length, 1);
    await assert.rejects(download(asset, { request, signal: controller.signal }));
    assert.equal(calls.length, 1);
  });
  it("propagates a real interrupted stream without accepting its partial bytes", async () => {
    const { request } = await fixture((_req, res) => {
      res.writeHead(200);
      res.write(bytes.subarray(0, 1));
      res.destroy();
    });
    await assert.rejects(download(asset, { request }));
  });
});

describe("Managed release fallback qualification", () => {
  const repository = "example/server";
  const url = "https://github.com/example/server/releases/download/1.2.3/server.zip";
  const release = {
    tag_name: "1.2.3",
    assets: [
      {
        id: 123,
        name: "server.zip",
        browser_download_url: url,
        url: "https://api.github.com/repos/example/server/releases/assets/123",
        size: 8,
        digest: `sha256:${"a".repeat(64)}`,
      },
    ],
  };
  const response = (value) => ({ status: 200, ok: true, json: async () => value });

  it("remembers only exact official digest-bearing metadata, including release lists", async () => {
    const sources = new ServerReleaseSources({ fetchUrl: async () => response(release) });
    await sources.githubRelease(repository, "tags/1.2.3");
    assert.deepEqual(sources.githubAssets.get(url), {
      apiUrl: release.assets[0].url,
      size: 8,
      digest: release.assets[0].digest,
    });
    sources.fetchUrl = async () => response([release]);
    assert.equal((await sources.githubReleases(repository)).length, 1);
    for (const change of [
      { url: "https://untrusted.example/123" },
      { browser_download_url: url + "?different" },
      { digest: "" },
      { id: 0 },
      { size: 2 ** 31 },
    ]) {
      const other = new ServerReleaseSources();
      other.rememberGithubAssets(repository, {
        ...release,
        assets: [{ ...release.assets[0], ...change }],
      });
      assert.equal(other.githubAssets.size, 0);
    }
  });
  it("discards stale fallback eligibility when refreshed metadata is invalid or ambiguous", () => {
    for (const assets of [
      [],
      [{ ...release.assets[0], digest: "" }],
      [release.assets[0], { ...release.assets[0], id: 456 }],
      [
        release.assets[0],
        {
          ...release.assets[0],
          name: "other.zip",
          browser_download_url: url.replace("server.zip", "other.zip"),
        },
      ],
    ]) {
      const sources = new ServerReleaseSources();
      sources.rememberGithubAssets(repository, release);
      assert.equal(sources.githubAssets.size, 1);
      sources.rememberGithubAssets(repository, { ...release, assets });
      assert.equal(sources.githubAssets.size, 0);
    }
  });
  it("retains unrelated releases and an already captured in-flight descriptor", () => {
    const sources = new ServerReleaseSources();
    const older = {
      tag_name: "1.0.0",
      assets: [
        {
          ...release.assets[0],
          id: 789,
          url: release.assets[0].url.replace("123", "789"),
          browser_download_url: url.replace("1.2.3", "1.0.0"),
        },
      ],
    };
    sources.rememberGithubAssets(repository, release);
    const captured = sources.githubAssets.get(url);
    sources.rememberGithubAssets(repository, older);
    sources.rememberGithubAssets(repository, { ...release, assets: [] });
    assert.equal(sources.githubAssets.size, 1);
    assert.equal(sources.githubAssets.has(older.assets[0].browser_download_url), true);
    assert.deepEqual(captured, {
      apiUrl: release.assets[0].url,
      size: 8,
      digest: release.assets[0].digest,
    });
  });
  it("does not fall back for unmatched URLs, permanent responses, arbitrary errors or caller abort", async (t) => {
    const sources = new ServerReleaseSources({ fetchPolicy: { delay: async () => {} } });
    assert.equal(sources.githubAssetFallback(url), null);
    const fallback = t.mock.method(sources, "githubAssetFallback");
    for (const status of [403, 404]) {
      sources.fetchUrl = async () => ({ status, ok: false });
      await assert.rejects(sources.download(url, "fixture"), { message: /server answered/ });
    }
    sources.fetchUrl = async () => {
      throw new TypeError("arbitrary programming error");
    };
    await assert.rejects(sources.download(url, "fixture"), { message: /programming/ });
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(sources.download(url, "fixture", { signal: controller.signal }));
    assert.equal(fallback.mock.callCount(), 0);
  });
  for (const key of [
    "HTTPS_PROXY",
    "https_proxy",
    "HTTP_PROXY",
    "http_proxy",
    "ALL_PROXY",
    "all_proxy",
  ])
    it(`delegates explicitly configured ${key} without native proxy bypass`, () => {
      const sources = new ServerReleaseSources();
      sources.rememberGithubAssets(repository, release);
      const old = process.env[key];
      try {
        process.env[key] = "http://proxy.example";
        assert.equal(sources.githubAssetFallback(url), null);
      } finally {
        if (old === undefined) delete process.env[key];
        else process.env[key] = old;
      }
    });
  it("uses the verified asset transport for checksum redirects and checks the payload", async (t) => {
    const sidecar = `${url}.sha256`;
    const checksum = "b".repeat(64);
    const signal = new AbortController().signal;
    const sources = new ServerReleaseSources({
      fetchPolicy: { attempts: 1 },
      fetchUrl: async (target) => {
        assert.equal(target, sidecar);
        throw new TypeError("Failed to fetch");
      },
    });
    const fallback = t.mock.method(sources, "githubAssetFallback", async (target, options) => {
      assert.equal(target, sidecar);
      assert.equal(options.signal, signal);
      return Buffer.from(`${checksum}  server.zip\n`);
    });
    assert.equal(
      await sources.releaseChecksum(url, "sha256-sidecar", { signal }),
      `sha256:${checksum}`,
    );
    assert.equal(fallback.mock.callCount(), 1);
    await assert.rejects(
      sources.verify(Buffer.from("different"), url, "sha256-sidecar", { signal }),
      {
        message: /checksum|SHA-256/i,
      },
    );
  });

  it("preserves the primary retry budget and uses fallback only after a classified failure", async (t) => {
    for (const failure of ["transport", "status"]) {
      let calls = 0;
      const sources = new ServerReleaseSources({
        fetchPolicy: { delay: async () => {} },
        fetchUrl: async () => {
          calls++;
          if (failure === "transport") throw new TypeError("Failed to fetch");
          return { status: 504, ok: false };
        },
      });
      sources.rememberGithubAssets(repository, release);
      const githubAssetFallbackResult = Buffer.from("fallback");
      const fallback = t.mock.method(
        sources,
        "githubAssetFallback",
        async () => githubAssetFallbackResult,
      );
      assert.deepEqual(await sources.download(url, "fixture"), Buffer.from("fallback"));
      assert.equal(calls, 3);
      assert.equal(fallback.mock.callCount(), 1);
    }
  });
});
