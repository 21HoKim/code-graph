#!/bin/sh
# Builds CodeGraph from this checkout and installs it in VS Code, or in another editor: ./install.sh --editor codium
# On Windows: node scripts/dev.mjs install
set -eu
exec "$(dirname "$0")/build.sh" install "$@"
