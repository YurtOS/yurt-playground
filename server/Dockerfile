# The self-hosted server: one process, no state, nothing to install.
#
#   deno task build-static --server
#   scripts/build-server-image.sh yurt-server
#
# server/config.ts lists its settings, server/THIRD_PARTY_NOTICES.md what the
# image holds of others.

# The release train the site is built from, and its yurtos/yurt image.
ARG YURT_IMAGE
FROM --platform=$BUILDPLATFORM $YURT_IMAGE AS yurt

# What is made here is the same for every platform: Deno alone differs.
FROM --platform=$BUILDPLATFORM denoland/deno:distroless-2.7.14@sha256:230f9b5d81890d94843a53d416e1b45074d9cf37a2af1c98214cbe000d4c45a2 AS app
WORKDIR /app
ENV DENO_DIR=/app/.deno
COPY src/ src/
COPY relay/ relay/
COPY server/ server/
RUN ["deno", "cache", "--no-config", "server/main.ts"]

FROM denoland/deno:distroless-2.7.14@sha256:230f9b5d81890d94843a53d416e1b45074d9cf37a2af1c98214cbe000d4c45a2
WORKDIR /app
ENV DENO_DIR=/app/.deno DENO_NO_UPDATE_CHECK=1
COPY server/THIRD_PARTY_NOTICES.md LICENSE /usr/share/doc/yurt-server/
ARG TRAIN
# Fails for a train whose source is not published. Not first: the directory
# would get the file's mode.
ADD --chmod=444 https://github.com/YurtOS/yurt-playground/releases/download/gpl-sources-$TRAIN/THIRD_PARTY_SOURCES.md /usr/share/doc/yurt-server/
COPY --from=yurt /usr/share/doc/yurt/licenses/ /usr/share/doc/yurt-server/licenses/
COPY --from=app /app/ ./
COPY dist/ dist/
USER 65532:65532
EXPOSE 8080
ENTRYPOINT ["deno", "run", "--no-config", "--cached-only", "--allow-env", "--allow-read", "--allow-net", "server/main.ts"]
