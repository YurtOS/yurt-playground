#!/usr/bin/env bash
# May this push to main skip work the merged pull request already ran green?
#
# A pull request's CI runs again on main after the merge. When the merge
# commit has exactly the tree the pull request's run tested, that second run
# repeats a green result. This script says when that is so, for the jobs a
# workflow names (CI cost plan, item B, 2026-12-13). The owner accepted
# that a conflict between two merges landing close together may be caught
# one push later; the checks below go further and run in full whenever the
# merged head did not contain main as it stood before the push.
#
# Writes the step output `skip=true` or `skip=false`, and, when GITHUB_ENV is
# set, CI_PUSH_SKIP with the same value for the job's later steps.
#
# skip=true only when every one of these holds:
#
#   1. the event is a push to refs/heads/main that added a single commit:
#      BEFORE (github.event.before) is the pushed commit's only parent; and
#      this is the run's first attempt (re-running all jobs runs everything;
#      re-running failed jobs reuses the first attempt's verdict);
#   2. the pushed commit is the merge commit of exactly one merged pull
#      request into main, from a branch of this repository and not by
#      Dependabot: those runs get the repository secrets, so a job that
#      needs one did its work rather than skipping it as untrusted;
#   3. that pull request's head has the pushed commit's tree, and contains
#      the parent (it was up to date with main when it merged). Its
#      pull_request runs then tested this tree: their merge ref is the head
#      merged with an older main, which the head already contains. The
#      pull request never changed its base, so no run merged it elsewhere;
#   4. a pull_request run of this workflow on that head, from the pull
#      request's own branch in this repository (not a fork's copy of it, nor
#      a Dependabot branch or run), started after the pull request was
#      opened, has every job in PUSH_SKIP_JOBS green; and every such run has
#      completed, none failed, and none has one of those jobs failed or
#      still running (a cancelled run or job counts neither way). Where a
#      job reports success with nothing to do (its tier skipped every step,
#      for a Markdown-only pull request or no change in the paths it
#      watches), that counts as green: the tree then differs from the
#      parent only there, and 6 makes the parent green. A job skipped as a
#      whole never counts;
#      known limit: another open pull request from the same branch and
#      head, to another base, could supply the green run;
#   5. if PUSH_SKIP_CACHE_PATHS is set, no file the push changed matches it
#      (the inputs of a cache key only main saves, so a changed key is saved
#      by a full run), and if PUSH_SKIP_CACHE_PREFIX is set, main holds a
#      cache entry whose key starts with it (when every such entry is
#      evicted, the next push saves one again). Known limit: any entry with
#      the prefix passes, not only the current key's. A key-input change
#      whose run failed is followed by full runs (6) until one passes and
#      saves. But an evicted current entry beside an older one, or a passing
#      run whose save itself failed (rust-cache only warns), leaves main on
#      the older entry until the next key-input change: pull requests then
#      restore a partial cache, which costs time, not correctness;
#   6. main was green at the parent: the newest push run of this workflow
#      on the parent completed with success. So a red main stays red on its
#      next push, and a push whose run failed before saving a cache is
#      followed by full runs until one passes.
#
# The checks run cheapest first, not in this order.
#
# Anything else, an API error included, is skip=false: the job runs as it
# did before. The script never fails the step.
#
# Environment:
#   GH_TOKEN                token with contents, pull-requests and actions read
#   BEFORE                  github.event.before
#   PUSH_SKIP_JOBS          job names as the checks show them, one per line
#   PUSH_SKIP_CACHE_PATHS   optional extended regex over changed paths
#   PUSH_SKIP_CACHE_PREFIX  optional cache key prefix main must hold
#   CI_PUSH_SKIP_TIMEOUT    optional limit in seconds (default 120; tests)
# and the runner's GITHUB_EVENT_NAME, GITHUB_REF, GITHUB_SHA,
# GITHUB_REPOSITORY, GITHUB_WORKFLOW_REF, GITHUB_RUN_ATTEMPT, GITHUB_OUTPUT,
# GITHUB_ENV and GITHUB_STEP_SUMMARY. A caller reading the verdict from a
# file of its own should read its last line.
set -uo pipefail

out() { # out SKIP REASON
  echo "skip=$1" >> "${GITHUB_OUTPUT:-/dev/null}"
  if [[ -n "${GITHUB_ENV:-}" ]]; then echo "CI_PUSH_SKIP=$1" >> "$GITHUB_ENV"; fi
  echo "ci-push-skip: skip=$1 ($2)"
  if [[ -n "${GITHUB_STEP_SUMMARY:-}" ]]; then
    echo "Push to main: skip=\`$1\` ($2)" >> "$GITHUB_STEP_SUMMARY"
  fi
  exit 0
}
run() { out false "$1"; }

