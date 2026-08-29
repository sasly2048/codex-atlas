import fs from "node:fs";
import path from "node:path";
import { logger } from "../core/logger.js";
import { PLUGINS_DIR } from "../core/paths.js";
import type { ToolkitPlugin } from "./types.js";

/** Resolves each configured plugin and skips — without crashing the whole
 * CLI — any that fail to load.
 *
 * Security note: `import()` runs whatever code lives at the resolved path
 * or named package, so a typo or hostile entry in `config.plugins.enabled`
 * would execute on every `codex-atlas menu` call. To keep the attack surface
 * small, only two forms of specifier are accepted:
 *
 *   1. An absolute path that resolves to a regular file under the explicit
 *      plugin directory (`~/.codex-atlas/plugins/`).
 *   2. A bare specifier that does not contain path separators and that
 *      resolves to a package on the loader's normal search path
 *      (`node_modules`). This is what `import("foo")` already does; we
 *      don't try to re-vet npm packages, we just make sure we never
 *      silently resolve something that *looks* like a relative path.
 *
 * Anything else is rejected with a warning, so a stray `../malicious` or
 * an http URL can't reach `import()`. */
export async function loadPlugins(specifiers: string[]): Promise<ToolkitPlugin[]> {
  const plugins: ToolkitPlugin[] = [];

  for (const specifier of specifiers) {
    if (!isAcceptableSpecifier(specifier)) {
      logger.warn(
        `Plugin "${specifier}" was rejected: only bare package names or files under ${PLUGINS_DIR} are allowed.`
      );
      continue;
    }

    if (path.isAbsolute(specifier)) {
      // Belt-and-suspenders: confirm the resolved real path is actually
      // under PLUGINS_DIR before we let `import()` see it. We also need
      // the file to exist (realpathSync throws otherwise); a missing
      // absolute path is rejected here, not by import() throwing later.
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
        // PLUGINS_DIR doesn't exist yet — nothing under it could be valid.
        logger.warn(`Plugin "${specifier}" rejected: ${PLUGINS_DIR} does not exist.`);
        continue;
      }
      if (!real.startsWith(realPluginsDir + path.sep) && real !== realPluginsDir) {
        logger.warn(
          `Plugin "${specifier}" resolves outside ${PLUGINS_DIR} — refusing to load.`
        );
        continue;
      }
    }

    try {
      const mod = await import(specifier);
      const plugin = (mod.default ?? mod) as ToolkitPlugin;
      if (!plugin || typeof plugin.run !== "function" || !plugin.id) {
        logger.warn(`Plugin "${specifier}" does not export a valid ToolkitPlugin, skipping.`);
        continue;
      }
      plugins.push(plugin);
    } catch (err) {
      logger.warn(`Could not load plugin "${specifier}": ${(err as Error).message}`);
    }
  }

  return plugins;
}

function isAcceptableSpecifier(specifier: string): boolean {
  if (!specifier || specifier.includes("\0")) return false;
  if (path.isAbsolute(specifier)) return true;
  // Bare package names: no path separators, no URL scheme, no leading dot
  // or slash. `import("foo")` is the safe form; everything else we'd want
  // to either reject or require an absolute path.
  if (specifier.includes("/") || specifier.includes("\\")) return false;
  if (specifier.startsWith(".")) return false;
  if (/^[a-z]+:/i.test(specifier)) return false; // http:, file:, etc.
  return true;
}
