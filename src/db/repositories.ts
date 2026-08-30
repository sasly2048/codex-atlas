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
          id, project, project_key, cwd, source_file, started_at, ended_at, duration_ms,
          turn_count, user_turn_count, assistant_turn_count, message_count,
          tool_call_count, error_count, model,
          subagent_count, subagents_spawned_total, subagents_max_concurrent, subagents_completed_total,
          thinking_block_count, compaction_count, cache_read_tokens,
          cache_creation_tokens, input_tokens, output_tokens, max_context_tokens,
          source_label
        ) VALUES (
          @id, @project, @projectKey, @cwd, @sourceFile, @startedAt, @endedAt, @durationMs,
          @turnCount, @userTurnCount, @assistantTurnCount, @messageCount,
          @toolCallCount, @errorCount, @model,
          @subagentCount, @subagentsSpawnedTotal, @subagentsMaxConcurrent, @subagentsCompletedTotal,
          @thinkingBlockCount, @compactionCount, @cacheReadTokens,
          @cacheCreationTokens, @inputTokens, @outputTokens, @maxContextTokens,
          @sourceLabel
        )
        ON CONFLICT(id) DO UPDATE SET
          project=excluded.project, project_key=excluded.project_key, cwd=excluded.cwd, source_file=excluded.source_file,
          started_at=excluded.started_at, ended_at=excluded.ended_at, duration_ms=excluded.duration_ms,
          turn_count=excluded.turn_count, user_turn_count=excluded.user_turn_count,
          assistant_turn_count=excluded.assistant_turn_count, message_count=excluded.message_count,
          tool_call_count=excluded.tool_call_count, error_count=excluded.error_count,
          model=excluded.model,
          subagent_count=excluded.subagent_count,
          subagents_spawned_total=excluded.subagents_spawned_total,
          subagents_max_concurrent=excluded.subagents_max_concurrent,
          subagents_completed_total=excluded.subagents_completed_total,
          thinking_block_count=excluded.thinking_block_count, compaction_count=excluded.compaction_count,
          cache_read_tokens=excluded.cache_read_tokens, cache_creation_tokens=excluded.cache_creation_tokens,
          input_tokens=excluded.input_tokens, output_tokens=excluded.output_tokens,
          max_context_tokens=excluded.max_context_tokens, source_label=excluded.source_label`
      )
      .run({
        ...session,
        subagentsSpawnedTotal: session.subagentCount,
        subagentsMaxConcurrent: session.subagentsMaxConcurrent,
        subagentsCompletedTotal: session.subagentsCompleted,
      });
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
  // Legacy rows (pre-v5) won't have the new subagents_* columns. They
  // are defaulted to 0 by the migration; fall back to the same.
  const spawned = Number(row.subagents_spawned_total) || 0;
  const max = Number(row.subagents_max_concurrent) || 0;
  const completed = Number(row.subagents_completed_total) || 0;
  return {
    id: String(row.id),
    project: String(row.project),
    projectKey: String(row.project_key || row.cwd || row.project || ""),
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
    subagentCount: spawned,
    subagentsMaxConcurrent: max,
    subagentsCompleted: completed,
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
      `INSERT INTO tool_calls (session_id, tool_name, ts, status, turn_index, input_preview, category, file_path, command, size_delta, is_incomplete, is_orphaned)
       VALUES (@sessionId, @toolName, @ts, @status, @turnIndex, @inputPreview, @category, @filePath, @command, @sizeDelta, @isIncomplete, @isOrphaned)`
    );
    const insertAll = this.db.transaction((rows: ToolCallRecord[]) => {
      for (const row of rows) stmt.run({
        ...row,
        isIncomplete: row.isIncomplete ? 1 : 0,
        isOrphaned: row.isOrphaned ? 1 : 0,
      });
    });
    insertAll(calls);
  }

  /** Only tool calls belonging to 'you' sessions — kept in sync with
   * SessionRepository.all() so combining the two never leaks a team
   * member's tool activity into the local user's screens. */
  all(sinceTs = 0, opts: { verifiedOnly?: boolean } = {}): ToolCallRecord[] {
    const verifiedClause = opts.verifiedOnly ? "AND tool_calls.is_incomplete = 0 AND tool_calls.is_orphaned = 0" : "";
    const rows = this.db
      .prepare(
        `SELECT tool_calls.* FROM tool_calls
         JOIN sessions ON sessions.id = tool_calls.session_id
         WHERE tool_calls.ts >= ? AND sessions.source_label = 'you' ${verifiedClause}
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
    isIncomplete: !!row.is_incomplete,
    isOrphaned: !!row.is_orphaned,
  };
}

export class GitCommitRepository {
  constructor(private db: Db) {}

