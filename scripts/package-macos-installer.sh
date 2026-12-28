#!/usr/bin/env bash
set -euo pipefail

# Only the release caller may request a Sparkle archive. Do not pass its
# signing seed path to SwiftPM, npm, bundled helpers or ordinary builds.
export -n CORPTIE_UPDATE_PRIVATE_KEY_FILE
export -n CORPTIE_BACKEND_UPDATE_PRIVATE_KEY_FILE
ROOT="$(cd "$(dirname "$0")/.." && pwd -P)"
node "${ROOT}/scripts/macos-update.mjs" preflight "$@"
SIGN_UPDATE=false
if [[ "${1:-}" == "--signed-update" ]]; then
  # Keep the seed path out of the public preflight and the entire build.
  : "${CORPTIE_UPDATE_PRIVATE_KEY_FILE:?Set the Sparkle signing seed file}"
  : "${CORPTIE_BACKEND_UPDATE_BASE_URL:?Set the backend release download URL}"
  : "${CORPTIE_BACKEND_UPDATE_PUBLIC_KEY:?Set the backend release public key}"
  SIGN_UPDATE=true
fi

PRODUCT_NAME="Corptie"
APP_NAME="${PRODUCT_NAME}.app"
BUILD_CFG="release"
ARCHIVE_DIR="${CORPTIE_PACKAGE_OUTPUT_DIR:-${ROOT}/.corptie/artifacts/macos-package}"
TIMESTAMP="$(date +%Y%m%d-%H%M%S)"
BACKEND_BUILD_ID="${TIMESTAMP}"

# LaunchAgents do not source the shell's rustup setup. Both the native build
# and Linux vendoring use Cargo, so resolve it before starting SwiftPM.
if ! command -v cargo >/dev/null; then
  export PATH="${PATH}:${CARGO_HOME:-${HOME}/.cargo}/bin"
fi
if ! (cd "${ROOT}/apps/backend/native" && cargo --version); then
  echo "Cannot run Cargo. Check PATH and the Rust toolchain in ${CARGO_HOME:-${HOME}/.cargo}/bin." >&2
  exit 1
fi

VERSION_LOCK="${ROOT}/.corptie/release-version.lock"
mkdir -p "${ROOT}/.corptie"
if ! mkdir "${VERSION_LOCK}" 2>/dev/null; then
  echo "Another packaging run holds ${VERSION_LOCK}; inspect any stale lock before retrying." >&2
  exit 75
fi
release_version_lock() {
  # rmdir can be denied by the outer process sandbox even for this lock
  # directory we just created. rm -rf is equivalent here (the lock is always
  # an empty, dedicated directory) and keeps successive builds unblocked.
  rm -rf "${VERSION_LOCK}"
}
trap release_version_lock EXIT
if [[ -n "${CORPTIE_RELEASE_VERSION:-}" ]]; then
  # Release orchestrator flow: GitHub tags are the version source of truth and are
  # passed in via CORPTIE_RELEASE_VERSION; only the build number stays local.
  APP_VERSION="${CORPTIE_RELEASE_VERSION}"
  APP_BUILD_NUMBER="$(node "${ROOT}/scripts/release-version.mjs" next-build "${ROOT}")"
else
  VERSION_VALUES="$(node "${ROOT}/scripts/release-version.mjs" next "${ROOT}")"
  read -r APP_VERSION APP_BUILD_NUMBER <<< "${VERSION_VALUES}"
fi
if [[ ! "${APP_VERSION}" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ || ! "${APP_BUILD_NUMBER}" =~ ^[1-9][0-9]*$ ]]; then
  echo "Error: release-version.mjs returned an invalid version/build number: ${VERSION_VALUES}" >&2
  exit 1
fi
echo "Packaging release ${APP_VERSION}, build ${APP_BUILD_NUMBER} (saved only on success)."
APP_BUNDLE_PATH="/Applications/Corptie.app"
ICON_ICNS_SOURCE="${ROOT}/apps/macos/Sources/CopetsMac/Resources/AppIcon.icns"
ICON_SOURCE="${ROOT}/apps/macos/Sources/CopetsMac/Resources/AppIcon.png"
MACOS_SDK_PATH="$(xcrun --sdk macosx --show-sdk-path)"
MACOS_SDK_VERSION="$(xcrun --sdk macosx --show-sdk-version)"

