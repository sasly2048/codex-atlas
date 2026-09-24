import type { SessionRecord } from "../types/domain.js";
import { dayKeyLocal as dayKey } from "../utils/dates.js";
import { sum } from "../utils/numbers.js";

/** Consolidates: cc-predict (hours/streak half; cost half lives in cost.ts). */
export interface UsageForecast {
  hoursSoFarThisMonth: number;
  projectedMonthEndHours: number;
  currentDailyStreak: number;
  daysInMonth: number;
  dayOfMonth: number;
}

export function computeUsageForecast(sessions: SessionRecord[], now = Date.now()): UsageForecast {
  const date = new Date(now);
  const daysInMonth = new Date(date.getFullYear(), date.getMonth() + 1, 0).getDate();
  const dayOfMonth = date.getDate();
  const monthPrefix = dayKey(now).slice(0, 7);

  const thisMonthSessions = sessions.filter((s) => dayKey(s.startedAt).startsWith(monthPrefix));
  const hoursSoFarThisMonth = sum(thisMonthSessions.map((s) => s.durationMs)) / 3_600_000;
  const dailyAverage = dayOfMonth > 0 ? hoursSoFarThisMonth / dayOfMonth : 0;

  return {
    hoursSoFarThisMonth,
    projectedMonthEndHours: dailyAverage * daysInMonth,
    currentDailyStreak: computeCurrentStreak(sessions, now),
    daysInMonth,
    dayOfMonth,
  };
}

/** Consecutive calendar days (ending today or yesterday) with at least one
 * session — the "how many days in a row" number used for streak alerts.
 *
 * BUG #32 — the previous version stepped the cursor by exactly
 * 86_400_000 ms (24h) per iteration. That is NOT the same as
 * subtracting one calendar day around DST transitions: on a spring
 * forward day, the cursor can land 23 or 25 hours later and skip
 * or double-count a day. We now do date arithmetic by stepping the
 * dayKey string itself. */
export function computeCurrentStreak(sessions: SessionRecord[], now = Date.now()): number {
  if (sessions.length === 0) return 0;
  const activeDays = new Set(sessions.map((s) => dayKey(s.startedAt)));

  let streak = 0;
  // Walk backwards by calendar day (not by 24h). dayKey() uses
  // toISOString() (UTC) — this is the only correct choice for
  // date arithmetic on the JS runtime because Date#setUTCDate handles
  // month/year wraparound correctly.
  let cursorKey = dayKey(now);
  // If there's no session yet today, the streak still counts through
  // yesterday — it isn't broken until a full day passes with no session.
  if (!activeDays.has(cursorKey)) {
    cursorKey = previousDayKey(cursorKey);
  }
  while (activeDays.has(cursorKey)) {
    streak += 1;
    cursorKey = previousDayKey(cursorKey);
  }
  return streak;
}

/** Subtract one calendar day from a YYYY-MM-DD string. Handles
 * month/year wraparound via the Date constructor. */
function previousDayKey(key: string): string {
  const [y, m, d] = key.split("-").map(Number) as [number, number, number];
  const prev = new Date(Date.UTC(y, m - 1, d - 1));
  return prev.toISOString().slice(0, 10);
}

export function hoursSinceLastSession(sessions: SessionRecord[], now = Date.now()): number | null {
  if (sessions.length === 0) return null;
  const last = Math.max(...sessions.map((s) => s.endedAt));
  return (now - last) / 3_600_000;
}
