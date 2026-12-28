/**
 * How the page gets one file of the package repository: from the mirror
 * (src/package_repo.ts `PACKAGE_MIRROR_URL`) when there is one, else, or
 * when the mirror fails, from the repository itself. Both downloads use it:
 * the page's own (src/packages.ts `fetchWithProgress`) and the guest `pkg`'s
 * (src/pkg_relay.ts). No trust in either host: `pkg` verifies.
 *
 * The hosts can hold different states of the repository, because the mirror
 * is filled after each release. Every file but the index is named by its
 * release or its hash and never changes, and neither host deletes one, so
 * it is the same file wherever it comes from, and one the mirror does not
 * have yet comes from GitHub. The index is the exception: see
 * {@link newestIndex}.
 */
import { fetchRetryingBusy } from "./fetch_retry.ts";
import { sha256Hex } from "./integrity.ts";
import {
  DEFAULT_PACKAGE_REPO_URL,
  PACKAGE_MIRROR_URL,
} from "./package_repo.ts";
import { PACKAGE_REPO_URL } from "./package_repo_url.ts";

/** The most an index, a signature or a package's metadata may be: they are
 * a few KiB. */
export const METADATA_MAX_BYTES = 4 * 1024 * 1024;

/** How long the mirror may take to begin an archive, or to send a whole
 * metadata file. */
const MIRROR_ANSWER_MS = 3000;
/** How long an archive from the mirror may go without a byte: well within
 * the relay's STALL_MS, which would end the download instead. */
const MIRROR_STALL_MS = 10_000;
/** How long a mirror that failed is left alone, so that an install of many
 * files does not wait for it at each one. */
const MIRROR_REST_MS = 5 * 60_000;

/** The mirror, and what this page or worker has learned about it. */
export type PackageMirror = {
  url: string;
  answerMs: number;
  stallMs: number;
  /** Not asked before this time (`Date.now()`). */
  restsUntil: number;
  /** The highest `index_version` either host has given. */
  newest: number;
};

/** A mirror at `url`; none without one, or when the page's repository is
 * not the one that is mirrored. */
export function packageMirror(
  url: string | undefined,
  repoUrl: string = PACKAGE_REPO_URL,
): PackageMirror | undefined {
  if (url === undefined || repoUrl !== DEFAULT_PACKAGE_REPO_URL) {
    return undefined;
  }
  return {
    url,
    answerMs: MIRROR_ANSWER_MS,
    stallMs: MIRROR_STALL_MS,
    restsUntil: 0,
    newest: 0,
  };
}

export const CONFIGURED_MIRROR = packageMirror(PACKAGE_MIRROR_URL);

type Send = (url: string, signal?: AbortSignal) => Promise<Response>;

export type PackageFetchOptions = {
  signal?: AbortSignal;
  /** {@link fetchRetryingBusy}'s, for GitHub; the mirror is asked once. */
  waitsMs?: readonly number[];
  mirror?: PackageMirror;
  /** The sha256 of the index the guest's `pkg` holds, if it said. */
  heldIndex?: string;
};

/** The response for `url`, a file under the page's repository. Without a
 * mirror this is {@link fetchRetryingBusy} and nothing else. */
export async function fetchPackageFile(
  url: string,
  send: Send,
  options: PackageFetchOptions = {},
): Promise<Response> {
  const { signal, waitsMs, mirror = CONFIGURED_MIRROR } = options;
  const github = () =>
    fetchRetryingBusy(() => send(url, signal), signal, waitsMs);
  if (mirror === undefined || !url.startsWith(DEFAULT_PACKAGE_REPO_URL)) {
    return await github();
  }
  const path = url.slice(DEFAULT_PACKAGE_REPO_URL.length);
  const mirrored = Date.now() < mirror.restsUntil
    ? undefined
    : await fromMirror(mirror, path, send, github, signal);
  if (path === "index.json") {
    const githubOnce = () =>
      withinLimit((limited) => send(url, limited), mirror.stallMs, signal);
    return await newestIndex(
      mirror,
      mirrored,
      github,
      githubOnce,
      options.heldIndex,
    );
  }
  return mirrored ?? await github();
}

/** The mirror's answer, or undefined when GitHub must be asked. */
async function fromMirror(
  mirror: PackageMirror,
  path: string,
  send: Send,
  github: () => Promise<Response>,
  signal?: AbortSignal,
): Promise<Response | undefined> {
  const failed = () => {
    signal?.throwIfAborted();
    mirror.restsUntil = Date.now() + MIRROR_REST_MS;
    return undefined;
  };
  const url = `${mirror.url}${path}`;
  if (!path.endsWith(".yurtpkg")) {
    try {
      const response = await withinLimit(
        (limited) => send(url, limited),
        mirror.answerMs,
        signal,
      );
      if (response.ok) return response;
      return isMissing(response) ? undefined : failed();
    } catch {
      return failed();
    }
  }
  const limit = timeLimit(signal);
  let response: Response;
  try {
    limit.start(mirror.answerMs);
    response = await send(url, limit.signal);
  } catch {
    return failed();
  } finally {
    limit.pause();
  }
  const length = Number(response.headers.get("content-length"));
  // The relay needs an archive's length before its first byte.
  if (!response.ok || !Number.isSafeInteger(length) || length <= 0) {
    await response.body?.cancel().catch(() => {});
    return isMissing(response) ? undefined : failed();
  }
  const rest = async () => {
    failed();
    const again = await github();
    if (!again.ok) throw new Error(`HTTP ${again.status}`);
    return again;
  };
  return new Response(
    continued(response, length, mirror.stallMs, limit, rest),
    { headers: { "Content-Length": String(length) } },
  );
}

