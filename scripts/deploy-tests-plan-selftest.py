"""Selftest for scripts/deploy-tests-plan.sh (ci.yml runs it in `checks`): when a deploy may leave out the
tests CI already passed on the same commit.

It answers the API calls with ci-push-skip-selftest.py's fake `gh`, and runs
the real ci-push-skip.sh behind the script.
"""

import importlib.util
import json
import os
import stat
import subprocess
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
SCRIPT = HERE / "deploy-tests-plan.sh"

spec = importlib.util.spec_from_file_location("skip", HERE / "ci-push-skip-selftest.py")
skip = importlib.util.module_from_spec(spec)
spec.loader.exec_module(skip)
REPO, SHA = skip.REPO, skip.SHA

SHARDS = ("tests (fast)", "tests (guest)", "tests (notebook)", "tests (python)")
MAIN_RUNS = f"repos/{REPO}/actions/workflows/ci.yml/runs?event=push&branch=main&head_sha={SHA}&per_page=100"
MAIN_JOBS = f"repos/{REPO}/actions/runs/50/jobs?per_page=100"
PASSED = tuple((name, "success") for name in SHARDS)


def shards(**changed):
    return tuple((n, changed.get(n[7:-1], "success")) for n in SHARDS)


def world(status=None, conclusion=None, main=(), pull_request=PASSED, attempt=1, **more):
    """The API as the script sees it. No `status`: main has no run yet."""
    api = skip.table(jobs=pull_request, **more)
    runs = []
    if status:
        runs = [{"id": 50, "run_number": 9, "status": status, "conclusion": conclusion, "run_attempt": attempt}]
        api[MAIN_JOBS] = {"jobs": [{"name": n, "conclusion": c} for n, c in main]}
    api[MAIN_RUNS] = {"workflow_runs": runs}
    return api


# The pull request's run proves nothing here, so only main's run can.
UNPROVEN = {"head_tree": "f" * 40}


def plan(api, **env):
    with tempfile.TemporaryDirectory() as temp:
        temp = Path(temp)
        gh = temp / "gh"
        gh.write_text(skip.FAKE_GH)
        gh.chmod(gh.stat().st_mode | stat.S_IEXEC)
        (temp / "table.json").write_text(json.dumps(api))
        output = temp / "output"
        output.write_text("")
        base = dict(os.environ)
        base.pop("GITHUB_STEP_SUMMARY", None)
        base.update(
            PATH=f"{temp}:{base['PATH']}",
            FAKE_GH_TABLE=str(temp / "table.json"),
            FAKE_GH_LOG=str(temp / "log"),
            MODE="production",
            REF=SHA,
            ALL_TESTS="false",
            GITHUB_EVENT_NAME="workflow_dispatch",
            GITHUB_REF="refs/heads/main",
            GITHUB_SHA=SHA,
            GITHUB_REPOSITORY=REPO,
            GITHUB_RUN_ATTEMPT="1",
            GITHUB_OUTPUT=str(output),
        )
        for key, value in env.items():
            if value is None:
                base.pop(key, None)
            else:
                base[key] = value
        done = subprocess.run(
            ["bash", str(SCRIPT)], env=base, capture_output=True, text=True
        )
        return done.returncode, output.read_text(), done.stdout + done.stderr


