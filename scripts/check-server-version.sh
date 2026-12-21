#!/usr/bin/env bash
# Checks or raises the minimum version of `security-review-ci` that the extensions require.
#
#   scripts/check-server-version.sh                both extensions require the same version
#   scripts/check-server-version.sh --published    ... and that version is published on PyPI
#   scripts/check-server-version.sh --set X.Y.Z    raises it in both extensions, after checking
#                                                  that X.Y.Z is newer and published on PyPI
#
# The LSP server lives in the security-review repository and reaches users through PyPI: an
# extension must never be published while it requires a server version that is not released.
set -euo pipefail
cd "$(dirname "$0")/.."

VSCODE_FILE=vscode/src/core.ts
INTELLIJ_FILE=intellij/src/main/kotlin/io/github/cyrius/securityreview/Logic.kt
VSCODE_RE='^export const MIN_SERVER_VERSION = "\([^"]*\)";$'
INTELLIJ_RE='^const val MIN_SERVER_VERSION = "\([^"]*\)"$'

# Prints the version required by both extensions, or fails when they differ
current() {
  local vscode intellij
  vscode=$(sed -n "s/${VSCODE_RE}/\1/p" "$VSCODE_FILE")
  intellij=$(sed -n "s/${INTELLIJ_RE}/\1/p" "$INTELLIJ_FILE")
  if [ -z "$vscode" ] || [ -z "$intellij" ]; then
    echo "::error::MIN_SERVER_VERSION not found (vscode: '${vscode}', intellij: '${intellij}')" >&2
    return 1
  fi
  if [ "$vscode" != "$intellij" ]; then
    echo "::error::MIN_SERVER_VERSION differs: vscode ${vscode}, intellij ${intellij}" >&2
    return 1
  fi
  echo "$vscode"
}

published() {
  local status
  if ! status=$(curl --silent --show-error --location \
    --retry 3 --retry-all-errors --connect-timeout 10 --max-time 30 \
    -o /dev/null -w '%{http_code}' \
    "https://pypi.org/pypi/security-review-ci/$1/json"); then
    echo "::error::Could not verify security-review-ci $1 on PyPI; check network availability and retry" >&2
    return 1
  fi
  if [ "$status" = "404" ]; then
    echo "::error::security-review-ci $1 is not published on PyPI (HTTP 404): release the server first" >&2
    return 1
  fi
  if [ "$status" != "200" ]; then
    echo "::error::PyPI could not verify security-review-ci $1 (HTTP ${status}); retry later" >&2
    return 1
  fi
  echo "security-review-ci $1 is published on PyPI"
}

case "${1:-}" in
  "")
    echo "Minimum server version: $(current)"
    ;;
  --published)
    version=$(current)
    echo "Minimum server version: ${version}"
    published "$version"
    ;;
  --set)
    if [ "$#" -ne 2 ]; then
      echo "::error::Usage: $0 --set X.Y.Z" >&2
      exit 2
    fi
    new="$2"
    if ! [[ "$new" =~ ^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ ]]; then
      echo "::error::Invalid version '${new}': expected a numeric X.Y.Z version without leading zeroes" >&2
      exit 2
    fi
    old=$(current)
    if [ "$new" = "$old" ] || [ "$(printf '%s\n%s\n' "$old" "$new" | sort -V | tail -n1)" != "$new" ]; then
      echo "::error::${new} is not newer than the current minimum version ${old}" >&2
      exit 1
    fi
    published "$new"
    sed -i "s/${VSCODE_RE}/export const MIN_SERVER_VERSION = \"${new}\";/" "$VSCODE_FILE"
    sed -i "s/${INTELLIJ_RE}/const val MIN_SERVER_VERSION = \"${new}\"/" "$INTELLIJ_FILE"
    [ "$(current)" = "$new" ] || { echo "::error::Update failed" >&2; exit 1; }
    echo "Minimum server version raised: ${old} -> ${new}"
    ;;
  *)
    echo "Usage: $0 [--published | --set X.Y.Z]" >&2
    exit 2
    ;;
esac
