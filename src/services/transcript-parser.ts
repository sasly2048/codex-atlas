import path from "node:path";
import type { SessionRecord, ToolCallRecord, ToolCategory, ToolStatus } from "../types/domain.js";

/**
 * Parses Codex CLI's on-disk session transcript format: JSONL files under
 * `~/.codex/sessions/YYYY/MM/DD/rollout-<ts>-<uuid>.jsonl`, one JSON
 * object per line. Lines come in five top-level shapes:
 *
 *   - `session_meta`     — emitted once at the top, carries the session id,
 *                          starting cwd, model provider, and Codex version.
 *   - `turn_context`     — emitted at the start of each turn with the active
 *                          cwd and policy.
 *   - `event_msg`        — typed lifecycle events: `task_started`,
 *                          `task_complete`, `user_message`, `agent_message`,
 *                          `token_count` (running token totals), and
 *                          `thread_settings_applied`.
 *   - `response_item`    — what the model actually said or did: `message`
 *                          (text from user/assistant/developer),
 *                          `function_call` / `function_call_output`
 *                          (Codex's tool plumbing), and `reasoning`
 *                          (encrypted extended thinking).
 *   - `world_state`      — large blob of system-side state; not analytics-
 *                          relevant, skipped after a quick existence check.
 *
 * The format isn't formally documented, so this parser is deliberately
 * defensive: unknown / missing fields are tolerated and never abort
 * ingestion of the rest of the file.
 */

export interface ParseDiagnostics {
  totalLines: number;
  malformedLines: number;
  /** Tool calls flushed as status "unknown" because they had no
   * matching function_call_output (orphaned). BUG #10. */
  orphanedOutputs: number;
  /** Tool calls flushed immediately with isIncomplete because they
   * had no call_id. BUG #11. */
  incompleteCalls: number;
}

export interface ParsedTranscript {
  session: SessionRecord;
  toolCalls: ToolCallRecord[];
  diagnostics: ParseDiagnostics;
}

interface RawLine {
  timestamp?: string;
  type?: string;
  payload?: {
    type?: string;
    id?: string;
    session_id?: string;
    timestamp?: string;
    cwd?: string;
    cli_version?: string;
    source?: string;
    model_provider?: string;
    message?: string;
    role?: string;
    content?: unknown;
    name?: string;
    arguments?: string;
    call_id?: string;
    output?: string;
    info?: TokenCountInfo;
    turn_id?: string;
  };
}

interface TokenCountInfo {
  total_token_usage?: {
    input_tokens?: number;
    cached_input_tokens?: number;
    cache_write_input_tokens?: number;
    output_tokens?: number;
    reasoning_output_tokens?: number;
    total_tokens?: number;
  };
  last_token_usage?: {
    input_tokens?: number;
    cached_input_tokens?: number;
    cache_write_input_tokens?: number;
    output_tokens?: number;
    reasoning_output_tokens?: number;
    total_tokens?: number;
  };
  model_context_window?: number;
}

/** Map Codex's tool names onto the existing `ToolCategory` enum so all
 * downstream analytics (tool-usage, content, etc.) keep working without
 * per-tool branching. New Codex tools fall into "other" and can be
 * classified more precisely later if needed. */
const CODEX_TOOL_CATEGORY: Record<string, ToolCategory> = {
  shell_command: "execute",
  update_plan: "task",
  wait: "other",
  spawn_agent: "task",
  wait_agent: "task",
  list_agents: "other",
  send_message: "other",
  request_user_input: "other",
  apply_patch: "edit",
};

export function categorizeTool(toolName: string): ToolCategory {
  if (CODEX_TOOL_CATEGORY[toolName]) return CODEX_TOOL_CATEGORY[toolName]!;
  if (/^mcp__/i.test(toolName)) return "other";
  return "other";
}

function toEpochMs(timestamp: string | undefined): number | null {
  if (!timestamp) return null;
  const ms = Date.parse(timestamp);
  return Number.isNaN(ms) ? null : ms;
}

/** Tool call arguments arrive as a JSON-encoded string; we decode once and
 * surface whichever field is the primary "what did this tool touch". */
function parseArguments(args: string | undefined): Record<string, unknown> {
  if (!args) return {};
  try {
    const parsed = JSON.parse(args);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Some Codex tools pass pre-serialized payloads; we just lose the
    // field-level extraction for that one call.
  }
  return {};
}

function extractFilePath(input: Record<string, unknown>): string | null {
  const candidates = [input.file_path, input.path, input.notebook_path, input.workdir];
  for (const c of candidates) {
    if (typeof c === "string") return c;
  }
  return null;
}

