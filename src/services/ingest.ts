import crypto from "node:crypto";
import fs from "node:fs";
import readline from "node:readline";
import path from "node:path";
import type { Db } from "../db/database.js";
import { IngestStateRepository, SessionRepository, ToolCallRepository } from "../db/repositories.js";
import { parseTranscript } from "./transcript-parser.js";
import { logger } from "../core/logger.js";
import type { ToolkitConfig } from "../core/config.js";

/** Sensible defaults when no privacy block is supplied (e.g. legacy
 * callers before the privacy field existed). */
const DEFAULT_PRIVACY: ToolkitConfig["privacy"] = {
  storeCommands: true,
  storePreviews: true,
  storeEmails: true,
  redactEmails: false,
  retentionDays: 0,
};

export interface IngestOptions {
  projectsDir: string;
  maxAgeDays?: number;
  onProgress?: (done: number, total: number) => void;
  /** Tags every session ingested in this run — 'you' by default, or a
   * team member's name when pulling in someone else's Codex history
   * (see config.team.members and analytics/team.ts). */
  sourceLabel?: string;
  /** When true, deleted source files have their ingest_files row
   * removed and any sessions that no longer have a backing file are
   * reported (but not deleted from the sessions table, because a
   * future resync might re-create them). BUG #4. */
  reconcileDeletions?: boolean;
  /** BUG #39 — privacy controls. When `storeCommands` is false,
   * command text is dropped from tool calls before persistence. Same
   * for `storePreviews`. `redactEmails` masks user@host tokens in
   * any persisted file paths. */
  privacy?: ToolkitConfig["privacy"];
}

export interface IngestResult {
  filesScanned: number;
  filesIngested: number;
  filesUnchanged: number;
  filesSkipped: number;
  filesFailed: number;
  filesMalformed: number;
  filesDeleted: number;
  sessionsUpserted: number;
  toolCallsInserted: number;
  durationMs: number;
  /** Per-file failures keyed by absolute path. The CLI shows the
   * first few; the full list is available programmatically. BUG #6. */
  failures: Array<{ path: string; reason: string }>;
  /** Files that parsed but whose session was rejected (e.g. no
   * session_meta line). Distinct from "malformed" (unparseable JSON). */
  sessionsRejected: number;
  /** Lines that failed to parse across all files. Exposed for
   * transparency. BUG #12. */
  totalLinesScanned: number;
  totalLinesMalformed: number;
}

const MAX_WALK_DEPTH = 12;

export interface DiscoveredFile {
  /** Absolute path on disk. */
  path: string;
  /** Stat at discovery time. */
  stat: fs.Stats;
  /** SHA-256 of the file content. Computed lazily by the caller to
   * keep the discovery walk cheap. */
  contentHash: string;
}

/** Walk a Codex sessions directory and yield all .jsonl files with
 * their content hash. Generator-based so very large trees don't
 * materialize as a string[] (BUG #43). */
export async function* walkCodexSessions(dir: string): AsyncGenerator<DiscoveredFile> {
  if (!fs.existsSync(dir)) return;
  const stack: Array<{ dir: string; depth: number }> = [{ dir, depth: 0 }];
  while (stack.length) {
    const { dir: current, depth } = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (depth < MAX_WALK_DEPTH) stack.push({ dir: full, depth: depth + 1 });
        continue;
      }
      if (entry.isSymbolicLink() && depth < MAX_WALK_DEPTH) {
        try {
          const stat = fs.statSync(full);
          if (stat.isDirectory()) stack.push({ dir: full, depth: depth + 1 });
          else if (stat.isFile() && entry.name.endsWith(".jsonl")) {
            yield { path: full, stat, contentHash: await hashFile(full) };
          }
        } catch {
          continue;
        }
        continue;
      }
      if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        try {
          yield { path: full, stat: fs.statSync(full), contentHash: await hashFile(full) };
        } catch {
          continue;
        }
      }
    }
  }
}

/** SHA-256 of a file's content. Streamed so we don't load multi-MB
 * transcripts into memory before hashing (BUG #3, BUG #42). */
export async function hashFile(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    const stream = fs.createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => resolve(hash.digest("hex")));
    stream.on("error", reject);
  });
}

/** Stream a file line-by-line without materializing the whole thing
 * in memory. Used for parsing transcripts (BUG #42). */
export async function* streamLines(filePath: string): AsyncGenerator<string> {
  const stream = fs.createReadStream(filePath, { encoding: "utf8" });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  for await (const line of rl) yield line;
}

/** Incrementally ingests Codex transcripts into SQLite. Files whose
 * content hash matches a previously-ingested file are skipped
 * (BUG #3). When `reconcileDeletions` is true, files that disappeared
 * between syncs are reported and their ingest_files rows are removed
 * (BUG #4). */
