#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
APP_PATH="/Applications/Corptie.app"
APP_EXECUTABLE="${APP_PATH}/Contents/MacOS/Corptie"
BACKEND_PORT="${CORPTIE_PRODUCTION_PORT:-47321}"
BACKEND_URL="http://127.0.0.1:${BACKEND_PORT}"
HEALTH_TIMEOUT_SECONDS="${CORPTIE_PRODUCTION_HEALTH_TIMEOUT_SECONDS:-180}"
SESSION_POLL_SECONDS="${CORPTIE_PRODUCTION_SESSION_POLL_SECONDS:-2}"
LAUNCH_AGENT_LABEL="com.corptie.backend"
LAUNCH_AGENT_PLIST="${HOME}/Library/LaunchAgents/${LAUNCH_AGENT_LABEL}.plist"
LAUNCH_AGENT_STAGED_PLIST=""
CHECK_ONLY=false
RESET_PRODUCTION_DATABASE=false
MOUNT_POINT=""
STAGED_APP=""
OLD_APP=""
BUILD_LOG=""
STOPPED_PRODUCTION=false
BACKEND_MAY_HAVE_WRITTEN=false
FINISHED=false

usage() {
  cat <<'USAGE'
Usage: scripts/rebuild-install-restart-production.sh [--check-only] [--reset-production-database]

Build the current checkout as a production installer, safely stop an idle
production app, install it into /Applications, and open the new version.

Options:
  --check-only  Only report whether production has unfinished sessions.
  --reset-production-database
                Permanently delete the production SQLite database before
                installing. No backup is created. Settings and artifacts are
                left in place.
USAGE
}

for argument in "$@"; do
  case "${argument}" in
    --check-only) CHECK_ONLY=true ;;
    --reset-production-database) RESET_PRODUCTION_DATABASE=true ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown argument: ${argument}" >&2; usage >&2; exit 64 ;;
  esac
done

if [[ "${CHECK_ONLY}" == true && "${RESET_PRODUCTION_DATABASE}" == true ]]; then
  echo "--check-only and --reset-production-database cannot be used together." >&2
  exit 64
fi

if ! [[ "${HEALTH_TIMEOUT_SECONDS}" =~ ^[1-9][0-9]*$ ]]; then
  echo "CORPTIE_PRODUCTION_HEALTH_TIMEOUT_SECONDS must be a positive integer." >&2
  exit 64
fi

if ! [[ "${SESSION_POLL_SECONDS}" =~ ^[1-9][0-9]*$ ]]; then
  echo "CORPTIE_PRODUCTION_SESSION_POLL_SECONDS must be a positive integer." >&2
  exit 64
fi

find_node() {
  local candidate
  # This script may be called while the user's interactive shell setup is
  # broken, so resolve known Node installations without starting that shell.
  for candidate in \
    "${HOME}"/.nvm/versions/node/*/bin/node \
    "${HOME}"/.fnm/node-versions/*/installation/bin/node \
    "${HOME}/.asdf/shims/node" \
    "${HOME}/.local/share/mise/shims/node" \
    /opt/homebrew/bin/node \
    /usr/local/bin/node \
    "$(command -v node 2>/dev/null || true)"; do
    if [[ -n "${candidate}" && -x "${candidate}" ]]; then
      printf '%s\n' "${candidate}"
      return 0
    fi
  done
  return 1
}

NODE_BIN="$(find_node || true)"
if [[ -z "${NODE_BIN}" ]]; then
  echo "Node.js is required to inspect production sessions." >&2
  exit 1
fi

production_app_pids() {
  pgrep -f "^${APP_EXECUTABLE}([[:space:]]|$)" 2>/dev/null || true
}

production_backend_is_running() {
  launchctl print "gui/$(id -u)/${LAUNCH_AGENT_LABEL}" 2>/dev/null | awk '$1 == "pid" && $2 == "=" && $3 ~ /^[1-9][0-9]*$/ { live = 1 } END { exit !live }' \
    || lsof -tiTCP:"${BACKEND_PORT}" -sTCP:LISTEN >/dev/null 2>&1
}

production_is_running() {
  production_backend_is_running || [[ -n "$(production_app_pids)" ]]
}

