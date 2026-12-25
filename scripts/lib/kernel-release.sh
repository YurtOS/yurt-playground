# shellcheck shell=bash
# shellcheck disable=SC2154  # $state: release-playground.sh's state file
# The immutable kernel-v* release input for yurt-sandbox's workflow.
#
# yurtos-kernel's release-kernel.yml is dispatch-only: pushing a kernel-v* tag
# releases nothing. The train reuses a kernel-v* release that already names
# its kernel commit, and otherwise cuts one itself: it dispatches
# release-kernel.yml from main with publish=true, the next kernel-v<X.Y.Z>
# tag and the commit (any commit on yurtos-kernel main; the workflow builds,
# verifies and tags that commit).
#
# These functions run inside $(...), where `set -e` does not apply: every
# call in them that can die, and every state write, ends in `|| exit 1`, so a
# die inside one stops the train instead of returning an empty value.

# The newest release tag (kernel-v<X.Y.Z>, the only shape release-kernel.yml
# takes) that names SHA in DIR's checkout and on its remote, or nothing.
existing_kernel_release() {
  local dir=$1 sha=$2 tag local_sha refs remote_sha
  git -C "$dir" rev-parse --git-dir >/dev/null 2>&1 \
    || die "no checkout at $dir to resolve a kernel-v* tag from; pass --kernel-sha with a checkout present, or set YURT_KERNEL_ROOT"
  # --force: a tag moved on the remote replaces the checkout's copy.
  git -C "$dir" fetch -q --force origin --tags \
    || die "could not fetch kernel-v* tags from $dir"

  local matches=()
  local tags
  tags=$(git -C "$dir" for-each-ref --format='%(refname:short)' "refs/tags/kernel-v*") \
    || die "could not list kernel-v* tags in $dir"
  while IFS= read -r tag; do
    [[ "$tag" =~ ^kernel-v[0-9]+\.[0-9]+\.[0-9]+$ ]] || continue
    local_sha=$(git -C "$dir" rev-parse "$tag^{commit}") || continue
    [ "$local_sha" = "$sha" ] || continue

    refs=$(git -C "$dir" ls-remote origin "refs/tags/$tag" "refs/tags/$tag^{}") \
      || die "could not verify remote target for $tag"
    remote_sha=$(printf '%s\n' "$refs" | awk '
      $2 ~ /\^\{\}$/ { peeled = $1 }
      $2 !~ /\^\{\}$/ { direct = $1 }
      END { print peeled ? peeled : direct }
    ')
    [ "$remote_sha" = "$sha" ] && matches+=("$tag")
  done <<< "$tags"

  [ "${#matches[@]}" -gt 0 ] || return 0
  printf '%s\n' "${matches[@]}" | sort -V | tail -1
}

# The next release tag: the newest kernel-v<X.Y.Z> in DIR's checkout (fetched
# by existing_kernel_release) with its last number + 1.
next_kernel_tag() {
  local dir=$1 newest
  newest=$(git -C "$dir" for-each-ref --format='%(refname:short)' "refs/tags/kernel-v*" \
    | { grep -E '^kernel-v[0-9]+\.[0-9]+\.[0-9]+$' || true; } | sort -V | tail -1) \
    || die "could not list the kernel-v* tags in $dir"
  [ -n "$newest" ] || die "no kernel-v<X.Y.Z> tag in $dir to number the next kernel release from"
  newest=${newest#kernel-v}
  printf 'kernel-v%s.%s\n' "${newest%.*}" "$((10#${newest##*.} + 1))"
}

# The commit yurtos-kernel's TAG names, or nothing when there is no such tag
# (only a 404 says so); any other failure stops the train.
remote_kernel_tag_commit() {
  local tag=$1 lookup
  if lookup=$(gh api "repos/YurtOS/yurtos-kernel/git/ref/tags/$tag" 2>&1); then
    gh api "repos/YurtOS/yurtos-kernel/commits/refs/tags/$tag" --jq .sha \
      || die "could not read the commit of yurtos-kernel's $tag; $(resume_command)"
  elif [[ "$lookup" != *"(HTTP 404)"* ]]; then
    die "could not look up yurtos-kernel's tag $tag ($lookup); $(resume_command)"
  fi
}

# The kernel-v* release of SHA, published: the one that already names SHA, or
# one this train cuts. The tag and the dispatch's correlation id are recorded
# in the state (step kernel_release) before the dispatch, so a --resume
# follows the run it started and never cuts a second release; a run that
# ended without success, or that a --resume does not find, is forgotten, and
# the next --resume dispatches again. A tag from the state, or numbered
# afresh, is used only while it is free or names SHA: one taken by another
# commit meanwhile is dropped and the release numbered again.
kernel_release_for() {
  local dir=$1 sha=$2 tag cid tagged release err dispatched=0
  [[ "${YURT_KERNEL_RELEASE_TIMEOUT_SECS:-1800}" =~ ^[0-9]+$ ]] \
    || die "YURT_KERNEL_RELEASE_TIMEOUT_SECS must be a whole number of seconds; set it so, then $(resume_command)"
  tag=$(step_get kernel_release tag) || exit 1
  if [ -n "$tag" ]; then
    tagged=$(remote_kernel_tag_commit "$tag") || exit 1
    if [ -n "$tagged" ] && [ "$tagged" != "$sha" ]; then
      say "yurtos-kernel's $tag now names $tagged, not $sha: numbering the release again"
      step_set kernel_release tag null || exit 1
      step_set kernel_release correlation_id null || exit 1
      tag=""
    fi
  fi
  if [ -z "$tag" ]; then
    tag=$(existing_kernel_release "$dir" "$sha") || exit 1
    if [ -z "$tag" ]; then
      tag=$(next_kernel_tag "$dir") || exit 1
      tagged=$(remote_kernel_tag_commit "$tag") || exit 1
      [ -z "$tagged" ] || [ "$tagged" = "$sha" ] \
        || die "the next kernel release tag, $tag, already names $tagged on yurtos-kernel; fetch its tags into $dir, then $(resume_command)"
    fi
    step_set kernel_release tag "\"$tag\"" || exit 1
  fi
  cid=$(step_get kernel_release correlation_id) || exit 1
  if [ -z "$cid" ]; then
    # A published release answers; a missing one (and a draft) is a 404.
    err=$(mktemp)
    if release=$(gh api "repos/YurtOS/yurtos-kernel/releases/tags/$tag" --jq .tag_name 2>"$err"); then
      rm -f "$err"
      printf '%s\n' "$tag"
      return
    fi
    release=$(cat "$err"); rm -f "$err"
    [[ "$release" == *"(HTTP 404)"* ]] \
      || die "could not look up yurtos-kernel's $tag release ($release); $(resume_command)"
    cid="kernel-$(date -u +%Y%m%dT%H%M%SZ)-$RANDOM$RANDOM"
    step_set kernel_release correlation_id "\"$cid\"" || exit 1
    say "dispatch YurtOS/yurtos-kernel release-kernel.yml publish=true tag=$tag sha=$sha ($cid)"
    # stdout is this function's answer, the tag: gh prints the run's URL there.
    gh workflow run release-kernel.yml --repo YurtOS/yurtos-kernel --ref main \
      -f publish=true -f "tag=$tag" -f "sha=$sha" -f "correlation_id=$cid" >&2 \
      || die "the release-kernel.yml dispatch for $tag failed and may not have happened; $(resume_command) looks for its run ($cid) and, when none appears, clears it from $state; the next --resume dispatches again"
    dispatched=1
  fi
  wait_for_kernel_release "$tag" "$cid" "$dispatched" >&2 || exit 1
  printf '%s\n' "$tag"
}

# Wait for yurtos-kernel's release of TAG: release-kernel.yml takes minutes to
# publish it, and yurt-sandbox's release-kernel-wasm.yml fails on a tag with
# no release yet (#326). CID names the train's dispatch (empty when the
# release already existed). Stops when that run ends without success, and
# after YURT_KERNEL_RELEASE_TIMEOUT_SECS (30 minutes) otherwise. A dispatch
# whose run has not appeared after YURT_KERNEL_RUN_APPEAR_SECS (2 minutes)
# may only be late: DISPATCHED=1, the call that sent it, keeps its id. A
# --resume waits as long again; with no run in that time it clears the id, and
# the next --resume dispatches again. A failed look (a 5xx, no answer) is only
# a look: each new state, errors included, is printed as it changes, and the
# stop names the last one.
wait_for_kernel_release() {
  local tag=$1 cid=$2 dispatched=$3 timeout=${YURT_KERNEL_RELEASE_TIMEOUT_SECS:-1800}
  local appear=${YURT_KERNEL_RUN_APPEAR_SECS:-120}
  local start=$SECONDS release run look shown="" err succeeded=0 seen=0
  [[ "$appear" =~ ^[0-9]+$ ]] \
    || die "YURT_KERNEL_RUN_APPEAR_SECS must be a whole number of seconds; set it so, then $(resume_command)"
  # gh's stderr, apart from its output: a 404 prints the error's JSON body
  # on stdout, and a debug or warning line can come with any answer.
  err=$(mktemp)
  while :; do
    # The check yurt-sandbox's workflow makes; a tag with no published
    # release (or only a draft) is a 404.
    if gh api "repos/YurtOS/yurtos-kernel/releases/tags/$tag" --jq .tag_name >/dev/null 2>"$err"; then
      rm -f "$err"
      return
    else
      release=$(cat "$err")
    fi
    # The train's dispatch, by the correlation id in its run name.
    run=""
    if [ -n "$cid" ]; then
      run=$(gh run list --repo YurtOS/yurtos-kernel --workflow release-kernel.yml --event workflow_dispatch --limit 20 \
        --json displayTitle,status,conclusion,url \
        --jq "first(.[] | select(.displayTitle | contains(\"$cid\")) | \"\(.status) \(.conclusion // \"\" | if . == \"\" then \"-\" else . end) \(.url)\") // empty" 2>"$err") \
        || run="lookup failed: $(cat "$err")"
    fi
    case $run in "" | "lookup failed: "*) ;; *) seen=1 ;; esac
    case $run in
      "completed success "*)
        # The run publishes the release before it ends: a release still
        # missing a look later was deleted (or made a draft) since.
        succeeded=$((succeeded + 1))
        if [ "$succeeded" -ge 2 ]; then
          step_set kernel_release correlation_id null || exit 1
          die "yurtos-kernel release-kernel.yml for $tag succeeded (${run##* }) but $tag has no published release (deleted or a draft?): its id is cleared from $state (.steps.kernel_release.correlation_id), and $(resume_command) dispatches again"
        fi ;;
      "completed "*)
        run=${run#completed }
        step_set kernel_release correlation_id null || exit 1
        die "yurtos-kernel release-kernel.yml for $tag ended ${run%% *} (${run#* }), so it has no release; fix it, then $(resume_command) (it dispatches again)" ;;
    esac
    if [ -n "$cid" ] && [ -z "$run" ] && [ "$seen" = 0 ] && [ $((SECONDS - start)) -ge "$appear" ]; then
      [ "$dispatched" = 0 ] ||
        die "the release-kernel.yml dispatch $cid for $tag shows no run after ${appear}s; it may still start: $(resume_command) looks for it again and, when none appears, clears it from $state; the next --resume dispatches again"
      step_set kernel_release correlation_id null || exit 1
      die "the release-kernel.yml dispatch $cid for $tag: no matching run was found in ${appear}s, so its id is cleared from $state (.steps.kernel_release.correlation_id), and $(resume_command) dispatches again"
    fi
    look="release: $release; release-kernel.yml: ${run:-no run listed}"
    [ $((SECONDS - start)) -lt "$timeout" ] \
      || die "yurtos-kernel's release of $tag is not published after ${timeout}s ($look); once it is, $(resume_command)"
    [ "$look" = "$shown" ] || say "waiting for yurtos-kernel's release of $tag ($look)"
    shown=$look
    sleep "${YURT_RELEASE_POLL_SECS:-5}"
  done
}
