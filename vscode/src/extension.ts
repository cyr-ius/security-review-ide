import { accessSync, constants } from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import {
  LanguageClient,
  type LanguageClientOptions,
  type ServerOptions,
  TransportKind,
} from "vscode-languageclient/node";
import {
  MIN_SERVER_VERSION,
  SEVERITIES,
  type Settings,
  type Status,
  formatStatus,
  isServerTooOld,
  resolveLaunch,
  validateServerUrl,
} from "./core";

const CI_TOKEN_KEY = "securityReview.ciToken";
const REFRESH_TOKEN_KEY = "securityReview.refreshToken";
const MCP_PROVIDER_ID = "securityReview.mcp";

let client: LanguageClient | undefined;
let output: vscode.LogOutputChannel;
let statusItem: vscode.StatusBarItem;
let restarting: Promise<void> = Promise.resolve();

function readSettings(): Settings {
  const cfg = vscode.workspace.getConfiguration("securityReview");
  const minSeverity = cfg.get<string>("minSeverity", "low");
  return {
    controllerUrl: cfg.get<string>("controllerUrl", "").trim(),
    mcpUrl: cfg.get<string>("mcpUrl", "").trim(),
    project: cfg.get<string>("project", "").trim(),
    scanOnSave: cfg.get<boolean>("scanOnSave", false),
    minSeverity: (SEVERITIES as readonly string[]).includes(minSeverity)
      ? (minSeverity as Settings["minSeverity"])
      : "low",
    refreshMinutes: Math.max(1, cfg.get<number>("refreshMinutes", 10)),
    fallbackBranch: cfg.get<string>("fallbackBranch", "").trim(),
    serverPath: cfg.get<string>("serverPath", "").trim(),
  };
}

function onPath(name: string): boolean {
  const exts = process.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    for (const ext of exts) {
      try {
        accessSync(path.join(dir, name + ext), constants.X_OK);
        return true;
      } catch {
        // keep looking
      }
    }
  }
  return false;
}

async function startClient(context: vscode.ExtensionContext): Promise<void> {
  const settings = readSettings();
  if (!settings.controllerUrl) {
    setStatusText("$(shield) secreview: not configured", "Set securityReview.controllerUrl");
    return;
  }
  try {
    validateServerUrl(settings.controllerUrl);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Invalid controllerUrl";
    setStatusText("$(shield) secreview: invalid URL", message);
    void vscode.window.showErrorMessage(`Security Review: controllerUrl: ${message}`);
    return;
  }

  const launch = resolveLaunch({
    serverPath: settings.serverPath,
    controllerUrl: settings.controllerUrl,
    ciOnPath: onPath("security-review-ci"),
  });

  // Secrets go only through the environment of the child process.
  const env: NodeJS.ProcessEnv = { ...process.env };
  const token = await context.secrets.get(CI_TOKEN_KEY);
  const refresh = await context.secrets.get(REFRESH_TOKEN_KEY);
  if (token) {
    env.SECREVIEW_CI_TOKEN = token;
  }
  if (refresh) {
    env.SECREVIEW_IDE_REFRESH_TOKEN = refresh;
  }

  const serverOptions: ServerOptions = {
    command: launch.command,
    args: launch.args,
    transport: TransportKind.stdio,
    options: { env, cwd: vscode.workspace.workspaceFolders?.[0]?.uri.fsPath },
  };
  const clientOptions: LanguageClientOptions = {
    documentSelector: [{ scheme: "file" }],
    outputChannel: output,
    initializationOptions: {
      controllerUrl: settings.controllerUrl,
      project: settings.project || undefined,
      scanOnSave: settings.scanOnSave,
      minSeverity: settings.minSeverity,
      refreshMinutes: settings.refreshMinutes,
      fallbackBranch: settings.fallbackBranch || undefined,
    },
    synchronize: { fileEvents: vscode.workspace.createFileSystemWatcher("**/.git/HEAD") },
  };

  const next = new LanguageClient(
    "securityReview",
    "Security Review",
    serverOptions,
    clientOptions,
  );
  next.onNotification("secreview/status", (status: Status) => {
    const { text, tooltip } = formatStatus(status);
    setStatusText(text, tooltip.join("\n"));
  });
  next.onRequest(
    "secreview/storeSecret",
    async (params: { name?: string; value?: string | null }) => {
      if (params?.name !== "refreshToken") {
        throw new Error("Unsupported secret name");
      }
      if (typeof params.value === "string" && params.value) {
        await context.secrets.store(REFRESH_TOKEN_KEY, params.value);
      } else {
        await context.secrets.delete(REFRESH_TOKEN_KEY);
      }
      return null;
    },
  );
  client = next;
  try {
    await next.start();
  } catch (error) {
    output.error(`Cannot start the server (${launch.command}): ${String(error)}`);
    setStatusText("$(shield) secreview: not started", 'See the "Security Review" output channel');
    void vscode.window.showErrorMessage(
      "Security Review: cannot start the server. Install security-review-ci or uv, or set securityReview.serverPath.",
    );
    client = undefined;
    return;
  }
  const version = next.initializeResult?.serverInfo?.version;
  if (isServerTooOld(version)) {
    void vscode.window.showWarningMessage(
      `Security Review: security-review-ci ${version ?? "(unknown version)"} is older than ${MIN_SERVER_VERSION}. Update it (uv tool upgrade security-review-ci).`,
    );
  }
}