/** Whether the host works but does not have the file: R2 says 404, or 403
 * for a bucket it may not list. */
const isMissing = (response: Response) =>
  response.status === 404 || response.status === 403;

type TimeLimit = {
  /** Aborts when `signal` does, or when a started time has run out. */
  signal: AbortSignal;
  start(ms: number): void;
  pause(): void;
};

function timeLimit(signal?: AbortSignal): TimeLimit {
  const late = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  return {
    signal: signal === undefined
      ? late.signal
      : AbortSignal.any([signal, late.signal]),
    start: (ms) => {
      clearTimeout(timer);
      timer = setTimeout(
        () => late.abort(new Error(`no answer in ${ms} ms`)),
        ms,
      );
    },
    pause: () => clearTimeout(timer),
  };
}

/** `send`'s whole answer, a metadata file's, or a throw after `ms`. */
async function withinLimit(
  send: (signal: AbortSignal) => Promise<Response>,
  ms: number,
  signal?: AbortSignal,
): Promise<Response> {
  const limit = timeLimit(signal);
  try {
    limit.start(ms);
    const response = await send(limit.signal);
    if (response.ok) return new Response(await readMetadata(response));
    await response.body?.cancel().catch(() => {});
    return new Response(null, { status: response.status });
  } finally {
    limit.pause();
  }
}

async function readMetadata(
  response: Response,
): Promise<Uint8Array<ArrayBuffer>> {
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;
  // Leaving the loop early cancels the body.
  for await (const chunk of response.body!) {
    size += chunk.byteLength;
    if (size > METADATA_MAX_BYTES) {
      throw new Error(`larger than ${METADATA_MAX_BYTES} bytes`);
    }
    chunks.push(chunk);
  }
  return new Uint8Array(await new Blob(chunks).arrayBuffer());
}

/** An archive's body from the mirror, finished from GitHub when the mirror
 * breaks, stalls or ends short: the same file, so GitHub's first bytes, as
 * many as were already passed on, are dropped. Not a `Range` request, which
 * could need a CORS preflight that GitHub refuses. */
function continued(
  first: Response,
  length: number,
  stallMs: number,
  limit: TimeLimit,
  rest: () => Promise<Response>,
): ReadableStream<Uint8Array> {
  let reader = first.body!.getReader();
  let mirrored = true;
  let given = 0;
  let drop = 0;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      let next: ReadableStreamReadResult<Uint8Array>;
      try {
        if (mirrored) limit.start(stallMs);
        next = await reader.read();
        if (mirrored && next.done && given < length) {
          throw new Error(`ended at ${given} of ${length} bytes`);
        }
      } catch (error) {
        if (!mirrored) throw error;
        mirrored = false;
        limit.pause();
        reader.cancel().catch(() => {});
        reader = (await rest()).body!.getReader();
        drop = given;
        next = await reader.read();
      } finally {
        limit.pause();
      }
      if (next.done) return controller.close();
      const dropped = Math.min(drop, next.value.byteLength);
      drop -= dropped;
      given += next.value.byteLength - dropped;
      // Empty while it catches up: the reader's own stall limit sees that
      // the download is alive.
      controller.enqueue(next.value.subarray(dropped));
    },
    cancel: (reason) => reader.cancel(reason),
  }, { highWaterMark: 0 });
}

type Index = {
  bytes: Uint8Array<ArrayBuffer>;
  sha256: string;
  version: number;
  expires: number;
};

/** What the choice below needs of an index; undefined when it is not one. */
async function parseIndex(
  bytes: Uint8Array<ArrayBuffer>,
): Promise<Index | undefined> {
  try {
    const index = JSON.parse(new TextDecoder().decode(bytes));
    const expires = Date.parse(index.expires_at);
    return Number.isSafeInteger(index.index_version) && !Number.isNaN(expires)
      ? {
        bytes,
        sha256: await sha256Hex(bytes),
        version: index.index_version,
        expires,
      }
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The index: the mirror's, unless it may be behind. `pkg` refuses an index
 * older than the one it holds, as a rollback, so GitHub is asked too when
 * the mirror's has expired, is older than one this page has seen, or is not
 * the one the guest says it holds; the higher `index_version` is then
 * passed on. When GitHub cannot say, the mirror's is: `pkg` still accepts
 * an index some time after it expires, and still refuses a rollback.
 */
async function newestIndex(
  mirror: PackageMirror,
  mirrored: Response | undefined,
  github: () => Promise<Response>,
  githubOnce: () => Promise<Response>,
  heldIndex?: string,
): Promise<Response> {
  const pass = (index: Index) => {
    mirror.newest = Math.max(mirror.newest, index.version);
    return new Response(index.bytes);
  };
  const ours = mirrored && await parseIndex(await readMetadata(mirrored));
  if (ours === undefined) {
    const response = await github();
    if (!response.ok) return response;
    const bytes = await readMetadata(response);
    const theirs = await parseIndex(bytes);
    return theirs === undefined ? new Response(bytes) : pass(theirs);
  }
  if (
    ours.expires > Date.now() && ours.version >= mirror.newest &&
    (heldIndex === undefined || heldIndex === ours.sha256)
  ) return pass(ours);
  const response = await githubOnce().catch(() => undefined);
  const theirs = response?.ok
    ? await parseIndex(await readMetadata(response))
    : undefined;
  return pass(
    theirs !== undefined && theirs.version >= ours.version ? theirs : ours,
  );
}
