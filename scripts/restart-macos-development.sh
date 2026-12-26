#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd -P)"
cd "${ROOT_DIR}"
source "${ROOT_DIR}/scripts/development-launch-mode.sh"
source "${ROOT_DIR}/scripts/macos-development-runtime.sh"
corptie_clear_inherited_run_environment
REUSE_BUILD=false
if [[ "${1:-}" == --reuse-build ]]; then
  REUSE_BUILD=true
  shift
fi
SHOWCASE=""
SHOWCASE_LANGUAGE=""
case "${1:-}" in
  --showcase)    SHOWCASE_LANGUAGE=zh ;;
  --showcase-en) SHOWCASE_LANGUAGE=en ;;
esac
if [[ -n "${SHOWCASE_LANGUAGE}" ]]; then
  shift
  REUSE_BUILD=true
  # Keep the original history-only takes untouched.
  SHOWCASE="${DEMO:-interactive}"
  if [[ ! "${SHOWCASE}" =~ ^[a-z0-9-]{1,32}$ ]]; then
    echo "Use 1–32 lowercase letters, digits or hyphens, such as DEMO=take2." >&2
    exit 64
  fi
  # A dot cannot appear in a take name. Keep the original Chinese directory
  # and defaults suite, including for takes already named "en" or "studio-en".
  if [[ "${SHOWCASE_LANGUAGE}" == en ]]; then SHOWCASE+=".en"; fi
fi
DEVELOPMENT_LAUNCH_MODE="$(corptie_development_launch_mode foreground "$@")"
MACOS_PACKAGE_DIR="${ROOT_DIR}/apps/macos"
MACOS_BUILD_TRIPLE="$(uname -m)-apple-macosx"
BUILD_DIR="${MACOS_PACKAGE_DIR}/.build/${MACOS_BUILD_TRIPLE}/debug"
BUILD_BIN="${BUILD_DIR}/CorptieMac"
APP_BIN="${BUILD_DIR}/Corptie Development.app/Contents/MacOS/CorptieMac"
MACOS_SDK_PATH="$(xcrun --sdk macosx --show-sdk-path)"
MACOS_SDK_VERSION="$(xcrun --sdk macosx --show-sdk-version)"
EXTERNAL_RUNTIME_ROOT="${CORPTIE_DEVELOPMENT_RUNTIME_ROOT:-/Volumes/T9/CorptieData/development-launcher}"
corptie_use_development_node
WORKTREE_HASH="$(printf '%s' "${ROOT_DIR}" | shasum -a 256 | awk '{print substr($1,1,24)}')"
WORKTREE_RUNTIME_ROOT="${EXTERNAL_RUNTIME_ROOT}/worktrees/${WORKTREE_HASH}"
mkdir -p "${WORKTREE_RUNTIME_ROOT}"
exec 8>"${WORKTREE_RUNTIME_ROOT}/launch.lock"
/usr/bin/lockf -t 0 8
if [[ -n "${SHOWCASE}" ]]; then
  # Share only the build and launch lock with make dev. Never clone preview
  # data, inherit a caller's database, or reuse their client selection state.
  WORKTREE_RUNTIME_ROOT="${WORKTREE_RUNTIME_ROOT}/showcase-${SHOWCASE}"
  mkdir -p "${WORKTREE_RUNTIME_ROOT}"
  unset CORPTIE_DB_PATH CORPTIE_BACKEND_PORT CORPTIE_DEVELOPMENT_BACKEND_PORT CORPTIE_APP_LOG CORPTIE_BACKEND_LOG
  CORPTIE_DEVELOPMENT_DATA_ROOT="${WORKTREE_RUNTIME_ROOT}/data"
  export CORPTIE_HOME="${CORPTIE_DEVELOPMENT_DATA_ROOT}"
  export CORPTIE_DATA_ROOT="${CORPTIE_DEVELOPMENT_DATA_ROOT}"
  export CORPTIE_DATA_ROOT_SELECTION_PATH="${WORKTREE_RUNTIME_ROOT}/data-root.json"
  CORPTIE_RUN_ISOLATION_DATA_ROOT="${WORKTREE_RUNTIME_ROOT}/run-isolation"
  CORPTIE_DEVELOPMENT_FIXTURES=0
