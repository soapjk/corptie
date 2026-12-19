#!/usr/bin/env bash
set -euo pipefail

# Local integration test. Requires the same Apple Development certificate and
# external runtime root as make dev. No actual privacy access is requested.
ROOT="$(cd "$(dirname "$0")/../.." && pwd -P)"
source "${ROOT}/scripts/macos-development-runtime.sh"
scratch="$(mktemp -d "${TMPDIR:-/tmp}/corptie-dev-signing.XXXXXX")"
trap 'rm -rf "${scratch}"' EXIT

printf 'corrupt' >"${scratch}/${CORPTIE_NODE_NAME}.tar.gz"
if bash -ec 'source "$1"; corptie_bundled_node_archive "$2"' _ \
  "${ROOT}/scripts/bundled-node-source.sh" "${scratch}" >/dev/null 2>&1; then
  echo "An invalid archive must never reach codesign." >&2
  exit 1
fi

corptie_use_development_node
identity="${CORPTIE_APP_SIGNING_IDENTITY}"
node="${DEVELOPMENT_NODE}"
corptie_verify_development_code "${node}" com.corptie.backend.node.development "${identity}"
if corptie_verify_development_code "${node}" com.corptie.backend.node.development 'Apple Development: Other (NOT_THIS_TEAM)'; then
  echo "A cached runtime signed by a different developer must be rejected." >&2
  exit 1
fi
[[ "$("${node}" --version)" == "v${CORPTIE_NODE_VERSION}" ]]
inode="$(stat -f %i "${node}")"
export NODE_OPTIONS=--invalid-preload-for-test NODE_PATH=/untrusted
corptie_use_development_node
[[ -z "${NODE_OPTIONS:-}" && -z "${NODE_PATH:-}" ]]
[[ "$(command -v node)" == "${node}" && "$(stat -f %i "${DEVELOPMENT_NODE}")" == "${inode}" ]]
"${node}" -e 'new (require("node:sqlite").DatabaseSync)(":memory:").close()'
echo "Verified signed Node v${CORPTIE_NODE_VERSION}, unchanged on reuse"

# Compile different bytes in two independent output trees and rebuild the first.
# The designated requirement must be identical even as code hashes change.
for revision in 1 2 3; do
  build="${scratch}/tree $((revision % 2))"
  mkdir -p "${build}"/{CorptieMac_CorptieMac,CorptieConversation_CorptieConversation,SwiftMath_SwiftMath}.bundle
  printf 'int main(void) { return %d; }\n' "${revision}" | xcrun clang -x c - -o "${build}/CorptieMac"
  cp "${build}/CorptieMac" "${build}/CorptieComputerUse"
  bin="$(corptie_package_development_app "${build}" "${identity}")"
  app="${build}/Corptie Development.app"
  [[ "${bin}" == "${app}/Contents/MacOS/CorptieMac" ]]
  corptie_verify_development_code "${app}/Contents/Helpers/CorptieComputerUse" \
    com.corptie.computer-use.development "${identity}"
  requirement="$(codesign -d -r- "${app}" 2>&1 | sed -n 's/^designated => //p')"
  hash="$(codesign -dv --verbose=4 "${app}" 2>&1 | sed -n 's/^CDHash=//p')"
  [[ -n "${hash}" && "${hash}" != "${previous_hash:-}" ]]
  [[ "${requirement}" == *'identifier "com.corptie.mac.development"'* ]]
  [[ "${requirement}" == "${first_requirement:-$requirement}" ]]
  first_requirement="${requirement}"
  previous_hash="${hash}"
done
echo "Three different signed builds, two paths, one development identity"
