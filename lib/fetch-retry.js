const { setTimeout: sleep } = require("node:timers/promises");
const { setTimeout, clearTimeout } = require("node:timers");
const combinedSignal = require("./combined-signal");
const transientStatuses = new Set([429, 500, 502, 503, 504]);
const transportError = (error) =>
  /^(?:ECONNRESET|ECONNREFUSED|EAI_AGAIN|ENETUNREACH|ETIMEDOUT|UND_ERR_)/.test(
    error?.code || error?.cause?.code || "",
  ) ||
  error?.name === "TimeoutError" ||
  (error?.name === "TypeError" &&
    (/fetch failed|network/i.test(error.message) || error.message === "Failed to fetch"));

// Used by the standalone Node check as well as by the editor.
async function wait(value, signal) {
  const pending = Promise.resolve(value);
  if (!signal) return pending;
  if (signal.aborted) {
    pending.catch(() => {});
    throw signal.reason;
  }
  let onAbort;
  try {
    return await Promise.race([
      pending,
      new Promise((_resolve, reject) => {
        onAbort = () => reject(signal.reason);
        signal.addEventListener("abort", onAbort, { once: true });
      }),
    ]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

// Retry GETs at most twice. Only response headers have a deadline, so large
// SDK bodies can continue actively streaming for much longer.
module.exports = async (
  fetchUrl,
  url,
  init = {},
  consume,
  { attempts = 3, headerTimeoutMs = 10000, delay = sleep } = {},
) => {
  const backoff = (ms) => {
    init.signal?.throwIfAborted();
    const operation = delay === sleep ? sleep(ms, undefined, { signal: init.signal }) : delay(ms);
    return wait(operation, init.signal);
  };
  for (let attempt = 0; attempt < attempts; attempt++) {
    init.signal?.throwIfAborted();
    const controller = new AbortController();
    const signal = combinedSignal(init.signal, controller.signal);
    let timer;
    try {
      const request = fetchUrl(url, { ...init, signal });
      timer = setTimeout(() => {
        const error = new Error("Timed out waiting for response headers.");
        error.name = "TimeoutError";
        controller.abort(error);
      }, headerTimeoutMs);
      const response = await wait(request, signal);
      clearTimeout(timer);
      signal.throwIfAborted();
      if (transientStatuses.has(response.status) && attempt + 1 < attempts) {
        controller.abort();
        await backoff(250 * 2 ** attempt);
        continue;
      }
      if (!response.ok) controller.abort();
      return {
        response,
        value: response.ok && consume ? await wait(consume(response), signal) : undefined,
      };
    } catch (error) {
      controller.abort();
      if (init.signal?.aborted || !transportError(error) || attempt + 1 === attempts) throw error;
      await backoff(250 * 2 ** attempt);
    } finally {
      clearTimeout(timer);
    }
  }
  throw new Error("No download attempts were allowed.");
};

module.exports.isTransportError = transportError;
module.exports.isTransientStatus = (status) => transientStatuses.has(status);
