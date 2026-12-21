#!/usr/bin/env bash
set -euo pipefail

ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
mkdir -p "$TMP/bin"
export GH_LOG="$TMP/gh.log" GH_MODE=empty
: > "$GH_LOG"

cat > "$TMP/bin/gh" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$GH_LOG"
case "$1 $2" in
  "pr list")
    case "$GH_MODE" in
      empty) printf '' ;;
      open) printf '%s' '{"number":12,"url":"https://github.com/acme/repo/pull/12","state":"OPEN","merged":false,"baseRefName":"main"}' ;;
      closed) printf '%s' '{"number":13,"url":"https://github.com/acme/repo/pull/13","state":"CLOSED","merged":false,"baseRefName":"main"}' ;;
      merged) printf '%s' '{"number":14,"url":"https://github.com/acme/repo/pull/14","state":"CLOSED","merged":true,"baseRefName":"main"}' ;;
      wrong-base) printf '%s' '{"number":15,"url":"https://github.com/acme/repo/pull/15","state":"OPEN","merged":false,"baseRefName":"release"}' ;;
    esac ;;
  "pr reopen") exit 0 ;;
  "pr create") printf '%s' 'https://github.com/acme/repo/pull/16' ;;
  "pr view") printf '%s' '16' ;;
  "workflow run") exit 0 ;;
  "run list")
    if [ "$GH_MODE" = "no-run" ]; then printf '[]'; else printf '%s' '[{"databaseId":12345,"createdAt":"2099-01-01T00:00:00Z"}]'; fi ;;
  "run watch") [ "${GH_WATCH_FAIL:-0}" = "0" ] ;;
  *) exit 90 ;;
esac
EOF
cat > "$TMP/bin/timeout" <<'EOF'
#!/usr/bin/env bash
shift
exec "$@"
EOF
cat > "$TMP/bin/sleep" <<'EOF'
#!/usr/bin/env bash
exit 0
EOF
chmod +x "$TMP/bin/"*
cat > "$TMP/bin/git" <<'EOF'
#!/usr/bin/env bash
if [ "$1" = "diff" ] && [ "$2" = "--name-only" ]; then
  printf '%s\\n' "$GIT_CHANGED_FILES"
  exit 0
fi
if [ "$1" = "diff" ] && [ "$2" = "--quiet" ]; then
  exit "${GIT_DIFF_EXIT:-0}"
fi
exit 90
EOF
export PATH="$TMP/bin:$PATH"
source "$ROOT/scripts/server-version-workflow.sh"

fail() { echo "FAIL: $*" >&2; exit 1; }

EXPECTED_FILES=result=$(require_version_pr server-version/14.5.1 14.5.1 acme/repo)
grep -Fq 'number=12' <<<"$result" || fail "open PR not reused"
! grep -Fq 'pr reopen' "$GH_LOG" || fail "open PR unexpectedly reopened"

GH_MODE=closed
result=$(require_version_pr server-version/14.5.1 14.5.1 acme/repo)
grep -Fq 'number=13' <<<"$result" || fail "closed PR not reused"
grep -Fq 'pr reopen 13' "$GH_LOG" || fail "closed PR not reopened"

GH_MODE=merged
if require_version_pr server-version/14.5.1 14.5.1 acme/repo 2>"$TMP/error"; then fail "merged PR accepted"; fi
grep -Fq 'already merged' "$TMP/error" || fail "missing merged PR error"

GH_MODE=wrong-base
if require_version_pr server-version/14.5.1 14.5.1 acme/repo 2>"$TMP/error"; then fail "wrong base accepted"; fi
grep -Fq 'instead of main' "$TMP/error" || fail "missing wrong base error"

GH_MODE=empty
result=$(require_version_pr server-version/14.5.1 14.5.1 acme/repo)
grep -Fq 'number=16' <<<"$result" || fail "new PR not created"
grep -Fq 'security-review-ci 14.5.1' "$GH_LOG" || fail "new PR title missing"

GH_MODE=run
wait_for_version_pr_ci server-version/14.5.1 acme/repo 16
grep -Fq 'run watch 12345' "$GH_LOG" || fail "CI run not watched"

GH_MODE=run
GH_WATCH_FAIL=1
if wait_for_version_pr_ci server-version/14.5.1 acme/repo 16 >/dev/null 2>&1; then fail "failed CI accepted"; fi
unset GH_WATCH_FAIL

GH_MODE=no-run
if wait_for_version_pr_ci server-version/14.5.1 acme/repo 16 >/dev/null 2>"$TMP/error"; then fail "missing CI run accepted"; fi
grep -Fq 'could not be found' "$TMP/error" || fail "missing CI run error"

echo "server-version-workflow tests passed"
intellij/src/main/kotlin/io/github/cyrius/securityreview/Logic.kt\\nvscode/src/core.ts'
GIT_CHANGED_FILES="$EXPECTED_FILES" GIT_DIFF_EXIT=0
export GIT_CHANGED_FILES GIT_DIFF_EXIT
validate_existing_version_branch refs/remotes/origin/server-version/14.5.1

