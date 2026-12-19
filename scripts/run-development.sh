#!/usr/bin/env bash
set -euo pipefail

# The app owns its backend, including on the first "make dev" launch.
cd "$(dirname "$0")/.."
exec scripts/run-macos-development.sh "$@"
