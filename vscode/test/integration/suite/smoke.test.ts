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
      "securityReview.refresh",
      "securityReview.scanFile",
    ]) {
      assert.ok(commands.includes(id), id);
    }
  });
});