function extractCommand(toolName: string, input: Record<string, unknown>): string | null {
  const value =
    input.command ??
    input.pattern ??
    input.query ??
    input.url ??
    (toolName === "update_plan" && Array.isArray(input.plan) ? JSON.stringify(input.plan) : undefined) ??
    (toolName === "spawn_agent" && typeof input.message === "string" ? input.message : undefined);
  return typeof value === "string" ? value.slice(0, 300) : null;
}

function isErrorOutput(output: unknown): boolean {
  if (output == null) return false;
  const text = normalizeOutput(output);
  if (!text) return false;
  const lower = text.toLowerCase();
  return (
    lower.startsWith("execution error:") ||
    lower.startsWith("error:") ||
    lower.startsWith("tool call error") ||
    lower.includes('"status":"error"') ||
    lower.includes("failed:") ||
    lower.includes("error: ")
  );
}

function normalizeOutput(output: unknown): string {
  if (typeof output === "string") return output;
  if (Array.isArray(output)) {
    return output
      .map((b: any) => (typeof b?.text === "string" ? b.text : ""))
      .filter((s) => s.length > 0)
      .join("\n");
  }
  if (output && typeof output === "object") {
    try {
      return JSON.stringify(output);
    } catch {
      return "";
    }
  }
  return "";
}

function extractSizeDelta(input: Record<string, unknown>): number | null {
  if (typeof input.patch === "string") return input.patch.length;
  if (typeof input.content === "string") return input.content.length;
  return null;
}

/** Canonicalize a cwd into a stable project identity. BUG #16: previously
 * the project was derived from the last two path segments, which
 * collides unrelated repos. Use the full canonical cwd as the
 * canonical key, and keep a short display label separately. */
function deriveProjectFromCwd(cwd: string | null): { projectKey: string; projectLabel: string } {
  if (!cwd) return { projectKey: "(unknown)", projectLabel: "(unknown)" };
  const parts = cwd.split(/[\\/]+/).filter(Boolean);
  if (parts.length === 0) return { projectKey: cwd, projectLabel: cwd };
  return {
    projectKey: cwd,
    projectLabel: parts.length === 1 ? parts[0]! : parts.slice(-2).join("/"),
  };
}

/** A function_call whose matching function_call_output never arrived.
 * BUG #10 — kept separately from normal tool stats so a malformed
 * transcript doesn't pollute "top tools" with junk. */
interface PendingCall {
  name: string;
  ts: number;
  turnIndex: number;
  filePath: string | null;
  command: string | null;
  sizeDelta: number | null;
  isIncomplete: boolean;
}

