import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { migrate } from "../../src/db/database.js";
import { ingestTranscripts } from "../../src/services/ingest.js";
import { SessionRepository, ToolCallRepository } from "../../src/db/repositories.js";

let dir: string;
let projectsDir: string;
let db: Database.Database;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-atlas-ingest-test-"));
  // Codex layout: ~/.codex/sessions/YYYY/MM/DD/rollout-<ts>-<uuid>.jsonl
  projectsDir = path.join(dir, "sessions", "2026", "01", "01");
  fs.mkdirSync(projectsDir, { recursive: true });
  db = new Database(path.join(dir, "test.sqlite3"));
  migrate(db);
});

afterEach(() => {
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

function writeTranscript(fileName: string, sessionId: string): string {
  const lines = [
    JSON.stringify({
      timestamp: "2026-01-01T10:00:00.000Z",
      type: "session_meta",
      payload: {
        id: sessionId,
        timestamp: "2026-01-01T10:00:00.000Z",
        cwd: "/tmp/demo",
        cli_version: "0.146.0",
        model_provider: "openai",
      },
    }),
    JSON.stringify({
      timestamp: "2026-01-01T10:00:00.500Z",
      type: "event_msg",
      payload: { type: "user_message", message: "go" },
    }),
    JSON.stringify({
      timestamp: "2026-01-01T10:00:01.000Z",
      type: "response_item",
      payload: {
        type: "function_call",
        id: "fc_1",
        name: "shell_command",
        call_id: "call_1",
        arguments: JSON.stringify({ command: "ls /tmp/demo/a.py", workdir: "/tmp/demo" }),
      },
    }),
    JSON.stringify({
      timestamp: "2026-01-01T10:00:02.000Z",
      type: "response_item",
      payload: {
        type: "function_call_output",
        id: "fco_1",
        call_id: "call_1",
        output: "ok",
      },
    }),
  ];
  const filePath = path.join(projectsDir, fileName);
  fs.writeFileSync(filePath, lines.join("\n"), "utf8");
  return filePath;
}

describe("ingestTranscripts", () => {
  it("ingests a new transcript into sessions and tool_calls", async () => {
    writeTranscript("rollout-session-a.jsonl", "session-a");
    const result = await ingestTranscripts(db, { projectsDir: path.join(dir, "sessions") });

    expect(result.filesIngested).toBe(1);
    expect(result.sessionsUpserted).toBe(1);
    expect(result.toolCallsInserted).toBe(1);
    expect(result.filesFailed).toBe(0);
    expect(result.totalLinesMalformed).toBe(0);
    expect(new SessionRepository(db).count()).toBe(1);
    expect(new ToolCallRepository(db).all()).toHaveLength(1);
  });

  it("skips unchanged files on a second run", async () => {
    writeTranscript("rollout-session-a.jsonl", "session-a");
    await ingestTranscripts(db, { projectsDir: path.join(dir, "sessions") });
    const second = await ingestTranscripts(db, { projectsDir: path.join(dir, "sessions") });

    // BUG #3: the second run hits the content-hash fast path, so
    // the file is reported as unchanged (not skipped — that bucket
    // is reserved for files older than maxAgeDays).
    expect(second.filesIngested).toBe(0);
    expect(second.filesUnchanged).toBe(1);
  });

  it("re-ingests a file after it's modified", async () => {
    const filePath = writeTranscript("rollout-session-a.jsonl", "session-a");
    await ingestTranscripts(db, { projectsDir: path.join(dir, "sessions") });

    // Bump mtime AND content so the content hash differs (BUG #3).
    fs.appendFileSync(filePath, "\n");
    fs.utimesSync(filePath, new Date(), new Date(Date.now() + 5000));

    const second = await ingestTranscripts(db, { projectsDir: path.join(dir, "sessions") });
    expect(second.filesIngested).toBe(1);
  });

  it("returns an empty result for a nonexistent projects directory", async () => {
    const result = await ingestTranscripts(db, { projectsDir: path.join(dir, "does-not-exist") });
    expect(result.filesScanned).toBe(0);
  });

  it("reports per-file failures and malformed-line counts (BUG #6, BUG #12)", async () => {
    // Write a transcript with one valid session_meta, one malformed
    // line in the middle, and one valid event_msg. The session should
    // still be parseable — the malformed line is silently dropped, but
    // the total count must surface it (BUG #12).
    const filePath = path.join(projectsDir, "rollout-bad.jsonl");
    const lines = [
      JSON.stringify({
        timestamp: "2026-01-01T10:00:00.000Z",
        type: "session_meta",
        payload: { id: "session-bad", timestamp: "2026-01-01T10:00:00.000Z", cwd: "/tmp/demo" },
      }),
      "{ this is not valid json", // malformed
      JSON.stringify({
        timestamp: "2026-01-01T10:00:01.000Z",
        type: "event_msg",
        payload: { type: "user_message", message: "go" },
      }),
    ];
    fs.writeFileSync(filePath, lines.join("\n"), "utf8");

    const result = await ingestTranscripts(db, { projectsDir: path.join(dir, "sessions") });
    expect(result.filesIngested).toBe(1);
    expect(result.totalLinesScanned).toBeGreaterThanOrEqual(3);
    expect(result.totalLinesMalformed).toBeGreaterThanOrEqual(1);
  });

  it("removes ingest_files rows for files that disappeared (BUG #4)", async () => {
    writeTranscript("rollout-gone.jsonl", "session-gone");
    await ingestTranscripts(db, {
      projectsDir: path.join(dir, "sessions"),
      reconcileDeletions: true,
    });
    // Now delete the file on disk.
    fs.unlinkSync(path.join(projectsDir, "rollout-gone.jsonl"));
    const second = await ingestTranscripts(db, {
      projectsDir: path.join(dir, "sessions"),
      reconcileDeletions: true,
    });
    expect(second.filesDeleted).toBe(1);
  });
});
