# shellcheck shell=bash
# SDK drift: what the guest SDK a kernel rev pins (toolchain/sdk.lock,
# toolchain/yurt-rust.lock) lacks or disagrees with. Used by
# release-playground.sh twice: as rows of --check, and when a train starts
# (a DRIFT row stops it unless --accept-sdk-drift gives a reason; a WARN row
# is printed and stops nothing).
#
# The production train of 2026-12-07 failed on a `pkg update` Bus error: a
# libc bug yurt-musl fixed on Oct 9 (d6e9935), while the kernel still pinned
# guest SDK 0.0.44, which predates the fix. Newer SDKs carried it; nobody
# moved the pin. These rows show such gaps before anything is built.
#
# sdk_drift_rows KERNEL_SHA prints its findings through two functions the
# caller defines:
#   row STATUS NAME PINNED CURRENT NOTE   STATUS: ok, drift, warn, info or
#                                         unknown
#   detail TEXT                           one indented line under the row
# Every read is a `gh api` call; a read that fails gives an `unknown` row,
# which the train treats like DRIFT (it fails closed).
#
# Each DRIFT or unknown row also adds what clears it to the array
# sdk_drift_remedies (one line per kind, in the order first seen), which the
# caller prints: a lock bump clears a newer release and its fixes, not a
# syscall id conflict.
sdk_drift_remedies=()

sdk_drift_kernel_repo=YurtOS/yurtos-kernel
sdk_drift_toolchain_repo=YurtOS/yurt-toolchain
sdk_drift_musl_repo=YurtOS/yurt-musl
sdk_drift_rust_repo=YurtOS/yurt-rust
# A change the pin lacks: every commit but a merge and one whose subject is
# conventional housekeeping (docs, test(s), ci, chore, style, refactor, with
# or without a scope). Plain subjects count: d6e9935, the libc fix behind
# the 2026-12-07 Bus error, was "Bypass signal draining during stack
# teardown", with no `fix:` prefix.
# Matched case-insensitively.
sdk_drift_skip_re='^[0-9a-f]+ (docs|tests?|ci|chore|style|refactor)(\([^)]*\))?!?:'

# sdk_drift_row STATUS NAME ...: the caller's row, and the remedy of a DRIFT
# or unknown row.
sdk_drift_row() {
  local remedy=""
  case $1:$2 in
    drift:"newer sdk"|drift:"released fixes")
      remedy="newer sdk / released fixes: bump toolchain/sdk.lock in yurtos-kernel to a newer guest-sdk release (unless an open issue blocks it)" ;;
    drift:"syscall ids")
      remedy="syscall ids: fix the SDK's generated guest-sdk/include/generated/yurt_syscall_ids.h (yurt-toolchain) or the kernel's abi/contract/yurt_syscall_ids.rs; a lock bump clears it only if the new SDK's header no longer conflicts" ;;
    drift:*)
      remedy="$2: see the row" ;;
    unknown:*)
      remedy="? rows: an input could not be read (gh auth, the network, a missing tag, release or file); nothing was decided, so the train fails closed" ;;
  esac
  if [ -n "$remedy" ]; then
    local have
    for have in ${sdk_drift_remedies[@]+"${sdk_drift_remedies[@]}"}; do [ "$have" != "$remedy" ] || { remedy=""; break; }; done
    [ -z "$remedy" ] || sdk_drift_remedies+=("$remedy")
  fi
  row "$@"
}

# sdk_drift_raw REPO PATH REF: the file's contents at REF.
sdk_drift_raw() {
  gh api -H 'Accept: application/vnd.github.raw+json' "repos/$1/contents/$2?ref=$3"
}

# sdk_drift_compare REPO BASE HEAD: what HEAD has that BASE lacks. Prints
# `#<ahead_by>` first, then one `<sha7> <parents> <subject>` line per commit
# (<parents> is the parent count: 2 or more is a merge), every
# page of them (a compare lists 100 a page; past 250 only pagination
# reaches the rest).
sdk_drift_compare() {
  local out ahead
  out=$(gh api "repos/$1/compare/$2...$3?per_page=100" --paginate \
    --jq '"#\(.ahead_by)", (.commits[] | "\(.sha[0:7]) \(.parents | length) \(.commit.message | split("\n")[0])")') || return 1
  ahead=$(grep -m1 '^#[0-9][0-9]*$' <<< "$out") || return 1
  echo "$ahead"
  grep -v '^#' <<< "$out" || true
}

