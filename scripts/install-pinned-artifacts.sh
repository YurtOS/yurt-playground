#!/usr/bin/env bash
# install-pinned-artifacts.sh — fetch the pinned kernel wasm and playground
# image from their yurt-packages releases into artifacts/, and the notebook
# kernel's sealable CPython from its yurt-playground release into public/demo/,
# and the sealed sandbox snapshot, when pinned, into public/snapshot/.
#
# Neither blob can be rebuilt by a consumer: the kernel wasm is deterministic
# on a host but not across hosts, and the image needs a guest toolchain and
# hours of port builds. So they are published once (see the release notes on
# each tag) and fetched here, like the Jupyter payload. Each download is
# verified against the sha256 recorded in artifacts/pins.json before it is
# moved into place; a mismatch is an error, never a fallback.
#
# Needs `gh` authenticated for YurtOS/yurt-packages (GH_TOKEN in CI) and `jq`,
# and `deno` when the pins name image chunks.
set -euo pipefail
default_repo=${YURT_PACKAGES_REPO:-YurtOS/yurt-packages}
root=$(cd "$(dirname "$0")/.." && pwd)
pins=$root/artifacts/pins.json
for tool in gh jq shasum; do
  command -v "$tool" >/dev/null 2>&1 || {
    echo "install-pinned-artifacts: $tool is required" >&2
    exit 1
  }
done
cache=$(mktemp -d "${TMPDIR:-/tmp}/yurt-pinned-artifacts.XXXXXX")
trap 'rm -rf "$cache"' EXIT HUP INT TERM

# Retried: the API answers a transient 5xx often enough to matter now that
# CI fetches these per job rather than once (yurt-playground#123). The
# checksum the caller checks is what decides the bytes are right, so a
# retry can only cost time. A 404 is not transient -- a wrong pin should
# say so at once.
download() {
  local tag=$1 repo=$2 pattern=$3 dir=$4 attempt=1
  until gh release download "$tag" --repo "$repo" --pattern "$pattern" \
    --dir "$dir" --clobber 2>"$cache/download.err"; do
    cat "$cache/download.err" >&2
    if grep -qiE "HTTP 4[0-9][0-9]|not found|release not found" "$cache/download.err"; then
      exit 1
    fi
    if [[ $attempt -ge 3 ]]; then
      echo "$pattern: giving up after $attempt attempts" >&2
      exit 1
    fi
    echo "$pattern: attempt $attempt failed, retrying in $((attempt * 5))s" >&2
    sleep $((attempt * 5))
    attempt=$((attempt + 1))
  done
}

fetch() {
  local key=$1 asset=$2 dest=$3
  local tag expected actual repo
  # A pin names where its asset is published when that is not yurt-packages
  # (the CPython blob is a yurt-playground release).
  repo=$(jq -r ".$key.releaseRepo // \"$default_repo\"" "$pins")
  tag=$(jq -r ".$key.release" "$pins")
  expected=$(jq -r ".$key.sha256" "$pins")
  [[ -n "$tag" && "$tag" != "null" ]] || {
    echo "artifacts/pins.json has no $key.release tag" >&2
    exit 1
  }
  echo "fetching $asset from $repo $tag" >&2
  download "$tag" "$repo" "$asset" "$cache"
  actual=$(shasum -a 256 "$cache/$asset" | cut -d' ' -f1)
  if [[ "$actual" != "$expected" ]]; then
    echo "$asset sha256 mismatch: got $actual, pin $expected" >&2
    exit 1
  fi
  mv "$cache/$asset" "$root/$dest"
  echo "installed $tag/$asset as $dest" >&2
}

fetch kernelWasm kernel-wasm.wasm artifacts/yurt_kernel.wasm
fetch image playground-image.yurtimg artifacts/playground.yurtimg
# The slim image the browser boots, published next to the full one, when
# the train pins one.
if [[ "$(jq -r '.browserImage.release // empty' "$pins")" != "" ]]; then
  fetch browserImage playground-slim.yurtimg artifacts/playground-slim.yurtimg
else
  # One from earlier pins would be shipped and listed by the static build.
  rm -f "$root/artifacts/playground-slim.yurtimg"
fi
# The slim image as verified chunks (yurtos-kernel#5615), when the train
# pins their index: the image release's playground-slim.chunks.tar,
# unpacked into artifacts/image-chunks/<pin>/ and checked against the pin
# there (scripts/install-image-chunks.ts), so the static build serves them
# with no cargo; nothing is downloaded when that directory is already
# installed and checks. Then, for the deploy only
# (YURT_INSTALL_KEPT_IMAGE_CHUNKS=1, deploy-pages.yml), each earlier train's
# in keptImageChunks, so a tab opened before a deploy still reads its
# chunks: any problem with one of those is a warning (the site ships
# without it), never a failed install.
# install_image_chunks REPO TAG PIN
install_image_chunks() (
  repo=$1 tag=$2 pin=$3
  [[ "$pin" =~ ^[0-9a-f]{64}$ ]] || { echo "not a chunk index pin: $pin" >&2; exit 1; }
  command -v deno >/dev/null 2>&1 || { echo "install-pinned-artifacts: deno is required for the image chunks" >&2; exit 1; }
  if deno run --allow-read "$root/scripts/install-image-chunks.ts" --check "$pin" "$root/artifacts/image-chunks"; then
    echo "artifacts/image-chunks/$pin is installed and checks" >&2
    exit 0
  fi
  mkdir -p "$cache/chunks-$pin" || exit 1
  echo "fetching playground-slim.chunks.tar from $repo $tag" >&2
  download "$tag" "$repo" playground-slim.chunks.tar "$cache/chunks-$pin" || exit 1
  deno run --allow-read --allow-write "$root/scripts/install-image-chunks.ts" \
    "$cache/chunks-$pin/playground-slim.chunks.tar" "$pin" "$root/artifacts/image-chunks" || exit 1
  rm -rf "$cache/chunks-$pin"
  echo "installed $tag/playground-slim.chunks.tar as artifacts/image-chunks/$pin" >&2
)
chunk_pin=$(jq -r '.browserImage.chunkIndex // empty' "$pins")
if [[ -n "$chunk_pin" ]]; then
  install_image_chunks "$(jq -r ".browserImage.releaseRepo // \"$default_repo\"" "$pins")" \
    "$(jq -r '.browserImage.release' "$pins")" "$chunk_pin"
