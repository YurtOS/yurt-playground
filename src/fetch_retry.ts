/** How long to wait before each further try. */
const WAITS_MS = [1000, 3000];

/** What a host in front of the files says while the files' own server is
 * busy or restarting. Any other answer is about the request itself. */
const BUSY = new Set([502, 503, 504]);

/** A busy answer slower than this is a gateway's own timeout: another try
 * would most likely only wait for it again. */
const BUSY_ANSWER_MAX_MS = 5000;

/**
 * `send`'s response, asked again twice while the host is busy: a page reads
 * the index and every package's metadata at once, and one such answer from
 * GitHub failed the whole install. The last answer is returned as it is; an
 * aborted `signal` ends the wait with its reason.
 */
export async function fetchRetryingBusy(
  send: () => Promise<Response>,
  signal?: AbortSignal,
  waitsMs: readonly number[] = WAITS_MS,
  answerMaxMs = BUSY_ANSWER_MAX_MS,
): Promise<Response> {
  for (const ms of waitsMs) {
    const started = performance.now();
    const response = await send();
    if (
      !BUSY.has(response.status) ||
      performance.now() - started > answerMaxMs
    ) return response;
    // A body that broke meanwhile is no reason to stop.
    await response.body?.cancel().catch(() => {});
    await wait(ms, signal);
  }
  return await send();
}

function wait(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const stop = () => {
      clearTimeout(timer);
      reject(signal!.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", stop);
      resolve();
    }, ms);
    signal?.addEventListener("abort", stop, { once: true });
  });
}