# sdk_drift_changes STATUS NAME REPO BASE HEAD PINNED_LABEL HEAD_LABEL WHAT: a
# row for the changes HEAD has that BASE lacks (merges and housekeeping left
# out), of STATUS (drift or warn) when there is any.
sdk_drift_changes() {
  local status=$1; shift
  local name=$1 repo=$2 base=$3 head=$4 pinned=$5 current=$6 what=$7
  local out ahead changes n line
  if [ -z "$base" ] || ! out=$(sdk_drift_compare "$repo" "$base" "$head"); then
    sdk_drift_row unknown "$name" "$pinned" "$current" "cannot compare $repo ${base:-(unknown)}...$head"
    return
  fi
  ahead=${out%%$'\n'*}; ahead=${ahead#\#}
  # Drop merges (2+ parents), then the parent count, then housekeeping.
  changes=$(grep -E '^[0-9a-f]+ 1 ' <<< "$out" | sed -E 's/^([0-9a-f]+) 1 /\1 /' \
    | grep -Eiv "$sdk_drift_skip_re" || true)
  n=$(grep -c . <<< "$changes" || true)
  if [ "$n" -gt 0 ]; then
    sdk_drift_row "$status" "$name" "$pinned" "$current" "$n change(s) of $ahead $what"
    while IFS= read -r line; do detail "$repo $line"; done <<< "$changes"
  else
    sdk_drift_row ok "$name" "$pinned" "$current" "0 change(s) of $ahead $what (merges and docs/test/ci/chore/style/refactor only)"
  fi
}

# sdk_drift_syscall_ids FILE KIND: `<hex id> <NAME>` per syscall, the id in
# lower case without leading zeros, the name in upper case.
#   sdk:    #define YURT_SYS_<name> 0x...U
#   kernel: pub const SYS_<NAME>: i32 = 0x...;
sdk_drift_syscall_ids() {
  case $2 in
    sdk) sed -n 's/^#define YURT_SYS_\([A-Za-z0-9_]*\)[[:space:]][[:space:]]*0x\([0-9A-Fa-f]*\)[uU]*[[:space:]]*$/\2 \1/p' "$1" ;;
    kernel) sed -n 's/^pub const SYS_\([A-Za-z0-9_]*\): i32 = 0x\([0-9A-Fa-f]*\);.*/\2 \1/p' "$1" ;;
  esac | awk '{ id = tolower($1); sub(/^0+/, "", id); print id, toupper($2) }' | sort -u
}

