// Pure helpers (no VS Code import): unit-tested without launching the editor.

/** Minimum version of `security-review-ci` this extension works with (pyproject.toml version). */
export const MIN_SERVER_VERSION = "15.3.0";

export const LOOPBACK_HOSTS = ["127.0.0.1", "localhost", "::1", "[::1]"];

export const SEVERITIES = ["info", "low", "medium", "high", "critical"] as const;
export type Severity = (typeof SEVERITIES)[number];

export interface Settings {
  controllerUrl: string;
  mcpUrl: string;
  project: string;
  scanOnSave: boolean;
  minSeverity: Severity;
  refreshMinutes: number;
  fallbackBranch: string;
  serverPath: string;
}

/** Normalize a comma-separated fallback branch list for the server. */
export function normalizeFallbackBranches(input: string): string {
  return [...new Set(input.split(",").map((branch) => branch.trim()).filter(Boolean))].join(",");
}

/**
 * Validate a server URL like the Python client (`controller_endpoint`): http(s) only, no
 * credentials, plain HTTP only on loopback. Returns the normalized base URL (without the
 * trailing slash nor the `/ui`, `/api/v1`, `/api` suffix when `stripApi` is set).
 * Throws an Error with a message that never contains the URL (it may hold credentials).
 */
export function validateServerUrl(raw: string, stripApi = true): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new Error("Invalid URL (expected https://host[:port])");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("Invalid URL (expected https://host[:port])");
  }
  if (url.username || url.password) {
    throw new Error("The URL must not contain credentials");
  }
  if (url.protocol === "http:" && !LOOPBACK_HOSTS.includes(url.hostname)) {
    throw new Error("Plain HTTP is only allowed on a loopback address");
  }
  let path = url.pathname.replace(/\/+$/, "");
  if (stripApi) {
    for (const suffix of ["/ui", "/api/v1", "/api"]) {
      if (path.endsWith(suffix)) {
        path = path.slice(0, -suffix.length);
      }
    }
  }
  return `${url.protocol}//${url.host}${path}`;
}

export interface LaunchInput {
  serverPath: string;
  controllerUrl: string;
  /** Whether `security-review-ci` is found on the PATH. */
  ciOnPath: boolean;
}

export interface Launch {
  command: string;
  args: string[];
}

/** Resolve the command that starts the LSP server. The token never appears here. */
export function resolveLaunch(input: LaunchInput): Launch {
  const serverPath = input.serverPath.trim();
  if (serverPath) {
    return { command: serverPath, args: ["lsp"] };
  }
  if (input.ciOnPath) {
    return { command: "security-review-ci", args: ["lsp"] };
  }
  const args: string[] = [];
  if (input.controllerUrl.trim()) {
    const base = validateServerUrl(input.controllerUrl);
    args.push("--find-links", `${base}/api/ci-client/`);
  }
  args.push("--from", "security-review-ci", "security-review-ci", "lsp");
  return { command: "uvx", args };
}

/**
 * Value of a setting that an opened repository must not choose (it decides where the token goes):
 * the user settings, overridden by those of the remote. The workspace values are ignored. The
 * "machine" scope would do the same, but a remote window then ignores the local user settings.
 */
export function userSetting(inspected: { globalValue?: unknown } | undefined): string {
  const value = inspected?.globalValue;
  return typeof value === "string" ? value.trim() : "";
}

/** Compare dotted numeric versions (`14.1.0`, pre-release suffixes ignored): <0, 0 or >0. */
export function compareVersions(a: string, b: string): number {
  const parse = (v: string): number[] =>
    v
      .trim()
      .replace(/^v/, "")
      .split(/[-+]/)[0]
      .split(".")
      .map((n) => Number.parseInt(n, 10) || 0);
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) {
      return diff;
    }
  }
  return 0;
}

export function isServerTooOld(version: string | undefined, min = MIN_SERVER_VERSION): boolean {
  return !version || compareVersions(version, min) < 0;
}

