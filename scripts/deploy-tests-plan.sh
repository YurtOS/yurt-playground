#!/usr/bin/env bash
# Must this deploy run the whole test suite, or did CI already pass it on the
# commit being deployed? (.github/workflows/deploy-pages.yml, job `target`.)
#
# Writes the step output `tests=all` or `tests=reduced`. Reduced runs only
# the tests that read files no CI job installs (DEPLOY_TESTS in
# scripts/ci-shards.ts). This decides what stands between a commit and the
# live site, so everything not listed here, an API error included, is `all`,
# and the script never fails the step:
#
#   - only a first attempt at a production deploy of GITHUB_SHA, dispatched
#     from main without `all_tests`, can be reduced;
#   - main's newest ci.yml run on the commit finished green and every test
#     shard in it passed: reduced;
#   - that run finished otherwise, one of its shards already failed or was
#     cancelled, or it is being rerun: all;
#   - that run is unfinished (a deploy usually starts seconds after the
#     merge), missing, or green without having run the shards (it skipped
#     them, for a tree its pull request tested or a Markdown-only change):
#     it proves nothing itself, so scripts/ci-push-skip.sh is asked whether
#     the merged pull request passed every shard on this very tree. Only its
#     skip=true is reduced.
#
# Environment: GH_TOKEN (contents, pull-requests and actions read), MODE and
# REF (scripts/deploy-target.sh's), ALL_TESTS (the dispatch input), and the
# runner's GITHUB_REF, GITHUB_SHA, GITHUB_REPOSITORY, GITHUB_RUN_ATTEMPT,
# GITHUB_OUTPUT and GITHUB_STEP_SUMMARY.
set -uo pipefail

# ci.yml's names for the shards; layout_test.ts holds them to SHARDS.
shards='tests (fast)
tests (guest)
tests (notebook)
tests (python)'

out() { # out TESTS REASON
  echo "tests=$1" >> "${GITHUB_OUTPUT:-/dev/null}"
  echo "deploy-tests-plan: tests=$1 ($2)"
  if [[ -n "${GITHUB_STEP_SUMMARY:-}" ]]; then
    echo "Tests before this deploy: \`$1\` ($2)" >> "$GITHUB_STEP_SUMMARY"
  fi
  exit 0
}
all() { out all "$1"; }
# A hung call must not hold the deploy; a killed one is an error, so `all`.
api() { timeout -k 5 30 gh api "$@"; }

[[ "${MODE:-}" == production ]] || all "not a production deploy"
[[ "${ALL_TESTS:-}" == false ]] || all "asked for with all_tests"
[[ "${GITHUB_RUN_ATTEMPT:-}" == 1 ]] || all "a rerun runs everything"
[[ "${GITHUB_REF:-}" == refs/heads/main ]] || all "not dispatched from main"
repo=${GITHUB_REPOSITORY:-}
sha=${GITHUB_SHA:-}
[[ -n "$repo" && "$sha" =~ ^[0-9a-f]{40}$ ]] || all "no repository or commit"
[[ "${REF:-}" == "$sha" ]] || all "the deployed commit is not the dispatched one"

run=$(api "repos/$repo/actions/workflows/ci.yml/runs?event=push&branch=main&head_sha=$sha&per_page=100" \
  --jq 'if (.workflow_runs | type) != "array" then error("no run list")
        elif .workflow_runs == [] then "none"
        else .workflow_runs | max_by(.run_number) | "\(.id) \(.status) \(.conclusion) \(.run_attempt)" end') \
  || all "could not read main's CI run"
if [[ "$run" != none ]]; then
  read -r id status conclusion attempt <<< "$run"
  [[ "$id" =~ ^[0-9]+$ ]] || all "could not parse main's CI run"
  if [[ "$status" == completed && "$conclusion" != success ]]; then
    all "main's CI run $id is $conclusion"
  fi
  # A rerun hides the result it replaces, which is why someone reran it.
  if [[ "$status" != completed && "$attempt" != 1 ]]; then
    all "main's CI run $id is being rerun"
  fi
  jobs=$(api --paginate "repos/$repo/actions/runs/$id/jobs?per_page=100" \
    --jq '.jobs[] | "\(.conclusion)\t\(.name)"') || all "could not read run $id's jobs"
  passed=0 ran=0 total=0
  while IFS= read -r shard; do
    total=$((total + 1))
    # Every conclusion the run gives this shard, one word a line.
    got=$(awk -F '\t' -v j="$shard" '$2 == j { print $1 }' <<< "$jobs" | sort -u) \
      || all "could not check run $id's jobs"
    case "$got" in
      success) passed=$((passed + 1)) ran=$((ran + 1)) ;;
      "" | skipped) ;;
      null) # Not finished, which only an unfinished run may say.
        [[ "$status" != completed ]] || all "'$shard' has no result in main's CI run $id"
        ran=$((ran + 1))
        ;;
      *) all "'$shard' is ${got//$'\n'/, } in main's CI run $id" ;;
    esac
  done <<< "$shards"
  if [[ "$status" == completed ]]; then
    [[ "$passed" != "$total" ]] || out reduced "main's CI run $id passed every test shard"
    [[ "$ran" == 0 ]] || all "main's CI run $id passed only $passed of $total test shards"
  fi
fi

# Main's run proves nothing yet: did the merged pull request's?
parent=$(api "repos/$repo/commits/$sha" --jq '.parents | if length == 1 then .[0].sha else "" end') \
  || all "could not read the commit's parent"
[[ -n "$parent" ]] || all "the commit has not exactly one parent"
verdict=$(mktemp) || all "no temporary file"
trap 'rm -f "$verdict"' EXIT
env -u GITHUB_ENV -u GITHUB_STEP_SUMMARY -u PUSH_SKIP_CACHE_PATHS -u PUSH_SKIP_CACHE_PREFIX \
  GITHUB_EVENT_NAME=push BEFORE="$parent" PUSH_SKIP_JOBS="$shards" GITHUB_OUTPUT="$verdict" \
  GITHUB_WORKFLOW_REF="$repo/.github/workflows/ci.yml@refs/heads/main" \
  bash "$(dirname "${BASH_SOURCE[0]}")/ci-push-skip.sh" || all "ci-push-skip.sh failed"
[[ "$(cat "$verdict")" == skip=true ]] \
  || all "neither main's CI nor the merged pull request's is known to have passed on this tree"
out reduced "the merged pull request passed every test shard on this tree"
