import * as assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";

interface Logged {
  root: string;
  method: string;
  uri?: string;
  command?: string;
  project?: string;
  folders?: number;
}

/** Window of `runTests.ts` with `api`, `api/vendored` (a repository), `api/plain` and `web`. */
describe("Window with several folders", function () {
  this.timeout(60000);
  const log = process.env.SECREVIEW_FAKE_LOG!;
  const received = (method: string): Logged[] =>
    (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean) : [])
      .map((line) => JSON.parse(line) as Logged)
      .filter((message) => message.method === method);
  const folder = (name: string) =>
    vscode.workspace.workspaceFolders!.find(({ uri }) => path.basename(uri.fsPath) === name)!;

  async function until(done: () => boolean): Promise<void> {
    for (let i = 0; i < 200 && !done(); i++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.ok(done(), done.toString());
  }

  before(async () => {
    await vscode.extensions.getExtension("cyr-ius.security-review")!.activate();
    const cfg = vscode.workspace.getConfiguration("securityReview");
    const server = process.env.SECREVIEW_FAKE_SERVER;
    await cfg.update("serverPath", server, vscode.ConfigurationTarget.Global);
    await cfg.update("controllerUrl", "http://localhost:1", vscode.ConfigurationTarget.Global);
    await until(() => received("secreview/findings").length >= 3);
  });

  it("starts one server per repository, each with its own root and settings", () => {
    const started = received("initialize");
    assert.deepEqual(started.map(({ root }) => root).sort(), ["api", "vendored", "web"]);
    assert.ok(started.every(({ folders }) => folders === 1));
    assert.equal(started.find(({ root }) => root === "web")?.project, "web-project");
    assert.equal(started.find(({ root }) => root === "api")?.project, undefined);
  });

  it("sends a document only to the server of its folder", async () => {
    const owners = { api: "api", vendored: "vendored", plain: "api", web: "web" };
    for (const [name, owner] of Object.entries(owners)) {
      const uri = vscode.Uri.joinPath(folder(name).uri, "a.txt");
      await vscode.window.showTextDocument(uri);
      await until(() => vscode.languages.getDiagnostics(uri).length > 0);
      assert.deepEqual(
        vscode.languages.getDiagnostics(uri).map(({ message }) => message),
        [owner],
      );
      const opened = received("textDocument/didOpen").filter((m) => m.uri?.endsWith(uri.path));
      assert.deepEqual(opened.map(({ root }) => root), [owner]);
    }
  });

  it("runs a refresh on every server, and the page of a finding on one", async () => {
    await vscode.commands.executeCommand("securityReview.refresh");
    await vscode.commands.executeCommand("secreview.openFinding", 1);
    const commands = received("workspace/executeCommand");
    const refreshed = commands.filter(({ command }) => command === "secreview.refresh");
    assert.deepEqual(refreshed.map(({ root }) => root).sort(), ["api", "vendored", "web"]);
    assert.equal(commands.filter(({ command }) => command === "secreview.openFinding").length, 1);
  });

  it("restarts only the folder whose setting changed, and all of them on demand", async () => {
    await vscode.workspace
      .getConfiguration("securityReview", folder("web").uri)
      .update("project", "other", vscode.ConfigurationTarget.WorkspaceFolder);
    await until(() => received("initialize").length >= 4);
    assert.equal(received("initialize")[3].project, "other");
    await vscode.commands.executeCommand("securityReview.restartServer");
    assert.deepEqual(
      received("initialize").slice(4).map(({ root }) => root).sort(),
      ["api", "vendored", "web"],
    );
  });
});
