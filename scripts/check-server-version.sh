#!/usr/bin/env bash
# Checks the minimum version of `security-review-ci` that the extensions require.
#
#   scripts/check-server-version.sh              both extensions require the same version
#   scripts/check-server-version.sh --published  ... and that version is published on PyPI
#
# The LSP server lives in the security-review repository and reaches users through PyPI: an
# extension must never be published while it requires a server version that is not released.
set -euo pipefail
cd "$(dirname "$0")/.."

vscode=$(sed -n 's/^export const MIN_SERVER_VERSION = "\([^"]*\)";$/\1/p' vscode/src/core.ts)
intellij=$(sed -n 's/^const val MIN_SERVER_VERSION = "\([^"]*\)"$/\1/p' \
  intellij/src/main/kotlin/io/github/cyrius/securityreview/Logic.kt)

if [ -z "$vscode" ] || [ -z "$intellij" ]; then
  echo "::error::MIN_SERVER_VERSION not found (vscode: '${vscode}', intellij: '${intellij}')"
  exit 1
fi
if [ "$vscode" != "$intellij" ]; then
  echo "::error::MIN_SERVER_VERSION differs: vscode ${vscode}, intellij ${intellij}"
  exit 1
fi
echo "Minimum server version: ${vscode}"

if [ "${1:-}" = "--published" ]; then
  status=$(curl -sS -o /dev/null -w '%{http_code}' \
    "https://pypi.org/pypi/security-review-ci/${vscode}/json")
  if [ "$status" != "200" ]; then
    echo "::error::security-review-ci ${vscode} is not published on PyPI (HTTP ${status}): release the server first"
    exit 1
  fi
  echo "security-review-ci ${vscode} is published on PyPI"
fi
