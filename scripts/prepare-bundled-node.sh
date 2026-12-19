#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
source "${ROOT}/scripts/bundled-node-source.sh"
NAME="${CORPTIE_NODE_NAME}"
CACHE="${ROOT}/.build/bundled-node"
ARCHIVE="$(corptie_bundled_node_archive "${CACHE}")"
# Re-extract the verified archive rather than trusting a modified cache binary.
rm -rf "${CACHE:?}/${NAME}"
tar -xzf "${ARCHIVE}" -C "${CACHE}"
"${CACHE}/${NAME}/bin/node" -e 'const db = new (require("node:sqlite").DatabaseSync)(":memory:"); db.exec("SELECT 1"); db.close()'
printf '%s\n' "${CACHE}/${NAME}"
