#!/usr/bin/env bash
# Run one acceptance leg of ci.yml: its scenes, one after another.
#
# Usage: scripts/ci-scenes.sh <scene>[+<scene>...]
#
# A scene is `<file>` or `<file>-<part>`: tests/<file>_e2e.ts, given the
# part. A failed scene does not stop the ones after it; the leg then fails
# and names every scene that did.
set -euo pipefail

failed=""
for scene in ${1//+/ }; do
  IFS=- read -r file part <<< "$scene"
  cmd=(deno run --allow-all "tests/${file}_e2e.ts" ${part:+"$part"})
  if [ "$scene" = webkit ]; then
    # In Playwright's image, with the same deno, workspace and deno cache, as
    # this runner's user so nothing in the workspace ends up owned by root.
    # --init: deno is not PID 1, so a signal stops it and WebKit.
    version=$(jq -r '.imports["playwright-webkit"]' deno.json)
    deno_dir=$(deno info --json | jq -r .denoDir)
    cmd=(docker run --rm --init --ipc=host --user "$(id -u):$(id -g)"
      -e HOME=/tmp -e DENO_DIR="$deno_dir"
      -e YURT_KERNEL_ROOT -e PLAYGROUND_REQUIRE_ARTIFACTS
      -v "$GITHUB_WORKSPACE:$GITHUB_WORKSPACE" -v "$deno_dir:$deno_dir"
      -v "$(command -v deno):/usr/local/bin/deno:ro" -w "$PWD"
      "mcr.microsoft.com/playwright:v${version#npm:playwright-webkit@}-noble"
      "${cmd[@]}")
  fi
  echo "=== scene $scene"
  start=$SECONDS
  if "${cmd[@]}"; then result=passed; else result=FAILED failed+=" $scene"; fi
  echo "=== scene $scene $result in $((SECONDS - start)) s"
done
[ -z "$failed" ] || { echo "::error::failed scenes:$failed"; exit 1; }
