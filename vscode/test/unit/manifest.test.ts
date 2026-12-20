import * as assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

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
  it("is empty by default, meaning no fallback", () => {
    const setting = manifest.contributes.configuration.properties["securityReview.fallbackBranch"];
    assert.equal(setting.default, "");
    assert.match(setting.markdownDescription, /Empty: no fallback\./);
  });
});
