#!/usr/bin/env bash
# Build the self-hosted server's image (server/Dockerfile) from the site in
# dist/ (`deno task build-static --server`), with the third-party notices of
# the release train that site was built from.
#
#   scripts/build-server-image.sh TAG [docker buildx build options...]
#
# Needs the train's source release and its yurtos/yurt image: both are public,
# and docs/MAINTAINING.md publishes them first.
set -euo pipefail
tag=${1:?usage: $0 TAG [docker buildx build options...]}
shift
cd "$(dirname "$0")/.."
train=$(jq -er '.train | strings' artifacts/pins.json)
# yurt_0.1.3+playground.<date>.<rev>_amd64.deb: as yurt-sandbox tags its image.
deb=$(jq -er '.yurtCli.assets["x86_64-unknown-linux-gnu"] | strings' artifacts/pins.json)
[[ "$deb" =~ ^yurt_([A-Za-z0-9.+~-]+)_amd64\.deb$ ]] ||
  { echo "artifacts/pins.json: unexpected yurtCli package: $deb" >&2; exit 1; }
version=$(tr '+~' '--' <<< "${BASH_REMATCH[1]}")
docker buildx build -f server/Dockerfile -t "$tag" \
  --build-arg "TRAIN=$train" --build-arg "YURT_IMAGE=yurtos/yurt:$version" \
  "$@" .
