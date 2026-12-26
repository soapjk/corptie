#!/usr/bin/env bash

DEVELOPMENT_SCRIPTS="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
source "${DEVELOPMENT_SCRIPTS}/bundled-node-source.sh"

# Let codesign handle selection during signing. It fails on ambiguous names.
# Do not enumerate credentials or silently switch to ad-hoc signing.
corptie_development_identity() {
  local identity="${CORPTIE_APP_SIGNING_IDENTITY:-Apple Development:}"
  if [[ "${identity}" != "Apple Development:"* && ! "${identity}" =~ ^[A-Fa-f0-9]{40}$ ]]; then
    echo "Set CORPTIE_APP_SIGNING_IDENTITY to an Apple Development certificate name or fingerprint." >&2
    return 64
  fi
  printf '%s\n' "${identity}"
}

# Read only the public signature on the built file.
corptie_development_signer() {
  codesign --display --verbose=4 "$1" 2>&1 | sed -n 's/^Authority=\(Apple Development: .*\)$/\1/p'
}

corptie_verify_development_code() {
  local requirement="anchor apple generic and identifier \"$2\"" signer
  if [[ "$3" =~ ^[A-Fa-f0-9]{40}$ ]]; then
    requirement+=" and certificate leaf = H\"$3\""
  fi
  codesign --verify --strict --deep -R="${requirement}" "$1" || return 1
  signer="$(corptie_development_signer "$1")"
  [[ -n "${signer}" && ( "$3" == "Apple Development:" || "$3" == "${signer}" || "$3" =~ ^[A-Fa-f0-9]{40}$ ) ]]
}

# One signed, relocatable node at a stable path for all worktrees. Never
# re-sign Homebrew, the installed production helper, or an unverified cache.
corptie_prepare_development_node() (
  set -euo pipefail
  local root="$1" identity="$2" node="$1/bin/node" stage archive
  local identifier="com.corptie.backend.node.development"
  umask 077
  mkdir -p "${root}/bin"
  exec 9>"${root}/install.lock"
  /usr/bin/lockf -t 120 9
  if [[ -f "${node}" && -O "${node}" && -x "${node}" && ! -L "${node}" &&
        -f "${root}/node.sha256" && -O "${root}/node.sha256" && ! -L "${root}/node.sha256" ]] &&
     [[ "$(<"${root}/node.sha256")" == "$(shasum -a 256 <"${node}")" ]] &&
     corptie_verify_development_code "${node}" "${identifier}" "${identity}" 2>/dev/null &&
     [[ "$("${node}" --version)" == "v${CORPTIE_NODE_VERSION}" ]]; then
    exit 0
  fi
  stage="$(mktemp -d "${root}/.stage.XXXXXX")"
  trap 'rm -rf "${stage}"' EXIT
  archive="$(corptie_bundled_node_archive "${root}")"
  tar -xzf "${archive}" -C "${stage}" --strip-components 2 "${CORPTIE_NODE_NAME}/bin/node"
  # Development loads local Swift/Rust/npm builds, including ad-hoc native
  # add-ons. Keep the production hardened-runtime policy in the installer.
  codesign --force --timestamp=none --sign "${identity}" --identifier "${identifier}" \
    --entitlements "${DEVELOPMENT_SCRIPTS}/bundled-node-entitlements.plist" "${stage}/node"
  corptie_verify_development_code "${stage}/node" "${identifier}" "${identity}"
  [[ "$("${stage}/node" --version)" == "v${CORPTIE_NODE_VERSION}" ]]
  shasum -a 256 <"${stage}/node" >"${stage}/node.sha256"
  mv -f "${stage}/node" "${node}"
  mv -f "${stage}/node.sha256" "${root}/node.sha256"
)