source "${ROOT}/scripts/macos-signing-policy.sh"
APP_SIGNING_IDENTITY="$(corptie_resolve_macos_signing_identity)"
corptie_validate_macos_signing_config "${APP_SIGNING_IDENTITY}"
CLOUD_KEYCHAIN_ENABLED=false
PROFILE_PATH=""
if [[ "${APP_SIGNING_IDENTITY}" != "-" ]]; then
  SIGNING_TEAM="$(corptie_macos_signing_team "${APP_SIGNING_IDENTITY}")"
  if [[ -z "${SIGNING_TEAM}" ]]; then
    echo "Error: unable to read the signing identity team ID." >&2
    exit 68
  fi
  if [[ -n "${CORPTIE_MACOS_PROVISIONING_PROFILE:-}" ]]; then
    PROFILE_PATH="${CORPTIE_MACOS_PROVISIONING_PROFILE}"
    corptie_validate_cloud_keychain_profile "${PROFILE_PATH}" "${SIGNING_TEAM}"
    CLOUD_KEYCHAIN_ENABLED=true
  elif PROFILE_PATH="$(corptie_find_cloud_keychain_profile "${SIGNING_TEAM}" || true)" && [[ -n "${PROFILE_PATH}" ]]; then
    echo "Using automatically discovered macOS provisioning profile: ${PROFILE_PATH}"
    CLOUD_KEYCHAIN_ENABLED=true
  else
    echo "Warning: no matching macOS provisioning profile was found; Cloud credentials will use the legacy keychain." >&2
    echo "Set CORPTIE_MACOS_PROVISIONING_PROFILE to enable the data-protection keychain." >&2
  fi
fi

mkdir -p "${ARCHIVE_DIR}"
NODE_DISTRIBUTION="$(bash "${ROOT}/scripts/prepare-bundled-node.sh")"
export PATH="${NODE_DISTRIBUTION}/bin:${PATH}"

echo "Building for production with macOS SDK ${MACOS_SDK_VERSION}..."
# Merges can add Swift files without changing Package.swift. Re-plan source
# discovery so the native backend doesn't reuse an incomplete source list;
# object files remain incremental.
# Xcode 27's SwiftPM manifest sandbox (sandbox-exec) fails with
# "sandbox_apply: Operation not permitted" in this environment. Production
# builds are local and trusted, so disable that inner sandbox; the outer
# process sandbox (if any) remains in effect.
BUILD_BIN_DIR="$(swift build \
  --package-path "${ROOT}/apps/macos" \
  --disable-sandbox \
  --disable-build-manifest-caching \
  --build-system native \
  --sdk "${MACOS_SDK_PATH}" \
  -c "${BUILD_CFG}" \
  --show-bin-path)"
swift build \
  --package-path "${ROOT}/apps/macos" \
  --disable-sandbox \
  --disable-build-manifest-caching \
  --build-system native \
  --sdk "${MACOS_SDK_PATH}" \
  -c "${BUILD_CFG}"

BUILD_BIN="${BUILD_BIN_DIR}/CorptieMac"
if [ ! -f "${BUILD_BIN}" ]; then
  echo "Build binary not found: ${BUILD_BIN}" >&2
  exit 1
fi
LINKED_SDK_VERSION="$(xcrun vtool -show-build "${BUILD_BIN}" 2>/dev/null | awk '$1 == "sdk" { print $2; exit }')"
if [[ "${LINKED_SDK_VERSION}" != "${MACOS_SDK_VERSION}" ]]; then
  echo "Production binary linked against SDK ${LINKED_SDK_VERSION:-unknown}, expected ${MACOS_SDK_VERSION}." >&2
  exit 1
fi