fi
SHARED_PREVIEW_ROOT="${EXTERNAL_RUNTIME_ROOT}/shared-preview-data"
if [[ -z "${CORPTIE_DEVELOPMENT_DATA_ROOT:-}" && ! -e "${WORKTREE_RUNTIME_ROOT}/preview-data" \
      && -f "${SHARED_PREVIEW_ROOT}/.preview-only" \
      && -f "${SHARED_PREVIEW_ROOT}/development/database/corptie.sqlite" ]]; then
  # One stable browsing dataset, cloned on APFS for each Worktree. Backends
  # must retain distinct Data Roots because each owns its own process lock.
  "${DEVELOPMENT_NODE}" "${ROOT_DIR}/scripts/clone-development-preview-data.mjs" clone "${SHARED_PREVIEW_ROOT}" "${WORKTREE_RUNTIME_ROOT}/preview-data"
  echo "Development preview cloned from shared dataset."
fi
LEGACY_APP_LAUNCH_LABEL="com.corptie.mac.development.${WORKTREE_HASH}"
LEGACY_BACKEND_LAUNCH_LABEL="com.corptie.backend.development.${WORKTREE_HASH}"
APP_LOG="${CORPTIE_APP_LOG:-${WORKTREE_RUNTIME_ROOT}/logs/app.log}"
BACKEND_LOG="${CORPTIE_BACKEND_LOG:-${WORKTREE_RUNTIME_ROOT}/logs/backend.log}"
DEVELOPMENT_DATA_ROOT="${CORPTIE_DEVELOPMENT_DATA_ROOT:-${WORKTREE_RUNTIME_ROOT}/backend-data}"
if [[ -z "${CORPTIE_DEVELOPMENT_DATA_ROOT:-}" && -f "${WORKTREE_RUNTIME_ROOT}/preview-data/.preview-only" ]]; then
  "${DEVELOPMENT_NODE}" "${ROOT_DIR}/scripts/clone-development-preview-data.mjs" verify "${WORKTREE_RUNTIME_ROOT}/preview-data"
  DEVELOPMENT_DATA_ROOT="${WORKTREE_RUNTIME_ROOT}/preview-data"
  echo "Development preview: read-only snapshot; execution is disabled."
fi
DEVELOPMENT_PREVIEW_SESSION_ID=""
if [[ -f "${DEVELOPMENT_DATA_ROOT}/.preview-only" ]]; then
  DEVELOPMENT_PREVIEW_SESSION_ID="session:development-structured-preview-v1"
fi
RUN_ISOLATION_DATA_ROOT="${CORPTIE_RUN_ISOLATION_DATA_ROOT:-${WORKTREE_RUNTIME_ROOT}/run-isolation}"
PRESENTATION_DATA_DIR="${WORKTREE_RUNTIME_ROOT}/presentation"
USER_DEFAULTS_SUITE="com.corptie.development.${WORKTREE_HASH}"
if [[ -n "${SHOWCASE}" ]]; then
  USER_DEFAULTS_SUITE+=".showcase.${SHOWCASE}"
  DEVELOPMENT_PREVIEW_SESSION_ID="session:showcase-favorites"
fi
BACKEND_PORT_FILE="${WORKTREE_RUNTIME_ROOT}/backend-port"
BACKEND_PORT_EXPLICIT=false
if [[ -n "${CORPTIE_DEVELOPMENT_BACKEND_PORT:-}" ]]; then
  BACKEND_PORT="${CORPTIE_DEVELOPMENT_BACKEND_PORT}"
  BACKEND_PORT_EXPLICIT=true
elif [[ "${REUSE_BUILD}" == true && "${CORPTIE_ENV:-}" != production && -n "${CORPTIE_BACKEND_PORT:-}" ]]; then
  BACKEND_PORT="${CORPTIE_BACKEND_PORT}"
  BACKEND_PORT_EXPLICIT=true
elif [[ -f "${BACKEND_PORT_FILE}" ]] && [[ "$(<"${BACKEND_PORT_FILE}")" =~ ^[0-9]+$ ]]; then
  BACKEND_PORT="$(<"${BACKEND_PORT_FILE}")"
else
  # Spread Development Apps across a private loopback range. A collision is
  # resolved below without stopping a listener owned by another Worktree.
  BACKEND_PORT="$((48000 + 16#${WORKTREE_HASH:0:6} % 1000))"