export interface Status {
  project?: string;
  branch?: string | null;
  shownBranch?: string | null;
  /** Branch whose findings are inherited (absent: older server, null: none). */
  baseBranch?: string | null;
  /** How the base branch was chosen (absent: older server). */
  baseSource?: "auto" | "setting" | null;
  /** Shown findings that come from reports of other branches (absent: older server). */
  inheritedFindings?: number | null;
  /** Inherited findings that a later scan of the current branch no longer found. */
  fixedOnBranch?: number | null;
  /** Open findings of other branches that are not shown. */
  hiddenFindings?: number | null;
  findings?: number;
  gate?: { passed: boolean; failOn?: string; blocking?: number } | null;
  authenticated?: boolean;
  error?: string | null;
  /** Review of the whole repository asked on the project (absent: server without it). */
  codebaseReview?: {
    due?: boolean;
    reasons?: string[];
    lastReviewAt?: string | null;
  } | null;
  /** Diff-aware New Code verdict of HEAD, as the pipeline applied it (absent: server without it). */
  newCode?: {
    passed: boolean;
    headCommit?: string;
    blocking?: number;
    new?: number;
    existing?: number;
    indeterminate?: number;
    baseFallback?: boolean;
    evaluatedAt?: string | null;
  } | null;
  /** Every open finding by group and severity (absent: server without it). */
  summary?: Summary | null;
}

/** Tooltip line of a due codebase review, undefined when none is due. */
export function codebaseReviewLine(status: Status): string | undefined {
  const review = status.codebaseReview;
  if (!review?.due) {
    return undefined;
  }
  const reasons = (review.reasons ?? [])
    .map((r) => (r === "requested" ? "asked by a person" : r === "interval" ? "periodic" : ""))
    .filter(Boolean);
  const last = review.lastReviewAt ? review.lastReviewAt.slice(0, 10) : "never";
  return (
    `Full codebase review due${reasons.length ? ` (${reasons.join(", ")})` : ""}, ` +
    `last one: ${last}`
  );
}

/**
 * Tooltip line of the diff-aware New Code verdict of HEAD (the gate of the pre-push hook and of
 * pull requests, which the historical gate may contradict), undefined when HEAD was not evaluated.
 */
export function newCodeLine(status: Status): string | undefined {
  const verdict = status.newCode;
  if (!verdict) {
    return undefined;
  }
  const head = verdict.headCommit ? ` (HEAD ${verdict.headCommit.slice(0, 7)})` : "";
  const state = verdict.passed ? "passed" : `blocked (${verdict.blocking ?? 0} blocking)`;
  const counts =
    `${verdict.new ?? 0} new, ${verdict.existing ?? 0} existing, ` +
    `${verdict.indeterminate ?? 0} indeterminate`;
  const fallback = verdict.baseFallback ? ", compared with an older scanned commit" : "";
  return `New Code${head}: ${state}, ${counts}${fallback}`;
}

/** Branch whose findings are shown when it is not the current one (fallback), else undefined. */
export function otherShownBranch(status: Status): string | undefined {
  return status.shownBranch && status.shownBranch !== status.branch
    ? status.shownBranch
    : undefined;
}

/** Base branch to show next to the current one, undefined when there is none to show. */
export function inheritedBase(branch?: string | null, baseBranch?: string | null): string | undefined {
  return branch && baseBranch && baseBranch !== branch ? baseBranch : undefined;
}

/** `feat/x \u2190 dev` when the findings of a base branch are inherited, else the branch alone. */
export function branchLabel(branch?: string | null, baseBranch?: string | null): string {
  const base = inheritedBase(branch, baseBranch);
  return base ? `${branch} \u2190 ${base}` : (branch ?? "");
}

function count(n: number | null | undefined): number {
  return typeof n === "number" && Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
}

