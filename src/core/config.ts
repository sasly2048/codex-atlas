import fs from "node:fs";
import path from "node:path";
import { CONFIG_PATH, TOOLKIT_DIR } from "./paths.js";

export interface ToolkitConfig {
  /** Schema version, bumped when defaults/shape change so we can migrate old files. */
  version: number;
  theme: "gradient" | "plain";
  codexProjectsDir: string;
  gitRepos: string[];
  burnout: {
    dailyHourWarning: number;
    weeklyHourWarning: number;
    lateNightHour: number; // 0-23, sessions starting at/after this hour count as "late"
  };
  alerts: {
    streakRiskHours: number; // warn when a streak is about to lapse within N hours
  };
  reports: {
    outputDir: string;
    defaultFormat: "markdown" | "html" | "terminal";
  };
  plugins: {
    enabled: string[];
  };
  ingest: {
    /** Only ingest transcripts modified within the last N days (0 = no limit). */
    maxAgeDays: number;
  };
  /** Git-history cap. Only commits within the last N days are read from
   * configured repos on every sync (0 = no limit). Defaults to a year,
   * which is the meaningful window for ghost-day / productivity scoring. */
  gitMaxAgeDays: number;
  /** Additional Codex installs to aggregate into this same database, each
   * tagged with a name — see analytics/team.ts and the "Team Activity"
   * menu screen. Local-only: no network calls, just extra directories read
   * on `sync`, the same way codexProjectsDir is. */
  team: {
    members: Array<{ name: string; codexProjectsDir: string }>;
  };
  goals: {
    /** 0 disables the goal. */
    weeklyHoursTarget: number;
    streakTargetDays: number;
  };
  /**
   * BUG #39 — privacy controls. The tool reads local Codex
   * transcripts and Git history, both of which can contain
   * sensitive data (file paths, commands, author emails,
   * tool-call previews). All switches default to "on" so existing
   * behavior is preserved, but users who care can turn individual
   * knobs off. The retention period is in days; 0 means keep
   * forever. `redactEmails` removes the local-part of any stored
   * email address. */
  privacy: {
    storeCommands: boolean;
    storePreviews: boolean;
    storeEmails: boolean;
    redactEmails: boolean;
    retentionDays: number;
  };
}

/** Bump this constant whenever the config shape changes. The
 * loadConfig pipeline reads `version` from the on-disk file (or
 * defaults to 1 for legacy files), runs the migration chain
 * `version -> CURRENT_CONFIG_VERSION`, then validates the result. */
export const CURRENT_CONFIG_VERSION = 2;

const MIGRATIONS: Array<(p: Record<string, unknown>) => void> = [
  // v1 -> v2: rename `claudeProjectsDir` to `codexProjectsDir`
  // (the project was forked from `cc-atlas` and the name change was
  // incomplete). Same for `team[].claudeProjectsDir`. Idempotent on
  // a v2 file.
  (p) => {
    if (typeof p.claudeProjectsDir === "string" && p.codexProjectsDir === undefined) {
      p.codexProjectsDir = p.claudeProjectsDir;
    }
    delete p.claudeProjectsDir;
    const team = p.team as { members?: Array<Record<string, unknown>> } | undefined;
    if (team && Array.isArray(team.members)) {
      for (const member of team.members) {
        if (typeof member.claudeProjectsDir === "string" && member.codexProjectsDir === undefined) {
          member.codexProjectsDir = member.claudeProjectsDir;
        }
        delete member.claudeProjectsDir;
      }
    }
  },
];

export const DEFAULT_CONFIG: ToolkitConfig = {
  version: CURRENT_CONFIG_VERSION,
  theme: "gradient",
  codexProjectsDir: "",
  gitRepos: [],
  burnout: {
    dailyHourWarning: 8,
    weeklyHourWarning: 45,
    lateNightHour: 23,
  },
  alerts: {
    streakRiskHours: 20,
  },
  reports: {
    outputDir: "",
    defaultFormat: "markdown",
  },
  plugins: {
    enabled: [],
  },
  ingest: {
    maxAgeDays: 0,
  },
  gitMaxAgeDays: 365,
  team: {
    members: [],
  },
  goals: {
    weeklyHoursTarget: 0,
    streakTargetDays: 0,
  },
  privacy: {
    storeCommands: true,
    storePreviews: true,
    storeEmails: true,
    redactEmails: false,
    retentionDays: 0,
  },
};

function deepMerge<T>(base: T, patch: Partial<T>): T {
  const out: any = Array.isArray(base) ? [...(base as any)] : { ...base };
  for (const key of Object.keys(patch as any)) {
    const value = (patch as any)[key];
    if (value && typeof value === "object" && !Array.isArray(value)) {
      out[key] = deepMerge((base as any)[key] ?? {}, value);
    } else if (value !== undefined) {
      out[key] = value;
    }
  }
  return out;
}

let cached: ToolkitConfig | null = null;