# The whole check gets two minutes: a hung API call must run the job, not
# time it out (the outer run writes skip=false if the inner one is killed).
if [[ -z "${CI_PUSH_SKIP_INNER:-}" ]]; then
  CI_PUSH_SKIP_INNER=1 timeout -k 10 "${CI_PUSH_SKIP_TIMEOUT:-120}" bash "${BASH_SOURCE[0]}" \
    || run "the check did not finish (exit $?)"
  exit 0
fi

[[ "${GITHUB_EVENT_NAME:-}" == push ]] || run "not a push"
[[ "${GITHUB_REF:-}" == refs/heads/main ]] || run "not a push to main"
# Re-running all jobs is someone asking for the work again, maybe after a red
# attempt. (Re-running failed jobs reuses this step's first-attempt verdict.)
[[ "${GITHUB_RUN_ATTEMPT:-1}" == 1 ]] || run "a rerun (attempt $GITHUB_RUN_ATTEMPT) runs everything"
repo=${GITHUB_REPOSITORY:-}
sha=${GITHUB_SHA:-}
before=${BEFORE:-}
hex='^[0-9a-f]{40}$'
[[ -n "$repo" && "$sha" =~ $hex && "$before" =~ $hex ]] || run "no repository, commit or previous head"
workflow=${GITHUB_WORKFLOW_REF:-}
workflow=${workflow%@*}
workflow=${workflow##*/}
[[ "$workflow" =~ ^[A-Za-z0-9._-]+\.ya?ml$ ]] || run "cannot tell this workflow's file"
jobs=$(printf '%s\n' "${PUSH_SKIP_JOBS:-}" | sed '/^[[:space:]]*$/d')
[[ -n "$jobs" ]] || run "PUSH_SKIP_JOBS names no job"

# 1. One commit on top of the previous head.
commit=$(gh api "repos/$repo/commits/$sha") || run "could not read commit $sha"
summary=$(jq -r '[(.parents | length), (.parents[0].sha // ""), .commit.tree.sha, (.files | length)] | @tsv' <<< "$commit") \
  || run "could not parse commit $sha"
IFS=$'\t' read -r parents parent tree nfiles <<< "$summary"
[[ "$parents" == 1 ]] || run "the commit has $parents parents"
[[ "$parent" == "$before" ]] || run "the push added more than one commit"

# 5a. No cache key input changed. The first page lists at most 300 files.
if [[ -n "${PUSH_SKIP_CACHE_PATHS:-}" ]]; then
  [[ "$nfiles" =~ ^[0-9]+$ && "$nfiles" -gt 0 && "$nfiles" -lt 300 ]] \
    || run "cannot check $nfiles changed files"
  files=$(jq -r '.files[] | .filename, (.previous_filename // empty)' <<< "$commit") \
    || run "could not list the changed files"
  hit=$(grep -E -m1 -- "$PUSH_SKIP_CACHE_PATHS" <<< "$files")
  case $? in
    0) run "$hit changed, an input of a cache main saves" ;;
    1) ;;
    *) run "could not match the changed files" ;;
  esac
fi

# 2. The one pull request this commit merged.
pr=$(gh api "repos/$repo/commits/$sha/pulls" \
  --jq "[.[] | select(.merged_at != null and .merge_commit_sha == \"$sha\" and .base.ref == \"main\"
          and .head.repo.full_name == \"$repo\" and .user.login != \"dependabot[bot]\")]
        | if length == 1 then \"\(.[0].number)\t\(.[0].head.sha)\t\(.[0].head.ref)\t\(.[0].created_at)\" else \"\" end") \
  || run "could not read the commit's pull requests"