/** Tooltip lines about the inherited findings (none for a server that does not send them). */
export function inheritanceLines(status: Status): string[] {
  const lines: string[] = [];
  const base = inheritedBase(status.branch, status.baseBranch);
  const inherited = count(status.inheritedFindings);
  if (base && inherited > 0) {
    const how =
      status.baseSource === "setting"
        ? "from the fallbackBranch setting"
        : status.baseSource === "auto"
          ? "detected from git history"
          : undefined;
    lines.push(
      `${inherited} finding${inherited > 1 ? "s" : ""} inherited from ${base}${how ? ` (${how})` : ""}`,
    );
  } else if (base) {
    lines.push(`Base branch: ${base}`);
  }
  const fixed = count(status.fixedOnBranch);
  if (fixed > 0) {
    lines.push(
      `${fixed} probably fixed on ${status.branch ?? "this branch"} (no longer found by its last scan: propose them as fixed)`,
    );
  }
  const hidden = count(status.hiddenFindings);
  if (hidden > 0) {
    lines.push(`${hidden} open finding${hidden > 1 ? "s" : ""} of other branches not shown`);
  }
  return lines;
}

/** Marks of a finding of the view: inherited from another branch, probably fixed here. */
export function findingMarks(finding: ListedFinding): string[] {
  const marks: string[] = [];
  if (finding.inherited) {
    marks.push(finding.branch ? `inherited from ${finding.branch}` : "inherited");
  }
  if (finding.fixedOnBranchAt) {
    marks.push("probably fixed on this branch");
  }
  return marks;
}

/**
 * Status bar text and tooltip lines for a `secreview/status` notification. `otherBranch` is
 * set when the findings come from another branch than the current one: the text names it, so
 * that the count is not read as the findings of the current branch.
 */
export function formatStatus(status: Status): {
  text: string;
  tooltip: string[];
  otherBranch?: string;
} {
  const code = status.summary ? describeCounts(status.summary.code) : undefined;
  const deps = status.summary ? describeCounts(status.summary.dependency) : undefined;
  const count =
    code && deps ? `${code.total} \u00b7 $(package) ${deps.total}` : `${status.findings ?? 0}`;
  let gate = "";
  if (status.gate) {
    gate = status.gate.passed ? " \u2713" : ` \u2717 ${status.gate.blocking ?? 0}`;
  }
  const otherBranch = otherShownBranch(status);
  const base = inheritedBase(status.branch, status.baseBranch);
  const from = base
    ? ` $(git-branch) ${branchLabel(status.branch, base)}`
    : otherBranch
      ? ` $(git-branch) ${otherBranch}`
      : "";
  const due = codebaseReviewLine(status);
  const newCode = status.newCode ? ` \u00b7 NC ${status.newCode.passed ? "\u2713" : "\u2717"}` : "";
  const text =
    `$(shield) secreview: ${count}${gate}${newCode}${from}${due ? " $(search) review due" : ""}` +
    `${status.error ? " $(warning)" : ""}`;
  const tooltip = [`Project: ${status.project ?? "?"}`, `Branch: ${status.branch ?? "?"}`];
  if (code && deps) {
    tooltip.push(
      `Code: ${code.total}${code.detail ? ` (${code.detail})` : ""}`,
      `Dependencies: ${deps.total}${deps.detail ? ` (${deps.detail})` : ""}`,
      `Shown in the editor: ${status.findings ?? 0} (Minimum severity, files present locally)`,
    );
  }
  if (due) {
    tooltip.push(`${due}: click, then "Review the whole codebase"`);
  }
  tooltip.push(...inheritanceLines(status));
  if (otherBranch) {
    tooltip.push(
      `No report for branch ${status.branch ?? "HEAD"}: findings shown from branch ${otherBranch}.`,
      "Lines of files changed since that report are only hints (not listed in Problems).",
    );
  }
  if (status.gate) {
    tooltip.push(
      status.gate.passed
        ? "Gate: passed"
        : `Gate: blocked (${status.gate.blocking ?? 0} blocking, fail on ${status.gate.failOn ?? "?"})`,
    );
  }
  const verdict = newCodeLine(status);
  if (verdict) {
    tooltip.push(verdict);
  }
  if (status.authenticated === false) {
    tooltip.push('Not signed in: click, then "Sign in" or "Set token"');
  }
  if (status.error) {
    tooltip.push(`Error: ${status.error}`);
  }
  return { text, tooltip, otherBranch };
}

