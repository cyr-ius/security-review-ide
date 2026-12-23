// Requests of the language server on the sign-in secret kept by the editor. Pure: no vscode
// import, so that it is unit tested.

export const REFRESH_TOKEN_KEY = "securityReview.refreshToken";

/** The part of `vscode.SecretStorage` used here. It is shared by every VS Code window. */
export interface SecretStore {
  get(key: string): Thenable<string | undefined>;
  store(key: string, value: string): Thenable<void>;
  delete(key: string): Thenable<void>;
}

export interface SecretParams {
  name?: string;
  value?: string | null;
}

/** Only the sign-in secret is served: never the `ci` token. */
function checkName(params: SecretParams | undefined): void {
  if (params?.name !== "refreshToken") {
    throw new Error("Unsupported secret name");
  }
}

/** `secreview/storeSecret`: answers once the secret is written, or erased without a value. */
export async function storeSecret(secrets: SecretStore, params: SecretParams): Promise<null> {
  checkName(params);
  if (typeof params.value === "string" && params.value) {
    await secrets.store(REFRESH_TOKEN_KEY, params.value);
  } else {
    await secrets.delete(REFRESH_TOKEN_KEY);
  }
  return null;
}

/** `secreview/readSecret`: the secret as it is now, null when signed out. */
export async function readSecret(
  secrets: SecretStore,
  params: SecretParams,
): Promise<string | null> {
  checkName(params);
  return (await secrets.get(REFRESH_TOKEN_KEY)) || null;
}