function restart(context: vscode.ExtensionContext): Promise<void> {
  restarting = restarting.then(async () => {
    const previous = client;
    client = undefined;
    try {
      await previous?.stop();
    } catch (error) {
      output.warn(`Stopping the server: ${String(error)}`);
    }
    await startClient(context);
  });
  return restarting;
}

function setStatusText(text: string, tooltip: string): void {
  statusItem.text = text;
  statusItem.tooltip = tooltip;
  statusItem.show();
}

async function runServerCommand(command: string, ...args: unknown[]): Promise<void> {
  if (!client) {
    void vscode.window.showWarningMessage("Security Review: the server is not running.");
    return;
  }
  try {
    await client.sendRequest("workspace/executeCommand", { command, arguments: args });
  } catch (error) {
    output.error(`${command}: ${String(error)}`);
    void vscode.window.showErrorMessage(
      `Security Review: ${command} failed (see the output channel).`,
    );
  }
}

function registerMcpProvider(context: vscode.ExtensionContext): void {
  // Feature detection: the API exists from VS Code 1.101.
  const lm = (vscode as { lm?: Partial<typeof vscode.lm> }).lm;
  if (!lm?.registerMcpServerDefinitionProvider || !vscode.McpHttpServerDefinition) {
    output.info("MCP server definition provider not supported by this VS Code version.");
    return;
  }
  const changed = new vscode.EventEmitter<void>();
  context.subscriptions.push(
    changed,
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration("securityReview.mcpUrl")) {
        changed.fire();
      }
    }),
    lm.registerMcpServerDefinitionProvider(MCP_PROVIDER_ID, {
      onDidChangeMcpServerDefinitions: changed.event,
      provideMcpServerDefinitions: () => {
        const { mcpUrl } = readSettings();
        if (!mcpUrl) {
          return [];
        }
        try {
          // No token here: VS Code drives the MCP OAuth connection itself.
          return [
            new vscode.McpHttpServerDefinition(
              "Security Review",
              vscode.Uri.parse(validateServerUrl(mcpUrl, false)),
            ),
          ];
        } catch (error) {
          output.warn(`mcpUrl ignored: ${error instanceof Error ? error.message : "invalid"}`);
          return [];
        }
      },
    }),
  );
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  output = vscode.window.createOutputChannel("Security Review", { log: true });
  statusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 0);
  statusItem.name = "Security Review";
  statusItem.command = "securityReview.refresh";
  context.subscriptions.push(output, statusItem);

  const register = (id: string, fn: (...args: any[]) => unknown) =>
    context.subscriptions.push(vscode.commands.registerCommand(id, fn));

  register("securityReview.setToken", async () => {
    const value = await vscode.window.showInputBox({
      title: "Security Review: personal ci token",
      prompt: "Stored in the VS Code secret storage",
      password: true,
      ignoreFocusOut: true,
    });
    if (value) {
      await context.secrets.store(CI_TOKEN_KEY, value.trim());
      await restart(context);
    }
  });
  register("securityReview.clearToken", async () => {
    await context.secrets.delete(CI_TOKEN_KEY);
    await context.secrets.delete(REFRESH_TOKEN_KEY);
    await restart(context);
  });
  register("securityReview.refresh", () => runServerCommand("secreview.refresh"));
  register("securityReview.scanFile", () => {
    const uri = vscode.window.activeTextEditor?.document.uri;
    if (!uri) {
      void vscode.window.showInformationMessage("Security Review: no active file.");
      return;
    }
    return runServerCommand("secreview.scanFile", uri.toString());
  });
  register("securityReview.signIn", () => runServerCommand("secreview.signIn"));
  register("securityReview.signOut", () => runServerCommand("secreview.signOut"));

  registerMcpProvider(context);

  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration("securityReview") && !onlyMcpUrl(e)) {
        void restart(context);
      }
    }),
  );
  await restart(context);
}

function onlyMcpUrl(e: vscode.ConfigurationChangeEvent): boolean {
  return (
    e.affectsConfiguration("securityReview.mcpUrl") &&
    [
      "controllerUrl",
      "project",
      "scanOnSave",
      "minSeverity",
      "refreshMinutes",
      "fallbackBranch",
      "serverPath",
    ].every((key) => !e.affectsConfiguration(`securityReview.${key}`))
  );
}

export async function deactivate(): Promise<void> {
  await client?.stop();
  client = undefined;
}