fi
PRODUCTION_BACKEND_PORT=47321
if [[ ! "${BACKEND_PORT}" =~ ^[1-9][0-9]{0,4}$ ]] || (( BACKEND_PORT > 65535 || BACKEND_PORT == PRODUCTION_BACKEND_PORT )); then
  echo "Invalid or reserved development backend port: ${BACKEND_PORT}" >&2
  exit 64
fi

PRODUCTION_BACKEND_PID_BEFORE="$(lsof -tiTCP:"${PRODUCTION_BACKEND_PORT}" -sTCP:LISTEN 2>/dev/null | head -1 || true)"

if [[ -z "${SHOWCASE}" ]]; then mkdir -p "${DEVELOPMENT_DATA_ROOT}"; fi
mkdir -p "$(dirname "${APP_LOG}")" "$(dirname "${BACKEND_LOG}")" "${PRESENTATION_DATA_DIR}" \
  "${RUN_ISOLATION_DATA_ROOT}"

# A first-use permission prompt can hold up one instance. Reserve just its
# port until the app's own backend is listening, leaving other trees free.
reserve_backend_port() {
  exec 7>"${EXTERNAL_RUNTIME_ROOT}/ports/$1.lock"
  if /usr/bin/lockf -s -t 0 7 && ! lsof -tiTCP:"$1" -sTCP:LISTEN >/dev/null 2>&1; then
    return 0
  fi
  exec 7>&-
  return 1
}

select_available_backend_port() {
  local start="$1"
  local candidate
  for offset in {0..999}; do
    candidate="$((48000 + (start + offset) % 1000))"
    if reserve_backend_port "${candidate}"; then
      BACKEND_PORT="${candidate}"
      return 0
    fi
  done
  echo "No free Development backend port is available in 48000-48999." >&2
  return 1
}

