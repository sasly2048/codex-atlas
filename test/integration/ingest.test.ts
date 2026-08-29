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
  it("ingests a new transcript into sessions and tool_calls", () => {
    writeTranscript("rollout-session-a.jsonl", "session-a");
    const result = ingestTranscripts(db, { projectsDir: path.join(dir, "sessions") });

    expect(result.filesIngested).toBe(1);
    expect(result.sessionsUpserted).toBe(1);
    expect(result.toolCallsInserted).toBe(1);
    expect(new SessionRepository(db).count()).toBe(1);
    expect(new ToolCallRepository(db).all()).toHaveLength(1);
  });

  it("skips unchanged files on a second run", () => {
    writeTranscript("rollout-session-a.jsonl", "session-a");
    ingestTranscripts(db, { projectsDir: path.join(dir, "sessions") });
    const second = ingestTranscripts(db, { projectsDir: path.join(dir, "sessions") });

    expect(second.filesIngested).toBe(0);
    expect(second.filesSkipped).toBe(1);
  });

  it("re-ingests a file after it's modified", () => {
    const filePath = writeTranscript("rollout-session-a.jsonl", "session-a");
    ingestTranscripts(db, { projectsDir: path.join(dir, "sessions") });

    // Bump mtime so the ingest sees it as changed even if content-appended fast.
    fs.appendFileSync(filePath, "\n");
    fs.utimesSync(filePath, new Date(), new Date(Date.now() + 5000));

    const second = ingestTranscripts(db, { projectsDir: path.join(dir, "sessions") });
    expect(second.filesIngested).toBe(1);
  });

  it("returns an empty result for a nonexistent projects directory", () => {
    const result = ingestTranscripts(db, { projectsDir: path.join(dir, "does-not-exist") });
    expect(result.filesScanned).toBe(0);
  });
});
