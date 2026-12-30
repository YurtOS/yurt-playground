import { assertEquals, assertStringIncludes } from "@std/assert";
import {
  ensureGo,
  GO_FALLBACK_NOTE,
  goFallbackRequest,
  RUST_TOOL,
} from "../src/go_fallback.ts";

function fake(
  { has, installFails = false }: {
    has: boolean | undefined;
    installFails?: boolean;
  },
) {
  const said: string[] = [];
  let installs = 0;
  return {
    said,
    installs: () => installs,
    deps: {
      probe: () => Promise.resolve(has),
      install: () => {
        installs++;
        return installFails
          ? Promise.reject(new Error("pkg exited 1"))
          : Promise.resolve();
      },
      say: (text: string) => said.push(text),
    },
  };
}

Deno.test("a restored Go snapshot, which has go, installs nothing and says nothing", async () => {
  const run = fake({ has: true });
  assertEquals(await ensureGo(run.deps), "present");
  assertEquals([run.installs(), run.said], [0, []]);
  // A probe that cannot tell is no reason to install over the sandbox.
  const unsure = fake({ has: undefined });
  assertEquals(await ensureGo(unsure.deps), "present");
  assertEquals(unsure.installs(), 0);
});

Deno.test("a fallback boot without go installs it with pkg, saying the first build is slow", async () => {
  const run = fake({ has: false });
  assertEquals(await ensureGo(run.deps), "installed");
  assertEquals(run.installs(), 1);
  assertEquals(run.said[0], GO_FALLBACK_NOTE);
  assertStringIncludes(
    run.said[0],
    "first go build compiles the standard library",
  );
  assertEquals(run.said[1], "[go is installed]");
});

Deno.test("a failed go install is said, with what to type, and does not throw", async () => {
  const run = fake({ has: false, installFails: true });
  assertEquals(await ensureGo(run.deps), "failed");
  assertStringIncludes(run.said[1], "pkg exited 1");
  assertStringIncludes(run.said[1], "sudo pkg install go");
});

Deno.test("the fallback's install is pinned by what pkg already has in the sandbox", () => {
  const goSet = { label: "Go", set: ["go", "jq"], image: "ab" };
  const jq = { name: "jq", version: "1.8.1", build: "1" };
  assertEquals(goFallbackRequest(goSet, [jq]), { ...goSet, installed: [jq] });
  // A session whose files cannot be read pins nothing.
  assertEquals(goFallbackRequest(goSet, undefined), {
    ...goSet,
    installed: [],
  });
});

Deno.test("Rust's page without its snapshot installs rust and says what to type", async () => {
  const run = fake({ has: false });
  assertEquals(await ensureGo(run.deps, RUST_TOOL), "installed");
  assertEquals(run.installs(), 1);
  assertStringIncludes(run.said[0], "installing rust with pkg");
  assertEquals(
    run.said[1],
    "[rust is installed; try rustc main.rs && ./main]",
  );
  assertStringIncludes(RUST_TOOL.probeLine, "command -v rustc");
  assertStringIncludes(RUST_TOOL.after!, "/home/user/main.rs");

  const failed = fake({ has: false, installFails: true });
  assertEquals(await ensureGo(failed.deps, RUST_TOOL), "failed");
  assertStringIncludes(failed.said[1], "sudo pkg install rust tries again");
});