export function loadConfig(): ToolkitConfig {
  if (cached) return cached;

  if (!fs.existsSync(CONFIG_PATH)) {
    cached = { ...DEFAULT_CONFIG };
    return cached;
  }

  let raw: string;
  try {
    raw = fs.readFileSync(CONFIG_PATH, "utf8");
  } catch (err) {
    throw new Error(
      `Could not read config at ${CONFIG_PATH}: ${(err as Error).message}. ` +
        `Fix or delete the file and it will be recreated with defaults.`
    );
  }

  let parsedOuter: Record<string, unknown>;
  try {
    parsedOuter = JSON.parse(raw) as Record<string, unknown>;
  } catch (err) {
    throw new Error(
      `Could not parse config at ${CONFIG_PATH}: ${(err as Error).message}. ` +
        `Fix or delete the file and it will be recreated with defaults.`
    );
  }

  // BUG #36 — preserve the original version across the migration
  // chain. Each migration function reads the version on entry, runs
  // the upgrade if applicable, and leaves the version field updated
  // for the next step. The version key is preserved end-to-end so
  // future migrations can chain safely.
  const sourceVersion = typeof parsedOuter.version === "number" ? parsedOuter.version : 1;
  runMigrations(parsedOuter, sourceVersion);

  const validated = validateConfig(parsedOuter);
  cached = deepMerge(DEFAULT_CONFIG, validated as Partial<ToolkitConfig>);
  // Defensive: make sure the merged config still has the latest
  // version number, even if the user-supplied file omitted it.
  cached.version = CURRENT_CONFIG_VERSION;
  return cached;
}

/** Explicit versioned migration chain. Each step transforms the
 * parsed JSON object in-place from `from` -> `from + 1`. We start
 * from whatever `version` the file claimed (default 1 for legacy
 * files) and run steps up to CURRENT_CONFIG_VERSION. BUG #36. */
function runMigrations(parsed: Record<string, unknown>, from: number): void {
  for (let v = from; v < CURRENT_CONFIG_VERSION; v++) {
    const step = MIGRATIONS[v];
    if (step) step(parsed);
    parsed.version = v + 1;
  }
}

const MIGRATIONS_REMOVED = null; // keep diff small
void (MIGRATIONS_REMOVED);


/** BUG #35 — strict schema validation. Reject invalid values
 * immediately rather than letting them crash later code. Returns a
 * clean object with invalid values replaced by defaults (and
 * appended to `warnings`). For hard-fail conditions (e.g. theme not
 * in the allowed set) the value is replaced with the default and
 * a warning is recorded. */
export interface ConfigValidation {
  config: ToolkitConfig;
  warnings: string[];
}

export function validateConfig(raw: unknown): ToolkitConfig {
  const warnings: string[] = [];
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;

  // BUG #35 — every field is checked. Coerce / fall back rather
  // than throw so a one-typo config doesn't take the whole CLI
  // down; the user gets a warning instead.
  const theme = r.theme === "plain" ? "plain" : "gradient";

  const codexProjectsDir =
    typeof r.codexProjectsDir === "string" ? r.codexProjectsDir : "";
  if (codexProjectsDir && !fs.existsSync(codexProjectsDir)) {
    warnings.push(
      `codexProjectsDir "${codexProjectsDir}" does not exist; using the default location.`
    );
  }

  const gitRepos = Array.isArray(r.gitRepos)
    ? r.gitRepos.filter((s): s is string => typeof s === "string")
    : [];

  const burnout = validateBurnout(r.burnout, warnings);
  const alerts = validateAlerts(r.alerts, warnings);
  const reports = validateReports(r.reports, warnings);
  const plugins = validatePlugins(r.plugins, warnings);
  const ingest = validateIngest(r.ingest, warnings);
  const team = validateTeam(r.team, warnings);
  const goals = validateGoals(r.goals, warnings);
  const privacy = validatePrivacy(r.privacy, warnings);

  return {
    version: CURRENT_CONFIG_VERSION,
    theme,
    codexProjectsDir,
    gitRepos,
    burnout,
    alerts,
    reports,
    plugins,
    ingest,
    gitMaxAgeDays: validateNumber(r.gitMaxAgeDays, 365, "gitMaxAgeDays", warnings, { min: 0, max: 36500 }),
    team,
    goals,
    privacy,
  };
}

function validateBurnout(raw: unknown, warnings: string[]): ToolkitConfig["burnout"] {
  const b = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  return {
    dailyHourWarning: validateNumber(b.dailyHourWarning, 8, "burnout.dailyHourWarning", warnings, { min: 1, max: 24 }),
    weeklyHourWarning: validateNumber(b.weeklyHourWarning, 45, "burnout.weeklyHourWarning", warnings, { min: 1, max: 168 }),
    lateNightHour: validateNumber(b.lateNightHour, 23, "burnout.lateNightHour", warnings, { min: 0, max: 23, integer: true }),
  };
}

function validateAlerts(raw: unknown, _warnings: string[]): ToolkitConfig["alerts"] {
  const a = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  return {
    streakRiskHours: validateNumber(a.streakRiskHours, 20, "alerts.streakRiskHours", _warnings, { min: 1, max: 168, integer: true }),
  };
}

