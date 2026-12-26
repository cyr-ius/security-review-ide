import * as path from "node:path";
import Mocha from "mocha";

export function run(): Promise<void> {
  const mocha = new Mocha({ ui: "bdd", timeout: 20000 });
  mocha.addFile(path.resolve(__dirname, "smoke.test.js"));
  mocha.addFile(path.resolve(__dirname, "commits.test.js"));
  return new Promise((resolve, reject) => {
    mocha.run((failures) => (failures ? reject(new Error(`${failures} tests failed`)) : resolve()));
  });
}
