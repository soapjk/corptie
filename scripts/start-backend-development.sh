#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd -P)"
cd "${ROOT_DIR}/apps/backend"
if [[ "${CORPTIE_BACKEND_PORT:-}" == 47321 ]]; then
  unset CORPTIE_BACKEND_PORT
fi
export CORPTIE_ENV=development
export CORPTIE_BACKEND_PORT="${CORPTIE_BACKEND_PORT:-47322}"
# A host shell may inject NODE_OPTIONS that preloads a sandbox shim bound to
# that shell's process. This backend is a detached, long-lived child: once the
# parent exits, the shim's broker is gone and the next filesystem call crashes
# the server. Drop the inherited hook before exec'ing Node.
unset NODE_OPTIONS NODE_PATH
if [[ "$(uname -s)" == Darwin ]]; then
  source "${ROOT_DIR}/scripts/macos-development-runtime.sh"
  corptie_use_development_node
  exec "${DEVELOPMENT_NODE}" src/server.mjs "$@"
fi
exec node src/server.mjs "$@"
