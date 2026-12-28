#!/usr/bin/env bash
# release-playground.sh — cut a playground release train (#78).
#
# One derived label for every artifact, TRAIN = playground-<YYYY.MM.DD>-<kernel7>
# (a second train on the same day and rev gets .2, .3, ...); the artifacts are
# built and published by CI from exact commits (yurt-sandbox's
# release-kernel-wasm.yml and release-native.yml, yurt-ports'
# release-playground-image.yml, each dispatched on its default branch --
# or, for a rehearsal of commits off main, on a validate branch, see
# --validate -- with immutable inputs), each as a release of the repository that built it --
# no cross-repo write token exists; this script only sequences the
# dispatches, resolves each run by a correlation id it minted (never "the
# newest run"), generates artifacts/pins.json from the published releases'
# own sha256 sidecars (every pin records its releaseRepo), verifies it with
# scripts/install-pinned-artifacts.sh, opens the pin PR, and asks before
# merging and deploying (a merge alone deploys nothing; the script then
# dispatches deploy-pages.yml from main).
#
#   [1] kernel wasm   (yurt-sandbox)  -> kernel-wasm-<TRAIN>
#   [2] image         (yurt-ports)    -> playground-image-<TRAIN> + python-seal-<TRAIN>
#                                        (one run, one ports rev: the sealable
#                                        CPython is relinked from the image's
#                                        cpython build; smoked through the
#                                        CLI pins.json records today)
#   [3] native        (yurt-sandbox)  -> desktop-host-<TRAIN> + yurt-cli-<TRAIN>
#                                        (tested against [1] and [2])
#   [4] pins.json from the releases' sidecars, verified, PR, merge on a yes
#                                        and a dispatch of the deploy
#   [5] desktop       (yurt-playground) -> desktop-<TRAIN>: the installers,
#                                        built from the merge commit, the
#                                        release the home page's download
#                                        links resolve to
#
# Usage:
#   scripts/release-playground.sh [--kernel-sha SHA] [--ports-sha SHA] \
#       [--sandbox-sha SHA] [--train LABEL] [--validate] [--browser-only] [--local-snapshots] [--allow-unverified-kernel] \
#       [--accept-sdk-drift REASON]
#
#   --kernel-sha    yurtos-kernel commit (default: origin/main of ../yurtos-kernel)
#   --ports-sha     yurt-ports commit    (default: origin/main of ../yurt-ports)
#   --sandbox-sha   yurt-sandbox commit  (default: origin/main of ../yurt-sandbox)
#                   Each commit is checked against its checkout's origin/main
#                   (YURT_KERNEL_ROOT, YURT_PORTS_ROOT, YURT_SANDBOX_ROOT
#                   override the paths), so the checkouts must exist.
#                   The kernel commit's kernel-v* release is reused when
#                   one names it; otherwise [1] cuts it: it dispatches
#                   yurtos-kernel's release-kernel.yml from main
#                   (publish=true, the next kernel-v<X.Y.Z>, sha=the kernel
#                   commit, which must be on main), then waits (30
#                   minutes, YURT_KERNEL_RELEASE_TIMEOUT_SECS) for the
#                   release, and stops sooner when that run fails
#   --image-release pin this playground-image release instead of building
#                   one ([2] is skipped; the pythonSeal pin is carried
#                   through unchanged unless --python-seal-release names a
#                   release to pin with it). A release is `tag` (in
#                   YurtOS/yurt-packages, where the hand-cut ones live) or
#                   `owner/repo@tag` (a previous train's, in its own repo)
#   --train         the label (default: derived)
#   --browser-only  a train for the page alone: [1], [2] and [4] as ever,
#                   no [3] and no [5] (about 30 min instead of 1-2 h). The
#                   desktop host and CLI pins are carried through unchanged,
#                   with the kernel rev and the train they were built for
#                   (desktopHost.kernelRev, desktopHost.train), so the
#                   download links keep serving that train's desktop app,
#                   whole: the installers carry their own kernel and image.
#                   Nothing pairs that host with the new kernel wasm:
#                   scripts/install-desktop-host.sh refuses to (a host from
#                   another kernel rev cannot boot it), so no desktop app is
#                   built from these pins until a full train, which pins
#                   its own host and CLI and brings the desktop level.
#                   yurt-sandbox's scripts/desktop-host-pins.env stays at
#                   the desktop's train. No --sandbox-sha,
#                   --desktop-host-release or --yurt-cli-release; with
#                   --validate, a rehearsal of [1] and [2]; with
#                   --pins-only, carries them through likewise; a --resume
#                   takes the mode from the state file. [2]'s smoke boots
#                   the new image through the pinned CLI, with that CLI's
#                   own (older) kernel, and nothing tests the new image on
#                   the new kernel natively: cut a full train before many
#                   browser-only ones pile up
#   --kernel-only   a train that takes kernel fixes and nothing else: [1] and
#                   the repacking half of [3]. Needs --kernel-sha, which may
#                   be off yurtos-kernel main: a commit of a branch that left
#                   main at a released kernel, on top of the pinned
#                   one, and changed only packages/kernel/src/dispatch and
#                   net since (every other commit must be on main, as ever).
#                   yurt-sandbox's sources must be those the pinned binaries
#                   were built from: checked before the first dispatch.
#                   [2] is skipped: the pinned image and seal
#                   stay. [3] compiles neither runtime nor programs: it
#                   takes the pinned host's and CLI's binaries (reuse_train,
#                   desktopHost.binariesTrain), swaps the kernel, runs the
#                   same tests, and refuses when the runtime would have
#                   changed too (yurt-sandbox's scripts/
#                   repack-desktop-host.sh). [4] and [5] as ever. A --resume
#                   takes the mode from the state file
#   --rebuild-native  build [1] the kernel wasm and [3] the host and CLI even
#                   when the pins already hold them. Without it, a train
#                   REUSES the previous train's releases (no dispatch, no
#                   build, ~1 h less) when they are the same build:
#                     [1] pins.json kernelWasm.rev == this train's kernel
#                         sha, and its release exists;
#                     [3] additionally desktopHost.rev and yurtCli.rev ==
#                         this train's sandbox sha, desktopHost.kernelRev ==
#                         the kernel sha, the ports sha == image.rev (a new
#                         ports rev changes the image [3] smokes the host
#                         and CLI against, so it builds), the image's inputs
#                         (ports rev, yurt-packages head, jupyter payload)
#                         == the desktopHost.testedImage the host was tested
#                         with (a pin without it is not reusable) and both
#                         releases exist.
#                   The pins then name the previous releases (releaseRepo +
#                   tag; desktopHost.train stays the host's own train), and
#                   the decision is recorded in the state file (reuse), so
#                   a --resume keeps it (--rebuild-native on a --resume is
#                   ignored once a reuse is recorded; start a new train).
#                   [3] is also built, never reused, with --image-release,
#                   when a pinned release is a draft or lacks an asset [4]
#                   reads, or when release-native.yml or a composite action
#                   it uses has a commit on yurt-sandbox main since the
#                   pinned host release was created (or the API says nothing). Never in a --validate rehearsal
#                   (it exists to build), nor when --kernel-wasm-release,
#                   --desktop-host-release or --yurt-cli-release name
#                   the release by hand
#   --allow-unverified-kernel  skip the full-CI-tier proof for the kernel commit,
#                   as release-kernel-wasm.yml's allow_unverified_kernel input
#                   does for [1]: passed to that dispatch, and accepted for a
#                   REUSED kernel wasm. Without it, a reused kernel wasm is
#                   checked with yurtos-kernel's scripts/verify-full-tier.sh
#                   at the kernel sha (fetched and run as the workflow does),
#                   and the train stops when it refuses: build with
#                   --rebuild-native, or pass this flag
#   --accept-sdk-drift "<reason>"
#                   run the train although its guest SDK has drifted. Before
#                   its first dispatch, a new train (not a --resume, not
#                   --pins-only, which refuse this flag) checks the SDK its
#                   kernel sha pins (toolchain/sdk.lock, toolchain/
#                   yurt-rust.lock) with scripts/lib/sdk-drift.sh. DRIFT
#                   rows, each with what clears it:
#                     newer sdk: a published guest-sdk release newer than
#                       the pin (open yurt-toolchain issues naming its
#                       version show as "blocked by #N") -- bump
#                       toolchain/sdk.lock in yurtos-kernel;
#                     released fixes: commits in the newest release's musl
#                       the pinned one lacks (all but merges and docs/test/
#                       ci/chore/style/refactor subjects) -- the same bump;
#                     syscall ids: an id the SDK's generated
#                       yurt_syscall_ids.h and the kernel's
#                       abi/contract/yurt_syscall_ids.rs name differently --
#                       fix the header (yurt-toolchain) or the kernel
#                       contract; a lock bump clears it only if the new
#                       SDK's header no longer conflicts;
#                     ? : an input could not be read (gh auth, network, a
#                       missing tag, release or file) -- the train fails
#                       closed.
#                   WARN rows, printed but stopping nothing: such commits on
#                   yurt-toolchain, yurt-musl and yurt-rust main that no
#                   release has yet. Info: ids on one side only, the
#                   kernel's ABI commits since the SDK's qualification rev,
#                   and, with --image-release, that the hand-cut image's own
#                   SDK is not checked. With no DRIFT it prints one ok line
#                   (and any WARN rows) and goes on; with any, it prints the
#                   rows and the remedies and stops, unless this flag gives a
#                   reason, recorded with the rows in the state file
#                   (sdk_drift)
#   --validate      a rehearsal: the train is labelled <TRAIN>-validate and
#                   published like any other -- as prereleases in the
#                   builders' repositories, so every step tests against
#                   the train's own artifacts (the pinned ones may be a
#                   kernel rev behind the runtime) -- then the prereleases
#                   are deleted; nothing is pinned, no PR is opened.
#                   A deleted release's tag name can never be used again, so
#                   a derived rehearsal label ends in the epoch second it
#                   started (playground-<date>-<kernel7>.<epoch>-validate). A
#                   --train label can be rehearsed only once: name another.
#                   One exception: the image ([2]) is built from main's
#                   workflow only when --ports-sha and --kernel-sha are both
#                   in their repositories' main history. Otherwise [2] runs
#                   from a validate/<TRAIN> branch of yurt-ports made at its
#                   main's head (deleted at the end) with publish=false: it
#                   builds and smokes the image but publishes nothing, and
#                   [3] tests against the image artifacts/pins.json pins.
#                   Likewise the host and CLI ([3]) build from main's
#                   workflow only when --sandbox-sha and --kernel-sha are
#                   both in their repositories' main history; otherwise [3]
#                   runs from a validate/<TRAIN> branch of yurt-sandbox made
#                   at its main's head (deleted at the end) with
#                   publish=false.
#                   A train that is not a rehearsal needs all three on main
#                   and stops before its first dispatch otherwise.
#   --resume        continue a train from its state file. Without --train,
#                   only the newest train of its kind (add --validate for a
#                   rehearsal) and only if it started today; a failure
#                   prints the exact command to resume it
#   --check         dispatch nothing, write nothing: is everything up to date?
#                   One row per pin (each repo's main vs the pinned rev, the
#                   image and the seal at one rev, the guest SDK the train
#                   would build with, what the deployed page serves, every
#                   pinned release installable), and the SDK drift rows (see
#                   --accept-sdk-drift) for yurtos-kernel main; exit 0 =
#                   current, 1 = stale or drifted, each STALE row names the
#                   step that fixes it (DRIFT rows: the remedies printed at
#                   the end, see --accept-sdk-drift; a WARN row does not
#                   count). After a
#                   browser-only train the "desktop app" row is BEHIND (the
#                   desktop-<train> the download links serve is of an
#                   older kernel), which is not stale: exit 0 stands
#   --local-snapshots  keep the manual snapshot flow: the train dispatches no
#                   release-snapshots.yml. Without it, after the pins branch
#                   is pushed [4] dispatches that workflow (publish=true, at
#                   the branch head, with the one automatic rerun) whenever
#                   the pins lack one of the five snapshot entries (desktop,
#                   tablet, go, playwright, notebook; a --check-pin that
#                   keeps all five dispatches nothing), downloads its
#                   `snapshot-pins` artifact, merges the entries into artifacts/pins.json,
#                   checks each with --check-pin and pushes the commit to
#                   the pin PR's branch (yurt-playground#405). Five entries
#                   already on the branch, one replaced there by hand
#                   included, are kept when --check-pin accepts each, also by
#                   a --resume after a capture; a refused one stops the train
#   --pins-only     dispatch nothing: regenerate artifacts/pins.json from
#                   existing releases (--kernel-wasm-release, --image-release,
#                   --desktop-host-release, --yurt-cli-release, and
#                   --python-seal-release or the carried-through pin) and
#                   verify it -- the generator's ground-truth check against a
#                   release cut by hand. Needs --kernel-sha, the rev the
#                   kernel wasm release was built at (the desktop host is
#                   checked against it). With --browser-only, no host or CLI
#                   release: the pinned ones are carried through
#
# State: $XDG_STATE_HOME/yurt-playground/releases/<train>.json (~/.local/state)
# records every step's run id and result; --resume picks up from there. The
# publish jobs fail closed on a tag that already exists, so two operators
# cannot both take a train.
#
# A workflow run that fails (conclusion failure or timed_out) is rerun once,
# automatically (`gh run rerun --failed`), and so are the pin PR's failed
# checks; the rerun is printed and recorded in the state file
# (steps.<step>.auto_reruns). The train stops, as before, when the rerun
# fails too, and never reruns a cancelled run, a deterministic refusal (inputs
# or trust gate), a run whose publish job started, or a run already rerun
# (also across --resume). See "one automatic rerun" below.
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
kernel_dir=${YURT_KERNEL_ROOT:-$root/../yurtos-kernel}
sandbox_dir=${YURT_SANDBOX_ROOT:-$root/../yurt-sandbox}
ports_dir=${YURT_PORTS_ROOT:-$root/../yurt-ports}
sandbox_repo=YurtOS/yurt-sandbox
ports_repo=YurtOS/yurt-ports
# The hand-cut releases; a train's are in the repositories that built them.
packages_repo=YurtOS/yurt-packages
state_dir=${XDG_STATE_HOME:-$HOME/.local/state}/yurt-playground/releases

# The header comment above, whole: every line that starts with `#` from
# line 2 until the first line that does not.
usage() {
  sed -n '2,/^[^#]/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//'
}

kernel_sha=""
ports_sha=""
sandbox_sha=""
image_release=""
seal_release=""
train=""
validate=0
resume=0
pins_only=0
check=0
browser_only=0
kernel_only=0
reuse_train=""
local_snapshots=0
rebuild_native=0
allow_unverified_kernel=0
accept_sdk_drift=""
reuse_kernel=0
reuse_native=0
kernel_wasm_release=""
host_release=""
cli_release=""
while [ $# -gt 0 ]; do
  case $1 in
    --kernel-sha) kernel_sha=$2; shift 2 ;;
    --ports-sha) ports_sha=$2; shift 2 ;;
    --sandbox-sha) sandbox_sha=$2; shift 2 ;;
    --image-release) image_release=$2; shift 2 ;;
    --python-seal-release) seal_release=$2; shift 2 ;;
    --train) train=$2; shift 2 ;;
    --validate) validate=1; shift ;;
    --resume) resume=1; shift ;;
    --pins-only) pins_only=1; shift ;;
    --check) check=1; shift ;;
    --browser-only) browser_only=1; shift ;;
    --kernel-only) kernel_only=1; shift ;;
    --local-snapshots) local_snapshots=1; shift ;;
    --rebuild-native) rebuild_native=1; shift ;;
    --allow-unverified-kernel) allow_unverified_kernel=1; shift ;;
    --accept-sdk-drift)
      [ -n "${2:-}" ] || { echo "release-playground: --accept-sdk-drift needs a reason" >&2; exit 2; }
      accept_sdk_drift=$2; shift 2 ;;
    --kernel-wasm-release) kernel_wasm_release=$2; shift 2 ;;
    --desktop-host-release) host_release=$2; shift 2 ;;
    --yurt-cli-release) cli_release=$2; shift 2 ;;
    -h|--help|help|—help|–help) usage; exit 0 ;;
    *) echo "release-playground: unknown argument $1" >&2; exit 2 ;;
  esac
done

say() { printf '\033[1m==> %s\033[0m\n' "$*" >&2; }
die() { echo "release-playground: $*" >&2; exit 1; }
# sidecar_sha REPO TAG ASSET: the sha256 in the release's ASSET.sha256 ([3]
# and [4]). A failed download prints nothing rather than failing.
sidecar_sha() {
  local repo=$1 tag=$2 asset=$3 dir
  dir=$(mktemp -d "${TMPDIR:-/tmp}/yurt-sidecar.XXXXXX")
  gh release download "$tag" --repo "$repo" --pattern "$asset.sha256" --dir "$dir" --clobber >/dev/null
  cut -d' ' -f1 "$dir/$asset.sha256"
  rm -rf "$dir"
}
# The SDK check runs when a new train starts: a --resume took its answer
# then, and --pins-only builds nothing.
if [ -n "$accept_sdk_drift" ] && { [ "$resume" = 1 ] || [ "$pins_only" = 1 ]; }; then
  die "--accept-sdk-drift goes with a new train: a --resume keeps the SDK answer the train started with, and --pins-only checks no SDK"
