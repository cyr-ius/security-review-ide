import { accessSync, constants, existsSync } from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import {
  LanguageClient,
  type LanguageClientOptions,
  type Middleware,
  type ServerOptions,
  State,
  TransportKind,
} from "vscode-languageclient/node";
import {
  DEPENDENCY_FILES,
  type GroupNode,
  type ListedFinding,
  MAX_REVIEW_COMMITS,
  MAX_REVIEW_FILES,
  type McpReview,
  MIN_SERVER_VERSION,
  REVIEW_AGENTS,
  REVIEW_ON_COMMIT,
  type ReviewAgent,
  type ReviewOnCommit,
  SEVERITIES,
  type Settings,
  type Status,
  buildFixPrompt,
  fixActionTitle,
  buildChangesReviewPrompt,
  buildMcpReviewPrompt,
  buildReviewPrompt,
  codebaseReviewLine,
  findingLink,
  findingLocation,
  findingMarkdown,
  findingsReport,
  reportProject,
  branchLabel,
  findingMarks,
  formatStatus,
  groupFindings,
  isDependencyFile,
  isServerTooOld,
  menuItems,
  normalizeFallbackBranches,
  resolveLaunch,
  userSetting,
  validateServerUrl,
} from "./core";
import { folderStatusText, owningRoot, servedRoots } from "./folders";
import { CommitWatch, UNFOCUSED_MS, claimCommit, pruneClaims } from "./commits";
import { REFRESH_TOKEN_KEY, type SecretParams, readSecret, storeSecret } from "./vault";

const CI_TOKEN_KEY = "securityReview.ciToken";
/** Scheme of the generated documents, which are not files. */
const PREVIEW_SCHEME = "security-review";
const MCP_PROVIDER_ID = "securityReview.mcp";
const CLAUDE_CODE_ID = "anthropic.claude-code";
/** Command of Claude Code: `(sessionId, prompt)`, new session with the prompt pre-filled. */
const CLAUDE_CODE_OPEN = "claude-vscode.primaryEditor.open";
/** Settings read by the LSP server: a change restarts it. */
const SERVER_KEYS = [
  "controllerUrl",
  "project",
  "scanOnSave",
  "minSeverity",
  "refreshMinutes",
  "fallbackBranch",
  "serverPath",
];

/** Commands of the server that its code actions refer to, or that a key binding may run. */
const SERVER_COMMANDS = {
  refresh: "secreview.refresh",
  scanFile: "secreview.scanFile",
  openFinding: "secreview.openFinding",
  signIn: "secreview.signIn",
  signOut: "secreview.signOut",
};

/** The language server of a folder of the window: each folder has its project and its branch. */
interface FolderServer {
  /** Path of the folder, empty for the only server of a window without a folder. */
  root: string;
  folder?: vscode.WorkspaceFolder;
  client?: LanguageClient;
  watcher?: vscode.Disposable;
  starting: boolean;
  /** Last `authenticated` of the running server (undefined: no status yet). */
  authenticated?: boolean;
  /** Project the server reads the findings of (empty: not known yet). */
  project: string;
  text: string;
  tooltip: string;
  warn: boolean;
}

/** Servers by root, in the order of the folders of the window. */
let servers = new Map<string, FolderServer>();
/** Root of the last active file: the status bar keeps its folder when no file is active. */
let lastRoot: string | undefined;
let output: vscode.LogOutputChannel;
let statusItem: vscode.StatusBarItem;
let restarting: Promise<void> = Promise.resolve();
let findingsView: FindingsProvider;
let findingsTree: vscode.TreeView<ViewNode>;
/** Projects whose due codebase review was already notified in this session. */
const dueNotified = new Set<string>();
let previews: PreviewDocuments;

