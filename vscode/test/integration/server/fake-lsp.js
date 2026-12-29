#!/usr/bin/env node
// Stands for `security-review-ci lsp`: one JSON line per message in $SECREVIEW_FAKE_LOG, and a
// diagnostic on each opened document that names the folder of the server.
const { appendFileSync } = require("node:fs");
const { basename } = require("node:path");

let root = "";
let buffer = Buffer.alloc(0);

function send(message) {
  const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", ...message }));
  process.stdout.write(`Content-Length: ${body.length}\r\n\r\n`);
  process.stdout.write(body);
}

function handle({ id, method, params }) {
  if (method === "initialize") {
    root = basename(decodeURIComponent(params.rootUri ?? ""));
  }
  const log = {
    root,
    method,
    uri: params?.textDocument?.uri,
    command: params?.command,
    project: params?.initializationOptions?.project,
    folders: params?.workspaceFolders?.length,
  };
  appendFileSync(process.env.SECREVIEW_FAKE_LOG, `${JSON.stringify(log)}\n`);
  if (method === "initialize") {
    send({
      id,
      result: {
        capabilities: {
          textDocumentSync: { openClose: true, change: 1, save: {} },
          executeCommandProvider: { commands: ["secreview.refresh", "secreview.openFinding"] },
        },
        serverInfo: { name: "fake", version: "99.0.0" },
      },
    });
  } else if (method === "initialized") {
    send({ method: "secreview/status", params: { project: root, branch: "main", findings: 1 } });
  } else if (method === "secreview/findings") {
    const finding = { id: 1, reportId: 1, title: root, severity: "high", file: "a.txt", line: 1 };
    send({ id, result: { project: root, shownBranch: "main", findings: [finding] } });
  } else if (method === "textDocument/didOpen") {
    const range = { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } };
    const diagnostics = [{ range, message: root, source: "fake" }];
    send({ method: "textDocument/publishDiagnostics", params: { uri: log.uri, diagnostics } });
  } else if (method === "exit") {
    process.exit(0);
  } else if (id !== undefined && method) {
    send({ id, result: null });
  }
}

process.stdin.on("data", (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  for (;;) {
    const end = buffer.indexOf("\r\n\r\n");
    const length = /Content-Length: (\d+)/i.exec(buffer.subarray(0, Math.max(0, end)).toString());
    if (!length || buffer.length < end + 4 + Number(length[1])) {
      return;
    }
    const body = buffer.subarray(end + 4, end + 4 + Number(length[1]));
    buffer = buffer.subarray(end + 4 + Number(length[1]));
    handle(JSON.parse(body.toString()));
  }
});
