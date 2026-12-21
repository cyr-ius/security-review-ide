#!/usr/bin/env bash
set -euo pipefail

ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT

mkdir -p "$TMP/repo/scripts" "$TMP/repo/vscode/src" "$TMP/repo/intellij/src/main/kotlin/io/github/cyrius/securityreview" "$TMP/bin"
cp "$ROOT/scripts/check-server-version.sh" "$TMP/repo/scripts/"
cat > "$TMP/repo/vscode/src/core.ts" <<'EOF'
export const MIN_SERVER_VERSION = "14.5.0";
EOF
cat > "$TMP/repo/intellij/src/main/kotlin/io/github/cyrius/securityreview/Logic.kt" <<'EOF'
const val MIN_SERVER_VERSION = "14.5.0"
EOF

cat > "$TMP/bin/curl" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$CURL_LOG"
if [ "${CURL_FAIL:-0}" = "1" ]; then
  exit 7
fi
printf '%s' "${CURL_STATUS:-200}"
EOF
chmod +x "$TMP/bin/curl"
export PATH="$TMP/bin:$PATH"
export CURL_LOG="$TMP/curl.log"

fail() {
  echo "FAIL: $*" >&2
  exit 1
}

run_expect_failure() {
  local expected="$1"
  shift
  if "$@" >"$TMP/stdout" 2>"$TMP/stderr"; then
    fail "command unexpectedly succeeded: $*"
  fi
  grep -Fq "$expected" "$TMP/stderr" || fail "missing error: $expected"
}

SCRIPT="$TMP/repo/scripts/check-server-version.sh"

[ "$("$SCRIPT")" = "Minimum server version: 14.5.0" ] || fail "current version"
run_expect_failure "Usage:" "$SCRIPT" --set
run_expect_failure "Usage:" "$SCRIPT" --set 15.0.0 extra
run_expect_failure "without leading zeroes" "$SCRIPT" --set 015.0.0
run_expect_failure "without leading zeroes" "$SCRIPT" --set 15.00.0
run_expect_failure "not newer" "$SCRIPT" --set 14.5.0
run_expect_failure "not newer" "$SCRIPT" --set 14.4.99

CURL_STATUS=404 "$SCRIPT" --published >/dev/null 2>"$TMP/stderr" && fail "unpublished version accepted"
grep -Fq "not published on PyPI (HTTP 404)" "$TMP/stderr" || fail "missing unpublished error"

CURL_STATUS=503 "$SCRIPT" --published >/dev/null 2>"$TMP/stderr" && fail "PyPI server error accepted"
grep -Fq "PyPI could not verify" "$TMP/stderr" || fail "missing PyPI HTTP error"
! grep -Fq "not published" "$TMP/stderr" || fail "HTTP 503 misreported as unpublished"

CURL_FAIL=1 "$SCRIPT" --published >/dev/null 2>"$TMP/stderr" && fail "network failure accepted"
grep -Fq "Could not verify" "$TMP/stderr" || fail "missing network error"
grep -Fq -- "--retry 3 --retry-all-errors" "$CURL_LOG" || fail "curl retry options missing"

CURL_STATUS=200 "$SCRIPT" --set 14.5.1 >"$TMP/stdout"
grep -Fq "Minimum server version raised: 14.5.0 -> 14.5.1" "$TMP/stdout" || fail "version update"
grep -Fq 'MIN_SERVER_VERSION = "14.5.1"' "$TMP/repo/vscode/src/core.ts" || fail "VS Code version not updated"
grep -Fq 'MIN_SERVER_VERSION = "14.5.1"' "$TMP/repo/intellij/src/main/kotlin/io/github/cyrius/securityreview/Logic.kt" || fail "IntelliJ version not updated"

echo "check-server-version tests passed"