# The staging tree holds two full copies of the app bundle (pkg root + DMG
# source) plus an npm install. /tmp lives on the system volume, which can be
# almost full even when this checkout lives on a large external volume. Keep
# the temporary tree on a volume with room; callers can force one explicitly.
PKG_MIN_FREE_KB=$((3 * 1024 * 1024)) # 3 GiB
resolve_pkg_temp_root() {
  local override="${CORPTIE_PKG_TEMP_ROOT:-}" system_free checkout_free
  if [[ -n "${override}" ]]; then
    printf '%s\n' "${override}"
    return 0
  fi
  system_free="$(df -k /tmp | awk 'NR == 2 { print $4 }')"
  checkout_free="$(df -k "${ROOT}" | awk 'NR == 2 { print $4 }')"
  [[ "${system_free}" =~ ^[0-9]+$ ]] || system_free=0
  [[ "${checkout_free}" =~ ^[0-9]+$ ]] || checkout_free=0
  if (( system_free < PKG_MIN_FREE_KB && checkout_free > system_free )); then
    printf '%s\n' "${ROOT}/.corptie/package-tmp"
  else
    printf '%s\n' "/tmp"
  fi
}
PKG_TEMP_ROOT="$(resolve_pkg_temp_root)"
mkdir -p "${PKG_TEMP_ROOT}"
echo "Packaging temporary root: ${PKG_TEMP_ROOT}"

STAGING_ROOT="$(mktemp -d "${PKG_TEMP_ROOT}/corptie-pkg-staging-XXXXXX")"
Dmg_STAGING="$(mktemp -d "${PKG_TEMP_ROOT}/corptie-dmg-staging-XXXXXX")"
SCRIPTS_DIR="$(mktemp -d "${PKG_TEMP_ROOT}/corptie-pkg-scripts-XXXXXX")"
PKGBUILD_STDERR=""
cleanup() {
  rm -rf "${STAGING_ROOT}" "${Dmg_STAGING}" "${SCRIPTS_DIR}"
  [[ -z "${PKGBUILD_STDERR}" ]] || rm -f "${PKGBUILD_STDERR}"
  release_version_lock
}
trap cleanup EXIT

APP_DIR="${STAGING_ROOT}/Applications/${APP_NAME}"
mkdir -p "${APP_DIR}/Contents/MacOS" "${APP_DIR}/Contents/Resources" "${APP_DIR}/Contents/Helpers"
cp "${BUILD_BIN_DIR}/CorptieComputerUse" "${APP_DIR}/Contents/Helpers/CorptieComputerUse"
cp "${NODE_DISTRIBUTION}/bin/node" "${APP_DIR}/Contents/Helpers/node"
mkdir -p "${APP_DIR}/Contents/Resources/licenses"
cp "${NODE_DISTRIBUTION}/LICENSE" "${APP_DIR}/Contents/Resources/licenses/Node.js-LICENSE"
printf 'Node.js %s (darwin-arm64)\n' "$(node --version)" > "${APP_DIR}/Contents/Resources/licenses/Node.js-version.txt"
cp "${BUILD_BIN}" "${APP_DIR}/Contents/MacOS/${PRODUCT_NAME}"
# SwiftPM can link binary targets (notably Sparkle) as @rpath frameworks. The
# binary keeps that dependency after its build-machine RPATH is removed, so the
# framework must be embedded next to the executable or dyld kills the app at
# launch with "Library not loaded". Copy only frameworks actually referenced.
while IFS= read -r framework_name; do
  [[ -n "${framework_name}" ]] || continue
  source_framework="${BUILD_BIN_DIR}/${framework_name}"
  if [[ ! -d "${source_framework}" ]]; then
    echo "Linked framework is missing from the build directory: ${source_framework}" >&2
    exit 1
  fi
  /usr/bin/ditto "${source_framework}" "${APP_DIR}/Contents/MacOS/${framework_name}"
  echo "Embedded linked framework: ${framework_name}"
done < <(otool -L "${BUILD_BIN}" \
  | awk '$1 ~ /^@rpath\// { s = $1; sub(/^@rpath\//, "", s); split(s, p, "/"); if (p[1] ~ /\.framework$/) print p[1] }' \
  | sort -u)
