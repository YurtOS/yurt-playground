// What a push to main may skip when the merged pull request tested its tree
// (scripts/ci-push-skip-plan.ts, scripts/ci-push-skip.sh), and the ci.yml
// wiring around it. The decision itself is tested by
// scripts/ci-push-skip-selftest.py, which `checks` runs.
import { assertEquals, assertThrows } from "@std/assert";
import {
  pullRequestScenes,
  pushSkipExclude,
  pushSkipJobs,
  scenesOf,
} from "../scripts/ci-push-skip-plan.ts";
import { SHARDS } from "../scripts/ci-shards.ts";

const workflow = () =>
  Deno.readTextFile(new URL("../.github/workflows/ci.yml", import.meta.url));

Deno.test("the plan covers the shards and the pull-request-tier scenes", () => {
  const scenes = pullRequestScenes(["a", "b", "c"], ["b"]);
  assertEquals(scenes, ["a", "c"]);
  assertEquals(pushSkipJobs(["fast"], scenes), [
    "tests (fast)",
    "acceptance (a)",
    "acceptance (c)",
  ]);
  assertEquals(pushSkipExclude(scenes), '[{"scene":"a"},{"scene":"c"}]');
  // Anything odd fails, and the workflow then runs everything.
  assertThrows(() => pullRequestScenes(["a"], []));
  assertThrows(() => pullRequestScenes(["a"], ["x"]));
  assertThrows(() => pullRequestScenes(["a"], ["a"]));
});

Deno.test("the plan reads ci.yml's matrix and keeps the merge tier", async () => {
  const text = await workflow();
  const mergeTier = text.match(/MERGE_TIER: (.+)/)?.[1].trim().split(/\s+/) ??
    [];
  const scenes = scenesOf(text);
  const pr = pullRequestScenes(scenes, mergeTier);
  assertEquals([...pr, ...mergeTier].sort(), [...scenes].sort());
  const jobs = pushSkipJobs(SHARDS, pr);
  for (const shard of SHARDS) {
    assertEquals(jobs.includes(`tests (${shard})`), true, shard);
  }
  for (const scene of mergeTier) {
    assertEquals(jobs.includes(`acceptance (${scene})`), false, scene);
  }
  // The names the jobs report under.
  assertEquals(text.includes("name: tests (${{ matrix.shard }})"), true);
  assertEquals(text.includes("name: acceptance (${{ matrix.scene }})"), true);
});

Deno.test("ci.yml wires the push skip", async () => {
  const text = await workflow();
  // One MERGE_TIER, read by both the tier step and the plan.
  assertEquals(text.match(/MERGE_TIER: /g)?.length, 1);
  for (
    const want of [
      "exclude: ${{ steps.push-skip.outputs.exclude || steps.tier.outputs.exclude }}",
      "push_skip: ${{ steps.push-skip.outputs.skip }}",
      "BEFORE: ${{ github.event.before }}",
      'GITHUB_OUTPUT="$verdict" bash scripts/ci-push-skip.sh',
      "run: python3 scripts/ci-push-skip-selftest.py",
      "needs.checks.outputs.push_skip != 'true' }}",
      "PUSH_SKIP: ${{ needs.checks.outputs.push_skip }}",
      'if [ "$PUSH_SKIP" = true ] && [ "$TESTS" = skipped ] && [ "$ACCEPTANCE" = success ]; then',
    ]
  ) {
    assertEquals(text.includes(want), true, want);
  }
  // Only `tests` skips as a job: the acceptance legs leave the merge tier.
  assertEquals(
    text.match(/needs\.checks\.outputs\.push_skip != 'true'/g)?.length,
    1,
  );
  const tests = text.slice(
    text.indexOf("\n  tests:\n"),
    text.indexOf("\n  acceptance:\n"),
  );
  assertEquals(tests.includes("push_skip != 'true'"), true);
  // The workflow token may read runs and caches.
  assertEquals(text.includes("\n  actions: read\n"), true);
});
