import { accessSync, constants } from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import {
  LanguageClient,
  type LanguageClientOptions,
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
  validateServerUrl,
} from "./core";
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

let client: LanguageClient | undefined;
let output: vscode.LogOutputChannel;
let statusItem: vscode.StatusBarItem;
let restarting: Promise<void> = Promise.resolve();
/** Last `authenticated` of the running server (undefined: no status yet). */
let authenticated: boolean | undefined;
let findingsView: FindingsProvider;
let findingsTree: vscode.TreeView<ViewNode>;
/** Projects whose due codebase review was already notified in this session. */
const dueNotified = new Set<string>();
let previews: PreviewDocuments;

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
      // The windows share one sign-in: the server reads the vault before it renews the tokens.
      readSecret: true,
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
    if (client === next) {
      authenticated = status.authenticated;
    }
    const { text, tooltip, otherBranch } = formatStatus(status);
    setStatusText(text, tooltip.join("\n"), otherBranch !== undefined);
    notifyCodebaseReview(status);
    void loadFindings(next);
  });
  next.onRequest("secreview/storeSecret", (params: SecretParams) =>
    storeSecret(context.secrets, params),
  );
  next.onRequest("secreview/readSecret", (params: SecretParams) =>
    readSecret(context.secrets, params),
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
    authenticated = undefined;
    try {
      await previous?.stop();
    } catch (error) {
      output.warn(`Stopping the server: ${String(error)}`);
    }
    await startClient(context);
  });
  return restarting;
}