sdk_drift_rows() {
  local kernel_sha=$1 k7=${1:0:12} n title line
  local sdk rust_tag tc_sha musl_sha rust_sha
  sdk_drift_remedies=()
  sdk=$(sdk_drift_raw "$sdk_drift_kernel_repo" toolchain/sdk.lock "$kernel_sha" 2>/dev/null \
    | sed -n 's/^guest_sdk_release = "\(.*\)"/\1/p' | head -1) || sdk=""
  if [ -z "$sdk" ]; then
    sdk_drift_row unknown "sdk drift" "-" "$k7" "cannot read guest_sdk_release from yurtos-kernel toolchain/sdk.lock at $kernel_sha"
    return
  fi
  rust_tag=$(sdk_drift_raw "$sdk_drift_kernel_repo" toolchain/yurt-rust.lock "$kernel_sha" 2>/dev/null \
    | sed -n 's/^rust_release = "\(.*\)"/\1/p' | head -1) || rust_tag=""
  tc_sha=$(gh api "repos/$sdk_drift_toolchain_repo/commits/$sdk" --jq .sha 2>/dev/null) || tc_sha=""
  musl_sha=""
  [ -z "$tc_sha" ] || musl_sha=$(gh api "repos/$sdk_drift_toolchain_repo/contents/guest-sdk/toolchain/musl?ref=$tc_sha" --jq .sha 2>/dev/null) || musl_sha=""
  rust_sha=""
  [ -z "$rust_tag" ] || rust_sha=$(gh api "repos/$sdk_drift_rust_repo/commits/$rust_tag" --jq .sha 2>/dev/null) || rust_sha=""

  # 1. Changes on each SDK input's main that the pinned release lacks: WARN,
  # not DRIFT. Unreleased work is not yet something a lock bump can take, and
  # a main that moves would otherwise stop every train.
  sdk_drift_changes warn "unreleased toolchain" "$sdk_drift_toolchain_repo" "$tc_sha" main "$sdk" "yurt-toolchain main" \
    "on yurt-toolchain main are not in $sdk"
  sdk_drift_changes warn "unreleased musl" "$sdk_drift_musl_repo" "$musl_sha" main "musl ${musl_sha:0:12}" "yurt-musl main" \
    "on yurt-musl main are not in $sdk's musl"
  sdk_drift_changes warn "unreleased rust" "$sdk_drift_rust_repo" "$rust_sha" main "${rust_tag:-(no rust_release)}" "yurt-rust main" \
    "on yurt-rust main are not in ${rust_tag:-the pinned Rust}"

  # 2. Newer guest-sdk releases than the pin, each with the open
  # yurt-toolchain issues whose title names its version.
  local tags newer=() tag issues version blocked newest=""
  if ! tags=$(gh api "repos/$sdk_drift_toolchain_repo/releases" --paginate \
    --jq '.[] | select(.draft | not) | select(.prerelease | not) | .tag_name | select(startswith("guest-sdk-v"))' 2>/dev/null); then
    sdk_drift_row unknown "newer sdk" "$sdk" "-" "cannot list $sdk_drift_toolchain_repo releases"
  elif ! grep -qxF "$sdk" <<< "$tags"; then
    # An empty listing, or one without the pin, says nothing about what is newer.
    sdk_drift_row unknown "newer sdk" "$sdk" "-" "$sdk is not among $sdk_drift_toolchain_repo's published guest-sdk releases (empty listing, a draft or prerelease pin, or a missing tag)"
  else
    while IFS= read -r tag; do
      [ -n "$tag" ] && [ "$tag" != "$sdk" ] || continue
      [ "$(printf '%s\n%s\n' "$sdk" "$tag" | sort -V | tail -1)" = "$tag" ] && newer+=("$tag")
    done < <(sort -uV <<< "$tags")
    if [ "${#newer[@]}" = 0 ]; then
      sdk_drift_row ok "newer sdk" "$sdk" "$sdk" "the pin is the newest guest-sdk release"
    else
      newest=${newer[${#newer[@]}-1]}
      issues=$(gh api "repos/$sdk_drift_toolchain_repo/issues?state=open&per_page=100" --paginate \
        --jq '.[] | select(.pull_request | not) | "\(.number)\t\(.title)"' 2>/dev/null) || issues="?"
      for tag in "${newer[@]}"; do
        version=${tag#guest-sdk-v}
        if [ "$issues" = "?" ]; then
          sdk_drift_row drift "newer sdk" "$sdk" "$tag" "not pinned; could not read yurt-toolchain's open issues for blockers"
          continue
        fi
        # The version as a whole word: 0.0.46 names neither 0.0.460 nor 10.0.46.
        blocked=$(grep -E "^[0-9]+$(printf '\t')(.*[^0-9.])?${version//./\\.}(\$|[^0-9.]|\.(\$|[^0-9]))" <<< "$issues" \
          | cut -f1 | sed 's/^/#/' | paste -sd, - | sed 's/,/, /g' || true)
        if [ -n "$blocked" ]; then
          sdk_drift_row drift "newer sdk" "$sdk" "$tag" "not pinned; blocked by $blocked"
          while IFS=$'\t' read -r n title; do
            case ", $blocked," in *", #$n,"*) detail "$sdk_drift_toolchain_repo#$n $title" ;; esac
          done <<< "$issues"
        else
          sdk_drift_row drift "newer sdk" "$sdk" "$tag" "not pinned; no open yurt-toolchain issue names $version"
        fi
      done
    fi
  fi

  # 3. Fixes the newest release's musl has and the pinned one lacks.
  if [ -n "$newest" ]; then
    local newest_tc newest_musl=""
    newest_tc=$(gh api "repos/$sdk_drift_toolchain_repo/commits/$newest" --jq .sha 2>/dev/null) || newest_tc=""
    [ -z "$newest_tc" ] || newest_musl=$(gh api "repos/$sdk_drift_toolchain_repo/contents/guest-sdk/toolchain/musl?ref=$newest_tc" --jq .sha 2>/dev/null) || newest_musl=""
    if [ -z "$newest_musl" ]; then
      sdk_drift_row unknown "released fixes" "$sdk" "$newest" "cannot read $newest's musl submodule"
    else
      sdk_drift_changes drift "released fixes" "$sdk_drift_musl_repo" "$musl_sha" "$newest_musl" "$sdk" "$newest" \
        "in $newest's musl are not in $sdk's"
    fi
  fi

  # 4. Syscall ids: the SDK's numbers against the kernel's.
  local tmp; tmp=$(mktemp -d)
  if [ -n "$tc_sha" ] \
    && sdk_drift_raw "$sdk_drift_toolchain_repo" guest-sdk/include/generated/yurt_syscall_ids.h "$tc_sha" > "$tmp/sdk.h" 2>/dev/null \
    && sdk_drift_raw "$sdk_drift_kernel_repo" abi/contract/yurt_syscall_ids.rs "$kernel_sha" > "$tmp/kernel.rs" 2>/dev/null; then
    sdk_drift_syscall_ids "$tmp/sdk.h" sdk > "$tmp/sdk"
    sdk_drift_syscall_ids "$tmp/kernel.rs" kernel > "$tmp/kernel"
    if [ ! -s "$tmp/sdk" ] || [ ! -s "$tmp/kernel" ]; then
      sdk_drift_row unknown "syscall ids" "$sdk" "$k7" "no syscall ids parsed from the SDK's header or the kernel's yurt_syscall_ids.rs"
    else
      # Same number, other names; or the same name at other numbers.
      local conflicts only_kernel only_sdk
      conflicts=$(awk 'FNR == NR { sdk_name[$1] = $2; sdk_id[$2] = $1; next }
        ($1 in sdk_name) && sdk_name[$1] != $2 { print "0x" $1 ": sdk " sdk_name[$1] ", kernel " $2; next }
        !($1 in sdk_name) && ($2 in sdk_id) { print $2 ": sdk 0x" sdk_id[$2] ", kernel 0x" $1 }' "$tmp/sdk" "$tmp/kernel")
      only_kernel=$(awk 'FNR == NR { id[$1]; name[$2]; next } !($1 in id) && !($2 in name) { print $2 }' "$tmp/sdk" "$tmp/kernel")
      only_sdk=$(awk 'FNR == NR { id[$1]; name[$2]; next } !($1 in id) && !($2 in name) { print $2 }' "$tmp/kernel" "$tmp/sdk")
      local nc nk ns
      nc=$(grep -c . <<< "$conflicts" || true)
      nk=$(grep -c . <<< "$only_kernel" || true)
      ns=$(grep -c . <<< "$only_sdk" || true)
      if [ "$nc" -gt 0 ]; then
        sdk_drift_row drift "syscall ids" "$sdk" "kernel $k7" "$nc conflict(s): one id, two names (or one name, two ids)"
        while IFS= read -r line; do detail "$line"; done <<< "$conflicts"
      else
        sdk_drift_row ok "syscall ids" "$sdk" "kernel $k7" "every id the two share has one name"
      fi
      sdk_drift_row info "syscall ids (only)" "$sdk" "kernel $k7" "$nk only in the kernel (the SDK does not call them), $ns only in the SDK (retired)"
      [ "$nk" = 0 ] || detail "kernel only: $(paste -sd' ' - <<< "$only_kernel")"
      [ "$ns" = 0 ] || detail "sdk only: $(paste -sd' ' - <<< "$only_sdk")"
    fi
  else
    sdk_drift_row unknown "syscall ids" "$sdk" "$k7" "cannot read the SDK's yurt_syscall_ids.h or the kernel's abi/contract/yurt_syscall_ids.rs"
  fi
  rm -rf "$tmp"

  # 5. Kernel ABI commits since the kernel rev the SDK was qualified on: the
  # commits of the compare qualification...kernel that are in the history of
  # either contract file at the kernel sha (no dates: a commit's date says
  # nothing about which side of the qualification rev it is on).
  local qual in_range touched path
  qual=""
  [ -z "$tc_sha" ] || qual=$(sdk_drift_raw "$sdk_drift_toolchain_repo" packaging/versions/kernel-runtime-release.toml "$tc_sha" 2>/dev/null \
    | sed -n 's/^revision = "\([0-9a-f]*\)"/\1/p' | head -1) || qual=""
  if [ -z "$qual" ]; then
    sdk_drift_row unknown "kernel abi moved" "$sdk" "$k7" "cannot read the qualification kernel revision from $sdk's packaging/versions/kernel-runtime-release.toml"
  elif ! in_range=$(gh api "repos/$sdk_drift_kernel_repo/compare/$qual...$kernel_sha?per_page=100" --paginate --jq '.commits[].sha' 2>/dev/null); then
    sdk_drift_row unknown "kernel abi moved" "${qual:0:12}" "$k7" "cannot compare yurtos-kernel ${qual:0:12}...$k7"
  else
    touched=""
    for path in abi/contract/guest_import_surface.toml abi/contract/yurt_syscall_ids.rs; do
      touched+=$(gh api "repos/$sdk_drift_kernel_repo/commits?sha=$kernel_sha&path=$path&per_page=100" --paginate \
        --jq '.[] | "\(.sha) \(.commit.message | split("\n")[0])"' 2>/dev/null)$'\n' || { touched="?"; break; }
    done
    if [ "$touched" = "?" ]; then
      sdk_drift_row unknown "kernel abi moved" "${qual:0:12}" "$k7" "cannot list the commits that touch abi/contract"
    else
      touched=$(awk 'FNR == NR { r[$1]; next } ($1 in r) && !seen[$1]++' <(printf '%s\n' "$in_range") <(printf '%s\n' "$touched"))
      n=$(grep -c . <<< "$touched" || true)
      sdk_drift_row info "kernel abi moved" "${qual:0:12}" "$k7" "$n commit(s) since $sdk's qualification kernel touch guest_import_surface.toml or yurt_syscall_ids.rs"
      while IFS= read -r line; do [ -z "$line" ] || detail "${line:0:7}${line:40}"; done <<< "$touched"
    fi
  fi
}
