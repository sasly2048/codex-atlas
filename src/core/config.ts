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
}

export const DEFAULT_CONFIG: ToolkitConfig = {
  version: 2,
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

  try {
    const raw = fs.readFileSync(CONFIG_PATH, "utf8");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    migrateInPlace(parsed);
    cached = deepMerge(DEFAULT_CONFIG, parsed as Partial<ToolkitConfig>);
    return cached;
  } catch (err) {
    throw new Error(
      `Could not parse config at ${CONFIG_PATH}: ${(err as Error).message}. ` +
        `Fix or delete the file and it will be recreated with defaults.`
    );
  }
}

/** In-place migration of older config shapes. v1 stored the Codex
 * transcripts path under `claudeProjectsDir` (the project was forked
 * from `cc-atlas` and the name change was incomplete); v2 renames it
 * to `codexProjectsDir` and the same for `team[].claudeProjectsDir`.
 * Idempotent: a v2 config is a no-op. */
function migrateInPlace(parsed: Record<string, unknown>): void {
  if (typeof parsed.claudeProjectsDir === "string" && parsed.codexProjectsDir === undefined) {
    parsed.codexProjectsDir = parsed.claudeProjectsDir;
  }
  delete parsed.claudeProjectsDir;
  delete parsed.version;
  if (Array.isArray(parsed.team) && Array.isArray((parsed.team as any).members)) {
    // no-op: `team` is an object, not an array, in v1
  }
  const team = parsed.team as { members?: Array<Record<string, unknown>> } | undefined;
  if (team && Array.isArray(team.members)) {
    for (const member of team.members) {
      if (typeof member.claudeProjectsDir === "string" && member.codexProjectsDir === undefined) {
        member.codexProjectsDir = member.claudeProjectsDir;
      }
      delete member.claudeProjectsDir;
    }
  }
}

export function saveConfig(config: ToolkitConfig): void {
  fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2) + "\n", "utf8");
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
