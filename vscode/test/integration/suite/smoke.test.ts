import * as assert from "node:assert/strict";
import * as vscode from "vscode";

describe("Security Review extension", () => {
  it("activates and registers its commands", async () => {
    const extension = vscode.extensions.getExtension("cyr-ius.security-review");
    assert.ok(extension);
    await extension.activate();
    const commands = await vscode.commands.getCommands(true);
    for (const id of [
      "securityReview.setToken",
      "securityReview.restartServer",
      "securityReview.refresh",
      "securityReview.scanFile",
      "securityReview.reviewFile",
      "securityReview.reviewChanges",
      "securityReview.reviewDependencies",
      "securityReview.reviewCodebase",
      "securityReview.menu",
      "securityReview.openListedFinding",
      "securityReview.showFindingDetails",
      "securityReview.fixFinding",
      "securityReview.showReport",
    ]) {
      assert.ok(commands.includes(id), id);
    }
  });

  it("shows the generated Markdown in a read-only document, never one to save", async () => {
    const shown = () =>
      vscode.workspace.textDocuments.find((d) => d.uri.scheme === "security-review");
    for (const title of ["First finding", "Second finding"]) {
      await vscode.commands.executeCommand("securityReview.showFindingDetails", {
        id: 1,
        title,
        severity: "high",
      });
      for (let i = 0; i < 50 && !shown()?.getText().includes(title); i++) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      assert.ok(shown()?.getText().includes(title), title);
    }
    assert.equal(shown()?.languageId, "markdown");
    assert.ok(!vscode.workspace.textDocuments.some((d) => d.isUntitled || d.isDirty));
  });
});
