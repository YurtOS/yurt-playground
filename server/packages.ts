/**
 * The package repository behind `/packages/`: the operator's own copy, or
 * Yurt's public one, passed on and never stored. The bytes are checked in the
 * sandbox, where `pkg` verifies them against the identity its image trusts;
 * here only what is a repository's file is handed out.
 */
import { join, sep } from "node:path";
import { DEFAULT_PACKAGE_REPO_URL } from "../src/package_repo.ts";

/** Where the server's page asks for packages (`build-static.ts --server`). */
export const PACKAGES_PREFIX = "/packages/";
/** What a browser tab takes at most (src/packages.ts): of an archive, and of
 * the files about one. */
const MAX_ARCHIVE_BYTES = 256 * 1024 * 1024;
const MAX_METADATA_BYTES = 4 * 1024 * 1024;
const UPSTREAM_ANSWER_MS = 30_000;
/** `pkg` takes an index for this long after its `expires_at`. */
const GRACE_MS = 30 * 24 * 60 * 60 * 1000;

/** The files of a repository (docs/SELF_HOSTED_PACKAGES.md). No part of a
 * path starts with a dot. */
const NAME = "[A-Za-z0-9][A-Za-z0-9._+~-]*";
const FILE = new RegExp(
  `^(index\\.json(\\.bundle)?|index-bundles/[0-9a-f]{64}\\.bundle|` +
    `packages/(${NAME}|by-hash/[0-9a-f]{64})\\.json|` +
    `artifacts/${NAME}/${NAME}/${NAME}\\.yurtpkg(\\.bundle)?)$`,
);

/** A repository in a directory, or `undefined` for Yurt's. */
export type Repository = { dir: string } | undefined;

/** The answer to `/packages/<path>`. */
export async function packageFile(
  repository: Repository,
  path: string,
  headers: Record<string, string>,
  fetchFn: typeof fetch = fetch,
): Promise<Response> {
  const refuse = (status: number, why: string) =>
    new Response(`${why}\n`, { status, headers });
  if (path.length > 512 || !FILE.test(path)) {
    return refuse(404, "not a repository's file");
  }
  const found = repository === undefined
    ? await passedOn(path, fetchFn)
    : await mounted(repository.dir, path);
  if (typeof found === "number") return refuse(found, "no such package file");
  return new Response(found.body, {
    headers: {
      ...headers,
      "Content-Type": /\.yurtpkg$/.test(path)
        ? "application/octet-stream"
        : "application/json",
      // The page takes no archive whose length it is not told.
      "Content-Length": String(found.size),
    },
  });
}

type Found = { body: ReadableStream<Uint8Array>; size: number };

/** Where `path` in `dir` really is; throws when that is nowhere, or outside
 * it: a link in a copied repository must not lead to the code or the key. */
async function within(dir: string, path: string): Promise<string> {
  const real = await Deno.realPath(join(dir, path));
  if (!real.startsWith(`${await Deno.realPath(dir)}${sep}`)) {
    throw new Error(`${path} leads out of ${dir}`);
  }
  return real;
}

async function mounted(dir: string, path: string): Promise<Found | number> {
  let file: Deno.FsFile;
  try {
    file = await Deno.open(await within(dir, path));
  } catch {
    return 404;
  }
  const { isFile, size } = await file.stat();
  if (isFile) return { body: file.readable, size };
  file.close();
  return 404;
}

async function passedOn(
  path: string,
  fetchFn: typeof fetch,
): Promise<Found | number> {
  const late = new AbortController();
  const timer = setTimeout(() => late.abort(), UPSTREAM_ANSWER_MS);
  let response: Response;
  try {
    response = await fetchFn(new URL(path, DEFAULT_PACKAGE_REPO_URL), {
      redirect: "error",
      // As it is stored: a compressed answer does not say how long it is.
      headers: { "Accept-Encoding": "identity" },
      signal: late.signal,
    });
  } catch {
    return 502;
  } finally {
    clearTimeout(timer);
  }
  const size = Number(response.headers.get("content-length") ?? NaN);
  const most = path.endsWith(".yurtpkg")
    ? MAX_ARCHIVE_BYTES
    : MAX_METADATA_BYTES;
  if (response.status === 200 && response.body !== null && size <= most) {
    return { body: response.body, size };
  }
  await response.body?.cancel().catch(() => {});
  return response.status === 404 ? 404 : 502;
}

/** When the index in `dir` expires, and when `pkg` stops taking it; throws
 * when there is none. */
export async function indexDates(
  dir: string,
): Promise<{ expires: Date; refused: Date }> {
  const index = JSON.parse(
    await Deno.readTextFile(await within(dir, "index.json")),
  );
  const expires = Date.parse(index.expires_at);
  if (Number.isNaN(expires)) throw new Error("no expires_at");
  return { expires: new Date(expires), refused: new Date(expires + GRACE_MS) };
}
