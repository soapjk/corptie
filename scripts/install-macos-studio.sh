#!/usr/bin/env bash
# One new, self-contained installation. Never replace an existing app or store.
# Inputs: installation UUID, source Data Root, three project IDs, five BOT IDs.
set -euo pipefail
umask 077
[[ "$#" == 10 && "$1" =~ ^[A-F0-9]{8}-[A-F0-9]{4}-[A-F0-9]{4}-[A-F0-9]{4}-[A-F0-9]{12}$ ]] || exit 64
ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd -P)"
cd "$ROOT_DIR"
source scripts/development-launch-mode.sh
source scripts/macos-development-runtime.sh
corptie_clear_inherited_run_environment
studio="/Volumes/T9/CorptieData/Studio/$1"
source_root="$2"
shift 2
target="$HOME/Applications/Corptie Studio.app"
source_app="/Applications/Corptie.app"
data="$studio/showcase-studio/data"
if [[ -e "$target" || -L "$target" || -e "$studio" || -L "$studio" ]]; then
  echo "A Studio installation or data directory already exists. Refusing to replace it." >&2
  exit 73
fi
[[ -d /Volumes/T9/CorptieData && -f "$source_root/database/corptie.sqlite" ]]
mkdir -p "$HOME/Applications" "$(dirname "$studio")"
[[ "$(cd "$(dirname "$studio")" && pwd -P)" == "$(dirname "$studio")" ]]
mkdir "$studio"
trap 'touch "$studio/install-ended"' EXIT
mkdir "$studio"/{client,home,backend,tmp,run-isolation}
codesign --verify --strict "$source_app"
corptie_use_development_node
cp "$DEVELOPMENT_NODE" "$studio/node"
for part in src node_modules native resources package.json; do
  /usr/bin/ditto "$source_app/Contents/Resources/backend/$part" "$studio/backend/$part"
done
cat >"$studio/start-backend" <<'STUDIO_LAUNCH'
#!/usr/bin/env bash
set -euo pipefail
umask 077
studio="$(cd "$(dirname "$0")" && pwd -P)"
data="$studio/showcase-studio/data"
[[ "$CORPTIE_ENV" == development && "$CORPTIE_DATA_ROOT" == "$data" ]]
[[ -d "$data/.showcase-v2-ready" && ! -e "$data/.preview-only" ]]
[[ "$CORPTIE_BACKEND_PORT" =~ ^[1-9][0-9]{3,4}$ && "$CORPTIE_BACKEND_PORT" != 47321 && "$CORPTIE_BACKEND_PORT" != 47322 ]]
cd "$studio/backend"
printf '%s\n' "$CORPTIE_BACKEND_PORT" >"$studio/port"
exec /usr/bin/env -i PATH=/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin \
  HOME="$studio/home" TMPDIR="$studio/tmp" LANG=en_US.UTF-8 USER="$(id -un)" \
  CORPTIE_ENV=development CORPTIE_HOME="$data" CORPTIE_DATA_ROOT="$data" \
  CORPTIE_DEVELOPMENT_FIXTURES=0 CORPTIE_ENABLE_MOCK_SESSIONS=0 \
  CORPTIE_DATA_ROOT_SELECTION_PATH="$studio/data-root.json" \
  CORPTIE_RUN_ISOLATION_DATA_ROOT="$studio/run-isolation" \
  CORPTIE_BACKEND_PORT="$CORPTIE_BACKEND_PORT" "$studio/node" src/server.mjs
STUDIO_LAUNCH
chmod 700 "$studio/start-backend"
/bin/bash -n "$studio/start-backend"

build_studio() (
  set -euo pipefail
  swift build --package-path "$ROOT_DIR/apps/macos" --scratch-path "$studio/build" \
    --disable-sandbox --disable-build-manifest-caching --disable-automatic-resolution \
    --build-system native --sdk "$(xcrun --sdk macosx --show-sdk-path)" \
    --configuration release -j 6 -Xswiftc -DCORPTIE_STUDIO
  build="$studio/build/$(uname -m)-apple-macosx/release"
  executable="$(corptie_package_development_app "$build" "$CORPTIE_APP_SIGNING_IDENTITY")"
  app="$(dirname "$(dirname "$(dirname "$executable")")")"
  [[ "$app" == "$build/Corptie Development.app" ]]
  info="$app/Contents/Info.plist"
  plutil -replace CFBundleIdentifier -string com.corptie.mac.studio "$info"
  plutil -replace CFBundleName -string 'Corptie Studio' "$info"
  plutil -replace CFBundleDisplayName -string 'Corptie Studio' "$info"
  plutil -insert CorptieStudioDirectory -string "$studio" "$info"
  plutil -lint "$info"
  codesign --force --timestamp=none --sign "$CORPTIE_APP_SIGNING_IDENTITY" "$app"
  corptie_verify_development_code "$app" com.corptie.mac.studio "$CORPTIE_APP_SIGNING_IDENTITY"
)

# Build and selective import can proceed independently. Collect both results
# before publishing anything in Applications.
build_studio >"$studio/build.log" 2>&1 &
builder=$!
status=0
/usr/bin/env -i HOME="$studio/home" TMPDIR="$studio/tmp" PATH=/usr/bin:/bin:/usr/sbin:/sbin \
  CORPTIE_ENV=development CORPTIE_HOME="$data" CORPTIE_DATA_ROOT="$data" \
  CORPTIE_DATA_ROOT_SELECTION_PATH="$studio/data-root.json" \
  "$studio/node" scripts/seed-development-studio.mjs "$source_root" "$studio" "$@" || status=1
if ! wait "$builder"; then
  tail -50 "$studio/build.log" >&2
  status=1
fi
[[ "$status" == 0 && -d "$data/.showcase-v2-ready" ]] || exit 1

bundle="$studio/build/$(uname -m)-apple-macosx/release/Corptie Development.app"
stage="$(mktemp -d "$HOME/Applications/.studio-install.XXXXXX")"
/usr/bin/ditto "$bundle" "$stage/Corptie Studio.app"
corptie_verify_development_code "$stage/Corptie Studio.app" com.corptie.mac.studio "$CORPTIE_APP_SIGNING_IDENTITY"
[[ ! -e "$target" && ! -L "$target" ]]
mv -n "$stage/Corptie Studio.app" "$target"
rmdir "$stage"
/usr/bin/open -g "$target" --args -corptie.appLanguage simplifiedChinese -AppleLanguages '(zh-Hans)' -AppleLocale zh_CN
"$studio/node" scripts/tests/check-macos-studio.mjs "$studio"
printf 'Ready: %s\n' "$target"
