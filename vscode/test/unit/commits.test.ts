import * as assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import {
  type CommitWatchHost,
  CommitWatch,
  claimCommit,
  commitsSince,
  isAgentCommit,
  pruneClaims,
} from "../../src/commits";

const REPO = "file:///work/shop";
const [A, B, C, D] = ["a", "b", "c", "d"].map((c) => c.repeat(40));
const HOUR = 3_600_000;

/** Reflog line; `age` in milliseconds. */
function line(old: string, sha: string, message: string, age = 0): string {
  const seconds = Math.floor((Date.now() - age) / 1000);
  return `${old} ${sha} Dev Name <dev@example.com> ${seconds} +0100\t${message}\n`;
}

describe("commitsSince", () => {
  const since = (reflog: string, last?: string) => commitsSince(reflog, last, Date.now());

  it("returns each new commit, amend, initial or merge commit, oldest first", () => {
    const reflog =
      line(A, B, "commit: x") + line(B, C, "commit (merge): x") + line(C, D, "commit (initial): x");
    assert.deepEqual(since(reflog, A), [B, C, D]);
    assert.deepEqual(since(reflog, B), [C, D]);
    assert.deepEqual(since(reflog, D), []);
  });
  it("replaces an amended commit", () => {
    const reflog = line(A, B, "commit: x") + line(B, C, "commit (amend): x");
    assert.deepEqual(since(reflog, A), [C]);
  });
  it("ignores checkouts, pulls, rebases and garbage", () => {
    const reflog =
      line(A, B, "checkout: moving from a to b") +
      line(B, C, "pull: Fast-forward") +
      line(C, D, "rebase (pick): x") +
      `${D} not-a-sha x 1 +0\tcommit: x\n`;
    assert.deepEqual(since(reflog, A), []);
    assert.deepEqual(since("", A), []);
  });
  it("leaves out old commits, and all but the fresh ones without a known commit", () => {
    const reflog =
      line(A, B, "commit: x", 48 * HOUR) + line(B, C, "commit: x", HOUR) + line(C, D, "commit: x");
    assert.deepEqual(since(line(D, A, "clone: x", 72 * HOUR) + reflog, A), [C, D]);
    assert.deepEqual(since(reflog), [D]);
  });
});

describe("isAgentCommit", () => {
  it("recognizes the trailer of the coding agents, not a mention nor a person", () => {
    for (const who of [
      "Claude Opus 5.6 <noreply@anthropic.com>",
      "Copilot <223556219+Copilot@users.noreply.github.com>",
      "copilot-swe-agent[bot] <198982749+copilot-swe-agent[bot]@users.noreply.github.com>",
      "Cursor <cursoragent@cursor.com>",
      "Codex <noreply@openai.com>",
    ]) {
      assert.ok(isAgentCommit(`fix: x\n\nCo-Authored-By: ${who}\n`), who);
    }
    assert.ok(!isAgentCommit("fix: x\n\nCo-authored-by: Ada <ada@example.com>"));
    assert.ok(!isAgentCommit("docs: explain <noreply@anthropic.com>"));
    assert.ok(!isAgentCommit(undefined));
  });
});

describe("CommitWatch", () => {
  let dir: string;
  let reflog: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "secreview-claims-"));
    reflog = line("0".repeat(40), A, "commit (initial): x");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  /** A VS Code window; `state` is its workspaceState, which outlives a reload. */
  function openWindow(state = new Map<string, string>(), options: Partial<CommitWatchHost> = {}) {
    const requests: string[][] = [];
    const watch = new CommitWatch(
      {
        readReflog: async () => reflog,
        getLastSeen: (repository) => state.get(repository),
        setLastSeen: async (repository, sha) => void state.set(repository, sha),
        commitMessage: async () => "fix: x",
        claim: (repository, sha) => claimCommit(dir, repository, sha),
        enabled: () => true,
        extraDelay: () => 0,
        request: (_repository, shas) => void requests.push(shas),
        log: () => undefined,
        ...options,
      },
      0,
    );
    return { watch, requests, state };
  }

  it("does not ask again for an old commit when the reflog is touched, even after a reload", async () => {
    const first = openWindow();
    await first.watch.start(REPO);
    await first.watch.flush(REPO);
    assert.deepEqual(first.requests, []);
    reflog += line(A, B, "commit: x");
    await first.watch.flush(REPO);
    await first.watch.flush(REPO);
    assert.deepEqual(first.requests, [[B]]);

    rmSync(dir, { recursive: true }); // only the kept state counts here
    const reloaded = openWindow(first.state);
    await reloaded.watch.start(REPO);
    await reloaded.watch.flush(REPO);
    assert.deepEqual(reloaded.requests, []);
  });

  it("keeps a commit whose request was pending when the window was reloaded", async () => {
    const first = openWindow();
    await first.watch.start(REPO);
    reflog += line(A, B, "commit: x");
    first.watch.changed(REPO);
    first.watch.dispose();
    const reloaded = openWindow(first.state);
    await reloaded.watch.start(REPO);
    reflog += line(B, C, "commit: x");
    await reloaded.watch.flush(REPO);
    assert.deepEqual([first.requests, reloaded.requests], [[], [[B, C]]]);
  });

  it("makes one request for close commits", async () => {
    const requested = new Promise<string[]>((resolve) => {
      const { watch } = openWindow(new Map([[REPO, A]]), {
        request: (_repository, shas) => resolve(shas),
      });
      reflog += line(A, B, "commit: x");
      watch.changed(REPO);
      reflog += line(B, C, "commit: x");
      watch.changed(REPO);
    });
    assert.deepEqual(await requested, [B, C]);
  });

  it("asks in one window only when two show the repository", async () => {
    const windows = [openWindow(), openWindow()];
    await Promise.all(windows.map(({ watch }) => watch.start(REPO)));
    reflog += line(A, B, "commit: x");
    await Promise.all(windows.map(({ watch }) => watch.flush(REPO)));
    assert.deepEqual(windows.flatMap(({ requests }) => requests), [[B]]);
  });

  it("leaves out the commits of an agent, and all of them when turned off", async () => {
    const messages = async (_repository: string, sha: string) =>
      sha === B ? "fix: x\n\nCo-Authored-By: Claude <noreply@anthropic.com>" : "fix: x";
    let enabled = false;
    const { watch, requests } = openWindow(new Map([[REPO, A]]), {
      commitMessage: messages,
      enabled: () => enabled,
    });
    reflog += line(A, D, "commit: x");
    await watch.flush(REPO);
    enabled = true;
    reflog += line(D, B, "commit: x") + line(B, C, "commit: x");
    await watch.flush(REPO);
    assert.deepEqual(requests, [[C]]);
  });

  it("erases the old claims only", async () => {
    await claimCommit(dir, REPO, A);
    const [old] = readdirSync(dir);
    const date = new Date(Date.now() - 30 * 24 * HOUR);
    utimesSync(path.join(dir, old), date, date);
    await claimCommit(dir, REPO, B);
    await pruneClaims(dir, Date.now());
    assert.equal(await claimCommit(dir, REPO, B), false);
    assert.equal(readdirSync(dir).length, 1);
  });
});
