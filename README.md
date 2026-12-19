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
cd vscode && npm ci && npm run lint && npm test && npm run build
cd intellij && ./gradlew build buildPlugin verifyPlugin
scripts/check-server-version.sh
```

The extensions require a minimum version of `security-review-ci`. Once a server release they
need is on PyPI, run the **Require server version** workflow (Actions tab) with that version:
it opens the pull request that raises it in both extensions.

Rules for contributors and AI agents: [AGENTS.md](AGENTS.md).

## License

Apache-2.0
