/**
 * Go's page without Go's snapshot: when the pinned one cannot be restored
 * (the live index no longer offers its go build, a download that failed),
 * the page boots the slim image instead, which has no go. Rather than
 * leave a bare shell where the start screen promised Go, the coordinator
 * installs the go package with the guest's pkg, as the Python page
 * installs its set, and says so in the terminal: that sandbox has no warm
 * build cache, so its first build compiles the standard library. Rust's
 * page does the same with the rust package ({@link RUST_TOOL}).
 */

import type { InstalledRelease } from "./installed_list.ts";
import { rustExampleLine } from "./capture_outcome.ts";
import { RUST_TRY } from "./linux_remark.ts";

/** The fallback's install request: `goSet` (src/snapshot_pin.ts
 * goSetRequest) with what pkg already has in the sandbox, which pins the
 * set (src/packages.ts resolveSet). A command line tool installed at
 * another build than its newest, a jq 1.8.2-1 beside a 1.8.2-2 in the
 * index, is then kept as it is, not refused as an install of another
 * build. `undefined` (a session whose files cannot be read) pins nothing. */
export function goFallbackRequest<T extends object>(
  goSet: T,
  installed: readonly InstalledRelease[] | undefined,
): T & { installed: readonly InstalledRelease[] } {
  return { ...goSet, installed: installed ?? [] };
}

/** Exit 0 when `go` is on the login user's PATH. */
export const GO_PROBE_LINE = "exec /bin/sh -c 'command -v go >/dev/null'";

/** What the terminal says before the install. */
export const GO_FALLBACK_NOTE =
  "[Go's machine could not be restored, so this is a fresh one: installing go with pkg. " +
  "Its first go build compiles the standard library, about 10 minutes in a tab; later builds take seconds.]";

/** What {@link ensureGo} installs: the package, how to tell that it is
 * there, what the terminal says first, a line to run after it, and what to
 * type then. */
export type FallbackTool = {
  name: string;
  probeLine: string;
  note: string;
  after?: string;
  tryLine?: string;
};
export const GO_TOOL: FallbackTool = {
  name: "go",
  probeLine: GO_PROBE_LINE,
  note: GO_FALLBACK_NOTE,
};
export const RUST_TOOL: FallbackTool = {
  name: "rust",
  probeLine: "exec /bin/sh -c 'command -v rustc >/dev/null'",
  note:
    "[Rust's machine could not be restored, so this is a fresh one: installing rust with pkg.]",
  after: rustExampleLine(),
  tryLine: RUST_TRY,
};

/** Install go (or `tool`) unless the sandbox has it: "present" (Go's snapshot was
 * restored), "installed", or "failed" -- said in the terminal with what
 * to type instead, never thrown: the shell stays usable either way. */
export async function ensureGo(deps: {
  /** Whether go is on the PATH; undefined when that cannot be told. */
  probe(): Promise<boolean | undefined>;
  install(): Promise<void>;
  say(text: string): void;
}, tool: FallbackTool = GO_TOOL): Promise<"present" | "installed" | "failed"> {
  if (await deps.probe() !== false) return "present";
  deps.say(tool.note);
  try {
    await deps.install();
  } catch (error) {
    deps.say(
      `[installing ${tool.name} failed: ${
        error instanceof Error ? error.message : String(error)
      }; sudo pkg install ${tool.name} tries again]`,
    );
    return "failed";
  }
  deps.say(
    `[${tool.name} is installed${
      tool.tryLine === undefined ? "" : `; try ${tool.tryLine}`
    }]`,
  );
  return "installed";
}
