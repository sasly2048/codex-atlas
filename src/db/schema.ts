/** Schema versions are applied in order by Database#migrate(). Add new
 * numbered entries rather than editing old ones — SQLite files already on
 * disk have run the earlier migrations and must not see them change. */
export const MIGRATIONS: string[] = [
  // v1: base schema
  `
  CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    project TEXT NOT NULL,
    cwd TEXT,
    source_file TEXT NOT NULL,
    started_at INTEGER NOT NULL,
    ended_at INTEGER NOT NULL,
    duration_ms INTEGER NOT NULL,
    turn_count INTEGER NOT NULL DEFAULT 0,
    user_turn_count INTEGER NOT NULL DEFAULT 0,
    assistant_turn_count INTEGER NOT NULL DEFAULT 0,
    message_count INTEGER NOT NULL DEFAULT 0,
    tool_call_count INTEGER NOT NULL DEFAULT 0,
    error_count INTEGER NOT NULL DEFAULT 0,
    model TEXT,
    subagent_count INTEGER NOT NULL DEFAULT 0,
    thinking_block_count INTEGER NOT NULL DEFAULT 0,
    compaction_count INTEGER NOT NULL DEFAULT 0,
    cache_read_tokens INTEGER NOT NULL DEFAULT 0,
    cache_creation_tokens INTEGER NOT NULL DEFAULT 0,
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    max_context_tokens INTEGER NOT NULL DEFAULT 0
  );

  CREATE INDEX IF NOT EXISTS idx_sessions_started_at ON sessions(started_at);
  CREATE INDEX IF NOT EXISTS idx_sessions_project ON sessions(project);

  CREATE TABLE IF NOT EXISTS tool_calls (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    tool_name TEXT NOT NULL,
    ts INTEGER NOT NULL,
    status TEXT NOT NULL,
    turn_index INTEGER NOT NULL,
    input_preview TEXT,
    category TEXT NOT NULL,
    file_path TEXT,
    command TEXT,
    size_delta INTEGER
  );

  CREATE INDEX IF NOT EXISTS idx_tool_calls_session ON tool_calls(session_id);
  CREATE INDEX IF NOT EXISTS idx_tool_calls_ts ON tool_calls(ts);
  CREATE INDEX IF NOT EXISTS idx_tool_calls_tool ON tool_calls(tool_name);

  CREATE TABLE IF NOT EXISTS git_commits (
    hash TEXT NOT NULL,
    repo TEXT NOT NULL,
    author TEXT NOT NULL,
    author_email TEXT,
    ts INTEGER NOT NULL,
    message TEXT NOT NULL,
    insertions INTEGER NOT NULL DEFAULT 0,
    deletions INTEGER NOT NULL DEFAULT 0,
    files_changed INTEGER NOT NULL DEFAULT 0,
    is_ai_attributed INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (repo, hash)
  );

  CREATE INDEX IF NOT EXISTS idx_git_commits_ts ON git_commits(ts);

  CREATE TABLE IF NOT EXISTS ingest_files (
    path TEXT PRIMARY KEY,
    mtime_ms REAL NOT NULL,
    size INTEGER NOT NULL,
    session_id TEXT
  );

  CREATE TABLE IF NOT EXISTS kv_cache (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );
  `,
  // v2: tag sessions with who they came from, so a single database can hold
  // more than one person's Codex history (see analytics/team.ts).
  // Also adds the indices that depend on `source_label` here, not in
  // v1 (a previous revision of v1 referenced `source_label` before v2
  // created it, which crashed fresh DBs with "no such column").
  `
  ALTER TABLE sessions ADD COLUMN source_label TEXT NOT NULL DEFAULT 'you';
  CREATE INDEX IF NOT EXISTS idx_sessions_source_label ON sessions(source_label);
  CREATE INDEX IF NOT EXISTS idx_sessions_source_started ON sessions(source_label, started_at);
  CREATE INDEX IF NOT EXISTS idx_sessions_started_ended ON sessions(started_at, ended_at);
  `,
  // v3: split the boolean AI-attribution flag into source + confidence +
  // algorithm version, and add source_label + content_hash to
  // ingest_files so each row has a stable identity beyond a single
  // path (BUG #1, #2, #5, #20). The migration is non-destructive: the
  // old is_ai_attributed integer is preserved (mapped to "correlated"
  // when it was 1, "unknown" when 0) and the new columns default
  // safely to "unknown" so the upsert path can fill them in.
  `
  ALTER TABLE git_commits ADD COLUMN attribution_source TEXT NOT NULL DEFAULT 'unknown';
  ALTER TABLE git_commits ADD COLUMN attribution_confidence TEXT NOT NULL DEFAULT 'unknown';
  ALTER TABLE git_commits ADD COLUMN attribution_algorithm_version INTEGER NOT NULL DEFAULT 1;
  UPDATE git_commits
    SET attribution_source = CASE WHEN is_ai_attributed = 1 THEN 'correlated' ELSE 'unknown' END,
        attribution_confidence = CASE WHEN is_ai_attributed = 1 THEN 'low' ELSE 'unknown' END
    WHERE attribution_source = 'unknown';
  `,
  // v4: source_label + content_hash + ingested_at on ingest_files.
  // The legacy `path` PRIMARY KEY can't represent the same physical
  // file being associated with two different sources (you + a team
  // member). We add the columns and a unique index on (source_label,
  // path); the legacy PRIMARY KEY is left in place so existing rows
  // still have a unique handle, but new lookups go through the new
  // index.
  `
  ALTER TABLE ingest_files ADD COLUMN source_label TEXT NOT NULL DEFAULT 'you';
  ALTER TABLE ingest_files ADD COLUMN content_hash TEXT NOT NULL DEFAULT '';
  ALTER TABLE ingest_files ADD COLUMN ingested_at INTEGER NOT NULL DEFAULT 0;
  CREATE UNIQUE INDEX IF NOT EXISTS idx_ingest_files_source_path
    ON ingest_files(source_label, path);
  CREATE INDEX IF NOT EXISTS idx_ingest_files_hash ON ingest_files(content_hash);
  `,
  // v5: real subagent metrics. BUG #14 — the previous `subagent_count`
  // was actually the max concurrent pending spawns, not the total
  // subagents spawned. Split into:
  //   subagents_spawned_total   — every spawn_agent that ran
  //   subagents_max_concurrent  — peak in-flight at any moment
  //   subagents_completed_total — spawn_agent calls that returned
  //                                a function_call_output (any status)
  // Keep `subagent_count` as an alias for subagents_spawned_total so
  // existing analytics screens keep working.
  `
  ALTER TABLE sessions ADD COLUMN subagents_spawned_total INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE sessions ADD COLUMN subagents_max_concurrent INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE sessions ADD COLUMN subagents_completed_total INTEGER NOT NULL DEFAULT 0;
  `,
  // v6: tool_call data quality columns. BUG #10 / BUG #11:
  //   is_incomplete — set when the function_call had no call_id and
  //     was flushed immediately; analytics that want verified tool
  //     activity should filter these out.
  //   is_orphaned — set when a function_call_output arrived with no
  //     matching pending call; we don't currently persist orphaned
  //     rows but the column is here for the "raw events" view.
  // Also adds `project_key` to sessions so BUG #16 — two sessions
  // with the same short project label but different cwds — can be
  // disambiguated analytically.
  `
  ALTER TABLE tool_calls ADD COLUMN is_incomplete INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE tool_calls ADD COLUMN is_orphaned INTEGER NOT NULL DEFAULT 0;
  CREATE INDEX IF NOT EXISTS idx_tool_calls_verified ON tool_calls(session_id, is_incomplete) WHERE is_incomplete = 0 AND is_orphaned = 0;
  ALTER TABLE sessions ADD COLUMN project_key TEXT NOT NULL DEFAULT '';
  `,
];