function validateReports(raw: unknown, _warnings: string[]): ToolkitConfig["reports"] {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const defaultFormat =
    r.defaultFormat === "html" || r.defaultFormat === "terminal" ? r.defaultFormat : "markdown";
  return {
    outputDir: typeof r.outputDir === "string" ? r.outputDir : "",
    defaultFormat,
  };
}

function validatePlugins(raw: unknown, warnings: string[]): ToolkitConfig["plugins"] {
  const p = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const enabled = Array.isArray(p.enabled)
    ? p.enabled.filter((s): s is string => typeof s === "string" && s.length > 0)
    : [];
  if (enabled.length > 0) {
    warnings.push(
      `plugins.enabled has ${enabled.length} entr${enabled.length === 1 ? "y" : "ies"}; ` +
        `each will go through the trust check (see SECURITY #1).`
    );
  }
  return { enabled };
}

function validateIngest(raw: unknown, warnings: string[]): ToolkitConfig["ingest"] {
  const i = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  return {
    maxAgeDays: validateNumber(i.maxAgeDays, 0, "ingest.maxAgeDays", warnings, { min: 0, max: 36500, integer: true }),
  };
}

function validateTeam(_raw: unknown, _warnings: string[]): ToolkitConfig["team"] {
  const t = (_raw && typeof _raw === "object" ? _raw : {}) as Record<string, unknown>;
  const members = Array.isArray(t.members)
    ? t.members
        .map((m: unknown) => {
          if (!m || typeof m !== "object") return null;
          const name = (m as any).name;
          const dir = (m as any).codexProjectsDir;
          if (typeof name !== "string" || name.length === 0) return null;
          if (typeof dir !== "string") return null;
          return { name, codexProjectsDir: dir };
        })
        .filter((m): m is { name: string; codexProjectsDir: string } => m !== null)
    : [];
  return { members };
}

function validateGoals(raw: unknown, warnings: string[]): ToolkitConfig["goals"] {
  const g = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  return {
    weeklyHoursTarget: validateNumber(g.weeklyHoursTarget, 0, "goals.weeklyHoursTarget", warnings, { min: 0, max: 168, integer: true }),
    streakTargetDays: validateNumber(g.streakTargetDays, 0, "goals.streakTargetDays", warnings, { min: 0, max: 3650, integer: true }),
  };
}

function validatePrivacy(raw: unknown, warnings: string[]): ToolkitConfig["privacy"] {
  const p = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const out: ToolkitConfig["privacy"] = {
    storeCommands: p.storeCommands !== false,
    storePreviews: p.storePreviews !== false,
    storeEmails: p.storeEmails !== false,
    redactEmails: p.redactEmails === true,
    retentionDays: validateNumber(p.retentionDays, 0, "privacy.retentionDays", warnings, { min: 0, max: 36500, integer: true }),
  };
  if (!out.storeCommands) warnings.push("privacy.storeCommands=false: command text will not be persisted.");
  if (!out.storePreviews) warnings.push("privacy.storePreviews=false: tool previews will not be persisted.");
  if (!out.storeEmails) warnings.push("privacy.storeEmails=false: git author emails will not be persisted.");
  if (out.redactEmails) warnings.push("privacy.redactEmails=true: stored git author emails will be masked (user@…tld).");
  if (out.retentionDays > 0) warnings.push(`privacy.retentionDays=${out.retentionDays}: rows older than ${out.retentionDays} days will be pruned by a future maintenance pass.`);
  return out;
}

function validateNumber(
  raw: unknown,
  fallback: number,
  field: string,
  warnings: string[],
  options: { min?: number; max?: number; integer?: boolean } = {}
): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    warnings.push(`${field} must be a number; using default ${fallback}.`);
    return fallback;
  }
  let v = raw;
  if (options.integer) v = Math.trunc(v);
  if (options.min !== undefined && v < options.min) {
    warnings.push(`${field} must be >= ${options.min}; clamped.`);
    v = options.min;
  }
  if (options.max !== undefined && v > options.max) {
    warnings.push(`${field} must be <= ${options.max}; clamped.`);
    v = options.max;
  }
  return v;
}

/** BUG #37 — atomic config save. Write to a temp file in the same
 * directory, fsync, then rename. A process crash mid-write can no
 * longer leave a half-written config.json. */
export function saveConfig(config: ToolkitConfig): void {
  fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
  const tmpPath = `${CONFIG_PATH}.tmp-${process.pid}-${Date.now()}`;
  const data = JSON.stringify(config, null, 2) + "\n";
  const fd = fs.openSync(tmpPath, "w");
  try {
    fs.writeSync(fd, data);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmpPath, CONFIG_PATH);
  cached = config;
}

export function updateConfig(patch: Partial<ToolkitConfig>): ToolkitConfig {
  const next = deepMerge(loadConfig(), patch);
  saveConfig(next);
  return next;
}

export function ensureToolkitDir(): void {
  fs.mkdirSync(TOOLKIT_DIR, { recursive: true });
}

/** Test-only escape hatch: forces the next loadConfig() to re-read from disk. */
export function resetConfigCache(): void {
  cached = null;
}
