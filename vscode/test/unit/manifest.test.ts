import * as assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { DEPENDENCY_FILES } from "../../src/core";

const root = resolve(__dirname, "../../..");
const manifest = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8"));

describe("marketplace icon", () => {
  it("is a PNG of at least 128x128 pixels", () => {
    const png = readFileSync(resolve(root, manifest.icon));
    assert.equal(png.subarray(1, 4).toString("latin1"), "PNG");
    assert.ok(png.readUInt32BE(16) >= 128 && png.readUInt32BE(20) >= 128);
  });
  it("is kept in the package by .vscodeignore", () => {
    const ignore = readFileSync(resolve(root, ".vscodeignore"), "utf8").split(/\r?\n/);
    assert.ok(ignore.includes(`!${manifest.icon}`));
  });
});

describe("fallbackBranch setting", () => {
  it("supports an ordered comma-separated list and is empty by default", () => {
    const setting = manifest.contributes.configuration.properties["securityReview.fallbackBranch"];
    assert.equal(setting.default, "");
    assert.match(setting.markdownDescription, /Base branches to inherit findings from, comma separated/);
    assert.match(setting.markdownDescription, /empty: detected from the git history\./);
  });
});

describe("review commands", () => {
  it("are declared and offered on dependency files only for the dependency review", () => {
    const commands = manifest.contributes.commands.map((c: { command: string }) => c.command);
    for (const id of [
      "securityReview.reviewFile",
      "securityReview.reviewChanges",
      "securityReview.reviewDependencies",
      "securityReview.reviewCodebase",
      "securityReview.menu",
    ]) {
      assert.ok(commands.includes(id), id);
    }
    const entry = manifest.contributes.menus["explorer/context"].find(
      (m: { command: string }) => m.command === "securityReview.reviewDependencies",
    );
    const source = /resourceFilename =~ \/(.+)\/$/.exec(entry.when)?.[1];
    assert.ok(source);
    const regex = new RegExp(source);
    for (const name of DEPENDENCY_FILES) {
      assert.ok(regex.test(name), name);
    }
    assert.ok(!regex.test("package.py") && !regex.test("xpackage.json"));
  });
});

describe("reviewOnCommit setting", () => {
  it("is off by default and deprecated in favor of the review before the push", () => {
    const setting = manifest.contributes.configuration.properties["securityReview.reviewOnCommit"];
    assert.equal(setting.default, "off");
    const command = manifest.contributes.commands.find(
      (c: { command: string }) => c.command === "securityReview.reviewChanges",
    );
    assert.ok(setting.markdownDeprecationMessage.includes(command.title));
  });
});

describe("findings view", () => {
  it("is in the explorer, hidden until the server answers secreview/findings", () => {
    const [view] = manifest.contributes.views.explorer;
    assert.equal(view.id, "securityReview.findings");
    assert.equal(view.when, "securityReview.findingsView");
    const title = manifest.contributes.menus["view/title"].map((m: { command: string }) => m.command);
    assert.deepEqual(title, [
      "securityReview.refresh",
      "securityReview.reviewDependencies",
      "securityReview.showReport",
    ]);
  });
});

describe("findings report", () => {
  it("is a command with an icon, in the title bar of the view and in the palette", () => {
    const command = manifest.contributes.commands.find(
      (c: { command: string }) => c.command === "securityReview.showReport",
    );
    assert.ok(command);
    assert.match(command.icon, /^\$\(.+\)$/);
    const hidden = manifest.contributes.menus.commandPalette.map((m: { command: string }) => m.command);
    assert.ok(!hidden.includes("securityReview.showReport"));
  });
});

describe("finding actions of the view", () => {
  it("offer details and the fix by the agent on a finding only", () => {
    const items = manifest.contributes.menus["view/item/context"];
    for (const id of ["securityReview.showFindingDetails", "securityReview.fixFinding"]) {
      const entries = items.filter((m: { command: string }) => m.command === id);
      assert.ok(entries.length >= 1, id);
      for (const entry of entries) {
        assert.ok(entry.when.includes("viewItem == finding"), id);
      }
    }
  });
});

describe("settings that start a process or receive the token", () => {
  it("have the scope that keeps the settings of an opened repository out", () => {
    const properties = manifest.contributes.configuration.properties;
    assert.equal(properties["securityReview.serverPath"].scope, "machine");
    // Not "machine": a remote window would ignore the local user settings. The extension ignores
    // their workspace values itself (userSetting).
    for (const id of ["securityReview.controllerUrl", "securityReview.mcpUrl"]) {
      assert.equal(properties[id].scope, "window", id);
    }
  });
});
