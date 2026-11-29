/**
 * The slim image as a chunked, verified lower of `/` (yurtos-kernel#5615):
 * what `?snapshot=0` boots instead of downloading and unpacking the whole
 * image.
 *
 * The site serves the pinned slim image cut into chunks
 * (`yurt-image-chunks produce`, scripts/produce-image-chunks.ts) as plain
 * immutable files: `image-chunks/<index sha256>/chunk-index` and
 * `image-chunks/<index sha256>/chunks/<chunk sha256>`. `browserImage.chunkIndex`
 * in the pins is the index's sha256: the root of trust the kernel checks the
 * index against before it reads any of it, and each chunk against the index
 * before it uses its bytes.
 *
 * The kernel mounts `/` from the index alone and asks for a chunk the first
 * time a file read touches it. Its host import is synchronous, so the
 * coordinator (the kernel's worker) blocks in `Atomics.wait` while the page
 * fetches the chunk ({@link serveImageChunks}): a first shell reads the index
 * and the few chunks busybox and /etc lie in, not the whole image.
 *
 * The JS host's lower (`ChunkedImageLower` and its fetch) comes with the
 * kernel pin: a site whose pinned kernel predates it has no
 * {@link chunkedLowerApi}, and its `?snapshot=0` stages the image as before.
 */
import * as kernelHost from "@yurt/kernel-host-interface-js";
import { siteUrl } from "./site_url.ts";
import { imageChunkPaths, isChunkIndexPin } from "./image_chunk_paths.ts";
export {
  IMAGE_CHUNKS_CACHE_CONTROL,
  IMAGE_CHUNKS_DIR,
  imageChunkPaths,
  isChunkIndexPin,
} from "./image_chunk_paths.ts";

/** The capability id the lower is registered under: the in-tab kernel has
 * no other host mount. */
export const IMAGE_LOWER_MOUNT_ID = 1n;

/** The largest index the page reads (the slim image's is 18 KB). */
export const MAX_CHUNK_INDEX_BYTES = 16 << 20;

/** What a chunk fetcher answers: bytes, or a negative errno. */
type ChunkFetcher = (name: string, maxLen: number) => Uint8Array | number;

/** The counters of a lower this page boots over. */
export type ChunkedLowerStats = { fetches: number; fetchedBytes: number };

/** The JS host's chunked lower (yurtos-kernel#5615), as this page uses it. */
export type ChunkedLowerApi = {
  ChunkedImageLower: {
    open(options: {
      index: Uint8Array;
      pin: Uint8Array;
      fetch: ChunkFetcher;
    }): { stats: ChunkedLowerStats };
  };
  atomicsChunkFetcher(
    port: { postMessage(message: unknown): void },
  ): ChunkFetcher;
  serveChunkFetches(
    port: MessagePort,
    base: string | URL,
    fetchImpl?: typeof fetch,
  ): () => void;
  imageLowerMount(mountId: bigint, backing: unknown): unknown;
  IMAGE_LOWER_KIND_CHUNK_INDEX: number;
};

/** The pinned kernel's chunked lower, or `undefined` when its JS host has
 * none (a kernel pin before yurtos-kernel#5615 PR 4). */
export function chunkedLowerApi(
  module: unknown = kernelHost,
): ChunkedLowerApi | undefined {
  const api = module as Partial<ChunkedLowerApi>;
  return typeof api.ChunkedImageLower?.open === "function" &&
      typeof api.atomicsChunkFetcher === "function" &&
      typeof api.serveChunkFetches === "function" &&
      typeof api.imageLowerMount === "function" &&
      api.IMAGE_LOWER_KIND_CHUNK_INDEX === 1
    ? api as ChunkedLowerApi
    : undefined;
}

/**
 * The page's end: serve the coordinator's chunk fetches from this site, on
 * a channel whose other end goes to the coordinator. The page's thread
 * fetches; the coordinator waits. `undefined` when the pinned kernel has no
 * chunked lower.
 */
export function serveImageChunks(
  pin: string,
  /** A chunk the site no longer has: a deploy replaced the site under an
   * open tab, and only a reload brings its files back. */
  onMissing: () => void = () => {},
  fetchImpl: typeof fetch = fetch,
): MessagePort | undefined {
  const api = chunkedLowerApi();
  if (api === undefined) return undefined;
  const channel = new MessageChannel();
  let missing = false;
  api.serveChunkFetches(
    channel.port1,
    siteUrl(`./${imageChunkPaths(pin).chunks}`),
    (async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await fetchImpl(input, init);
      if (response.status === 404 && !missing) {
        missing = true;
        onMissing();
      }
      return response;
    }) as typeof fetch,
  );
  channel.port1.start();
  return channel.port2;
}

/** A booted kernel's lower: the host state that mounts it, and its
 * counters (what was fetched). */
export type ChunkedLowerBoot = {
  /** `fsMounts` and `imageLower` for the kernel's host state. */
  hostState: Record<string, unknown>;
  lower: { stats: ChunkedLowerStats };
};

/**
 * The coordinator's end: read the pinned index (checked against the pin
 * here, before the kernel exists) and build the lower whose chunks come
 * through `port`.
 */
export async function openChunkedLower(
  pin: string,
  port: { postMessage(message: unknown): void },
  fetchImpl: typeof fetch = fetch,
): Promise<ChunkedLowerBoot> {
  const api = chunkedLowerApi();
  if (api === undefined) {
    throw new Error("the pinned kernel's JS host has no chunked lower");
  }
  const url = siteUrl(`./${imageChunkPaths(pin).index}`);
  const response = await fetchImpl(url, { redirect: "error" });
  if (!response.ok) {
    throw new Error(`fetch ${url} failed: ${response.status}`);
  }
  const index = await boundedBytes(response, MAX_CHUNK_INDEX_BYTES);
  const digest = hexBytes(pin);
  const lower = api.ChunkedImageLower.open({
    index,
    pin: digest,
    fetch: api.atomicsChunkFetcher(port),
  });
  return {
    hostState: {
      fsMounts: [api.imageLowerMount(IMAGE_LOWER_MOUNT_ID, lower)],
      imageLower: {
        mountId: IMAGE_LOWER_MOUNT_ID,
        digest,
        kind: api.IMAGE_LOWER_KIND_CHUNK_INDEX,
      },
    },
    lower,
  };
}

/** The response's body, refused past `max` bytes. */
async function boundedBytes(
  response: Response,
  max: number,
): Promise<Uint8Array> {
  const reader = response.body?.getReader();
  if (reader === undefined) return new Uint8Array();
  const parts: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel();
      throw new Error(`chunk index is over ${max} bytes`);
    }
    parts.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.byteLength;
  }
  return out;
}

function hexBytes(hex: string): Uint8Array {
  return Uint8Array.from(
    hex.match(/../g)!,
    (byte) => parseInt(byte, 16),
  );
}

/**
 * Whether a boot takes the chunked lower: the page sent its chunk port,
 * the boot is the in-tab image boot (`?snapshot=0`), not a restore, a
 * capture or the desktop app's native sandbox, and the pins name an index.
 * Snapshots still hold the image in their memory, so their boots are left
 * as they are.
 */
export function chunkedBootPin(
  msg: { chunkPort?: unknown; snapshot?: "restore" | "capture" },
  native: boolean,
  pin: unknown,
): string | undefined {
  return msg.chunkPort !== undefined && !native &&
      msg.snapshot === undefined && isChunkIndexPin(pin)
    ? pin
    : undefined;
}