export interface MenuItem {
  label: string;
  command: string;
}

/**
 * Entries of the status bar menu. The findings and the reviews need a connection: without a
 * valid Controller server URL the menu only opens the settings, when the language server is
 * stopped it only restarts it, and when the server says that it is not signed in, it only
 * offers the sign-in.
 */
export function menuItems(
  configured: boolean,
  authenticated?: boolean,
  stopped = false,
): MenuItem[] {
  if (!configured) {
    return [
      { label: "$(gear) Set the Controller server URL", command: "securityReview.openSettings" },
    ];
  }
  if (stopped) {
    return [{ label: "$(debug-restart) Restart server", command: "securityReview.restartServer" }];
  }
  if (authenticated === false) {
    return [
      { label: "$(sign-in) Sign in", command: "securityReview.signIn" },
      { label: "$(key) Set token", command: "securityReview.setToken" },
    ];
  }
  return [
    { label: "$(refresh) Refresh findings", command: "securityReview.refresh" },
    { label: "$(file-code) Security review of the current file", command: "securityReview.reviewFile" },
    {
      label: "$(git-commit) Review my changes before the push",
      command: "securityReview.reviewChanges",
    },
    { label: "$(package) Dependency review", command: "securityReview.reviewDependencies" },
    { label: "$(search) Review the whole codebase", command: "securityReview.reviewCodebase" },
    { label: "$(file-text) Report of the findings", command: "securityReview.showReport" },
  ];
}

// DEPRECATED(remove-in=2.0.0): the setting reviewOnCommit, with REVIEW_ON_COMMIT, ReviewOnCommit,
// MAX_REVIEW_COMMITS and buildReviewPrompt. Replaced by buildChangesReviewPrompt.
export const REVIEW_ON_COMMIT = ["off", "ask", "auto"] as const;
export type ReviewOnCommit = (typeof REVIEW_ON_COMMIT)[number];
export const REVIEW_AGENTS = ["copilot", "claude-code"] as const;
export type ReviewAgent = (typeof REVIEW_AGENTS)[number];

/** Full SHA-1 or SHA-256 of a commit. */
export const SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
/** Name of a project or repository that is safe in a request to the agent. */
const SAFE_NAME = /^[A-Za-z0-9._-]{1,100}$/;

/** Most commits named in one review request. */
export const MAX_REVIEW_COMMITS = 20;

/**
 * Request sent to the coding agent to review commits (oldest first) with the Security Review
 * MCP server. Only the validated SHAs, the project setting and the checked folder name of the
 * repository go in: never the commit message nor any text of the files, which could carry
 * instructions for the agent.
 */
export function buildReviewPrompt(shas: string[], project: string, repository = ""): string {
  if (shas.length === 0 || shas.some((sha) => !SHA.test(sha))) {
    throw new Error("Invalid commit SHA");
  }
  const listed = shas.slice(-MAX_REVIEW_COMMITS);
  const last = listed[listed.length - 1];
  const name = SAFE_NAME.test(project.trim()) ? project.trim() : "the name of the repository";
  const where = SAFE_NAME.test(repository) ? ` of the repository \`${repository}\`` : "";
  const what =
    listed.length === 1 ? `commit ${last}${where}` : `the last ${listed.length} commits${where}`;
  return (
    `Security review of ${what}: read the change with \`git show ${listed.join(" ")}\`` +
    `${where ? " in this repository" : ""}, then follow ` +
    "the `security-review` prompt of the Security Review MCP server on it (`request_project`, " +
    "`scan_code` on each changed file, `get_review_checklist`), and call `save_security_report` " +
    `once with project ${name}, the current branch and commit ${last}.`
  );
}