# SwiftPM can embed the build machine's Xcode toolchain as a fallback RPATH.
# Installed apps may search only system libraries or bundle-relative locations.
# Apply the same policy to our independent Swift helper. Its Swift libraries
# link directly to /usr/lib/swift; the Xcode fallback is not a runtime dependency.
for swift_binary in "${APP_DIR}/Contents/MacOS/${PRODUCT_NAME}" \
  "${APP_DIR}/Contents/Helpers/CorptieComputerUse"; do
  while IFS= read -r runtime_path; do
    case "${runtime_path}" in
      /usr/lib/*|/System/Library/*|@*) ;;
      *) install_name_tool -delete_rpath "${runtime_path}" "${swift_binary}" ;;
    esac
  done < <(otool -l "${swift_binary}" | awk '/cmd LC_RPATH/ { getline; getline; sub(/^ *path /, ""); sub(/ \(offset [0-9]+\)$/, ""); print }')
done
RESOURCE_BUNDLE="${BUILD_BIN_DIR}/CorptieMac_CorptieMac.bundle"
if [ ! -d "${RESOURCE_BUNDLE}" ]; then
  echo "Required SwiftPM resource bundle not found: ${RESOURCE_BUNDLE}" >&2
  exit 1
fi
bash "${ROOT}/scripts/copy-swiftpm-resource-bundles.sh" "${BUILD_BIN_DIR}" "${APP_DIR}/Contents/Resources" \
  CorptieMac_CorptieMac.bundle CorptieConversation_CorptieConversation.bundle SwiftMath_SwiftMath.bundle
PACKAGED_RESOURCE_BUNDLE="${APP_DIR}/Contents/Resources/CorptieMac_CorptieMac.bundle"
RESOURCE_ROOT="${PACKAGED_RESOURCE_BUNDLE}"
if [ -d "${PACKAGED_RESOURCE_BUNDLE}/Contents/Resources" ]; then
  RESOURCE_ROOT="${PACKAGED_RESOURCE_BUNDLE}/Contents/Resources"
fi
for required_resource in AppIcon.png en.lproj/Localizable.strings; do
  if [ ! -f "${RESOURCE_ROOT}/${required_resource}" ]; then
    echo "Required app resource missing from package: ${required_resource}" >&2
    exit 1
  fi
done
if [ ! -f "${RESOURCE_ROOT}/zh-Hans.lproj/Localizable.strings" ] &&
   [ ! -f "${RESOURCE_ROOT}/zh-hans.lproj/Localizable.strings" ]; then
  echo "Required app resource missing from package: Chinese localization" >&2
  exit 1
fi

if [ -f "${ICON_ICNS_SOURCE}" ]; then
  cp "${ICON_ICNS_SOURCE}" "${APP_DIR}/Contents/Resources/AppIcon.icns"
else
  ICONSET_DIR="$(mktemp -d "${PKG_TEMP_ROOT}/corptie-iconset-XXXXXX").iconset"
  mkdir -p "${ICONSET_DIR}"
  for size in 16 32 128 256 512; do
    sips -z "${size}" "${size}" "${ICON_SOURCE}" --out "${ICONSET_DIR}/icon_${size}x${size}.png" >/dev/null
    doubled=$((size * 2))
    sips -z "${doubled}" "${doubled}" "${ICON_SOURCE}" --out "${ICONSET_DIR}/icon_${size}x${size}@2x.png" >/dev/null
  done
  iconutil -c icns "${ICONSET_DIR}" -o "${APP_DIR}/Contents/Resources/AppIcon.icns"
  rm -rf "${ICONSET_DIR}"
fi

cat > "${APP_DIR}/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
  <dict>
    <key>CFBundleExecutable</key>
    <string>Corptie</string>
    <key>CFBundleIdentifier</key>
    <string>com.corptie.mac</string>
    <key>CFBundleName</key>
    <string>Corptie</string>
    <key>NSMicrophoneUsageDescription</key>
    <string>Record voice messages when you tap the microphone. Audio is shared with the selected model only when you send it.</string>
    <key>NSRemovableVolumesUsageDescription</key>
    <string>Corptie accesses the data directory and project workspaces you select on removable volumes.</string>
    <key>CFBundleDisplayName</key>
    <string>Corptie</string>
    <key>CFBundleIconFile</key>
    <string>AppIcon</string>
    <key>CFBundlePackageType</key>
    <string>APPL</string>
    <key>CFBundleShortVersionString</key>
    <string>${APP_VERSION}</string>
    <key>CFBundleVersion</key>
    <string>${APP_BUILD_NUMBER}</string>
    <key>CFBundleURLTypes</key>
    <array>
      <dict>
        <key>CFBundleTypeRole</key>
        <string>Editor</string>
        <key>CFBundleURLName</key>
        <string>com.corptie.oauth</string>
        <key>CFBundleURLSchemes</key>
        <array><string>corptie</string></array>
      </dict>
    </array>
    <key>LSMinimumSystemVersion</key>
    <string>14.0</string>
    <key>LSUIElement</key>
    <true/>
    <key>NSHighResolutionCapable</key>
    <true/>
  </dict>
</plist>
PLIST

node "${ROOT}/scripts/macos-update.mjs" configure "${APP_DIR}"

BACKEND_SOURCE="${ROOT}/apps/backend"
BACKEND_DEST="${APP_DIR}/Contents/Resources/backend"
(
  cd "${BACKEND_SOURCE}"
  export npm_config_update_notifier=false
  npm ci --prefer-offline --include=optional --no-audit --no-fund
  npm run build:native
)
mkdir -p "${BACKEND_DEST}"
cp -R "${BACKEND_SOURCE}/package.json" "${BACKEND_SOURCE}/package-lock.json" "${BACKEND_SOURCE}/src" "${BACKEND_SOURCE}/scripts" "${BACKEND_SOURCE}/resources" "${BACKEND_DEST}/"
if [[ "${CORPTIE_BUNDLE_LINUX_X64:-0}" == 1 && "${SIGN_UPDATE}" == false ]]; then
  echo "Building signed Linux x64 backend for offline SSH upgrades..."
  node "${ROOT}/scripts/package-backend-release.mjs" bundle "${APP_VERSION}" "${BACKEND_DEST}" "${CORPTIE_RELEASE_COMMIT:-}"
else
  node "${ROOT}/scripts/package-backend-release.mjs" stamp "${APP_VERSION}" "${BACKEND_DEST}" "${CORPTIE_RELEASE_COMMIT:-}"
fi
mkdir -p "${BACKEND_DEST}/native"
cp "${BACKEND_SOURCE}/native/corptie_native.node" "${BACKEND_DEST}/native/"
# Cargo embeds the build directory as LC_ID_DYLIB. Give the packaged copy a
# relocatable identity before signing; never alter the development artifact.
install_name_tool -id '@loader_path/corptie_native.node' "${BACKEND_DEST}/native/corptie_native.node"
if [ -d "${BACKEND_SOURCE}/node_modules" ]; then
  # Feature worktrees may share the repository's installed dependencies through
  # a symlink. App bundles cannot be signed when that link points outside the
  # bundle, so materialize dependencies (including npm's .bin links) here.
  cp -RL "${BACKEND_SOURCE}/node_modules" "${BACKEND_DEST}/"
fi

# Exercise the copied backend with its own Node before signing or saving a version.
"${APP_DIR}/Contents/Helpers/node" "${ROOT}/scripts/check-database-upgrades.mjs" --package "${BACKEND_DEST}"

# Runtime credentials must never enter an application distribution.
/usr/bin/python3 - "${APP_DIR}" <<'CREDENTIAL_AUDIT'
import os, sys
for directory, _, names in os.walk(sys.argv[1], followlinks=False):
    if any(name in {"app-credentials.v1.json", "mcp-secrets.v1.json", "auth.json", "admin-token"} for name in names):
        raise SystemExit("Refusing to package runtime credentials")
CREDENTIAL_AUDIT

cat > "${APP_DIR}/Contents/Resources/corptie-backend-launch.sh" <<'LAUNCHER'
#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
BACKEND_DIR="${SCRIPT_DIR}/backend"
DEFAULT_WORKSPACE="${CORPTIE_DEFAULT_WORKSPACE:-${HOME}/corptie}"
export CORPTIE_ENV="production"
export CORPTIE_BACKEND_PORT="${CORPTIE_BACKEND_PORT:-47321}"
export CORPTIE_DEFAULT_WORKSPACE="${DEFAULT_WORKSPACE}"

# Production must always use this app's runtime, regardless of NODE_BIN/PATH.
NODE_BIN="${SCRIPT_DIR}/../Helpers/node"
if [ ! -x "${NODE_BIN}" ]; then
  echo "Corptie's bundled Node.js runtime is missing. Please reinstall Corptie." >&2
  exit 1
fi
unset NODE_OPTIONS NODE_PATH

# launchd starts GUI apps with a minimal PATH.  Keep both node and npm-installed
# CLIs (including lark-cli) discoverable in that environment.
NODE_DIR="$(dirname "${NODE_BIN}")"
export PATH="${NODE_DIR}:${HOME}/.local/bin:/opt/homebrew/bin:/usr/local/bin:${PATH:-/usr/bin:/bin}"

mkdir -p "${DEFAULT_WORKSPACE}"
cd "${DEFAULT_WORKSPACE}"
exec "${NODE_BIN}" "${BACKEND_DIR}/src/server.mjs"
LAUNCHER
chmod +x "${APP_DIR}/Contents/Resources/corptie-backend-launch.sh"

cat > "${APP_DIR}/Contents/Resources/com.corptie.backend.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
  <dict>
    <key>Label</key>
    <string>com.corptie.backend</string>
    <key>AssociatedBundleIdentifiers</key>
    <array><string>com.corptie.mac</string></array>
    <key>ProgramArguments</key>
    <array>
      <string>${APP_BUNDLE_PATH}/Contents/Resources/corptie-backend-launch.sh</string>
    </array>
    <key>RunAtLoad</key>
    <false/>
    <key>KeepAlive</key>
    <false/>
    <key>EnvironmentVariables</key>
    <dict>
      <key>CORPTIE_ENV</key>
      <string>production</string>
      <key>CORPTIE_BACKEND_PORT</key>
      <string>47321</string>
      <key>CORPTIE_DEFAULT_WORKSPACE</key>
      <string>__CORPTIE_USER_HOME__/corptie</string>
      <key>CORPTIE_BACKEND_BUILD_ID</key>
      <string>${BACKEND_BUILD_ID}</string>
    </dict>
    <key>StandardOutPath</key>
    <string>/dev/null</string>
    <key>StandardErrorPath</key>
    <string>/dev/null</string>
  </dict>
</plist>
PLIST

xattr -cr "${STAGING_ROOT}" 2>/dev/null || true

APP_ENTITLEMENTS="${STAGING_ROOT}/corptie-app-entitlements.plist"
plutil -create xml1 "${APP_ENTITLEMENTS}"
/usr/libexec/PlistBuddy -c 'Add :com.apple.security.device.audio-input bool true' "${APP_ENTITLEMENTS}"
SIGN_FLAGS=(--force --sign "${APP_SIGNING_IDENTITY}")
if [[ "${CLOUD_KEYCHAIN_ENABLED}" != true ]]; then
  plutil -insert CorptieCloudDataProtectionKeychain -bool NO "${APP_DIR}/Contents/Info.plist"
fi
if [[ "${APP_SIGNING_IDENTITY}" == "-" ]]; then
  echo "Warning: building an ad-hoc signed app; macOS privacy permissions may need to be granted again after upgrades." >&2
else
  if [[ "${CLOUD_KEYCHAIN_ENABLED}" == true ]]; then
    cp "${PROFILE_PATH}" "${APP_DIR}/Contents/embedded.provisionprofile"
    plutil -insert CorptieCloudDataProtectionKeychain -bool YES "${APP_DIR}/Contents/Info.plist"
    /usr/libexec/PlistBuddy -c "Add :com.apple.application-identifier string ${SIGNING_TEAM}.com.corptie.mac" "${APP_ENTITLEMENTS}"
    /usr/libexec/PlistBuddy -c 'Add :keychain-access-groups array' "${APP_ENTITLEMENTS}"
    /usr/libexec/PlistBuddy -c "Add :keychain-access-groups:0 string ${SIGNING_TEAM}.com.corptie.mac" "${APP_ENTITLEMENTS}"
  fi
  echo "Signing app and bundled backend with: ${APP_SIGNING_IDENTITY}"
  # This installer is built and installed locally. Requiring Apple's timestamp
  # service makes an otherwise valid local upgrade fail whenever that service
  # or the network is unavailable. Keep the hardened runtime and the stable
  # signing identity, but make the local build explicitly network-independent.
  SIGN_FLAGS+=(--options runtime --timestamp=none)
fi
# Embedded frameworks arrive with their upstream vendor's signature. Under the
# hardened runtime dyld rejects a library whose Team ID differs from the app's,
# so every nested Mach-O must be re-signed with the app identity before the
# outer bundle is sealed.
for framework in "${APP_DIR}/Contents/MacOS"/*.framework; do
  [[ -d "${framework}" ]] || continue
  if ! sign_output="$(codesign "${SIGN_FLAGS[@]}" --deep "${framework}" 2>&1)"; then
    printf '%s\n' "${sign_output}" >&2
    # A partial versioned bundle cannot be repaired by merging another copy
    # into it. Retry only a format failure, from the linked build product.
    [[ "${sign_output}" == *"bundle format unrecognized, invalid, or unsuitable"* ]] || exit 1
    original="${BUILD_BIN_DIR}/${framework##*/}"
    [[ -d "${original}" && ! -L "${framework}" ]] || exit 1
    echo "Restaging ${framework##*/} with symlinks intact and retrying signing once." >&2
    mv "${framework}" "${Dmg_STAGING}/${framework##*/}.failed"
    /bin/cp -RX "${original}" "${framework}"
    codesign "${SIGN_FLAGS[@]}" --deep "${framework}"
    rm -rf "${Dmg_STAGING}/${framework##*/}.failed"
  elif [[ -n "${sign_output}" ]]; then
    printf '%s\n' "${sign_output}" >&2
  fi
  codesign --verify --deep --strict "${framework}"