  /**
   * UPSERT git commits so attribution can be re-evaluated on every
   * sync (BUG #2). The old INSERT OR IGNORE left stale `is_ai_attributed`
   * rows in place forever, so a commit that had no matching session
   * at first sync but matched one later would never be upgraded.
   *
   * We update every field EXCEPT the algorithm version field for
   * already-stored explicit-trailer rows — those are factual claims
   * in the message and shouldn't be silently rewritten by correlation.
   */
  upsertMany(commits: GitCommitRecord[]): void {
    if (commits.length === 0) return;
    const stmt = this.db.prepare(
      `INSERT INTO git_commits (
        hash, repo, author, author_email, ts, message, insertions, deletions,
        files_changed, attribution_source, attribution_confidence,
        attribution_algorithm_version
      ) VALUES (
        @hash, @repo, @author, @authorEmail, @ts, @message, @insertions,
        @deletions, @filesChanged, @attributionSource, @attributionConfidence,
        @attributionAlgorithmVersion
      )
      ON CONFLICT(repo, hash) DO UPDATE SET
        author = excluded.author,
        author_email = excluded.author_email,
        ts = excluded.ts,
        message = excluded.message,
        insertions = excluded.insertions,
        deletions = excluded.deletions,
        files_changed = excluded.files_changed,
        attribution_source = CASE
          WHEN git_commits.attribution_source = 'explicit' THEN 'explicit'
          ELSE excluded.attribution_source
        END,
        attribution_confidence = CASE
          WHEN git_commits.attribution_source = 'explicit' THEN 'high'
          ELSE excluded.attribution_confidence
        END,
        attribution_algorithm_version = excluded.attribution_algorithm_version`
    );
    const insertAll = this.db.transaction((rows: GitCommitRecord[]) => {
      for (const row of rows) stmt.run(row);
    });
    insertAll(commits);
  }

  /** Backwards-compatible alias for older call sites. */
  insertMany(commits: GitCommitRecord[]): void {
    this.upsertMany(commits);
  }

  all(sinceTs = 0): GitCommitRecord[] {
    const rows = this.db
      .prepare(`SELECT * FROM git_commits WHERE ts >= ? ORDER BY ts ASC`)
      .all(sinceTs) as Array<Record<string, unknown>>;
    return rows.map(rowToCommit);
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
    attributionSource: (row.attribution_source as GitCommitRecord["attributionSource"]) ?? "unknown",
    attributionConfidence:
      (row.attribution_confidence as GitCommitRecord["attributionConfidence"]) ?? "unknown",
    attributionAlgorithmVersion: Number(row.attribution_algorithm_version) || 1,
  };
}

export class IngestStateRepository {
  constructor(private db: Db) {}

  /** Look up a row by (source_label, path). The legacy `get(path)`
   * overload still works for `source_label = 'you'`, which is the
   * only source the codebase creates today. */
  get(filePath: string, sourceLabel = "you"): IngestFileState | undefined {
    const row = this.db
      .prepare(`SELECT * FROM ingest_files WHERE source_label = ? AND path = ?`)
      .get(sourceLabel, filePath) as Record<string, unknown> | undefined;
    if (!row) return undefined;
    return rowToIngestState(row);
  }

  /** All rows for a given source. Used by the reconciliation pass
   * to detect deletions and moves (BUG #4). */
  listForSource(sourceLabel = "you"): IngestFileState[] {
    const rows = this.db
      .prepare(`SELECT * FROM ingest_files WHERE source_label = ?`)
      .all(sourceLabel) as Array<Record<string, unknown>>;
    return rows.map(rowToIngestState);
  }

  /** UPSERT by (source_label, path). The legacy schema still keeps
   * `path` as a PRIMARY KEY, so the migration left a per-source
   * unique index in place and we look up rows through that. */
  set(state: IngestFileState): void {
    const sourceLabel = state.sourceLabel || "you";
    this.db
      .prepare(
        `INSERT INTO ingest_files (path, mtime_ms, size, session_id, source_label, content_hash, ingested_at)
         VALUES (@path, @mtimeMs, @size, @sessionId, @sourceLabel, @contentHash, @ingestedAt)
         ON CONFLICT(path) DO UPDATE SET
           mtime_ms = excluded.mtime_ms,
           size = excluded.size,
           session_id = excluded.session_id,
           source_label = excluded.source_label,
           content_hash = excluded.content_hash,
           ingested_at = excluded.ingested_at`
      )
      .run({
        path: state.path,
        mtimeMs: state.mtimeMs,
        size: state.size,
        sessionId: state.sessionId,
        sourceLabel,
        contentHash: state.contentHash,
        ingestedAt: state.ingestedAt || Date.now(),
      });
  }

  /** Delete a row — used by the reconciliation pass when a file
   * is no longer present on disk. The default source label is "you"
   * for backwards compat. */
  delete(filePath: string, sourceLabel = "you"): void {
    this.db
      .prepare(`DELETE FROM ingest_files WHERE source_label = ? AND path = ?`)
      .run(sourceLabel, filePath);
  }
}

function rowToIngestState(row: Record<string, unknown>): IngestFileState {
  return {
    path: String(row.path),
    mtimeMs: Number(row.mtime_ms),
    size: Number(row.size),
    sessionId: (row.session_id as string | null) ?? null,
    sourceLabel: String(row.source_label ?? "you"),
    contentHash: String(row.content_hash ?? ""),
    ingestedAt: Number(row.ingested_at) || 0,
  };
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
