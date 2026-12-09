#!/bin/sh
set -eu
if ! command -v node >/dev/null 2>&1; then
  echo 'Install Node.js 20+ (with npm), then run ./install.sh again.' >&2
  exit 1
fi
exec node "$(dirname "$0")/install.js" "$@"
