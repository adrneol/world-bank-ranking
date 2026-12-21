const retryDelays = [900, 2400, 5500].map(delay => delay * (0.8 + Math.random() * 0.4));

// Update 012 (F02): bootstrap-only startup policy. Render Free spin-up takes
// about a minute before backend init even begins — longer than the ordinary
// 4-attempt window above — so initial page-load reads that opted into
// `startup` keep retrying transient failures (paced backoff, still bounded)
// for up to STARTUP_WINDOW_MS from the first attempt. Permanent errors fail
// immediately exactly as before; ordinary analytical reads keep the short
// policy above. The window counts attempted reads by elapsed wall time, so
// held attempts (each capped by the caller's per-attempt timeout) and
// fast-failing attempts both terminate at roughly the same deadline.
export const STARTUP_WINDOW_MS = 150000;
const startupDelays = [1000, 3000, 6000, 10000, 16000, 24000, 34000, 46000]
  .map(delay => delay * (0.85 + Math.random() * 0.3));

function transient(error) {
  if (error.status != null) return [408, 502, 503, 504].includes(error.status);
  return ['NETWORK_ERROR', 'TIMEOUT', 'DATA_LOADING', 'DATA_SERVICE_STARTING'].includes(error.code);
}

function wait(delay, signal) {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      globalThis.window?.removeEventListener('online', online);
    }
    function abort() { done(); reject(signal.reason); }
    function online() {
      if (globalThis.navigator?.onLine === false) return;
      done();
      resolve(true);
    }
    const timer = setTimeout(() => { done(); resolve(globalThis.navigator?.onLine !== false); }, delay);
    signal?.addEventListener('abort', abort, { once: true });
    globalThis.window?.addEventListener('online', online);
  });
}

export async function recoverRead(read, signal, { startup = false, startupWindowMs = STARTUP_WINDOW_MS } = {}) {
  const startedAt = Date.now();
  for (let attempt = 0; ; attempt += 1) {
    signal?.throwIfAborted();
    try {
      const result = await read();
      signal?.throwIfAborted();
      return result;
    } catch (error) {
      signal?.throwIfAborted();
      if (!transient(error)) throw error;
      if (startup) {
        const elapsed = Date.now() - startedAt;
        if (elapsed >= startupWindowMs) throw error;
        const baseDelay = startupDelays[Math.min(attempt, startupDelays.length - 1)];
        const delay = globalThis.navigator?.onLine === false ? 15000 : baseDelay;
        if (!await wait(Math.min(delay, startupWindowMs - elapsed), signal)) throw error;
        continue;
      }
      if (attempt >= retryDelays.length) throw error;
      const delay = globalThis.navigator?.onLine === false ? 15000 : retryDelays[attempt];
      if (!await wait(delay, signal)) throw error;
    }
  }
}
