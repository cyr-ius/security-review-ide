// Pure helpers (no VS Code import): unit-tested without launching the editor.

/** Minimum version of `security-review-ci` this extension works with (pyproject.toml version). */
export const MIN_SERVER_VERSION = "14.3.0";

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

/** Status bar text and tooltip lines for a `secreview/status` notification. */
export function formatStatus(status: Status): { text: string; tooltip: string[] } {
  const count = status.findings ?? 0;
  let gate = "";
  if (status.gate) {
    gate = status.gate.passed ? " \u2713" : ` \u2717 ${status.gate.blocking ?? 0}`;
  }
  const text = `$(shield) secreview: ${count}${gate}${status.error ? " $(warning)" : ""}`;
  const tooltip = [`Project: ${status.project ?? "?"}`, `Branch: ${status.branch ?? "?"}`];
  if (status.shownBranch && status.shownBranch !== status.branch) {
    tooltip.push(`Findings shown from branch: ${status.shownBranch}`);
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
  return { text, tooltip };
}
