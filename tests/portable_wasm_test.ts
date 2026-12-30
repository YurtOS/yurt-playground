import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  cpuFeatures,
  EVERY_BROWSER_HAS,
  featureProblem,
  HIDE_RELAXED_SIMD,
} from "../scripts/lib/portable_wasm.ts";

// The kernel's own probes (jit_feature_probes.generated.ts).
const SIMD =
  "AGFzbQEAAAABBgFgAX8BfwI0AgNlbnYGbWVtb3J5AgMBgIAEA2VudhlfX2luZGlyZWN0X2Z1bmN0aW9uX3RhYmxlAXAAAQMCAQAHEQENX19qaXRfZW50cnlfMAAACgsBCQAgAP0R/RsACw==";
const RELAXED =
  "AGFzbQEAAAABBQFgAAF/AjQCA2VudgZtZW1vcnkCAwGAgAQDZW52GV9faW5kaXJlY3RfZnVuY3Rpb25fdGFibGUBcAABAwIBAAcRAQ1fX2ppdF9lbnRyeV8wAAAKLgEsAP0MAAAAAAAAAAAAAAAAAAAAAP0MAAAAAAAAAAAAAAAAAAAAAP2AAv0bAAs=";

Deno.test("a worker with the prelude has SIMD and no relaxed SIMD", async () => {
  const run = async (prelude: string) => {
    const source = `${prelude}
      onmessage = ({ data }) => {
        postMessage(data.map((wasm) => WebAssembly.validate(wasm)));
      };`;
    const url = URL.createObjectURL(
      new Blob([source], { type: "text/javascript" }),
    );
    const worker = new Worker(url, { type: "module" });
    try {
      return await new Promise((resolve, reject) => {
        worker.onmessage = ({ data }) => resolve(data);
        worker.onerror = (event) => reject(new Error(event.message));
        worker.postMessage(
          [SIMD, RELAXED].map((text) =>
            Uint8Array.from(atob(text), (c) => c.charCodeAt(0))
          ),
        );
      });
    } finally {
      worker.terminate();
      URL.revokeObjectURL(url);
    }
  };
  assertEquals(await run(""), [true, true]);
  assertEquals(await run(HIDE_RELAXED_SIMD), [true, false]);
  assert(!HIDE_RELAXED_SIMD.includes("\n"));
});

Deno.test("a sandbox opens everywhere only with every browser's features", () => {
  const cpuinfo = (flags: string) => `processor\t: 0\nflags\t\t: ${flags}\n`;
  assertEquals(
    featureProblem(cpuFeatures(cpuinfo(EVERY_BROWSER_HAS.join(" ")))),
    undefined,
  );
  assertStringIncludes(
    featureProblem(cpuFeatures(cpuinfo("simd128 relaxed-simd")))!,
    "relaxed-simd",
  );
  assertStringIncludes(featureProblem(cpuFeatures("processor: 0"))!, "known");
  assertStringIncludes(featureProblem(cpuFeatures(cpuinfo("")))!, "known");
});
