"""Selftest for scripts/ci-push-skip.sh (ci.yml runs it in `checks`): when a push to main may skip the work
the merged pull request already ran green on the same tree.

A fake `gh` answers the API calls from a table the test builds, and applies
`--jq` with the real jq, as gh does.
"""

import json
import os
import stat
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SCRIPT = ROOT / "scripts" / "ci-push-skip.sh"

REPO = "YurtOS/example"
SHA = "a" * 40
PARENT = "b" * 40
HEAD = "c" * 40
TREE = "d" * 40

FAKE_GH = r'''#!/usr/bin/env python3
import json, os, subprocess, sys
args = sys.argv[1:]
assert args[0] == "api", args
args = args[1:]
jq = None
fields = []
path = None
while args:
    a = args.pop(0)
    if a == "--jq":
        jq = args.pop(0)
    elif a in ("-f", "-F"):
        fields.append(args.pop(0))
    elif a == "-X":
        args.pop(0)
    elif a == "--paginate":
        pass
    else:
        path = a
if path == "graphql":
    # Keyed by the pull request number. Both ways a base changes are asked for:
    # by hand, and by GitHub when the base branch is deleted.
    query = next(f for f in fields if f.startswith("query="))
    for event in ("BASE_REF_CHANGED_EVENT", "AUTOMATIC_BASE_CHANGE_SUCCEEDED_EVENT"):
        assert event in query, event
    path = "graphql:" + next(f for f in fields if f.startswith("number="))[7:]
elif fields:
    path += "?" + "&".join(fields)
with open(os.environ["FAKE_GH_LOG"], "a") as log:
    log.write(path + "\n")
table = json.load(open(os.environ["FAKE_GH_TABLE"]))
if table.get("hang"):
    import time
    time.sleep(30)
if path not in table:
    print(f"gh: HTTP 404 for {path}", file=sys.stderr)
    sys.exit(1)
body = json.dumps(table[path])
if jq is None:
    print(body)
    sys.exit(0)
done = subprocess.run(["jq", "-r", jq], input=body, text=True, capture_output=True)
sys.stdout.write(done.stdout)
sys.stderr.write(done.stderr)
sys.exit(done.returncode)
'''


# GitHub's answers for two pull requests of this repository, 2026-12-30:
# `totalCount` counts the whole timeline, whatever `itemTypes` asks for; only
# `filteredCount` counts the base changes.
NEVER_RETARGETED = {"totalCount": 6, "filteredCount": 0}  # 607
RETARGETED = {"totalCount": 35, "filteredCount": 1}  # 546


def timeline(counts):
    return {"data": {"repository": {"pullRequest": {"timelineItems": counts}}}}


def table(
    jobs=(("build", "success"),),
    files=("src/main.rs",),
    parents=(PARENT,),
    head_tree=TREE,
    behind=0,
    pulls=None,
    runs=(1,),
    caches=1,
    parent_runs=(("completed", "success"),),
):
    if pulls is None:
        pulls = [
            {
                "number": 7,
                "merged_at": "2026-12-13T00:00:00Z",
                "created_at": "2026-12-12T00:00:00Z",
                "merge_commit_sha": SHA,
                "base": {"ref": "main"},
                "head": {"sha": HEAD, "ref": "feature", "repo": {"full_name": REPO}},
                "user": {"login": "someone"},
            }
        ]
    t = {
        f"repos/{REPO}/commits/{SHA}": {
            "parents": [{"sha": p} for p in parents],
            "commit": {"tree": {"sha": TREE}},
            "files": [{"filename": f} for f in files],
        },
        f"repos/{REPO}/commits/{SHA}/pulls": pulls,
        f"repos/{REPO}/git/commits/{HEAD}": {"tree": {"sha": head_tree}},
        f"repos/{REPO}/compare/{PARENT}...{HEAD}": {"behind_by": behind},
        f"repos/{REPO}/actions/workflows/ci.yml/runs?event=pull_request&head_sha={HEAD}&per_page=100": {
            "workflow_runs": [
                {
                    "id": r,
                    "head_branch": "feature",
                    "head_repository": {"full_name": REPO},
                    "created_at": "2026-12-12T01:00:00Z",
                    "status": "completed",
                    "conclusion": "success",
                    "actor": {"login": "someone"},
                    "triggering_actor": {"login": "someone"},
                }
                for r in runs
            ]
        },
        "graphql:7": timeline(NEVER_RETARGETED),
        f"repos/{REPO}/actions/workflows/ci.yml/runs?event=push&branch=main&head_sha={PARENT}&per_page=100": {
            "workflow_runs": [
                {"run_number": n, "status": st, "conclusion": c}
                for n, (st, c) in enumerate(parent_runs)
            ]
        },
        f"repos/{REPO}/actions/caches?ref=refs/heads/main&key=v0-rust-build-&per_page=1": {
            "total_count": caches
        },
    }
    for r in runs:
        t[f"repos/{REPO}/actions/runs/{r}/jobs?per_page=100"] = {
            "jobs": [{"name": n, "conclusion": c} for n, c in jobs]
        }
    return t


