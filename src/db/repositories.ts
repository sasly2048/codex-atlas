import type { Db } from "./database.js";
import type {
  GitCommitRecord,
  IngestFileState,
  SessionRecord,
  ToolCallRecord,
} from "../types/domain.js";

export class SessionRepository {
  constructor(private db: Db) {}

  upsert(session: SessionRecord): void {
    this.db
      .prepare(
        `INSERT INTO sessions (
          id, project, cwd, source_file, started_at, ended_at, duration_ms,
          turn_count, user_turn_count, assistant_turn_count, message_count,
          tool_call_count, error_count, model, subagent_count,
          thinking_block_count, compaction_count, cache_read_tokens,
          cache_creation_tokens, input_tokens, output_tokens, max_context_tokens,
          source_label
        ) VALUES (
          @id, @project, @cwd, @sourceFile, @startedAt, @endedAt, @durationMs,
          @turnCount, @userTurnCount, @assistantTurnCount, @messageCount,
          @toolCallCount, @errorCount, @model, @subagentCount,
          @thinkingBlockCount, @compactionCount, @cacheReadTokens,
          @cacheCreationTokens, @inputTokens, @outputTokens, @maxContextTokens,
          @sourceLabel
        )
        ON CONFLICT(id) DO UPDATE SET
          project=excluded.project, cwd=excluded.cwd, source_file=excluded.source_file,
          started_at=excluded.started_at, ended_at=excluded.ended_at, duration_ms=excluded.duration_ms,
          turn_count=excluded.turn_count, user_turn_count=excluded.user_turn_count,
          assistant_turn_count=excluded.assistant_turn_count, message_count=excluded.message_count,
          tool_call_count=excluded.tool_call_count, error_count=excluded.error_count,
          model=excluded.model, subagent_count=excluded.subagent_count,
          thinking_block_count=excluded.thinking_block_count, compaction_count=excluded.compaction_count,
          cache_read_tokens=excluded.cache_read_tokens, cache_creation_tokens=excluded.cache_creation_tokens,
          input_tokens=excluded.input_tokens, output_tokens=excluded.output_tokens,
          max_context_tokens=excluded.max_context_tokens, source_label=excluded.source_label`
      )
      .run(session);
  }

  deleteToolCalls(sessionId: string): void {
    this.db.prepare(`DELETE FROM tool_calls WHERE session_id = ?`).run(sessionId);
  }

  /** Only 'you' sessions — every existing analytics screen stays scoped to
   * the local user even after config.team.members is populated. */
  all(sinceTs = 0): SessionRecord[] {
    const rows = this.db
      .prepare(`SELECT * FROM sessions WHERE started_at >= ? AND source_label = 'you' ORDER BY started_at ASC`)
      .all(sinceTs) as Array<Record<string, unknown>>;
    return rows.map(rowToSession);
  }

  /** Every session regardless of source_label — used only by the Team
   * Activity screen (see analytics/team.ts) to aggregate across people. */
  allSources(sinceTs = 0): SessionRecord[] {
    const rows = this.db
      .prepare(`SELECT * FROM sessions WHERE started_at >= ? ORDER BY started_at ASC`)
      .all(sinceTs) as Array<Record<string, unknown>>;
    return rows.map(rowToSession);
  }

  count(): number {
    return (this.db.prepare(`SELECT COUNT(*) as c FROM sessions`).get() as { c: number }).c;
  }
}

function rowToSession(row: Record<string, unknown>): SessionRecord {
  return {
    id: String(row.id),
    project: String(row.project),
    cwd: (row.cwd as string | null) ?? null,
    sourceFile: String(row.source_file),
    startedAt: Number(row.started_at),
    endedAt: Number(row.ended_at),
    durationMs: Number(row.duration_ms),
    turnCount: Number(row.turn_count),
    userTurnCount: Number(row.user_turn_count),
    assistantTurnCount: Number(row.assistant_turn_count),
    messageCount: Number(row.message_count),
    toolCallCount: Number(row.tool_call_count),
    errorCount: Number(row.error_count),
    model: (row.model as string | null) ?? null,
    subagentCount: Number(row.subagent_count),
    thinkingBlockCount: Number(row.thinking_block_count),
    compactionCount: Number(row.compaction_count),
    cacheReadTokens: Number(row.cache_read_tokens),
    cacheCreationTokens: Number(row.cache_creation_tokens),
    inputTokens: Number(row.input_tokens),
    outputTokens: Number(row.output_tokens),
    maxContextTokens: Number(row.max_context_tokens),
    sourceLabel: (row.source_label as string | null) ?? "you",
  };
}

export class ToolCallRepository {
  constructor(private db: Db) {}

