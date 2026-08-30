const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Format an epoch ms as YYYY-MM-DD using UTC. Stable across machines
 * but can show a different calendar day from a local user (a
 * commit at 23:30 PST in California appears as "tomorrow" in UTC).
 * Use this for: storage identity, database keys, ISO week math.
 */
export function dayKey(ts: number): string {
  return new Date(ts).toISOString().slice(0, 10);
}

/**
 * BUG #34 — local-timezone day key. The previous behavior used UTC
 * for ghost-day detection, which mis-classified late-evening commits
 * as the next calendar day. This variant uses the runtime's local
 * timezone, which is what a user actually means by "today". Use this
 * for: ghost-day classification, user-facing calendar math, "today's
 * activity" queries. */
export function dayKeyLocal(ts: number): string {
  const d = new Date(ts);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export function hourOfDay(ts: number): number {
  return new Date(ts).getHours();
}

export function dayOfWeek(ts: number): number {
  return new Date(ts).getDay(); // 0 = Sunday
}

export const WEEKDAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

export function isoWeekKey(ts: number): string {
  const date = new Date(ts);
  const target = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
  const dayNr = (target.getUTCDay() + 6) % 7;
  target.setUTCDate(target.getUTCDate() - dayNr + 3);
  const firstThursday = new Date(Date.UTC(target.getUTCFullYear(), 0, 4));
  const week = 1 + Math.round(((target.getTime() - firstThursday.getTime()) / DAY_MS - 3) / 7);
  return `${target.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
}

export function monthKey(ts: number): string {
  return new Date(ts).toISOString().slice(0, 7);
}

export function daysBetween(a: number, b: number): number {
  return Math.abs(a - b) / DAY_MS;
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const totalSeconds = Math.round(ms / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const parts: string[] = [];
  if (hours) parts.push(`${hours}h`);
  if (minutes) parts.push(`${minutes}m`);
  if (!hours && seconds) parts.push(`${seconds}s`);
  return parts.length ? parts.join(" ") : "0s";
}

export function formatHours(ms: number): string {
  return `${(ms / 3_600_000).toFixed(1)}h`;
}

export function daysAgo(n: number, from = Date.now()): number {
  return from - n * DAY_MS;
}
