import * as assert from "node:assert/strict";
import { resolve } from "node:path";

import { folderStatusText, owningRoot, servedRoots } from "../../src/folders";

const at = (path: string) => resolve("/work", path);

describe("folders of the window", () => {
  it("get one server each, but a plain subfolder shares the one of its parent", () => {
    const roots = [at("api"), at("api/web"), at("api/vendored"), at("api-docs")];
    const repositories = new Set([at("api"), at("api/vendored")]);
    assert.deepEqual(
      servedRoots(roots, (root) => repositories.has(root)),
      [at("api"), at("api/vendored"), at("api-docs")],
    );
  });
  it("own their files: the innermost folder wins, whatever the order", () => {
    for (const roots of [
      [at("api"), at("api/vendored")],
      [at("api/vendored"), at("api")],
    ]) {
      assert.equal(owningRoot(at("api/vendored/a.py"), roots), at("api/vendored"));
      assert.equal(owningRoot(at("api/a.py"), roots), at("api"));
      assert.equal(owningRoot(at("api/..hidden/a.py"), roots), at("api"));
      assert.equal(owningRoot(at("api-docs/a.md"), roots), undefined);
    }
  });
  it("are named in the status bar, without adding an icon", () => {
    assert.equal(folderStatusText("$(shield) secreview: 3", "a$(x)$&"), "$(shield) secreview [a(x)$&]: 3");
  });
});