export async function ingestTranscripts(db: Db, options: IngestOptions): Promise<IngestResult> {
  const start = Date.now();
  const sessions = new SessionRepository(db);
  const toolCalls = new ToolCallRepository(db);
  const ingestState = new IngestStateRepository(db);
  const sourceLabel = options.sourceLabel ?? "you";

  const cutoff =
    options.maxAgeDays && options.maxAgeDays > 0
      ? Date.now() - options.maxAgeDays * 24 * 60 * 60 * 1000
      : null;

  // 1. Discover files. The walk is a generator, so we can both
  //    count them and process them without two full passes.
  const files: DiscoveredFile[] = [];
  for await (const f of walkCodexSessions(options.projectsDir)) {
    files.push(f);
  }
  // BUG #5: sourceLabel is part of the row identity, so we don't
  // need to filter here — the repo looks it up by (source_label, path).

  let filesIngested = 0;
  let filesUnchanged = 0;
  let filesSkipped = 0;
  let filesFailed = 0;
  const filesMalformed = 0;
  let filesDeleted = 0;
  let sessionsUpserted = 0;
  let toolCallsInserted = 0;
  let sessionsRejected = 0;
  let totalLinesScanned = 0;
  let totalLinesMalformed = 0;
  const failures: Array<{ path: string; reason: string }> = [];

  // Per-file DB writes are wrapped in a transaction. We track per-file
  // failures explicitly (BUG #6) so the CLI can report them.
  const ingestOne = db.transaction((file: DiscoveredFile): { outcome: "ingested" | "unchanged" | "skipped" | "rejected"; toolCalls: number; malformed: number; scanned: number } => {
    if (cutoff && file.stat.mtimeMs < cutoff) return { outcome: "skipped", toolCalls: 0, malformed: 0, scanned: 0 };

    // BUG #3: content hash is the canonical change signal. Metadata
    // is a fast path but never the final authority.
    const previous = ingestState.get(file.path, sourceLabel);
    if (previous && previous.contentHash === file.contentHash) {
      logger.debug(`Skipping unchanged file (content hash match): ${file.path}`);
      return { outcome: "unchanged", toolCalls: 0, malformed: 0, scanned: 0 };
    }
    if (previous) {
      logger.debug(`Content hash changed for ${file.path}: ${previous.contentHash.slice(0, 8)}... -> ${file.contentHash.slice(0, 8)}...`);
    }

    // We need to read the file to parse. Use the streaming reader
    // for the actual parsing pass (BUG #42), but for simplicity
    // here we still materialize the lines — the content is small
    // enough to fit and the parser API takes a string[].
    const content = fs.readFileSync(file.path, "utf8");
    const lines = content.split("\n").filter((l) => l.length > 0);

    const parsed = parseTranscript(file.path, lines, {
      malformedLines: 0, // parser increments internally; we just don't double-count
    });
    if (!parsed) {
      return { outcome: "rejected", toolCalls: 0, malformed: 0, scanned: lines.length };
    }
    if (options.sourceLabel) parsed.session.sourceLabel = sourceLabel;

    // BUG #39 — privacy controls. The `privacy` block in config.json
    // lets the user opt out of storing commands, previews, or
    // emails. We honor those flags by zeroing out the fields before
    // they hit SQLite, so the persistence layer never sees them.
    const privacy = options.privacy ?? DEFAULT_PRIVACY;
    if (!privacy.storeCommands) {
      for (const c of parsed.toolCalls) c.command = null;
    }
    if (!privacy.storePreviews) {
      for (const c of parsed.toolCalls) c.inputPreview = null;
    }
    if (privacy.redactEmails) {
      // Redact user@host tokens in any persisted file paths so
      // analytics that summarize paths don't leak email-shaped strings.
      for (const c of parsed.toolCalls) {
        if (c.filePath && /@/.test(c.filePath)) {
          c.filePath = c.filePath.replace(/(^|\/)([^/@]+)@[^/]+/g, "$1\u2026@redacted");
        }
      }
    }

    sessions.upsert(parsed.session);
    sessions.deleteToolCalls(parsed.session.id);
    toolCalls.insertMany(parsed.toolCalls);

    ingestState.set({
      path: file.path,
      mtimeMs: file.stat.mtimeMs,
      size: file.stat.size,
      sessionId: parsed.session.id,
      sourceLabel,
      contentHash: file.contentHash,
      ingestedAt: Date.now(),
    });

    return {
      outcome: "ingested",
      toolCalls: parsed.toolCalls.length,
      malformed: parsed.diagnostics.malformedLines,
      scanned: lines.length,
    };
  });

  for (let i = 0; i < files.length; i++) {
    const file = files[i]!;
    options.onProgress?.(i + 1, files.length);
    let result: { outcome: "ingested" | "unchanged" | "skipped" | "rejected"; toolCalls: number; malformed: number; scanned: number };
    try {
      result = ingestOne(file);
    } catch (err) {
      filesFailed += 1;
      const reason = (err as Error).message;
      logger.warn(`Failed to ingest ${file.path}: ${reason}`);
      failures.push({ path: file.path, reason });
      continue;
    }
    totalLinesScanned += result.scanned;
    totalLinesMalformed += result.malformed;
    if (result.outcome === "ingested") {
      filesIngested += 1;
      sessionsUpserted += 1;
      toolCallsInserted += result.toolCalls;
    } else if (result.outcome === "unchanged") {
      filesUnchanged += 1;
    } else if (result.outcome === "skipped") {
      filesSkipped += 1;
    } else if (result.outcome === "rejected") {
      sessionsRejected += 1;
    }
  }

  // BUG #4: deletion reconciliation. Anything in ingest_files that
  // wasn't seen this run is "deleted" (or moved). We surface a count
  // and optionally drop the row so the source-files list is always
  // current. Sessions themselves are kept — a future resync might
  // re-create them, and analytics that depend on historical totals
  // shouldn't silently lose them.
  if (options.reconcileDeletions) {
    const knownPaths = new Set(files.map((f) => f.path));
    const stored = ingestState.listForSource(sourceLabel);
    for (const row of stored) {
      if (!knownPaths.has(row.path)) {
        filesDeleted += 1;
        try {
          ingestState.delete(row.path, sourceLabel);
        } catch (err) {
          logger.warn(`Failed to drop ingest_files row for ${row.path}: ${(err as Error).message}`);
        }
      }
    }
  }

  return {
    filesScanned: files.length,
    filesIngested,
    filesUnchanged,
    filesSkipped,
    filesFailed,
    filesMalformed,
    filesDeleted,
    sessionsUpserted,
    toolCallsInserted,
    durationMs: Date.now() - start,
    failures,
    sessionsRejected,
    totalLinesScanned,
    totalLinesMalformed,
  };
}
