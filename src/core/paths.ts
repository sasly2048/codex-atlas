import os from "node:os";
import path from "node:path";

/** All filesystem locations the toolkit touches, centralized so behavior is
 * consistent across Windows/macOS/Linux (os.homedir() handles the platform
 * differences for us). */
export const HOME_DIR = os.homedir();

function pickOverride(primary: string | undefined, legacy: string | undefined): string | undefined {
  if (primary) return path.resolve(primary);
  if (legacy) {
    // eslint-disable-next-line no-console
    console.warn(
      `warning: ${legacy} is using a deprecated env-var name; please use the CODEX_ATLAS_* prefix instead.`
    );
    return path.resolve(legacy);
  }
  return undefined;
}

/** Overridable via CODEX_ATLAS_HOME so tests and CI never touch a real
 * ~/.codex-atlas. */
const homeOverride = pickOverride(process.env.CODEX_ATLAS_HOME, process.env.CC_ATLAS_HOME);
export const TOOLKIT_DIR = homeOverride ?? path.join(HOME_DIR, ".codex-atlas");
export const CONFIG_PATH = path.join(TOOLKIT_DIR, "config.json");
export const DB_PATH = path.join(TOOLKIT_DIR, "toolkit.sqlite3");
export const REPORTS_DIR = path.join(TOOLKIT_DIR, "reports");
export const PLUGINS_DIR = path.join(TOOLKIT_DIR, "plugins");

/** Where the Codex CLI stores its rollout transcripts. Layout is
 * `~/.codex/sessions/YYYY/MM/DD/rollout-<ts>-<uuid>.jsonl`. Overridable
 * via CODEX_ATLAS_CODEX_DIR for tests and non-standard installs. */
const codexOverride = pickOverride(
  process.env.CODEX_ATLAS_CODEX_DIR,
  process.env.CC_ATLAS_CODEX_DIR
);
export const CODEX_DIR = codexOverride ?? path.join(HOME_DIR, ".codex");
export const CODEX_SESSIONS_DIR = path.join(CODEX_DIR, "sessions");

export function toolkitPath(...segments: string[]): string {
  return path.join(TOOLKIT_DIR, ...segments);
}
