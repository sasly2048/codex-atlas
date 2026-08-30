import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { migrate } from "../../src/db/database.js";
import { SessionRepository, ToolCallRepository, GitCommitRepository, KvCacheRepository } from "../../src/db/repositories.js";
import type { SessionRecord, ToolCallRecord, GitCommitRecord } from "../../src/types/domain.js";

let dir: string;
let db: Database.Database;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-atlas-db-test-"));
  db = new Database(path.join(dir, "test.sqlite3"));
  migrate(db);
});

afterEach(() => {
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

function session(overrides: Partial<SessionRecord>): SessionRecord {
  return {
    id: "s1",
    project: "demo",
    projectKey: "/tmp/demo",
    cwd: null,
    sourceFile: "f.jsonl",
    startedAt: 1000,
    endedAt: 2000,
    durationMs: 1000,
    turnCount: 1,
    userTurnCount: 1,
    assistantTurnCount: 1,
    messageCount: 2,
    toolCallCount: 0,
    errorCount: 0,
    model: "gpt-5.6-terra",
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

describe("SessionRepository", () => {
  it("upserts a session and reads it back", () => {
    const repo = new SessionRepository(db);
    repo.upsert(session({}));
    const all = repo.all();
    expect(all).toHaveLength(1);
    expect(all[0]!.id).toBe("s1");
    expect(repo.count()).toBe(1);
  });

  it("updates in place on conflict rather than duplicating", () => {
    const repo = new SessionRepository(db);
    repo.upsert(session({ turnCount: 1 }));
    repo.upsert(session({ turnCount: 5 }));
    expect(repo.count()).toBe(1);
    expect(repo.all()[0]!.turnCount).toBe(5);
  });

  it("filters by sinceTs", () => {
    const repo = new SessionRepository(db);
    repo.upsert(session({ id: "old", startedAt: 100 }));
    repo.upsert(session({ id: "new", startedAt: 5000 }));
    expect(repo.all(1000).map((s) => s.id)).toEqual(["new"]);
  });
});

describe("ToolCallRepository", () => {
  it("inserts many rows in a transaction and reads them back ordered by ts", () => {
    new SessionRepository(db).upsert(session({}));
    const repo = new ToolCallRepository(db);
    const calls: ToolCallRecord[] = [
      { sessionId: "s1", toolName: "shell_command", ts: 200, status: "success", turnIndex: 1, inputPreview: null, category: "execute", filePath: null, command: "ls", sizeDelta: null, isIncomplete: false, isOrphaned: false },
      { sessionId: "s1", toolName: "Read", ts: 100, status: "success", turnIndex: 0, inputPreview: null, category: "read", filePath: "/a", command: null, sizeDelta: null, isIncomplete: false, isOrphaned: false },
    ];
    repo.insertMany(calls);
    const all = repo.all();
    expect(all.map((c) => c.toolName)).toEqual(["Read", "shell_command"]);
  });
});

describe("GitCommitRepository", () => {
  it("upserts on duplicate (repo, hash) rather than silently dropping", () => {
    // BUG #2 regression: the legacy `INSERT OR IGNORE` permanently
    // pinned the first row's attribution. UPSERT must succeed, AND the
    // second insert's attribution must replace the first.
    const repo = new GitCommitRepository(db);
    const baseCommit: GitCommitRecord = {
      hash: "abc",
      repo: "/tmp/r",
      author: "A",
      authorEmail: null,
      ts: 100,
      message: "fix",
      insertions: 1,
      deletions: 0,
      filesChanged: 1,
      attributionSource: "unknown",
      attributionConfidence: "unknown",
      attributionAlgorithmVersion: 1,
    };
    repo.upsertMany([{ ...baseCommit, attributionSource: "unknown" }]);
    repo.upsertMany([{ ...baseCommit, attributionSource: "correlated", attributionConfidence: "low" }]);
    expect(repo.all()).toHaveLength(1);
    const stored = repo.all()[0]!;
    expect(stored.attributionSource).toBe("correlated");
    expect(stored.attributionConfidence).toBe("low");
  });

  it("preserves explicit attribution across re-evaluation", () => {
    // BUG #1 regression: an explicit trailer in the message is a
    // factual claim. Correlation must never overwrite it with
    // "correlated" / "low".
    const repo = new GitCommitRepository(db);
    const explicit: GitCommitRecord = {
      hash: "exp",
      repo: "/tmp/r",
      author: "A",
      authorEmail: null,
      ts: 100,
      message: "fix\n\nCo-Authored-By: Codex <noreply@openai.com>",
      insertions: 1,
      deletions: 0,
      filesChanged: 1,
      attributionSource: "explicit",
      attributionConfidence: "high",
      attributionAlgorithmVersion: 2,
    };
    repo.upsertMany([explicit]);
    // Simulate a correlation pass that would mark this commit as
    // "correlated" / "low" if it weren't for the explicit-trailer
    // protection.
    repo.upsertMany([{ ...explicit, attributionSource: "correlated", attributionConfidence: "low" }]);
    const stored = repo.all()[0]!;
    expect(stored.attributionSource).toBe("explicit");
    expect(stored.attributionConfidence).toBe("high");
  });
});

describe("KvCacheRepository", () => {
  it("round-trips arbitrary JSON values", () => {
    const repo = new KvCacheRepository(db);
    repo.set("key", { a: 1, b: [1, 2, 3] });
    expect(repo.get("key")).toEqual({ a: 1, b: [1, 2, 3] });
  });

  it("returns undefined for a missing key", () => {
    const repo = new KvCacheRepository(db);
    expect(repo.get("missing")).toBeUndefined();
  });

  it("returns undefined instead of throwing when stored JSON is corrupt", () => {
    // Bypass the `set` JSON.stringify so we can write garbage directly and
    // confirm the `get` side handles it gracefully.
    db.prepare(`INSERT INTO kv_cache (key, value, updated_at) VALUES (?, ?, ?)`).run(
      "bad",
      "not-json{",
      Date.now()
    );
    const repo = new KvCacheRepository(db);
    expect(() => repo.get("bad")).not.toThrow();
    expect(repo.get("bad")).toBeUndefined();
  });
});
