import type { SessionRecord } from "../types/domain.js";
import { monthKey } from "../utils/dates.js";
import { countBy, groupBy, sum, topEntries } from "../utils/numbers.js";

/** Consolidates: cc-model, cc-model-selector. */
export interface ModelUsageReport {
  byModel: Array<[string, number]>; // session counts
  hoursByModel: Array<[string, number]>;
  timeline: Array<{ month: string; models: Record<string, number> }>;
}

export function computeModelUsageReport(sessions: SessionRecord[]): ModelUsageReport {
  const withModel = sessions.filter((s): s is SessionRecord & { model: string } => !!s.model);
  const byModel = topEntries(countBy(withModel, (s) => s.model), 10);

  const hoursMap = new Map<string, number>();
  for (const s of withModel) {
    hoursMap.set(s.model, (hoursMap.get(s.model) ?? 0) + s.durationMs / 3_600_000);
  }
  const hoursByModel = topEntries(hoursMap, 10);

  const byMonth = groupBy(withModel, (s) => monthKey(s.startedAt));
  const timeline = [...byMonth.entries()]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([month, bucket]) => {
      const models: Record<string, number> = {};
      for (const s of bucket) models[s.model] = (models[s.model] ?? 0) + 1;
      return { month, models };
    });

  return { byModel, hoursByModel, timeline };
}

export type TaskComplexity = "trivial" | "simple" | "moderate" | "complex" | "research";

const MODEL_RECOMMENDATIONS: Record<TaskComplexity, { model: string; reason: string }> = {
  trivial: {
    model: "gpt-5.6-luna",
    reason: "Fast and cheap — well-suited for lookups, formatting, one-line edits, or read-only inspections.",
  },
  simple: {
    model: "gpt-5.6-luna",
    reason: "Well-scoped single-file changes rarely need a frontier model; Luna's latency wins compound on quick tasks.",
  },
  moderate: {
    model: "gpt-5.6-terra",
    reason: "Multi-file changes and moderate reasoning benefit from Terra's balance of speed and depth.",
  },
  complex: {
    model: "gpt-5.6-terra",
    reason: "Architectural decisions, ambiguous requirements, or large refactors reward Terra's deeper reasoning at high effort.",
  },
  research: {
    model: "gpt-5.6-sol",
    reason: "Open-ended investigation and synthesis across many sources favor Sol's xhigh reasoning budget.",
  },
};

/** cc-model-selector's core idea distilled: map a self-reported task
 * complexity to a model recommendation. Kept intentionally simple — this
 * is a heuristic starting point, not a scored classifier. */
export function recommendModel(complexity: TaskComplexity): { model: string; reason: string } {
  return MODEL_RECOMMENDATIONS[complexity];
}

export function totalDurationHours(sessions: SessionRecord[]): number {
  return sum(sessions.map((s) => s.durationMs)) / 3_600_000;
}
