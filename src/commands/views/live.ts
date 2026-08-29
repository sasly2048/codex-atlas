import fs from "node:fs";
import path from "node:path";
import type { ToolkitConfig } from "../../core/config.js";
import { CODEX_SESSIONS_DIR } from "../../core/paths.js";
import { parseTranscript } from "../../services/transcript-parser.js";
import { renderKeyValueTable } from "../../ui/table.js";
import { heading, subtle, warn, good, bad } from "../../ui/theme.js";

const POLL_INTERVAL_MS = 2000;
const MAX_POLLS = 15; // ~30s, then returns to the menu — see docs/PLUGINS.md for a truly persistent watch mode

const MAX_DEPTH = 8;

function findMostRecentTranscript(projectsDir: string): string | null {
  if (!fs.existsSync(projectsDir)) return null;
  let newest: { file: string; mtime: number } | null = null;
  const stack: Array<{ dir: string; depth: number }> = [{ dir: projectsDir, depth: 0 }];
  while (stack.length) {
    const { dir, depth } = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      // Follow symlinks (entry.isFile() is false for symlinks) but cap depth
      // so a symlink loop can't pin the watcher forever.
      if (entry.isDirectory() || (entry.isSymbolicLink() && depth < MAX_DEPTH)) {
        let stat: fs.Stats | null = null;
        try {
          stat = fs.statSync(full);
        } catch {
          continue;
        }
        if (stat?.isDirectory()) stack.push({ dir: full, depth: depth + 1 });
        else if (entry.isSymbolicLink() && stat?.isFile() && entry.name.endsWith(".jsonl")) {
          if (!newest || stat.mtimeMs > newest.mtime) newest = { file: full, mtime: stat.mtimeMs };
        }
      } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        try {
          const mtime = fs.statSync(full).mtimeMs;
          if (!newest || mtime > newest.mtime) newest = { file: full, mtime };
        } catch {
          continue;
        }
      }
    }
  }
  return newest?.file ?? null;
}

/** Consolidates: cc-live. Polls the most recently modified transcript file
 * and prints a refreshed snapshot — token usage, cache efficiency, and a
 * rough burn rate — for a bounded window rather than streaming forever, so
 * it always hands control back to the interactive menu. */
export async function runLiveMonitor(config: ToolkitConfig): Promise<void> {
  const projectsDir = config.codexProjectsDir || CODEX_SESSIONS_DIR;
  const file = findMostRecentTranscript(projectsDir);

  if (!file) {
    console.log(warn("No transcript files found."));
    return;
  }

  console.log(heading(`\nWatching ${file}`));
  console.log(subtle(`Refreshing every ${POLL_INTERVAL_MS / 1000}s for ~${(POLL_INTERVAL_MS * MAX_POLLS) / 1000}s, then returning to the menu.\n`));

  // Track how many bytes we've already parsed so each poll only has to
  // re-parse the new tail of the file instead of the whole thing. Cheap for
  // short polls, and means a multi-MB session doesn't re-parse MB of unchanged
  // content every 2 seconds.
  let lastSize = 0;
  let lastOutputTokens = 0;
  let sessionIdSeen: string | null = null;
  let cumulativeToolCalls = 0;

  for (let i = 0; i < MAX_POLLS; i++) {
    let content: string;
    try {
      fs.statSync(file);
      content = fs.readFileSync(file, "utf8");
    } catch (err) {
      console.log(bad(`Could not read transcript (${(err as Error).message}). Aborting live view.`));
      return;
    }

    if (content.length < lastSize) {
      // File was truncated/replaced; restart from scratch.
      lastSize = 0;
      sessionIdSeen = null;
      cumulativeToolCalls = 0;
    }

    // Cheap: re-parse the whole file. This is bounded by typical transcript
    // size (tens of MB at worst) and `parseTranscript` is already O(N) over
    // the JSONL lines, so reading the unchanged prefix wastes a few ms at
    // most. We avoid reading twice (we have the content), and the file is
    // append-only in normal Codex CLI operation.
    const parsed = parseTranscript(file, content.split("\n"));
    if (parsed) {
      if (sessionIdSeen && parsed.session.id !== sessionIdSeen) {
        console.log(warn(`Session changed (${sessionIdSeen} → ${parsed.session.id}); resetting counters.`));
        lastOutputTokens = 0;
        cumulativeToolCalls = 0;
      }
      sessionIdSeen = parsed.session.id;
      const burnRate = parsed.session.outputTokens - lastOutputTokens;
      lastOutputTokens = parsed.session.outputTokens;
      cumulativeToolCalls = parsed.toolCalls.length;

      // Clear screen between frames — ANSI works on macOS/Linux; on Windows
      // it works in modern Terminal / Windows Terminal but is a no-op in
      // legacy `cmd`. Acceptable for a live monitor.
      process.stdout.write("\x1B[2J\x1B[H");
      console.log(heading("codex-atlas live"));
      console.log(
        renderKeyValueTable([
          ["Session", parsed.session.id],
          ["Turns", parsed.session.turnCount],
          ["Tool calls", cumulativeToolCalls],
          ["Input tokens", parsed.session.inputTokens.toLocaleString()],
          ["Output tokens", parsed.session.outputTokens.toLocaleString()],
          ["Cache read tokens", parsed.session.cacheReadTokens.toLocaleString()],
          ["Output tokens/poll", burnRate.toLocaleString()],
        ])
      );
      if (lastSize === 0) {
        console.log(subtle("First frame — burn rate reflects the file as it stands now, not a delta."));
      }
    }
    lastSize = content.length;
    await sleep(POLL_INTERVAL_MS);
  }
  console.log(good("\nLive window elapsed — returning to the menu."));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
