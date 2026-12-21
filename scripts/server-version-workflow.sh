#!/usr/bin/env bash
# Shared, testable helpers for the Require server version workflow.
set -euo pipefail


validate_existing_version_branch() {
  local remote_ref="$1"
  local files=(vscode/src/core.ts intellij/src/main/kotlin/io/github/cyrius/securityreview/Logic.kt)
  local changed_files expected_files

  changed_files=$(git diff --name-only "origin/main...${remote_ref}" | LC_ALL=C sort)
  expected_files=$(printf '%s\n' "${files[@]}" | LC_ALL=C sort)
  if [ "$changed_files" != "$expected_files" ]; then
    echo "::error::Branch ${remote_ref} contains changes beyond the expected version files; refusing to reuse it." >&2
    return 1
  fi

  if ! git diff --quiet "$remote_ref" -- "${files[@]}"; then
    echo "::error::Branch ${remote_ref} has different version values; refusing to overwrite it." >&2
    return 1
  fi
}

require_version_pr() {
  local branch="$1" version="$2" repository="$3"
  local pr number state merged_at base url body

  pr=$(gh pr list --repo "$repository" --head "$branch" --state all \
    --json number,url,state,mergedAt,baseRefName --jq '.[0] // empty')

  if [ -n "$pr" ]; then
    number=$(jq -r '.number' <<<"$pr")
    state=$(jq -r '.state' <<<"$pr")
    merged_at=$(jq -r '.mergedAt // empty' <<<"$pr")
    base=$(jq -r '.baseRefName' <<<"$pr")
    url=$(jq -r '.url' <<<"$pr")

    if [ "$base" != "main" ]; then
      echo "::error::Existing PR #$number targets $base instead of main; refusing to change it." >&2
      return 1
    fi
    if [ -n "$merged_at" ]; then
      echo "::error::PR #$number is already merged; no new PR will be created." >&2
      return 1
    fi
    if [ "$state" = "CLOSED" ]; then
      gh pr reopen "$number" --repo "$repository"
    fi
  else
    body=$(printf 'Raises `MIN_SERVER_VERSION` of both extensions to [security-review-ci %s](https://pypi.org/project/security-review-ci/%s/).\n\nThe version is checked against PyPI before the branch is created. Both editor extensions are updated together.\n' "$version" "$version")
    url=$(gh pr create --repo "$repository" --base main --head "$branch" \
      --title "feat: require security-review-ci $version" --body "$body")
    number=$(gh pr view "$url" --repo "$repository" --json number --jq '.number')
  fi

  printf 'number=%s\nurl=%s\n' "$number" "$url"
}

wait_for_version_pr_ci() {
  local branch="$1" repository="$2" pr_number="$3"
  local started_at run_id="" attempt

  started_at=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  gh workflow run ci.yml --repo "$repository" --ref "$branch"

  for attempt in $(seq 1 60); do
    run_id=$(gh run list --repo "$repository" --workflow ci.yml \
      --branch "$branch" --event workflow_dispatch --limit 10 \
      --json databaseId,createdAt --jq \
      "[.[] | select(.createdAt >= \"$started_at\")] | .[0].databaseId // empty")
    if [ -n "$run_id" ]; then
      break
    fi
    sleep 5
  done

  if [ -z "$run_id" ]; then
    echo "::error::CI run was dispatched but could not be found." >&2
    return 1
  fi

  echo "Waiting for CI run $run_id (PR #$pr_number)"
  timeout 30m gh run watch "$run_id" --repo "$repository" --interval 5 --exit-status
}