/** No server, or one that the language client does not start again (it crashed too often). */
function isStopped(): boolean {
  return !client || client.state === State.Stopped || client.state === State.StartFailed;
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

function setStatusText(text: string, tooltip: string, warn = false): void {
  statusItem.text = text;
  statusItem.tooltip = tooltip;
  // Findings of another branch than the current one: highlighted so they are not mistaken.
  statusItem.backgroundColor = warn
    ? new vscode.ThemeColor("statusBarItem.warningBackground")
    : undefined;
  statusItem.show();
}

async function runServerCommand(command: string, ...args: unknown[]): Promise<void> {
  if (!client || isStopped()) {
    await offerRestart();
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
  files: vscode.Uri[] = [],
  lines?: { start: number; end: number },
): Promise<void> {
  let prompt: string;
  try {
    prompt = buildMcpReviewPrompt(review, readSettings().project, {
      files: files.map((uri) => vscode.workspace.asRelativePath(uri, false)),
      lines,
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
  await requestMcpReview("security-review", files, lines);
}

async function reviewDependencies(uri?: vscode.Uri, uris?: vscode.Uri[]): Promise<void> {
  let files = (uri || uris ? selectedFiles(uri, uris) : []).filter((f) =>
    isDependencyFile(f.path),
  );
  if (files.length === 0) {
    // From the palette: the manifests and lockfiles of the workspace
    files = await vscode.workspace.findFiles(
      `**/{${DEPENDENCY_FILES.join(",")}}`,
      "**/{node_modules,.venv,venv,vendor,target,dist,build,.git}/**",
      MAX_REVIEW_FILES,
    );
  }
  if (files.length === 0) {
    void vscode.window.showInformationMessage(
      "Security Review: no manifest or lockfile found in the workspace.",
    );
    return;
  }
  await requestMcpReview("dependency-review", files);
}

/** Repository of the active file, else the only one, else the one the user picks. */
async function currentRepository(): Promise<string | undefined> {
  const api = await gitApi();
  const active = vscode.window.activeTextEditor?.document.uri;
  const roots = (api?.repositories ?? []).map(({ rootUri }) => rootUri);
  const root = (active && api?.getRepository(active)?.rootUri) ?? roots[0];
  if (!root) {
    // Without the Git extension, the agent finds the repository of the workspace itself
    return "";
  }
  if (roots.length < 2 || (active && api?.getRepository(active))) {
    return path.posix.basename(root.path);
  }
  const picked = await vscode.window.showQuickPick(
    roots.map((uri) => ({ label: path.posix.basename(uri.path), description: uri.fsPath })),
    { title: "Security Review: repository of the changes to review" },
  );
  return picked?.label;
}

/** Review of what a push would send, commits made by hand included. */
async function reviewChanges(): Promise<void> {
  const repository = await currentRepository();
  if (repository !== undefined) {
    const prompt = buildChangesReviewPrompt(readSettings().project, repository);
    await sendToAgent(prompt, reviewSettings().agent, true);
  }
}

async function reviewCodebase(): Promise<void> {
  const choice = await vscode.window.showWarningMessage(
    "Security Review: review the whole repository with the coding agent? It scans and reads every file: it takes time and agent usage.",
    { modal: true },
    "Review",
  );
  if (choice === "Review") {
    await requestMcpReview("codebase-review");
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
  const items = menuItems(isConfigured(), authenticated, isStopped());
  const picked = await vscode.window.showQuickPick(items, { title: "Security Review" });
  if (picked) {
    await vscode.commands.executeCommand(picked.command);
  }
}

/** Once per project and session: say that a review of the whole repository is due. */
function notifyCodebaseReview(status: Status): void {
  const line = codebaseReviewLine(status);
  const key = status.project ?? "";
  if (!line || dueNotified.has(key)) {
    return;
  }
  dueNotified.add(key);
  void vscode.window
    .showInformationMessage(`Security Review: ${line}.`, "Review the whole codebase")
    .then((choice) => (choice ? reviewCodebase() : undefined));
}

type ViewNode =
  | { kind: "group"; node: GroupNode }
  | { kind: "severity"; group: string; severity: string; findings: ListedFinding[] }
  | { kind: "finding"; finding: ListedFinding };

const SEVERITY_ICONS: Record<string, string> = {
  critical: "error",
  high: "error",
  medium: "warning",
  low: "info",
  info: "circle-outline",
};

/** View "Security Review": the open findings of the shown branch, by group and severity. */
class FindingsProvider implements vscode.TreeDataProvider<ViewNode> {
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.changed.event;
  private groups: GroupNode[] = [];
  findings: ListedFinding[] = [];
  branch = "";
  baseBranch: string | null = null;
  /** Project the language server read the findings of (empty: not known yet). */
  project = "";

  update(
    findings: ListedFinding[],
    branch: string,
    baseBranch: string | null = null,
    project = "",
  ): void {
    this.project = project;
    this.baseBranch = baseBranch;
    this.findings = findings;
    this.groups = groupFindings(findings);
    this.branch = branch;
    this.changed.fire();
  }

  getChildren(element?: ViewNode): ViewNode[] {
    if (!element) {
      return this.groups.map((node) => ({ kind: "group", node }));
    }
    if (element.kind === "group") {
      return element.node.severities.map((s) => ({
        kind: "severity",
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

  getTreeItem(element: ViewNode): vscode.TreeItem {
    if (element.kind === "group") {
      const item = new vscode.TreeItem(
        `${element.node.label} (${element.node.count})`,
        element.node.count
          ? vscode.TreeItemCollapsibleState.Expanded
          : vscode.TreeItemCollapsibleState.None,
      );
      item.iconPath = new vscode.ThemeIcon(element.node.group === "dependency" ? "package" : "code");
      return item;
    }
    if (element.kind === "severity") {
      const label = element.severity[0].toUpperCase() + element.severity.slice(1);
      const item = new vscode.TreeItem(
        `${label} (${element.findings.length})`,
        vscode.TreeItemCollapsibleState.Collapsed,
      );
      item.id = `${element.group}/${element.severity}`;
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
async function loadFindings(languageClient: LanguageClient): Promise<void> {
  try {
    const listing = await languageClient.sendRequest<{
      project?: string | null;
      shownBranch?: string | null;
      baseBranch?: string | null;
      findings?: ListedFinding[];
    }>("secreview/findings");
    const findings = Array.isArray(listing?.findings) ? listing.findings : [];
    const shown = listing?.shownBranch ?? "";
    const base = listing?.baseBranch ?? null;
    findingsView.update(findings, shown, base, reportProject(listing?.project, ""));
    findingsTree.description = branchLabel(shown, base);
    await vscode.commands.executeCommand("setContext", "securityReview.findingsView", true);
  } catch (error) {
    output.info(`Findings view unavailable (security-review-ci 14.5.0 or later): ${String(error)}`);
    await vscode.commands.executeCommand("setContext", "securityReview.findingsView", false);
  }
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
function findingOf(arg?: ViewNode | ListedFinding): ListedFinding | undefined {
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
  if (!client || isStopped()) {
    await offerRestart();
    return;
  }
  const settings = readSettings();
  const content = findingsReport(findingsView.findings, {
    project: reportProject(findingsView.project, settings.project),
    branch: findingsView.branch,
    baseBranch: findingsView.baseBranch,
    date: new Date(),
    controllerUrl: settings.controllerUrl,
  });
  await previews.show("security-review-report.md", content);
}

/** Hand a finding to the coding agent, which explains it and proposes a fix. */
async function fixFinding(arg?: ViewNode | ListedFinding): Promise<void> {
  const finding = findingOf(arg);
  if (!finding) {
    return;
  }
  let prompt: string;
  try {
    prompt = buildFixPrompt(finding, readSettings().project);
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
  const prompt = buildReviewPrompt(shas, readSettings().project, name);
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
      if (key === REFRESH_TOKEN_KEY && client?.isRunning()) {
        client.sendNotification("secreview/secretChanged", {}).catch((error: unknown) => {
          output.warn(`secreview/secretChanged: ${String(error)}`);
        });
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
  register("securityReview.restartServer", () => restart(context));
  register("securityReview.refresh", () => runServerCommand("secreview.refresh"));
  register("securityReview.scanFile", () => {
    const uri = vscode.window.activeTextEditor?.document.uri;
    if (!uri) {
      void vscode.window.showInformationMessage("Security Review: no active file.");
      return;
    }
    return runServerCommand("secreview.scanFile", uri.toString());
  });
  register("securityReview.reviewFile", reviewFile);
  register("securityReview.reviewChanges", reviewChanges);
  register("securityReview.reviewDependencies", reviewDependencies);
  register("securityReview.reviewCodebase", reviewCodebase);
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
  register("securityReview.signIn", () => runServerCommand("secreview.signIn"));
  register("securityReview.signOut", () => runServerCommand("secreview.signOut"));

  registerMcpProvider(context);
  registerReviewOnCommit(context);

  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (SERVER_KEYS.some((key) => e.affectsConfiguration(`securityReview.${key}`))) {
        void restart(context);
      }
    }),
  );
  await restart(context);
}


export async function deactivate(): Promise<void> {
  await client?.stop();
  client = undefined;
}
