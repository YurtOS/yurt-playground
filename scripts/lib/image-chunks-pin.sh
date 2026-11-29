# shellcheck shell=bash
# image-chunks-pin.sh -- sourced by release-playground.sh.
#
# The slim image as verified chunks (yurtos-kernel#5615): the image release
# carries playground-slim.chunk-index (whose sha256 is the pin) and
# playground-slim.chunks.tar (yurt-ports' release workflow cuts them with
# the kernel's yurt-image-chunks producer). The train pins the index as
# browserImage.chunkIndex, and keeps the previous trains' chunked images in
# keptImageChunks, so the deploy keeps serving them and a tab opened before
# it still reads its chunks (scripts/install-pinned-artifacts.sh,
# scripts/build-static.ts publishImageChunks). The path is per pin, so a
# few are enough.

# How many earlier trains' chunked images the site keeps serving.
KEPT_IMAGE_CHUNKS=2

# image_chunks_pins OLD_PINS SLIM_JSON CHUNK_INDEX: one JSON object,
# {browserImage, keptImageChunks}. browserImage is SLIM_JSON (null: the
# train pins no slim image) with chunkIndex CHUNK_INDEX when that is
# non-empty. keptImageChunks is, newest first, OLD_PINS' own chunked slim
# image and then its keptImageChunks, each as {chunkIndex, releaseRepo,
# release}, without the new pin, a repeat or a malformed entry, at most
# KEPT_IMAGE_CHUNKS of them. A resumed train (OLD_PINS already this
# train's) gives the same list again.
image_chunks_pins() {
  local old=$1 slim=$2 chunk_index=$3
  jq -c --argjson slim "$slim" --arg chunk "$chunk_index" --argjson keep "$KEPT_IMAGE_CHUNKS" '
    def entry: {chunkIndex, releaseRepo, release};
    def wellformed:
      (.chunkIndex | type == "string" and test("^[0-9a-f]{64}$"))
      and (.releaseRepo | type == "string" and test("^[A-Za-z0-9][A-Za-z0-9_.-]*/[A-Za-z0-9][A-Za-z0-9_.-]*$"))
      and (.release | type == "string" and . != "");
    ($slim | if . != null and $chunk != "" then . + {chunkIndex: $chunk} else . end) as $new
    | ([.browserImage // empty | select(type == "object" and .chunkIndex != null) | entry]
       + ((.keptImageChunks // []) | if type == "array" then map(select(type == "object") | entry) else [] end))
    | map(select(wellformed and .chunkIndex != ($new.chunkIndex // "")))
    | reduce .[] as $e ([]; if any(.[]; .chunkIndex == $e.chunkIndex) then . else . + [$e] end)
    | {browserImage: $new, keptImageChunks: .[:$keep]}' "$old"
}