unfinished_sessions() {
  curl --fail --silent --show-error --max-time 5 "${BACKEND_URL}/sessions" \
    | "${NODE_BIN}" -e '
      let input = "";
      process.stdin.setEncoding("utf8");
      process.stdin.on("data", (chunk) => { input += chunk; });
      process.stdin.on("end", () => {
        let sessions;
        try { sessions = JSON.parse(input).sessions; } catch { process.exitCode = 1; return; }
        if (!Array.isArray(sessions)) { process.exitCode = 1; return; }
        const unfinished = sessions.filter((session) => {
          const status = String(session.status || "").toLowerCase();
          const activity = String(session.activityStatus || "").toLowerCase();
          const rawStatus = session.external?.rawStatus ?? session.rawStatus;
          const rawType = String(
            typeof rawStatus === "object" && rawStatus ? rawStatus.type : rawStatus || ""
          ).toLowerCase();
          const activeTurnId = session.external?.activeTurnId ?? session.rawStatus?.activeTurnId;
          if (activeTurnId) return true;
          if (["active", "inprogress", "in_progress", "running"].includes(rawType)) return true;
          if (status === "running") return true;
          // Codex PTY reports an answered, waiting-for-user session as blocked/Ready.
          // Other blocked states still represent pending approval or user input.
          return status === "blocked" && !["ready", "idle"].includes(activity);
        });
        for (const session of unfinished) {
          const clean = (value) => String(value || "").replace(/[\t\r\n]+/g, " ").trim();
          process.stdout.write([
            clean(session.id),
            clean(session.title || "Untitled session"),
            clean(session.status),
            clean(session.activityStatus)
          ].join("\t") + "\n");
        }
      });
    '
}

check_production_sessions() {
  local active
  if ! active="$(unfinished_sessions)"; then
    echo "Cannot verify production sessions at ${BACKEND_URL}; production will not be stopped." >&2
    return 3
  fi
  if [[ -n "${active}" ]]; then
    echo "Production has unfinished sessions; leaving it running:" >&2
    while IFS=$'\t' read -r id title status activity; do
      printf '  - %s [%s%s] %s\n' \
        "${title}" \
        "${status}" \
        "${activity:+ / ${activity}}" \
        "${id}" >&2
    done <<<"${active}"
    return 2
  fi
  echo "Production has no unfinished sessions."
}

wait_for_production_sessions() {
  local active="" active_ids="" last_reported_ids="" availability="unknown"

  echo "Production build is ready; waiting for all unfinished sessions before installation..."
  while true; do
    if ! production_backend_is_running; then
      echo "Production stopped while the build was running; proceeding with installation."
      return 0
    fi

    # Polling is intentionally quiet: check_production_sessions retains raw
    # diagnostics for one-shot checks, while a long-running upgrade reports
    # only meaningful state transitions.
    if active="$(unfinished_sessions 2>/dev/null)"; then
      if [[ "${availability}" == "unavailable" ]]; then
        echo "Production session inspection is available again."
      fi
      availability="available"
      if [[ -z "${active}" ]]; then
        echo "All production sessions are finished; installing the update now."
        return 0
      fi
      active_ids="$(cut -f1 <<<"${active}" | LC_ALL=C sort -u)"
      if [[ "${active_ids}" != "${last_reported_ids}" ]]; then
        echo "Production still has unfinished sessions; installation is waiting:" >&2
        while IFS=$'\t' read -r id title status activity; do
          printf '  - %s [%s%s] %s\n' \
            "${title}" \
            "${status}" \
            "${activity:+ / ${activity}}" \
            "${id}" >&2
        done <<<"${active}"
        last_reported_ids="${active_ids}"
      fi
    else
      if [[ "${availability}" != "unavailable" ]]; then
        echo "Cannot inspect production sessions at ${BACKEND_URL}; installation remains paused and will retry." >&2
      fi
      availability="unavailable"
    fi
    sleep "${SESSION_POLL_SECONDS}"
  done
}

