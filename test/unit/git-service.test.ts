import { describe, expect, it } from "vitest";
import {
  parseGitLog,
  isAiAttributedMessage,
  correlateCommitsWithSessions,
  findGhostDays,
} from "../../src/services/git-service.js";
import type { GitCommitRecord, SessionRecord } from "../../src/types/domain.js";

const US = "\x1f";

function fakeSession(overrides: Partial<SessionRecord>): SessionRecord {
  return {
    id: "s1",
    project: "demo",
    cwd: "/tmp/demo",
    sourceFile: "f.jsonl",
    startedAt: 0,
    endedAt: 1000,
    durationMs: 1000,
    turnCount: 1,
    userTurnCount: 1,
    assistantTurnCount: 1,
    messageCount: 1,
    toolCallCount: 0,
    errorCount: 0,
    model: null,
    subagentCount: 0,
    subagentsMaxConcurrent: 0,
    subagentsCompleted: 0,
    thinkingBlockCount: 0,
    compactionCount: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    inputTokens: 0,
    outputTokens: 0,
    maxContextTokens: 0,
    sourceLabel: "you",
    ...overrides,
  };
}

function fakeCommit(overrides: Partial<GitCommitRecord>): GitCommitRecord {
  return {
    hash: "abc123",
    repo: "/tmp/repo",
    author: "Alice",
    authorEmail: "alice@example.com",
    ts: 0,
    message: "fix bug",
    insertions: 0,
    deletions: 0,
    filesChanged: 0,
    attributionSource: "unknown",
    attributionConfidence: "unknown",
    attributionAlgorithmVersion: 1,
    ...overrides,
  };
}

describe("isAiAttributedMessage", () => {
  it("detects Codex's conventional trailer", () => {
    expect(isAiAttributedMessage("fix bug\n\nCo-Authored-By: Codex <noreply@openai.com>")).toBe(true);
  });

  it("detects a gpt-5 trailer", () => {
    expect(isAiAttributedMessage("wip\n\nCo-Authored-By: GPT-5 <noreply@openai.com>")).toBe(true);
  });

  it("detects the generated-with-codex phrasing", () => {
    expect(isAiAttributedMessage("Generated with [Codex](https://openai.com/codex)")).toBe(true);
  });

  it("returns false for an unrelated commit message", () => {
    expect(isAiAttributedMessage("bump dependency versions")).toBe(false);
  });
});

describe("parseGitLog", () => {
  it("parses a header+numstat block into a commit record", () => {
    const raw = [`abc123${US}Alice${US}alice@example.com${US}1700000000${US}fix bug`, "5\t2\tsrc/index.ts", "1\t0\tREADME.md", ""].join(
      "\n"
    );

    const commits = parseGitLog(raw, "/tmp/repo");
    expect(commits).toHaveLength(1);
    expect(commits[0]).toMatchObject({
      hash: "abc123",
      author: "Alice",
      insertions: 6,
      deletions: 2,
      filesChanged: 2,
    });
    expect(commits[0]!.ts).toBe(1700000000 * 1000);
  });

  it("handles binary files (numstat shows - -) without crashing", () => {
    const raw = [`abc${US}Bob${US}bob@x.com${US}1700000000${US}add image`, "-\t-\tassets/photo.png"].join("\n");
    const commits = parseGitLog(raw, "/tmp/repo");
    expect(commits[0]!.insertions).toBe(0);
    expect(commits[0]!.filesChanged).toBe(1);
  });

  it("parses multiple commits in one log", () => {
    const raw = [
      `c1${US}A${US}a@x.com${US}1000${US}first`,
      "1\t1\tfile.ts",
      `c2${US}B${US}b@x.com${US}2000${US}second`,
      "2\t2\tfile.ts",
    ].join("\n");
    const commits = parseGitLog(raw, "/tmp/repo");
    expect(commits.map((c) => c.hash)).toEqual(["c1", "c2"]);
  });
});

