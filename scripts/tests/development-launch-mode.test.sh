#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
source "${ROOT}/scripts/development-launch-mode.sh"
[[ "$(corptie_development_launch_mode foreground)" == foreground ]]
[[ "$(corptie_development_launch_mode background)" == background ]]
[[ "$(corptie_development_launch_mode foreground --background)" == background ]]
[[ "$(corptie_development_launch_mode foreground --background --foreground)" == foreground ]]
if corptie_development_launch_mode foreground --invalid >/dev/null 2>&1; then
  echo 'Invalid launch options must fail before rebuilding or stopping processes' >&2
  exit 1
fi
rg -Fq 'restart-macos-development.sh" --background "$@"' "${ROOT}/scripts/dev-rebuild-restart.sh"
rg -Fq '[[ "${mode}" != background ]] || options+=(-g)' "${ROOT}/scripts/macos-development-runtime.sh"
rg -Fq 'CORPTIE_DEVELOPMENT_LAUNCH_MODE="${DEVELOPMENT_LAUNCH_MODE}"' "${ROOT}/scripts/restart-macos-development.sh"
rg -Fq 'restart-macos-development.sh" --reuse-build "$@"' "${ROOT}/scripts/run-macos-development.sh"
rg -Fq 'corptie_development_launch_mode foreground "$@"' "${ROOT}/scripts/restart-macos-development.sh"
rg -Fq 'exec scripts/run-macos-development.sh "$@"' "${ROOT}/scripts/run-development.sh"

# Simulate a slow first permission decision. A healthy port that belongs to
# another app must never satisfy the launcher's readiness check.
source "${ROOT}/scripts/macos-development-runtime.sh"
(
  attempts=0
  sleep() { :; }
  curl() { attempts=$((attempts + 1)); (( attempts > 35 )); }
  lsof() { echo 222; }
  ps() { echo "$$"; }
  [[ "$(corptie_wait_for_development_backend "$$" 48000 2>/dev/null)" == 222 ]]
  curl() { echo '{"ok":true,"storeReady":false}'; }
  if corptie_wait_for_development_backend "$$" 48000 store >/dev/null 2>&1; then
    echo 'Showcase accepted a listener before the store was ready' >&2
    exit 1
  fi
  curl() { echo '{"ok":true,"storeReady":true}'; }
  [[ "$(corptie_wait_for_development_backend "$$" 48000 store 2>/dev/null)" == 222 ]]
  ps() { echo 1; }
  if corptie_wait_for_development_backend "$$" 48000 2>/dev/null; then
    echo "An unrelated listener was mistaken for an app-owned backend" >&2
    exit 1
  fi
)
echo 'Development launch-mode tests passed'