fi
while IFS= read -r kept; do
  kept_pin=$(jq -r '.chunkIndex // empty | strings' <<< "$kept" 2>/dev/null || true)
  kept_repo=$(jq -r '.releaseRepo // empty | strings' <<< "$kept" 2>/dev/null || true)
  kept_tag=$(jq -r '.release // empty | strings' <<< "$kept" 2>/dev/null || true)
  [[ -n "$kept_pin" && "$kept_pin" != "$chunk_pin" ]] || continue
  if [[ -z "$kept_repo" || -z "$kept_tag" ]] || ! install_image_chunks "$kept_repo" "$kept_tag" "$kept_pin"; then
    echo "WARNING: the kept image chunks $kept_pin were not installed; the site ships without them (tabs opened on that train must reload)" >&2
  fi
done < <(if [[ "${YURT_INSTALL_KEPT_IMAGE_CHUNKS:-}" == 1 ]]; then
  jq -c '.keptImageChunks // [] | if type == "array" then .[] else empty end' "$pins"
fi)
fetch pythonSeal python3-seal.wasm public/demo/python3-seal.wasm
# Each device's sealed sandbox (src/snapshot_pin.ts SNAPSHOT_KINDS:
# `snapshot` the desktop's, `tabletSnapshot` (a phone's too),
# `goSnapshot`, `playwrightSnapshot`, `rustSnapshot`) and the ready notebook
# (`notebookSnapshot`, which the notebook starts cold without), when the
# train pins it and the caller asks for it: YURT_INSTALL_SNAPSHOT=1 fetches
# every kind (the deploy, which publishes them), or a space-separated list of
# pin keys only those (CI's jupyterlite scene, whose notebook must restore
# `snapshot`). Up to 132 MB each, so no other test fetches one. A
# yurt-playground release of its parts, joined here and checked against
# the whole file's sha256 the pin records. Each is optional: any problem
# with one -- a malformed entry, a failed download, a wrong sha256 -- is a
# warning and no snapshot of that kind, never a failed install (the
# default page must still ship, booting the image).
# install_snapshot KEY ASSET
install_snapshot() (
  key=$1 asset=$2
  repo=$(jq -er ".$key.releaseRepo | strings" "$pins") || exit 1
  tag=$(jq -er ".$key.release | strings" "$pins") || exit 1
  expected=$(jq -er ".$key.sha256 | strings" "$pins") || exit 1
  echo "fetching $asset from $repo $tag" >&2
  download "$tag" "$repo" "$asset.[0-9]*" "$cache/$key" || exit 1
  # The parts are transport only: joined in order, and the whole checked.
  count=$(find "$cache/$key" -name "$asset.[0-9]*" | wc -l | tr -d ' ')
  : > "$cache/$asset" || exit 1
  for ((i = 0; i < count; i++)); do
    cat "$cache/$key/$asset.$i" >> "$cache/$asset" || exit 1
  done
  actual=$(shasum -a 256 "$cache/$asset" | cut -d' ' -f1)
  if [[ "$actual" != "$expected" ]]; then
    echo "$asset sha256 mismatch: got $actual, pin $expected" >&2
    exit 1
  fi
  mkdir -p "$root/public/snapshot" &&
    mv "$cache/$asset" "$root/public/snapshot/$asset" || exit 1
  echo "installed $tag/$asset as public/snapshot/$asset" >&2
)

for kind in snapshot:sandbox.seal.zip tabletSnapshot:tablet.seal.zip goSnapshot:go.seal.zip playwrightSnapshot:playwright.seal.zip rustSnapshot:rust.seal.zip notebookSnapshot:notebook.seal.zip; do
  key=${kind%%:*} asset=${kind#*:}
  if [[ "$(jq -r ".$key // empty" "$pins")" == "" ]]; then
    # One from earlier pins would be checked and left out by the static
    # build; it is not this train's.
    rm -f "$root/public/snapshot/$asset"
  elif [[ "${YURT_INSTALL_SNAPSHOT:-}" == 1 || " ${YURT_INSTALL_SNAPSHOT:-} " == *" $key "* ]]; then
    if ! install_snapshot "$key" "$asset"; then
      echo "WARNING: the pinned $key was not installed; the site ships without it (that device boots the image)" >&2
      rm -f "$root/public/snapshot/$asset"
    fi
  else
    echo "$asset not fetched (YURT_INSTALL_SNAPSHOT=1 fetches it)" >&2
  fi
done
