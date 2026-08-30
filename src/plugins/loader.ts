import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { logger } from "../core/logger.js";
import { CODEX_ATLAS_VERSION, PLUGINS_DIR } from "../core/paths.js";
import { KNOWN_CAPABILITIES, type PluginCapability, type ToolkitPlugin } from "./types.js";

export { logger as _loaderLoggerForTests };

/** Resolves each configured plugin and skips — without crashing the whole
 * CLI — any that fail to load or fail trust checks.
 *
 * SECURITY MODEL (see the audit for the full rationale):
 *
 *  - #1 Trust boundary: every plugin declares a `PluginManifest` with
 *    a version, a trust level, and a list of capabilities. Plugins
 *    without a valid manifest are rejected.
 *  - #2 Specifier shape: only bare package names or absolute paths
 *    under PLUGINS_DIR are accepted. Everything else (relative
 *    paths, http URLs, etc.) is rejected before `import()` is called.
 *  - #3 Least privilege: capabilities are declared in the manifest and
 *    granted to the plugin at runtime. The plugin must check
 *    `ctx.capabilities` before performing privileged actions.
 *  - Integrity: if a plugin's manifest declares a SHA-256 hash for its
 *    own source, the loader rehashes the file and refuses to load on
 *    mismatch. This is opt-in per plugin — experimental plugins can
 *    skip it — but official / community plugins should set it. */
export async function loadPlugins(specifiers: string[]): Promise<ToolkitPlugin[]> {
  const plugins: ToolkitPlugin[] = [];

  for (const specifier of specifiers) {
    if (!isAcceptableSpecifier(specifier)) {
      logger.warn(
        `Plugin "${specifier}" was rejected: only bare package names or files under ${PLUGINS_DIR} are allowed.`
      );
      continue;
    }

    let resolvedPath: string | null = null;
    if (path.isAbsolute(specifier)) {
      // Belt-and-suspenders: confirm the resolved real path is actually
      // under PLUGINS_DIR before we let `import()` see it.
      let real: string;
      try {
        real = fs.realpathSync(specifier);
      } catch (err) {
        logger.warn(`Plugin "${specifier}" not found: ${(err as Error).message}`);
        continue;
      }
      let realPluginsDir: string;
      try {
        realPluginsDir = fs.realpathSync(PLUGINS_DIR);
      } catch {
        logger.warn(`Plugin "${specifier}" rejected: ${PLUGINS_DIR} does not exist.`);
        continue;
      }
      if (!real.startsWith(realPluginsDir + path.sep) && real !== realPluginsDir) {
        logger.warn(
          `Plugin "${specifier}" resolves outside ${PLUGINS_DIR} — refusing to load.`
        );
        continue;
      }
      resolvedPath = real;
    }

    let mod: any;
    try {
      mod = await import(specifier);
    } catch (err) {
      logger.warn(`Could not load plugin "${specifier}": ${(err as Error).message}`);
      continue;
    }
    const plugin = (mod.default ?? mod) as ToolkitPlugin;
    if (!plugin || typeof plugin.run !== "function" || !plugin.id) {
      logger.warn(`Plugin "${specifier}" does not export a valid ToolkitPlugin, skipping.`);
      continue;
    }
    if (!plugin.manifest) {
      logger.warn(
        `Plugin "${specifier}" has no manifest; refusing to load. See SECURITY #1 in the audit.`
      );
      continue;
    }
    const validation = validateManifest(specifier, plugin, resolvedPath);
    if (!validation.ok) {
      logger.warn(`Plugin "${specifier}" failed trust check: ${validation.reason}`);
      continue;
    }
    plugins.push(plugin);
  }

  return plugins;
}

function isAcceptableSpecifier(specifier: string): boolean {
  if (!specifier || specifier.includes("\0")) return false;
  if (path.isAbsolute(specifier)) return true;
  if (specifier.includes("/") || specifier.includes("\\")) return false;
  if (specifier.startsWith(".")) return false;
  if (/^[a-z]+:/i.test(specifier)) return false; // http:, file:, etc.
  return true;
}

function validateManifest(
  specifier: string,
  plugin: ToolkitPlugin,
  resolvedPath: string | null
): { ok: true } | { ok: false; reason: string } {
  const m = plugin.manifest;
  if (m.id !== plugin.id) {
    return { ok: false, reason: `manifest.id "${m.id}" doesn't match plugin.id "${plugin.id}"` };
  }
  if (!m.version || !semverLike(m.version)) {
    return { ok: false, reason: `manifest.version "${m.version}" is not a valid semver` };
  }
  if (compareVersions(CODEX_ATLAS_VERSION, m.minimumAppVersion) < 0) {
    return { ok: false, reason: `codex-atlas ${CODEX_ATLAS_VERSION} < required ${m.minimumAppVersion}` };
  }
  for (const cap of m.capabilities) {
    if (!KNOWN_CAPABILITIES.has(cap as PluginCapability)) {
      return { ok: false, reason: `unknown capability "${cap}"` };
    }
  }
  if (m.integrity && resolvedPath) {
    const actual = sha256File(resolvedPath);
    if (actual !== m.integrity) {
      return {
        ok: false,
        reason: `integrity hash mismatch (expected ${m.integrity.slice(0, 12)}…, got ${actual.slice(0, 12)}…)`,
      };
    }
  }
  if (m.trust === "experimental") {
    logger.warn(
      `Plugin "${specifier}" is marked "experimental" trust; review source before enabling.`
    );
  }
  return { ok: true };
}

// Exported for tests so they can exercise the validation rules
// directly without going through dynamic import() (which is hard to
// stub in vitest).
export { validateManifest as _validateManifestForTests };

function semverLike(v: string): boolean {
  return /^\d+\.\d+\.\d+/.test(v);
}

/** Returns -1, 0, 1 for a vs b. Accepts "1.2.3" or "1.2.3-rc.1"; ignores
 * pre-release / build metadata. */
function compareVersions(a: string, b: string): number {
  const pa = a.split("-")[0]!.split(".").map(Number);
  const pb = b.split("-")[0]!.split(".").map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const da = pa[i] ?? 0;
    const db = pb[i] ?? 0;
    if (da < db) return -1;
    if (da > db) return 1;
  }
  return 0;
}

function sha256File(p: string): string {
  const h = crypto.createHash("sha256");
  h.update(fs.readFileSync(p));
  return h.digest("hex");
}