done
# Sign nested Mach-O code explicitly, before sealing the outer bundle. Native
# addons share the app's identity, so Node does not need disabled library validation.
while IFS= read -r -d '' native_file; do
  if file -b "${native_file}" | /usr/bin/grep -q 'Mach-O'; then
    case "${native_file}" in
      *.node|*/node-pty/prebuilds/*/spawn-helper)
        codesign "${SIGN_FLAGS[@]}" "${native_file}" ;;
      *)
        # Retain external Provider executable identities and entitlements.
        # They must not become Corptie-owned permission requesters.
        codesign --verify --strict "${native_file}"
        ;;
    esac
  fi
done < <(find "${BACKEND_DEST}" -type f -print0)
codesign "${SIGN_FLAGS[@]}" --identifier com.corptie.computer-use "${APP_DIR}/Contents/Helpers/CorptieComputerUse"
codesign "${SIGN_FLAGS[@]}" --identifier com.corptie.backend.node \
  --entitlements "${ROOT}/scripts/bundled-node-entitlements.plist" "${APP_DIR}/Contents/Helpers/node"
codesign "${SIGN_FLAGS[@]}" --entitlements "${APP_ENTITLEMENTS}" "${APP_DIR}"
codesign --verify --deep --strict --verbose=2 "${APP_DIR}"
# EOF exits before dispatching any Computer Use operation or permission request,
# while exercising dyld against the signed helper without Xcode fallback paths.
/usr/bin/env -i HOME="${HOME}" PATH=/usr/bin:/bin \
  "${APP_DIR}/Contents/Helpers/CorptieComputerUse" </dev/null
# A valid signature does not mean dyld can launch the app: an @rpath dependency
# that resolves only on the build machine produces a package that crashes on
# every launch. Fail the build here instead of shipping it.
while IFS= read -r dependency; do
  relative_path="${dependency#@rpath/}"
  if [[ ! -e "${APP_DIR}/Contents/MacOS/${relative_path}" ]]; then
    echo "Packaged app is missing a linked @rpath dependency: ${dependency}" >&2
    exit 1
  fi
done < <(otool -L "${APP_DIR}/Contents/MacOS/${PRODUCT_NAME}" \
  | awk '$1 ~ /^@rpath\// { print $1 }')
if [[ "${APP_SIGNING_IDENTITY}" != "-" ]]; then
  corptie_verify_signed_bundle_identity "${APP_DIR}"
fi
# Test the actual signed runtime and packaged addons, with no system Node in PATH.
/usr/bin/env -i HOME="${HOME}" PATH=/usr/bin:/bin \
  "${APP_DIR}/Contents/Helpers/node" "${ROOT}/scripts/verify-bundled-node.mjs" "${APP_DIR}"
echo "Bundled Node binary size (bytes): $(stat -f %z "${APP_DIR}/Contents/Helpers/node")"

if [[ "${SIGN_UPDATE}" == true ]]; then
  CORPTIE_UPDATE_PRIVATE_KEY_FILE="${CORPTIE_UPDATE_PRIVATE_KEY_FILE}" \
    node "${ROOT}/scripts/macos-update.mjs" archive "${APP_DIR}" "${ARCHIVE_DIR}"
fi

# Local update verification needs a complete bundle without installer side effects.
# Do not advance release metadata for this preparatory build.
if [[ "${CORPTIE_PACKAGE_APP_ONLY:-0}" == "1" ]]; then
  ditto "${APP_DIR}" "${ARCHIVE_DIR}/${APP_NAME}"
  echo "Built app bundle: ${ARCHIVE_DIR}/${APP_NAME}"
  exit 0
fi

PKG_FILE="${ARCHIVE_DIR}/Corptie-Production-${APP_VERSION}-${TIMESTAMP}.pkg"
PKGBUILD_STDERR="$(mktemp "${PKG_TEMP_ROOT}/corptie-pkgbuild-stderr-XXXXXX")"
if pkgbuild \
    --root "${STAGING_ROOT}" \
    --identifier "com.corptie.pkg" \
    --version "${APP_VERSION}" \
    --install-location / \
    --scripts "${SCRIPTS_DIR}" \
    "${PKG_FILE}" 2>"${PKGBUILD_STDERR}"; then
  PKGBUILD_STATUS=0
else
  PKGBUILD_STATUS=$?
fi
# Recent macOS releases can emit this cosmetic message while pkgbuild probes
# extended attributes. Keep every other diagnostic and the original status.
grep -v -x 'write: Permission denied' "${PKGBUILD_STDERR}" >&2 || true
rm -f "${PKGBUILD_STDERR}"
PKGBUILD_STDERR=""
if (( PKGBUILD_STATUS != 0 )); then
  exit "${PKGBUILD_STATUS}"
fi

DMG_NAME="${ARCHIVE_DIR}/Corptie-Production-${APP_VERSION}-${TIMESTAMP}.dmg"

mkdir -p "${Dmg_STAGING}"
cp -R "${APP_DIR}" "${Dmg_STAGING}/"
ln -s /Applications "${Dmg_STAGING}/Applications"

mkdir -p "${Dmg_STAGING}/.background"
cat > "${Dmg_STAGING}/.background/README.txt" <<'DMGINFO'
Corptie 安装说明

1) 将 Corptie.app 拖拽到右侧的 Applications
2) 在 Corptie.app 首次启动时，软件会显示后端初始化提示（如未配置启动）
3) 按提示完成后即可使用
DMGINFO

mkdir -p "${Dmg_STAGING}/.install" 
cat > "${Dmg_STAGING}/.install/Corptie-Readme.md" <<'INSTALL_README'
# Corptie 安装说明

此安装包为标准拖拽式安装：

- 将 `Corptie.app` 拖到 `Applications`
- 启动 Corptie
- 如果提示后端未启动，先在首次设置页点击“启动后端服务”按钮

后端文件已随应用一起打包在 `Corptie.app/Contents/Resources/backend`。
Node.js 已内置，无需单独安装；外部 Agent Provider 和其工具仍需各自配置。
Node.js 及其第三方许可证位于 `Contents/Resources/licenses/Node.js-LICENSE`。
INSTALL_README

hdiutil create "${DMG_NAME}" \
  -volname "Corptie Installer" \
  -fs HFS+ \
  -srcfolder "${Dmg_STAGING}" \
  -ov -format UDZO

if [[ -n "${CORPTIE_RELEASE_VERSION:-}" ]]; then
  node "${ROOT}/scripts/release-version.mjs" adopt "${ROOT}" "${APP_VERSION}" "${APP_BUILD_NUMBER}"
else
  node "${ROOT}/scripts/release-version.mjs" commit "${ROOT}" "${APP_VERSION}" "${APP_BUILD_NUMBER}"
fi
echo "Saved release version ${APP_VERSION}, build ${APP_BUILD_NUMBER}."
echo "Built production installer package: ${PKG_FILE}"
echo "Built production dmg: ${DMG_NAME}"
