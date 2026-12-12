#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd -P)"
source "${ROOT_DIR}/scripts/development-launch-mode.sh"
corptie_clear_inherited_run_environment
DEVELOPMENT_LAUNCH_MODE="$(corptie_development_launch_mode foreground "$@")"
MACOS_PACKAGE_DIR="${ROOT_DIR}/apps/macos"
MACOS_BUILD_TRIPLE="$(uname -m)-apple-macosx"
APP_BIN="${MACOS_PACKAGE_DIR}/.build/${MACOS_BUILD_TRIPLE}/debug/CorptieMac"
MACOS_SDK_PATH="$(xcrun --sdk macosx --show-sdk-path)"
MACOS_SDK_VERSION="$(xcrun --sdk macosx --show-sdk-version)"
EXTERNAL_RUNTIME_ROOT="${CORPTIE_DEVELOPMENT_RUNTIME_ROOT:-/Volumes/T9/CorptieData/development-launcher}"
if [[ "${EXTERNAL_RUNTIME_ROOT}" != /Volumes/* ]]; then
  echo "Development runtime root must be an explicitly configured external volume path." >&2
  exit 1
fi
WORKTREE_HASH="$(printf '%s' "${ROOT_DIR}" | shasum -a 256 | awk '{print substr($1,1,24)}')"
WORKTREE_RUNTIME_ROOT="${EXTERNAL_RUNTIME_ROOT}/worktrees/${WORKTREE_HASH}"
SHARED_PREVIEW_ROOT="${EXTERNAL_RUNTIME_ROOT}/shared-preview-data"
if [[ -z "${CORPTIE_DEVELOPMENT_DATA_ROOT:-}" && ! -e "${WORKTREE_RUNTIME_ROOT}/preview-data" \
      && -f "${SHARED_PREVIEW_ROOT}/.preview-only" \
      && -f "${SHARED_PREVIEW_ROOT}/development/database/corptie.sqlite" ]]; then
  # One stable browsing dataset, cloned on APFS for each Worktree. Backends
  # must retain distinct Data Roots because each owns its own process lock.
  mkdir -p "${WORKTREE_RUNTIME_ROOT}"
  node "${ROOT_DIR}/scripts/clone-development-preview-data.mjs" clone "${SHARED_PREVIEW_ROOT}" "${WORKTREE_RUNTIME_ROOT}/preview-data"
  echo "Development preview cloned from shared dataset."
fi
LEGACY_APP_LAUNCH_LABEL="com.corptie.mac.development.${WORKTREE_HASH}"
LEGACY_BACKEND_LAUNCH_LABEL="com.corptie.backend.development.${WORKTREE_HASH}"
APP_LOG="${CORPTIE_APP_LOG:-${WORKTREE_RUNTIME_ROOT}/logs/app.log}"
BACKEND_LOG="${CORPTIE_BACKEND_LOG:-${WORKTREE_RUNTIME_ROOT}/logs/backend.log}"
DEVELOPMENT_DATA_ROOT="${CORPTIE_DEVELOPMENT_DATA_ROOT:-${WORKTREE_RUNTIME_ROOT}/backend-data}"
if [[ -z "${CORPTIE_DEVELOPMENT_DATA_ROOT:-}" && -f "${WORKTREE_RUNTIME_ROOT}/preview-data/.preview-only" ]]; then
  node "${ROOT_DIR}/scripts/clone-development-preview-data.mjs" verify "${WORKTREE_RUNTIME_ROOT}/preview-data"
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
BACKEND_PORT_FILE="${WORKTREE_RUNTIME_ROOT}/backend-port"
BACKEND_PORT_EXPLICIT=false
if [[ -n "${CORPTIE_DEVELOPMENT_BACKEND_PORT:-}" ]]; then
  BACKEND_PORT="${CORPTIE_DEVELOPMENT_BACKEND_PORT}"
  BACKEND_PORT_EXPLICIT=true
elif [[ -f "${BACKEND_PORT_FILE}" ]] && [[ "$(<"${BACKEND_PORT_FILE}")" =~ ^[0-9]+$ ]]; then
  BACKEND_PORT="$(<"${BACKEND_PORT_FILE}")"
else
  # Spread Development Apps across a private loopback range. A collision is
  # resolved below without stopping a listener owned by another Worktree.
  BACKEND_PORT="$((48000 + 16#${WORKTREE_HASH:0:6} % 1000))"
fi
BACKEND_URL="http://127.0.0.1:${BACKEND_PORT}/health"
PRODUCTION_BACKEND_PORT=47321

PRODUCTION_BACKEND_PID_BEFORE="$(lsof -tiTCP:"${PRODUCTION_BACKEND_PORT}" -sTCP:LISTEN 2>/dev/null | head -1 || true)"

mkdir -p "$(dirname "${APP_LOG}")" "${PRESENTATION_DATA_DIR}" "${DEVELOPMENT_DATA_ROOT}" \
  "${RUN_ISOLATION_DATA_ROOT}"

select_available_backend_port() {
  local start="$1"
  local candidate
  for offset in {0..999}; do
    candidate="$((48000 + (start - 48000 + offset) % 1000))"
    if ! lsof -tiTCP:"${candidate}" -sTCP:LISTEN >/dev/null 2>&1; then
      BACKEND_PORT="${candidate}"
      BACKEND_URL="http://127.0.0.1:${BACKEND_PORT}/health"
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

if [[ -x "${APP_BIN}" ]]; then
  LINKED_SDK_VERSION="$(linked_macos_sdk_version "${APP_BIN}")"
  if [[ "${LINKED_SDK_VERSION}" != "${MACOS_SDK_VERSION}" ]]; then
    echo "Discarding macOS build cache linked against SDK ${LINKED_SDK_VERSION:-unknown}; current SDK is ${MACOS_SDK_VERSION}."
    swift package --package-path "${MACOS_PACKAGE_DIR}" clean
  fi
fi

DEVELOPMENT_SOURCE_BRANCH="$(git -C "${ROOT_DIR}" symbolic-ref --short -q HEAD || git -C "${ROOT_DIR}" rev-parse --short HEAD)"

echo "Building Corptie macOS development app with macOS SDK ${MACOS_SDK_VERSION}..."
# Xcode 27's default Swift Build backend currently stamps SwiftPM products with
# the deployment target as their LC_BUILD_VERSION SDK. The native backend uses
# the selected sysroot's actual SDK version, which opts AppKit into the current
# system appearance while keeping macOS 14 as the deployment floor.
# SwiftPM's manifest sandbox (sandbox-exec) fails with
# "sandbox_apply: Operation not permitted" under Xcode 27 / macOS 27 SDKs.
# Development builds are local and trusted, so disable that inner sandbox;
# the outer process sandbox (if any) remains in effect.
swift build \
  --package-path "${MACOS_PACKAGE_DIR}" \
  --disable-sandbox \
  --disable-build-manifest-caching \
  --build-system native \
  --sdk "${MACOS_SDK_PATH}"
# The independent native helper shares Corptie's signing identity. SwiftPM's
# default build includes both executable products; never copy official helpers.
source "${ROOT_DIR}/scripts/macos-signing-policy.sh"
COMPUTER_USE_SIGNING_IDENTITY="$(corptie_resolve_macos_signing_identity)"
codesign --force --sign "${COMPUTER_USE_SIGNING_IDENTITY}" --identifier com.corptie.computer-use \
  "${MACOS_PACKAGE_DIR}/.build/${MACOS_BUILD_TRIPLE}/debug/CorptieComputerUse"
LINKED_SDK_VERSION="$(linked_macos_sdk_version "${APP_BIN}")"
if [[ "${LINKED_SDK_VERSION}" != "${MACOS_SDK_VERSION}" ]]; then
  echo "CorptieMac linked against SDK ${LINKED_SDK_VERSION:-unknown}, expected ${MACOS_SDK_VERSION}." >&2
  exit 1
fi
# Existing node_modules may predate the ACP turn-start receipt patch.
node "${ROOT_DIR}/apps/backend/scripts/apply-codex-acp-patch.mjs"
echo "Building Corptie backend native safety module..."
npm --prefix "${ROOT_DIR}/apps/backend" run build:native

echo "Stopping existing CorptieMac processes..."
# One-time cleanup for Development jobs registered by older revisions. Nothing
# below registers a replacement launchd job.
launchctl bootout "gui/$(id -u)/${LEGACY_APP_LAUNCH_LABEL}" >/dev/null 2>&1 || true
launchctl bootout "gui/$(id -u)/${LEGACY_BACKEND_LAUNCH_LABEL}" >/dev/null 2>&1 || true
app_pids=()
while IFS= read -r pid; do
  [[ -n "${pid}" ]] || continue
  process_command="$(ps -p "${pid}" -o command= 2>/dev/null || true)"
  process_cwd="$(lsof -a -p "${pid}" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p' | head -1)"
  if [[ "${process_cwd}" == "${ROOT_DIR}" && "${process_command}" == *"${APP_BIN}"* ]]; then
    app_pids+=("${pid}")
  fi
done < <(pgrep -x CorptieMac 2>/dev/null || true)
if (( ${#app_pids[@]} > 0 )); then
  stop_pids "CorptieMac" "${app_pids[@]}"
fi

echo "Stopping existing Corptie development backend processes..."
backend_pids=()
while IFS= read -r pid; do
  [[ -n "${pid}" ]] || continue
  process_cwd="$(lsof -a -p "${pid}" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p' | head -1)"
  process_command="$(ps -p "${pid}" -o command= 2>/dev/null || true)"
  if [[ "${process_cwd}" == "${ROOT_DIR}/apps/backend" && "${process_command}" == *"node src/server.mjs"* ]]; then
    backend_pids+=("${pid}")
  fi
done < <(lsof -tiTCP:"${BACKEND_PORT}" -sTCP:LISTEN 2>/dev/null || true)
if (( ${#backend_pids[@]} > 0 )); then
  stop_pids "development backend" "${backend_pids[@]}"
fi

if lsof -tiTCP:"${BACKEND_PORT}" -sTCP:LISTEN >/dev/null 2>&1; then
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
: >"${APP_LOG}"

echo "Starting CorptieMac..."
/usr/bin/env \
  PATH="${PATH}" \
  CORPTIE_ENV=development \
  CORPTIE_DEVELOPMENT_SOURCE_BRANCH="${DEVELOPMENT_SOURCE_BRANCH}" \
  CORPTIE_DEVELOPMENT_LAUNCH_MODE="${DEVELOPMENT_LAUNCH_MODE}" \
  CORPTIE_BACKEND_PORT="${BACKEND_PORT}" \
  CORPTIE_DATA_ROOT="${DEVELOPMENT_DATA_ROOT}" \
  CORPTIE_RUN_ISOLATION_DATA_ROOT="${RUN_ISOLATION_DATA_ROOT}" \
  CORPTIE_DEVELOPMENT_FIXTURES="${CORPTIE_DEVELOPMENT_FIXTURES:-1}" \
  CORPTIE_DEVELOPMENT_PREVIEW_SESSION_ID="${DEVELOPMENT_PREVIEW_SESSION_ID}" \
  CORPTIE_DEVELOPMENT_BACKEND_LAUNCHER="${ROOT_DIR}/scripts/start-backend-development.sh" \
  CORPTIE_DEVELOPMENT_BACKEND_LOG="${BACKEND_LOG}" \
  CORPTIE_USER_DEFAULTS_SUITE="${USER_DEFAULTS_SUITE}" \
  CORPTIE_PRESENTATION_DATA_DIR="${PRESENTATION_DATA_DIR}" \
  /usr/bin/python3 "${ROOT_DIR}/scripts/launch-development-detached.py" "${APP_BIN}" "${APP_LOG}" &
APP_PID="$!"
for _ in {1..30}; do
  if [[ -n "${APP_PID}" ]] && kill -0 "${APP_PID}" 2>/dev/null; then
    break
  fi
  sleep 0.1
done
if [[ -z "${APP_PID}" ]] || ! kill -0 "${APP_PID}" 2>/dev/null; then
  echo "CorptieMac exited before becoming ready. Log:"
  tail -n 80 "${APP_LOG}" || true
  exit 1
fi

# CorptieMac owns the backend as a direct child Process and starts it during
# applicationDidFinishLaunching.
for _ in {1..30}; do
  if curl -fsS --max-time 1 "${BACKEND_URL}" >/dev/null 2>&1; then
    break
  fi
  sleep 0.5
done

if ! curl -fsS --max-time 1 "${BACKEND_URL}" >/dev/null 2>&1; then
  echo "App-owned backend did not become ready in time. Log:"
  tail -n 80 "${BACKEND_LOG}" || true
  exit 1
fi

if [[ "${DEVELOPMENT_LAUNCH_MODE}" == foreground ]]; then
  osascript -e "tell application \"System Events\" to set frontmost of first process whose unix id is ${APP_PID} to true" 2>/dev/null || true
fi
echo "Development launch mode: ${DEVELOPMENT_LAUNCH_MODE}"

BACKEND_PID="$(lsof -tiTCP:"${BACKEND_PORT}" -sTCP:LISTEN | head -1 || true)"
PRODUCTION_BACKEND_PID_AFTER="$(lsof -tiTCP:"${PRODUCTION_BACKEND_PORT}" -sTCP:LISTEN 2>/dev/null | head -1 || true)"
if [[ -n "${PRODUCTION_BACKEND_PID_BEFORE}" && "${PRODUCTION_BACKEND_PID_AFTER}" != "${PRODUCTION_BACKEND_PID_BEFORE}" ]]; then
  echo "Production backend changed during development restart (before=${PRODUCTION_BACKEND_PID_BEFORE}, after=${PRODUCTION_BACKEND_PID_AFTER:-stopped})."
  exit 1
fi
echo "Corptie backend started with pid ${BACKEND_PID}"
echo "Backend log: ${BACKEND_LOG}"
echo "CorptieMac started with pid ${APP_PID}"
echo "App diagnostics: macOS unified log (process CorptieMac)"
