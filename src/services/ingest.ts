import fs from "node:fs";
import path from "node:path";
import type { Db } from "../db/database.js";
import { IngestStateRepository, SessionRepository, ToolCallRepository } from "../db/repositories.js";
import { parseTranscript } from "./transcript-parser.js";
import { logger } from "../core/logger.js";

export interface IngestOptions {
  projectsDir: string;
  maxAgeDays?: number;
  onProgress?: (done: number, total: number) => void;
  /** Tags every session ingested in this run — 'you' by default, or a team
   * member's name when pulling in someone else's Codex history (see
   * config.team.members and analytics/team.ts). */
  sourceLabel?: string;
}

export interface IngestResult {
  filesScanned: number;
  filesIngested: number;
  filesSkipped: number;
  sessionsUpserted: number;
  toolCallsInserted: number;
  durationMs: number;
}

const MAX_WALK_DEPTH = 12;

function walkJsonlFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  const stack: Array<{ dir: string; depth: number }> = [{ dir, depth: 0 }];
  while (stack.length) {
    const { dir: current, depth } = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue; // permission errors etc. — skip this branch, keep going
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (depth < MAX_WALK_DEPTH) stack.push({ dir: full, depth: depth + 1 });
        continue;
      }
      if (entry.isSymbolicLink() && depth < MAX_WALK_DEPTH) {
        // Resolve symlinks once so user-curated symlinked jsonl dirs are
        // still picked up, but cap depth so a symlink loop can't pin the
        // walker forever.
        try {
          const stat = fs.statSync(full);
          if (stat.isDirectory()) stack.push({ dir: full, depth: depth + 1 });
          else if (stat.isFile() && entry.name.endsWith(".jsonl")) out.push(full);
        } catch {
          continue;
        }
        continue;
      }
      if (entry.isFile() && entry.name.endsWith(".jsonl")) out.push(full);
    }
  }
  return out;
}

/** Incrementally ingests Codex CLI transcripts into SQLite. Files whose
 * mtime/size haven't changed since the last run are skipped entirely, so
 * repeated runs over a large ~/.codex/sessions/ tree stay fast. */
export function ingestTranscripts(db: Db, options: IngestOptions): IngestResult {
  const start = Date.now();
  const sessions = new SessionRepository(db);
  const toolCalls = new ToolCallRepository(db);
  const ingestState = new IngestStateRepository(db);

  const files = walkJsonlFiles(options.projectsDir);
  const cutoff =
    options.maxAgeDays && options.maxAgeDays > 0
      ? Date.now() - options.maxAgeDays * 24 * 60 * 60 * 1000
      : null;

  let filesIngested = 0;
  let filesSkipped = 0;
  let sessionsUpserted = 0;
  let toolCallsInserted = 0;

  // Group DB writes per file into a transaction so a crash mid-ingest can't
  // leave sessions upserted without their tool calls, or `ingest_files` out
  // of sync with what's actually in the tables. Each per-file batch is
  // small enough that a single all-or-nothing unit is appropriate.
  const ingestOne = db.transaction((filePath: string): { outcome: "ingested" | "unchanged" | "skipped"; toolCalls: number } => {
    let stat: fs.Stats;
    try {
      stat = fs.statSync(filePath);
    } catch {
      return { outcome: "skipped", toolCalls: 0 };
    }
    if (cutoff && stat.mtimeMs < cutoff) return { outcome: "skipped", toolCalls: 0 };

    const previous = ingestState.get(filePath);
    if (previous && previous.mtimeMs === stat.mtimeMs && previous.size === stat.size) {
      return { outcome: "unchanged", toolCalls: 0 };
    }

    let content: string;
    try {
      content = fs.readFileSync(filePath, "utf8");
    } catch (err) {
      logger.debug(`Could not read ${filePath}: ${(err as Error).message}`);
      return { outcome: "skipped", toolCalls: 0 };
    }

    const parsed = parseTranscript(filePath, content.split("\n"));
    if (!parsed) {
      logger.debug(`Skipping ${filePath}: no usable session lines (corrupt or empty)`);
      return { outcome: "skipped", toolCalls: 0 };
    }
    if (options.sourceLabel) parsed.session.sourceLabel = options.sourceLabel;

    sessions.upsert(parsed.session);
    sessions.deleteToolCalls(parsed.session.id);
    toolCalls.insertMany(parsed.toolCalls);

    ingestState.set({
      path: filePath,
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      sessionId: parsed.session.id,
    });

    return { outcome: "ingested", toolCalls: parsed.toolCalls.length };
  });

  files.forEach((filePath, index) => {
    options.onProgress?.(index + 1, files.length);
    let result: { outcome: "ingested" | "unchanged" | "skipped"; toolCalls: number };
    try {
      result = ingestOne(filePath);
    } catch (err) {
      // Per-file failure should not abort the whole sync — log and continue.
      logger.warn(`Failed to ingest ${filePath}: ${(err as Error).message}`);
      return;
    }
    if (result.outcome === "ingested") {
      filesIngested += 1;
      sessionsUpserted += 1;
      toolCallsInserted += result.toolCalls;
    } else if (result.outcome === "unchanged") {
      filesSkipped += 1;
    }
  });

  return {
    filesScanned: files.length,
    filesIngested,
    filesSkipped,
    sessionsUpserted,
    toolCallsInserted,
    durationMs: Date.now() - start,
  };
}