stop_pids() {
  local label="$1"
  shift
  local pids=("$@")
  if (( ${#pids[@]} == 0 )); then
    return
  fi

  echo "Stopping ${label}: ${pids[*]}"
  kill "${pids[@]}" 2>/dev/null || true
  for _ in {1..20}; do
    local alive=()
    for pid in "${pids[@]}"; do
      kill -0 "${pid}" 2>/dev/null && alive+=("${pid}")
    done
    if (( ${#alive[@]} == 0 )); then
      return
    fi
    sleep 0.1
  done

  echo "Force stopping ${label}: ${pids[*]}"
  kill -9 "${pids[@]}" 2>/dev/null || true
  for _ in {1..20}; do
    local still_alive=false
    for pid in "${pids[@]}"; do
      if kill -0 "${pid}" 2>/dev/null; then
        still_alive=true
      fi
    done
    [[ "${still_alive}" == false ]] && return
    sleep 0.1
  done

  echo "Unable to stop ${label}."
  exit 1
}

linked_macos_sdk_version() {
  local binary="$1"
  xcrun vtool -show-build "${binary}" 2>/dev/null \
    | awk '$1 == "sdk" { print $2; exit }'
}

if [[ -x "${BUILD_BIN}" ]]; then
  LINKED_SDK_VERSION="$(linked_macos_sdk_version "${BUILD_BIN}")"
  if [[ "${LINKED_SDK_VERSION}" != "${MACOS_SDK_VERSION}" ]]; then
    echo "Discarding macOS build cache linked against SDK ${LINKED_SDK_VERSION:-unknown}; current SDK is ${MACOS_SDK_VERSION}."
    swift package --package-path "${MACOS_PACKAGE_DIR}" clean
  fi
fi

DEVELOPMENT_SOURCE_BRANCH="$(git -C "${ROOT_DIR}" symbolic-ref --short -q HEAD || git -C "${ROOT_DIR}" rev-parse --short HEAD)"

if [[ "${REUSE_BUILD}" != true || ! -x "${BUILD_BIN}" || ! -x "${BUILD_DIR}/CorptieComputerUse" ]]; then
  echo "Building Corptie macOS development app with macOS SDK ${MACOS_SDK_VERSION}..."
  # Xcode 27's native backend stamps the selected SDK in LC_BUILD_VERSION.
  # Disable only SwiftPM's inner manifest sandbox, which fails to apply on 27.
  swift build \
    --package-path "${MACOS_PACKAGE_DIR}" \
    --disable-sandbox \
    --disable-build-manifest-caching \
    --build-system native \
    --sdk "${MACOS_SDK_PATH}"
fi
LINKED_SDK_VERSION="$(linked_macos_sdk_version "${BUILD_BIN}")"
if [[ "${LINKED_SDK_VERSION}" != "${MACOS_SDK_VERSION}" ]]; then
  echo "CorptieMac linked against SDK ${LINKED_SDK_VERSION:-unknown}, expected ${MACOS_SDK_VERSION}." >&2
  exit 1
fi
# Existing node_modules may predate the ACP turn-start receipt patch.
"${DEVELOPMENT_NODE}" "${ROOT_DIR}/apps/backend/scripts/apply-codex-acp-patch.mjs"
if [[ "${REUSE_BUILD}" != true || ! -f "${ROOT_DIR}/apps/backend/native/corptie_native.node" ]]; then
  echo "Building Corptie backend native safety module..."
  npm --prefix "${ROOT_DIR}/apps/backend" run build:native
fi

app_pids=()
while IFS= read -r pid; do
  app_pids+=("${pid}")
done < <(corptie_development_app_pids "${APP_BIN}" "${BUILD_BIN}")
if [[ "${REUSE_BUILD}" == true ]] && (( ${#app_pids[@]} > 0 )); then
  if [[ -n "${SHOWCASE}" ]]; then
    echo "Quit this worktree's Corptie Development app before opening a demo." >&2
    exit 1
  fi
  echo "This worktree's app is already running. Use make restart to replace it." >&2
  exit 1
fi
if [[ -n "${SHOWCASE}" ]]; then
  CORPTIE_ENV=development "${DEVELOPMENT_NODE}" "${ROOT_DIR}/scripts/seed-development-showcase.mjs" "${DEVELOPMENT_DATA_ROOT}"
fi
APP_BIN="$(corptie_package_development_app "${BUILD_DIR}" "${CORPTIE_APP_SIGNING_IDENTITY}")"
# Only remove obsolete launchd jobs belonging to this worktree.
if [[ -z "${SHOWCASE}" ]]; then
  launchctl bootout "gui/$(id -u)/${LEGACY_APP_LAUNCH_LABEL}" >/dev/null 2>&1 || true
  launchctl bootout "gui/$(id -u)/${LEGACY_BACKEND_LAUNCH_LABEL}" >/dev/null 2>&1 || true
fi
if (( ${#app_pids[@]} > 0 )); then
  stop_pids "CorptieMac" "${app_pids[@]}"
fi

echo "Stopping existing Corptie development backend processes..."
backend_pids=()
while IFS= read -r pid; do
  [[ -n "${pid}" ]] || continue
  process_cwd="$(lsof -a -p "${pid}" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p' | head -1 || true)"
  process_command="$(ps -ww -p "${pid}" -o command= 2>/dev/null || true)"
  if [[ "${REUSE_BUILD}" != true && "${process_cwd}" == "${ROOT_DIR}/apps/backend" &&
        ( "${process_command}" == "node src/server.mjs" || "${process_command}" == "${DEVELOPMENT_NODE} src/server.mjs" ) ]]; then
    backend_pids+=("${pid}")
  fi
done < <(lsof -tiTCP:"${BACKEND_PORT}" -sTCP:LISTEN 2>/dev/null || true)
if (( ${#backend_pids[@]} > 0 )); then
  stop_pids "development backend" "${backend_pids[@]}"
fi

mkdir -p "${EXTERNAL_RUNTIME_ROOT}/ports"
if ! reserve_backend_port "${BACKEND_PORT}"; then
  if [[ "${BACKEND_PORT_EXPLICIT}" == true ]]; then
    echo "Explicit Development port ${BACKEND_PORT} is still occupied."
    exit 1
  fi
  previous_port="${BACKEND_PORT}"
  select_available_backend_port "${BACKEND_PORT}"
  echo "Development port ${previous_port} belongs to another process; using ${BACKEND_PORT} for this Worktree."
fi
printf '%s\n' "${BACKEND_PORT}" >"${BACKEND_PORT_FILE}"

: >"${BACKEND_LOG}"

echo "Starting CorptieMac..."
export CORPTIE_ENV=development
export CORPTIE_DEVELOPMENT_SOURCE_BRANCH="${DEVELOPMENT_SOURCE_BRANCH}"
export CORPTIE_DEVELOPMENT_LAUNCH_MODE="${DEVELOPMENT_LAUNCH_MODE}"
export CORPTIE_BACKEND_PORT="${BACKEND_PORT}"
export CORPTIE_DATA_ROOT="${DEVELOPMENT_DATA_ROOT}"
export CORPTIE_DATA_ROOT_SELECTION_PATH="${WORKTREE_RUNTIME_ROOT}/data-root.json"
export CORPTIE_RUN_ISOLATION_DATA_ROOT="${RUN_ISOLATION_DATA_ROOT}"
export CORPTIE_DEVELOPMENT_FIXTURES="${CORPTIE_DEVELOPMENT_FIXTURES:-1}"
export CORPTIE_DEVELOPMENT_PREVIEW_SESSION_ID="${DEVELOPMENT_PREVIEW_SESSION_ID}"
export CORPTIE_DEVELOPMENT_BACKEND_LAUNCHER="${ROOT_DIR}/scripts/start-backend-development.sh"
export CORPTIE_DEVELOPMENT_BACKEND_LOG="${BACKEND_LOG}"
export CORPTIE_COMPUTER_USE_HELPER="${BUILD_DIR}/Corptie Development.app/Contents/Helpers/CorptieComputerUse"
export CORPTIE_USER_DEFAULTS_SUITE="${USER_DEFAULTS_SUITE}"
export CORPTIE_PRESENTATION_DATA_DIR="${PRESENTATION_DATA_DIR}"
WAIT_FOR_APP_EXIT="${REUSE_BUILD}"
if [[ -n "${SHOWCASE}" ]]; then WAIT_FOR_APP_EXIT=false; fi
corptie_launch_development_app "${APP_BIN}" "${APP_LOG}" "${DEVELOPMENT_LAUNCH_MODE}" "${WAIT_FOR_APP_EXIT}" "${SHOWCASE_LANGUAGE}"
APP_PID="${DEVELOPMENT_APP_PID}"
cleanup_failed_launch() {
  [[ "$(ps -ww -p "${APP_PID}" -o comm= 2>/dev/null || true)" == "${APP_BIN}" ]] || return 0
  if [[ -n "${BACKEND_PID:-}" && "$(ps -p "${BACKEND_PID}" -o ppid= | tr -d ' ')" == "${APP_PID}" ]]; then
    kill "${BACKEND_PID}" 2>/dev/null || true
  fi
  kill "${APP_PID}" 2>/dev/null || true
}
trap cleanup_failed_launch EXIT
trap 'exit 130' INT TERM

# CorptieMac owns the backend as a direct child Process and starts it during
# applicationDidFinishLaunching.
if ! BACKEND_PID="$(corptie_wait_for_development_backend "${APP_PID}" "${BACKEND_PORT}" "${SHOWCASE:+store}")"; then
  echo "App-owned backend did not become ready in time. Log:"
  tail -n 80 "${APP_LOG}" || true
  tail -n 80 "${BACKEND_LOG}" || true
  exit 1
fi
exec 7>&- 8>&-

echo "Development launch mode: ${DEVELOPMENT_LAUNCH_MODE}"

PRODUCTION_BACKEND_PID_AFTER="$(lsof -tiTCP:"${PRODUCTION_BACKEND_PORT}" -sTCP:LISTEN 2>/dev/null | head -1 || true)"
if [[ -n "${PRODUCTION_BACKEND_PID_BEFORE}" && "${PRODUCTION_BACKEND_PID_AFTER}" != "${PRODUCTION_BACKEND_PID_BEFORE}" ]]; then
  echo "Production backend changed during development restart (before=${PRODUCTION_BACKEND_PID_BEFORE}, after=${PRODUCTION_BACKEND_PID_AFTER:-stopped})."
  exit 1
fi
echo "Corptie backend started with pid ${BACKEND_PID}"
echo "Backend log: ${BACKEND_LOG}"
echo "CorptieMac started with pid ${APP_PID}"
echo "App diagnostics: macOS unified log (process CorptieMac)"
if [[ "${WAIT_FOR_APP_EXIT}" == true ]]; then
  wait "${DEVELOPMENT_OPEN_PID}"
fi
trap - EXIT INT TERM
