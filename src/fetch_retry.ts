/** How long to wait before each further try: 22 s in all. GitHub has been
 * busy for longer than 4 (#556), and the package relay's STALL_MS ends a
 * longer wait. */
export const BUSY_WAITS_MS: readonly number[] = [1000, 3000, 6000, 12_000];

/** The waits of a caller that has something else to use meanwhile. */
export const SHORT_BUSY_WAITS_MS: readonly number[] = [1000, 3000];

/** What a host in front of the files says while the files' own server is
 * busy or restarting. Any other answer is about the request itself. */
const BUSY = new Set([502, 503, 504]);

/** A busy answer slower than this is a gateway's own timeout: another try
 * would most likely only wait for it again. */
const BUSY_ANSWER_MAX_MS = 5000;

/**
 * `send`'s response, asked again after each wait while the host is busy: a
 * page reads the index and every package's metadata at once, and one such
 * answer from GitHub failed the whole install. The last answer is returned as
 * it is; an aborted `signal` ends the wait with its reason.
 */
export async function fetchRetryingBusy(
  send: () => Promise<Response>,
  signal?: AbortSignal,
  waitsMs: readonly number[] = BUSY_WAITS_MS,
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
