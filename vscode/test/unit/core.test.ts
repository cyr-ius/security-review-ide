import * as assert from "node:assert/strict";
import {
  MIN_SERVER_VERSION,
  compareVersions,
  formatStatus,
  isServerTooOld,
  resolveLaunch,
  validateServerUrl,
} from "../../src/core";

describe("validateServerUrl", () => {
  it("accepts https and strips the web paths", () => {
    assert.equal(validateServerUrl("https://sr.example.com/ui/"), "https://sr.example.com");
    assert.equal(
      validateServerUrl("https://sr.example.com/base/api/v1"),
      "https://sr.example.com/base",
    );
  });
  it("allows plain http only on loopback", () => {
    assert.equal(validateServerUrl("http://localhost:8000"), "http://localhost:8000");
    assert.throws(() => validateServerUrl("http://sr.example.com"));
  });
  it("rejects credentials, other schemes and garbage, without echoing the URL", () => {
    assert.throws(
      () => validateServerUrl("https://u:secret@sr.example.com"),
      (e: Error) => !e.message.includes("secret"),
    );
    assert.throws(() => validateServerUrl("ftp://sr.example.com"));
    assert.throws(() => validateServerUrl("not a url"));
  });
});

describe("resolveLaunch", () => {
  it("prefers serverPath, then the PATH, then uvx", () => {
    assert.deepEqual(resolveLaunch({ serverPath: "/opt/ci", controllerUrl: "", ciOnPath: true }), {
      command: "/opt/ci",
      args: ["lsp"],
    });
    assert.deepEqual(resolveLaunch({ serverPath: "", controllerUrl: "", ciOnPath: true }), {
      command: "security-review-ci",
      args: ["lsp"],
    });
    assert.deepEqual(resolveLaunch({ serverPath: "", controllerUrl: "", ciOnPath: false }), {
      command: "uvx",
      args: ["--from", "security-review-ci", "security-review-ci", "lsp"],
    });
  });
  it("adds --find-links with uvx when the controller URL is set", () => {
    const launch = resolveLaunch({
      serverPath: "",
      controllerUrl: "https://sr.example.com/ui",
      ciOnPath: false,
    });
    assert.deepEqual(launch.args.slice(0, 2), [
      "--find-links",
      "https://sr.example.com/api/ci-client/",
    ]);
    assert.equal(launch.args.at(-1), "lsp");
  });
});

describe("versions", () => {
  it("compares versions", () => {
    assert.ok(compareVersions("14.2.0", "14.1.0") > 0);
    assert.ok(compareVersions("14.1", "14.1.0") === 0);
    assert.ok(compareVersions("9.0.0", "14.1.0") < 0);
    assert.ok(compareVersions("v15.0.0-rc1", "14.9.9") > 0);
  });
  it("flags an old or unknown server", () => {
    assert.ok(isServerTooOld("13.0.0"));
    assert.ok(isServerTooOld(undefined));
    assert.ok(!isServerTooOld(MIN_SERVER_VERSION));
  });
  it("accepts 14.2.2, the first release with the LSP server", () => {
    assert.ok(!isServerTooOld("14.2.2"));
    assert.ok(isServerTooOld("14.2.1"));
  });
});

describe("formatStatus", () => {
  it("shows the gate and the shown branch", () => {
    const { text, tooltip } = formatStatus({
      project: "p",
      branch: "feat/x",
      shownBranch: "dev",
      findings: 12,
      gate: { passed: false, failOn: "high", blocking: 2 },
    });
    assert.ok(text.includes("secreview: 12") && text.includes("2"));
    assert.ok(tooltip.some((l) => l.includes("dev")));
  });
});
