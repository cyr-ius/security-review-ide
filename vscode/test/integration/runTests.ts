// Not run by default: needs a display. `npm run test:integration`.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { runTests } from "@vscode/test-electron";

async function main(): Promise<void> {
  const root = path.resolve(__dirname, "../../..");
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
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
