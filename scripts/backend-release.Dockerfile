FROM registry-1.docker.io/library/node:24.22.2-bookworm-slim AS node
FROM registry-1.docker.io/library/rust:1.96.0-bookworm
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/npm
# node-pty builds with node-gyp. Use the headers matching the bundled Node.
COPY --from=node /usr/local/include/node /usr/local/include/node
ENV npm_package_config_node_gyp_nodedir=/usr/local
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm
# Colima emulates amd64 on Apple Silicon. Keep Cargo links serial and use
# Bookworm's GNU ld instead of the bundled LLD on this build path.
ENV CARGO_BUILD_JOBS=1 RUSTFLAGS="-C linker-features=-lld"
WORKDIR /build
# Keep stdout exclusively for the completed archive.
ENTRYPOINT ["sh", "-ec", "tar -xf - && node scripts/package-backend-release.mjs archive \"$1\" /tmp/components \"$2\" >&2 && tar -cf - -C /tmp/components core.tar.gz runtime.tar.gz providers.tar.gz", "build"]
