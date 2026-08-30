import type { Db } from "../db/database.js";
import type { ToolkitConfig } from "../core/config.js";

/** SECURITY #3 — explicit capabilities a plugin must declare. A
 * plugin without a capabilities entry is loaded with NONE (least
 * privilege) and the user must opt-in per-capability before any
 * action that needs it is allowed. */
export type PluginCapability =
  | "DATABASE_READ"
  | "DATABASE_WRITE"
  | "FILESYSTEM_READ"
  | "GIT_READ"
  | "CONFIG_READ"
  | "CONFIG_WRITE"
  | "NETWORK";

/** SECURITY #1/#2 — every plugin must declare a manifest. The fields
 * here are the minimum a user (and the trust model) need to make an
 * informed decision before enabling a plugin. */
export interface PluginManifest {
  id: string;
  version: string;
  author: string;
  description: string;
  /** Capabilities the plugin needs. Empty = none, which means the
   * plugin can only run without DB / FS / network access. */
  capabilities: PluginCapability[];
  /** Minimum codex-atlas version the plugin requires. */
  minimumAppVersion: string;
  /** Optional SHA-256 of the plugin source for integrity checking.
   * If set, the loader will recompute it and refuse to load on
   * mismatch. */
  integrity?: string;
  /** Origin trust level declared by the author. Users can use this
   * to decide whether to enable the plugin. */
  trust: "official" | "community" | "experimental";
}

/** Context handed to every plugin command so it can query the same data
 * the built-in features use, without reaching into internals directly.
 * SECURITY #3 — the context is the ONLY way a plugin touches the
 * database or config; capabilities below are enforced by callers,
 * not by the plugin. */
export interface PluginContext {
  db: Db;
  config: Readonly<ToolkitConfig>;
  /** Capabilities actually granted to this plugin. May be a subset
   * of the plugin's manifest request (the user can scope down). */
  capabilities: ReadonlySet<PluginCapability>;
}

/** The full interface a plugin module's default export must satisfy.
 * Plugins are plain ESM modules resolved by package name or absolute
 * path from config.plugins.enabled — see SECURITY notes in
 * src/plugins/loader.ts. */
export interface ToolkitPlugin {
  /** Unique id, used for config.plugins.enabled entries and menu labels. */
  id: string;
  /** Plugin manifest declaring version, capabilities, and trust. */
  manifest: PluginManifest;
  /** Short label shown in the interactive menu, e.g. "🔍 My Analyzer". */
  menuLabel: string;
  /** Invoked when the user selects this plugin from the menu, or runs
   * `codex-atlas plugin run <id>` non-interactively. The handler must
   * check `ctx.capabilities` before performing any action that
   * requires one (e.g. fs reads, network). */
  run(ctx: PluginContext): Promise<void> | void;
}

export function definePlugin(plugin: ToolkitPlugin): ToolkitPlugin {
  return plugin;
}

/** Built-in capabilities the loader automatically grants when the
 * plugin's manifest requests them. This is the single source of
 * truth — if a new capability is added, both the type and the
 * permission check must be updated. */
export const KNOWN_CAPABILITIES: ReadonlySet<PluginCapability> = new Set<PluginCapability>([
  "DATABASE_READ",
  "DATABASE_WRITE",
  "FILESYSTEM_READ",
  "GIT_READ",
  "CONFIG_READ",
  "CONFIG_WRITE",
  "NETWORK",
]);