/**
 * Request sent to the coding agent to review everything that a push would send, and what is not
 * committed yet. Only the project setting and the checked folder name of the repository go in:
 * the agent reads the changes itself.
 */
export function buildChangesReviewPrompt(project: string, repository = ""): string {
  const name = SAFE_NAME.test(project.trim()) ? project.trim() : "the name of the repository";
  const where = SAFE_NAME.test(repository) ? ` of the repository \`${repository}\`` : "";
  return (
    `Security review of my changes before the push${where}: read in depth the whole change, all ` +
    "commits together (`git diff @{upstream}...HEAD`, or against the default branch without an " +
    "upstream) and what is not committed yet (`git status`, `git diff HEAD`), then follow the " +
    "`security-review` prompt of the Security Review MCP server on it (`request_project` first, " +
    `then \`scan_changes\`), and call \`save_security_report\` once with project ${name}, the ` +
    "current branch and the commit of HEAD. Do not push."
  );
}

/** Reviews of the Security Review MCP server that the editor can hand to the coding agent. */
export const MCP_REVIEWS = ["security-review", "dependency-review", "codebase-review"] as const;
export type McpReview = (typeof MCP_REVIEWS)[number];

/** Manifests and lockfiles offered to the `dependency-review` prompt (file names). */
export const DEPENDENCY_FILES = [
  "package.json",
  "package-lock.json",
  "npm-shrinkwrap.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "pyproject.toml",
  "uv.lock",
  "poetry.lock",
  "Pipfile",
  "Pipfile.lock",
  "requirements.txt",
  "pom.xml",
  "build.gradle",
  "build.gradle.kts",
  "gradle.lockfile",
  "go.mod",
  "go.sum",
  "Cargo.toml",
  "Cargo.lock",
  "composer.json",
  "composer.lock",
  "Gemfile",
  "Gemfile.lock",
  "packages.lock.json",
  "Directory.Packages.props",
] as const;

/** Most files named in one review request. */
export const MAX_REVIEW_FILES = 20;

// Workspace-relative path: letters, digits, space and . _ - + @ ( ) separated by "/".
const SAFE_PATH = /^[\p{L}\p{N} ._+@()-]+(\/[\p{L}\p{N} ._+@()-]+)*$/u;

/** Whether a file name is a manifest or a lockfile of `DEPENDENCY_FILES`. */
export function isDependencyFile(path: string): boolean {
  const name = path.split(/[\\/]/).at(-1) ?? "";
  return (DEPENDENCY_FILES as readonly string[]).includes(name);
}

/**
 * Workspace-relative path checked before it goes into a request to the agent: no absolute
 * path, no `..`, no backtick, quote, newline or other character that could carry an
 * instruction. Throws an Error otherwise.
 */
export function safeReviewPath(path: string): string {
  const relative = path.replace(/\\/g, "/");
  if (
    relative.length > 300 ||
    !SAFE_PATH.test(relative) ||
    relative.split("/").some((part) => part === "." || part === ".." || part.trim() !== part)
  ) {
    throw new Error("Unsupported file name for a review request");
  }
  return relative;
}

export interface ReviewTarget {
  /** Workspace-relative paths (none for `codebase-review`). */
  files?: string[];
  /** 1-based lines of a selection in the single file. */
  lines?: { start: number; end: number };
  /** Directory name of the repository, when the window has several folders. */
  repository?: string;
}

/**
 * Request sent to the coding agent to run a review prompt of the Security Review MCP server.
 * Only the prompt name, the project setting, checked paths and line numbers go in: never the
 * content of a file, which could carry instructions for the agent (it reads the files itself).
 */
