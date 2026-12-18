// Not run by default: needs a display. `npm run test:integration`.
import * as path from "node:path";
import { runTests } from "@vscode/test-electron";

async function main(): Promise<void> {
  await runTests({
    extensionDevelopmentPath: path.resolve(__dirname, "../../.."),
    extensionTestsPath: path.resolve(__dirname, "suite/index"),
  });
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