def run(api, **env):
    with tempfile.TemporaryDirectory() as temp:
        temp = Path(temp)
        gh = temp / "gh"
        gh.write_text(FAKE_GH)
        gh.chmod(gh.stat().st_mode | stat.S_IEXEC)
        (temp / "table.json").write_text(json.dumps(api))
        output = temp / "output"
        output.write_text("")
        genv = temp / "env"
        genv.write_text("")
        base = dict(os.environ)
        base.pop("GITHUB_STEP_SUMMARY", None)
        base.update(
            {
                "PATH": f"{temp}:{base['PATH']}",
                "FAKE_GH_TABLE": str(temp / "table.json"),
                "FAKE_GH_LOG": str(temp / "log"),
                "GITHUB_EVENT_NAME": "push",
                "GITHUB_REF": "refs/heads/main",
                "GITHUB_SHA": SHA,
                "GITHUB_REPOSITORY": REPO,
                "GITHUB_WORKFLOW_REF": f"{REPO}/.github/workflows/ci.yml@refs/heads/main",
                "GITHUB_OUTPUT": str(output),
                "GITHUB_ENV": str(genv),
                "BEFORE": PARENT,
                "GITHUB_RUN_ATTEMPT": "1",
                "PUSH_SKIP_JOBS": "build",
            }
        )
        for key, value in env.items():
            if value is None:
                base.pop(key, None)
            else:
                base[key] = value
        done = subprocess.run(
            ["bash", str(SCRIPT)], env=base, capture_output=True, text=True
        )
        self_out = output.read_text()
        return done.returncode, self_out, genv.read_text(), done.stdout


