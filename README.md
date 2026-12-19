# Security Review for VS Code and IntelliJ

Editor extensions for [Security Review](https://github.com/cyr-ius/security-review), the MCP
server for AI-assisted security code review: the open findings of your branch in the editor,
scan on save and detection of hidden text aimed at AI assistants.

Both extensions are thin wrappers around the LSP server `security-review-ci lsp`, published on
PyPI by the main repository.

| Directory | Extension | Marketplace |
|---|---|---|
| [`vscode/`](vscode/) | VS Code extension (TypeScript) | VS Code Marketplace |
| [`intellij/`](intellij/) | IntelliJ plugin (Kotlin, requires LSP4IJ) | JetBrains Marketplace |

**User documentation:** https://cyr-ius.github.io/security-review/getting-started/ide/

## Development

```bash
(cd vscode && npm ci && npm run lint && npm test && npm run build)
(cd intellij && ./gradlew build buildPlugin verifyPlugin)
scripts/check-server-version.sh
```

Every change goes through a pull request to `main`, the only branch. Use Conventional Commits
with the extension as scope (`feat(vscode):`, `fix(intellij):`): they decide the next version.
Rules for contributors and AI agents: [AGENTS.md](AGENTS.md).

## Versions and compatibility

The versions of this repository and of the server are **independent**: Release Please computes
each one from its own commits, so an extension fix never releases the server, and a server
release never forces an extension release.

The only link is the minimum version of `security-review-ci` that the extensions accept,
`MIN_SERVER_VERSION` (in `vscode/src/core.ts` and `intellij/.../Logic.kt`, always equal). At
startup, an extension reads the server version and offers the update when it is older.

| Check | Where |
|---|---|
| Both extensions require the same version | CI (`server-version` job) |
| The required version is published on PyPI | Before any publication (`publish.yml`) |

### Requiring a newer server

Raise `MIN_SERVER_VERSION` only when the extensions need a server change, not at every server
release:

1. Release the server change in [cyr-ius/security-review](https://github.com/cyr-ius/security-review)
   and wait until it is on PyPI.
2. Run the **Require server version** workflow (**Actions** tab) with that version (`X.Y.Z`).
   It refuses a version that is not newer or not on PyPI, raises the constant in both
   extensions and opens the pull request `feat: require security-review-ci X.Y.Z`, with its CI.
   Locally: `scripts/check-server-version.sh --set X.Y.Z`.
3. Adapt the extensions in that branch if needed, merge, and document the change in the
   [user documentation](https://cyr-ius.github.io/security-review/getting-started/ide/).

## Releases

1. Release Please keeps a single release pull request open on `main`, for the extensions that
   changed since their last release: each keeps its own version and changelog.
2. Merging it creates one tag per released extension (`security-review-vscode-vX.Y.Z`,
   `security-review-intellij-vX.Y.Z`) and its draft GitHub release, then runs `publish.yml`
   for each.
3. `publish.yml` checks that the tag matches the version and that the minimum server version is
   on PyPI, publishes to the marketplace (approval of the `ide-marketplace` environment), then
   attaches the package to the release and publishes it.

A marketplace publication cannot be undone: tags and release pull requests are only handled by
a person.

## Repository setup

- **Branch protection of `main`**: pull request required, with the status checks `vscode`,
  `intellij` and `server-version`.
- **Settings → Actions → General**: allow GitHub Actions to create pull requests (Release Please
  and **Require server version**).
- **Environment `ide-marketplace`**: required reviewers, deployments limited to the
  `security-review-vscode-v*` and `security-review-intellij-v*` tags, secret
  `JETBRAINS_MARKETPLACE_TOKEN`.
- **VS Code Marketplace**: the Trusted Publishing policy of the `cyr-ius` publisher names this
  repository, the `publish.yml` workflow and the `ide-marketplace` environment (no secret).

## License

Apache-2.0
