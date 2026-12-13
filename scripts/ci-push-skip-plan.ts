// On a push to main, which of ci.yml's jobs may the merged pull request's
// green run stand in for? scripts/ci-push-skip.sh decides whether it may;
// this says what it covers: every test shard and every acceptance scene
// outside the merge tier, the pull request tier. The merge tier (MERGE_TIER)
// still runs on the push: no pull request without `ci:full` ran it.
//
// Usage: MERGE_TIER="a b" deno run --allow-read --allow-env \
//          scripts/ci-push-skip-plan.ts jobs|exclude
//
//   jobs     the job names, one per line, as the checks list shows them
//   exclude  the acceptance matrix's `exclude` that leaves the merge tier
//
// Fails on a MERGE_TIER that is empty or names a scene the matrix lacks, or
// on a matrix with no scene outside it: the caller then runs everything.
import { REPO_ROOT, SHARDS } from "./ci-shards.ts";

/** The acceptance matrix's scenes, read the way layout_test.ts reads them. */
export function scenesOf(workflow: string): string[] {
  return workflow.match(/scene: \[([^\]]+)\]/)?.[1]
    .split(",").map((s) => s.trim()).filter((s) => s !== "") ?? [];
}

/** The scenes a pull request runs: all but the merge tier. */
export function pullRequestScenes(
  scenes: string[],
  mergeTier: string[],
): string[] {
  if (mergeTier.length === 0) throw new Error("MERGE_TIER is empty");
  const unknown = mergeTier.filter((s) => !scenes.includes(s));
  if (unknown.length > 0) {
    throw new Error(`MERGE_TIER names scenes the matrix lacks: ${unknown}`);
  }
  const rest = scenes.filter((s) => !mergeTier.includes(s));
  if (rest.length === 0) throw new Error("no scene outside the merge tier");
  return rest;
}

/** The jobs a push may skip, under the names the checks list shows. */
export function pushSkipJobs(shards: string[], scenes: string[]): string[] {
  return [
    ...shards.map((s) => `tests (${s})`),
    ...scenes.map((s) => `acceptance (${s})`),
  ];
}

/** The acceptance matrix's `exclude` for those scenes. */
export function pushSkipExclude(scenes: string[]): string {
  return JSON.stringify(scenes.map((scene) => ({ scene })));
}

if (import.meta.main) {
  const mode = Deno.args[0];
  if (mode !== "jobs" && mode !== "exclude") {
    console.error("usage: ci-push-skip-plan.ts jobs|exclude");
    Deno.exit(2);
  }
  const workflow = await Deno.readTextFile(
    `${REPO_ROOT}/.github/workflows/ci.yml`,
  );
  const mergeTier = (Deno.env.get("MERGE_TIER") ?? "").trim().split(/\s+/)
    .filter((s) => s !== "");
  const scenes = pullRequestScenes(scenesOf(workflow), mergeTier);
  console.log(
    mode === "jobs"
      ? pushSkipJobs(SHARDS, scenes).join("\n")
      : pushSkipExclude(scenes),
  );
}