/** Settings, with those that a folder of the window may set read for `scope`. */
function readSettings(scope?: vscode.Uri): Settings {
  const cfg = vscode.workspace.getConfiguration("securityReview", scope);
  const minSeverity = cfg.get<string>("minSeverity", "low");
  return {
    controllerUrl: userSetting(cfg.inspect("controllerUrl")),
    mcpUrl: userSetting(cfg.inspect("mcpUrl")),
    project: cfg.get<string>("project", "").trim(),
    scanOnSave: cfg.get<boolean>("scanOnSave", false),
    minSeverity: (SEVERITIES as readonly string[]).includes(minSeverity)
      ? (minSeverity as Settings["minSeverity"])
      : "low",
    refreshMinutes: Math.max(1, cfg.get<number>("refreshMinutes", 10)),
    fallbackBranch: normalizeFallbackBranches(cfg.get<string>("fallbackBranch", "")),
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

/**
 * Client of one folder. The library registers the commands of a server in VS Code, which refuses
 * the same command twice: the extension registers them once for all the servers.
 */
class FolderClient extends LanguageClient {
  override registerFeature(feature: Parameters<LanguageClient["registerFeature"]>[0]): void {
    if (
      "registrationType" in feature &&
      feature.registrationType.method === "workspace/executeCommand"
    ) {
      return;
    }
    super.registerFeature(feature);
  }
}

/** The server of the folder that holds a file, undefined outside the folders of the window. */
function ownerOf(uri: vscode.Uri | undefined): FolderServer | undefined {
  if (uri?.scheme !== "file") {
    return undefined;
  }
  const root = owningRoot(uri.fsPath, [...servers.keys()].filter(Boolean));
  return root === undefined ? undefined : servers.get(root);
}

function firstServer(): FolderServer | undefined {
  return servers.values().next().value;
}

/** The server of the active file, else of the last one, else of the first folder. */
function currentServer(): FolderServer | undefined {
  const owner = ownerOf(vscode.window.activeTextEditor?.document.uri);
  if (owner) {
    lastRoot = owner.root;
  }
  return owner ?? (lastRoot === undefined ? undefined : servers.get(lastRoot)) ?? firstServer();
}

function severalFolders(): boolean {
  return servers.size > 1;
}

function folderName(server: FolderServer): string {
  return server.folder?.name ?? "";
}

/**
 * Every client sees all the documents of the window: only let through those of its folder. The
 * files outside the folders go to the first one (offline search of hidden text).
 */
function folderMiddleware(server: FolderServer): Middleware {
  const mine = (uri: vscode.Uri) => (ownerOf(uri) ?? firstServer()) === server;
  return {
    didOpen: async (document, next) => (mine(document.uri) ? next(document) : undefined),
    didChange: async (event, next) => (mine(event.document.uri) ? next(event) : undefined),
    didSave: async (document, next) => (mine(document.uri) ? next(document) : undefined),
    didClose: async (document, next) => (mine(document.uri) ? next(document) : undefined),
    provideHover: (document, position, token, next) =>
      mine(document.uri) ? next(document, position, token) : undefined,
    provideCodeActions: (document, range, context, token, next) =>
      mine(document.uri) ? next(document, range, context, token) : undefined,
    handleDiagnostics: (uri, diagnostics, next) => {
      // A path outside the folders may be the target of a link to this one: kept
      const owner = ownerOf(uri);
      if (!owner || owner === server) {
        next(uri, diagnostics);
      }
    },
    workspace: {
      didChangeWatchedFile: async (event, next) =>
        mine(vscode.Uri.parse(event.uri)) ? next(event) : undefined,
    },
  };
}

type StartResult = "ok" | "failed" | { oldVersion: string };

async function startServer(
  context: vscode.ExtensionContext,
  server: FolderServer,
): Promise<StartResult> {
  const settings = readSettings(server.folder?.uri);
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
    options: { env, cwd: server.folder?.uri.fsPath },
  };
  const watcher = vscode.workspace.createFileSystemWatcher(
    server.folder ? new vscode.RelativePattern(server.folder, "**/.git/HEAD") : "**/.git/HEAD",
  );
  server.watcher = watcher;
  const clientOptions: LanguageClientOptions = {
    documentSelector: [{ scheme: "file" }],
    workspaceFolder: server.folder,
    middleware: folderMiddleware(server),
    outputChannel: output,
    initializationOptions: {
      controllerUrl: settings.controllerUrl,
      project: settings.project || undefined,
      scanOnSave: settings.scanOnSave,
      minSeverity: settings.minSeverity,
      refreshMinutes: settings.refreshMinutes,
      fallbackBranch: settings.fallbackBranch || undefined,
      // The servers share one sign-in: each reads the vault before it renews the tokens.
      readSecret: true,
    },
    synchronize: { fileEvents: watcher },
  };

  const next = new FolderClient(
    "securityReview",
    severalFolders() ? `Security Review (${folderName(server)})` : "Security Review",
    serverOptions,
    clientOptions,
  );
  next.onNotification("secreview/status", (status: Status) => {
    if (server.client !== next) {
      return;
    }
    server.authenticated = status.authenticated;
    server.project = reportProject(status.project, "");
    const { text, tooltip, otherBranch } = formatStatus(status);
    setStatus(server, text, tooltip.join("\n"), otherBranch !== undefined);
    notifyCodebaseReview(server, status);
    void loadFindings(server, next);
  });
  next.onRequest("secreview/storeSecret", (params: SecretParams) =>
    storeSecret(context.secrets, params),
  );
  next.onRequest("secreview/readSecret", (params: SecretParams) =>
    readSecret(context.secrets, params),
  );
  server.client = next;
  try {
    await next.start();
  } catch (error) {
    output.error(
      `Cannot start the server (${launch.command})${server.root ? ` in ${server.root}` : ""}: ${String(error)}`,
    );
    setStatus(
      server,
      "$(shield) secreview: not started",
      'See the "Security Review" output channel',
    );
    server.client = undefined;
    return "failed";
  }
  const version = next.initializeResult?.serverInfo?.version;
  return isServerTooOld(version) ? { oldVersion: version ?? "(unknown version)" } : "ok";
}

/** Start servers together. They run the same command: a failure is notified once. */
async function startServers(
  context: vscode.ExtensionContext,
  started: FolderServer[],
): Promise<void> {
  const { controllerUrl } = readSettings();
  if (!controllerUrl) {
    for (const server of started) {
      setStatus(server, "$(shield) secreview: not configured", "Set securityReview.controllerUrl");
    }
    return;
  }
  try {
    validateServerUrl(controllerUrl);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Invalid controllerUrl";
    for (const server of started) {
      setStatus(server, "$(shield) secreview: invalid URL", message);
    }
    void vscode.window.showErrorMessage(`Security Review: controllerUrl: ${message}`);
    return;
  }
  const results = await Promise.all(
    started.map(async (server) => {
      server.starting = true;
      try {
        return await startServer(context, server);
      } finally {
        server.starting = false;
      }
    }),
  );
  if (results.includes("failed")) {
    void vscode.window.showErrorMessage(
      "Security Review: cannot start the server. Install security-review-ci or uv, or set securityReview.serverPath.",
    );
  }
  const old = results.find((result) => typeof result === "object");
  if (old) {
    void vscode.window.showWarningMessage(
      `Security Review: security-review-ci ${old.oldVersion} is older than ${MIN_SERVER_VERSION}. Update it (uv tool upgrade security-review-ci).`,
    );
  }
}

async function stopServer(server: FolderServer): Promise<void> {
  const previous = server.client;
  server.client = undefined;
  try {
    await previous?.stop();
  } catch (error) {
    output.warn(`Stopping the server: ${String(error)}`);
  }
  server.watcher?.dispose();
}

/** Folders of the window that get a server (one without a folder when there is none). */
function servedFolders(): Map<string, vscode.WorkspaceFolder | undefined> {
  const folders = new Map(
    (vscode.workspace.workspaceFolders ?? [])
      .filter(({ uri }) => uri.scheme === "file")
      .map((folder) => [folder.uri.fsPath, folder]),
  );
  const roots = servedRoots([...folders.keys()], (root) => existsSync(path.join(root, ".git")));
  return roots.length
    ? new Map(roots.map((root) => [root, folders.get(root)]))
    : new Map([["", undefined]]);
}

/** Restart the servers that `affected` selects (default: all) and follow the folders. */
function restart(
  context: vscode.ExtensionContext,
  affected: (server: FolderServer) => boolean = () => true,
): Promise<void> {
  restarting = restarting
    .then(async () => {
      const wanted = servedFolders();
      const stopped = [...servers.values()].filter((s) => !wanted.has(s.root) || affected(s));
      await Promise.all(stopped.map(stopServer));
      const started: FolderServer[] = [];
      const next = new Map<string, FolderServer>();
      for (const [root, folder] of wanted) {
        const kept = servers.get(root);
        if (kept && !stopped.includes(kept)) {
          next.set(root, kept);
          continue;
        }
        const server: FolderServer = {
          root,
          folder,
          starting: false,
          project: "",
          text: "$(shield) secreview: starting",
          tooltip: "Starting the server",
          warn: false,
        };
        next.set(root, server);
        started.push(server);
      }
      servers = next;
      findingsView.retain(new Set(servers.keys()));
      updateStatusBar();
      await startServers(context, started);
    })
    .catch((error: unknown) => output.error(`Restarting the servers: ${String(error)}`));
  return restarting;
}

/** No server, or one that the language client does not start again (it crashed too often). */
function isStopped(server: FolderServer | undefined): boolean {
  if (server?.starting) {
    return false;
  }
  const state = server?.client?.state;
  return state === undefined || state === State.Stopped || state === State.StartFailed;
}

async function offerRestart(): Promise<void> {
  const choice = await vscode.window.showWarningMessage(
    "Security Review: the server is not running.",
    "Restart server",
  );
  if (choice) {
    await vscode.commands.executeCommand("securityReview.restartServer");
  }
}

function setStatus(server: FolderServer, text: string, tooltip: string, warn = false): void {
  Object.assign(server, { text, tooltip, warn });
  updateStatusBar();
}

/** Show the status of the folder of the active file. */
function updateStatusBar(): void {
  const server = currentServer();
  if (!server) {
    return;
  }
  const several = severalFolders();
  statusItem.text = several ? folderStatusText(server.text, folderName(server)) : server.text;
  statusItem.tooltip = several
    ? `Folder: ${folderName(server)}\n${server.tooltip}`
    : server.tooltip;
  // Findings of another branch than the current one: highlighted so they are not mistaken.
  statusItem.backgroundColor = server.warn
    ? new vscode.ThemeColor("statusBarItem.warningBackground")
    : undefined;
  statusItem.show();
}

async function runServerCommand(
  server: FolderServer | undefined,
  command: string,
  ...args: unknown[]
): Promise<void> {
  if (!server?.client || isStopped(server)) {
    await offerRestart();
    return;
  }
  try {
    await server.client.sendRequest("workspace/executeCommand", { command, arguments: args });
  } catch (error) {
    output.error(`${command}: ${String(error)}`);
    void vscode.window.showErrorMessage(
      `Security Review: ${command} failed (see the output channel).`,
    );
  }
}

/** A server for what does not depend on the folder (sign-in, page of a finding). */
function anyServer(): FolderServer | undefined {
  const current = currentServer();
  return isStopped(current)
    ? ([...servers.values()].find((server) => !isStopped(server)) ?? current)
    : current;
}

async function refreshAll(): Promise<void> {
  const running = [...servers.values()].filter((server) => !isStopped(server));
  if (running.length === 0) {
    await offerRestart();
    return;
  }
  await Promise.all(running.map((server) => runServerCommand(server, SERVER_COMMANDS.refresh)));
}

function scanFile(uri: vscode.Uri): Promise<void> {
  return runServerCommand(ownerOf(uri) ?? firstServer(), SERVER_COMMANDS.scanFile, uri.toString());
}

/** The only folder, the one of the active file (unless `ask`), else the one the user picks. */
async function chooseServer(title: string, ask = false): Promise<FolderServer | undefined> {
  if (!severalFolders()) {
    return firstServer();
  }
  const active = ownerOf(vscode.window.activeTextEditor?.document.uri);
  if (active && !ask) {
    return active;
  }
  const current = currentServer();
  const sorted = [...servers.values()].sort(
    (a, b) => Number(b === current) - Number(a === current),
  );
  const picked = await vscode.window.showQuickPick(
    sorted.map((server) => ({ label: folderName(server), description: server.root, server })),
    { title: `Security Review: ${title}` },
  );
  return picked?.server;
}

/**
 * Project named in a request to the agent: the setting. With several folders "the repository" is
 * ambiguous: else the project that the server of the folder uses.
 */
function requestProject(server: FolderServer | undefined): string {
  const { project } = readSettings(server?.folder?.uri);
  return project || (severalFolders() ? (server?.project ?? "") : "");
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

function reviewSettings(): { mode: ReviewOnCommit; agent: ReviewAgent } {
  const cfg = vscode.workspace.getConfiguration("securityReview");
  const mode = cfg.get<string>("reviewOnCommit", "off");
  const agent = cfg.get<string>("reviewAgent", "copilot");
  return {
    mode: (REVIEW_ON_COMMIT as readonly string[]).includes(mode) ? (mode as ReviewOnCommit) : "off",
    agent: (REVIEW_AGENTS as readonly string[]).includes(agent) ? (agent as ReviewAgent) : "copilot",
  };
}

/**
 * Open the chat of the coding agent with a review request (submitted when `send` is set for
 * Copilot; Claude Code only pre-fills it). The request goes to the clipboard when the agent
 * cannot be opened.
 */
async function sendToAgent(prompt: string, agent: ReviewAgent, send: boolean): Promise<void> {
  try {
    if (agent === "copilot") {
      await vscode.commands.executeCommand("workbench.action.chat.open", {
        query: prompt,
        mode: "agent",
        isPartialQuery: !send,
      });
      return;
    }
    if (vscode.extensions.getExtension(CLAUDE_CODE_ID)) {
      // Not its URI handler: VS Code gives a URI to the last active window, which may show
      // another project. A command always runs in this window.
      await vscode.commands.executeCommand(CLAUDE_CODE_OPEN, undefined, prompt);
      return;
    }
  } catch (error) {
    output.warn(`Review request: ${String(error)}`);
  }
  await vscode.env.clipboard.writeText(prompt);
  void vscode.window.showWarningMessage(
    `Security Review: cannot open ${agent === "copilot" ? "the chat" : "Claude Code"}; the review prompt is in the clipboard.`,
  );
}

/** Ask the coding agent for a review prompt of the MCP server on the given files. */
async function requestMcpReview(
  review: McpReview,
  server: FolderServer | undefined,
  files: vscode.Uri[] = [],
  lines?: { start: number; end: number },
): Promise<void> {
  let prompt: string;
  try {
    prompt = buildMcpReviewPrompt(review, requestProject(server), {
      // With several folders, the path starts with the name of the folder
      files: files.map((uri) => vscode.workspace.asRelativePath(uri)),
      lines,
      repository: severalFolders() && server ? path.basename(server.root) : undefined,
    });
  } catch (error) {
    void vscode.window.showWarningMessage(
      `Security Review: ${error instanceof Error ? error.message : "cannot build the request"}.`,
    );
    return;
  }
  await sendToAgent(prompt, reviewSettings().agent, true);
}

/** Files of a command run from the explorer (several selected) or the editor. */
function selectedFiles(uri?: vscode.Uri, uris?: vscode.Uri[]): vscode.Uri[] {
  if (uris && uris.length > 0) {
    return uris;
  }
  if (uri instanceof vscode.Uri) {
    return [uri];
  }
  const active = vscode.window.activeTextEditor?.document.uri;
  return active ? [active] : [];
}

/** The folder of the files of a review; a report is about one project, so only one folder. */
async function reviewFiles(
  review: McpReview,
  files: vscode.Uri[],
  lines?: { start: number; end: number },
): Promise<void> {
  const owners = new Set(files.map((file) => ownerOf(file)));
  if (owners.size > 1) {
    void vscode.window.showWarningMessage(
      "Security Review: select files of a single folder of the workspace.",
    );
    return;
  }
  await requestMcpReview(review, [...owners][0], files, lines);
}

async function reviewFile(uri?: vscode.Uri, uris?: vscode.Uri[]): Promise<void> {
  const files = selectedFiles(uri, uris).filter((f) => f.scheme === "file");
  if (files.length === 0) {
    void vscode.window.showInformationMessage("Security Review: no file to review.");
    return;
  }
  const editor = vscode.window.activeTextEditor;
  let lines: { start: number; end: number } | undefined;
  if (
    files.length === 1 &&
    editor &&
    !editor.selection.isEmpty &&
    editor.document.uri.toString() === files[0].toString()
  ) {
    lines = { start: editor.selection.start.line + 1, end: editor.selection.end.line + 1 };
  }
  await reviewFiles("security-review", files, lines);
}

async function reviewDependencies(uri?: vscode.Uri, uris?: vscode.Uri[]): Promise<void> {
  let files = (uri || uris ? selectedFiles(uri, uris) : []).filter((f) =>
    isDependencyFile(f.path),
  );
  if (files.length === 0) {
    // From the palette: the manifests and lockfiles of the folder
    const server = await chooseServer("folder of the dependencies to review");
    if (!server) {
      return;
    }
    const names = `**/{${DEPENDENCY_FILES.join(",")}}`;
    files = await vscode.workspace.findFiles(
      server.folder && severalFolders() ? new vscode.RelativePattern(server.folder, names) : names,
      "**/{node_modules,.venv,venv,vendor,target,dist,build,.git}/**",
      MAX_REVIEW_FILES,
    );
    // A repository inside the folder has its own server, so its own review
    files = files.filter((file) => (ownerOf(file) ?? server) === server);
  }
  if (files.length === 0) {
    void vscode.window.showInformationMessage(
      "Security Review: no manifest or lockfile found in the workspace.",
    );
    return;
  }
  await reviewFiles("dependency-review", files);
}

/** Repository of the active file, else the only one, else the one the user picks. */
async function currentRepository(): Promise<{ name: string; root?: vscode.Uri } | undefined> {
  const api = await gitApi();
  const active = vscode.window.activeTextEditor?.document.uri;
  const roots = (api?.repositories ?? []).map(({ rootUri }) => rootUri);
  const root = (active && api?.getRepository(active)?.rootUri) ?? roots[0];
  if (!root) {
    // Without the Git extension, the agent finds the repository of the workspace itself
    return { name: "" };
  }
  if (roots.length < 2 || (active && api?.getRepository(active))) {
    return { name: path.posix.basename(root.path), root };
  }
  const picked = await vscode.window.showQuickPick(
    roots.map((uri) => ({ label: path.posix.basename(uri.path), description: uri.fsPath, uri })),
    { title: "Security Review: repository of the changes to review" },
  );
  return picked && { name: picked.label, root: picked.uri };
}

/** Review of what a push would send, commits made by hand included. */
async function reviewChanges(): Promise<void> {
  const repository = await currentRepository();
  if (repository) {
    const { project } = readSettings(repository.root);
    const prompt = buildChangesReviewPrompt(project, repository.name);
    await sendToAgent(prompt, reviewSettings().agent, true);
  }
}

async function reviewCodebase(of?: FolderServer): Promise<void> {
  const server = of ?? (await chooseServer("folder to review"));
  if (!server) {
    return;
  }
  const where = severalFolders() ? ` ${folderName(server)}` : "";
  const choice = await vscode.window.showWarningMessage(
    `Security Review: review the whole repository${where} with the coding agent? It scans and reads every file: it takes time and agent usage.`,
    { modal: true },
    "Review",
  );
  if (choice === "Review") {
    await requestMcpReview("codebase-review", server);
  }
}

/** Whether `controllerUrl` is set and valid: the server is not started otherwise. */
function isConfigured(): boolean {
  try {
    validateServerUrl(readSettings().controllerUrl);
    return true;
  } catch {
    return false;
  }
}

/** Menu of the status bar item: the sign-in when not connected, else refresh and the reviews. */
async function showMenu(): Promise<void> {
  const server = currentServer();
  const items = menuItems(isConfigured(), server?.authenticated, isStopped(server));
  const title =
    server && severalFolders() ? `Security Review: ${folderName(server)}` : "Security Review";
  const picked = await vscode.window.showQuickPick(items, { title });
  if (picked) {
    await vscode.commands.executeCommand(picked.command);
  }
}

/** Once per project and session: say that a review of the whole repository is due. */
function notifyCodebaseReview(server: FolderServer, status: Status): void {
  const line = codebaseReviewLine(status);
  const key = status.project ?? "";
  if (!line || dueNotified.has(key)) {
    return;
  }
  dueNotified.add(key);
  void vscode.window
    .showInformationMessage(
      `Security Review: ${severalFolders() ? `${folderName(server)}: ` : ""}${line}.`,
      "Review the whole codebase",
    )
    .then((choice) => (choice ? reviewCodebase(server) : undefined));
}

type ViewNode =
  | { kind: "folder"; root: string }
  | { kind: "group"; root: string; node: GroupNode }
  | { kind: "severity"; root: string; group: string; severity: string; findings: ListedFinding[] }
  | { kind: "finding"; finding: FolderFinding };

const SEVERITY_ICONS: Record<string, string> = {
  critical: "error",
  high: "error",
  medium: "warning",
  low: "info",
  info: "circle-outline",
};

/** A finding of the view, with the root of the folder whose server listed it. */
type FolderFinding = ListedFinding & { root?: string };

/** What a server answered to `secreview/findings`. */
interface Listing {
  findings: FolderFinding[];
  groups: GroupNode[];
  branch: string;
  baseBranch: string | null;
  /** Project the language server read the findings of (empty: not known yet). */
  project: string;
}

/**
 * View "Security Review": the open findings of the shown branch, by group and severity, under
 * their folder when the window has several.
 */
class FindingsProvider implements vscode.TreeDataProvider<ViewNode> {
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.changed.event;
  private readonly listings = new Map<string, Listing>();

  /** Keep the listing of a folder (undefined: its server does not list the findings). */
  update(root: string, listing: Omit<Listing, "groups"> | undefined): void {
    if (listing) {
      this.listings.set(root, { ...listing, groups: groupFindings(listing.findings) });
    } else {
      this.listings.delete(root);
    }
    this.changed.fire();
  }

  /** Forget the folders that have no server any more. */
  retain(roots: Set<string>): void {
    for (const root of [...this.listings.keys()]) {
      if (!roots.has(root)) {
        this.listings.delete(root);
      }
    }
    this.changed.fire();
  }

  listing(root: string): Listing | undefined {
    return this.listings.get(root);
  }

  get size(): number {
    return this.listings.size;
  }

  get findings(): FolderFinding[] {
    return [...this.listings.values()].flatMap((listing) => listing.findings);
  }

  getChildren(element?: ViewNode): ViewNode[] {
    if (!element) {
      const roots = [...servers.keys()].filter((root) => this.listings.has(root));
      return severalFolders()
        ? roots.map((root) => ({ kind: "folder", root }))
        : roots.flatMap((root) => this.groupsOf(root));
    }
    if (element.kind === "folder") {
      return this.groupsOf(element.root);
    }
    if (element.kind === "group") {
      return element.node.severities.map((s) => ({
        kind: "severity",
        root: element.root,
        group: element.node.group,
        severity: s.severity,
        findings: s.findings,
      }));
    }
    if (element.kind === "severity") {
      return element.findings.map((finding) => ({ kind: "finding", finding }));
    }
    return [];
  }

  private groupsOf(root: string): ViewNode[] {
    return (this.listings.get(root)?.groups ?? []).map((node) => ({ kind: "group", root, node }));
  }

  getTreeItem(element: ViewNode): vscode.TreeItem {
    if (element.kind === "folder") {
      const server = servers.get(element.root);
      const listing = this.listings.get(element.root);
      const item = new vscode.TreeItem(
        `${server ? folderName(server) : element.root} (${listing?.findings.length ?? 0})`,
        vscode.TreeItemCollapsibleState.Expanded,
      );
      item.id = element.root;
      item.description = branchLabel(listing?.branch, listing?.baseBranch);
      item.tooltip = listing?.project ? `Project: ${listing.project}` : element.root;
      item.iconPath = new vscode.ThemeIcon("root-folder");
      return item;
    }
    if (element.kind === "group") {
      const item = new vscode.TreeItem(
        `${element.node.label} (${element.node.count})`,
        element.node.count
          ? vscode.TreeItemCollapsibleState.Expanded
          : vscode.TreeItemCollapsibleState.None,
      );
      item.id = `${element.root}/${element.node.group}`;
      item.iconPath = new vscode.ThemeIcon(element.node.group === "dependency" ? "package" : "code");
      return item;
    }
    if (element.kind === "severity") {
      const label = element.severity[0].toUpperCase() + element.severity.slice(1);
      const item = new vscode.TreeItem(
        `${label} (${element.findings.length})`,
        vscode.TreeItemCollapsibleState.Collapsed,
      );
      item.id = `${element.root}/${element.group}/${element.severity}`;
      item.iconPath = new vscode.ThemeIcon(SEVERITY_ICONS[element.severity] ?? "circle-outline");
      return item;
    }
    const finding = element.finding;
    const item = new vscode.TreeItem(finding.title || finding.ruleId || "Finding");
    item.description = [findingLocation(finding), ...findingMarks(finding)]
      .filter(Boolean)
      .join(" \u00b7 ");
    // Text of the finding escaped; no command link, no HTML
    const tooltip = new vscode.MarkdownString(
      findingMarkdown(finding, findingLink(finding.url, readSettings().controllerUrl)),
    );
    tooltip.isTrusted = false;
    tooltip.supportHtml = false;
    item.tooltip = tooltip;
    item.contextValue = "finding";
    item.iconPath = new vscode.ThemeIcon(SEVERITY_ICONS[finding.severity ?? ""] ?? "circle-outline");
    item.command = {
      command: "securityReview.openListedFinding",
      title: "Open",
      arguments: [finding],
    };
    return item;
  }
}

/** Read `secreview/findings` for the view; hidden when the server does not answer it. */
async function loadFindings(server: FolderServer, languageClient: LanguageClient): Promise<void> {
  try {
    const listing = await languageClient.sendRequest<{
      project?: string | null;
      shownBranch?: string | null;
      baseBranch?: string | null;
      findings?: ListedFinding[];
    }>("secreview/findings");
    if (server.client !== languageClient) {
      return;
    }
    const findings = Array.isArray(listing?.findings) ? listing.findings : [];
    findingsView.update(server.root, {
      findings: findings.map((finding) => ({ ...finding, root: server.root })),
      branch: listing?.shownBranch ?? "",
      baseBranch: listing?.baseBranch ?? null,
      project: reportProject(listing?.project, ""),
    });
  } catch (error) {
    if (server.client !== languageClient) {
      return;
    }
    output.info(`Findings view unavailable (security-review-ci 14.5.0 or later): ${String(error)}`);
    findingsView.update(server.root, undefined);
  }
  const only = severalFolders() ? undefined : findingsView.listing(server.root);
  findingsTree.description = only && branchLabel(only.branch, only.baseBranch);
  await vscode.commands.executeCommand(
    "setContext",
    "securityReview.findingsView",
    findingsView.size > 0,
  );
}

/** Open a finding of the view: its local file at its line, else its page on the Controller. */
async function openListedFinding(finding?: ListedFinding): Promise<void> {
  if (!finding) {
    return;
  }
  if (finding.uri) {
    const uri = vscode.Uri.parse(finding.uri);
    if (uri.scheme === "file") {
      const line = Math.max(0, (finding.line ?? 1) - 1);
      await vscode.window.showTextDocument(uri, {
        selection: new vscode.Range(line, 0, line, 0),
        preview: true,
      });
      return;
    }
  }
  const link = findingLink(finding.url, readSettings().controllerUrl);
  if (link) {
    await vscode.env.openExternal(vscode.Uri.parse(link));
  } else {
    void vscode.window.showInformationMessage(
      "Security Review: this finding has no local file nor page to open.",
    );
  }
}

/** The finding of a command run from the view (a node) or from a quick fix (a finding). */
function findingOf(arg?: ViewNode | FolderFinding): FolderFinding | undefined {
  if (arg && "kind" in arg) {
    return arg.kind === "finding" ? arg.finding : undefined;
  }
  return arg;
}

/**
 * Generated Markdown (report, details of a finding) shown in a preview. The documents are
 * virtual and read-only: unlike untitled ones, they are never modified files that the editor
 * asks to save. One document per name: showing it again replaces its content.
 */
class PreviewDocuments implements vscode.TextDocumentContentProvider {
  private readonly contents = new Map<string, string>();
  private readonly changed = new vscode.EventEmitter<vscode.Uri>();
  readonly onDidChange = this.changed.event;

  provideTextDocumentContent(uri: vscode.Uri): string {
    // Nothing is kept on disk: a preview restored with the window has no content any more
    return this.contents.get(uri.path) ?? "This content is no longer available: open it again.";
  }

  async show(name: string, content: string): Promise<void> {
    const uri = vscode.Uri.from({ scheme: PREVIEW_SCHEME, path: `/${name}` });
    this.contents.set(uri.path, content);
    this.changed.fire(uri);
    await vscode.commands.executeCommand("markdown.showPreview", uri);
  }

  dispose(): void {
    this.changed.dispose();
  }
}

/** Show the explanation of a finding in a Markdown preview (useful without a local file). */
async function showFindingDetails(arg?: ViewNode | ListedFinding): Promise<void> {
  const finding = findingOf(arg);
  if (!finding) {
    return;
  }
  const content = findingMarkdown(finding, findingLink(finding.url, readSettings().controllerUrl));
  await previews.show("security-review-finding.md", content);
}

/**
 * Report of the open findings of the view in a read-only Markdown preview: nothing is written
 * to disk.
 */
async function showReport(): Promise<void> {
  const server = await chooseServer("folder of the report", true);
  if (!server && severalFolders()) {
    return; // no folder picked
  }
  if (!server || isStopped(server)) {
    await offerRestart();
    return;
  }
  const settings = readSettings(server.folder?.uri);
  const listing = findingsView.listing(server.root);
  const content = findingsReport(listing?.findings ?? [], {
    project: reportProject(listing?.project, settings.project),
    branch: listing?.branch ?? "",
    baseBranch: listing?.baseBranch,
    date: new Date(),
    controllerUrl: settings.controllerUrl,
  });
  await previews.show("security-review-report.md", content);
}

/** Hand a finding to the coding agent, which explains it and proposes a fix. */
async function fixFinding(arg?: ViewNode | FolderFinding): Promise<void> {
  const finding = findingOf(arg);
  if (!finding) {
    return;
  }
  const server = finding.root === undefined ? currentServer() : servers.get(finding.root);
  // With several folders, the path starts with the name of the folder
  const file =
    finding.file && server && severalFolders()
      ? `${folderName(server)}/${finding.file}`
      : finding.file;
  let prompt: string;
  try {
    prompt = buildFixPrompt({ ...finding, file }, requestProject(server));
  } catch (error) {
    void vscode.window.showWarningMessage(
      `Security Review: ${error instanceof Error ? error.message : "cannot build the request"}.`,
    );
    return;
  }
  await sendToAgent(prompt, reviewSettings().agent, true);
}

/** "Fix with the agent" on the diagnostics of the stored findings (matched in the view list). */
class FixProvider implements vscode.CodeActionProvider {
  provideCodeActions(
    document: vscode.TextDocument,
    _range: vscode.Range,
    context: vscode.CodeActionContext,
  ): vscode.CodeAction[] {
    const actions: vscode.CodeAction[] = [];
    for (const diagnostic of context.diagnostics) {
      if (diagnostic.source !== "secreview" && diagnostic.source !== "secreview (dependency)") {
        continue;
      }
      const code = typeof diagnostic.code === "object" ? diagnostic.code.value : diagnostic.code;
      const finding = findingsView.findings.find(
        (f) =>
          f.uri &&
          f.line === diagnostic.range.start.line + 1 &&
          (f.ruleId ?? "") === String(code ?? "") &&
          vscode.Uri.parse(f.uri).fsPath === document.uri.fsPath,
      );
      if (!finding) {
        continue;
      }
      const title = fixActionTitle(finding);
      const action = new vscode.CodeAction(title, vscode.CodeActionKind.QuickFix);
      action.diagnostics = [diagnostic];
      action.command = {
        command: "securityReview.fixFinding",
        title,
        arguments: [finding],
      };
      actions.push(action);
    }
    return actions;
  }
}

/** The part of the API of the built-in Git extension used here. */
interface GitApi {
  repositories: { rootUri: vscode.Uri }[];
  getRepository(
    uri: vscode.Uri,
  ): { rootUri: vscode.Uri; getCommit(ref: string): Promise<{ message: string }> } | null;
  onDidOpenRepository: vscode.Event<{ rootUri: vscode.Uri }>;
}

async function gitApi(): Promise<GitApi | undefined> {
  try {
    const git = vscode.extensions.getExtension<{ getAPI(version: 1): GitApi }>("vscode.git");
    return (await git?.activate())?.getAPI(1);
  } catch (error) {
    // Git extension disabled: the commits are still seen, without their message
    output.info(`Git extension unavailable: ${String(error)}`);
    return undefined;
  }
}

// DEPRECATED(remove-in=2.0.0): requestCommitReview and registerReviewOnCommit, with the setting
// reviewOnCommit and the files kept in globalStorageUri/reviewed-commits.
/** Offer (or start) one agent review for new commits, in this window. */
async function requestCommitReview(repository: string, shas: string[]): Promise<void> {
  const { mode, agent } = reviewSettings();
  const name = path.posix.basename(vscode.Uri.parse(repository).path);
  const prompt = buildReviewPrompt(shas, readSettings(vscode.Uri.parse(repository)).project, name);
  if (mode === "auto") {
    await sendToAgent(prompt, agent, true);
    return;
  }
  const what =
    shas.length === 1
      ? `commit ${shas[0].slice(0, 12)}`
      : shas.length > MAX_REVIEW_COMMITS
        ? `the last ${MAX_REVIEW_COMMITS} of ${shas.length} new commits`
        : `${shas.length} new commits`;
  const choice = await vscode.window.showInformationMessage(
    `Security Review: review ${what} of ${name} with the agent?`,
    "Review",
    "Copy prompt",
  );
  if (choice === "Review") {
    await sendToAgent(prompt, agent, true);
  } else if (choice === "Copy prompt") {
    await vscode.env.clipboard.writeText(prompt);
  }
}

/** Watch the reflog of each repository (known by the URI of its root) for new commits. */
function registerReviewOnCommit(context: vscode.ExtensionContext): void {
  const claims = vscode.Uri.joinPath(context.globalStorageUri, "reviewed-commits").fsPath;
  const git = gitApi();
  const stateKey = (repository: string) => `securityReview.lastCommit:${repository}`;
  const watch = new CommitWatch({
    readReflog: async (repository) => {
      const uri = vscode.Uri.joinPath(vscode.Uri.parse(repository), ".git", "logs", "HEAD");
      try {
        return new TextDecoder().decode(await vscode.workspace.fs.readFile(uri));
      } catch {
        return undefined;
      }
    },
    getLastSeen: (repository) => context.workspaceState.get<string>(stateKey(repository)),
    setLastSeen: (repository, sha) => context.workspaceState.update(stateKey(repository), sha),
    commitMessage: async (repository, sha) => {
      try {
        const root = vscode.Uri.parse(repository);
        return (await (await git)?.getRepository(root)?.getCommit(sha))?.message;
      } catch {
        return undefined;
      }
    },
    claim: async (repository, sha) => {
      try {
        return await claimCommit(claims, repository, sha);
      } catch (error) {
        // Better asked twice than never
        output.warn(`Commit shared between the windows: ${String(error)}`);
        return true;
      }
    },
    enabled: () => reviewSettings().mode !== "off",
    extraDelay: () => (vscode.window.state.focused ? 0 : UNFOCUSED_MS),
    request: (repository, shas) => {
      requestCommitReview(repository, shas).catch((error: unknown) => {
        output.warn(`Review of the commits: ${String(error)}`);
      });
    },
    log: (message) => output.info(message),
  });
  const start = (root: vscode.Uri) => {
    watch.start(root.toString()).catch((error: unknown) => {
      output.warn(`Last commit of ${root.path}: ${String(error)}`);
    });
  };
  const onReflog = (uri: vscode.Uri) =>
    watch.changed(vscode.Uri.joinPath(uri, "..", "..", "..").toString());
  const watcher = vscode.workspace.createFileSystemWatcher("**/.git/logs/HEAD", false, false, true);
  watcher.onDidCreate(onReflog);
  watcher.onDidChange(onReflog);
  context.subscriptions.push(watch, watcher);

  for (const folder of vscode.workspace.workspaceFolders ?? []) {
    start(folder.uri);
  }
  void git.then((api) => {
    if (api) {
      api.repositories.forEach(({ rootUri }) => start(rootUri));
      context.subscriptions.push(api.onDidOpenRepository(({ rootUri }) => start(rootUri)));
    }
  });
  pruneClaims(claims, Date.now()).catch((error: unknown) => {
    output.warn(`Old commits: ${String(error)}`);
  });
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  output = vscode.window.createOutputChannel("Security Review", { log: true });
  statusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 0);
  statusItem.name = "Security Review";
  statusItem.command = "securityReview.menu";
  context.subscriptions.push(output, statusItem);

  const register = (id: string, fn: (...args: any[]) => unknown) =>
    context.subscriptions.push(vscode.commands.registerCommand(id, fn));

  // Signed in or out, or tokens renewed, in any window: the server reads the vault again.
  // The notification never holds the secret.
  context.subscriptions.push(
    context.secrets.onDidChange(({ key }) => {
      if (key !== REFRESH_TOKEN_KEY) {
        return;
      }
      for (const { client } of servers.values()) {
        if (client?.isRunning()) {
          client.sendNotification("secreview/secretChanged", {}).catch((error: unknown) => {
            output.warn(`secreview/secretChanged: ${String(error)}`);
          });
        }
      }
    }),
  );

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
  register("securityReview.restartServer", async () => {
    await restart(context);
    if (!readSettings().controllerUrl) {
      const choice = await vscode.window.showWarningMessage(
        "Security Review: set securityReview.controllerUrl in your user settings.",
        "Open settings",
      );
      if (choice) {
        await vscode.commands.executeCommand(
          "workbench.action.openSettings",
          "securityReview.controllerUrl",
        );
      }
    }
  });
  register("securityReview.refresh", refreshAll);
  register("securityReview.scanFile", () => {
    const uri = vscode.window.activeTextEditor?.document.uri;
    if (!uri) {
      void vscode.window.showInformationMessage("Security Review: no active file.");
      return;
    }
    return scanFile(uri);
  });
  register("securityReview.reviewFile", reviewFile);
  register("securityReview.reviewChanges", reviewChanges);
  register("securityReview.reviewDependencies", reviewDependencies);
  register("securityReview.reviewCodebase", () => reviewCodebase());
  register("securityReview.menu", showMenu);
  // Internal (not in the manifest): entry of the menu when no valid URL is set.
  register("securityReview.openSettings", () =>
    vscode.commands.executeCommand(
      "workbench.action.openSettings",
      "securityReview.controllerUrl",
    ),
  );
  register("securityReview.openListedFinding", openListedFinding);
  register("securityReview.showFindingDetails", showFindingDetails);
  register("securityReview.fixFinding", fixFinding);
  register("securityReview.showReport", showReport);
  context.subscriptions.push(
    vscode.languages.registerCodeActionsProvider({ scheme: "file" }, new FixProvider(), {
      providedCodeActionKinds: [vscode.CodeActionKind.QuickFix],
    }),
  );
  previews = new PreviewDocuments();
  context.subscriptions.push(
    previews,
    vscode.workspace.registerTextDocumentContentProvider(PREVIEW_SCHEME, previews),
  );
  findingsView = new FindingsProvider();
  findingsTree = vscode.window.createTreeView("securityReview.findings", {
    treeDataProvider: findingsView,
  });
  context.subscriptions.push(findingsTree);
  // The servers share the sign-in: one opens it, the others read it in the vault
  const signIn = () => runServerCommand(anyServer(), SERVER_COMMANDS.signIn);
  const signOut = () => runServerCommand(anyServer(), SERVER_COMMANDS.signOut);
  register("securityReview.signIn", signIn);
  register("securityReview.signOut", signOut);

  // Commands of the servers, registered once for all of them (see FolderClient)
  register(SERVER_COMMANDS.refresh, refreshAll);
  register(SERVER_COMMANDS.scanFile, (uri: string) => scanFile(vscode.Uri.parse(uri)));
  register(SERVER_COMMANDS.openFinding, (id: unknown) =>
    runServerCommand(anyServer(), SERVER_COMMANDS.openFinding, id),
  );
  register(SERVER_COMMANDS.signIn, signIn);
  register(SERVER_COMMANDS.signOut, signOut);

  registerMcpProvider(context);
  registerReviewOnCommit(context);

  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      const affected = (server: FolderServer) =>
        SERVER_KEYS.some((key) =>
          e.affectsConfiguration(`securityReview.${key}`, server.folder?.uri),
        );
      if ([...servers.values()].some(affected)) {
        void restart(context, affected);
      }
    }),
    // A new folder may change the server of the files that are open: all of them restart
    vscode.workspace.onDidChangeWorkspaceFolders(() => void restart(context)),
    vscode.window.onDidChangeActiveTextEditor(updateStatusBar),
  );
  await restart(context);
}


export async function deactivate(): Promise<void> {
  await Promise.all([...servers.values()].map(stopServer));
}
