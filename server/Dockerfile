# The self-hosted server: one process, no state, nothing to install.
#
#   deno task build-static --server
#   docker build -f server/Dockerfile -t yurt-server .
#
# server/config.ts lists its settings.
FROM denoland/deno:distroless-2.7.14@sha256:230f9b5d81890d94843a53d416e1b45074d9cf37a2af1c98214cbe000d4c45a2
WORKDIR /app
ENV DENO_DIR=/app/.deno DENO_NO_UPDATE_CHECK=1
COPY src/ src/
COPY relay/ relay/
COPY server/ server/
RUN ["deno", "cache", "--no-config", "server/main.ts"]
COPY dist/ dist/
USER 65532:65532
EXPOSE 8080
ENTRYPOINT ["deno", "run", "--no-config", "--cached-only", "--allow-env", "--allow-read", "--allow-net", "server/main.ts"]
