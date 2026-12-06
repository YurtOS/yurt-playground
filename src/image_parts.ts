/**
 * The playground image is ~87 MB and Cloudflare Pages refuses any file over
 * 25 MiB, so the static build ships it as fixed-size parts next to a manifest,
 * and the page reassembles them. The dev server slices its single file on the
 * fly so the page has one fetch path.
 */
import { sha256Hex } from "./integrity.ts";

export const IMAGE_PART_BYTES = 20 * 1024 * 1024;

/** The notebook kernel's sealable CPython (51 MB), published in parts too;
 * built by scripts/build-python-seal.sh into public/. */
export const PYTHON_SEAL_NAME = "demo/python3-seal.wasm";

/** `partBytes`: the size every part but the last has (the publisher's
 * {@link IMAGE_PART_BYTES}), so a reader knows the layout it reads. */
export type ImagePartsManifest = {
  size: number;
  partBytes: number;
  parts: string[];
};

/** Manifest for an image of `size` bytes published as `name` parts. The
 * parts are named relative to the manifest, which sits beside them, so a
 * `name` with a directory lists bare `<base>.<i>` entries. */
export function imagePartsManifest(
  name: string,
  size: number,
): ImagePartsManifest {
  const count = Math.max(1, Math.ceil(size / IMAGE_PART_BYTES));
  const base = name.slice(name.lastIndexOf("/") + 1);
  return {
    size,
    partBytes: IMAGE_PART_BYTES,
    parts: Array.from({ length: count }, (_, i) => `${base}.${i}`),
  };
}

/** Byte range `[start, end)` of part `index` in an image of `size` bytes. */
export function imagePartRange(
  index: number,
  size: number,
): [number, number] | undefined {
  const start = index * IMAGE_PART_BYTES;
  if (!Number.isInteger(index) || index < 0 || start >= size) {
    return undefined;
  }
  return [start, Math.min(start + IMAGE_PART_BYTES, size)];
}

/** Match `<name>.<index>` for a part request; `undefined` for anything else. */
export function imagePartIndex(path: string, name: string): number | undefined {
  const match = new RegExp(`^${name.replaceAll(".", "\\.")}\\.(\\d+)$`).exec(
    path,
  );
  return match === null ? undefined : Number(match[1]);
}

/** Checks a caller makes as the parts arrive; a throw refuses the file. */
export type PartChecks = {
  /** The manifest, before any part is fetched. */
  manifest?(manifest: ImagePartsManifest): void;
  /** Each whole part, in order, before it is handed on (so a part with a
   * check is held whole, one at a time). */
  part?(index: number, name: string, bytes: Uint8Array): Promise<void>;
};

/**
 * A `fetch` that answers a request for `name` by fetching `name.parts.json`
 * and streaming the parts in order, so callers that read a single body
 * (hash check, progress, cache) need not know the file was split. Parts
 * are read as the reader asks for more; unchecked, with the next one
 * already asked for.
 */
export function partsFetch(
  fetchImpl: typeof globalThis.fetch = globalThis.fetch,
  checks: PartChecks = {},
): typeof globalThis.fetch {
  return async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    const base = typeof location === "undefined" ? undefined : location.href;
    const manifestUrl = new URL(`${url}.parts.json`, base);
    const manifestResponse = await fetchImpl(manifestUrl, init);
    if (!manifestResponse.ok) return manifestResponse;
    const manifest = await manifestResponse.json() as ImagePartsManifest;
    checks.manifest?.(manifest);
    // A reader that gives up (a cancelled body) stops the part in flight.
    const giveUp = new AbortController();
    const callerSignal = (init as { signal?: AbortSignal | null } | undefined)
      ?.signal;
    const signal = callerSignal == null
      ? giveUp.signal
      : AbortSignal.any([callerSignal, giveUp.signal]);
    const request = (at: number) => {
      const response = fetchImpl(
        new URL(manifest.parts[at], manifestUrl),
        { ...init, signal } as RequestInit,
      );
      // Not an unhandled rejection when the stream stops before it is read.
      response.catch(() => {});
      return response;
    };
    let next: Promise<Response> | undefined;
    let index = 0;
    // A reader, not `for await`: WebKit ships ReadableStream without
    // Symbol.asyncIterator, so iterating a body there throws.
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          await pullOne(controller);
        } catch (error) {
          // A part that failed (a 404, a check) ends the file: whatever
          // is still downloading stops with it.
          giveUp.abort(error);
          await reader?.cancel(error).catch(() => {});
          throw error;
        }
      },
      async cancel(reason) {
        giveUp.abort(reason);
        await reader?.cancel(reason).catch(() => {});
      },
    });
    async function pullOne(
      controller: ReadableStreamDefaultController<Uint8Array>,
    ): Promise<void> {
      for (;;) {
        if (reader !== undefined) {
          const { done, value } = await reader.read();
          if (!done) {
            controller.enqueue(value);
            return;
          }
          reader = undefined;
        }
        if (index === manifest.parts.length) {
          controller.close();
          return;
        }
        const part = manifest.parts[index];
        const at = index++;
        const response = await (next ?? request(at));
        // Unchecked (the image, the kernel's parts), the next part is
        // asked for while this one is read, so the parts follow one
        // another without a round trip between them. Checked parts
        // come one at a time: each is held whole for its check.
        next = checks.part === undefined && at + 1 < manifest.parts.length
          ? request(at + 1)
          : undefined;
        if (!response.ok || response.body === null) {
          throw new Error(`fetch ${part} failed: ${response.status}`);
        }
        if (checks.part === undefined) {
          reader = response.body.getReader();
          continue;
        }
        const bytes = new Uint8Array(await response.arrayBuffer());
        await checks.part(at, part, bytes);
        controller.enqueue(bytes);
        return;
      }
    }
    return new Response(stream, {
      status: 200,
      headers: { "content-length": String(manifest.size) },
    });
  };
}

/** Each part's sha256, in order, of `file` published in parts of
 * `partBytes`: a snapshot pin's `parts` (src/pins.ts SnapshotPin). */
export async function partDigests(
  file: Uint8Array,
  partBytes = IMAGE_PART_BYTES,
): Promise<{ bytes: number; sha256: string[] }> {
  const sha256: string[] = [];
  for (let at = 0; at < file.byteLength; at += partBytes) {
    sha256.push(await sha256Hex(file.subarray(at, at + partBytes)));
  }
  return { bytes: partBytes, sha256 };
}
