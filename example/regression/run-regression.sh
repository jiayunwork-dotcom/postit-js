#!/usr/bin/env bash
#
# Terminal regression for the postit-js example source-map / Sentry workflow.
#
# Runs the self-contained Node orchestrator (which boots a local mock Sentry,
# drives the production/dev builds and a headless browser). All artefacts go
# into example/regression/.work/ (git-ignored).
#
# Environment (optional):
#   REGRESSION_CHROME_BIN   path to a Chromium/Chrome binary
#   REGRESSION_DEV_PORT     dev server port (default 3000, the original `serve`
#                           address)
#   REGRESSION_SOURCE_VERSION  shared release id for the two builds
#
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"

cd "${REPO_ROOT}"

# Prefer the workspace-installed Node; fall back to PATH.
exec node "${SCRIPT_DIR}/run-regression.js" "$@"
