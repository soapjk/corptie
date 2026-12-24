FROM registry-1.docker.io/library/node:24.22.2-bookworm-slim AS node
FROM registry-1.docker.io/library/rust:1.96.0-bookworm
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/npm
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm
WORKDIR /build
# Keep stdout exclusively for the completed archive.
ENTRYPOINT ["sh", "-ec", "tar -xf - && node scripts/package-backend-release.mjs archive \"$1\" /tmp/components \"$2\" >&2 && tar -cf - -C /tmp/components core.tar.gz runtime.tar.gz providers.tar.gz", "build"]