corptie_use_development_node() {
  local root="${CORPTIE_DEVELOPMENT_RUNTIME_ROOT:-/Volumes/T9/CorptieData/development-launcher}"
  if [[ "${root}" != /Volumes/* ]]; then
    echo "Development runtime root must be an explicitly configured external volume path." >&2
    return 64
  fi
  unset NODE_OPTIONS NODE_PATH
  CORPTIE_APP_SIGNING_IDENTITY="$(corptie_development_identity)"
  export CORPTIE_APP_SIGNING_IDENTITY
  corptie_prepare_development_node "${root}/runtime/node" "${CORPTIE_APP_SIGNING_IDENTITY}"
  DEVELOPMENT_NODE="${root}/runtime/node/bin/node"
  if [[ "${PATH%%:*}" != "${DEVELOPMENT_NODE%/*}" ]]; then
    export PATH="${DEVELOPMENT_NODE%/*}:${PATH}"
  fi
}

# Every worktree keeps its own code and resources. All builds share the same
# signed bundle identifier, independent of checkout path and Mach-O contents.
corptie_package_development_app() (
  set -euo pipefail
  local build="$1" identity="$2" stage app contents framework
  local macos="${DEVELOPMENT_SCRIPTS}/../apps/macos"
  local destination="${build}/Corptie Development.app"
  stage="$(mktemp -d "${build}/.development.XXXXXX")"
  trap 'rm -rf "${stage}"' EXIT
  app="${stage}/Corptie Development.app"
  contents="${app}/Contents"
  mkdir -p "${contents}/MacOS" "${contents}/Resources" "${contents}/Helpers"
  cp "${macos}/DevelopmentInfo.plist" "${contents}/Info.plist"
  cp "${macos}/Sources/CopetsMac/Resources/AppIcon.icns" "${contents}/Resources/"
  cp "${build}/CorptieMac" "${contents}/MacOS/"
  cp "${build}/CorptieComputerUse" "${contents}/Helpers/"
  bash "${DEVELOPMENT_SCRIPTS}/copy-swiftpm-resource-bundles.sh" "${build}" "${contents}/Resources" \
    CorptieMac_CorptieMac.bundle CorptieConversation_CorptieConversation.bundle SwiftMath_SwiftMath.bundle
  # SwiftPM links Sparkle via @rpath relative to the executable.
  for framework in "${build}"/*.framework; do
    [[ -d "${framework}" ]] || continue
    /usr/bin/ditto "${framework}" "${contents}/MacOS/$(basename "${framework}")"
  done
  codesign --force --timestamp=none --sign "${identity}" --identifier com.corptie.computer-use.development \
    "${contents}/Helpers/CorptieComputerUse"
  codesign --force --timestamp=none --sign "${identity}" "${app}"
  corptie_verify_development_code "${app}" com.corptie.mac.development "${identity}"
  if [[ -n "${DEVELOPMENT_NODE:-}" ]]; then
    if [[ "$(corptie_development_signer "${app}")" != "$(corptie_development_signer "${DEVELOPMENT_NODE}")" ]]; then
      echo "Development app and Node signers differ. Specify CORPTIE_APP_SIGNING_IDENTITY." >&2
      exit 1
    fi
  fi
  # Publish only a complete, validated bundle. Keep the previous one if
  # replacement fails (for example on a disconnect of the external volume).
  if [[ -e "${destination}" ]]; then
    mv "${destination}" "${stage}/previous.app"
  fi
  if ! mv "${app}" "${destination}"; then
    trap - EXIT
    [[ ! -e "${stage}/previous.app" ]] || mv "${stage}/previous.app" "${destination}"
    exit 1
  fi
  printf '%s\n' "${destination}/Contents/MacOS/CorptieMac"
)

corptie_development_app_pids() {
  local pid path
  while IFS= read -r pid; do
    path="$(ps -ww -p "${pid}" -o comm= 2>/dev/null || true)"
    if [[ "${path}" == "$1" || ( -n "${2:-}" && "${path}" == "$2" ) ]]; then
      printf '%s\n' "${pid}"
    fi
  done < <(pgrep -x CorptieMac 2>/dev/null || true)
}

# exec/setsid leaves the calling terminal or production backend responsible
# for TCC requests. LaunchServices makes the signed app responsible instead.
# Open by absolute path, never by shared bundle identifier or display name.
corptie_launch_development_app() {
  local executable="$1" log="$2" mode="$3" wait_for_exit="${4:-false}"
  local app="${executable%/Contents/MacOS/CorptieMac}"
  local options=(-n)
  if [[ "${executable}" != /Volumes/* || "${app}" != *.app || ! -x "${executable}" ]]; then
    echo "Expected a packaged development executable on an external volume." >&2
    return 64
  fi
  if [[ -n "$(corptie_development_app_pids "${executable}")" ]]; then
    echo "This development build is already running." >&2
    return 1
  fi
  : >"${log}"
  export CORPTIE_DEVELOPMENT_APP_LOG="${log}"
  [[ "${mode}" != background ]] || options+=(-g)
  if [[ "${wait_for_exit}" == true ]]; then
    /usr/bin/open "${options[@]}" -W "${app}" 7>&- 8>&- &
    DEVELOPMENT_OPEN_PID=$!
  else
    # Launch arguments affect this process only. Match both Corptie's language
    # picker and native macOS controls without writing any user preferences.
    options+=("${app}")
    case "${5:-}" in
      zh) options+=(--args -corptie.appLanguage simplifiedChinese -AppleLanguages '(zh-Hans)' -AppleLocale zh_CN) ;;
      en) options+=(--args -corptie.appLanguage english -AppleLanguages '(en)' -AppleLocale en_US) ;;
    esac
    /usr/bin/open "${options[@]}"
  fi
  for _ in {1..50}; do
    DEVELOPMENT_APP_PID="$(corptie_development_app_pids "${executable}")"
    if [[ "${DEVELOPMENT_APP_PID}" =~ ^[0-9]+$ ]]; then
      return 0
    fi
    sleep 0.1
  done
  echo "Could not identify a unique running instance of ${app}." >&2
  return 1
}

# The transport starts before the store, which can still fail to open.
corptie_development_backend_ready() {
  local args=(-fsS --noproxy '*' --max-time 1 "http://127.0.0.1:$1/health")
  if [[ "$2" == store ]]; then
    curl "${args[@]}" 2>/dev/null | grep -Eq '"storeReady"[[:space:]]*:[[:space:]]*true'
  else
    curl "${args[@]}" >/dev/null 2>&1
  fi
}

corptie_wait_for_development_backend() {
  local app_pid="$1" port="$2" readiness="${3:-transport}" attempt listener
  for attempt in {1..70}; do
    kill -0 "${app_pid}" 2>/dev/null || return 1
    if corptie_development_backend_ready "${port}" "${readiness}"; then
      listener="$(lsof -tiTCP:"${port}" -sTCP:LISTEN 2>/dev/null | head -1 || true)"
      if [[ -n "${listener}" && "$(ps -p "${listener}" -o ppid= | tr -d ' ')" == "${app_pid}" ]]; then
        printf '%s\n' "${listener}"
        return 0
      fi
    fi
    if (( attempt == 10 )); then
      echo "Waiting for Corptie Development. Check for a macOS removable volume permission prompt on first launch." >&2
    fi
    if (( attempt <= 20 )); then sleep 0.5; else sleep 1; fi
  done
  return 1
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  set -euo pipefail
  identity="$(corptie_development_identity)"
  executable="$(corptie_package_development_app "${1:?SwiftPM build directory required}" "${identity}")"
  corptie_launch_development_app "${executable}" "${2:?Log path required}" foreground
  printf '%s\n' "${DEVELOPMENT_APP_PID}"
fi