  insertMany(calls: ToolCallRecord[]): void {
    if (calls.length === 0) return;
    const stmt = this.db.prepare(
      `INSERT INTO tool_calls (session_id, tool_name, ts, status, turn_index, input_preview, category, file_path, command, size_delta)
       VALUES (@sessionId, @toolName, @ts, @status, @turnIndex, @inputPreview, @category, @filePath, @command, @sizeDelta)`
    );
    const insertAll = this.db.transaction((rows: ToolCallRecord[]) => {
      for (const row of rows) stmt.run(row);
    });
    insertAll(calls);
  }

  /** Only tool calls belonging to 'you' sessions — kept in sync with
   * SessionRepository.all() so combining the two never leaks a team
   * member's tool activity into the local user's screens. */
  all(sinceTs = 0): ToolCallRecord[] {
    const rows = this.db
      .prepare(
        `SELECT tool_calls.* FROM tool_calls
         JOIN sessions ON sessions.id = tool_calls.session_id
         WHERE tool_calls.ts >= ? AND sessions.source_label = 'you'
         ORDER BY tool_calls.ts ASC`
      )
      .all(sinceTs) as Array<Record<string, unknown>>;
    return rows.map(rowToToolCall);
  }
}

function rowToToolCall(row: Record<string, unknown>): ToolCallRecord {
  return {
    id: row.id != null ? Number(row.id) : undefined,
    sessionId: String(row.session_id),
    toolName: String(row.tool_name),
    ts: Number(row.ts),
    status: row.status as ToolCallRecord["status"],
    turnIndex: Number(row.turn_index),
    inputPreview: (row.input_preview as string | null) ?? null,
    category: row.category as ToolCallRecord["category"],
    filePath: (row.file_path as string | null) ?? null,
    command: (row.command as string | null) ?? null,
    sizeDelta: row.size_delta != null ? Number(row.size_delta) : null,
  };
}

export class GitCommitRepository {
  constructor(private db: Db) {}

  insertMany(commits: GitCommitRecord[]): void {
    if (commits.length === 0) return;
    const stmt = this.db.prepare(
      `INSERT OR IGNORE INTO git_commits (
        hash, repo, author, author_email, ts, message, insertions, deletions,
        files_changed, is_ai_attributed
      ) VALUES (@hash, @repo, @author, @authorEmail, @ts, @message, @insertions,
        @deletions, @filesChanged, @isAiAttributed)`
    );
    const insertAll = this.db.transaction((rows: GitCommitRecord[]) => {
      for (const row of rows) {
        stmt.run({ ...row, isAiAttributed: row.isAiAttributed ? 1 : 0 });
      }
    });
    insertAll(commits);
  }

  all(sinceTs = 0): GitCommitRecord[] {
    const rows = this.db
      .prepare(`SELECT * FROM git_commits WHERE ts >= ? ORDER BY ts ASC`)
      .all(sinceTs) as Array<Record<string, unknown>>;
    return rows.map((row) => rowToCommit(row));
  }
}

function rowToCommit(row: Record<string, unknown>): GitCommitRecord {
  return {
    hash: String(row.hash),
    repo: String(row.repo),
    author: String(row.author),
    authorEmail: (row.author_email as string | null) ?? null,
    ts: Number(row.ts),
    message: String(row.message),
    insertions: Number(row.insertions),
    deletions: Number(row.deletions),
    filesChanged: Number(row.files_changed),
    isAiAttributed: !!row.is_ai_attributed,
  };
}

export class IngestStateRepository {
  constructor(private db: Db) {}

  get(filePath: string): IngestFileState | undefined {
    const row = this.db.prepare(`SELECT * FROM ingest_files WHERE path = ?`).get(filePath) as
      | any
      | undefined;
    if (!row) return undefined;
    return { path: row.path, mtimeMs: row.mtime_ms, size: row.size, sessionId: row.session_id };
  }

  set(state: IngestFileState): void {
    this.db
      .prepare(
        `INSERT INTO ingest_files (path, mtime_ms, size, session_id) VALUES (@path, @mtimeMs, @size, @sessionId)
         ON CONFLICT(path) DO UPDATE SET mtime_ms=excluded.mtime_ms, size=excluded.size, session_id=excluded.session_id`
      )
      .run(state);
  }
}

export class KvCacheRepository {
  constructor(private db: Db) {}

  get<T>(key: string): T | undefined {
    const row = this.db.prepare(`SELECT value FROM kv_cache WHERE key = ?`).get(key) as
      | { value: string }
      | undefined;
    if (!row) return undefined;
    try {
      return JSON.parse(row.value) as T;
    } catch {
      // Corrupt entry — surface as a miss rather than crashing every analytics
      // call that touches the cache. The next `set` will overwrite the bad row.
      return undefined;
    }
  }

  set(key: string, value: unknown): void {
    this.db
      .prepare(
        `INSERT INTO kv_cache (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`
      )
      .run(key, JSON.stringify(value), Date.now());
  }
}