GIT_CHANGED_FILES=result=$(require_version_pr server-version/14.5.1 14.5.1 acme/repo)
grep -Fq 'number=12' <<<"$result" || fail "open PR not reused"
! grep -Fq 'pr reopen' "$GH_LOG" || fail "open PR unexpectedly reopened"

GH_MODE=closed
result=$(require_version_pr server-version/14.5.1 14.5.1 acme/repo)
grep -Fq 'number=13' <<<"$result" || fail "closed PR not reused"
grep -Fq 'pr reopen 13' "$GH_LOG" || fail "closed PR not reopened"

GH_MODE=merged
if require_version_pr server-version/14.5.1 14.5.1 acme/repo 2>"$TMP/error"; then fail "merged PR accepted"; fi
grep -Fq 'already merged' "$TMP/error" || fail "missing merged PR error"

GH_MODE=wrong-base
if require_version_pr server-version/14.5.1 14.5.1 acme/repo 2>"$TMP/error"; then fail "wrong base accepted"; fi
grep -Fq 'instead of main' "$TMP/error" || fail "missing wrong base error"

GH_MODE=empty
result=$(require_version_pr server-version/14.5.1 14.5.1 acme/repo)
grep -Fq 'number=16' <<<"$result" || fail "new PR not created"
grep -Fq 'security-review-ci 14.5.1' "$GH_LOG" || fail "new PR title missing"

GH_MODE=run
wait_for_version_pr_ci server-version/14.5.1 acme/repo 16
grep -Fq 'run watch 12345' "$GH_LOG" || fail "CI run not watched"

GH_MODE=run
GH_WATCH_FAIL=1
if wait_for_version_pr_ci server-version/14.5.1 acme/repo 16 >/dev/null 2>&1; then fail "failed CI accepted"; fi
unset GH_WATCH_FAIL

GH_MODE=no-run
if wait_for_version_pr_ci server-version/14.5.1 acme/repo 16 >/dev/null 2>"$TMP/error"; then fail "missing CI run accepted"; fi
grep -Fq 'could not be found' "$TMP/error" || fail "missing CI run error"

echo "server-version-workflow tests passed"
README.md\\n'${EXPECTED_FILES}
export GIT_CHANGED_FILES
if validate_existing_version_branch refs/remotes/origin/server-version/14.5.1 2>"$TMP/error"; then fail "branch with unrelated files accepted"; fi
grep -Fq 'beyond the expected version files' "$TMP/error" || fail "missing unrelated branch error"

GIT_CHANGED_FILES="$EXPECTED_FILES" GIT_DIFF_EXIT=1
export GIT_CHANGED_FILES GIT_DIFF_EXIT
if validate_existing_version_branch refs/remotes/origin/server-version/14.5.1 2>"$TMP/error"; then fail "divergent version branch accepted"; fi
grep -Fq 'different version values' "$TMP/error" || fail "missing divergent branch error"

GIT_DIFF_EXIT=0
export GIT_DIFF_EXIT

GH_MODE=open
result=$(require_version_pr server-version/14.5.1 14.5.1 acme/repo)
grep -Fq 'number=12' <<<"$result" || fail "open PR not reused"
! grep -Fq 'pr reopen' "$GH_LOG" || fail "open PR unexpectedly reopened"

GH_MODE=closed
result=$(require_version_pr server-version/14.5.1 14.5.1 acme/repo)
grep -Fq 'number=13' <<<"$result" || fail "closed PR not reused"
grep -Fq 'pr reopen 13' "$GH_LOG" || fail "closed PR not reopened"

GH_MODE=merged
if require_version_pr server-version/14.5.1 14.5.1 acme/repo 2>"$TMP/error"; then fail "merged PR accepted"; fi
grep -Fq 'already merged' "$TMP/error" || fail "missing merged PR error"

GH_MODE=wrong-base
if require_version_pr server-version/14.5.1 14.5.1 acme/repo 2>"$TMP/error"; then fail "wrong base accepted"; fi
grep -Fq 'instead of main' "$TMP/error" || fail "missing wrong base error"

GH_MODE=empty
result=$(require_version_pr server-version/14.5.1 14.5.1 acme/repo)
grep -Fq 'number=16' <<<"$result" || fail "new PR not created"
grep -Fq 'security-review-ci 14.5.1' "$GH_LOG" || fail "new PR title missing"

GH_MODE=run
wait_for_version_pr_ci server-version/14.5.1 acme/repo 16
grep -Fq 'run watch 12345' "$GH_LOG" || fail "CI run not watched"

GH_MODE=run
GH_WATCH_FAIL=1
if wait_for_version_pr_ci server-version/14.5.1 acme/repo 16 >/dev/null 2>&1; then fail "failed CI accepted"; fi
unset GH_WATCH_FAIL

GH_MODE=no-run
if wait_for_version_pr_ci server-version/14.5.1 acme/repo 16 >/dev/null 2>"$TMP/error"; then fail "missing CI run accepted"; fi
grep -Fq 'could not be found' "$TMP/error" || fail "missing CI run error"

echo "server-version-workflow tests passed"
