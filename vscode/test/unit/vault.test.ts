import assert from "node:assert/strict";
import { REFRESH_TOKEN_KEY, readSecret, storeSecret } from "../../src/vault";

describe("vault", () => {
  it("serves the current sign-in secret and nothing else", async () => {
    const values = new Map([["securityReview.ciToken", "ci"]]);
    const secrets = {
      get: async (key: string) => values.get(key),
      store: async (key: string, value: string) => void values.set(key, value),
      delete: async (key: string) => void values.delete(key),
    };
    const name = "refreshToken";
    assert.equal(await readSecret(secrets, { name }), null);
    assert.equal(await storeSecret(secrets, { name, value: "s1" }), null);
    // Another window renewed the tokens: the value of now, not the one of the start
    values.set(REFRESH_TOKEN_KEY, "s2");
    assert.equal(await readSecret(secrets, { name }), "s2");
    await assert.rejects(readSecret(secrets, { name: "ciToken" }));
    await assert.rejects(storeSecret(secrets, { name: "ciToken", value: "x" }));
    await storeSecret(secrets, { name, value: null });
    assert.equal(await readSecret(secrets, { name }), null);
    assert.equal(values.get("securityReview.ciToken"), "ci");
  });
});
