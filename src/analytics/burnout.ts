import type { ToolkitConfig } from "../core/config.js";
import type { SessionRecord } from "../types/domain.js";
import { dayKeyLocal as dayKey, hourOfDay, isoWeekKey, WEEKDAY_NAMES, dayOfWeek } from "../utils/dates.js";
import { groupBy, mean, sum } from "../utils/numbers.js";

/** Consolidates: cc-burnout, cc-peak, cc-night-owl, cc-day-pattern, cc-shift,
 * cc-gap, cc-momentum. All read the same started_at/duration series and
 * differ only in how they slice it, so they're computed together here.
 *
 * BUG #29: the `score` and `riskLevel` fields are named "burnout" but
 * the calculation is a custom weighted heuristic. It is NOT a
 * clinically validated burnout measurement, and the user-facing
 * label risks creating false confidence. The `overworkScore` and
 * `overworkRiskLevel` aliases make that honest. */
export interface BurnoutReport {
  /** BUG #29 — internal name; the user-facing "burnout risk" label is
   * misleading for an unvalidated heuristic. The legacy `score` field
   * carries the same value. */
  overworkScore: number;
  score: number; // alias of overworkScore; kept for back-compat
  riskLevel: "low" | "moderate" | "high" | "severe";
  /** BUG #29 — also renamed. This is a workload signal, not a
   * clinical burnout assessment. The legacy `factors` field carries
   * the same value. */
  overworkFactors: string[];
  factors: string[]; // alias of overworkFactors
  peakHours: { hour: number; sessions: number }[];
  /** BUG #31 — renamed. This is the 3-hour window with the most
   * activity, not a measure of productivity. The legacy `bestWindow`
   * field carries the same value. */
  highestActivityWindow: { startHour: number; endHour: number } | null;
  bestWindow: { startHour: number; endHour: number } | null; // alias
  lateNightSessionRate: number;
  weekdayBreakdown: { day: string; hours: number }[];
  hourlyShift: number[]; // 24 buckets, hours of activity per hour-of-day
  gapHoursBetweenSessions: { median: number; min: number; max: number };
  /**
   * BUG #30 — the array is now a complete calendar series with zero
   * fills for missing weeks. The legacy `weeklyMomentum` field is
   * kept as an alias. `weeklyMomentumIncludesZeroFills` is true on
   * the new field, so consumers can decide whether to count zeros.
   */
  weeklyHoursByIsoWeek: { week: string; hours: number }[];
  weeklyMomentum: { week: string; hours: number }[]; // alias
  weeklyMomentumIncludesZeroFills: boolean;
  momentumTrend: "accelerating" | "steady" | "declining";
}

export function computeBurnoutReport(
  sessions: SessionRecord[],
  config: ToolkitConfig["burnout"]
): BurnoutReport {
  if (sessions.length === 0) {
    return {
      overworkScore: 0,
      score: 0,
      riskLevel: "low",
      overworkFactors: [],
      factors: [],
      peakHours: [],
      highestActivityWindow: null,
      bestWindow: null,
      lateNightSessionRate: 0,
      weekdayBreakdown: [],
      hourlyShift: new Array(24).fill(0),
      gapHoursBetweenSessions: { median: 0, min: 0, max: 0 },
      weeklyHoursByIsoWeek: [],
      weeklyMomentum: [],
      weeklyMomentumIncludesZeroFills: true,
      momentumTrend: "steady",
    };
  }

  const ordered = [...sessions].sort((a, b) => a.startedAt - b.startedAt);

  const hourlyShift = new Array(24).fill(0) as number[];
  for (const s of sessions) {
    const hour = hourOfDay(s.startedAt);
    hourlyShift[hour] = (hourlyShift[hour] ?? 0) + s.durationMs / 3_600_000;
  }
  const peakHours = hourlyShift
    .map((hours, hour) => ({ hour, sessions: hours }))
    .sort((a, b) => b.sessions - a.sessions)
    .slice(0, 5);

  const bestWindow = findBestWindow(hourlyShift);
  void bestWindow; // kept for back-compat; the user-facing field is highestActivityWindow

  const lateNight = sessions.filter((s) => hourOfDay(s.startedAt) >= config.lateNightHour || hourOfDay(s.startedAt) < 5);
  const lateNightSessionRate = lateNight.length / sessions.length;

  const byWeekday = groupBy(sessions, (s) => String(dayOfWeek(s.startedAt)));
  const weekdayBreakdown = WEEKDAY_NAMES.map((day, index) => ({
    day,
    hours: sum((byWeekday.get(String(index)) ?? []).map((s) => s.durationMs)) / 3_600_000,
  }));

  const gaps: number[] = [];
  for (let i = 1; i < ordered.length; i++) {
    gaps.push((ordered[i]!.startedAt - ordered[i - 1]!.endedAt) / 3_600_000);
  }
  const positiveGaps = gaps.filter((g) => g >= 0);
  const gapSorted = [...positiveGaps].sort((a, b) => a - b);
  const gapHoursBetweenSessions = {
    median: gapSorted.length ? gapSorted[Math.floor(gapSorted.length / 2)]! : 0,
    min: gapSorted.length ? gapSorted[0]! : 0,
    max: gapSorted.length ? gapSorted[gapSorted.length - 1]! : 0,
  };

  const byWeek = groupBy(sessions, (s) => isoWeekKey(s.startedAt));

  // BUG #30 — fill missing ISO weeks with 0 so the trend doesn't lie.
  // The previous version only included weeks that had at least one
  // session, so a user who took a week off looked like their workload
  // had halved instead of "they had zero work".
  const allWeeks = new Set<string>(byWeek.keys());
  if (sessions.length > 0) {
    const sortedTs = sessions.map((s) => s.startedAt).sort((a, b) => a - b);
    const firstWeek = isoWeekKey(sortedTs[0]!);
    const lastWeek = isoWeekKey(sortedTs[sortedTs.length - 1]!);
    // Walk ISO weeks from first to last and add empty ones.
    const startMs = Date.parse(firstWeek + "-1"); // Monday of first week
    const endMs = Date.parse(lastWeek + "-1");
    for (let t = startMs; t <= endMs; t += 7 * 24 * 60 * 60 * 1000) {
      allWeeks.add(isoWeekKey(t));
    }
  }
  const weeklyHoursByIsoWeek = [...allWeeks]
    .map((week) => ({
      week,
      hours: sum((byWeek.get(week) ?? []).map((s) => s.durationMs)) / 3_600_000,
    }))
    .sort((a, b) => (a.week < b.week ? -1 : 1));
  const momentumTrend = classifyMomentum(weeklyHoursByIsoWeek.map((w) => w.hours));

  const dailyHours = new Map<string, number>();
  for (const s of sessions) {
    dailyHours.set(dayKey(s.startedAt), (dailyHours.get(dayKey(s.startedAt)) ?? 0) + s.durationMs / 3_600_000);
  }

  const { score, factors } = scoreBurnout({
    dailyHours: [...dailyHours.values()],
    weeklyHours: weeklyHoursByIsoWeek.map((w) => w.hours),
    lateNightSessionRate,
    medianGapHours: gapHoursBetweenSessions.median,
    config,
  });

  // BUG #31: renamed. The window is the 3-hour block with the most
  // activity, which is a reasonable proxy for "when the user is most
  // likely at the keyboard" — NOT a measure of productivity.
  const highestActivityWindow = findBestWindow(hourlyShift);

  return {
    overworkScore: score,
    score,
    riskLevel: riskLevelFor(score),
    overworkFactors: factors,
    factors,
    peakHours,
    highestActivityWindow,
    bestWindow: highestActivityWindow,
    lateNightSessionRate,
    weekdayBreakdown,
    hourlyShift,
    gapHoursBetweenSessions,
    weeklyHoursByIsoWeek,
    weeklyMomentum: weeklyHoursByIsoWeek,
    weeklyMomentumIncludesZeroFills: true,
    momentumTrend,
  };
}