[[ -n "$pr" ]] || run "no single merged pull request for this commit"
IFS=$'\t' read -r number head branch created <<< "$pr"
[[ "$head" =~ $hex ]] || run "pull request #$number has no head commit"
[[ "$branch" =~ ^[A-Za-z0-9._/-]+$ ]] || run "pull request #$number's branch name is unusual"
[[ "$branch" != dependabot/* ]] || run "#$number is a Dependabot branch"
[[ "$created" =~ ^[0-9T:Z-]+$ ]] || run "pull request #$number has no creation time"

# 3. Same tree, and the head was up to date with main.
head_tree=$(gh api "repos/$repo/git/commits/$head" --jq .tree.sha) \
  || run "could not read #$number's head"
[[ "$head_tree" == "$tree" ]] || run "#$number's head $head has another tree"
behind=$(gh api "repos/$repo/compare/$parent...$head" --jq .behind_by) \
  || run "could not compare #$number's head with main"
[[ "$behind" == 0 ]] || run "#$number's head was $behind commit(s) behind main"

# 3b. Never retargeted: a run from before a base change tested the head
# merged with another branch. GitHub changes the base itself, with an event of
# its own, when that branch is deleted. The REST issue events omit both, and
# `totalCount` counts every timeline item, whatever itemTypes says.
# shellcheck disable=SC2016 # GraphQL variables, not shell ones
retargets=$(gh api graphql -F number="$number" -f owner="${repo%%/*}" -f name="${repo#*/}" \
  -f query='query($owner: String!, $name: String!, $number: Int!) {
    repository(owner: $owner, name: $name) { pullRequest(number: $number) {
      timelineItems(itemTypes: [BASE_REF_CHANGED_EVENT, AUTOMATIC_BASE_CHANGE_SUCCEEDED_EVENT]) { filteredCount } } } }' \
  --jq '.data.repository.pullRequest.timelineItems.filteredCount') \
  || run "could not read #$number's timeline"
[[ "$retargets" == 0 ]] || run "#$number changed its base branch ($retargets)"

# 4. The pull request's runs of this workflow on that head: from its
# branch in this repository, started after it was opened, and not run by
# Dependabot (whose runs get no repository secrets).
runs=$(gh api "repos/$repo/actions/workflows/$workflow/runs?event=pull_request&head_sha=$head&per_page=100" \
  --jq ".workflow_runs[] | select(.head_branch == \"$branch\" and .head_repository.full_name == \"$repo\"
          and .created_at >= \"$created\" and .actor.login != \"dependabot[bot]\"
          and .triggering_actor.login != \"dependabot[bot]\")
        | \"\(.id)\t\(.status)\t\(.conclusion // \"none\")\"") \
  || run "could not list #$number's runs"
[[ -n "$runs" ]] || run "#$number has no $workflow run on $head"
# A run still going, or one that failed as a whole (some fail before any
# job starts), is doubt; a cancelled run counts neither way.
bad=$(awk -F '\t' '$2 != "completed" || ($3 != "success" && $3 != "cancelled" && $3 != "skipped") { print $1 "=" $2 "/" $3; exit }' <<< "$runs") \
  || run "could not check #$number's runs"
[[ -z "$bad" ]] || run "run $bad of #$number on $head did not pass"
ids=$(cut -f1 <<< "$runs")
results=""
for id in $ids; do
  got=$(gh api --paginate "repos/$repo/actions/runs/$id/jobs?per_page=100" \
    --jq '.jobs[] | "\(.conclusion // "none")\t\(.name)"') || run "could not read run $id's jobs"
  results+="$got"$'\n'
done
while IFS= read -r job; do
  green=$(awk -F '\t' -v j="$job" '$2 == j && $1 == "success"' <<< "$results" | wc -l)
  red=$(awk -F '\t' -v j="$job" '$2 == j && ($1 == "failure" || $1 == "timed_out" || $1 == "none")' <<< "$results" | wc -l)
  [[ "$red" -eq 0 ]] || run "'$job' failed or is still running in a run of #$number on $head"
  [[ "$green" -gt 0 ]] || run "'$job' did not pass in a run of #$number on $head"
done <<< "$jobs"

# 5b. Main still holds the cache this job would save.
if [[ -n "${PUSH_SKIP_CACHE_PREFIX:-}" ]]; then
  count=$(gh api -X GET "repos/$repo/actions/caches" -f ref=refs/heads/main \
    -f key="$PUSH_SKIP_CACHE_PREFIX" -f per_page=1 --jq .total_count) \
    || run "could not list main's caches"
  [[ "$count" =~ ^[1-9][0-9]*$ ]] || run "main holds no cache '$PUSH_SKIP_CACHE_PREFIX*'"
fi

# 6. Main was green at the parent.
state=$(gh api "repos/$repo/actions/workflows/$workflow/runs?event=push&branch=main&head_sha=$parent&per_page=100" \
  --jq '[.workflow_runs[]] | max_by(.run_number) // {} | "\(.status // "none")/\(.conclusion // "none")"') \
  || run "could not read main's run on the parent"
[[ "$state" == completed/success ]] || run "main's $workflow run on the parent is $state"

out true "#$number tested this tree green at $head (https://github.com/$repo/pull/$number)"