export function buildMcpReviewPrompt(
  review: McpReview,
  project: string,
  target: ReviewTarget = {},
): string {
  const name = /^[A-Za-z0-9._-]{1,100}$/.test(project.trim())
    ? project.trim()
    : "the name of the repository";
  const save =
    `and call \`save_security_report\` once with project ${name} and the current branch.`;
  if (review === "codebase-review") {
    // Only a review of the default branch meets a codebase review asked on the project
    const which = SAFE_NAME.test(target.repository ?? "") ? ` \`${target.repository}\`` : "";
    return (
      `Security review of the whole repository${which}: ` +
      "follow the `codebase-review` prompt of the " +
      "Security Review MCP server (it starts with `request_project`) on the default branch " +
      "(the one `request_project` returns, else `git symbolic-ref --short " +
      "refs/remotes/origin/HEAD`), checked out up to date with its remote: ask me before " +
      "switching branch if the working tree has changes. " +
      `Call \`save_security_report\` once with project ${name} and that default branch.`
    );
  }
  const files = (target.files ?? []).map(safeReviewPath);
  if (files.length === 0) {
    throw new Error("No file to review");
  }
  if (files.length > MAX_REVIEW_FILES) {
    throw new Error(`At most ${MAX_REVIEW_FILES} files per review request`);
  }
  let what = files.map((file) => `\`${file}\``).join(", ");
  const lines = target.lines;
  if (lines && files.length === 1) {
    const start = Math.max(1, Math.trunc(lines.start));
    const end = Math.max(start, Math.trunc(lines.end));
    what = `lines ${start}-${end} of ${what}`;
  }
  if (review === "dependency-review") {
    return (
      `Dependency review of ${what}: follow the \`dependency-review\` prompt of the Security ` +
      `Review MCP server on these files (\`request_project\` first), ${save}`
    );
  }
  return (
    `Security review of ${what}: read the code, then follow the \`security-review\` prompt of ` +
    `the Security Review MCP server on it (\`request_project\` first), ${save}`
  );
}

export const FINDING_GROUPS = ["code", "dependency"] as const;
export type FindingGroup = (typeof FINDING_GROUPS)[number];
export type Summary = Partial<Record<FindingGroup, Partial<Record<Severity, number>>>>;

/** An open finding of `secreview/findings`. */
export interface ListedFinding {
  id?: number | null;
  title?: string;
  severity?: string;
  category?: string;
  ruleId?: string;
  file?: string | null;
  line?: number | null;
  uri?: string | null;
  url?: string | null;
  description?: string | null;
  evidence?: string | null;
  recommendation?: string | null;
  cwe?: string | null;
  owasp?: string | null;
  reportId?: number | null;
  /** Branch of its report (absent: older server). */
  branch?: string | null;
  /** Its report is of another branch than the current one (not a report without branch). */
  inherited?: boolean;
  /** Date of the scan of the current branch that no longer found it. */
  fixedOnBranchAt?: string | null;
}

/** Total and `2 high, 6 medium` (worst first, zeros left out) of a group of the summary. */
export function describeCounts(counts: Partial<Record<Severity, number>> = {}): {
  total: number;
  detail: string;
} {
  const parts: string[] = [];
  let total = 0;
  for (const severity of [...SEVERITIES].reverse()) {
    const n = Math.max(0, Math.trunc(counts[severity] ?? 0));
    total += n;
    if (n > 0) {
      parts.push(`${n} ${severity}`);
    }
  }
  return { total, detail: parts.join(", ") };
}

export interface SeverityNode {
  severity: Severity;
  findings: ListedFinding[];
}

export interface GroupNode {
  group: FindingGroup;
  label: string;
  count: number;
  severities: SeverityNode[];
}

/** Findings of the view by group (Code, Dependencies), then by severity, worst first. */
export function groupFindings(findings: ListedFinding[]): GroupNode[] {
  return FINDING_GROUPS.map((group) => {
    const inGroup = findings.filter(
      (f) => (f.category === "dependency" ? "dependency" : "code") === group,
    );
    const severities = [...SEVERITIES]
      .reverse()
      .map((severity) => ({
        severity,
        findings: inGroup.filter(
          (f) => ((SEVERITIES as readonly string[]).includes(f.severity ?? "") ? f.severity : "medium") === severity,
        ),
      }))
      .filter((node) => node.findings.length > 0);
    return {
      group,
      label: group === "dependency" ? "Dependencies" : "Code",
      count: inGroup.length,
      severities,
    };
  });
}

