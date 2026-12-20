// Pure helpers (no VS Code import): unit-tested without launching the editor.

/** Minimum version of `security-review-ci` this extension works with (pyproject.toml version). */
export const MIN_SERVER_VERSION = "14.2.2";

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
  findings?: number;
  gate?: { passed: boolean; failOn?: string; blocking?: number } | null;
  authenticated?: boolean;
  error?: string | null;
}

/** Branch whose findings are shown when it is not the current one (fallback), else undefined. */
export function otherShownBranch(status: Status): string | undefined {
  return status.shownBranch && status.shownBranch !== status.branch
    ? status.shownBranch
    : undefined;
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
  const count = status.findings ?? 0;
  let gate = "";
  if (status.gate) {
    gate = status.gate.passed ? " \u2713" : ` \u2717 ${status.gate.blocking ?? 0}`;
  }
  const otherBranch = otherShownBranch(status);
  const from = otherBranch ? ` $(git-branch) ${otherBranch}` : "";
  const text = `$(shield) secreview: ${count}${gate}${from}${status.error ? " $(warning)" : ""}`;
  const tooltip = [`Project: ${status.project ?? "?"}`, `Branch: ${status.branch ?? "?"}`];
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
  if (status.authenticated === false) {
    tooltip.push('Not authenticated: run "Security Review: Set token"');
  }
  if (status.error) {
    tooltip.push(`Error: ${status.error}`);
  }
  return { text, tooltip, otherBranch };
}

export const REVIEW_ON_COMMIT = ["off", "ask", "auto"] as const;
export type ReviewOnCommit = (typeof REVIEW_ON_COMMIT)[number];
export const REVIEW_AGENTS = ["copilot", "claude-code"] as const;
export type ReviewAgent = (typeof REVIEW_AGENTS)[number];

const SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

/**
 * SHA of the commit recorded by the last line of `.git/logs/HEAD` when that line is a commit
 * (`commit`, `commit (amend)`, `commit (initial)`, `commit (merge)`), `undefined` otherwise
 * (checkout, pull, rebase, reset...). Reflog line: `<old> <new> <who> <time> <tz>\t<message>`.
 */
export function commitFromReflog(reflog: string): string | undefined {
  const lines = reflog.split("\n").filter((line) => line.trim());
  const last = lines.at(-1);
  if (!last) {
    return undefined;
  }
  const tab = last.indexOf("\t");
  if (tab < 0 || !/^commit( \((amend|initial|merge)\))?:/.test(last.slice(tab + 1))) {
    return undefined;
  }
  const sha = last.split(" ")[1];
  return sha && SHA.test(sha) ? sha : undefined;
}

/**
 * Request sent to the coding agent to review a commit with the Security Review MCP server.
 * Only the validated SHA and the project setting go in: never the commit message nor any
 * repository text, which could carry instructions for the agent.
 */
export function buildReviewPrompt(sha: string, project: string): string {
  if (!SHA.test(sha)) {
    throw new Error("Invalid commit SHA");
  }
  const name = /^[A-Za-z0-9._-]{1,100}$/.test(project.trim())
    ? project.trim()
    : "the name of the repository";
  return (
    `Security review of commit ${sha}: read the change with \`git show ${sha}\`, then follow ` +
    "the `security-review` prompt of the Security Review MCP server on it (`request_project`, " +
    "`scan_code` on each changed file, `get_review_checklist`), and call `save_security_report` " +
    `once with project ${name}, the current branch and commit ${sha}.`
  );
}