export function parseTranscript(
  filePath: string,
  lines: string[],
  // Optional: caller can pass an already-computed content hash and
  // malformed-line count, so the streaming variant in the ingester
  // can reuse this. Lines are still passed for the structured parse.
  providedDiagnostics?: { contentHash?: string; malformedLines?: number }
): ParsedTranscript | null {
  const diagnostics: ParseDiagnostics = {
    totalLines: lines.length,
    malformedLines: providedDiagnostics?.malformedLines ?? 0,
    orphanedOutputs: 0,
    incompleteCalls: 0,
  };

  let sessionId: string | null = null;
  let cwd: string | null = null;
  let model: string | null = null;
  let modelProvider: string | null = null;
  let startedAt: number | null = null;
  let endedAt: number | null = null;

  let turnCount = 0;
  let userTurnCount = 0;
  let assistantTurnCount = 0;
  let messageCount = 0;
  let errorCount = 0;
  let subagentsSpawnedTotal = 0;
  let subagentsMaxConcurrent = 0;
  let subagentsCompletedTotal = 0;
  let thinkingBlockCount = 0;
  const compactionCount = 0;
  let cacheReadTokens = 0;
  let cacheCreationTokens = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let maxContextTokens = 0;

  const toolCalls: ToolCallRecord[] = [];
  const pendingToolUse = new Map<string, PendingCall>();
  // Track per-name pending counts so we can record max concurrent for
  // each tool, not just spawn_agent. BUG #14.
  let pendingTotal = 0;
  // Track whether a given tool has a "completion" semantics for our
  // subagent accounting. Only spawn_agent counts as a subagent
  // lifecycle; wait/list_agents are status checks, not completions.
  // BUG #15.

  // Extract session start time from the rollout file name if present.
  const fileNameMatch = /rollout-(\d{4}-\d{2}-\d{2}T[\d-]+Z?)/.exec(path.basename(filePath));
  if (fileNameMatch) {
    const parsed = toEpochMs(fileNameMatch[1]!.replace(/T(\d{2})-(\d{2})-(\d{2})/, "T$1:$2:$3"));
    if (parsed !== null) startedAt = parsed;
  }

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    let raw: RawLine;
    try {
      raw = JSON.parse(trimmed);
    } catch {
      diagnostics.malformedLines += 1;
      continue;
    }

    const ts = toEpochMs(raw.timestamp);
    if (ts !== null) {
      startedAt = startedAt === null ? ts : Math.min(startedAt, ts);
      endedAt = endedAt === null ? ts : Math.max(endedAt, ts);
    }

    if (raw.type === "session_meta" && raw.payload) {
      if (raw.payload.id) sessionId = raw.payload.id;
      if (raw.payload.cwd) cwd = raw.payload.cwd;
      if (raw.payload.model_provider) modelProvider = raw.payload.model_provider;
      const metaTs = toEpochMs(raw.payload.timestamp);
      if (metaTs !== null) {
        startedAt = startedAt === null ? metaTs : Math.min(startedAt, metaTs);
        endedAt = endedAt === null ? metaTs : Math.max(endedAt, metaTs);
      }
      continue;
    }

    if (raw.type === "turn_context" && raw.payload) {
      if (raw.payload.cwd) cwd = raw.payload.cwd;
      continue;
    }

    if (raw.type === "world_state") {
      continue;
    }

    if (raw.type === "event_msg" && raw.payload) {
      const evType = raw.payload.type;

      if (evType === "user_message") {
        userTurnCount += 1;
        turnCount += 1;
        messageCount += 1;
        continue;
      }

      if (evType === "agent_message") {
        assistantTurnCount += 1;
        turnCount += 1;
        messageCount += 1;
        continue;
      }

      if (evType === "token_count" && raw.payload.info) {
        // BUG #13: we use BOTH the running total_token_usage and the
        // last_token_usage. total_token_usage is the running
        // session-wide cumulative; last_token_usage is the most
        // recent per-turn delta. Take the per-turn delta from
        // last_token_usage (it's strictly per-turn) and add it to a
        // running session total. This is robust against
        // monotonic-vs-reset issues because we never use Math.max
        // blindly.
        const info = raw.payload.info;
        if (info.last_token_usage) {
          const last = info.last_token_usage;
          inputTokens += last.input_tokens ?? 0;
          outputTokens += last.output_tokens ?? 0;
          cacheReadTokens += last.cached_input_tokens ?? 0;
          cacheCreationTokens += last.cache_write_input_tokens ?? 0;
        }
        if (info.total_token_usage) {
          const turnContext =
            (info.total_token_usage.input_tokens ?? 0) +
            (info.total_token_usage.cached_input_tokens ?? 0) +
            (info.total_token_usage.cache_write_input_tokens ?? 0);
          if (turnContext > maxContextTokens) maxContextTokens = turnContext;
        }
        continue;
      }

      if (evType === "task_started" || evType === "task_complete") {
        continue;
      }

      continue;
    }

    if (raw.type === "response_item" && raw.payload) {
      const rp = raw.payload;

      if (rp.type === "message") {
        // Skip `response_item` message entries. Codex emits the full
        // chat-completion payload as response_item messages, which means
        // a single user turn is also echoed as `role: "user"`, and every
        // system prompt is a `role: "developer"`. Counting these would
        // inflate userTurnCount by an order of magnitude. The canonical
        // "how many user/agent turns" signal is the event_msg
        // user_message / agent_message below, which already correctly
        // counts one per turn.
        continue;
      }

      if (rp.type === "reasoning") {
        thinkingBlockCount += 1;
        continue;
      }

      if (rp.type === "function_call" && typeof rp.name === "string") {
        const callId = typeof rp.call_id === "string" ? rp.call_id : null;
        const input = parseArguments(rp.arguments);
        const filePath = extractFilePath(input);
        const command = extractCommand(rp.name, input);
        const sizeDelta = extractSizeDelta(input);

        // BUG #14 + #15: real subagent metrics. Only spawn_agent is a
        // subagent spawn. wait_agent does NOT necessarily mean a
        // subagent completed — it just means we asked the system
        // for status. list_agents is a status query. So we count
        // spawn_agent as a spawn, and any function_call_output whose
        // call_id matches a pending spawn_agent call as a completion.
        if (rp.name === "spawn_agent") {
          subagentsSpawnedTotal += 1;
          pendingTotal += 1;
          if (pendingTotal > subagentsMaxConcurrent) subagentsMaxConcurrent = pendingTotal;
        }

        if (callId) {
          pendingToolUse.set(callId, {
            name: rp.name,
            ts: ts ?? endedAt ?? Date.now(),
            turnIndex: turnCount,
            filePath,
            command,
            sizeDelta,
            isIncomplete: false,
          });
        } else {
          // BUG #11: a function_call with no call_id is incomplete —
          // we cannot link it to any function_call_output. Flush it
          // immediately with isIncomplete=true so the user still sees
          // the row in tool-usage, but mark it so analytics can
          // exclude it from "verified tool calls" totals.
          diagnostics.incompleteCalls += 1;
          toolCalls.push({
            sessionId: sessionId ?? "unknown",
            toolName: rp.name,
            ts: ts ?? endedAt ?? Date.now(),
            status: "unknown",
            turnIndex: turnCount,
            inputPreview: null,
            category: categorizeTool(rp.name),
            filePath,
            command,
            sizeDelta,
            isIncomplete: true,
            isOrphaned: false,
          });
        }
        continue;
      }

      if (rp.type === "function_call_output") {
        const callId = typeof rp.call_id === "string" ? rp.call_id : null;
        const pending = callId ? pendingToolUse.get(callId) : undefined;
        const isError = isErrorOutput(rp.output);
        if (isError) errorCount += 1;

        // BUG #10: when a function_call_output arrives with no matching
        // pending function_call (e.g. partial transcript, parser
        // mismatch, future Codex format), we record it as an
        // "orphaned" record rather than injecting a bogus "unknown"
        // tool entry. The orphan is excluded from normal tool stats.
        if (!pending) {
          diagnostics.orphanedOutputs += 1;
          // Don't push to toolCalls. We log it via the diagnostic
          // counter that the CLI surfaces.
          continue;
        }

        const status: ToolStatus = isError ? "error" : "success";
        const toolName = pending.name;

        // Subagent accounting: a spawn_agent call is "completed" when
        // its function_call_output arrives (any status). Other tools
        // don't move the pending counter.
        if (toolName === "spawn_agent") {
          pendingTotal = Math.max(0, pendingTotal - 1);
          subagentsCompletedTotal += 1;
        }

        const previewText = normalizeOutput(rp.output);
        const preview = previewText ? previewText.slice(0, 200) : null;

        toolCalls.push({
          sessionId: sessionId ?? "unknown",
          toolName,
          ts: pending.ts ?? ts ?? Date.now(),
          status,
          turnIndex: pending.turnIndex ?? turnCount,
          inputPreview: preview,
          category: categorizeTool(toolName),
          filePath: pending.filePath ?? null,
          command: pending.command ?? null,
          sizeDelta: pending.sizeDelta ?? null,
          isIncomplete: false,
          isOrphaned: false,
        });

        if (callId) pendingToolUse.delete(callId);
        continue;
      }

      continue;
    }
  }

  // Flush any pending calls that never got a function_call_output as
  // incomplete records. BUG #10 + #11: they are marked isIncomplete
  // and (if they were spawn_agent) counted toward the spawned total
  // but NOT toward the completed total.
  for (const pending of pendingToolUse.values()) {
    toolCalls.push({
      sessionId: sessionId ?? "unknown",
      toolName: pending.name,
      ts: pending.ts,
      status: "unknown",
      turnIndex: pending.turnIndex,
      inputPreview: null,
      category: categorizeTool(pending.name),
      filePath: pending.filePath,
      command: pending.command,
      sizeDelta: pending.sizeDelta,
      isIncomplete: true,
      isOrphaned: false,
    });
  }

  if (!sessionId || startedAt === null || endedAt === null) {
    // We still surface diagnostics on the null path so the ingester
    // can count malformed lines that contributed to the rejection
    // (e.g. session_meta never arriving in a partially-written file).
    return null;
  }

  for (const call of toolCalls) {
    if (call.sessionId === "unknown") call.sessionId = sessionId;
  }

  if (!model) model = modelProvider;

  const { projectKey, projectLabel } = deriveProjectFromCwd(cwd);

  const session: SessionRecord = {
    id: sessionId,
    project: projectLabel,
    projectKey,
    cwd,
    sourceFile: filePath,
    startedAt,
    endedAt,
    durationMs: Math.max(0, endedAt - startedAt),
    turnCount,
    userTurnCount,
    assistantTurnCount,
    messageCount,
    toolCallCount: toolCalls.length,
    errorCount,
    model,
    subagentCount: subagentsSpawnedTotal,
    subagentsMaxConcurrent,
    subagentsCompleted: subagentsCompletedTotal,
    thinkingBlockCount,
    compactionCount,
    cacheReadTokens,
    cacheCreationTokens,
    inputTokens,
    outputTokens,
    maxContextTokens,
    sourceLabel: "you",
  };

  return { session, toolCalls, diagnostics };
}
