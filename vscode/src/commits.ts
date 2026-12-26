// DEPRECATED(remove-in=2.0.0): this whole file, with the setting reviewOnCommit.
//
// Which commits to hand to the coding agent, and when. Pure: no vscode import, so that it is
// unit tested.

import { createHash } from "node:crypto";
import { mkdir, open, readdir, rm, stat } from "node:fs/promises";
import * as path from "node:path";
import { SHA } from "./core";

/** Quiet time after a commit before the request: close commits make a single one. */
export const QUIET_MS = 5_000;
/** Extra wait of a window without the focus, so that the focused one asks first. */
export const UNFOCUSED_MS = 1_500;
/** Older commits (made while no window was open) are not reviewed. */
const MAX_AGE_MS = 24 * 3_600_000;
/** Without a known last commit, only the commits just made count. */
const FRESH_MS = 2 * 60_000;
/** Longer than MAX_AGE_MS: a commit is too old to be asked again once its claim is erased. */
const CLAIM_TTL_MS = 7 * MAX_AGE_MS;

interface ReflogEntry {
  old: string;
  sha: string;
  time: number;
  message: string;
}

/** Entries of `.git/logs/HEAD`: `<old> <new> <who> <seconds> <tz>\t<message>`. */
function parseReflog(reflog: string): ReflogEntry[] {
  const entries: ReflogEntry[] = [];
  for (const line of reflog.split("\n")) {
    const tab = line.indexOf("\t");
    const head = (tab < 0 ? line : line.slice(0, tab)).trim().split(" ");
    if (head.length >= 4 && SHA.test(head[0]) && SHA.test(head[1])) {
      entries.push({
        old: head[0],
        sha: head[1],
        time: Number(head.at(-2)) * 1000,
        message: tab < 0 ? "" : line.slice(tab + 1),
      });
    }
  }
  return entries;
}

/** Where HEAD is now, whatever moved it (commit, checkout, pull...). */
export function headFromReflog(reflog: string): string | undefined {
  return parseReflog(reflog).at(-1)?.sha;
}

/**
 * Commits recorded after `lastSeen`, oldest first (`commit`, `commit (amend)`, `(initial)`,
 * `(merge)`; not a checkout, a pull, a rebase...). An amended commit is replaced by its new
 * version.
 */
export function commitsSince(reflog: string, lastSeen: string | undefined, now: number): string[] {
  const entries = parseReflog(reflog);
  const known = lastSeen ? entries.map((entry) => entry.sha).lastIndexOf(lastSeen) : -1;
  const oldest = now - (known < 0 ? FRESH_MS : MAX_AGE_MS);
  let shas: string[] = [];
  for (const { old, sha, time, message } of entries.slice(known + 1)) {
    const kind = /^commit(?: \((amend|initial|merge)\))?:/.exec(message);
    // A date that cannot be read is not recent
    if (!kind || !(time >= oldest)) {
      continue;
    }
    shas = shas.filter((other) => other !== sha && !(kind[1] === "amend" && other === old));
    shas.push(sha);
  }
  return shas;
}

const AGENT_TRAILER =
  /^co-authored-by:[^\n]*(<noreply@anthropic\.com>|<cursoragent@cursor\.com>|<noreply@openai\.com>|<(\d+\+)?copilot(-swe-agent\[bot\])?@users\.noreply\.github\.com>)[ \t\r]*$/im;

/** Whether a known coding agent signed the commit: it reviews its own changes. */
export function isAgentCommit(message: string | undefined): boolean {
  return message !== undefined && AGENT_TRAILER.test(message);
}

/**
 * Take a commit for this window: false when another window already did. The claims are empty
 * files in a directory shared by the windows; creating one is atomic.
 */
export async function claimCommit(dir: string, repository: string, sha: string): Promise<boolean> {
  await mkdir(dir, { recursive: true });
  const name = createHash("sha256").update(`${repository}\0${sha}`).digest("hex");
  try {
    await (await open(path.join(dir, name), "wx")).close();
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      return false;
    }
    throw error;
  }
}

/** Erase the old claims. */
export async function pruneClaims(dir: string, now: number): Promise<void> {
  for (const name of await readdir(dir).catch(() => [])) {
    const file = path.join(dir, name);
    // Another window may erase it at the same time
    const info = await stat(file).catch(() => undefined);
    if (info && now - info.mtimeMs > CLAIM_TTL_MS) {
      await rm(file, { force: true });
    }
  }
}

export interface CommitWatchHost {
  /** Content of `.git/logs/HEAD` of a repository, undefined when it cannot be read. */
  readReflog(repository: string): Promise<string | undefined>;
  /** Last HEAD handled, kept when the window is reloaded. */
  getLastSeen(repository: string): string | undefined;
  setLastSeen(repository: string, sha: string): Thenable<void>;
  /** Full message of a commit, undefined when unknown. */
  commitMessage(repository: string, sha: string): Promise<string | undefined>;
  claim(repository: string, sha: string): Promise<boolean>;
  enabled(): boolean;
  /** Extra wait of this window, in milliseconds. */
  extraDelay(): number;
  /** Ask for the review of the commits, oldest first. Not awaited. */
  request(repository: string, shas: string[]): void;
  log(message: string): void;
}

/** Groups the commits of each repository and requests their review once. */
export class CommitWatch {
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly running = new Map<string, Promise<void>>();

  constructor(
    private readonly host: CommitWatchHost,
    private readonly quietMs = QUIET_MS,
  ) {}

  /** Record where HEAD is, unless a previous session already did. */
  async start(repository: string): Promise<void> {
    if (this.host.getLastSeen(repository)) {
      return;
    }
    const head = headFromReflog((await this.host.readReflog(repository)) ?? "");
    if (head && !this.host.getLastSeen(repository)) {
      await this.host.setLastSeen(repository, head);
    }
  }

  /** The reflog changed: wait for the end of a series of commits. */
  changed(repository: string): void {
    clearTimeout(this.timers.get(repository));
    this.timers.set(
      repository,
      setTimeout(() => {
        this.timers.delete(repository);
        void this.flush(repository);
      }, this.quietMs + this.host.extraDelay()),
    );
  }

  /** Handle the commits since the last one seen, one call at a time per repository. */
  flush(repository: string): Promise<void> {
    const next = (this.running.get(repository) ?? Promise.resolve())
      .then(() => this.handle(repository))
      .catch((error: unknown) => this.host.log(`Review of the commits: ${String(error)}`));
    this.running.set(repository, next);
    return next;
  }

  private async handle(repository: string): Promise<void> {
    const reflog = await this.host.readReflog(repository);
    const head = headFromReflog(reflog ?? "");
    if (!reflog || !head) {
      return;
    }
    const commits = commitsSince(reflog, this.host.getLastSeen(repository), Date.now());
    await this.host.setLastSeen(repository, head);
    if (!this.host.enabled()) {
      return;
    }
    const mine: string[] = [];
    for (const sha of commits) {
      if (isAgentCommit(await this.host.commitMessage(repository, sha))) {
        this.host.log(`Commit ${sha.slice(0, 12)} made by a coding agent: no review requested`);
      } else if (await this.host.claim(repository, sha)) {
        mine.push(sha);
      }
    }
    if (mine.length > 0) {
      this.host.request(repository, mine);
    }
  }

  dispose(): void {
    for (const timer of this.timers.values()) {
      clearTimeout(timer);
    }
    this.timers.clear();
  }
}