fi
# The command that resumes this train, spelled out: a rehearsal needs
# --validate as well, and a bare --resume picks the newest *real* train,
# which once resumed an abandoned one instead of the rehearsal that failed.
resume_command() {
  printf 'scripts/release-playground.sh --resume --train %s%s' \
    "${train%-validate}" "$( [ "$validate" = 1 ] && echo ' --validate')"
}
# A browser-only train builds no host or CLI: an input that names one is a
# mistake, not something to ignore. Checked on the command line, and again
# once a --resume has read the mode from the state file.
refuse_desktop_inputs() {
  [ "$browser_only" = 1 ] || return 0
  local given
  for given in "--sandbox-sha:$sandbox_sha" "--desktop-host-release:$host_release" "--yurt-cli-release:$cli_release"; do
    [ -z "${given#*:}" ] \
      || die "--browser-only takes no ${given%%:*}: it builds no host or CLI, and carries the pinned ones through"
  done
}
if [ "$kernel_only" = 1 ] && [ "$resume" = 0 ]; then
  [ "$browser_only$pins_only$rebuild_native" = 000 ] && [ -z "$kernel_wasm_release$image_release$seal_release$host_release$cli_release$ports_sha" ] \
    || die "--kernel-only keeps the pinned image and repacks the pinned host and CLI: it takes no --browser-only, --pins-only, --rebuild-native or --ports-sha, and no release"
  [ -n "$kernel_sha" ] || die "--kernel-only needs --kernel-sha: the commit with the kernel fixes"
fi
refuse_desktop_inputs
# kernelWasm.rev is what the desktop host's kernelRev is checked against
# (install-desktop-host.sh, --check): from releases named by hand, only the
# caller knows it -- the kernel checkout's main may have moved past them.
[ "$pins_only" = 0 ] || [ -n "$kernel_sha" ] \
  || die "--pins-only needs --kernel-sha: the yurtos-kernel rev the --kernel-wasm-release was built at"
source "$root/scripts/lib/kernel-release.sh"
source "$root/scripts/lib/snapshot-pin.sh"
source "$root/scripts/lib/python-set.sh"
source "$root/scripts/lib/image-chunks-pin.sh"
source "$root/scripts/lib/sdk-drift.sh"

for tool in gh jq git deno; do
  command -v "$tool" >/dev/null 2>&1 || die "$tool is required"
done
gh auth status >/dev/null 2>&1 || die "gh is not logged in"