/** `app/db.py:42`, or the rule when the finding has no file. */
export function findingLocation(finding: ListedFinding): string {
  if (finding.file) {
    return finding.line ? `${finding.file}:${finding.line}` : finding.file;
  }
  return finding.ruleId ?? "";
}

/**
 * Link of a finding that the editor may open: only a page of the Controller server the
 * extension is configured with (the server sends it, but the editor checks it).
 */
export function findingLink(url: string | null | undefined, controllerUrl: string): string | undefined {
  if (!url || !controllerUrl) {
    return undefined;
  }
  let base: string;
  try {
    base = validateServerUrl(controllerUrl);
  } catch {
    return undefined;
  }
  return url.startsWith(`${base}/ui/`) ? url : undefined;
}

/** Text shown as is in Markdown: special characters escaped, so no link, image nor HTML. */
export function escapeMarkdown(text: string): string {
  return text.replace(/([\\`*_{}[\]()#+\-.!|<>~])/g, "\\$1");
}

function codeBlock(text: string): string {
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${fence}\n${text}\n${fence}`;
}

/**
 * Explanation of a finding in Markdown: severity, rule, CWE (link to MITRE), OWASP, why it
 * matters, the excerpt, how to fix it. Its text is escaped; the only links are the CWE one
 * (checked) and the page of the finding when `link` is given (checked by `findingLink`).
 */
export function findingMarkdown(finding: ListedFinding, link?: string): string {
  const severity = finding.severity ?? "medium";
  const head = [`**${severity[0].toUpperCase()}${severity.slice(1)}**`];
  if (finding.ruleId) {
    head.push(`\`${finding.ruleId.replace(/`/g, "")}\``);
  }
  if (finding.cwe && /^CWE-\d{1,6}$/.test(finding.cwe)) {
    head.push(`[${finding.cwe}](https://cwe.mitre.org/data/definitions/${finding.cwe.slice(4)}.html)`);
  }
  if (finding.owasp) {
    head.push(escapeMarkdown(finding.owasp));
  }
  const parts = [head.join(" \u00b7 "), `### ${escapeMarkdown(finding.title || finding.ruleId || "Finding")}`];
  const where = findingLocation(finding);
  if (where) {
    parts.push(escapeMarkdown(where));
  }
  const marks = findingMarks(finding);
  if (marks.length) {
    parts.push(`*${escapeMarkdown(marks.join(" \u00b7 "))}*`);
  }
  if (finding.description) {
    parts.push(`**Why it matters**: ${escapeMarkdown(finding.description)}`);
  }
  if (finding.evidence) {
    parts.push(`**Excerpt**\n\n${codeBlock(finding.evidence)}`);
  }
  if (finding.recommendation) {
    parts.push(`**How to fix**: ${escapeMarkdown(finding.recommendation)}`);
  }
  if (link) {
    parts.push(`[Open in Security Review](${link})`);
  }
  return parts.join("\n\n");
}

const RULE = /^[A-Za-z0-9._:-]{1,60}$/;

/**
 * Title of the "Fix with the agent" quick fix: it names the rule, so that the light bulb of a line
 * with several findings tells which one each action fixes.
 */
export function fixActionTitle(finding: ListedFinding): string {
  return finding.ruleId && RULE.test(finding.ruleId)
    ? `Fix ${finding.ruleId} with the agent`
    : "Fix with the agent";
}

/**
 * Request sent to the coding agent to explain and fix a finding. Only checked ids, the rule,
 * a checked path and the line go in: never the text of the finding (description, excerpt...),
 * which could carry instructions for the agent; the agent reads it with the MCP server.
 */
export function buildFixPrompt(finding: ListedFinding, project: string): string {
  const id = finding.id;
  const report = finding.reportId;
  if (!Number.isInteger(id) || !Number.isInteger(report) || (id as number) <= 0 || (report as number) <= 0) {
    throw new Error("This finding has no id to hand to the agent");
  }
  const name = /^[A-Za-z0-9._-]{1,100}$/.test(project.trim())
    ? project.trim()
    : "the name of the repository";
  const where: string[] = [];
  if (finding.ruleId && RULE.test(finding.ruleId)) {
    where.push(`rule \`${finding.ruleId}\``);
  }
  if (finding.file) {
    try {
      const line = Number.isInteger(finding.line) && (finding.line as number) > 0 ? ` line ${finding.line}` : "";
      where.push(`\`${safeReviewPath(finding.file)}\`${line}`);
    } catch {
      // unsafe path: the agent finds the file in the report
    }
  }
  return (
    `Fix finding ${id} of report ${report} of project ${name}` +
    `${where.length ? ` (${where.join(", ")})` : ""}: read it with \`get_security_report\` of the ` +
    `Security Review MCP server (report ${report}), read the code, explain the issue to me, then ` +
    "propose a minimal fix of the code. Do not change the status of the finding; once the fix is " +
    "in, you may propose `fixed` with `propose_finding_status`."
  );
}

/**
 * Project named by the report: the one the language server read the findings of (the setting,
 * else the name of the repository), the setting when the server did not say it.
 */
export function reportProject(listed: unknown, setting: string): string {
  return typeof listed === "string" && listed.trim() ? listed.trim() : setting;
}

export interface ReportContext {
  /** Project of the findings (empty: not known). */
  project: string;
  /** Branch whose findings are listed. */
  branch: string;
  /** Base branch whose findings are inherited (absent: none). */
  baseBranch?: string | null;
  /** Date of the report (written `YYYY-MM-DD HH:MM UTC`). */
  date: Date;
  /** Controller server, to keep only the links to its pages. */
  controllerUrl: string;
}

/**
 * Report of the open findings in Markdown: a summary by group and severity, then the explanation
 * of each finding (`findingMarkdown`), worst first. The text of the findings is escaped.
 */
export function findingsReport(findings: ListedFinding[], context: ReportContext): string {
  const groups = groupFindings(findings);
  const severities = [...SEVERITIES].reverse();
  const cap = (s: string) => s[0].toUpperCase() + s.slice(1);
  const lines = [
    "# Security Review report",
    "",
    `- Project: ${context.project ? escapeMarkdown(context.project) : "(name of the repository)"}`,
    `- Branch: ${context.branch ? escapeMarkdown(branchLabel(context.branch, context.baseBranch)) : "(current)"}`,
    `- Date: ${context.date.toISOString().slice(0, 16).replace("T", " ")} UTC`,
    `- Open findings: ${findings.length}`,
    "",
    "## Summary",
    "",
    `| Group | ${severities.map(cap).join(" | ")} | Total |`,
    `|---|${severities.map(() => "---:").join("|")}|---:|`,
  ];
  for (const group of groups) {
    const counts = severities.map(
      (s) => group.severities.find((node) => node.severity === s)?.findings.length ?? 0,
    );
    lines.push(`| ${group.label} | ${counts.join(" | ")} | ${group.count} |`);
  }
  for (const group of groups) {
    if (group.count === 0) {
      continue;
    }
    lines.push("", `## ${group.label} (${group.count})`);
    for (const node of group.severities) {
      lines.push("", `### ${cap(node.severity)} (${node.findings.length})`);
      for (const finding of node.findings) {
        lines.push(
          "",
          findingMarkdown(finding, findingLink(finding.url, context.controllerUrl)).replace(
            /^### /m,
            "#### ",
          ),
          "",
          "---",
        );
      }
    }
  }
  if (findings.length === 0) {
    lines.push("", "No open finding.");
  }
  return `${lines.join("\n")}\n`;
}