production_data_root() {
  local pointer_file="${HOME}/Library/Application Support/Corptie/data-root.json"
  local configured_root=""
  if [[ -f "${pointer_file}" ]]; then
    configured_root="$(${NODE_BIN} -e '
      const fs = require("node:fs");
      try {
        const value = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
        if (typeof value.dataRoot === "string" && value.dataRoot.trim()) {
          process.stdout.write(value.dataRoot.trim());
        }
      } catch { process.exit(1); }
    ' "${pointer_file}")"
    if [[ "${configured_root}" != /* || ! -d "${configured_root}" ]]; then
      echo "Selected Corptie data root is unavailable." >&2
      return 1
    fi
  fi
  printf '%s\n' "${configured_root:-${HOME}/.corptie}"
}

legacy_configured_data_dir() {
  "${NODE_BIN}" -e '
    const fs = require("node:fs");
    for (const file of process.argv.slice(1)) {
      try {
        const value = JSON.parse(fs.readFileSync(file, "utf8"));
        if (typeof value.dataDir === "string" && value.dataDir.trim()) {
          process.stdout.write(value.dataDir.trim());
          break;
        }
      } catch {}
    }
  ' \
    "${HOME}/Library/Application Support/Corptie/config.json" \
    "${HOME}/Library/Application Support/Copets/config.json"
}

delete_sqlite_family() {
  local database_path="$1" parent
  parent="$(dirname "${database_path}")"
  if [[ "${database_path}" != /* || "${parent}" == "/" || "${parent}" == "${HOME}" ]]; then
    echo "Refusing to delete SQLite files at unsafe path: ${database_path}" >&2
    return 1
  fi
  echo "  - ${database_path}{,-wal,-shm}"
  rm -f "${database_path}" "${database_path}-wal" "${database_path}-shm"
}

reset_production_database() {
  local data_root database_dir configured_data_dir
  data_root="$(production_data_root)"
  if [[ "${data_root}" != /* || "${data_root}" == "/" || "${data_root}" == "${HOME}" ]]; then
    echo "Refusing to reset a production database under unsafe data root: ${data_root}" >&2
    return 1
  fi
  database_dir="${data_root}/database"
  configured_data_dir="$(legacy_configured_data_dir)"
  echo "Permanently deleting production SQLite database and automatic-import candidates (no backup):"
  delete_sqlite_family "${database_dir}/corptie.sqlite"
  if [[ -n "${configured_data_dir}" ]]; then
    delete_sqlite_family "${configured_data_dir}/corptie.sqlite"
    delete_sqlite_family "${configured_data_dir}/copets.sqlite"
  fi
  delete_sqlite_family "${HOME}/Library/Application Support/Corptie/corptie.sqlite"
  delete_sqlite_family "${HOME}/Library/Application Support/Corptie/copets.sqlite"
  delete_sqlite_family "${HOME}/Library/Application Support/Copets/corptie.sqlite"
  delete_sqlite_family "${HOME}/Library/Application Support/Copets/copets.sqlite"
}

stop_pids() {
  local label="$1"
  shift
  local pids=("$@") alive=() pid
  (( ${#pids[@]} > 0 )) || return 0
  echo "Stopping ${label}: ${pids[*]}"
  kill "${pids[@]}" 2>/dev/null || true
  for _ in {1..40}; do
    alive=()
    for pid in "${pids[@]}"; do
      kill -0 "${pid}" 2>/dev/null && alive+=("${pid}")
    done
    (( ${#alive[@]} == 0 )) && return 0
    sleep 0.25
  done
  echo "Force stopping ${label}: ${alive[*]}"
  kill -9 "${alive[@]}" 2>/dev/null || true
  for _ in {1..20}; do
    alive=()
    for pid in "${pids[@]}"; do
      kill -0 "${pid}" 2>/dev/null && alive+=("${pid}")
    done
    (( ${#alive[@]} == 0 )) && return 0
    sleep 0.1
  done
  echo "Unable to stop ${label}: ${alive[*]}" >&2
  return 1
}

stop_production() {
  local app_pids=() backend_pids=() pid

  while IFS= read -r pid; do
    [[ -n "${pid}" ]] && app_pids+=("${pid}")
  done < <(production_app_pids)
  if (( ${#app_pids[@]} > 0 )); then
    stop_pids "production app" "${app_pids[@]}"
  fi

  launchctl bootout "gui/$(id -u)/${LAUNCH_AGENT_LABEL}" >/dev/null 2>&1 \
    || launchctl bootout "gui/$(id -u)" "${LAUNCH_AGENT_PLIST}" >/dev/null 2>&1 \
    || true

  while IFS= read -r pid; do
    [[ -n "${pid}" ]] && backend_pids+=("${pid}")
  done < <(lsof -tiTCP:"${BACKEND_PORT}" -sTCP:LISTEN 2>/dev/null || true)
  if (( ${#backend_pids[@]} > 0 )); then
    stop_pids "production backend" "${backend_pids[@]}"
  fi

  if lsof -tiTCP:"${BACKEND_PORT}" -sTCP:LISTEN >/dev/null 2>&1; then
    echo "Production backend port ${BACKEND_PORT} is still occupied." >&2
    return 1
  fi
  STOPPED_PRODUCTION=true
}

install_and_start_production_backend() {
  local bundled_plist="${APP_PATH}/Contents/Resources/${LAUNCH_AGENT_LABEL}.plist"
  local launcher="${APP_PATH}/Contents/Resources/corptie-backend-launch.sh"
  local default_workspace="${CORPTIE_DEFAULT_WORKSPACE:-${HOME}/corptie}"

  [[ -f "${bundled_plist}" && -x "${launcher}" ]] || {
    echo "The installed app does not contain its production backend LaunchAgent resources." >&2
    return 1
  }

  mkdir -p "$(dirname "${LAUNCH_AGENT_PLIST}")" "${BACKEND_LOG_DIR}" "${default_workspace}"
  LAUNCH_AGENT_STAGED_PLIST="${LAUNCH_AGENT_PLIST}.new.$$"
  cp "${bundled_plist}" "${LAUNCH_AGENT_STAGED_PLIST}"
  plutil -replace ProgramArguments -json "[\"${launcher}\"]" "${LAUNCH_AGENT_STAGED_PLIST}"
  plutil -replace EnvironmentVariables.CORPTIE_DEFAULT_WORKSPACE \
    -string "${default_workspace}" "${LAUNCH_AGENT_STAGED_PLIST}"
  plutil -replace StandardOutPath -string "/dev/null" "${LAUNCH_AGENT_STAGED_PLIST}"
  plutil -replace StandardErrorPath -string "/dev/null" "${LAUNCH_AGENT_STAGED_PLIST}"
  plutil -convert xml1 "${LAUNCH_AGENT_STAGED_PLIST}"

  launchctl bootout "gui/$(id -u)/${LAUNCH_AGENT_LABEL}" >/dev/null 2>&1 \
    || launchctl bootout "gui/$(id -u)" "${LAUNCH_AGENT_PLIST}" >/dev/null 2>&1 \
    || true
  # launchd can pick up the replacement before bootstrap returns.
  BACKEND_MAY_HAVE_WRITTEN=true
  mv "${LAUNCH_AGENT_STAGED_PLIST}" "${LAUNCH_AGENT_PLIST}"
  LAUNCH_AGENT_STAGED_PLIST=""
  # Replacing a LaunchAgent plist can make launchd re-load the service
  # asynchronously, and bootstrap exits 5 (EIO) when that happens. Wait a bounded
  # window for the service, then fall back to the legacy loader before treating
  # it as a failure; otherwise the whole upgrade gets rolled back needlessly.
  if ! launchctl bootstrap "gui/$(id -u)" "${LAUNCH_AGENT_PLIST}" >/dev/null 2>&1; then
    for _ in $(seq 1 20); do
      if launchctl print "gui/$(id -u)/${LAUNCH_AGENT_LABEL}" >/dev/null 2>&1; then break; fi
      sleep 0.5
    done
    if ! launchctl print "gui/$(id -u)/${LAUNCH_AGENT_LABEL}" >/dev/null 2>&1; then
      launchctl load -w "${LAUNCH_AGENT_PLIST}" >/dev/null 2>&1 || true
    fi
    if ! launchctl print "gui/$(id -u)/${LAUNCH_AGENT_LABEL}" >/dev/null 2>&1; then
      echo "Could not load the production backend LaunchAgent." >&2
      return 1
    fi
  fi
  launchctl kickstart -k "gui/$(id -u)/${LAUNCH_AGENT_LABEL}"
}

cleanup() {
  local status=$?
  if [[ -n "${MOUNT_POINT}" ]]; then
    hdiutil detach "${MOUNT_POINT}" -quiet >/dev/null 2>&1 || true
  fi
  [[ -z "${STAGED_APP}" ]] || rm -rf "${STAGED_APP}" 2>/dev/null || true
  [[ -z "${LAUNCH_AGENT_STAGED_PLIST}" ]] || rm -f "${LAUNCH_AGENT_STAGED_PLIST}" 2>/dev/null || true
  if [[ -n "${BUILD_LOG}" && -f "${BUILD_LOG}" ]]; then
    if (( status == 0 )); then
      echo "Production build log: ${BUILD_LOG}"
    else
      echo "Production upgrade failed (exit ${status}); combined stdout/stderr log retained at: ${BUILD_LOG}" >&2
    fi
  fi
  if [[ "${FINISHED}" != true && "${BACKEND_MAY_HAVE_WRITTEN}" == true ]]; then
    echo "Database state uncertain. Keeping the new app and any previous copy at ${OLD_APP}. Old backend restart blocked." >&2
    echo "Check ${BACKEND_STDERR_LOG} and the data root's backups/schema-upgrades directory before recovery." >&2
    exit "${status}"
  fi
  if [[ "${FINISHED}" != true && -n "${OLD_APP}" && -d "${OLD_APP}" ]]; then
    local app_pids=() pid
    while IFS= read -r pid; do
      [[ -n "${pid}" ]] && app_pids+=("${pid}")
    done < <(production_app_pids)
    if (( ${#app_pids[@]} > 0 )); then
      stop_pids "failed replacement app" "${app_pids[@]}" >/dev/null 2>&1 || true
    fi
    launchctl bootout "gui/$(id -u)/${LAUNCH_AGENT_LABEL}" >/dev/null 2>&1 || true
    rm -rf "${APP_PATH}" 2>/dev/null || true
    mv "${OLD_APP}" "${APP_PATH}" || exit "${status}"
  fi
  [[ -z "${OLD_APP}" ]] || rm -rf "${OLD_APP}" 2>/dev/null || true

  if [[ "${STOPPED_PRODUCTION}" == true && "${FINISHED}" != true && -d "${APP_PATH}" ]]; then
    echo "Upgrade did not finish; reopening the installed Corptie app." >&2
    open -a "${APP_PATH}" >/dev/null 2>&1 || true
  fi
  exit "${status}"
}
if [[ "${CORPTIE_PRODUCTION_SCRIPT_SOURCE_ONLY:-false}" == true ]]; then
  return 0
fi
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

if ! production_backend_is_running; then
  echo "Production backend is not running."
  [[ "${CHECK_ONLY}" != true ]] || exit 0
elif [[ "${RESET_PRODUCTION_DATABASE}" == true ]]; then
  echo "Production database reset was explicitly requested; skipping unfinished-session inspection."
  [[ "${CHECK_ONLY}" != true ]] || exit 0
elif check_production_sessions; then
  [[ "${CHECK_ONLY}" != true ]] || exit 0
else
  inspection_status=$?
  if [[ "${CHECK_ONLY}" == true ]]; then
    exit "${inspection_status}"
  fi
  if (( inspection_status == 2 )); then
    echo "The production app will remain available while the update is built."
  else
    echo "Initial session inspection was unavailable; building now and checking again before installation." >&2
  fi
fi

selected_root="$(production_data_root)"
BACKEND_LOG_DIR="${selected_root}/logs"
BACKEND_STDOUT_LOG="${BACKEND_LOG_DIR}/backend.out.log"
BACKEND_STDERR_LOG="${BACKEND_LOG_DIR}/backend.err.log"
PRODUCTION_BUILD_LOG_DIR="${CORPTIE_PRODUCTION_BUILD_LOG_DIR:-${BACKEND_LOG_DIR}/production-builds}"
echo "Building production installers from the current checkout..."
mkdir -p "${PRODUCTION_BUILD_LOG_DIR}"
BUILD_LOG="${PRODUCTION_BUILD_LOG_DIR}/production-build-$(date '+%Y%m%d-%H%M%S')-$$.log"
install -m 600 /dev/null "${BUILD_LOG}"
echo "Production build log: ${BUILD_LOG}"
CORPTIE_BUNDLE_LINUX_X64=1 "${ROOT}/scripts/package-macos-installer.sh" 2>&1 | tee -a "${BUILD_LOG}"
# Keep the installation, backend startup and rollback diagnostics in the same
# log as compilation. Finish the packaging pipeline first so its manifest lines
# have been flushed before parsing them below.
exec > >(tee -a "${BUILD_LOG}") 2>&1
PKG_PATH="$(sed -n 's/^Built production installer package: //p' "${BUILD_LOG}" | tail -1)"
DMG_PATH="$(sed -n 's/^Built production dmg: //p' "${BUILD_LOG}" | tail -1)"
if [[ ! -f "${PKG_PATH}" || ! -f "${DMG_PATH}" ]]; then
  echo "The production installer script did not produce the expected PKG and DMG." >&2
  exit 1
fi

if production_is_running; then
  if [[ "${RESET_PRODUCTION_DATABASE}" != true ]]; then
    wait_for_production_sessions
  fi
  stop_production
fi

if [[ "${RESET_PRODUCTION_DATABASE}" == true ]]; then
  reset_production_database
fi

echo "Mounting ${DMG_PATH}..."
MOUNT_POINT="$(hdiutil attach "${DMG_PATH}" -nobrowse -readonly \
  | awk -F '\t' '$NF ~ /^\/Volumes\// { print $NF; exit }')"
if [[ -z "${MOUNT_POINT}" || ! -d "${MOUNT_POINT}/Corptie.app" ]]; then
  echo "The generated DMG does not contain Corptie.app." >&2
  exit 1
fi

STAGED_APP="/Applications/.Corptie.app.new.$$"
OLD_APP="/Applications/.Corptie.app.old.$$"
rm -rf "${STAGED_APP}" "${OLD_APP}"
echo "Staging the new production app in /Applications..."
/usr/bin/ditto "${MOUNT_POINT}/Corptie.app" "${STAGED_APP}"
xattr -cr "${STAGED_APP}" 2>/dev/null || true
[[ -x "${STAGED_APP}/Contents/MacOS/Corptie" ]] || {
  echo "The staged app has no executable." >&2
  exit 1
}
[[ "$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "${STAGED_APP}/Contents/Info.plist")" == "com.corptie.mac" ]] || {
  echo "The staged app has an unexpected bundle identifier." >&2
  exit 1
}
EXPECTED_BACKEND_BUILD="$("${NODE_BIN}" -e '
  const build = require(process.argv[1]).corptieRelease;
  if (!build?.buildId || !Number.isSafeInteger(build.schemaVersion)) process.exit(1);
  process.stdout.write(build.buildId + "/" + build.schemaVersion);
' "${STAGED_APP}/Contents/Resources/backend/package.json")"

if [[ -d "${APP_PATH}" ]]; then
  mv "${APP_PATH}" "${OLD_APP}"
fi
if ! mv "${STAGED_APP}" "${APP_PATH}"; then
  [[ ! -d "${OLD_APP}" ]] || mv "${OLD_APP}" "${APP_PATH}"
  echo "Could not install the new app." >&2
  exit 1
fi
STAGED_APP=""

hdiutil detach "${MOUNT_POINT}" -quiet
MOUNT_POINT=""

echo "Starting the newly installed production backend before opening Corptie..."
install_and_start_production_backend

# A schema upgrade is a legitimate, progress-reporting startup phase and can run
# for minutes on a large Store (re-tokenizing the artifact search index alone
# takes ~2 minutes on a 20GB database). It is therefore not bounded by the wall
# clock: the wait is bounded by *progress*. `#health` reports schemaMigration
# with a monotonic progressSeq, so a slow upgrade keeps waiting while a wedged
# one fails after MIGRATION_STALL_SECONDS of no movement. The hard cap only
# exists so a pathological database cannot hang the installer forever.
MIGRATION_STALL_SECONDS="${CORPTIE_PRODUCTION_MIGRATION_STALL_SECONDS:-240}"
MIGRATION_HARD_CAP_SECONDS="${CORPTIE_PRODUCTION_MIGRATION_TIMEOUT_SECONDS:-3600}"
health_deadline=$(( $(date +%s) + HEALTH_TIMEOUT_SECONDS ))
migration_key=""
migration_last_progress=0
migration_started=0
last_notice=0
while :; do
  health_status=0
  health_output=""
  health_output=$(curl --fail --silent --max-time 1 "${BACKEND_URL}/health" \
    | "${NODE_BIN}" -e '
      let input="";
      process.stdin.on("data", chunk => input += chunk);
      process.stdin.on("end", () => {
        let health;
        try { health = JSON.parse(input); } catch { process.exit(1); }
        if (health.service === "corptie-backend" && health.ok === true
            && health.storeReady === true && health.maintenance === false && !health.schemaMigration?.active
            && health.databaseSchemaVersion === health.schemaVersion
            && health.buildId + "/" + health.schemaVersion === process.argv[1]) {
          process.exit(0);
        }
        const migration = health.schemaMigration;
        if (migration && migration.active === true) {
          // SQLite quick_check runs as one statement with no intermediate
          // progress. Keep checking health and enforcing the absolute deadline.
          const verify = migration.phase === "backup" && migration.step === "quick_check";
          process.stdout.write(verify ? "backup.quick_check" : String(migration.progressSeq ?? migration.phase ?? "active"));
          process.exitCode = 2;
          return;
        }
        process.exit(1);
      });
      ' "${EXPECTED_BACKEND_BUILD}" 2>/dev/null) || health_status=$?

  if (( health_status == 0 )); then
    echo "Opening the newly installed Corptie app..."
    open -a "${APP_PATH}"
    FINISHED=true
    [[ -z "${OLD_APP}" ]] || rm -rf "${OLD_APP}"
    OLD_APP=""
    echo "Production upgrade complete."
    echo "Installed app: ${APP_PATH}"
    echo "Installer package: ${PKG_PATH}"
    echo "Disk image: ${DMG_PATH}"
    exit 0
  fi

  now_seconds=$(date +%s)
  if (( health_status == 2 )); then
    if (( migration_started == 0 )); then migration_started=${now_seconds}; fi
    # Post-upgrade initialization (readiness probes, domain workers) gets a full
    # budget of its own: the ordinary deadline must not expire while the upgrade
    # it was waiting for is what consumed it.
    health_deadline=$(( now_seconds + HEALTH_TIMEOUT_SECONDS ))
    if [[ "${health_output}" != "${migration_key}" ]]; then
      migration_key="${health_output}"
      migration_last_progress=${now_seconds}
    elif [[ "${migration_key}" != "backup.quick_check" ]] && (( now_seconds - migration_last_progress >= MIGRATION_STALL_SECONDS )); then
      echo "Database upgrade made no progress for $((now_seconds - migration_last_progress))s (progress marker ${migration_key})." >&2
      break
    fi
    if (( now_seconds - migration_started >= MIGRATION_HARD_CAP_SECONDS )); then
      echo "Database upgrade exceeded the ${MIGRATION_HARD_CAP_SECONDS}s cap." >&2
      break
    fi
    if (( now_seconds - last_notice >= 15 )); then
      last_notice=${now_seconds}
      echo "Upgrading the database before first start ($((now_seconds - migration_started))s, progress ${migration_key})..."
    fi
  else
    if (( now_seconds >= health_deadline )); then
      if launchctl print "gui/$(id -u)/${LAUNCH_AGENT_LABEL}" >/dev/null 2>&1; then
        echo "Waiting for production backend initialization (${HEALTH_TIMEOUT_SECONDS}s/${HEALTH_TIMEOUT_SECONDS}s)..." >&2
      else
        echo "Production backend LaunchAgent is not loaded after ${HEALTH_TIMEOUT_SECONDS}s." >&2
      fi
      break
    fi
    if (( now_seconds - last_notice >= 15 )); then
      last_notice=${now_seconds}
      if launchctl print "gui/$(id -u)/${LAUNCH_AGENT_LABEL}" >/dev/null 2>&1; then
        echo "Waiting for production backend initialization ($(( now_seconds - (health_deadline - HEALTH_TIMEOUT_SECONDS) ))s/${HEALTH_TIMEOUT_SECONDS}s)..."
      else
        echo "Production backend LaunchAgent is not loaded after $(( now_seconds - (health_deadline - HEALTH_TIMEOUT_SECONDS) ))s." >&2
        break
      fi
    fi
  fi
  sleep 0.5
done

echo "The newly installed production backend did not become healthy at ${BACKEND_URL}." >&2
echo "Production backend diagnostics:" >&2
launchctl print "gui/$(id -u)/${LAUNCH_AGENT_LABEL}" 2>&1 | tail -80 >&2 || true
if [[ -f "${BACKEND_STDERR_LOG}" ]]; then
  echo "Recent backend stderr (${BACKEND_STDERR_LOG}):" >&2
  tail -80 "${BACKEND_STDERR_LOG}" >&2 || true
fi
if [[ -f "${BACKEND_STDOUT_LOG}" ]]; then
  echo "Recent backend stdout (${BACKEND_STDOUT_LOG}):" >&2
  tail -80 "${BACKEND_STDOUT_LOG}" >&2 || true
fi
exit 1