# A release given on the command line: `tag` (yurt-packages) or `owner/repo@tag`.
release_repo() { case $1 in */*@*) echo "${1%%@*}" ;; *) echo "$packages_repo" ;; esac; }
release_tag() { echo "${1##*@}"; }

# ---- --check: is everything up to date? (read-only) ------------------------
# One row per thing the train produces or consumes; exit 0 when every row is
# current, 1 when any is stale. Nothing is built, dispatched or written.
# Everything is read from the same places the generator writes and the
# workflows read (pins.json, the repos' main branches, the releases, the
# deployed page), so the answer cannot drift from what a run would do.
run_check() {
  local pins=$root/artifacts/pins.json stale=0 behind=0
  local playground_repo=YurtOS/yurt-playground
  local toolchain_repo=YurtOS/yurt-toolchain
  local site=${YURT_PLAYGROUND_SITE:-https://play.yurtos.com}
  main_sha() { gh api "repos/$1/commits/main" --jq .sha; }
  row() {
    # row STATUS NAME PINNED CURRENT NOTE
    local mark
    case $1 in
      ok) mark="ok    " ;;
      stale) mark="STALE "; stale=1 ;;
      # Behind by design (a browser-only train's desktop): shown, not stale.
      behind) mark="BEHIND"; behind=1 ;;
      # The guest SDK the kernel pins lacks a fix, or disagrees with it.
      drift) mark="DRIFT "; stale=1 ;;
      # Unreleased SDK work the pin lacks: shown, not stale.
      warn) mark="WARN  " ;;
      info) mark="info  " ;;
      *) mark="?     "; stale=1 ;;
    esac
    printf '%s  %-20s %-34s %-34s %s\n' "$mark" "$2" "$3" "$4" "${5:-}"
  }
  detail() { printf '          %s\n' "$1"; }
  short() { echo "${1:0:12}"; }

  local kernel_main ports_main sandbox_main playground_main
  kernel_main=$(main_sha YurtOS/yurtos-kernel)
  ports_main=$(main_sha YurtOS/yurt-ports)
  sandbox_main=$(main_sha YurtOS/yurt-sandbox)
  playground_main=$(main_sha "$playground_repo")

  # The kernel wasm, and the JS host the page bundles at the same rev: a
  # kernel-side change with an unchanged wasm still counts.
  local kernel_pin; kernel_pin=$(jq -r .kernelWasm.rev "$pins")
  if [ "$kernel_pin" = "$kernel_main" ]; then
    row ok "kernel wasm" "$(short "$kernel_pin")" "$(short "$kernel_main")" "yurtos-kernel main"
  else
    row stale "kernel wasm" "$(short "$kernel_pin")" "$(short "$kernel_main")" "yurtos-kernel main moved: [1] kernel wasm, [2] image, [3] native rebuild"
  fi

  # The image and the sealable CPython: one ports rev, and that rev current.
  local image_pin seal_pin; image_pin=$(jq -r .image.rev "$pins"); seal_pin=$(jq -r '.pythonSeal.rev // ""' "$pins")
  if [ "$image_pin" = "$ports_main" ]; then
    row ok "image" "$(short "$image_pin")" "$(short "$ports_main")" "yurt-ports main"
  else
    row stale "image" "$(short "$image_pin")" "$(short "$ports_main")" "yurt-ports main moved: [2] image rebuild"
  fi
  if [ -z "$seal_pin" ]; then
    row stale "python seal" "(none)" "$(short "$image_pin")" "no pythonSeal pin: the notebook kernel has no interpreter"
  elif [ "$seal_pin" = "$image_pin" ]; then
    row ok "python seal" "$(short "$seal_pin")" "$(short "$image_pin")" "same ports rev as the image"
  else
    row stale "python seal" "$(short "$seal_pin")" "$(short "$image_pin")" "not the image's ports rev: [2] rebuilds both"
  fi

  # The desktop host and the CLI.
  local host_pin cli_pin; host_pin=$(jq -r .desktopHost.rev "$pins"); cli_pin=$(jq -r '.yurtCli.rev // ""' "$pins")
  if [ "$host_pin" = "$sandbox_main" ]; then
    row ok "desktop host" "$(short "$host_pin")" "$(short "$sandbox_main")" "yurt-sandbox main"
  else
    row stale "desktop host" "$(short "$host_pin")" "$(short "$sandbox_main")" "yurt-sandbox main moved: [3] native rebuild"
  fi
  if [ -z "$cli_pin" ]; then
    row stale "yurt cli" "(no rev)" "$(short "$sandbox_main")" "pin predates the generator: [3] native rebuild records it"
  elif [ "$cli_pin" = "$sandbox_main" ]; then
    row ok "yurt cli" "$(short "$cli_pin")" "$(short "$sandbox_main")" "yurt-sandbox main"
  else
    row stale "yurt cli" "$(short "$cli_pin")" "$(short "$sandbox_main")" "yurt-sandbox main moved: [3] native rebuild"
  fi

  # The desktop app, desktop-<train> (what the download links serve): its
  # host and CLI were built for one kernel rev. A browser-only train moves
  # the page's kernel and carries them through, so they trail the kernel
  # pin until a full train; that is the mode's design, not staleness. Pins
  # from before desktopHost.kernelRev are one full train's, built together.
  local host_kernel desktop_train
  host_kernel=$(jq -r '.desktopHost.kernelRev // ""' "$pins")
  # The top-level train is the host's only in pins from before
  # desktopHost.kernelRev (one full train's); after a browser-only train it
  # is that train's, which built no host.
  desktop_train=$(jq -r '.desktopHost.train // (if .desktopHost.kernelRev then null else .train end) // "" | sub("^.*@"; "") | sub("^yurt-cli-"; "") | select(. != "") // "an unlabelled train"' "$pins")
  if [ -z "$host_kernel" ] || [ "$host_kernel" = "$kernel_pin" ]; then
    row ok "desktop app" "$(short "${host_kernel:-$kernel_pin}")" "$(short "$kernel_pin")" "host and CLI of $desktop_train: built for the pinned kernel"
  else
    row behind "desktop app" "$(short "$host_kernel")" "$(short "$kernel_pin")" "host and CLI of $desktop_train (browser-only train), an older kernel; the links serve the newest desktop-* release; a full train ([3] native, [5] desktop) brings it level"
  fi

  # The guest SDK behind the image: the train builds the ports with the
  # release yurtos-kernel@main pins in toolchain/sdk.lock. Stale when the
  # lock trails the newest guest-sdk release (run the SDK script, merge the
  # lock bump, then the train), and noted when the pinned image was built
  # against an older lock than main's (a train would move it).
  sdk_lock_at() {
    gh api -H 'Accept: application/vnd.github.raw+json' "repos/YurtOS/yurtos-kernel/contents/toolchain/sdk.lock?ref=$1" \
      | sed -n 's/^guest_sdk_release = "\(.*\)"/\1/p' | head -1
  }
  local sdk_main sdk_pinned sdk_latest
  sdk_main=$(sdk_lock_at "$kernel_main")
  sdk_pinned=$(sdk_lock_at "$kernel_pin")
  sdk_latest=$(gh api "repos/$toolchain_repo/releases" --paginate \
    --jq '[.[] | select(.draft | not) | select(.tag_name | startswith("guest-sdk-v"))] | first | .tag_name')
  if [ "$sdk_main" = "$sdk_latest" ]; then
    row ok "guest sdk (lock)" "$sdk_main" "$sdk_latest" "sdk.lock at yurtos-kernel main names the newest release"
  else
    row stale "guest sdk (lock)" "$sdk_main" "$sdk_latest" "sdk.lock trails the newest release: SDK script first, then the lock bump, then the train"
  fi
  if [ "$sdk_pinned" = "$sdk_main" ]; then
    row ok "guest sdk (image)" "$sdk_pinned" "$sdk_main" "the pinned image's kernel rev locks what main locks"
  else
    row stale "guest sdk (image)" "$sdk_pinned" "$sdk_main" "the pinned image was built with an older SDK: [2] image rebuild"
  fi
  # SDK drift at yurtos-kernel main, the kernel a train would take: fixes
  # the pinned SDK lacks, newer releases, syscall id conflicts (DRIFT rows
  # fail --check and stop a train; see scripts/lib/sdk-drift.sh).
  sdk_drift_rows "$kernel_main"

  # The deployed page: what the site serves vs pins.json on main, and the
  # commit it was built from. A merge deploys nothing (a deploy is a
  # dispatch of deploy-pages.yml from main), so main ahead of the site means
  # no deploy since main moved, or one that failed.
  local served_pins served_commit
  served_pins=$(curl -fsS "$site/pins.json" 2>/dev/null || true)
  served_commit=$(curl -fsS "$site/integrity.json" 2>/dev/null | jq -r '.commit // ""' || true)
  local main_pins; main_pins=$(gh api -H 'Accept: application/vnd.github.raw+json' "repos/$playground_repo/contents/artifacts/pins.json?ref=$playground_main")
  if [ -z "$served_pins" ]; then
    row unknown "deployed page" "-" "-" "$site/pins.json did not answer"
  elif [ "$(jq -S . <<< "$served_pins")" = "$(jq -S . <<< "$main_pins")" ]; then
    row ok "deployed pins" "$(jq -r '.train // .image.release' <<< "$main_pins")" "$(jq -r '.train // .image.release' <<< "$served_pins")" "$site serves pins.json as on main"
  else
    row stale "deployed pins" "$(jq -r '.train // .image.release' <<< "$main_pins")" "$(jq -r '.train // .image.release' <<< "$served_pins")" "$site serves other pins than main: not deployed since main moved, or the deploy failed"
  fi
  if [ -n "$served_commit" ]; then
    if [ "$served_commit" = "$playground_main" ]; then
      row ok "deployed commit" "$(short "$playground_main")" "$(short "$served_commit")" "yurt-playground main is what is deployed"
    else
      row stale "deployed commit" "$(short "$playground_main")" "$(short "$served_commit")" "the page was built from another commit: not deployed since main moved, or the deploy failed"
    fi
  fi

  # The pins are installable: every release and its sha256 sidecar resolve.
  local key repo tag asset
  for key in kernelWasm image pythonSeal desktopHost yurtCli; do
    repo=$(jq -r ".$key.releaseRepo // \"$packages_repo\"" "$pins")
    tag=$(jq -r ".$key.release // \"\"" "$pins")
    if [ -z "$tag" ]; then
      row stale "release $key" "(none)" "-" "no release pinned"
      continue
    fi
    case $key in
      kernelWasm) asset=kernel-wasm.wasm ;;
      image) asset=playground-image.yurtimg ;;
      pythonSeal) asset=python3-seal.wasm ;;
      desktopHost) asset=yurt-desktop-host-aarch64-apple-darwin.tar.gz ;;
      yurtCli) asset=$(jq -r '.yurtCli.assets["aarch64-apple-darwin"]' "$pins") ;;
    esac
    local names; names=$(gh release view "$tag" --repo "$repo" --json assets --jq '.assets[].name' 2>/dev/null || true)
    if ! grep -qx "$asset" <<< "$names"; then
      row stale "release $key" "$tag" "$asset" "missing in $repo"
    elif ! grep -qx "$asset.sha256" <<< "$names"; then
      # Installable (pins.json carries the sha), but the generator re-pins
      # from sidecars, so a hand-cut release without one cannot be carried
      # into a --pins-only regeneration by tag.
      row ok "release $key" "$tag" "$asset" "$repo (no .sha256 sidecar: cut by hand)"
    else
      row ok "release $key" "$tag" "$asset" "$repo"
    fi
  done

  if [ "$stale" = 0 ] && [ "$behind" = 1 ]; then
    say "up to date for the page: every pin is at its repo's main, installable, and deployed; the desktop app is behind (a browser-only train): a full train brings it level"
  elif [ "$stale" = 0 ]; then
    say "up to date: every pin is at its repo's main, installable, and deployed"
  else
    say "stale: see the STALE, DRIFT and ? rows; --check again after the train"
    local remedy
    for remedy in ${sdk_drift_remedies[@]+"${sdk_drift_remedies[@]}"}; do say "sdk     $remedy"; done
  fi
  return "$stale"
}

if [ "$check" = 1 ]; then
  command -v curl >/dev/null 2>&1 || die "curl is required for --check"
  run_check
  exit $?
fi

for given in "$image_release" "$seal_release" "$kernel_wasm_release" "$host_release" "$cli_release"; do
  [ -z "$given" ] || gh release view "$(release_tag "$given")" --repo "$(release_repo "$given")" >/dev/null 2>&1 \
    || die "$given is not a release of $(release_repo "$given")"
done
[ -z "$seal_release" ] || [ -n "$image_release" ] \
  || die "--python-seal-release goes with --image-release (the train builds the two together)"

# ---- a resumed train is the state file's ----------------------------------
# The revisions, the image and the label come from the record, never from
# the checkouts: main has moved since the train started, and a step
# dispatched at today's revision would not match the artifacts already built.
if [ "$resume" = 1 ] && [ "$pins_only" = 0 ]; then
  if [ -z "$train" ]; then
    # Newest first by modification time: every step rewrites its train's
    # state file, so the file written last is the train last worked on.
    # Labels do not order by time (X-validate sorts after X, and two trains
    # on one day fall back to the order of their kernel shas).
    newest="" train=""
    while IFS= read -r file; do
      [ -n "$file" ] || continue
      label=$(jq -r .train "$file")
      [ -n "$newest" ] || newest=$label
      if [ -z "$train" ] && jq -e --argjson v "$validate" \
        'select(.validate == $v and (.train | endswith("-validate")) == ($v == 1))' \
        "$file" >/dev/null; then
        train=$label
      fi
    done < <(ls -t "$state_dir"/*.json 2>/dev/null)
    # Without --train, resume only the train that is plainly meant: the
    # newest one of its kind, started today. A rehearsal newer than every
    # real train means the caller forgot --validate.
    if [ "$validate" = 0 ] && [[ "$newest" == *-validate ]] && [ "$newest" != "$train" ]; then
      die "the newest train is the rehearsal $newest; resume it with: scripts/release-playground.sh --resume --train ${newest%-validate} --validate"
    fi
    [ -n "$train" ] || die "nothing to resume$( [ "$validate" = 1 ] && echo ' (rehearsal)'); pass --train"
    today=$(date -u +%Y.%m.%d)
    [[ "$train" == "playground-$today-"* ]] \
      || die "the newest $( [ "$validate" = 1 ] && echo rehearsal || echo train), $train, did not start today ($today); to resume it anyway: $(resume_command)"
  fi
  train=${train%-validate}; [ "$validate" = 0 ] || train="$train-validate"
  state=$state_dir/$train.json
  [ -f "$state" ] || die "nothing to resume: $state"
  # The mode is the train's: a browser-only train resumes as one without
  # the flag, and a full train never resumes as one (its [3] would be
  # skipped and its own host and CLI left unpinned).
  if [ "$(jq -r '.browser_only // false' "$state")" = true ]; then
    browser_only=1
    refuse_desktop_inputs
  elif [ "$browser_only" = 1 ]; then
    die "$train is not a browser-only train (its state file records a full one); resume it without --browser-only"
  fi
  if [ "$(jq -r '.reuse_train // ""' "$state")" != "" ]; then
    kernel_only=1
    reuse_train=$(jq -r .reuse_train "$state")
  elif [ "$kernel_only" = 1 ]; then
    die "$train is not a kernel-only train; resume it without --kernel-only"
  fi
  for var in kernel_sha ports_sha sandbox_sha; do
    recorded=$(jq -r ".$var" "$state")
    [ -z "${!var}" ] || [ "${!var}" = "$recorded" ] || die "--${var//_/-} ${!var} is not the train's ($recorded)"
    printf -v "$var" '%s' "$recorded"
  done
  # A hand-cut image (and its seal) as given, `owner/repo@tag`: a bare tag
  # would resolve to yurt-packages, and a seal left out would carry the old
  # pin through. State files from before image_repo recorded only the tag.
  # The reuse decided when the train started: its releases, as owner/repo@tag.
  if [ -n "$(jq -r '.reuse.kernel_wasm // empty' "$state")" ]; then
    kernel_wasm_release=$(jq -r .reuse.kernel_wasm "$state")
    reuse_kernel=1
  fi
  if [ -n "$(jq -r '.reuse.desktop_host // empty' "$state")" ]; then
    host_release=$(jq -r .reuse.desktop_host "$state")
    cli_release=$(jq -r .reuse.yurt_cli "$state")
    reuse_native=1
  fi
  if [ "$(jq -r .build_image "$state")" != true ]; then
    image_release=$(jq -r 'if .image_repo then "\(.image_repo)@\(.image_release)" else .image_release end' "$state")
    seal_release=$(jq -r 'if (.seal_release // "") != "" then "\(.seal_repo)@\(.seal_release)" else "" end' "$state")
  fi
fi

# ---- revisions -----------------------------------------------------------
resolve_sha() {
  local dir=$1 given=$2 name=$3
  if [ -n "$given" ]; then
    [[ "$given" =~ ^[0-9a-f]{40}$ ]] || die "--$name must be a full 40-hex SHA"
    echo "$given"
    return
  fi
  [ -d "$dir/.git" ] || die "no checkout at $dir to take origin/main from; pass --$name"
  git -C "$dir" fetch -q origin main
  git -C "$dir" rev-parse origin/main
}
kernel_sha=$(resolve_sha "$kernel_dir" "$kernel_sha" kernel-sha)

# A browser-only train builds nothing of yurt-sandbox's: its sandbox rev is
# the carried desktop host's, recorded as such, and no checkout is needed.
if [ "$browser_only" = 1 ] && [ -z "$sandbox_sha" ]; then
  sandbox_sha=$(jq -r '.desktopHost.rev // empty' "$root/artifacts/pins.json" 2>/dev/null) || true
  [[ "$sandbox_sha" =~ ^[0-9a-f]{40}$ ]] \
    || die "artifacts/pins.json pins no desktopHost.rev (a full 40-hex yurt-sandbox SHA) for a browser-only train to carry through: '$sandbox_sha'"
fi
sandbox_sha=$(resolve_sha "$sandbox_dir" "$sandbox_sha" sandbox-sha)
if [ "$kernel_only" = 1 ] && [ "$resume" = 0 ]; then
  # After a browser-only train the pinned host and CLI are of an older kernel
  # and image: there is no package to repack for this image.
  pinned_kernel=$(jq -r '.kernelWasm.rev // ""' "$root/artifacts/pins.json")
  [ -n "$pinned_kernel" ] && [ "$(jq -r '.desktopHost.kernelRev // ""' "$root/artifacts/pins.json")" = "$pinned_kernel" ] \
    || die "artifacts/pins.json pins a host and CLI of another kernel than its page's (${pinned_kernel:-none}), as after a browser-only train: cut a full train"
  image_release=$(jq -r 'select(.image.release) | "\(.image.releaseRepo // "YurtOS/yurt-packages")@\(.image.release)"' "$root/artifacts/pins.json")
  # The train that built the binaries: a repacked host's own train built none.
  reuse_train=$(jq -r '.desktopHost.binariesTrain // .desktopHost.train // ""' "$root/artifacts/pins.json")
  [ -n "$image_release" ] && [[ "$reuse_train" =~ ^playground-[0-9]{4}\.[0-9]{2}\.[0-9]{2}-[0-9a-f]{7}(\.[0-9]+)?$ ]] \
    || die "artifacts/pins.json names no image, or no train whose host and CLI --kernel-only could repack ('$reuse_train')"
  # What [3] would refuse, before [1] cuts a permanent kernel release: a train
  # that built nothing itself, or one whose CLI precompiled another image (a
  # browser-only train may change the image alone). Its release's notes say.
  notes=$(gh release view "desktop-host-$reuse_train" --repo "$(jq -r '.desktopHost.releaseRepo // "YurtOS/yurt-sandbox"' "$root/artifacts/pins.json")" --json body --jq .body) \
    || die "could not read the notes of desktop-host-$reuse_train, whose binaries --kernel-only repacks"
  [[ "$notes" != *", repacked for yurtos-kernel "* ]] \
    || die "desktop-host-$reuse_train is itself a repack: its train built no binaries that --kernel-only could repack. Cut a full train"
  [[ "$notes" == *" built from yurt-sandbox "*" + ${image_release##*@}, "* ]] \
    || die "desktop-host-$reuse_train was not built, with its CLI, for the pinned image ${image_release##*@}: cut a full train"
  [[ "$notes" =~ \ built\ from\ yurt-sandbox\ ([0-9a-f]{40})\  ]] \
    || die "the notes of desktop-host-$reuse_train name no yurt-sandbox commit (40 hex) its binaries were built from: cut a full train"
  binaries_sandbox_sha=${BASH_REMATCH[1]}
fi
if [ -n "$image_release" ] && [ -z "$ports_sha" ]; then
  # A hand-cut image: its ports rev is whatever pins.json already records,
  # unless --ports-sha says otherwise.
  ports_sha=$(jq -r .image.rev "$root/artifacts/pins.json")
else
  ports_sha=$(resolve_sha "$ports_dir" "$ports_sha" ports-sha)
fi
say "kernel  $kernel_sha"
say "ports   $ports_sha$( [ -n "$image_release" ] && echo " (the image is $image_release, $( [ "$kernel_only" = 1 ] && echo "as pinned" || echo "cut by hand"))")"
say "sandbox $sandbox_sha$( [ "$browser_only" = 1 ] && echo " (browser-only: the pinned desktop host and CLI, carried through)")"

# ---- the train label -----------------------------------------------------
if [ "$pins_only" = 1 ] && [ "$browser_only" = 1 ]; then
  [ -n "$kernel_wasm_release" ] && [ -n "$image_release" ] \
    || die "--pins-only --browser-only needs --kernel-wasm-release and --image-release"
  if [ -z "$train" ]; then
    train=$(release_tag "$kernel_wasm_release")
    train=${train#kernel-wasm-}
  fi
elif [ "$pins_only" = 1 ]; then
  [ -n "$kernel_wasm_release" ] && [ -n "$image_release" ] && [ -n "$host_release" ] && [ -n "$cli_release" ] \
    || die "--pins-only needs --kernel-wasm-release, --image-release, --desktop-host-release and --yurt-cli-release"
  train=${train:-$(release_tag "$cli_release")}
elif [ -z "$train" ] && [ "$validate" = 1 ]; then
  # Never a label an earlier rehearsal had: its releases are deleted at the
  # end, and nothing on GitHub then shows that their tag names are used up.
  train="playground-$(date -u +%Y.%m.%d)-${kernel_sha:0:7}.$(date -u +%s)"
elif [ -z "$train" ]; then
  base="playground-$(date -u +%Y.%m.%d)-${kernel_sha:0:7}"
  train=$base
  n=1
  # A reused kernel wasm publishes no kernel-wasm-<train>: the label is
  # also taken by an earlier train's state file, image or pins.
  while gh release view "kernel-wasm-$train" --repo "$sandbox_repo" >/dev/null 2>&1 \
    || [ -f "$state_dir/$train.json" ] \
    || [ "$(jq -r '.train // ""' "$root/artifacts/pins.json" 2>/dev/null)" = "$train" ] \
    || gh release view "playground-image-$train" --repo "$ports_repo" >/dev/null 2>&1; do
    n=$((n + 1))
    train="$base.$n"
  done
fi
if [ "$pins_only" = 0 ]; then
  [[ "$train" == *-validate ]] && [ "$validate" = 0 ] && die "train label $train is a rehearsal's; pass --validate"
  train=${train%-validate}
  [[ "$train" =~ ^playground-[0-9]{4}\.[0-9]{2}\.[0-9]{2}-[0-9a-f]{7}(\.[0-9]+)?$ ]] \
    || die "train label $train does not look like playground-YYYY.MM.DD-<rev7>[.N]"
  if [ "$validate" = 1 ]; then
    train="$train-validate"
    # The prereleases a rehearsal publishes, as repo:tag, deleted at the end.
    rehearsal_releases=("$sandbox_repo:kernel-wasm-$train" "$ports_repo:playground-image-$train" "$ports_repo:python-seal-$train")
    # A browser-only rehearsal publishes no host or CLI.
    [ "$browser_only" = 1 ] \
      || rehearsal_releases+=("$sandbox_repo:desktop-host-$train" "$sandbox_repo:yurt-cli-$train")
    if [ "$resume" = 0 ]; then
      for spec in "${rehearsal_releases[@]}"; do
        gh release view "${spec#*:}" --repo "${spec%%:*}" >/dev/null 2>&1 \
          && die "${spec%%:*} still has ${spec#*:} from an unfinished rehearsal; resume it ($(resume_command)), or start one under another label (without --train it gets its own): a deleted release's tag name cannot be used again"
      done
    fi
  fi
fi
say "train   $train$( [ "$validate" = 1 ] && echo ' (validate: prereleases, deleted at the end)')$( [ "$browser_only" = 1 ] && echo ' (browser-only: no [3] host and CLI, no [5] installers)')$( [ "$kernel_only" = 1 ] && echo " (kernel-only: [3] repacks $reuse_train)")"
# ---- reuse the previous train's native releases ---------------------------
# [1] and [3] cost about an hour per label, and a label cut for the page (or
# the image) alone rebuilt the same kernel wasm, host and CLI. When pins.json
# already holds the build this train would make, pin it again instead (see
# --rebuild-native in the header for the rule). Decided once, when the train
# starts, and recorded in the state file: a resumed train read it back above.
pins_json=$root/artifacts/pins.json
pin_of() { jq -r "$1 // empty" "$pins_json" 2>/dev/null || true; }
# pin_release_ok PIN_PATH ASSET...: the pin's releaseRepo@tag exists, is not a
# draft and holds every ASSET (the names [4] reads, with their .sha256).
# Sets pin_release_created (its createdAt). Any doubt is "no": build instead.
pin_release_ok() {
  local repo tag info
  repo=$(pin_of "$1.releaseRepo"); tag=$(pin_of "$1.release"); shift
  [ -n "$repo" ] && [ -n "$tag" ] || return 1
  info=$(gh release view "$tag" --repo "$repo" --json isDraft,assets,createdAt 2>/dev/null) || return 1
  jq -e '(.isDraft | not) and ([.assets[].name] as $have
    | all($ARGS.positional[]; . as $n | any($have[]; . == $n)))' --args "$@" >/dev/null 2>&1 <<< "$info" || return 1
  pin_release_created=$(jq -r .createdAt <<< "$info")
}
# native_inputs_changed SINCE: release-native.yml, or a composite action it
# uses (.github/actions/*), got a commit on yurt-sandbox main after SINCE, or
# that could not be read: the pinned host and CLI may have been built by an
# older workflow (a toolchain bump or fix), so [3] builds.
native_inputs_changed() {
  local since=$1 wf=.github/workflows/release-native.yml paths path n
  # yurt-sandbox's own local actions (./.github/actions/*). The only local
  # action release-native.yml uses today is ./yurtos-kernel/.github/actions/
  # setup-yurt-rust, from the kernel checkout at inputs.kernel_sha: it is pinned
  # by the desktopHost.kernelRev == kernel sha condition, not by this check.
  paths=$(gh api -H 'Accept: application/vnd.github.raw+json' "repos/$sandbox_repo/contents/$wf?ref=main" 2>/dev/null \
    | sed -n 's|.*uses: *\./\(\.github/actions/[^@ ]*\).*|\1|p' | sort -u) || return 0
  for path in $wf $paths; do
    n=$(gh api "repos/$sandbox_repo/commits?sha=main&path=${path%/}&since=$since" --jq length 2>/dev/null) || return 0
    [ "$n" = 0 ] || return 0
  done
  return 1
}
# verify_kernel_full_tier: what release-kernel-wasm.yml's "Require the full CI
# tier" step does for a kernel it builds, for one it would REUSE: fetch
# yurtos-kernel's scripts/verify-full-tier.sh at the kernel sha and run it
# (fails closed: a missing script, an empty one or a refusal stops the train).
# A reused wasm skips that workflow, so without this a kernel cut before the
# gate (or with allow_unverified_kernel) would be reused unverified forever.
verify_kernel_full_tier() {
  local verifier
  if [ "$allow_unverified_kernel" = 1 ]; then
    say "WARNING --allow-unverified-kernel: reusing $kernel_sha WITHOUT proof that its full CI tier ran green"
    return 0
  fi
  verifier=$(mktemp)
  gh api -H "Accept: application/vnd.github.raw" \
    "repos/YurtOS/yurtos-kernel/contents/scripts/verify-full-tier.sh?ref=$kernel_sha" > "$verifier" \
    && [ -s "$verifier" ] \
    || { rm -f "$verifier"; die "scripts/verify-full-tier.sh is missing, empty or unreadable at kernel $kernel_sha, so the pinned kernel wasm cannot be reused as verified. Build it (--rebuild-native), or accept it unverified (--allow-unverified-kernel)"; }
  GITHUB_REPOSITORY=YurtOS/yurtos-kernel bash "$verifier" "$kernel_sha" >&2 \
    || { rm -f "$verifier"; die "yurtos-kernel's verify-full-tier.sh refused $kernel_sha (its full CI tier did not run green): the pinned kernel wasm cannot be reused. Build it (--rebuild-native, which runs the same check in release-kernel-wasm.yml) or accept it unverified (--allow-unverified-kernel)"; }
  rm -f "$verifier"
}
# Everything the image [2] builds from, besides the kernel: the ports rev, the
# yurt-packages commit its packages come from (resolved now and passed to [2]
# as packages_sha, so the image is built from exactly it) and the jupyter
# payload release. [3] tests the host against that image; a reused [3] must
# have been tested against the same one (pins desktopHost.testedImage).
packages_sha=""
jupyter_payload=""
image_identity=""
resolve_image_inputs() {
  packages_sha=$(gh api "repos/$packages_repo/commits/main" --jq .sha 2>/dev/null) || packages_sha=""
  [[ "$packages_sha" =~ ^[0-9a-f]{40}$ ]] || die "cannot read $packages_repo main's head to pin the image's packages"
  jupyter_payload=$(gh api "repos/$packages_repo/releases" --paginate \
    --jq '[.[] | select(.draft | not) | select(.tag_name | startswith("jupyter-payload"))] | first | .tag_name' 2>/dev/null) || jupyter_payload=""
  [ -n "$jupyter_payload" ] && [ "$jupyter_payload" != null ] || die "no jupyter-payload release in $packages_repo"
  image_identity="ports=$ports_sha packages=$packages_sha jupyter=$jupyter_payload"
}
reuse_native_why=""
if [ "$pins_only" = 0 ] && [ "$resume" = 0 ] && [ "$validate" = 0 ] && [ -z "$image_release" ]; then
  resolve_image_inputs
fi
if [ "$pins_only" = 0 ] && [ "$resume" = 0 ] && [ "$validate" = 0 ] && [ "$rebuild_native" = 0 ]; then
  reuse_note=""
  if [ -z "$kernel_wasm_release" ] && [ "$(pin_of .kernelWasm.rev)" = "$kernel_sha" ] && pin_release_ok .kernelWasm kernel-wasm.wasm kernel-wasm.wasm.sha256; then
    verify_kernel_full_tier
    kernel_wasm_release="$(pin_of .kernelWasm.releaseRepo)@$(pin_of .kernelWasm.release)"
    reuse_kernel=1
    reuse_note="kernel wasm $kernel_wasm_release"
    host_assets=""
    for target in aarch64-apple-darwin x86_64-unknown-linux-gnu aarch64-unknown-linux-gnu; do
      host_assets="$host_assets yurt-desktop-host-$target.tar.gz yurt-desktop-host-$target.tar.gz.sha256"
    done
    cli_assets_pinned=""
    for asset in $(pin_of '.yurtCli.assets | .[]?'); do cli_assets_pinned="$cli_assets_pinned $asset $asset.sha256"; done
    if [ "$browser_only" = 0 ] && [ -z "$host_release" ] && [ -z "$cli_release" ] && [ -z "$image_release" ] \
      && [ "$(pin_of .desktopHost.rev)" = "$sandbox_sha" ] && [ "$(pin_of .yurtCli.rev)" = "$sandbox_sha" ] \
      && [ "$(pin_of .desktopHost.kernelRev)" = "$kernel_sha" ] && [ "$(pin_of .image.rev)" = "$ports_sha" ] \
      && [ -n "$image_identity" ] && [ "$(pin_of .desktopHost.testedImage)" = "$image_identity" ] \
      && pin_release_ok .yurtCli $cli_assets_pinned && pin_release_ok .desktopHost $host_assets \
      && ! native_inputs_changed "$pin_release_created"; then
      host_release="$(pin_of .desktopHost.releaseRepo)@$(pin_of .desktopHost.release)"
      cli_release="$(pin_of .yurtCli.releaseRepo)@$(pin_of .yurtCli.release)"
      reuse_native=1
      reuse_note="$reuse_note, host $host_release, CLI $cli_release"
    else
      reuse_native_why="[3] builds: the pins, the image (its inputs, or the ones the host was tested with) or its releases differ, or release-native.yml or an action it uses changed since the host was built (or could not be read)"
      say "reuse   $reuse_native_why"
    fi
  fi
  if [ "$reuse_kernel" = 1 ]; then
    say "reuse   $reuse_note (pins.json holds this build; --rebuild-native builds them again)"
  else
    say "reuse   none: the kernel wasm and native releases are built (kernel rev differs from pins.json, or they are named by hand)"
  fi
fi
build_image=$([ -z "$image_release" ] && echo 1 || echo 0)
kernel_wasm_repo=$(release_repo "${kernel_wasm_release:-$sandbox_repo@x}")
kernel_wasm_release=$(release_tag "${kernel_wasm_release:-kernel-wasm-$train}")
image_repo=$(release_repo "${image_release:-$ports_repo@x}")
image_release=$(release_tag "${image_release:-playground-image-$train}")
if [ "$build_image" = 1 ]; then
  seal_repo=$ports_repo
  seal_release=python-seal-$train
elif [ -n "$seal_release" ]; then
  seal_repo=$(release_repo "$seal_release")
  seal_release=$(release_tag "$seal_release")
fi
host_repo=$(release_repo "${host_release:-$sandbox_repo@x}")
host_release=$(release_tag "${host_release:-desktop-host-$train}")
cli_repo=$(release_repo "${cli_release:-$sandbox_repo@x}")
cli_release=$(release_tag "${cli_release:-yurt-cli-$train}")

# ---- where the image builds ([2]) -----------------------------------------
# yurt-ports' release-playground-image.yml refuses, from main, any ports or
# kernel commit outside their repositories' main history: a job on main's
# ref can write the cache every release restores. Such commits build from a
# validate/<train> branch instead, which can write only its own scope, and
# publish nothing. Decided when the train starts (so a real train stops
# before its first dispatch) and recorded in the state file.
image_ref=main
image_publish=true
# on_main DIR SHA: SHA is in the history of DIR's origin/main.
# A missing checkout or a failed fetch stops the train: it says nothing
# about the commit, and must not pass for "off main".
on_main() {
  git -C "$1" rev-parse --git-dir >/dev/null 2>&1 \
    || die "no checkout at $1 to check $2 against its main; clone it there or set its *_ROOT variable"
  git -C "$1" fetch -q origin main 2>/dev/null || die "could not fetch origin main in $1"
  git -C "$1" merge-base --is-ancestor "$2" origin/main 2>/dev/null
}
# kernel_ok: the kernel commit is one a real train may take: on main, or for a
# kernel-only train, fixes on the pinned kernel (a train that resumes has
# compared it with the pins already).
kernel_ok() {
  if on_main "$kernel_dir" "$kernel_sha"; then [ "$kernel_only" = 0 ] && return 0; fi
  [ "$kernel_only" = 1 ] && kernel_fixes_only "$kernel_dir" "$kernel_sha" "${pinned_kernel:-}"
}
decide_image_ref() {
  local off_main=""
  on_main "$ports_dir" "$ports_sha" || off_main="yurt-ports $ports_sha (checkout: $ports_dir)"
  on_main "$kernel_dir" "$kernel_sha" || off_main="${off_main:+$off_main, }yurtos-kernel $kernel_sha (checkout: $kernel_dir)"
  image_ref=main
  image_publish=true
  [ -n "$off_main" ] || return 0
  [ "$validate" = 1 ] || die "not in main's history: $off_main. A train's image builds only from both mains; rehearse it with --validate"
  image_ref=validate/$train
  image_publish=false
  say "image   built from yurt-ports $image_ref, not published ($off_main not on main); [3] tests against the pinned image"
}
if [ "$pins_only" = 0 ] && [ "$build_image" = 1 ] && [ "$resume" = 0 ]; then
  decide_image_ref
  if [ "$image_ref" != main ] && gh api "repos/$ports_repo/git/refs/heads/$image_ref" >/dev/null 2>&1; then
    die "$ports_repo still has the branch $image_ref from an unfinished rehearsal; resume it ($(resume_command)), or delete it (gh api -X DELETE repos/$ports_repo/git/refs/heads/$image_ref)"
  fi
fi

# ---- where the host and CLI build ([3]) -----------------------------------
# yurt-sandbox's release-native.yml builds, from main, only sandbox and
# kernel commits in their repositories' main history (it builds both).
# Other commits build from a validate/<train> branch instead, and publish
# nothing. Decided when the train starts, for every train that dispatches
# (so a real train with either commit off main stops before its first
# dispatch, [1] included, whether or not it builds an image), and recorded
# in the state file (a resumed train from before that record decides when
# it resumes).
native_ref=main
native_publish=true
decide_native_ref() {
  local off_main=""
  on_main "$sandbox_dir" "$sandbox_sha" || off_main="yurt-sandbox $sandbox_sha (checkout: $sandbox_dir)"
  if ! kernel_ok; then
    # Not rehearsed either: the kernel release it would cut is permanent.
    [ "$kernel_only" = 0 ] || die "yurtos-kernel $kernel_sha (checkout: $kernel_dir) is not only kernel fixes on the pinned kernel, which is all that --kernel-only takes"
    off_main="${off_main:+$off_main, }yurtos-kernel $kernel_sha (checkout: $kernel_dir)"
  fi
  native_ref=main
  native_publish=true
  [ -n "$off_main" ] || return 0
  [ "$validate" = 1 ] || die "not in main's history: $off_main. A train's host and CLI build only from both mains; rehearse it with --validate"
  native_ref=validate/$train
  native_publish=false
  say "native  built from yurt-sandbox $native_ref, not published ($off_main not on main)"
}
# check_repack_sources: yurt-sandbox's sources are those the binaries a
# kernel-only train repacks were built from (binaries_sandbox_sha, from their
# release's notes). The paths are the ones yurt-sandbox's
# scripts/repack-desktop-host.sh compares, which refuses in [3]: too late, [1]
# has cut a permanent kernel release by then. That script stays the authority;
# when its list changes, change this one.
check_repack_sources() {
  local changed
  on_main "$sandbox_dir" "$binaries_sandbox_sha" \
    || die "yurt-sandbox $binaries_sandbox_sha, which the binaries of desktop-host-$reuse_train were built from, is not in yurt-sandbox main's history (checkout: $sandbox_dir): cut a full train"
  changed=$(git -C "$sandbox_dir" diff --name-only --no-renames "$binaries_sandbox_sha" "$sandbox_sha" -- \
    src vendor .cargo Cargo.toml Cargo.lock rust-toolchain.toml \
    scripts/build-desktop-host.sh scripts/precompile-release-aot.sh) \
    || die "cannot compare yurt-sandbox $binaries_sandbox_sha with $sandbox_sha in $sandbox_dir. Nothing was dispatched"
  [ -z "$changed" ] \
    || die "yurt-sandbox's sources changed since $binaries_sandbox_sha, which the binaries of desktop-host-$reuse_train were built from, so [3] could not repack them: cut a full train, or name an earlier yurt-sandbox commit with --sandbox-sha. Nothing was dispatched. Changed by $sandbox_sha:
$changed"
}
# A browser-only train has no [3], but its kernel wasm is published and
# pinned all the same: a real one builds only a kernel commit on main, as
# decide_native_ref (and, with an image to build, decide_image_ref) holds
# every full train to -- with a hand-cut image nothing else would.
if [ "$pins_only" = 0 ] && [ "$resume" = 0 ] && [ "$browser_only" = 1 ] && [ "$validate" = 0 ]; then
  on_main "$kernel_dir" "$kernel_sha" \
    || die "not in main's history: yurtos-kernel $kernel_sha (checkout: $kernel_dir). A train's kernel wasm builds only from main; rehearse it with --validate"
fi
if [ "$pins_only" = 0 ] && [ "$resume" = 0 ] && [ "$browser_only" = 0 ] && [ "$reuse_native" = 0 ]; then
  decide_native_ref
  [ "$kernel_only" = 0 ] || check_repack_sources
  if [ "$native_ref" != main ] && gh api "repos/$sandbox_repo/git/refs/heads/$native_ref" >/dev/null 2>&1; then
    die "$sandbox_repo still has the branch $native_ref from an unfinished rehearsal; resume it ($(resume_command)), or delete it (gh api -X DELETE repos/$sandbox_repo/git/refs/heads/$native_ref)"
  fi
fi

# [2]'s smoke installs the CLI pins.json records today (not the train's
# own, cli_release, which [3] publishes and [4] pins), its amd64 .deb, and
# the image workflow refuses a yurt_cli_release without that .deb's sha256
# (yurt_cli_sha256). Read them from pins.json before the state file is
# written and before [1] spends a run, and stop on a missing or malformed
# digest rather than dispatch an empty one. They are read on every run, a
# --resume included, since the state file does not record them.
pinned_cli_for_image() {
  local pins=$root/artifacts/pins.json linux=x86_64-unknown-linux-gnu asset
  [ -f "$pins" ] || die "no $pins to read [2]'s smoke CLI from"
  read_pin() { jq -r --arg t "$linux" "$1 // empty" "$pins" 2>/dev/null \
    || die "artifacts/pins.json: cannot read $1 for [2]'s smoke CLI"; }
  smoke_cli_release=$(read_pin '.yurtCli.release?')
  smoke_cli_repo=$(read_pin '.yurtCli.releaseRepo?')
  smoke_cli_repo=${smoke_cli_repo:-$packages_repo}
  asset=$(read_pin '.yurtCli.assets?[$t]?')
  smoke_cli_sha256=$(read_pin '.yurtCli.sha256?[$t]?')
  [ -n "$smoke_cli_release" ] || die "artifacts/pins.json names no yurtCli.release for [2]'s smoke"
  # The digest must be the .deb's the smoke downloads, not a tarball's.
  [[ "$asset" == yurt_*_amd64.deb ]] \
    || die "artifacts/pins.json yurtCli.assets[\"$linux\"] is '$asset', not the amd64 .deb [2]'s smoke installs"
  [[ "$smoke_cli_sha256" =~ ^[0-9a-f]{64}$ ]] \
    || die "artifacts/pins.json has no sha256 (64 lowercase hex) for $smoke_cli_release's $asset (yurtCli.sha256[\"$linux\"]); [2] needs it as yurt_cli_sha256"
}
if [ "$pins_only" = 0 ] && [ "$build_image" = 1 ] \
  && { [ "$resume" = 0 ] || [ "$(jq -r '.steps.image.conclusion // empty' "$state")" != success ]; }; then
  pinned_cli_for_image
fi

# ---- SDK drift: the guest SDK this kernel rev pins -------------------------
# Before the state file and the first dispatch, for the kernel sha the train
# takes (not on a --resume: the train started with its answer; not with
# --pins-only, which builds nothing). Any DRIFT row (or a row it could not
# read) stops the train unless --accept-sdk-drift "<reason>" was given; the
# reason and the rows go into the state file. WARN rows (unreleased work on
# the SDK inputs' main) are printed and stop nothing. See
# scripts/lib/sdk-drift.sh.
sdk_drift_report=""
sdk_drift_found=0
sdk_drift_warn=0
if [ "$pins_only" = 0 ] && [ "$resume" = 0 ]; then
  row() {
    case $1 in drift|unknown) sdk_drift_found=1 ;; warn) sdk_drift_warn=1 ;; esac
    local mark
    case $1 in ok) mark="ok    " ;; drift) mark="DRIFT " ;; warn) mark="WARN  " ;; info) mark="info  " ;; *) mark="?     " ;; esac
    sdk_drift_report+=$(printf '%s  %-20s %-34s %-34s %s' "$mark" "$2" "$3" "$4" "${5:-}")$'\n'
  }
  detail() { sdk_drift_report+="          $1"$'\n'; }
  sdk_drift_rows "$kernel_sha"
  # A hand-cut image (--image-release) was built with whatever SDK it was
  # built with: only the kernel's lock is checked here.
  [ "$build_image" = 1 ] \
    || row info "image sdk" "$(release_tag "$image_release")" "-" "a hand-cut image: its own guest SDK is not checked, only the kernel's toolchain/sdk.lock"
  if [ "$sdk_drift_found" = 0 ] && [ "$sdk_drift_warn" = 1 ]; then
    printf '%s' "$sdk_drift_report" >&2
    say "sdk     no drift (the WARN rows are unreleased work on the SDK inputs' main; they do not stop the train)"
  elif [ "$sdk_drift_found" = 0 ] && [ "$build_image" = 0 ]; then
    # The rows, for the note on the hand-cut image's SDK.
    printf '%s' "$sdk_drift_report" >&2
    say "sdk     no drift in the kernel's lock (the hand-cut image's own SDK is not checked)"
  elif [ "$sdk_drift_found" = 0 ]; then
    say "sdk     no drift: the guest SDK kernel ${kernel_sha:0:12} pins is the newest release, lacks no change on its inputs' main, and its syscall ids agree"
  elif [ -n "$accept_sdk_drift" ]; then
    printf '%s' "$sdk_drift_report" >&2
    say "sdk     DRIFT accepted (--accept-sdk-drift): $accept_sdk_drift"
  else
    printf '%s' "$sdk_drift_report" >&2
    for remedy in ${sdk_drift_remedies[@]+"${sdk_drift_remedies[@]}"}; do echo "  $remedy" >&2; done
    die "the guest SDK kernel ${kernel_sha:0:12} pins has drifted (the DRIFT and ? rows above; what clears each is listed above): fix that first, or run the train anyway with --accept-sdk-drift \"<reason>\" (recorded in the state file). Nothing was dispatched"
  fi
fi

if [ "$pins_only" = 0 ]; then
mkdir -p "$state_dir"
state=$state_dir/$train.json
if [ "$resume" = 1 ]; then
  [ -f "$state" ] || die "nothing to resume: $state"
else
  [ -f "$state" ] && die "$state exists; --resume it, or pick --train"
  jq -n --arg train "$train" --arg kernel "$kernel_sha" --arg ports "$ports_sha" --arg sandbox "$sandbox_sha" \
    --arg image "$image_release" --arg image_repo "$image_repo" --argjson build_image "$build_image" --argjson validate "$validate" \
    --arg seal "${seal_release:-}" --arg seal_repo "${seal_repo:-}" --argjson browser_only "$browser_only" \
    --arg reuse_kernel "$([ "$reuse_kernel" = 1 ] && echo "$kernel_wasm_repo@$kernel_wasm_release")" \
    --arg reuse_host "$([ "$reuse_native" = 1 ] && echo "$host_repo@$host_release")" \
    --arg native_why "$reuse_native_why" \
    --arg packages_sha "$packages_sha" --arg jupyter "$jupyter_payload" --arg tested_image "$image_identity" \
    --argjson unverified "$allow_unverified_kernel" --arg reuse_train "$reuse_train" \
    --arg reuse_cli "$([ "$reuse_native" = 1 ] && echo "$cli_repo@$cli_release")" \
    '{train:$train, kernel_sha:$kernel, ports_sha:$ports, sandbox_sha:$sandbox, image_release:$image, image_repo:$image_repo,
      seal_release:$seal, seal_repo:$seal_repo, build_image:($build_image == 1), validate:$validate,
      browser_only:($browser_only == 1),
      steps:(if $jupyter == "" then {} else {image: {jupyter_payload_release: $jupyter}} end)}
      + (if $reuse_train == "" then {} else {reuse_train: $reuse_train} end)
      + (if $unverified == 1 then {allow_unverified_kernel: true} else {} end)
      + (if $packages_sha == "" then {} else {packages_sha: $packages_sha, tested_image: $tested_image} end)
      + (if $reuse_kernel == "" then {} else {reuse: ({kernel_wasm: $reuse_kernel}
          + (if $native_why == "" then {} else {native_built_because: $native_why} end)
          + (if $reuse_host == "" then {} else {desktop_host: $reuse_host, yurt_cli: $reuse_cli} end))} end)' \
    > "$state"
  if [ "$sdk_drift_found" = 1 ]; then
    tmp=$(mktemp)
    jq --arg reason "$accept_sdk_drift" --arg rows "$sdk_drift_report" \
      '.sdk_drift = {accepted: $reason, rows: ($rows | rtrimstr("\n") | split("\n"))}' "$state" > "$tmp" \
      && mv "$tmp" "$state" \
      || { rm -f "$tmp" "$state"; die "could not record the accepted SDK drift in $state; nothing was dispatched, start the train again"; }
  fi
fi
# The opt-out is part of the train: a --resume keeps it (and says so in the PR).
[ "$(jq -r '.allow_unverified_kernel // false' "$state")" != true ] || allow_unverified_kernel=1
step_get() { jq -r ".steps[\"$1\"].$2 // empty" "$state"; }
step_set() { local tmp; tmp=$(mktemp); jq ".steps[\"$1\"].$2 = $3" "$state" > "$tmp" && mv "$tmp" "$state"; }
# The image's ref: a new train's, decided above; a resumed train's, the one
# recorded when it started (a state file from before this record decides
# at [2]).
if [ "$build_image" = 1 ]; then
  if [ "$resume" = 0 ]; then
    step_set image ref "\"$image_ref\""
  elif [ -n "$(step_get image ref)" ]; then
    image_ref=$(step_get image ref)
    [ "$image_ref" = main ] || image_publish=false
  fi
fi
# The host and CLI's ref, the same way; a resumed train whose state file
# predates this record (and whose [3] has not run) decides now, before any
# dispatch. A browser-only train has no [3].
if [ "$browser_only" = 1 ]; then
  :
elif [ "$reuse_native" = 1 ]; then
  # Nothing to build: [3] is done, and was never dispatched.
  step_set native conclusion '"success"'
  step_set native reused true
elif [ "$resume" = 0 ]; then
  step_set native ref "\"$native_ref\""
elif [ -n "$(step_get native ref)" ]; then
  native_ref=$(step_get native ref)
  [ "$native_ref" = main ] || native_publish=false
elif [ "$(step_get native conclusion)" != success ]; then
  decide_native_ref
  step_set native ref "\"$native_ref\""
fi

# ---- one automatic rerun of a failed run ----------------------------------
# Most failed runs of past trains (a flaky host test, a runner lost, an image
# smoke that passed on the next try) went green on a plain rerun, and each
# cost 1.8-2.5 h of waiting for a person. A run that failed is rerun ONCE
# (`gh run rerun --failed`, the same run id, attempt 2), recorded in the state
# file and printed; a second failure stops the train as before. Never rerun:
#   - a run that did not conclude failure or timed_out (cancelled: someone
#     stopped it; startup_failure: the workflow file is broken);
#   - a run with a failed step that is a deterministic refusal (the inputs
#     gate, the trust gate, the checkout-is-the-commit gates, the release
#     resolution, the precompiled-set check): the same inputs refuse again;
#   - a run whose publish may have happened: a job named publish or release
#     that was not skipped, or any step called Publish* that succeeded. The
#     publish jobs create the train's GitHub releases, and a second attempt
#     would race a half-published tag; the train stops and a person looks;
#   - a run that was already rerun: attempt > 1 (by a person, or by this
#     script before a --resume) or already in the state file's auto_reruns.
# Also the steps that fetch a release by name (a missing release or asset is
# the same on every attempt) and the kernel tier gate.
deterministic_refusal_steps='sandbox_sha supports xz|Inputs are well-formed|Is this run trusted|The train to repack|Repack the host tarball|requested commit|checkouts are the requested|Resolve the kernel-v|carry the precompiled set|Require the full CI tier|Download yurt_kernel.wasm|Fetch the kernel wasm and playground image|Fetch the playground image of this train|Fetch the pinned|Install the yurt CLI the image is smoked with|Read pins'
step_append_rerun() { # step json
  local tmp; tmp=$(mktemp)
  jq --arg s "$1" --argjson v "$2" '.steps[$s].auto_reruns = ((.steps[$s].auto_reruns // []) + [$v])' "$state" > "$tmp" && mv "$tmp" "$state"
}
# rerun_blocker STEP REPO RUN_ID: prints why the run must not be rerun, or
# nothing when it may be. Fails closed: an unreadable run is not rerun.
rerun_blocker() {
  local step=$1 repo=$2 run_id=$3 info
  info=$(gh run view "$run_id" --repo "$repo" --json status,conclusion,attempt,jobs 2>/dev/null) || { echo "could not read the run"; return; }
  jq -e . >/dev/null 2>&1 <<<"$info" || { echo "could not read the run"; return; }
  if [ "$(jq --arg s "$step" --argjson id "$run_id" '[(.steps[$s].auto_reruns // [])[] | select(.run_id == $id)] | length' "$state")" != 0 ]; then
    echo "already rerun automatically once (state file: $step.auto_reruns)"; return
  fi
  # A capture whose snapshot-<kind>-<train> release already exists would
  # publish a different file under a tag that holds another ("already exists
  # and does not hold this snapshot"): the rerun is refused at publish too.
  # Fail closed: an unreadable release list is not rerun.
  if [ "$step" = snapshots ]; then
    local tags
    tags=$(gh api "repos/$repo/releases" --paginate --jq '.[].tag_name' 2>/dev/null) || { echo "could not list the snapshot releases"; return; }
    local prefix found=0
    # The tags release-snapshot.ts publishes: RELEASE_KINDS' tagPrefix, then
    # the train (tests/release_playground_test.ts keeps this list equal to it).
    for prefix in snapshot- snapshot-tablet- snapshot-go- snapshot-playwright- snapshot-rust- snapshot-notebook-; do
      grep -qxF "$prefix$train" <<<"$tags" && found=1
    done
    if [ "$found" = 1 ]; then
      echo "a snapshot-*-$train release already exists: a recapture is refused at publish (it does not hold the new file)"; return
    fi
  fi
  jq -r --arg det "$deterministic_refusal_steps" '
    def failed: select(.conclusion == "failure" or .conclusion == "timed_out");
    if (.status != "completed") or ((.conclusion // "") | IN("failure", "timed_out") | not) then
      "the run concluded \(.conclusion // .status) (only failure and timed_out are rerun)"
    elif (.attempt // 1) > 1 then
      "attempt \(.attempt) already ran (a rerun happened before)"
    elif ([.jobs[]? | select(.name | test("^(publish|release)$")) | select((.conclusion // "") != "skipped")] | length) > 0 then
      "a publish job ran: a rerun could publish twice"
    elif ([.jobs[]?.steps[]? | select((.name | startswith("Publish")) and .conclusion == "success")] | length) > 0 then
      "a Publish step succeeded: a rerun could publish twice"
    elif ([.jobs[]?.steps[]? | failed | select(.name | test($det))] | length) > 0 then
      "a deterministic refusal failed (\([.jobs[]?.steps[]? | failed | select(.name | test($det)) | .name] | join(", "))): the same inputs refuse again"
    else empty end' <<<"$info"
}
# wait_attempt REPO RUN_ID: wait until the run reports attempt >= 2 (a rerun
# starts a new attempt; a watch begun before it registers would see attempt
# 1's failure again). Prints the attempt.
wait_attempt() {
  local repo=$1 run_id=$2 tries=0 attempt
  while :; do
    attempt=$(gh run view "$run_id" --repo "$repo" --json attempt --jq .attempt 2>/dev/null || echo 1)
    [ "${attempt:-1}" -ge 2 ] 2>/dev/null && break
    tries=$((tries + 1))
    [ "$tries" -lt 24 ] || return 1
    sleep "${YURT_RERUN_POLL_SECONDS:-5}"
  done
  echo "$attempt"
}
# rerun_once STEP REPO RUN_ID: rerun the failed jobs of a run and wait for
# the new attempt. Returns 0 when it passes. The caller has checked
# rerun_blocker. The rerun is recorded once the API accepted it (a refused
# call burns nothing); a train killed between the call and the record
# resumes into attempt 2, which rerun_blocker never reruns.
rerun_once() {
  local step=$1 repo=$2 run_id=$3 failed_jobs record attempt
  failed_jobs=$(gh run view "$run_id" --repo "$repo" --json jobs \
    --jq '[.jobs[] | select(.conclusion == "failure" or .conclusion == "timed_out") | .name]')
  record=$(jq -n --argjson id "$run_id" --argjson jobs "${failed_jobs:-[]}" --arg url "https://github.com/$repo/actions/runs/$run_id/attempts/1" \
    '{run_id: $id, attempt: 1, failed_jobs: $jobs, url: $url}')
  say "AUTOMATIC RERUN of $repo run $run_id (attempt 1 failed: $(jq -r 'join(", ")' <<<"${failed_jobs:-[]}")); the one rerun this run gets"
  gh run rerun "$run_id" --repo "$repo" --failed >/dev/null \
    || die "could not rerun $repo run $run_id (attempt 1: https://github.com/$repo/actions/runs/$run_id/attempts/1); nothing recorded, so a --resume may try again"
  step_append_rerun "$step" "$record" || die "could not record the rerun of run $run_id in $state"
  attempt=$(wait_attempt "$repo" "$run_id") \
    || die "the rerun of $repo run $run_id never started (attempt 1: https://github.com/$repo/actions/runs/$run_id/attempts/1)"
  say "watch the rerun (attempt $attempt): https://github.com/$repo/actions/runs/$run_id/attempts/$attempt"
  gh run watch "$run_id" --repo "$repo" --exit-status >/dev/null
}

# pr_checks_runs: the workflow run ids the pin PR's checks come from.
pr_checks_runs() { # PR_URL
  gh pr checks "$1" --repo YurtOS/yurt-playground --json name,bucket,link 2>/dev/null \
    | jq -r '[.[] | .link | capture("/actions/runs/(?<id>[0-9]+)")? | .id] | unique | .[]'
}
# wait_pr_checks_rerun PR_URL RUN_ID...: after the rerun of these runs began
# (wait_attempt saw attempt 2), wait until none of their checks on the PR
# still reports attempt 1's failure: the PR's check list lags the run's, and
# a `gh pr checks --watch --fail-fast` begun in that gap exits at once on the
# stale failure. Bounded; returns 1 when they never left the failed state.
wait_pr_checks_rerun() {
  local pr=$1 tries=0 checks stale; shift
  while :; do
    # A gh error is not an answer: still stale, keep polling (bounded).
    if checks=$(gh pr checks "$pr" --repo YurtOS/yurt-playground --json name,bucket,link 2>/dev/null); then
      stale=$(jq -r --arg ids " $* " '[.[]? | select(.bucket == "fail")
        | select((.link | capture("/actions/runs/(?<id>[0-9]+)")? | .id) as $r | $r != null and ($ids | contains(" \($r) ")))] | length' <<<"$checks" 2>/dev/null) || stale=1
    else
      stale=1
    fi
    [ "${stale:-1}" = 0 ] && return 0
    tries=$((tries + 1))
    [ "$tries" -lt 24 ] || return 1
    sleep "${YURT_RERUN_POLL_SECONDS:-5}"
  done
}
# pr_checks_rerunnable PR_URL HEAD_SHA: after the first failure (--fail-fast
# returns at the first failed check, with the PR's other runs still going),
# wait for every run of the PR's checks to complete, then print the run ids
# of the failed checks that may be rerun, one per line. A cancelled check, a
# run that is on attempt > 1 (a person reran it) and a run already in
# pins_pr.auto_reruns for this head commit are not; if any failed check is
# not, nothing is rerun (that check would keep the PR red, so a rerun of the
# others is wasted CI). Otherwise prints the reason and returns 1.
pr_checks_rerunnable() {
  local pr=$1 sha=$2 checks id ids="" skipped=""
  for id in $(pr_checks_runs "$pr"); do
    gh run watch "$id" --repo YurtOS/yurt-playground >/dev/null 2>&1 || true
  done
  checks=$(gh pr checks "$pr" --repo YurtOS/yurt-playground --json name,bucket,link 2>/dev/null) || { echo " could not read the checks"; return 1; }
  jq -e . >/dev/null 2>&1 <<<"$checks" || { echo " could not read the checks"; return 1; }
  if [ "$(jq '[.[] | select(.bucket == "cancel")] | length' <<<"$checks")" != 0 ]; then
    echo " a check was cancelled"; return 1
  fi
  for id in $(jq -r '[.[] | select(.bucket == "fail") | .link | capture("/actions/runs/(?<id>[0-9]+)")? | .id] | unique | .[]' <<<"$checks"); do
    if [ "$(jq --arg sha "$sha" --argjson id "$id" '[(.steps.pins_pr.auto_reruns // [])[] | select(.run_id == $id and .head_sha == $sha)] | length' "$state")" != 0 ]; then
      skipped="$skipped run $id already rerun automatically;"; continue
    fi
    if [ "$(gh run view "$id" --repo YurtOS/yurt-playground --json attempt --jq '.attempt // 1' 2>/dev/null || echo 2)" != 1 ]; then
      skipped="$skipped run $id is past attempt 1;"; continue
    fi
    ids="$ids $id"
  done
  [ -z "$skipped" ] || { echo "$skipped"; return 1; }
  [ -n "$ids" ] || { echo " no failed check is a workflow run"; return 1; }
  echo $ids
}

failed_native_attempt() {
  gh run view "$1" --repo "$2" --json status,conclusion,attempt |
    jq -er 'select(.status == "completed" and
      (.conclusion | IN("failure", "timed_out", "cancelled", "startup_failure")))
      | .attempt | select(type == "number" and . >= 1)'
}

# The native publisher can reuse an existing host only on the same run.
# Look for releases (including drafts) from any attempt. A publish job
# can fail its preflight without creating anything, or a later attempt
# can skip it entirely. Neither conclusion tells us what was uploaded.
check_native_recovery() {
  local step=$1 repo=$2 run_id=$3 tags attempt latest
  [ "$step" = native ] && [ "$native_publish" = true ] || return 0
  # The release list omits drafts for users without push access.
  [ "$(gh api "repos/$repo" --jq .permissions.push)" = true ] ||
    die "Cannot confirm draft visibility. Resume with push access to $repo."
  attempt=$(failed_native_attempt "$run_id" "$repo") ||
    die "Native run $run_id changed or is still active; check its status, then $(resume_command)"
  tags=$(gh api "repos/$repo/releases" --paginate --jq '.[].tag_name') ||
    die "cannot check native releases for $train; retry $(resume_command)"
  latest=$(failed_native_attempt "$run_id" "$repo") && [ "$latest" = "$attempt" ] ||
    die "Native run $run_id changed or is still active; check its status, then $(resume_command)"
  if grep -Fxq -e "desktop-host-$train" -e "yurt-cli-$train" <<<"$tags"; then
    die "Native run $run_id has existing releases or drafts for $train. Inspect both tags and resolve any interrupted drafts. For a host-only release run gh run rerun $run_id --repo $repo --failed, then $(resume_command) after success. If rebuilt assets differ, use a fresh train. A new run cannot reuse the host."
  fi
}

# ---- dispatch + watch one workflow by correlation id ---------------------
# gh workflow run returns nothing; the run is found by the id stamped in its
# run-name (the workflows set run-name from the correlation_id input).
dispatch_and_watch() {
  local step=$1 repo=$2 workflow=$3; shift 3
  local ref=main
  if [ "${1:-}" = "--ref" ]; then
    ref=$2
    shift 2
  fi
  local kernel_sha_to_resolve=""
  if [ "${1:-}" = "--resolve-kernel-release" ]; then
    kernel_sha_to_resolve=$2
    shift 2
  fi
  local run_id
  run_id=$(step_get "$step" run_id)
  # A recorded run that finished without success (failed, cancelled) is
  # redispatched unless the original native publication must be recovered.
  if [ -n "$run_id" ]; then
    local status
    status=$(gh run view "$run_id" --repo "$repo" --json status,conclusion --jq '"\(.status)/\(.conclusion)"')
    case $status in
      completed/success) ;;
      completed/*)
        check_native_recovery "$step" "$repo" "$run_id"
        say "run $run_id ended ${status#completed/}; dispatching again"; run_id="" ;;
    esac
  fi
  if [ -z "$run_id" ]; then
    if [ -n "$kernel_sha_to_resolve" ]; then
      local kernel_release
      kernel_release=$(kernel_release_for "$kernel_dir" "$kernel_sha_to_resolve")
      say "kernel release $kernel_release"
      set -- "$@" -f "kernel_release=$kernel_release"
    fi
    local cid="" limit=20 dispatch_error
    if [ "$step" = native ] && [ "$native_publish" = true ]; then
      cid=$(step_get native correlation_id)
    fi
    if [ -n "$cid" ] && [ -z "$(step_get native run_id)" ]; then
      say "recovering $workflow dispatch ($cid)"
      limit=100
    else
      cid="rel-$(date -u +%Y%m%dT%H%M%SZ)-$RANDOM$RANDOM"
      if [ "$step" = native ] && [ "$native_publish" = true ]; then
        # Save the lookup key before GitHub can accept the dispatch. Replace
        # a previous failed run and its correlation ID together.
        local tmp; tmp=$(mktemp "$state.XXXXXX")
        jq --arg cid "$cid" '.steps.native |= (.run_id = null | .correlation_id = $cid)' "$state" >"$tmp" && mv "$tmp" "$state" ||
          die "could not record native dispatch in $state"
      fi
      say "dispatch $repo $workflow on $ref ($cid)"
      if [ "$step" = native ] && [ "$native_publish" = true ]; then
        if ! dispatch_error=$(gh workflow run "$workflow" --repo "$repo" --ref "$ref" "$@" -f "correlation_id=$cid" 2>&1); then
          if [[ "$dispatch_error" == *"(HTTP 422)"* || "$dispatch_error" == *"HTTP 422:"* ]]; then
            step_set native correlation_id null
            die "$dispatch_error; GitHub refused the dispatch. Correct the inputs, then $(resume_command)"
          fi
          die "$dispatch_error; $(resume_command) will look for the original dispatch ($cid)"
        fi
      else
        gh workflow run "$workflow" --repo "$repo" --ref "$ref" "$@" -f "correlation_id=$cid"
      fi
    fi
    local tries=0
    # The run takes seconds to appear; the tests' stub gh has it at once and
    # sets YURT_RELEASE_POLL_SECS=0 (every dispatch here paid 5 s in them).
    while [ -z "$run_id" ]; do
      sleep "${YURT_RELEASE_POLL_SECS:-5}"
      run_id=$(gh run list --repo "$repo" --workflow "$workflow" --limit "$limit" \
        --json databaseId,displayTitle --jq ".[] | select(.displayTitle | contains(\"$cid\")) | .databaseId" | head -1)
      tries=$((tries + 1))
      if [ -z "$run_id" ] && [ "$tries" -ge 24 ]; then
        if [ "$step" = native ] && [ "$native_publish" = true ]; then
          die "No native run found for $cid. Inspect $repo Actions before retrying. Record its run ID in .steps.native.run_id in $state, or clear .steps.native.correlation_id only if no dispatch happened, then $(resume_command)"
        fi
        die "the run for $cid never appeared"
      fi
    done
    step_set "$step" run_id "$run_id"
    step_set "$step" correlation_id "\"$cid\""
  fi
  say "watch $workflow run $run_id  (https://github.com/$repo/actions/runs/$run_id)"
  if gh run watch "$run_id" --repo "$repo" --exit-status >/dev/null; then
    step_set "$step" conclusion '"success"'
    return
  fi
  local why; why=$(rerun_blocker "$step" "$repo" "$run_id")
  if [ -n "$why" ]; then
    step_set "$step" conclusion '"failure"'
    check_native_recovery "$step" "$repo" "$run_id"
    die "$workflow run $run_id failed; fix it, then $(resume_command) (the step reruns). Not rerun automatically: $why"
  fi
  if rerun_once "$step" "$repo" "$run_id"; then
    step_set "$step" conclusion '"success"'
    say "$workflow run $run_id passed on its automatic rerun (recorded in $state)"
  else
    step_set "$step" conclusion '"failure"'
    check_native_recovery "$step" "$repo" "$run_id"
    die "$workflow run $run_id failed twice (attempt 1: https://github.com/$repo/actions/runs/$run_id/attempts/1, attempt 2: https://github.com/$repo/actions/runs/$run_id/attempts/2); fix it, then $(resume_command) (the step reruns)"
  fi
}

# A rehearsal publishes too (prereleases, see --validate): the runs test
# against the train's own artifacts either way.


# [1] the kernel wasm (reused: nothing to build)
kernel_unverified_args=()
[ "$allow_unverified_kernel" = 0 ] || kernel_unverified_args=(-f allow_unverified_kernel=true)
if [ "$reuse_kernel" = 1 ]; then
  step_set kernel_wasm conclusion '"success"'
  step_set kernel_wasm reused true
fi
if [ "$(step_get kernel_wasm conclusion)" != success ]; then
  dispatch_and_watch kernel_wasm "$sandbox_repo" release-kernel-wasm.yml \
    --resolve-kernel-release "$kernel_sha" -f "train=$train" -f "publish=true" \
    ${kernel_unverified_args[@]+"${kernel_unverified_args[@]}"}
fi

# [2] the image and the sealable cpython, one run. The Jupyter payload the
# image overlays is resolved here (the newest jupyter-payload release, the
# rule scripts/install-jupyter-payload.sh follows) so the run's inputs are
# all recorded in the state file. The smoke boots the image through the
# yurt CLI the page pins today; the train's own CLI is tested against the
# image in [3].
# A published image goes through yurt-ports' protected `release`
# environment: when it requires a reviewer, the watch below waits for that
# approval.
if [ "$build_image" = 1 ] && [ "$(step_get image conclusion)" != success ]; then
  if [ -z "$(step_get image ref)" ]; then
    decide_image_ref
    step_set image ref "\"$image_ref\""
  fi
  recorded_packages_sha=$(jq -r '.packages_sha // empty' "$state")
  jupyter_payload=$(step_get image jupyter_payload_release)
  if [ -z "$jupyter_payload" ]; then
    jupyter_payload=$(gh api "repos/$packages_repo/releases" --paginate \
      --jq '[.[] | select(.draft | not) | select(.tag_name | startswith("jupyter-payload"))] | first | .tag_name')
    [ -n "$jupyter_payload" ] && [ "$jupyter_payload" != null ] || die "no jupyter-payload release in $packages_repo"
    step_set image jupyter_payload_release "\"$jupyter_payload\""
  fi
  if [ "$image_ref" != main ] && ! gh api "repos/$ports_repo/git/refs/heads/$image_ref" >/dev/null 2>&1; then
    # The branch carries main's workflow (and so its trust rules) at main's
    # head; the commit it builds is the ports_sha input, not the branch.
    ports_main=$(gh api "repos/$ports_repo/commits/main" --jq .sha)
    say "create $ports_repo $image_ref at main ($ports_main)"
    gh api -X POST "repos/$ports_repo/git/refs" -f "ref=refs/heads/$image_ref" -f "sha=$ports_main" >/dev/null
  fi
  dispatch_and_watch image "$ports_repo" release-playground-image.yml --ref "$image_ref" \
    -f "ports_sha=$ports_sha" -f "kernel_sha=$kernel_sha" \
    -f "yurt_cli_release=$smoke_cli_release" -f "yurt_cli_repo=$smoke_cli_repo" \
    -f "yurt_cli_sha256=$smoke_cli_sha256" \
    -f "jupyter_payload_release=$jupyter_payload" \
    ${recorded_packages_sha:+-f "packages_sha=$recorded_packages_sha"} \
    -f "train=$train" -f "publish=$image_publish"
fi
# An image built off main publishes nothing: [3] tests the train's host and
# CLI against the image the page pins today.
native_image_release=$image_release
native_image_repo=$image_repo
if [ "$image_publish" = false ] && [ "$browser_only" = 0 ]; then
  native_image_release=$(jq -r .image.release "$root/artifacts/pins.json")
  native_image_repo=$(jq -r ".image.releaseRepo // \"$packages_repo\"" "$root/artifacts/pins.json")
  say "[3] tests against the pinned image $native_image_repo@$native_image_release"
fi
# [3] the desktop host and the CLI, one run; a browser-only train carries
# the pinned ones through instead ([4]).
if [ "$browser_only" = 0 ] && [ "$(step_get native conclusion)" != success ]; then
  # release-native.yml embeds the sha256s in the CLI and checks its
  # downloads against them.
  native_kernel_wasm_sha256=$(sidecar_sha "$kernel_wasm_repo" "$kernel_wasm_release" kernel-wasm.wasm)
  [[ "$native_kernel_wasm_sha256" =~ ^[0-9a-f]{64}$ ]] \
    || die "$kernel_wasm_repo@$kernel_wasm_release has no valid kernel-wasm.wasm.sha256 (read '$native_kernel_wasm_sha256'); [3] needs it"
  native_image_sha256=$(sidecar_sha "$native_image_repo" "$native_image_release" playground-image.yurtimg)
  [[ "$native_image_sha256" =~ ^[0-9a-f]{64}$ ]] \
    || die "$native_image_repo@$native_image_release has no valid playground-image.yurtimg.sha256 (read '$native_image_sha256'); [3] needs it"
  # What `yurt pull playground-slim` is held to; an older image release has
  # no slim image, and its CLI then has no such pull.
  native_image_slim_sha256=
  native_image_assets=$(gh release view "$native_image_release" --repo "$native_image_repo" --json assets --jq '.assets[].name') \
    || die "cannot list the assets of $native_image_repo $native_image_release"
  if grep -qx playground-slim.yurtimg <<< "$native_image_assets"; then
    native_image_slim_sha256=$(sidecar_sha "$native_image_repo" "$native_image_release" playground-slim.yurtimg)
    [[ "$native_image_slim_sha256" =~ ^[0-9a-f]{64}$ ]] \
      || die "$native_image_repo@$native_image_release has no valid playground-slim.yurtimg.sha256 (read '$native_image_slim_sha256'); [3] needs it"
  fi
  if [ "$native_ref" != main ] && ! gh api "repos/$sandbox_repo/git/refs/heads/$native_ref" >/dev/null 2>&1; then
    # The branch carries main's workflow at main's head; the commits it
    # builds are the sandbox_sha and kernel_sha inputs, not the branch.
    sandbox_main=$(gh api "repos/$sandbox_repo/commits/main" --jq .sha)
    say "create $sandbox_repo $native_ref at main ($sandbox_main)"
    gh api -X POST "repos/$sandbox_repo/git/refs" -f "ref=refs/heads/$native_ref" -f "sha=$sandbox_main" >/dev/null
  fi
  dispatch_and_watch native "$sandbox_repo" release-native.yml --ref "$native_ref" \
    -f "sandbox_sha=$sandbox_sha" -f "kernel_sha=$kernel_sha" \
    -f "kernel_wasm_release=$kernel_wasm_release" -f "kernel_wasm_repo=$kernel_wasm_repo" \
    -f "kernel_wasm_sha256=$native_kernel_wasm_sha256" \
    -f "image_release=$native_image_release" -f "image_repo=$native_image_repo" \
    -f "image_sha256=$native_image_sha256" -f "image_slim_sha256=$native_image_slim_sha256" \
    ${reuse_train:+-f "reuse_train=$reuse_train"} \
    -f "train=$train" -f "publish=$native_publish"
fi

if [ "$validate" = 1 ]; then
  if [ "$browser_only" = 1 ]; then
    say "validated: the kernel wasm and image of $train built and tested (browser-only: no host or CLI)"
  else
    say "validated: every artifact of $train built and tested against the train's own artifacts"
  fi
  # exists_on_github NAME GH-ARGS...: whether a lookup finds NAME. Only a "not
  # found" answer means it is absent: any other failure keeps the state file,
  # which says what is left.
  exists_on_github() {
    local name=$1 answer
    shift
    answer=$(gh "$@" 2>&1 >/dev/null) && return 0
    [[ "$answer" == *"release not found"* || "$answer" == *"(HTTP 404)"* ]] \
      || die "could not look up $name ($answer); delete it and the rest by hand (no later rehearsal does)"
    return 1
  }
  say "deleting the rehearsal's prereleases"
  for spec in "${rehearsal_releases[@]}"; do
    # With --image-release the train published no image or seal of its own.
    exists_on_github "${spec%%:*} ${spec#*:}" release view "${spec#*:}" --repo "${spec%%:*}" || continue
    gh release delete "${spec#*:}" --repo "${spec%%:*}" --yes --cleanup-tag \
      || die "could not delete ${spec%%:*} ${spec#*:}; delete the rest by hand (no later rehearsal does)"
  done
  if [ "$image_ref" != main ] && exists_on_github "$ports_repo's branch $image_ref" api "repos/$ports_repo/git/refs/heads/$image_ref"; then
    gh api -X DELETE "repos/$ports_repo/git/refs/heads/$image_ref" \
      || die "could not delete $ports_repo's branch $image_ref; delete it by hand (no later rehearsal does)"
  fi
  if [ "$native_ref" != main ] && exists_on_github "$sandbox_repo's branch $native_ref" api "repos/$sandbox_repo/git/refs/heads/$native_ref"; then
    gh api -X DELETE "repos/$sandbox_repo/git/refs/heads/$native_ref" \
      || die "could not delete $sandbox_repo's branch $native_ref; delete it by hand (no later rehearsal does)"
  fi
  rm -f "$state" # a finished rehearsal leaves nothing behind
  exit 0
fi
fi # pins_only

# [4] pins.json from the releases' own sidecars
say "generate artifacts/pins.json"
kernel_sha256=$(sidecar_sha "$kernel_wasm_repo" "$kernel_wasm_release" kernel-wasm.wasm)
image_sha256=$(sidecar_sha "$image_repo" "$image_release" playground-image.yurtimg)
[[ $kernel_sha256 =~ ^[0-9a-f]{64}$ ]] \
  || die "no valid kernel-wasm.wasm.sha256 in $kernel_wasm_repo@$kernel_wasm_release"
[[ $image_sha256 =~ ^[0-9a-f]{64}$ ]] \
  || die "no valid playground-image.yurtimg.sha256 in $image_repo@$image_release"
# [3], when it ran here, embedded the sums it read in the CLI.
[ -z "${native_kernel_wasm_sha256:-}" ] || [ "$native_kernel_wasm_sha256" = "$kernel_sha256" ] \
  || die "kernel-wasm.wasm.sha256 of $kernel_wasm_repo@$kernel_wasm_release changed since [3] read it"
[ -z "${native_image_sha256:-}" ] || [ "$native_image_repo@$native_image_release" != "$image_repo@$image_release" ] \
  || [ "$native_image_sha256" = "$image_sha256" ] \
  || die "playground-image.yurtimg.sha256 of $image_repo@$image_release changed since [3] read it"
image_rev_note=""
if [ "$build_image" = 0 ] && [ "$image_release" != "$(jq -r .image.release "$root/artifacts/pins.json")" ]; then
  image_rev_note=" (image release changed by hand; check the ports rev)"
fi
# The sealable CPython: the train's, from the image run's own sidecar; with
# a hand-cut image, the release named on the command line, or else the pin
# carried through unchanged (it must exist: the notebook kernel needs it).
if [ -n "$seal_release" ]; then
  python_seal_json=$(jq -n --arg ports "$ports_sha" --arg release "$seal_release" --arg repo "$seal_repo" \
    --arg sha "$(sidecar_sha "$seal_repo" "$seal_release" python3-seal.wasm)" \
    '{repo: "YurtOS/yurt-ports", rev: $ports, releaseRepo: $repo, release: $release, build: "ports/cpython/scripts/build-seal.sh", sha256: $sha}')
else
  python_seal_json=$(jq -c '.pythonSeal // empty' "$root/artifacts/pins.json")
  [ -n "$python_seal_json" ] || die "artifacts/pins.json has no pythonSeal entry to carry through; pass --python-seal-release"
fi
# The slim image the browser boots, published next to the full one by the
# image run; an older image release has none, and the browser then boots
# the full image as before.
slim_json='null'
image_assets=$(gh release view "$image_release" --repo "$image_repo" --json assets --jq '.assets[].name') ||
  die "cannot list the assets of $image_repo $image_release"
if grep -qx 'playground-slim.yurtimg' <<< "$image_assets"; then
  slim_json=$(jq -n --arg ports "$ports_sha" --arg release "$image_release" --arg repo "$image_repo" \
    --arg sha "$(sidecar_sha "$image_repo" "$image_release" playground-slim.yurtimg)" \
    '{repo: "YurtOS/yurt-ports", rev: $ports, releaseRepo: $repo, release: $release,
      build: "scripts/build-playground-image.sh", path: "ports/playground-image/build/dist/playground-slim.yurtimg", sha256: $sha}')
  [ -z "${native_image_slim_sha256:-}" ] || [ "$native_image_repo@$native_image_release" != "$image_repo@$image_release" ] \
    || [ "$native_image_slim_sha256" = "$(jq -r .sha256 <<< "$slim_json")" ] \
    || die "playground-slim.yurtimg.sha256 of $image_repo@$image_release changed since [3] read it"
  # Its pages install the Python set from the live repository
  # (src/python_install.ts), at the build of the python the image ships
  # when it ships one (pkg never replaces it): such a set must exist before
  # a train pins the slim image, or every Python page would fail. Which
  # python is the image's own pkg installed list, read from the image.
  command -v zstd >/dev/null 2>&1 || die "zstd is required to read the slim image's installed list"
  slim_dir=$(mktemp -d "${TMPDIR:-/tmp}/yurt-slim.XXXXXX")
  gh release download "$image_release" --repo "$image_repo" --pattern playground-slim.yurtimg --dir "$slim_dir" >/dev/null ||
    { rm -rf "$slim_dir"; die "cannot download playground-slim.yurtimg from $image_repo $image_release"; }
  [ "$(shasum -a 256 "$slim_dir/playground-slim.yurtimg" | cut -d' ' -f1)" = "$(jq -r .sha256 <<< "$slim_json")" ] ||
    { rm -rf "$slim_dir"; die "playground-slim.yurtimg from $image_release does not match its .sha256"; }
  slim_python=$(slim_image_python "$slim_dir/playground-slim.yurtimg") ||
    { rm -rf "$slim_dir"; die "cannot read playground-slim.yurtimg from $image_release as a zstd tar"; }
  rm -rf "$slim_dir"
  if [ -n "$slim_python" ]; then
    read -r slim_python_version slim_python_build <<< "$slim_python"
    slim_json=$(jq --arg v "$slim_python_version" --arg b "$slim_python_build" '. + {python: {version: $v, build: $b}}' <<< "$slim_json")
    common=$(python_set_builds "$slim_python_version" "$slim_python_build") ||
      die "cannot read the Python set's packages from yurt-packages"
    [ -n "$common" ] || die "yurt-packages has no complete Python set (python, numpy, pyzmq, jupyter-kernel, python-browser, python-seal) at the slim image's python $slim_python_version-$slim_python_build, which pkg cannot replace: publish that build's set, or rebuild the image on the live one"
    say "slim image: ships python $slim_python_version-$slim_python_build; the Python set complete with its seal at that build is live"
  else
    common=$(python_set_builds) ||
      die "yurt-packages has no Python set package: publish the Python set before pinning the slim image"
    [ -n "$common" ] || die "yurt-packages has no complete Python set (python, numpy, pyzmq, jupyter-kernel, python-browser, python-seal with one yurt_N build)"
    say "slim image: the newest Python set complete with its seal is $(tail -1 <<< "$common")"
  fi
fi
# The slim image as verified chunks (yurtos-kernel#5615), when the image
# release carries them: its index's pin from its own sidecar, and the
# previous trains' chunked images kept (scripts/lib/image-chunks-pin.sh).
chunk_index=""
if [ "$slim_json" != null ] && grep -qx 'playground-slim.chunks.tar' <<< "$image_assets" &&
  grep -qx 'playground-slim.chunk-index.sha256' <<< "$image_assets"; then
  chunk_index=$(sidecar_sha "$image_repo" "$image_release" playground-slim.chunk-index)
  [[ "$chunk_index" =~ ^[0-9a-f]{64}$ ]] ||
    die "playground-slim.chunk-index.sha256 in $image_release is not a sha256"
  say "slim image: chunk index $chunk_index"
fi
chunk_pins=$(image_chunks_pins "$root/artifacts/pins.json" "$slim_json" "$chunk_index") ||
  die "cannot read the chunked slim images of artifacts/pins.json"
slim_json=$(jq -c .browserImage <<< "$chunk_pins")
kept_chunks_json=$(jq -c .keptImageChunks <<< "$chunk_pins")
# What [3]'s host was tested against (a reused one: what it was tested
# against, equal to this train's by the reuse rule); pinned as
# desktopHost.testedImage. A train from before this record, or a host named
# by hand, leaves it out, and the next train cannot reuse it.
tested_image=""
if [ "$pins_only" = 0 ] && { [ "$host_release" = "desktop-host-$train" ] \
    || [ -n "$(jq -r '.reuse.desktop_host // empty' "$state")" ]; }; then
  tested_image=$(jq -r '.tested_image // empty' "$state")
fi
# The desktop part of the pins: the host and the CLI, with the kernel rev
# and the train they were built for (desktopHost.kernelRev and .train). The
# host can boot only a kernel wasm of its own kernel rev, so the record is
# what scripts/install-desktop-host.sh and --check compare with
# kernelWasm.rev. A full train pins its own, built at this train's kernel
# ([3]); a browser-only train carries the pinned ones through unchanged, and
# keeps the record they already have (pins from before it are one full
# train's, built at its own kernel pin).
if [ "$browser_only" = 1 ]; then
  desktop_json=$(jq -c 'select(.desktopHost.release and .yurtCli.release)
    | {desktopHost: ((.desktopHost + {kernelRev: (.desktopHost.kernelRev // .kernelWasm.rev),
                                      train: (.desktopHost.train // (if .desktopHost.kernelRev then null else .train end) // "" | sub("^.*@"; "") | sub("^yurt-cli-"; ""))})
                     | if .train == "" then del(.train) else . end),
       yurtCli}' "$root/artifacts/pins.json") || desktop_json=""
  [ -n "$desktop_json" ] && [ "$(jq -r '.desktopHost.kernelRev // ""' <<< "$desktop_json")" != "" ] \
    || die "artifacts/pins.json has no desktopHost and yurtCli to carry through (with the kernel rev they were built for); a browser-only train needs a full train's pins"
  # The host the train recorded when it started (its sandbox_sha, named in
  # the pin PR): another one now means pins.json changed under the train.
  [ "$(jq -r .desktopHost.rev <<< "$desktop_json")" = "$sandbox_sha" ] \
    || die "artifacts/pins.json now pins the desktop host at yurt-sandbox $(jq -r .desktopHost.rev <<< "$desktop_json"), not $sandbox_sha as when $train started; check out the pins it started from, or start a new train"
  say "desktop: carried through from $(jq -r '.desktopHost.train // "an unlabelled train"' <<< "$desktop_json") (host $(jq -r .desktopHost.release <<< "$desktop_json"), CLI $(jq -r .yurtCli.release <<< "$desktop_json"))"
else
  # Built for this train's kernel ([3]), under this train's label. A
  # --pins-only run names its releases by hand: its label may be the CLI
  # release's (desktop-<train> is named without the prefix), and the host it
  # pins again unchanged keeps the kernel rev it was recorded with -- this
  # kernel may be a browser-only train's, which that host cannot boot.
  host_kernel_rev=$kernel_sha
  host_train=$(release_tag "$train")
  host_train=${host_train#yurt-cli-}
  binaries_train=$reuse_train
  if [ "$pins_only" = 1 ] && [ "$(jq -r '.desktopHost.release // ""' "$root/artifacts/pins.json")" = "$host_release" ] \
    && [ "$(jq -r ".desktopHost.releaseRepo // \"$packages_repo\"" "$root/artifacts/pins.json")" = "$host_repo" ]; then
    host_kernel_rev=$(jq -r '.desktopHost.kernelRev // .kernelWasm.rev // ""' "$root/artifacts/pins.json")
    host_train=$(jq -r '.desktopHost.train // (if .desktopHost.kernelRev then null else .train end) // "" | sub("^.*@"; "") | sub("^yurt-cli-"; "")' "$root/artifacts/pins.json")
    binaries_train=$(jq -r '.desktopHost.binariesTrain // ""' "$root/artifacts/pins.json")
    [ -n "$host_kernel_rev" ] || host_kernel_rev=$kernel_sha
    [ -n "$host_train" ] || { host_train=$(release_tag "$train"); host_train=${host_train#yurt-cli-}; }
  elif [ "${reuse_native:-0}" = 1 ]; then
    # The previous train's host and CLI, as built: the train they were built for.
    host_train=$(jq -r '.desktopHost.train // (if .desktopHost.kernelRev then null else .train end) // "" | sub("^.*@"; "") | sub("^yurt-cli-"; "")' "$root/artifacts/pins.json")
    [ -n "$host_train" ] || host_train=$(jq -r '.train' "$root/artifacts/pins.json")
  elif [ "$pins_only" = 1 ] \
    && [[ "$host_release" =~ ^desktop-host-playground-[0-9]{4}\.[0-9]{2}\.[0-9]{2}-([0-9a-f]{7})(\.[0-9]+)?(-validate)?$ ]] \
    && [ "${BASH_REMATCH[1]}" != "${kernel_sha:0:7}" ]; then
    # Another train's host, by its name: built at the kernel rev its label
    # ends with, not this one. (A hand-cut host's name says nothing; naming
    # it with this kernel asserts the pair, as before.)
    die "--desktop-host-release $host_release was built at kernel ${BASH_REMATCH[1]}, not ${kernel_sha:0:7} (--kernel-sha): a host boots only its own kernel's wasm"
  fi
  host_json='{}'
  cli_json='{}'
  # The CLI's package names carry its version; the release's asset list says
  # which, so the generator never guesses it.
  cli_assets=$(gh release view "$cli_release" --repo "$cli_repo" --json assets --jq '.assets[].name')
  cli_asset_for() {
    case $1 in
      x86_64-unknown-linux-gnu) grep -E '^yurt_.*_amd64\.deb$' <<< "$cli_assets" ;;
      aarch64-unknown-linux-gnu) grep -E '^yurt_.*_arm64\.deb$' <<< "$cli_assets" ;;
      # .tar.xz since yurt-sandbox#515; a CLI release from before it has .tar.gz.
      *) grep -Ex "yurt-$1\.tar\.(xz|gz)" <<< "$cli_assets" | sort -r ;;
    esac
  }
  for target in aarch64-apple-darwin x86_64-unknown-linux-gnu aarch64-unknown-linux-gnu; do
    host_json=$(jq --arg t "$target" --arg s "$(sidecar_sha "$host_repo" "$host_release" "yurt-desktop-host-$target.tar.gz")" '. + {($t): $s}' <<< "$host_json")
    asset=$(cli_asset_for "$target" | head -1)
    [ -n "$asset" ] || die "$cli_release has no package for $target"
    cli_json=$(jq --arg t "$target" --arg a "$asset" --arg s "$(sidecar_sha "$cli_repo" "$cli_release" "$asset")" \
      '. + {($t): {asset: $a, sha256: $s}}' <<< "$cli_json")
  done
  desktop_json=$(jq -nc --arg train "$host_train" --arg kernel_sha "$host_kernel_rev" --arg sandbox_sha "$sandbox_sha" \
    --arg tested_image "${tested_image:-}" --arg binaries_train "$binaries_train" \
    --arg host_release "$host_release" --arg host_repo "$host_repo" --arg cli_release "$cli_release" --arg cli_repo "$cli_repo" \
    --argjson host "$host_json" --argjson cli "$cli_json" '{
      desktopHost: ({repo: "YurtOS/yurt-sandbox", rev: $sandbox_sha, releaseRepo: $host_repo, release: $host_release,
        build: "scripts/build-desktop-host.sh", sha256: $host, kernelRev: $kernel_sha, train: $train}
        + (if $binaries_train == "" then {} else {binariesTrain: $binaries_train} end)
        + (if $tested_image == "" then {} else {testedImage: $tested_image} end)),
      yurtCli: {repo: "YurtOS/yurt-sandbox", rev: $sandbox_sha, releaseRepo: $cli_repo, release: $cli_release,
        build: "scripts/build-yurt-cli.sh",
        assets: ($cli | with_entries(.value = .value.asset)),
        sha256: ($cli | with_entries(.value = .value.sha256))}}')
fi
desktop_train=$(jq -r '.desktopHost.train // "an unlabelled train"' <<< "$desktop_json")
# The sealed sandbox snapshot (scripts/release-snapshot.ts) is captured by
# hand, not by the train: the old entry goes into the new pins, and stays
# only if release-snapshot.ts --check-pin says it is this train's (well
# formed, this page's format, built from these pins, of the Python set the
# live index offers); otherwise it is dropped (scripts/lib/snapshot-pin.sh).
# Each device's and the ready notebook's (src/snapshot_pin.ts
# RELEASE_KINDS), checked by kind.
snapshots_json=$(jq -c '{snapshot, tabletSnapshot, goSnapshot, playwrightSnapshot, rustSnapshot, notebookSnapshot}
  | with_entries(select(.value != null))' "$root/artifacts/pins.json")
# Whether the pinned kernel's root is a YurtFS store (src/pins.ts
# kernelWasm.rootStore), carried over: the snapshot tools read the rule
# from it. The kernel bump that brings a store root sets it in pins.json
# by hand; tests/root_store_snapshot_test.ts fails until it matches the
# pinned JS host.
kernel_root_store=$(jq -c '.kernelWasm.rootStore // false' "$root/artifacts/pins.json")
# `repo`/`rev` say where the source is; `releaseRepo`/`release` where the
# bytes are (a train's in the repository that built them, a hand-cut one in
# yurt-packages). Every consumer fetches through releaseRepo.
jq -n --arg train "$train" --arg kernel_sha "$kernel_sha" \
  --arg kernel_release "$kernel_wasm_release" --arg kernel_repo "$kernel_wasm_repo" --arg kernel_sha256 "$kernel_sha256" \
  --arg image_release "$image_release" --arg image_repo "$image_repo" --arg image_sha256 "$image_sha256" --arg ports_sha "$ports_sha" \
  --argjson desktop "$desktop_json" --argjson python_seal "$python_seal_json" \
  --argjson slim "$slim_json" --argjson snapshots "$snapshots_json" \
  --argjson kept_chunks "${kept_chunks_json:-[]}" \
  --argjson kernel_root_store "$kernel_root_store" '{
    train: $train,
    kernelWasm: ({repo: "YurtOS/yurtos-kernel", rev: $kernel_sha, releaseRepo: $kernel_repo, release: $kernel_release,
      build: "scripts/build-kernel-wasm.sh", path: "target/kernel-wasm/release/yurt_kernel.wasm", sha256: $kernel_sha256}
      + (if $kernel_root_store == true then {rootStore: true} else {} end)),
    image: {repo: "YurtOS/yurt-ports", rev: $ports_sha, releaseRepo: $image_repo, release: $image_release,
      build: "scripts/build-playground-image.sh", path: "ports/playground-image/build/dist/playground.yurtimg", sha256: $image_sha256}
  } + $desktop + {pythonSeal: $python_seal}
    + (if $slim == null then {} else {browserImage: $slim} end)
    + (if ($kept_chunks | length) == 0 then {} else {keptImageChunks: $kept_chunks} end)
    + $snapshots' > "$root/artifacts/pins.json"
# One verdict per kind. The train's record of dropped pins is one line per
# pin -- the desktop's reason as it was, the others as "<key>: <reason>"
# (a reason may itself hold "; ") -- and keeps an earlier run's line while
# that pin is still absent: a resumed train rebuilds its pins from this
# run's, which no longer have it, so nothing else would say so again.
dropped_parts=() dropped_keys=" "
for kind_entry in snapshot:desktop tabletSnapshot:tablet goSnapshot:go playwrightSnapshot:playwright rustSnapshot:rust notebookSnapshot:notebook; do
  snapshot_dropped=0 snapshot_kept=0 snapshot_why=
  keep_snapshot_pin "$root" "${kind_entry%%:*}" "${kind_entry#*:}" ||
    die "$snapshot_error; fix that and $(resume_command)"
  if [ "$snapshot_dropped" = 1 ]; then
    if [ "${kind_entry%%:*}" = snapshot ]; then
      dropped_parts+=("$snapshot_why")
    else
      dropped_parts+=("${kind_entry%%:*}: $snapshot_why")
    fi
    dropped_keys+="${kind_entry%%:*} "
  fi
done
all_parts=()
[ ${#dropped_parts[@]} -eq 0 ] || all_parts+=("${dropped_parts[@]}")
if [ "$pins_only" = 0 ]; then
  while IFS= read -r part; do
    [ -n "$part" ] || continue
    case "$part" in
      tabletSnapshot:*) key=tabletSnapshot ;;
      goSnapshot:*) key=goSnapshot ;;
      playwrightSnapshot:*) key=playwrightSnapshot ;;
      rustSnapshot:*) key=rustSnapshot ;;
      notebookSnapshot:*) key=notebookSnapshot ;;
      # The phone's own kind is gone (it restores the tablet's): a train
      # resumed across that change has nothing to recapture for it.
      phoneSnapshot:*) continue ;;
      *) key=snapshot ;;
    esac
    case "$dropped_keys" in *" $key "*) continue ;; esac
    jq -e --arg k "$key" 'has($k)' "$root/artifacts/pins.json" >/dev/null ||
      all_parts+=("$part")
  done <<< "$(step_get snapshot dropped)"
fi
snapshot_dropped=0 snapshot_why=
if [ ${#dropped_parts[@]} -gt 0 ]; then
  snapshot_dropped=1
  shown=$(printf '%s\n' "${dropped_parts[@]}")
  say "the pinned snapshot is not this train's (${shown//$'\n'/ | }): dropped"
fi
if [ ${#all_parts[@]} -gt 0 ]; then
  snapshot_why=$(printf '%s\n' "${all_parts[@]}")
  # Kept with the train, so a --resume still ends with the reminder below.
  [ "$pins_only" = 1 ] || step_set snapshot dropped "$(jq -n --arg why "$snapshot_why" '$why')"
elif [ "$pins_only" = 0 ]; then
  # Every pin an earlier run dropped is back: nothing left to recapture.
  step_set snapshot dropped null
fi
say "verify the pins: scripts/install-pinned-artifacts.sh"
"$root/scripts/install-pinned-artifacts.sh"
if [ "$pins_only" = 1 ]; then
  remind_dropped_snapshot "${snapshot_why:-}"
  say "pins regenerated and verified; nothing dispatched, nothing opened"
  exit 0
fi

# ---- the train's snapshots, captured in CI (yurt-playground#405) ----------
# capture_snapshots_in_ci BRANCH: when the pins on the pushed BRANCH lack one
# of the five snapshot entries (--check-pin dropped it above), dispatch
# release-snapshots.yml for the branch head (publish=true: the snapshot-<train>
# prereleases are created by the run), merge its `snapshot-pins` artifact into
# the pins, check every entry as a train does, and push the commit to BRANCH.
# When the branch has all five, each is checked there and kept, whatever run is
# recorded: one replaced by hand is newer than that run's. A refused one stops
# the train; the recorded capture is not put over it.
# The workflow captures all five kinds, so all five entries are merged. The
# commit is made in a worktree beside the checkout (the kernel sibling
# ../yurtos-kernel resolves the same), so the caller's checkout and its
# regenerated pins.json stay as they are.
# Not Rust's: the live index has no rust package yet, so capturing it would
# fail every train. Its pin is carried and checked above when present; a
# dropped one keeps its reminder (keep_uncaptured_reminder).
snapshot_pin_keys="snapshot tabletSnapshot goSnapshot playwrightSnapshot notebookSnapshot"
snapshot_pin_kinds="snapshot:desktop tabletSnapshot:tablet goSnapshot:go playwrightSnapshot:playwright notebookSnapshot:notebook"
snapshot_wt="" snapshot_dl=""
snapshot_step_cleanup() {
  [ -z "$snapshot_wt" ] || git -C "$root" worktree remove --force "$snapshot_wt" 2>/dev/null || true
  [ -z "$snapshot_wt" ] || rm -rf "$snapshot_wt"
  [ -z "$snapshot_dl" ] || rm -rf "$snapshot_dl"
  git -C "$root" worktree prune 2>/dev/null || true
  snapshot_wt="" snapshot_dl=""
}
# add_snapshot_worktree BRANCH HEAD: snapshot_wt, a worktree of the pins branch.
add_snapshot_worktree() {
  local wt installed
  wt="$(dirname "$root")/.snapshot-pins-$train"
  # Every exit path -- a die included -- drops the worktree (a registered
  # one left behind makes the next `worktree add` of the same path fail on
  # a --resume) and the download.
  trap snapshot_step_cleanup EXIT
  snapshot_wt=$wt
  rm -rf "$wt"
  git -C "$root" worktree prune
  git -C "$root" worktree add -q --detach "$wt" "$2" || die "cannot add a worktree for $1"
  # What [4] installed and the page's payload: the commit's hook boots and
  # builds with them, and they are not in git.
  for installed in artifacts/yurt_kernel.wasm artifacts/playground.yurtimg \
    artifacts/playground-slim.yurtimg artifacts/image-chunks public/jupyter; do
    [ ! -e "$root/$installed" ] || ln -s "$root/$installed" "$wt/$installed"
  done
}
# keep_uncaptured_reminder PINS: the five are on the branch, so the reminder
# to capture by hand is left only for a dropped kind this step does not capture
# and the branch's pins (PINS, their JSON) still lack.
keep_uncaptured_reminder() {
  local left
  left=$(still_dropped "$(step_get snapshot dropped)" "$snapshot_pin_keys" "$1")
  step_set snapshot dropped "$(jq -n --arg why "$left" 'if $why == "" then null else $why end')"
}
capture_snapshots_in_ci() {
  local branch=$1 head pins key missing="" run_id dl wt kind_of
  git -C "$root" fetch -q origin "$branch" || die "cannot fetch $branch from origin"
  head=$(git -C "$root" rev-parse FETCH_HEAD)
  pins=$(git -C "$root" show "$head:artifacts/pins.json") || die "cannot read artifacts/pins.json of $branch"
  for key in $snapshot_pin_keys; do
    jq -e --arg k "$key" '.[$k] != null' <<<"$pins" >/dev/null || missing="$missing $key"
  done
  if [ -z "$missing" ]; then
    add_snapshot_worktree "$branch" "$head"
    for kind_of in $snapshot_pin_kinds; do
      snapshot_dropped=0 snapshot_kept=0 snapshot_why=
      keep_snapshot_pin "$snapshot_wt" "${kind_of%%:*}" "${kind_of#*:}" \
        || die "$snapshot_error; fix that and $(resume_command)"
      [ "$snapshot_kept" = 1 ] \
        || die "the ${kind_of%%:*} pin on $branch was refused by --check-pin (${snapshot_why:-no verdict}); the branch is unchanged. Put a pin it accepts on the branch and $(resume_command); or remove that entry there and resume, which $([ -n "$(step_get snapshots run_id)" ] && echo "takes all five from the capture this train recorded" || echo "captures all five"); or start a new train with a new --train label"
    done
    trap - EXIT
    snapshot_step_cleanup
    say "the pins on $branch keep all five snapshots: no snapshot capture dispatched"
    keep_uncaptured_reminder "$pins"
    return 0
  fi
  say "the pins on $branch lack$missing: capture the snapshots in CI"
  dispatch_and_watch snapshots YurtOS/yurt-playground release-snapshots.yml \
    -f "playground_sha=$head" -f "train=$train" -f "publish=true"
  run_id=$(step_get snapshots run_id)
  dl=$(mktemp -d)
  snapshot_dl=$dl
  trap snapshot_step_cleanup EXIT
  gh run download "$run_id" --repo YurtOS/yurt-playground -n snapshot-pins -D "$dl" \
    || die "cannot download the snapshot-pins artifact of run $run_id; fix that, then $(resume_command)"
  for key in $snapshot_pin_keys; do
    jq -e --arg k "$key" '.[$k].release != null and (.[$k].sha256 | test("^[0-9a-f]{64}$"))' "$dl/snapshot-pins.json" >/dev/null \
      || die "run $run_id's snapshot-pins has no valid $key entry"
  done
  add_snapshot_worktree "$branch" "$head"
  wt=$snapshot_wt
  # Fails closed: a merge that did not run (jq failed) must not leave the
  # pins as they were and look like "already on the branch".
  jq -s '.[0] + .[1]' "$wt/artifacts/pins.json" "$dl/snapshot-pins.json" > "$wt/artifacts/pins.json.new" \
    || die "cannot merge run $run_id's snapshot-pins into the pins of $branch; nothing was pushed, and $(resume_command) tries again"
  mv "$wt/artifacts/pins.json.new" "$wt/artifacts/pins.json" \
    || die "cannot write the merged pins of $branch; nothing was pushed"
  for key in $snapshot_pin_keys; do
    jq -e --arg k "$key" '.[$k] != null' "$wt/artifacts/pins.json" >/dev/null \
      || die "the merged pins of $branch lack $key after merging run $run_id's snapshot-pins; nothing was pushed"
  done
  for kind_of in $snapshot_pin_kinds; do
    snapshot_dropped=0 snapshot_kept=0 snapshot_why=
    keep_snapshot_pin "$wt" "${kind_of%%:*}" "${kind_of#*:}" || die "$snapshot_error"
    if [ "$snapshot_dropped" != 0 ]; then
      # The refusal is the pins branch's: it moved after the capture was
      # built from it. The snapshot-$train releases exist and hold the old
      # capture, so a recapture under this label is refused at publish. The
      # recorded capture stays: a --resume of this train downloads the same
      # artifact and refuses again at once, with no new dispatch.
      die "the captured ${kind_of%%:*} pin was refused (${snapshot_why}); the pins branch is unchanged. The pins on $branch changed after the snapshots were captured from them, and the snapshot-$train releases already exist (a recapture under this label is refused at publish): start a new train with a new --train label"
    fi
  done
  if git -C "$wt" diff --quiet -- artifacts/pins.json; then
    say "the snapshot pins are already on $branch"
  else
    # The captured entries change the README's snapshot table too.
    (cd "$wt" && deno run -A scripts/snapshot-table.ts) \
      || die "cannot regenerate README.md's snapshot table for the captured pins; nothing was pushed, and $(resume_command) tries again"
    git -C "$wt" add artifacts/pins.json README.md
    git -C "$wt" commit -q -m "release: $train snapshots

Captured by release-snapshots.yml run $run_id (publish=true) at ${head:0:12};
the snapshot-pins artifact's entries merged into artifacts/pins.json, and
README.md's snapshot table regenerated from them."
    # The branch may have moved since the dispatch (a push of the pins PR's
    # own): put the commit on its new head and push again, a few times; never
    # a force push. The releases are published by now, and a --resume reuses
    # them (release-snapshot.ts takes a complete release as the capture).
    local attempt=0 pushed=0
    while [ "$attempt" -lt 4 ]; do
      attempt=$((attempt + 1))
      if git -C "$wt" push -q origin "HEAD:refs/heads/$branch"; then pushed=1; break; fi
      say "the push to $branch was rejected (attempt $attempt of 4); rebasing onto its new head"
      git -C "$wt" fetch -q origin "$branch" \
        && git -C "$wt" rebase -q FETCH_HEAD \
        || { git -C "$wt" rebase --abort 2>/dev/null || true
             die "the snapshot pins could not be rebased onto $branch; the snapshot releases are published, and $(resume_command) reuses them"; }
    done
    [ "$pushed" = 1 ] \
      || die "cannot push the snapshot pins to $branch after 4 attempts; the snapshot releases are published, and $(resume_command) reuses them"
    say "pushed the snapshot pins to $branch"
  fi
  trap - EXIT
  snapshot_step_cleanup
  keep_uncaptured_reminder "$pins"
}

# [4] the pin PR, merged on a yes -- on a checkout with nothing else in it.
# A --resume finds the PR an earlier run opened (or merged) for this train
# and carries on from there rather than committing the pins again.
branch="release/$train"
existing=$(gh pr list --repo YurtOS/yurt-playground --head "$branch" --state all \
  --json url,state --jq 'map(select(.state != "CLOSED")) | .[0] // empty')
pr_url=$(jq -r .url <<<"$existing" 2>/dev/null || true)
pr_state=$(jq -r .state <<<"$existing" 2>/dev/null || true)
if [ -n "$pr_url" ]; then
  say "pin PR: $pr_url ($pr_state)"
  # A merged PR's branch is gone (the merge below deletes it), so its pins
  # are read from the merge commit.
  pins_ref=$branch
  if [ "$pr_state" = MERGED ]; then
    pins_ref=$(gh pr view "$pr_url" --repo YurtOS/yurt-playground --json mergeCommit --jq .mergeCommit.oid)
  fi
  seal_release_of_train=$(git -C "$root" fetch -q origin "$pins_ref" 2>/dev/null \
    && git -C "$root" show FETCH_HEAD:artifacts/pins.json | jq -r .pythonSeal.release) \
    || die "cannot read artifacts/pins.json of $pr_url at $pins_ref"
else
  [ -z "$(git -C "$root" status --porcelain --untracked-files=no | grep -v ' artifacts/pins.json$')" ] \
    || die "the playground checkout has uncommitted changes; commit or stash them first"
  say "open the pin PR on $branch$image_rev_note"
  git -C "$root" checkout -q -B "$branch"
  # The README's snapshot table is made from the pins (a train that drops or
  # recaptures snapshot pins changes it); tests/snapshot_table_test.ts fails
  # on a stale one.
  (cd "$root" && deno run -A scripts/snapshot-table.ts) \
    || die "cannot regenerate README.md's snapshot table; fix that and $(resume_command)"
  git -C "$root" add artifacts/pins.json README.md
  if [ "$browser_only" = 1 ]; then
    desktop_note="$(jq -r .desktopHost.release "$root/artifacts/pins.json") and $(jq -r .yurtCli.release "$root/artifacts/pins.json") carried through
from $desktop_train (browser-only train: no host, CLI or installers)."
  else
    desktop_note="${host_release:-desktop-host-$train} and ${cli_release:-yurt-cli-$train} (yurt-sandbox $sandbox_sha)."
  fi
  git -C "$root" commit -q -m "release: $train

${kernel_wasm_release:-kernel-wasm-$train} (yurtos-kernel $kernel_sha), $image_release and
$(jq -r .pythonSeal.release "$root/artifacts/pins.json") (yurt-ports $ports_sha),
$desktop_note"
  git -C "$root" push -q -u origin "$branch"
  pr_url=$(gh pr create --repo YurtOS/yurt-playground --base main --head "$branch" \
    --title "release: $train$( [ "$browser_only" = 1 ] && echo ' (browser-only)')" \
    --body "Pins generated by scripts/release-playground.sh from the train's releases (yurtos-kernel \`$kernel_sha\`, yurt-ports \`$ports_sha\`, yurt-sandbox \`$sandbox_sha\`).$( [ "$browser_only" = 1 ] && echo " A browser-only train: the desktop host and CLI are carried through from \`$desktop_train\`, whose desktop app the download links keep serving; no desktop app is built from these pins until a full train.") $( [ "$allow_unverified_kernel" = 1 ] && echo " WARNING: --allow-unverified-kernel was used: the kernel \`$kernel_sha\` was released without proof that its full CI tier ran green.") Merging deploys nothing; the release script dispatches the deploy after it.")
  pr_state=OPEN
  seal_release_of_train=$(jq -r .pythonSeal.release "$root/artifacts/pins.json")
  say "pin PR: $pr_url"
fi
if [ "$pr_state" = OPEN ] && [ "$local_snapshots" = 0 ] && [ "$validate" = 0 ]; then
  capture_snapshots_in_ci "$branch"
fi
if [ "$pr_state" != MERGED ]; then
  read -r -p "merge $pr_url and deploy? [y/N] " answer
  case $answer in
    y|Y|yes) ;;
    *)
      say "left open: $pr_url"
      remind_dropped_snapshot "$(step_get snapshot dropped)"
      exit 0
      ;;
  esac
  # The merge needs the PR's required checks; watch them first (a failure
  # here is the page's CI against the new pins, fix and --resume).
  say "waiting for the checks on $pr_url"
  if ! gh pr checks "$pr_url" --repo YurtOS/yurt-playground --watch --fail-fast >/dev/null; then
    # One automatic rerun of the failed check runs once every run of the PR
    # has completed (rerun_blocker's rules; a CI run publishes nothing).
    # Recorded under steps.pins_pr, per head commit, once the API accepted it.
    pr_head=$(gh pr view "$pr_url" --repo YurtOS/yurt-playground --json headRefOid --jq .headRefOid) \
      || die "checks failed on $pr_url; fix them, then $(resume_command). Not rerun automatically: could not read the head commit"
    pr_rerun_ids=$(pr_checks_rerunnable "$pr_url" "$pr_head") \
      || die "checks failed on $pr_url; fix them, then $(resume_command). Not rerun automatically:$pr_rerun_ids"
    for id in $pr_rerun_ids; do
      say "AUTOMATIC RERUN of the failed check run $id on $pr_url (head $pr_head; the one rerun it gets)"
      gh run rerun "$id" --repo YurtOS/yurt-playground --failed >/dev/null \
        || die "could not rerun check run $id of $pr_url; nothing recorded, so a --resume may try again"
      step_append_rerun pins_pr "$(jq -n --argjson id "$id" --arg sha "$pr_head" --arg url "https://github.com/YurtOS/yurt-playground/actions/runs/$id" \
        '{run_id: $id, attempt: 1, head_sha: $sha, url: $url}')" || die "could not record the rerun of run $id in $state"
    done
    for id in $pr_rerun_ids; do
      wait_attempt YurtOS/yurt-playground "$id" >/dev/null \
        || die "the rerun of check run $id never started; fix the checks, then $(resume_command)"
    done
    # Wait for the PR's list to show the rerun's checks (not attempt 1's
    # failure) before watching it.
    wait_pr_checks_rerun "$pr_url" $pr_rerun_ids \
      || die "the checks of the rerun of run(s)$pr_rerun_ids on $pr_url still showed attempt 1's failure after waiting; look at the PR, then $(resume_command)"
    gh pr checks "$pr_url" --repo YurtOS/yurt-playground --watch --fail-fast >/dev/null \
      || die "checks failed on $pr_url again after the automatic rerun of run(s)$pr_rerun_ids; fix them, then $(resume_command)"
    say "the checks passed on the automatic rerun (recorded in $state)"
  fi
  gh pr merge "$pr_url" --repo YurtOS/yurt-playground --squash --delete-branch
fi
# A merge deploys nothing: the yes above asked for the deploy too. Recorded
# as a step, so a --resume after a merge that went through (in the web UI,
# or a run that died between the merge and here) still deploys, once.
if [ "$(step_get deploy dispatched)" != true ]; then
  gh workflow run deploy-pages.yml --repo YurtOS/yurt-playground --ref main
  step_set deploy dispatched true
fi
say "deploy: gh run list --repo YurtOS/yurt-playground --workflow deploy-pages.yml"

# [5] the desktop installers, from the merge commit: the app for the three
# targets with the train's CLI packages beside it, released as
# desktop-<train> (what the home page's download links resolve to). A
# browser-only train has none: the links keep serving desktop-<the train
# its host and CLI are from>, whose installers carry their own kernel and
# image.
if [ "$browser_only" = 1 ]; then
  say "released (browser-only): ${kernel_wasm_release:-kernel-wasm-$train}, $image_release, $seal_release_of_train; the desktop app stays at $desktop_train's host and CLI, and the links at the newest desktop-* release$( [ "$desktop_train" = "an unlabelled train" ] || echo " (desktop-$desktop_train when its [5] published)"); a full train brings it level"
  remind_dropped_snapshot "$(step_get snapshot dropped)"
  exit 0
fi
merge_sha=$(gh pr view "$pr_url" --json mergeCommit --jq .mergeCommit.oid)
[ -n "$merge_sha" ] && [ "$merge_sha" != null ] || die "could not read the merge commit of $pr_url"
if [ "$(step_get desktop conclusion)" != success ]; then
  dispatch_and_watch desktop YurtOS/yurt-playground release-desktop.yml \
    -f "playground_sha=$merge_sha" -f "train=$train" -f "publish=true"
fi
say "released: ${kernel_wasm_release:-kernel-wasm-$train}, $image_release, $seal_release_of_train, ${host_release:-desktop-host-$train}, ${cli_release:-yurt-cli-$train}, desktop-$train"
remind_dropped_snapshot "$(step_get snapshot dropped)"
