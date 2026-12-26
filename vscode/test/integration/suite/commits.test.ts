import * as assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as path from "node:path";
import * as vscode from "vscode";

/** What the fake Claude Code extension (`test/integration/claude-code`) received. */
interface Received {
  prompts: string[];
  uris: string[];
  fail: boolean;
}

describe("Review of the commits", function () {
  this.timeout(60000);
  const root = vscode.workspace.workspaceFolders![0].uri.fsPath;
  let claude: Received;

  function commit(message: string): string {
    const identity = ["-c", "user.name=Dev", "-c", "user.email=dev@example.com"];
    const options = ["-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", message];
    execFileSync("git", ["-C", root, ...identity, ...options]);
    return execFileSync("git", ["-C", root, "rev-parse", "HEAD"]).toString().trim();
  }

  async function until(done: () => boolean | Promise<boolean>): Promise<void> {
    for (let i = 0; i < 200 && !(await done()); i++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  before(async () => {
    await vscode.extensions.getExtension("cyr-ius.security-review")!.activate();
    claude = await vscode.extensions.getExtension<Received>("anthropic.claude-code")!.activate();
    const cfg = vscode.workspace.getConfiguration("securityReview");
    await cfg.update("reviewOnCommit", "auto", vscode.ConfigurationTarget.Global);
    await cfg.update("reviewAgent", "claude-code", vscode.ConfigurationTarget.Global);
  });

  it("opens Claude Code once for close commits, with a command and not a URI", async () => {
    const shas = [commit("first"), commit("second")];
    commit("third\n\nCo-Authored-By: Claude <noreply@anthropic.com>");
    await until(() => claude.prompts.length > 0);
    assert.equal(claude.prompts.length, 1);
    assert.ok(claude.prompts[0].includes(`git show ${shas.join(" ")}\``), claude.prompts[0]);
    assert.ok(claude.prompts[0].includes(`repository \`${path.basename(root)}\``));
    assert.deepEqual(claude.uris, []);
  });

  it("hands the review of the changes before the push to Claude Code, in this window", async () => {
    const before = claude.prompts.length;
    await vscode.commands.executeCommand("securityReview.reviewChanges");
    assert.equal(claude.prompts.length, before + 1);
    assert.ok(claude.prompts[before].includes(`before the push of the repository \`${path.basename(root)}\``));
    assert.deepEqual(claude.uris, []);
  });

  it("copies the request when Claude Code refuses it, without opening a URI", async () => {
    claude.fail = true;
    const sha = commit("fourth");
    await until(async () => (await vscode.env.clipboard.readText()).includes(sha));
    assert.ok((await vscode.env.clipboard.readText()).includes(`git show ${sha}\``));
    assert.deepEqual(claude.uris, []);
  });
});
