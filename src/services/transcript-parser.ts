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

export interface ParsedTranscript {
  session: SessionRecord;
  toolCalls: ToolCallRecord[];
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

/** "Command" is a loose slot reused across tool types for their primary
 * free-text argument: shell command (shell_command), plan JSON
 * (update_plan), task description (spawn_agent), etc. */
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

/** Codex's `function_call_output.output` is a string in current rollouts
 * but a content-block array (each `{type:"input_text", text}` carrying
 * its slice of the result) in older ones. Normalize to a single string
 * so downstream code (error detection, preview, etc.) only has one
 * shape to handle. */
function normalizeOutput(output: unknown): string {
  if (typeof output === "string") return output;
  if (Array.isArray(output)) {
    return output
      .map((b: any) => (typeof b?.text === "string" ? b.text : ""))
      .filter((s) => s.length > 0)
      .join("\n");
  }
  if (output && typeof output === "object") {
    // Some tools return structured JSON; surface the JSON text so error
    // detection and previews still work.
    try {
      return JSON.stringify(output);
    } catch {
      return "";
    }
  }
  return "";
}

/** A "size delta" is a net-characters-added metric for write-shaped tools.
 * Not directly exposed by Codex transcripts (no old/new string in
 * apply_patch), so we approximate: for shell commands we count the
 * output length as the "amount of work shown" — a noisy but always-
 * present signal. */
function extractSizeDelta(input: Record<string, unknown>): number | null {
  // apply_patch doesn't carry a per-file diff; the patch text is the
  // closest analog.
  if (typeof input.patch === "string") return input.patch.length;
  if (typeof input.content === "string") return input.content.length;
  return null;
}

/** Extract a sensible "project" label from a rollout file path. The path
 * encodes the date but not the cwd, so we fall back to the session_meta
 * payload's `cwd` once the file is parsed. Before session_meta is seen,
 * `cwd === null` is acceptable — `parseTranscript` returns a session with
 * the cwd that finally shows up. */
function deriveProjectFromCwd(cwd: string | null): string {
  if (!cwd) return "(unknown)";
  const parts = cwd.split(/[\\/]+/).filter(Boolean);
  if (parts.length === 0) return cwd;
  if (parts.length === 1) return parts[0]!;
  return parts.slice(-2).join("/");
}

export function parseTranscript(filePath: string, lines: string[]): ParsedTranscript | null {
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
  let subagentCount = 0;
  let thinkingBlockCount = 0;
  // Codex currently has no in-rollout marker for context-window compaction
  // (the older `type: "summary"` line from Claude Code is absent). We keep
  // the field on the SessionRecord so the schema is stable and surface
  // compactions as 0 until Codex adds a signal; if/when it does, bump
  // this counter in the relevant branch below.
  const compactionCount = 0;
  let cacheReadTokens = 0;
  let cacheCreationTokens = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let maxContextTokens = 0;

  const toolCalls: ToolCallRecord[] = [];
  // Codex emits function_call then function_call_output; the call_id
  // (separate from the response_item id) links them together. Track
  // pending calls by call_id until the matching output arrives.
  const pendingToolUse = new Map<
    string,
    {
      name: string;
      ts: number;
      turnIndex: number;
      filePath: string | null;
      command: string | null;
      sizeDelta: number | null;
    }
  >();
  // Track spawn_agent -> wait_agent pairs as subagent sessions; each
  // spawn_agent starts a new subagent until it returns.
  let pendingSpawns = 0;

  // Extract session start time from the rollout file name if present,
  // since session_meta may not always be the first line.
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
        const info = raw.payload.info;
        const total = info.total_token_usage;
        if (total) {
          const newInput = total.input_tokens ?? 0;
          const newOutput = total.output_tokens ?? 0;
          const newCacheRead = total.cached_input_tokens ?? 0;
          const newCacheWrite = total.cache_write_input_tokens ?? 0;
          inputTokens = Math.max(inputTokens, newInput);
          outputTokens = Math.max(outputTokens, newOutput);
          cacheReadTokens = Math.max(cacheReadTokens, newCacheRead);
          cacheCreationTokens = Math.max(cacheCreationTokens, newCacheWrite);
          const turnContext = newInput + newCacheRead + newCacheWrite;
          maxContextTokens = Math.max(maxContextTokens, turnContext);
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
        // Reserved for future use: in the call_id-present branch we use
        // callId as the pending-map key directly; in the no-call_id branch
        // we flush immediately and never look up by toolId, so the
        // synthetic id is computed and consumed inline.
        const input = parseArguments(rp.arguments);
        const filePath = extractFilePath(input);
        const command = extractCommand(rp.name, input);
        const sizeDelta = extractSizeDelta(input);

        if (rp.name === "spawn_agent") {
          pendingSpawns += 1;
          subagentCount = Math.max(subagentCount, pendingSpawns);
        }

        if (callId) {
          pendingToolUse.set(callId, {
            name: rp.name,
            ts: ts ?? endedAt ?? Date.now(),
            turnIndex: turnCount,
            filePath,
            command,
            sizeDelta,
          });
        } else {
          // No call_id means we can never link a function_call_output
          // back to this call — flush it now as "unknown" so the
          // user still sees a row in their tool-usage screen.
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
          });
        }
        continue;
      }

      if (rp.type === "function_call_output") {
        const callId = typeof rp.call_id === "string" ? rp.call_id : null;
        const pending = callId ? pendingToolUse.get(callId) : undefined;
        const isError = isErrorOutput(rp.output);
        if (isError) errorCount += 1;

        const status: ToolStatus = isError ? "error" : "success";
        const toolName = pending?.name ?? "unknown";

        // Subagent accounting: when a wait_agent / list_agents returns,
        // we treat the resolved subagent as completed.
        if (toolName === "wait_agent" || toolName === "list_agents") {
          pendingSpawns = Math.max(0, pendingSpawns - 1);
        }

        const previewText = normalizeOutput(rp.output);
        const preview = previewText ? previewText.slice(0, 200) : null;

        toolCalls.push({
          sessionId: sessionId ?? "unknown",
          toolName,
          ts: pending?.ts ?? ts ?? Date.now(),
          status,
          turnIndex: pending?.turnIndex ?? turnCount,
          inputPreview: preview,
          category: categorizeTool(toolName),
          filePath: pending?.filePath ?? null,
          command: pending?.command ?? null,
          sizeDelta: pending?.sizeDelta ?? null,
        });

        if (callId) pendingToolUse.delete(callId);
        continue;
      }

      continue;
    }
  }

  // A function_call with no matching function_call_output means the
  // transcript was cut off mid-call (session killed, crash, truncated
  // write) — still worth counting.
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
    });
  }

  if (!sessionId || startedAt === null || endedAt === null) return null;

  for (const call of toolCalls) {
    if (call.sessionId === "unknown") call.sessionId = sessionId;
  }

  // Codex doesn't emit the active model name in the rollout (it goes to
  // the model_provider field, e.g. "openai"); surface the provider as
  // the model so model-usage analytics at least group by provider until
  // we have a richer signal.
  if (!model) model = modelProvider;

  const session: SessionRecord = {
    id: sessionId,
    project: deriveProjectFromCwd(cwd),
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
    subagentCount,
    thinkingBlockCount,
    compactionCount,
    cacheReadTokens,
    cacheCreationTokens,
    inputTokens,
    outputTokens,
    maxContextTokens,
    sourceLabel: "you",
  };

  return { session, toolCalls };
}
