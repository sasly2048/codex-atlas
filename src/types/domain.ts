/** Shared domain types used across services, analytics, db and reports. */

export interface SessionRecord {
  id: string;
  /**
   * Short display label for the project, derived from the last two
   * cwd segments. Use `projectKey` as the stable identity for
   * analytics that need to disambiguate (BUG #16). */
  project: string;
  /** Canonical full cwd. Two sessions with the same projectKey are
   * the same project; two sessions with the same project but different
   * projectKey are NOT. */
  projectKey: string;
  cwd: string | null;
  sourceFile: string;
  startedAt: number; // epoch ms
  endedAt: number; // epoch ms
  durationMs: number;
  turnCount: number;
  userTurnCount: number;
  assistantTurnCount: number;
  messageCount: number;
  toolCallCount: number;
  errorCount: number;
  model: string | null;
  /**
   * Total subagents spawned in this session (every spawn_agent call).
   * Previously this field reported the maximum concurrent in-flight
   * subagents, which is a different metric. Use `subagentsMaxConcurrent`
   * for that. See analytics notes in src/db/schema.ts v5.
   */
  subagentCount: number;
  /** Peak number of in-flight subagents at any moment during the session. */
  subagentsMaxConcurrent: number;
  /** Subagents that returned a function_call_output (any status). */
  subagentsCompleted: number;
  thinkingBlockCount: number;
  compactionCount: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  inputTokens: number;
  outputTokens: number;
  /** Largest single-turn (input + cache_read + cache_creation) seen in the
   * session — the best available proxy for how full the context window got,
   * since transcripts don't record the model's actual context-window limit. */
  maxContextTokens: number;
  /** Who this session came from — 'you' by default, or a team member name
   * when ingested via config.team.members. Lets one database aggregate
   * more than one person's Codex history (see analytics/team.ts). */
  sourceLabel: string;
}

export type ToolStatus = "success" | "error" | "denied" | "unknown";

export interface ToolCallRecord {
  id?: number;
  sessionId: string;
  toolName: string;
  ts: number; // epoch ms
  status: ToolStatus;
  turnIndex: number;
  inputPreview: string | null;
  category: ToolCategory;
  filePath: string | null;
  command: string | null;
  /** Net characters added for Edit/Write/MultiEdit calls (new - old length). */
  sizeDelta: number | null;
  /**
   * BUG #11 — true for tool calls where the parser could not link
   * the function_call to a function_call_output because the call had
   * no `call_id` (and so was flushed immediately as `status: "unknown"`).
   * Analytics that want only verified tool activity should filter
   * these out.
   */
  isIncomplete: boolean;
  /**
   * BUG #10 — true for function_call_output entries the parser saw
   * without a matching pending function_call (orphaned). Currently
   * we don't insert orphaned records into `tool_calls` at all —
   * we just count them in the parse diagnostic so the CLI can warn —
   * so this field is `false` on every persisted row. Kept on the
   * type so future code (e.g. a "raw events" view) can mark them.
   */
  isOrphaned: boolean;
}

export type ToolCategory =
  | "read"
  | "write"
  | "edit"
  | "search"
  | "execute"
  | "git"
  | "web"
  | "task"
  | "other";

export interface GitCommitRecord {
  hash: string;
  repo: string;
  author: string;
  authorEmail: string | null;
  ts: number;
  message: string;
  insertions: number;
  deletions: number;
  filesChanged: number;
  /**
   * Where the AI-attribution decision came from. The legacy boolean
   * `is_ai_attributed` field is no longer used; this enum replaces it.
   *  - explicit    : the commit message contains a Codex/GPT trailer
   *                   or a "Generated with Codex" line (factual claim)
   *  - correlated  : the commit timestamp falls inside a Codex session
   *                   window (heuristic, not factual)
   *  - inferred    : reserved for future ML-based attribution
   *  - unknown     : no Codex session, no explicit signal
   */
  attributionSource: "explicit" | "correlated" | "inferred" | "unknown";
  /**
   * Confidence in the attribution. `low` for time-window correlations
   * (a human can commit during a Codex session), `high` for explicit
   * trailers in the message, `unknown` when no signal is present.
   */
  attributionConfidence: "low" | "medium" | "high" | "unknown";
  /** Schema/algorithm version. Bump when the attribution rules change
   * so the system can re-evaluate old commits. */
  attributionAlgorithmVersion: number;
}

/** Bump this constant whenever the attribution rules change. Stored on
 * every git_commit row so analytics can detect when older commits
 * were evaluated under outdated logic. */
export const ATTRIBUTION_ALGORITHM_VERSION = 2;

/** Ingest-file reconciliation state. */
export type IngestState = "new" | "modified" | "unchanged" | "deleted" | "moved" | "failed";

export interface DailyRollup {
  date: string; // YYYY-MM-DD
  hours: number;
  sessions: number;
  commits: number;
  toolCalls: number;
  ghostDay: boolean;
}

export interface IngestFileState {
  /** Canonical path used as the row key. Same as `path` for legacy v1
   * rows; newer code uses the (source_label, path) unique index. */
  path: string;
  mtimeMs: number;
  size: number;
  sessionId: string | null;
  /** Which logical source this row belongs to (e.g. "you" or a team
   * member name). Combined with `path` to uniquely identify a file. */
  sourceLabel: string;
  /** SHA-256 of the file content. Empty string for legacy rows. */
  contentHash: string;
  /** When the file was last successfully ingested (epoch ms). 0 for
   * legacy rows. */
  ingestedAt: number;
}