class DeployTestsPlan(unittest.TestCase):
    def assertPlan(self, api, want, **env):
        code, out, log = plan(api, **env)
        self.assertEqual((code, out), (0, f"tests={want}\n"), log)

    def test_main_green_with_every_shard_passed_is_reduced(self):
        self.assertPlan(world("completed", "success", PASSED, **UNPROVEN), "reduced")

    def test_main_finished_but_not_green_runs_all(self):
        # Whatever the pull request says.
        for conclusion in ("failure", "cancelled", "timed_out", "skipped", None):
            self.assertPlan(world("completed", conclusion, PASSED), "all")

    def test_main_green_with_a_shard_that_did_not_pass_runs_all(self):
        for result in ("failure", "cancelled", "skipped", "neutral", None):
            self.assertPlan(world("completed", "success", shards(guest=result)), "all")
        self.assertPlan(world("completed", "success", PASSED[:3]), "all")

    def test_main_green_that_skipped_the_shards_asks_the_pull_request(self):
        # GitHub lists a skipped matrix once, under its unexpanded name.
        skipped = (("tests (${{ matrix.shard }})", "skipped"),)
        self.assertPlan(world("completed", "success", skipped), "reduced")
        self.assertPlan(world("completed", "success", skipped, **UNPROVEN), "all")
        # A Markdown-only change: the pull request skipped them too.
        self.assertPlan(world("completed", "success", skipped, skipped), "all")

    def test_main_unfinished_or_missing_asks_the_pull_request(self):
        for status in ("queued", "in_progress"):
            self.assertPlan(world(status), "reduced")
            self.assertPlan(world(status, **UNPROVEN), "all")
        self.assertPlan(world(), "reduced")
        self.assertPlan(world(**UNPROVEN), "all")

    def test_main_unfinished_with_a_failed_shard_runs_all(self):
        for result in ("failure", "cancelled"):
            self.assertPlan(world("in_progress", None, shards(fast=result)), "all")
        # Passed shards of an unfinished run are not the whole suite.
        api = world("in_progress", None, shards(python=None), **UNPROVEN)
        self.assertPlan(api, "all")

    def test_main_being_rerun_runs_all(self):
        # Its first attempt's failure no longer shows.
        for attempt in (2, None):
            for status in ("queued", "in_progress"):
                api = world(status, None, shards(python=None), attempt=attempt)
                self.assertPlan(api, "all")
        # Once green, a rerun is as good as a first attempt.
        self.assertPlan(world("completed", "success", PASSED, attempt=2, **UNPROVEN), "reduced")

    def test_the_pull_request_must_have_passed_every_shard(self):
        self.assertPlan(world(pull_request=shards(notebook="failure")), "all")
        self.assertPlan(world(pull_request=PASSED[1:]), "all")

    def test_the_newest_main_run_counts(self):
        api = world("completed", "success", PASSED, **UNPROVEN)
        api[MAIN_RUNS]["workflow_runs"].append(
            {"id": 51, "run_number": 10, "status": "completed", "conclusion": "failure"}
        )
        self.assertPlan(api, "all")

    def test_previews_forced_deploys_and_reruns_run_all(self):
        green = world("completed", "success", PASSED)
        self.assertPlan(green, "reduced")
        for env in (
            {"MODE": "preview"},
            {"MODE": None},
            {"ALL_TESTS": "true"},
            {"ALL_TESTS": None},
            {"GITHUB_RUN_ATTEMPT": "2"},
            {"GITHUB_RUN_ATTEMPT": None},
            {"GITHUB_REF": "refs/heads/other"},
            {"REF": "e" * 40},
            {"REF": None},
            {"GITHUB_SHA": "main"},
        ):
            with self.subTest(env):
                self.assertPlan(green, "all", **env)

    def test_an_api_error_runs_all(self):
        green = world("completed", "success", PASSED)
        for missing in (MAIN_RUNS, MAIN_JOBS):
            api = {k: v for k, v in green.items() if k != missing}
            self.assertPlan(api, "all")
        for broken in ({}, {"workflow_runs": None}, []):
            self.assertPlan(dict(green, **{MAIN_RUNS: broken}), "all")
        for missing in (f"repos/{REPO}/commits/{SHA}", "graphql:7"):
            api = {k: v for k, v in world().items() if k != missing}
            self.assertPlan(api, "all")
        self.assertPlan(world(parents=(skip.PARENT, skip.HEAD)), "all")


if __name__ == "__main__":
    unittest.main()
