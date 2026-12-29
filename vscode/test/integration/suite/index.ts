import * as path from "node:path";
import Mocha from "mocha";

export function run(): Promise<void> {
  const mocha = new Mocha({ ui: "bdd", timeout: 20000 });
  const suites = process.env.SECREVIEW_FAKE_LOG ? ["folders"] : ["smoke", "commits"];
  for (const suite of suites) {
    mocha.addFile(path.resolve(__dirname, `${suite}.test.js`));
  }
  return new Promise((resolve, reject) => {
    mocha.run((failures) => (failures ? reject(new Error(`${failures} tests failed`)) : resolve()));
  });
}