describe("correlateCommitsWithSessions", () => {
  it("marks a commit 'correlated' with low confidence if it falls within a session window", () => {
    const sessions = [fakeSession({ startedAt: 1000, endedAt: 2000 })];
    const commits = [fakeCommit({ ts: 1500 })];
    const result = correlateCommitsWithSessions(commits, sessions);
    expect(result[0]!.attributionSource).toBe("correlated");
    expect(result[0]!.attributionConfidence).toBe("low");
  });

  it("leaves a commit outside any session window as 'unknown'", () => {
    const sessions = [fakeSession({ startedAt: 1000, endedAt: 2000 })];
    const commits = [fakeCommit({ ts: 999_999 })];
    const result = correlateCommitsWithSessions(commits, sessions);
    expect(result[0]!.attributionSource).toBe("unknown");
    expect(result[0]!.attributionConfidence).toBe("unknown");
  });

  it("preserves explicit attribution even when correlation also applies", () => {
    // BUG #1 regression: an explicit trailer in the commit message is
    // a stronger signal than a timestamp correlation. The correlatator
    // must not downgrade it.
    const sessions = [fakeSession({ startedAt: 1000, endedAt: 2000 })];
    const commits = [
      fakeCommit({
        ts: 1500,
        message: "fix\n\nCo-Authored-By: Codex <noreply@openai.com>",
        attributionSource: "explicit",
        attributionConfidence: "high",
      }),
    ];
    const result = correlateCommitsWithSessions(commits, sessions);
    expect(result[0]!.attributionSource).toBe("explicit");
    expect(result[0]!.attributionConfidence).toBe("high");
  });

  it("downgrades 'correlated' back to 'unknown' when a session is deleted (BUG #20)", () => {
    // A commit that was correlated against a session window should
    // become 'unknown' if the session is no longer present. The
    // function must not preserve a stale 'correlated' value when no
    // session matches anymore.
    const beforeSessions = [fakeSession({ startedAt: 1000, endedAt: 2000 })];
    const commits = [fakeCommit({ ts: 1500 })];
    const first = correlateCommitsWithSessions(commits, beforeSessions);
    expect(first[0]!.attributionSource).toBe("correlated");

    const afterSessions: SessionRecord[] = [];
    const second = correlateCommitsWithSessions(first, afterSessions);
    expect(second[0]!.attributionSource).toBe("unknown");
  });

  it("completes in O(commits + sessions) for large inputs (BUG #17)", () => {
    // Smoke-test: 10,000 commits against 10,000 sessions should finish
    // in well under a second on any modern machine. If a regression
    // accidentally drops us back to O(n*m) this will spike.
    const sessions = Array.from({ length: 10_000 }, (_, i) =>
      fakeSession({ id: `s${i}`, startedAt: i * 1000, endedAt: i * 1000 + 500 })
    );
    const commits = Array.from({ length: 10_000 }, (_, i) => fakeCommit({ hash: `c${i}`, ts: i * 1000 + 200 }));
    const start = Date.now();
    correlateCommitsWithSessions(commits, sessions);
    const elapsed = Date.now() - start;
    expect(elapsed).toBeLessThan(500);
  });
});

describe("findGhostDays", () => {
  it("flags a day with an AI-attributed commit (explicit or correlated) but no session that day", () => {
    const day = new Date("2026-02-01T12:00:00.000Z").getTime();
    const commits = [fakeCommit({ ts: day, attributionSource: "explicit", attributionConfidence: "high" })];
    const sessions: SessionRecord[] = [];
    expect(findGhostDays(commits, sessions)).toEqual(["2026-02-01"]);
  });

  it("also flags a day for a 'correlated' commit (low confidence)", () => {
    const day = new Date("2026-02-01T12:00:00.000Z").getTime();
    const commits = [fakeCommit({ ts: day, attributionSource: "correlated", attributionConfidence: "low" })];
    expect(findGhostDays(commits, [])).toEqual(["2026-02-01"]);
  });

  it("does not flag a day that also has a recorded session", () => {
    const day = new Date("2026-02-01T12:00:00.000Z").getTime();
    const commits = [fakeCommit({ ts: day, attributionSource: "explicit", attributionConfidence: "high" })];
    const sessions = [fakeSession({ startedAt: day - 1000, endedAt: day + 1000 })];
    expect(findGhostDays(commits, sessions)).toEqual([]);
  });

  it("ignores commits whose attribution source is 'unknown'", () => {
    const day = new Date("2026-02-01T12:00:00.000Z").getTime();
    const commits = [fakeCommit({ ts: day, attributionSource: "unknown" })];
    expect(findGhostDays(commits, [])).toEqual([]);
  });
});