function findBestWindow(hourlyShift: number[]): { startHour: number; endHour: number } | null {
  let bestStart = 0;
  let bestSum = -Infinity;
  for (let start = 0; start < 24; start++) {
    let windowSum = 0;
    for (let offset = 0; offset < 3; offset++) windowSum += hourlyShift[(start + offset) % 24]!;
    if (windowSum > bestSum) {
      bestSum = windowSum;
      bestStart = start;
    }
  }
  if (bestSum <= 0) return null;
  return { startHour: bestStart, endHour: (bestStart + 3) % 24 };
}

function classifyMomentum(weeklyHours: number[]): BurnoutReport["momentumTrend"] {
  if (weeklyHours.length < 3) return "steady";
  const recent = mean(weeklyHours.slice(-2));
  const prior = mean(weeklyHours.slice(0, -2));
  if (prior === 0) return "steady";
  const delta = (recent - prior) / prior;
  if (delta > 0.15) return "accelerating";
  if (delta < -0.15) return "declining";
  return "steady";
}

function scoreBurnout(input: {
  dailyHours: number[];
  weeklyHours: number[];
  lateNightSessionRate: number;
  medianGapHours: number;
  config: ToolkitConfig["burnout"];
}): { score: number; factors: string[] } {
  const factors: string[] = [];
  let score = 0;

  const overDailyDays = input.dailyHours.filter((h) => h > input.config.dailyHourWarning).length;
  if (overDailyDays > 0) {
    const weight = Math.min(30, overDailyDays * 4);
    score += weight;
    factors.push(`${overDailyDays} day(s) exceeded your ${input.config.dailyHourWarning}h daily threshold.`);
  }

  const overWeeks = input.weeklyHours.filter((h) => h > input.config.weeklyHourWarning).length;
  if (overWeeks > 0) {
    const weight = Math.min(30, overWeeks * 8);
    score += weight;
    factors.push(`${overWeeks} week(s) exceeded your ${input.config.weeklyHourWarning}h weekly threshold.`);
  }

  if (input.lateNightSessionRate > 0.2) {
    const weight = Math.min(20, input.lateNightSessionRate * 40);
    score += weight;
    factors.push(`${Math.round(input.lateNightSessionRate * 100)}% of sessions start late at night.`);
  }

  if (input.medianGapHours > 0 && input.medianGapHours < 6) {
    const weight = Math.min(20, (6 - input.medianGapHours) * 4);
    score += weight;
    factors.push(`Median rest between sessions is only ${input.medianGapHours.toFixed(1)}h.`);
  }

  return { score: Math.round(Math.min(100, score)), factors };
}

function riskLevelFor(score: number): BurnoutReport["riskLevel"] {
  if (score >= 70) return "severe";
  if (score >= 45) return "high";
  if (score >= 20) return "moderate";
  return "low";
}
