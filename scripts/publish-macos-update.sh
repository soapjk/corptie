#!/usr/bin/env bash
# Run on the production signing Mac from the clean public release commit.
set -euo pipefail
cd "$(dirname "$0")/.."
repo=soapjk/corptie
version="${1:?Usage: publish-macos-update.sh MAJOR.MINOR.PATCH}"
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || exit 64
tag="v$version"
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
: "${CORPTIE_UPDATE_PRIVATE_KEY_FILE:?Set the path to the persistent Sparkle signing seed}"
: "${CORPTIE_UPDATE_PUBLIC_KEY:?Set the matching Sparkle public key}"
export CORPTIE_RELEASE_VERSION="$version"
export CORPTIE_UPDATE_FEED_URL="${CORPTIE_UPDATE_FEED_URL:-https://github.com/$repo/releases/latest/download/appcast.xml}"
export CORPTIE_UPDATE_DOWNLOAD_BASE_URL="https://github.com/$repo/releases/download/$tag"
export CORPTIE_SPARKLE_SIGN_UPDATE="${CORPTIE_SPARKLE_SIGN_UPDATE:-$PWD/apps/macos/.build/artifacts/sparkle/Sparkle/bin/sign_update}"
export CORPTIE_PACKAGE_OUTPUT_DIR="$(mktemp -d "${TMPDIR:-/tmp}/corptie-release.XXXXXX")"
echo "Release files: $CORPTIE_PACKAGE_OUTPUT_DIR"
export CORPTIE_PACKAGE_APP_ONLY=0
# Verify the local build counter advances past the last public feed (also on fresh checkouts).
next_build="$(node scripts/release-version.mjs next-build "$PWD")"
if gh release view "$latest" -R "$repo" --json assets --jq '.assets[].name' > "$CORPTIE_PACKAGE_OUTPUT_DIR/previous-assets"; then
  if grep -Fxq appcast.xml "$CORPTIE_PACKAGE_OUTPUT_DIR/previous-assets"; then
    gh release download "$latest" -R "$repo" -p appcast.xml -O "$CORPTIE_PACKAGE_OUTPUT_DIR/previous.xml"
    previous_build="$(/usr/bin/xmllint --nonet --xpath 'string(//*[local-name()="version"][1])' "$CORPTIE_PACKAGE_OUTPUT_DIR/previous.xml")"
    [[ "$previous_build" =~ ^[0-9]+$ && "$next_build" -gt "$previous_build" ]] || { echo "Release build counter must advance" >&2; exit 1; }
  fi
else
  exit 1
fi
bash scripts/package-macos-installer.sh --signed-update
node scripts/macos-update.mjs verify "$CORPTIE_PACKAGE_OUTPUT_DIR" "$version" "$next_build"
cd "$CORPTIE_PACKAGE_OUTPUT_DIR"
assets=("Corptie-$version-$next_build.zip" Corptie-*.dmg Corptie-*.pkg appcast.xml)
for asset in "${assets[@]}"; do
  [[ -s "$asset" ]] || { echo "Missing release asset: $asset" >&2; exit 1; }
done
gh release create "$tag" -R "$repo" --draft --target "$commit" --title "Corptie $tag" --generate-notes "${assets[@]}"
# Keep the release in draft if any upload is missing or incomplete.
gh release view "$tag" -R "$repo" --json assets --jq '.assets[] | [.name, .size] | @tsv' > draft-assets
for asset in "${assets[@]}"; do
  grep -Fxq "$asset"$'\t'"$(stat -f %z "$asset")" draft-assets || { echo "Incomplete draft asset: $asset" >&2; exit 1; }
done
[[ "$(gh release view -R "$repo" --json tagName --jq .tagName)" == "$latest" ]] || { echo "Latest release changed; review the draft" >&2; exit 1; }
gh release edit "$tag" -R "$repo" --draft=false --latest
