#!/bin/sh
# Builds CodeGraph from this checkout into code-graph-vscode-<version>.vsix, beside this file, and says how to install it; the editor is left alone.
# install.sh comes through here too, for another step of scripts/dev.mjs. On Windows: node scripts/dev.mjs package
set -eu

if ! command -v node >/dev/null || ! command -v npm >/dev/null; then
  echo "Node.js 22 or later, with npm, is needed: https://nodejs.org" >&2
  exit 1
fi
if [ "$(node -p 'parseInt(process.versions.node)')" -lt 22 ]; then
  echo "Node.js 22 or later is needed, this is $(node --version): https://nodejs.org" >&2
  exit 1
fi

[ $# -gt 0 ] || set -- package
exec node "$(dirname "$0")/scripts/dev.mjs" "$@"
