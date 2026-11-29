/**
 * Where the site serves the chunked slim image (yurtos-kernel#5615), shared
 * by the page (src/image_chunks.ts), the local server and the static build:
 * `image-chunks/<index sha256>/chunk-index` and
 * `image-chunks/<index sha256>/chunks/<chunk sha256>`. The index is not
 * served as `.../index`: Pages redirects a path ending in `/index` to its
 * directory, and the page fetches with no redirect.
 */

/** Where the site serves chunked images, by index pin. */
export const IMAGE_CHUNKS_DIR = "image-chunks";

/** Every file under {@link IMAGE_CHUNKS_DIR} is named by its content (the
 * index by its pin, a chunk by its sha256): cached for a year, never
 * revalidated. */
export const IMAGE_CHUNKS_CACHE_CONTROL = "public, max-age=31536000, immutable";

/** The index's name on the site (the producer writes it as `index`). */
export const SERVED_INDEX_NAME = "chunk-index";

const PIN = /^[0-9a-f]{64}$/;

/** Whether `pin` is a lowercase hex sha256. */
export function isChunkIndexPin(pin: unknown): pin is string {
  return typeof pin === "string" && PIN.test(pin);
}

/** The site paths of the chunked image pinned as `pin`. */
export function imageChunkPaths(
  pin: string,
): { index: string; chunks: string } {
  if (!isChunkIndexPin(pin)) throw new Error(`not a chunk index pin: ${pin}`);
  return {
    index: `${IMAGE_CHUNKS_DIR}/${pin}/${SERVED_INDEX_NAME}`,
    chunks: `${IMAGE_CHUNKS_DIR}/${pin}/chunks/`,
  };
}