class PushSkip(unittest.TestCase):
    def assertSkip(self, api, want, **env):
        code, out, genv, log = run(api, **env)
        self.assertEqual(code, 0, log)
        self.assertEqual(out, f"skip={want}\n", log)
        self.assertEqual(genv, f"CI_PUSH_SKIP={want}\n", log)
        return log

    def test_a_merge_the_pull_request_tested_green_skips(self):
        log = self.assertSkip(table(), "true")
        self.assertIn("#7", log)

    def test_every_named_job_must_have_passed(self):
        jobs = (("tests (fast)", "success"), ("tests (guest)", "success"))
        self.assertSkip(
            table(jobs=jobs), "true", PUSH_SKIP_JOBS="tests (fast)\ntests (guest)\n"
        )
        self.assertSkip(
            table(jobs=jobs[:1]), "false", PUSH_SKIP_JOBS="tests (fast)\ntests (guest)"
        )

    def test_other_events_and_branches_run(self):
        self.assertSkip(table(), "false", GITHUB_EVENT_NAME="pull_request")
        self.assertSkip(table(), "false", GITHUB_EVENT_NAME="workflow_dispatch")
        self.assertSkip(table(), "false", GITHUB_REF="refs/heads/other")

    def test_a_rerun_runs(self):
        self.assertSkip(table(), "true", GITHUB_RUN_ATTEMPT="1")
        self.assertSkip(table(), "false", GITHUB_RUN_ATTEMPT="2")

    def test_a_push_of_several_commits_runs(self):
        self.assertSkip(table(), "false", BEFORE="e" * 40)
        # A new branch's push carries an all-zero previous head.
        self.assertSkip(table(), "false", BEFORE="0" * 40)

    def test_a_merge_commit_with_two_parents_runs(self):
        self.assertSkip(table(parents=(PARENT, HEAD)), "false")

    def test_a_head_with_another_tree_runs(self):
        self.assertSkip(table(head_tree="f" * 40), "false")

    def test_a_head_behind_main_runs(self):
        # Two merges close together: the second was not tested on top of the first.
        self.assertSkip(table(behind=1), "false")

    def test_no_single_merged_pull_request_runs(self):
        self.assertSkip(table(pulls=[]), "false")
        pr = table()[f"repos/{REPO}/commits/{SHA}/pulls"][0]
        self.assertSkip(table(pulls=[pr, dict(pr, number=8)]), "false")
        self.assertSkip(table(pulls=[dict(pr, merged_at=None)]), "false")
        self.assertSkip(table(pulls=[dict(pr, merge_commit_sha="e" * 40)]), "false")
        self.assertSkip(table(pulls=[dict(pr, base={"ref": "other"})]), "false")
        # A fork's or Dependabot's run has no repository secrets: a job that
        # needs one went green without doing its work.
        fork = dict(pr["head"], repo={"full_name": "someone/example"})
        self.assertSkip(table(pulls=[dict(pr, head=fork)]), "false")
        bot = {"login": "dependabot[bot]"}
        self.assertSkip(table(pulls=[dict(pr, user=bot)]), "false")

    def test_a_job_that_did_not_pass_runs(self):
        for conclusion in ("failure", "skipped", "cancelled", None, "timed_out"):
            self.assertSkip(table(jobs=(("build", conclusion),)), "false")
        self.assertSkip(table(jobs=(("lint", "success"),)), "false")
        self.assertSkip(table(runs=()), "false")

    def test_a_failure_in_any_run_on_the_head_runs(self):
        api = table(runs=(1, 2))
        api[f"repos/{REPO}/actions/runs/2/jobs?per_page=100"] = {
            "jobs": [{"name": "build", "conclusion": "failure"}]
        }
        self.assertSkip(api, "false")
        # A run still going may yet fail.
        api[f"repos/{REPO}/actions/runs/2/jobs?per_page=100"] = {
            "jobs": [{"name": "build", "conclusion": None}]
        }
        self.assertSkip(api, "false")
        # A cancelled duplicate neither counts nor blocks.
        api[f"repos/{REPO}/actions/runs/2/jobs?per_page=100"] = {
            "jobs": [{"name": "build", "conclusion": "cancelled"}]
        }
        self.assertSkip(api, "true")

    def test_only_runs_from_the_pull_requests_branch_count(self):
        api = table()
        key = f"repos/{REPO}/actions/workflows/ci.yml/runs?event=pull_request&head_sha={HEAD}&per_page=100"
        api[key]["workflow_runs"][0]["head_branch"] = "other"
        self.assertSkip(api, "false")
        # A fork's copy of the branch, at the same commit, without secrets.
        api = table()
        api[key]["workflow_runs"][0]["head_repository"] = {"full_name": "fork/example"}
        self.assertSkip(api, "false")

    def test_a_run_from_before_the_pull_request_was_opened_does_not_count(self):
        # Another pull request from the same branch, closed before this one.
        api = table()
        key = f"repos/{REPO}/actions/workflows/ci.yml/runs?event=pull_request&head_sha={HEAD}&per_page=100"
        api[key]["workflow_runs"][0]["created_at"] = "2026-12-11T00:00:00Z"
        self.assertSkip(api, "false")

    def test_a_run_not_completed_or_failed_as_a_whole_runs(self):
        key = f"repos/{REPO}/actions/workflows/ci.yml/runs?event=pull_request&head_sha={HEAD}&per_page=100"
        for status, conclusion in (
            ("queued", None),
            ("in_progress", None),
            ("completed", "failure"),
            ("completed", "startup_failure"),
            ("completed", "action_required"),
        ):
            api = table(runs=(1, 2))
            api[key]["workflow_runs"][1].update(status=status, conclusion=conclusion)
            self.assertSkip(api, "false")
        api = table(runs=(1, 2))
        api[key]["workflow_runs"][1].update(conclusion="cancelled")
        self.assertSkip(api, "true")

    def test_dependabot_runs_and_branches_do_not_count(self):
        key = f"repos/{REPO}/actions/workflows/ci.yml/runs?event=pull_request&head_sha={HEAD}&per_page=100"
        for field in ("actor", "triggering_actor"):
            api = table()
            api[key]["workflow_runs"][0][field] = {"login": "dependabot[bot]"}
            self.assertSkip(api, "false")
        pr = table()[f"repos/{REPO}/commits/{SHA}/pulls"][0]
        head = dict(pr["head"], ref="dependabot/cargo/x-1.2")
        api = table(pulls=[dict(pr, head=head)])
        api[key]["workflow_runs"][0]["head_branch"] = "dependabot/cargo/x-1.2"
        self.assertSkip(api, "false")

    def test_a_retargeted_pull_request_runs(self):
        api = table()
        api["graphql:7"] = timeline(RETARGETED)
        log = self.assertSkip(api, "false")
        self.assertIn("changed its base branch (1)", log)

    def test_a_timeline_without_the_filtered_count_runs(self):
        for counts in ({"totalCount": 0}, {"totalCount": 0, "filteredCount": None}, None):
            api = table()
            api["graphql:7"] = timeline(counts)
            self.assertSkip(api, "false")

    def test_main_must_have_been_green_at_the_parent(self):
        for runs in (
            (),
            (("completed", "failure"),),
            (("in_progress", None),),
            (("completed", "cancelled"),),
            # The newest run counts: a red rerun after a green one.
            (("completed", "success"), ("completed", "failure")),
        ):
            self.assertSkip(table(parent_runs=runs), "false")
        self.assertSkip(
            table(parent_runs=(("completed", "failure"), ("completed", "success"))), "true"
        )

    def test_a_changed_cache_input_runs(self):
        paths = r"^(Cargo\.(lock|toml)|.*/Cargo\.toml|\.github/)"
        self.assertSkip(table(), "true", PUSH_SKIP_CACHE_PATHS=paths)
        for changed in ("Cargo.lock", "crates/x/Cargo.toml", ".github/workflows/ci.yml"):
            self.assertSkip(
                table(files=("src/a.rs", changed)), "false", PUSH_SKIP_CACHE_PATHS=paths
            )
        self.assertSkip(
            table(files=tuple(f"f{i}" for i in range(300))),
            "false",
            PUSH_SKIP_CACHE_PATHS=paths,
        )
        # A commit API answer without its file list.
        self.assertSkip(table(files=()), "false", PUSH_SKIP_CACHE_PATHS=paths)
        # A pattern grep cannot read runs too.
        self.assertSkip(table(), "false", PUSH_SKIP_CACHE_PATHS="(")

    def test_main_must_still_hold_the_cache(self):
        self.assertSkip(table(), "true", PUSH_SKIP_CACHE_PREFIX="v0-rust-build-")
        self.assertSkip(table(caches=0), "false", PUSH_SKIP_CACHE_PREFIX="v0-rust-build-")

    def test_an_api_error_runs(self):
        for missing in (
            f"repos/{REPO}/commits/{SHA}",
            f"repos/{REPO}/commits/{SHA}/pulls",
            f"repos/{REPO}/git/commits/{HEAD}",
            f"repos/{REPO}/compare/{PARENT}...{HEAD}",
            f"repos/{REPO}/actions/runs/1/jobs?per_page=100",
            "graphql:7",
            f"repos/{REPO}/actions/workflows/ci.yml/runs?event=push&branch=main&head_sha={PARENT}&per_page=100",
        ):
            api = table()
            del api[missing]
            self.assertSkip(api, "false")

    def test_a_hung_api_runs(self):
        api = table()
        api["hang"] = True
        code, out, genv, log = run(api, CI_PUSH_SKIP_TIMEOUT="2")
        self.assertEqual((code, out, genv), (0, "skip=false\n", "CI_PUSH_SKIP=false\n"), log)
        self.assertIn("did not finish", log)

    def test_missing_inputs_run(self):
        self.assertSkip(table(), "false", BEFORE=None)
        self.assertSkip(table(), "false", PUSH_SKIP_JOBS="")
        self.assertSkip(table(), "false", GITHUB_WORKFLOW_REF="nonsense")


if __name__ == "__main__":
    unittest.main()
