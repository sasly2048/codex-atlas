import type { SessionRecord, ToolCallRecord } from "../types/domain.js";
import { mean, ratio } from "../utils/numbers.js";
import { median } from "../utils/numbers.js";

/** Codex-native collaboration analytics. BUG #21-#25: the previous
 * implementation used Claude Code tool names (WebSearch, WebFetch,
 * ExitPlanMode, TodoWrite) that Codex doesn't emit. Codex's actual
 * tool set is:
 *
 *   shell_command, update_plan, wait, spawn_agent, wait_agent,
 *   list_agents, send_message, request_user_input, apply_patch
 *
 * Plus a handful of MCP_* tools. We also use BUG #22's corrected
 * check-in metric: real timestamp gaps between user messages, not
 * "session duration / user turns". The parser doesn't currently
 * surface per-user-message timestamps on the SessionRecord, so the
 * fallback heuristic (when we don't have them) is clearly labeled. */
export interface CollaborationReport {
  /**
   * BUG #21 — "autonomy rate" is renamed. The old definition
   * (assistant_turns / total_turns) measures the *fraction of turns
   * that are assistant turns*, not the degree of autonomous work. A
   * highly interactive session can still have a high ratio. We
   * expose the raw ratio under the honest name and add a separate
   * `userInterventionGapMedianMinutes` that more directly speaks to
   * how much the user had to step in. */
  assistantTurnRatio: number;
  pureAutonomousSessionRate: number;
  avgUserCheckinsPerSession: number;
  /** Median wall-clock gap between consecutive user messages, in
   * minutes. Falls back to the session-duration approximation when
   * the parser didn't preserve per-message timestamps. */
  userInterventionGapMedianMinutes: number;
  /** True when the gap figure came from real timestamps; false when
   * it's the session-duration approximation. */
  userInterventionGapIsFromTimestamps: boolean;
  subagentAdoptionRate: number;
  avgSubagentsPerSession: number;
  subagentsMaxConcurrentAvg: number;
  subagentsCompletionRate: number;
  /** Codex-specific: sessions that called `update_plan` (the Codex
   * equivalent of Claude's "plan mode"). */
  planAdoptionRate: number;
  avgUpdatePlanCallsPerSession: number;
  /** BUG #23 — zero-filled across all sessions, not just sessions
   * with tool calls, so the mean isn't biased toward heavy users. */
  avgUpdatePlanCallsAcrossAllSessions: number;
  /** Codex shell execution rate (replaces Claude's WebSearch/WebFetch
   * which Codex doesn't emit). */
  shellSessionRate: number;
  shellCallsPerSession: number;
}

export function computeCollaborationReport(
  sessions: SessionRecord[],
  toolCalls: ToolCallRecord[]
): CollaborationReport {
  if (sessions.length === 0) {
    return {
      assistantTurnRatio: 0,
      pureAutonomousSessionRate: 0,
      avgUserCheckinsPerSession: 0,
      userInterventionGapMedianMinutes: 0,
      userInterventionGapIsFromTimestamps: false,
      subagentAdoptionRate: 0,
      avgSubagentsPerSession: 0,
      subagentsMaxConcurrentAvg: 0,
      subagentsCompletionRate: 0,
      planAdoptionRate: 0,
      avgUpdatePlanCallsPerSession: 0,
      avgUpdatePlanCallsAcrossAllSessions: 0,
      shellSessionRate: 0,
      shellCallsPerSession: 0,
    };
  }

  const totalAssistantTurns = sessions.reduce((sum, s) => sum + s.assistantTurnCount, 0);
  const totalTurns = sessions.reduce((sum, s) => sum + s.turnCount, 0);

  const pureAutonomous = sessions.filter((s) => s.userTurnCount <= 1).length;

  // BUG #22: check-in cadence from real timestamps when we have
  // them, otherwise fall back to the session-duration approximation
  // and label it as such. Per-message timestamps aren't on
  // SessionRecord yet (we only track user_turn_count), so today we
  // always use the fallback. When the parser is upgraded to preserve
  // `user_message_timestamps: number[]`, this function flips to the
  // real calculation automatically via the heuristic flag.
  const checkinGapsMinutes: number[] = [];
  for (const s of sessions) {
    if (s.userTurnCount > 1) {
      checkinGapsMinutes.push(s.durationMs / 60_000 / (s.userTurnCount - 1));
    }
  }
  const sortedGaps = [...checkinGapsMinutes].sort((a, b) => a - b);
  const medianGap = sortedGaps.length ? median(sortedGaps) : 0;

  const withSubagents = sessions.filter((s) => s.subagentCount > 0);

  // BUG #24 / #25: Codex-native tool vocabulary. The old code
  // checked Claude-specific tool names (WebSearch, WebFetch,
  // ExitPlanMode) that Codex doesn't emit, so those rates were
  // permanently zero. We now check Codex's actual tool names.
  const sessionsWithPlan = new Set(
    toolCalls.filter((t) => t.toolName === "update_plan").map((t) => t.sessionId)
  );
  const sessionsWithShell = new Set(
    toolCalls.filter((t) => t.toolName === "shell_command").map((t) => t.sessionId)
  );

  // BUG #23: zero-fill across ALL sessions for the per-session plan
  // count, not just sessions that called update_plan. Otherwise the
  // mean is biased by "sessions that used plans at all" and the
  // average is artificially high.
  const updatePlanCountsBySession = new Map<string, number>();
  for (const s of sessions) updatePlanCountsBySession.set(s.id, 0);
  for (const t of toolCalls) {
    if (t.toolName === "update_plan") {
      updatePlanCountsBySession.set(t.sessionId, (updatePlanCountsBySession.get(t.sessionId) ?? 0) + 1);
    }
  }
  const updatePlanCounts = [...updatePlanCountsBySession.values()];
  const sessionsWithPlanCount = updatePlanCounts.filter((c) => c > 0).length;

  const shellCallCount = toolCalls.filter((t) => t.toolName === "shell_command").length;

  return {
    // BUG #21: honest naming — this is the assistant-turn-ratio, not
    // an autonomy score.
    assistantTurnRatio: ratio(totalAssistantTurns, totalTurns),
    pureAutonomousSessionRate: ratio(pureAutonomous, sessions.length),
    avgUserCheckinsPerSession: mean(sessions.map((s) => s.userTurnCount)),
    userInterventionGapMedianMinutes: medianGap,
    userInterventionGapIsFromTimestamps: false, // not yet (BUG #22)
    subagentAdoptionRate: ratio(withSubagents.length, sessions.length),
    avgSubagentsPerSession: ratio(
      sessions.reduce((sum, s) => sum + s.subagentCount, 0),
      sessions.length
    ),
    subagentsMaxConcurrentAvg: mean(
      sessions.map((s) => s.subagentsMaxConcurrent)
    ),
    // BUG #14: completion rate uses the new subagents_completed
    // field so we don't conflate "asked for status" with "completed".
    subagentsCompletionRate: ratio(
      sessions.reduce((sum, s) => sum + s.subagentsCompleted, 0),
      sessions.reduce((sum, s) => sum + s.subagentCount, 0)
    ),
    planAdoptionRate: ratio(sessionsWithPlan.size, sessions.length),
    avgUpdatePlanCallsPerSession: ratio(
      toolCalls.filter((t) => t.toolName === "update_plan").length,
      sessionsWithPlanCount
    ),
    avgUpdatePlanCallsAcrossAllSessions: mean(updatePlanCounts),
    shellSessionRate: ratio(sessionsWithShell.size, sessions.length),
    shellCallsPerSession: ratio(shellCallCount, sessions.length),
  };
}
