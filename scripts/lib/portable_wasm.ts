/**
 * A sealed sandbox keeps the CPU features of the engine it was sealed in
 * (`/proc/cpuinfo`'s `flags`), and the kernel refuses it in an engine that
 * lacks one of them (yurtos-kernel#7793). The site's ready snapshots are made
 * in Chromium or Deno and open in every browser, so they are made as if the
 * engine had only what all of them have.
 */

/** The features a ready snapshot may record: what WebKit 26 has, the smallest
 * set of the browsers the page supports. */
export const EVERY_BROWSER_HAS: readonly string[] = [
  "atomics",
  "bulk-memory",
  "bulk-memory-opt",
  "mutable-globals",
  "sign-ext",
  "nontrapping-fptoint",
  "simd128",
  "tail-call",
  "reference-types",
  "multivalue",
  "extended-const",
  "exception-handling",
];

/** The names in `/proc/cpuinfo`'s first `flags` line; null without one. */
export function cpuFeatures(cpuinfo: string): string[] | null {
  const flags = /^flags\s*:(.*)$/m.exec(cpuinfo)?.[1];
  return flags === undefined ? null : flags.split(/\s+/).filter(Boolean);
}

/** Why a sandbox with these features does not open in every browser. */
export function featureProblem(features: string[] | null): string | undefined {
  if (features === null || features.length === 0) {
    return "its CPU features are not known";
  }
  const extra = features.filter((name) => !EVERY_BROWSER_HAS.includes(name));
  return extra.length === 0
    ? undefined
    : `it needs CPU features that not every browser has: ${extra.join(", ")}`;
}

/** Makes this realm's `WebAssembly.validate` refuse a small module that uses
 * relaxed SIMD, the one feature Chromium has and Safari 26 lacks: the kernel's
 * JS host asks it with a small module for each feature. Self-contained: its
 * source runs in the page's workers too ({@link HIDE_RELAXED_SIMD}). */
export function hideRelaxedSimd(): void {
  const validate = WebAssembly.validate;
  WebAssembly.validate = (source: BufferSource) => {
    const bytes = ArrayBuffer.isView(source)
      ? new Uint8Array(source.buffer, source.byteOffset, source.byteLength)
      : new Uint8Array(source);
    // Relaxed SIMD is 0xfd and an opcode from 0x100 to 0x113, as a LEB128.
    const relaxed = bytes.length < 1024 &&
      bytes.some((byte, at) =>
        byte === 0xfd && bytes[at + 1] >= 0x80 && bytes[at + 1] <= 0x93 &&
        bytes[at + 2] === 0x02
      );
    return !relaxed && validate.call(WebAssembly, source);
  };
}

/** {@link hideRelaxedSimd} as one line of script. */
export const HIDE_RELAXED_SIMD = `(${
  hideRelaxedSimd.toString().replace(/\/\/[^\n]*/g, "").replace(
    /\s*\n\s*/g,
    " ",
  )
})();`;
