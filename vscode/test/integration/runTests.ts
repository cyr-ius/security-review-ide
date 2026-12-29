// Not run by default: needs a display. `npm run test:integration`.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { runTests } from "@vscode/test-electron";

const root = path.resolve(__dirname, "../../..");

/** A window with several folders and a fake language server. */
async function testFolders(): Promise<void> {
  const parent = mkdtempSync(path.join(tmpdir(), "secreview-folders-"));
  try {
    const folders = ["api", "api/vendored", "api/plain", "web"];
    for (const folder of folders) {
      mkdirSync(path.join(parent, folder), { recursive: true });
      writeFileSync(path.join(parent, folder, "a.txt"), "text\n");
      if (folder !== "api/plain") {
        execFileSync("git", ["init", "-q", path.join(parent, folder)]);
      }
    }
    mkdirSync(path.join(parent, "web/.vscode"));
    writeFileSync(
      path.join(parent, "web/.vscode/settings.json"),
      JSON.stringify({ "securityReview.project": "web-project" }),
    );
    const workspace = path.join(parent, "test.code-workspace");
    writeFileSync(workspace, JSON.stringify({ folders: folders.map((p) => ({ path: p })) }));
    await runTests({
      extensionDevelopmentPath: root,
      extensionTestsPath: path.resolve(__dirname, "suite/index"),
      extensionTestsEnv: {
        SECREVIEW_FAKE_LOG: path.join(parent, "server.log"),
        SECREVIEW_FAKE_SERVER: path.join(root, "test/integration/server/fake-lsp.js"),
      },
      launchArgs: [
        workspace,
        "--disable-workspace-trust",
        // Settings of its own: the other window writes in the default ones
        `--user-data-dir=${path.join(parent, "user")}`,
      ],
    });
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  // The review of the commits needs a repository and a (fake) Claude Code extension
  const repository = mkdtempSync(path.join(tmpdir(), "secreview-repo-"));
  try {
    execFileSync("git", ["init", "-q", repository]);
    await runTests({
      extensionDevelopmentPath: [root, path.join(root, "test/integration/claude-code")],
      extensionTestsPath: path.resolve(__dirname, "suite/index"),
      launchArgs: [repository, "--disable-workspace-trust"],
    });
  } finally {
    rmSync(repository, { recursive: true, force: true });
  }
  await testFolders();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
