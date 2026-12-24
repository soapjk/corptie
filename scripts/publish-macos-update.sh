#!/usr/bin/env bash
# Run on the production signing Mac from the clean public release commit.
set -euo pipefail
export -n CORPTIE_UPDATE_PRIVATE_KEY_FILE
export -n CORPTIE_BACKEND_UPDATE_PRIVATE_KEY_FILE
cd "$(dirname "$0")/.."
repo=soapjk/corptie
version="${1:?Usage: publish-macos-update.sh MAJOR.MINOR.PATCH}"
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || exit 64
tag="v$version"
: "${CORPTIE_UPDATE_PRIVATE_KEY_FILE:?Set the path to the persistent Sparkle signing seed}"
: "${CORPTIE_UPDATE_PUBLIC_KEY:?Set the matching Sparkle public key}"
: "${CORPTIE_BACKEND_UPDATE_PRIVATE_KEY_FILE:?Set the backend signing seed file}"
: "${CORPTIE_BACKEND_UPDATE_PUBLIC_KEY:?Set the matching backend public key}"
[[ "$CORPTIE_BACKEND_UPDATE_PUBLIC_KEY" != "$CORPTIE_UPDATE_PUBLIC_KEY" ]] || { echo "Use a separate backend signing key" >&2; exit 1; }
export CORPTIE_RELEASE_VERSION="$version"
# The stable endpoint must serve the appcast.xml asset uploaded below.
# Archive URLs point to the corresponding versioned GitHub release.
export CORPTIE_UPDATE_FEED_URL="${CORPTIE_UPDATE_FEED_URL:-https://corptie.llmay.cn/updates/macos/stable/appcast.xml}"
export CORPTIE_UPDATE_DOWNLOAD_BASE_URL="https://github.com/$repo/releases/download/$tag"
export CORPTIE_BACKEND_UPDATE_BASE_URL="$CORPTIE_UPDATE_DOWNLOAD_BASE_URL"
commit="$(git rev-parse HEAD)"
remote_commit="$(gh api "repos/$repo/commits/main" --jq .sha)"
if [[ "$commit" != "$remote_commit" || -n "$(git status --porcelain)" ]]; then
  echo "Use a clean checkout of the public main commit before packaging." >&2
  exit 1
fi
latest="$(gh release view -R "$repo" --json tagName --jq .tagName)"
node - "$latest" "$tag" <<'JS'
const [previous, next] = process.argv.slice(2).map(tag => {
  if (!/^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(tag)) throw Error("Invalid stable tag")
  return tag.slice(1).split(".").map(Number)
})
const index = next.findIndex((value, i) => value !== previous[i])
if (index < 0 || next[index] <= previous[index]) throw Error("Version must advance")
JS
CORPTIE_PACKAGE_OUTPUT_DIR="$(mktemp -d "${TMPDIR:-/tmp}/corptie-release.XXXXXX")"
export CORPTIE_PACKAGE_OUTPUT_DIR
echo "Release files: $CORPTIE_PACKAGE_OUTPUT_DIR"
export CORPTIE_PACKAGE_APP_ONLY=0
# Verify the local build counter advances past the last public feed (also on fresh checkouts).
next_build="$(node scripts/release-version.mjs next-build "$PWD")"
if gh release view "$latest" -R "$repo" --json assets --jq '.assets[].name' > "$CORPTIE_PACKAGE_OUTPUT_DIR/previous-assets"; then
  if grep -Fxq appcast.xml "$CORPTIE_PACKAGE_OUTPUT_DIR/previous-assets"; then
    gh release download "$latest" -R "$repo" -p appcast.xml -O "$CORPTIE_PACKAGE_OUTPUT_DIR/previous.xml"
    previous_build="$(/usr/bin/xmllint --nonet --xpath 'string(/rss/channel/item[1]/*[local-name()="version" and namespace-uri()="http://www.andymatuschak.org/xml-namespaces/sparkle"])' "$CORPTIE_PACKAGE_OUTPUT_DIR/previous.xml")"
    [[ "$previous_build" =~ ^[0-9]+$ && "$next_build" -gt "$previous_build" ]] || { echo "Release build counter must advance" >&2; exit 1; }
  fi
else
  exit 1
fi
backend="$(CORPTIE_BACKEND_UPDATE_PRIVATE_KEY_FILE="$CORPTIE_BACKEND_UPDATE_PRIVATE_KEY_FILE" \
  node scripts/package-backend-release.mjs linux "$version" "$CORPTIE_PACKAGE_OUTPUT_DIR" "$commit")"
CORPTIE_RELEASE_COMMIT="$commit" CORPTIE_UPDATE_PRIVATE_KEY_FILE="$CORPTIE_UPDATE_PRIVATE_KEY_FILE" \
  bash scripts/package-macos-installer.sh --signed-update
# Check the exact files going into the draft, after all packaging has finished.
node scripts/macos-update.mjs verify "$CORPTIE_PACKAGE_OUTPUT_DIR" "$version" "$next_build"
[[ "$(git rev-parse HEAD)" == "$commit" && -z "$(git status --porcelain)" ]] || { echo "Release checkout changed" >&2; exit 1; }
cd "$CORPTIE_PACKAGE_OUTPUT_DIR"
assets=("Corptie-$version-$next_build.zip" "Corptie-Production-$version-"*.dmg "Corptie-Production-$version-"*.pkg appcast.xml)
[[ ${#assets[@]} == 4 ]] || { echo "Ambiguous release installers" >&2; exit 1; }
[[ "$backend" == "Corptie-Backend-$version-$commit-linux-x64-gnu.tar.gz" ]] || { echo "Wrong Linux release" >&2; exit 1; }
assets+=("$backend" "${backend%.tar.gz}-runtime.tar.gz" "${backend%.tar.gz}-providers.tar.gz" "$backend.json")
for asset in "${assets[@]}"; do
  [[ -f "$asset" && -s "$asset" && ! -L "$asset" ]] || { echo "Invalid release asset: $asset" >&2; exit 1; }
done
gh release create "$tag" -R "$repo" --draft --target "$commit" --title "Corptie $tag" --generate-notes "${assets[@]}"
# Keep the release in draft if any upload is missing or incomplete.
gh release view "$tag" -R "$repo" --json assets --jq '.assets[] | [.name, .size] | @tsv' > draft-assets
for asset in "${assets[@]}"; do
  grep -Fxq "$asset"$'\t'"$(stat -f %z "$asset")" draft-assets || { echo "Incomplete draft asset: $asset" >&2; exit 1; }
done
[[ "$(gh release view -R "$repo" --json tagName --jq .tagName)" == "$latest" ]] || { echo "Latest release changed; review the draft" >&2; exit 1; }
gh release edit "$tag" -R "$repo" --draft=false --latest
