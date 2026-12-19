#!/usr/bin/env bash

# Production and development use the same upstream bytes, but separate caches
# and code identities. Update the version and verified digest together.
CORPTIE_NODE_VERSION="24.20.0"
CORPTIE_NODE_SHA256="40e5607e5ecb3db9192723776da2d75d966260fc74a7a9e731c1bd67dda96bc8"
CORPTIE_NODE_NAME="node-v${CORPTIE_NODE_VERSION}-darwin-arm64"

corptie_bundled_node_archive() (
  set -euo pipefail
  local cache="$1" archive="$1/${CORPTIE_NODE_NAME}.tar.gz" partial
  if [[ "$(uname -s)" != Darwin || "$(uname -m)" != arm64 ]]; then
    echo "The bundled Node runtime requires Apple Silicon macOS." >&2
    exit 1
  fi
  mkdir -p "${cache}"
  if [[ ! -f "${archive}" ]]; then
    partial="$(mktemp "${archive}.partial.XXXXXX")"
    trap 'rm -f "${partial}"' EXIT
    curl --fail --location --proto '=https' --tlsv1.2 --retry 3 \
      "https://nodejs.org/dist/v${CORPTIE_NODE_VERSION}/${CORPTIE_NODE_NAME}.tar.gz" -o "${partial}"
    printf '%s  %s\n' "${CORPTIE_NODE_SHA256}" "${partial}" | shasum -a 256 -c - >&2
    mv -f "${partial}" "${archive}"
  else
    printf '%s  %s\n' "${CORPTIE_NODE_SHA256}" "${archive}" | shasum -a 256 -c - >&2
  fi
  printf '%s\n' "${archive}"
)
