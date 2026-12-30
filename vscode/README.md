# Security Review for VS Code

Shows the open findings of [Security Review](https://docs.security-review.net/)
in the editor (problems panel and underlines), scans the file on save, flags hidden text
aimed at AI assistants, and declares the Security Review MCP server to VS Code.

The extension is a thin wrapper: it starts `security-review-ci lsp` (found on the PATH,
given by `securityReview.serverPath`, or run with `uvx`).

## Setup

1. Set `securityReview.controllerUrl` (HTTPS required, except on loopback) in your **user**
   settings. In a remote window (dev container, SSH, WSL), the **Remote** settings override
   them. `controllerUrl`, `mcpUrl` and `serverPath` are ignored in the settings of a workspace:
   an opened repository cannot change them. `serverPath` is a path of the machine that runs the
   extension: in a remote window, set it in the **Remote** settings.
2. Run **Security Review: Set token** and paste your personal `ci` token. It is kept in
   VS Code's secret storage and never written to settings or logs.
3. Optionally set `securityReview.mcpUrl` to the `/mcp` URL of the MCP server.

In a window with several folders, each folder has its own project, branch and findings: set
`securityReview.project` in the settings of the folder.

Full documentation: https://docs.security-review.net/
