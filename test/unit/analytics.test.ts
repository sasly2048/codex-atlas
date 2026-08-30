import { describe, expect, it } from "vitest";
import { computeSessionStats } from "../../src/analytics/session-stats.js";
import { computeToolUsageStats } from "../../src/analytics/tool-usage.js";
import { computeStreakStats } from "../../src/analytics/streaks.js";
import { computeCurrentStreak } from "../../src/analytics/forecast.js";
import { computeCostReport } from "../../src/analytics/cost.js";
import type { SessionRecord, ToolCallRecord } from "../../src/types/domain.js";

function session(overrides: Partial<SessionRecord>): SessionRecord {
  return {
    id: "s",
    project: "demo",
    cwd: null,
    sourceFile: "f.jsonl",
    startedAt: 0,
    endedAt: 0,
    durationMs: 0,
    turnCount: 0,
    userTurnCount: 0,
    assistantTurnCount: 0,
    messageCount: 0,
    toolCallCount: 0,
    errorCount: 0,
    model: null,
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

function call(overrides: Partial<ToolCallRecord>): ToolCallRecord {
  return {
    sessionId: "s",
    toolName: "shell_command",
    ts: 0,
    status: "success",
    turnIndex: 0,
    inputPreview: null,
    category: "execute",
    filePath: null,
    command: null,
    sizeDelta: null,
    ...overrides,
  };
}

describe("computeSessionStats", () => {
  it("returns zeroed stats for an empty session list", () => {
    const stats = computeSessionStats([]);
    expect(stats.totalSessions).toBe(0);
    expect(stats.totalHours).toBe(0);
  });

  it("computes totals, averages and fire-and-forget rate", () => {
    const sessions = [
      session({ id: "a", durationMs: 3_600_000, turnCount: 10, userTurnCount: 1 }),
      session({ id: "b", durationMs: 1_800_000, turnCount: 4, userTurnCount: 3 }),
    ];
    const stats = computeSessionStats(sessions);
    expect(stats.totalSessions).toBe(2);
    expect(stats.totalHours).toBeCloseTo(1.5);
    expect(stats.avgTurnsPerSession).toBe(7);
    expect(stats.fireAndForgetRate).toBe(0.5); // only session "a" has userTurnCount <= 1
  });

  it("flags a marathon session as a health warning", () => {
    const sessions = [session({ id: "a", durationMs: 5 * 3_600_000 })];
    const stats = computeSessionStats(sessions);
    expect(stats.healthWarnings.some((w) => w.includes("4 hours"))).toBe(true);
  });
});

describe("computeToolUsageStats", () => {
  it("computes tool frequency, ratios and first/last tool per session", () => {
    const calls = [
      call({ sessionId: "s1", toolName: "shell_command", turnIndex: 0 }),
      call({ sessionId: "s1", toolName: "update_plan", turnIndex: 1, category: "task" }),
      call({ sessionId: "s1", toolName: "apply_patch", turnIndex: 2, category: "edit" }),
    ];
    const stats = computeToolUsageStats(calls);

    expect(stats.totalCalls).toBe(3);
    expect(stats.firstToolCounts).toContainEqual(["shell_command", 1]);
    expect(stats.lastToolCounts).toContainEqual(["apply_patch", 1]);
    expect(stats.topPairs.some(([pair]) => pair === "shell_command -> update_plan")).toBe(true);
  });

  it("returns empty-safe defaults with no tool calls", () => {
    const stats = computeToolUsageStats([]);
    expect(stats.totalCalls).toBe(0);
    expect(stats.byTool).toEqual([]);
  });
});

describe("computeStreakStats", () => {
  it("computes error rate and streak lengths across sessions", () => {
    const calls = [
      call({ sessionId: "s1", turnIndex: 0, status: "success" }),
      call({ sessionId: "s1", turnIndex: 1, status: "success" }),
      call({ sessionId: "s1", turnIndex: 2, status: "error", toolName: "shell_command" }),
      call({ sessionId: "s1", turnIndex: 3, status: "success", toolName: "shell_command" }),
    ];
    const stats = computeStreakStats(calls);
    expect(stats.totalErrors).toBe(1);
    expect(stats.errorRate).toBe(0.25);
    expect(stats.selfRecoveryRate).toBe(1); // the failing call is retried successfully right after
  });

  it("reports zero error rate when nothing failed", () => {
    const calls = [call({ status: "success" }), call({ status: "success" })];
    const stats = computeStreakStats(calls);
    expect(stats.errorRate).toBe(0);
    expect(stats.failureRateByTool).toEqual([]);
  });
});

describe("computeCurrentStreak", () => {
  const DAY = 24 * 60 * 60 * 1000;

  it("counts consecutive active days ending today", () => {
    const now = Date.parse("2026-03-10T12:00:00.000Z");
    const sessions = [
      session({ startedAt: now }),
      session({ startedAt: now - DAY }),
      session({ startedAt: now - 2 * DAY }),
    ];
    expect(computeCurrentStreak(sessions, now)).toBe(3);
  });

  it("still counts the streak through yesterday if today has no session yet", () => {
    const now = Date.parse("2026-03-10T08:00:00.000Z");
    const sessions = [session({ startedAt: now - DAY })];
    expect(computeCurrentStreak(sessions, now)).toBe(1);
  });

  it("returns 0 once a full day gap breaks the streak", () => {
    const now = Date.parse("2026-03-10T12:00:00.000Z");
    const sessions = [session({ startedAt: now - 3 * DAY })];
    expect(computeCurrentStreak(sessions, now)).toBe(0);
  });

  it("walks by calendar day across a spring-forward DST boundary (BUG #32)", () => {
    // March 8, 2026 is the US spring-forward day. A session at 02:30
    // (which doesn't exist) is recorded as 03:30 instead. Both
    // 2026-03-07 and 2026-03-08 are in the active set; on the day
    // after DST we should still count both.
    const dstDay = Date.parse("2026-03-08T03:30:00.000Z");
    const beforeDst = Date.parse("2026-03-07T12:00:00.000Z");
    const afterDst = Date.parse("2026-03-09T12:00:00.000Z");
    expect(
      computeCurrentStreak(
        [session({ startedAt: dstDay }), session({ startedAt: beforeDst })],
        afterDst
      )
    ).toBe(2);
  });
});

describe("computeCostReport", () => {
  it("computes cache savings as the delta between cached and uncached cost", () => {
    const sessions = [
      session({ inputTokens: 1_000_000, outputTokens: 100_000, cacheReadTokens: 5_000_000, cacheCreationTokens: 0 }),
    ];
    const report = computeCostReport(sessions);
    expect(report.cacheSavingsUsd).toBeGreaterThan(0);
    expect(report.costWithoutCacheUsd).toBeGreaterThan(report.estimatedCostUsd);
  });
});
