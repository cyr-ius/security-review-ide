const vscode = require("vscode");

exports.activate = () => {
  const received = { prompts: [], uris: [], fail: false };
  vscode.commands.registerCommand("claude-vscode.primaryEditor.open", (session, prompt) => {
    if (received.fail) {
      throw new Error("refused");
    }
    received.prompts.push(prompt);
  });
  vscode.window.registerUriHandler({ handleUri: (uri) => void received.uris.push(uri.toString()) });
  return received;
};
