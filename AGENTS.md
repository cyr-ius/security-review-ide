# Instructions for AI agents

This file is the **single reference** for any agent (Claude, Copilot, Codex, Cursor...) that
changes this repository. `CLAUDE.md` only points to it.

This repository holds the editor extensions of
[Security Review](https://github.com/sec-review/security-review): `vscode/` (TypeScript) and
`intellij/` (Kotlin). They are **thin wrappers**: they start `security-review-ci lsp` and show
what it returns. All logic (LSP server, `/api/v1/ide/*` routes of the Controller server, scan,
authentication) lives in the main repository: **do not reimplement it here**.

## Contract with the main repository

- The only contract is the LSP protocol of `security-review-ci lsp` and the minimum server
  version, `MIN_SERVER_VERSION`, in `vscode/src/core.ts` and
  `intellij/src/main/kotlin/io/github/cyrius/securityreview/Logic.kt`. Both values must be equal
  (`scripts/check-server-version.sh`, run by the CI).
- A change of protocol is made **first in the main repository** and released on PyPI; only then
  is `MIN_SERVER_VERSION` raised here, with the **Require server version** workflow
  (`require-server-version.yml`, run by hand with the version) or locally with
  `scripts/check-server-version.sh --set X.Y.Z`: both check that the version is newer and on
  PyPI, and the workflow opens the `feat: require security-review-ci X.Y.Z` pull request.
  `publish.yml` refuses to publish an extension that requires a version of `security-review-ci`
  that is not on PyPI.
- The versions of the two repositories are **not aligned**: Release Please computes each one
  from its own commits. Only `MIN_SERVER_VERSION` links them, and it is raised only when an
  extension needs a newer server, not at every server release.
- The user documentation stays in the main repository (`docs/getting-started/ide.md` and
  `.fr.md`): a visible change of an extension (setting, command, behavior) needs a PR there too.

## A task is done only when

1. The changed behavior is covered by a test (`vscode/test/`, `intellij/src/test/`).
2. The checks of the changed directory pass:
   - `vscode/`: `npm --prefix vscode ci && npm --prefix vscode run lint && npm --prefix vscode test && npm --prefix vscode run build`;
   - `intellij/`: `cd intellij && ./gradlew build buildPlugin verifyPlugin`;
   - `MIN_SERVER_VERSION` or `scripts/`: `scripts/check-server-version.sh`.
3. The user documentation of the main repository is updated (English and French) if the
   change is visible, or the reason it is not is stated in the PR.

## Branches and versions

- One branch, `main`, protected: every change goes through a PR. No `dev` branch.
- Conventional Commits with the extension as scope: `feat(vscode):`, `fix(intellij):`...
  A commit that touches both directories bumps both extensions.
- Release Please has one component per extension, each with its own version, changelog and
  tag, in **a single release PR** that only holds the extensions that changed (one PR each
  would conflict on the shared `.release-please-manifest.json`). Tags:
  `security-review-vscode-vX.Y.Z` and `security-review-intellij-vX.Y.Z`. The merge of the
  release PR dispatches `publish.yml` for each new tag
  (environment `ide-marketplace`), which publishes to the marketplace and then publishes the
  GitHub release.
- **An agent never creates or pushes a tag and never merges a Release Please PR without an
  explicit request**: a marketplace publication cannot be undone.
- Never change a version by hand: Release Please computes it.

## Security

- A token is never written to settings, argv or logs: VS Code `SecretStorage`, IntelliJ
  `PasswordSafe`.
- HTTPS to the Controller server, except on the loopback.
- No action of an extension changes or proposes the status of a finding.
- Workflow actions are pinned to a full commit SHA with the version in a comment
  (`@<sha> # vX.Y.Z`), except the shared workflows of `cyr-ius/.github`, always called by their
  `@v1` tag, never by a SHA; publication secrets live only in the `ide-marketplace` environment.
