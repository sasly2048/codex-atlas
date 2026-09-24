import type { GitCommitRecord } from "../types/domain.js";
import { ATTRIBUTION_ALGORITHM_VERSION } from "../types/domain.js";
import { logger } from "../core/logger.js";
import { canonicalizeRepoPath } from "./git-paths.js";
import { findAttributionWindow } from "./git-attribution.js";
import { dayKeyLocal } from "../utils/dates.js";

const CODEX_TRAILER = /co-authored-by:\s*(codex|gpt-?5)/i;
const CODEX_GENERATED = /generated (with|by) \[?codex\]?/i;

/** Decision tree for AI attribution.
 *
 *  - `explicit` / `high`: commit message itself claims AI involvement
 *  - `correlated` / `low`: commit timestamp falls inside a recorded
 *    Codex session window. This is a heuristic — a human can commit
 *    during a session, so the confidence is always "low".
 *  - `inferred` / `medium`: reserved for future ML-based attribution
 *  - `unknown` / `unknown`: no signal
 *
 * BUG #1: the old code conflated `explicit` and `correlated` into a
 * single `is_ai_attributed` boolean. The new shape makes the
 * difference visible to analytics, so e.g. a project's "AI commits"
 * percentage can be reported as "explicit only" vs. "explicit +
 * correlated (low confidence)".
 */
export function classifyExplicitAttribution(
  message: string
): "explicit" | "unknown" {
  if (CODEX_TRAILER.test(message) || CODEX_GENERATED.test(message)) return "explicit";
  return "unknown";
}

export function isAiAttributedMessage(message: string): boolean {
  return classifyExplicitAttribution(message) === "explicit";
}

export interface RepoCommitsOptions {
  repoPath: string;
  since?: Date;
}

export async function collectRepoCommits(options: RepoCommitsOptions): Promise<GitCommitRecord[]> {
  const { simpleGit } = await import("simple-git");
  const git = simpleGit(options.repoPath);
  const isRepo = await git.checkIsRepo().catch(() => false);
  if (!isRepo) {
    logger.warn(`${options.repoPath} is not a git repository, skipping.`);
    return [];
  }

  const args = ["log", "--all", "--no-merges", "--pretty=format:%H%x1f%an%x1f%ae%x1f%at%x1f%s", "--numstat"];
  if (options.since) args.push(`--since=${options.since.toISOString()}`);

  const raw = await git.raw(args);
  return parseGitLog(raw, canonicalizeRepoPath(options.repoPath));
}

/** Parses `git log --numstat` output with a unit-separator (\x1f) header
 * line per commit, followed by zero or more numstat rows until the next
 * header or EOF. Exported for unit testing without shelling out to git. */
export function parseGitLog(raw: string, repoPath: string): GitCommitRecord[] {
  const lines = raw.split("\n");
  const commits: GitCommitRecord[] = [];
  let current: GitCommitRecord | null = null;

  for (const line of lines) {
    if (line.includes("\x1f")) {
      if (current) commits.push(current);
      const [hash, author, email, tsRaw, ...messageParts] = line.split("\x1f");
      const message = messageParts.join("\x1f");
      current = {
        hash: hash ?? "",
        repo: repoPath,
        author: author ?? "unknown",
        authorEmail: email || null,
        ts: (Number(tsRaw) || 0) * 1000,
        message,
        insertions: 0,
        deletions: 0,
        filesChanged: 0,
        attributionSource: classifyExplicitAttribution(message),
        attributionConfidence: "unknown",
        attributionAlgorithmVersion: ATTRIBUTION_ALGORITHM_VERSION,
      };
      // Explicit trailer → high confidence. Correlated (via timestamp)
      // attribution is filled in later by correlateCommitsWithSessions.
      if (current.attributionSource === "explicit") {
        current.attributionConfidence = "high";
      }
      continue;
    }

    const numstatMatch = /^(\d+|-)\t(\d+|-)\t/.exec(line);
    if (numstatMatch && current) {
      const [, insertions, deletions] = numstatMatch;
      current.insertions += insertions === "-" ? 0 : Number(insertions);
      current.deletions += deletions === "-" ? 0 : Number(deletions);
      current.filesChanged += 1;
    }
  }
  if (current) commits.push(current);
  return commits;
}

/** Refines the message-based AI-attribution with timestamp correlation
 * against recorded Codex sessions.
 *
 * BUG #1: this used to set a boolean "AI committed" flag, conflating
 * "explicit claim in the message" with "happened during a Codex
 * session". We now keep those as separate attribution sources so
 * downstream analytics can pick the level of trust they want.
 *
 * BUG #2: this used to run on first ingest and never again, so a
 * commit that was "unknown" at first sync but later had a matching
 * session remained "unknown" forever. The git-ingest now calls this
 * on every sync and writes back the result, so attribution can be
 * upgraded (or downgraded, if a session is later deleted via the
 * reconciliation pass) over time.
 *
 * BUG #17: this used to do O(commits × sessions). It now uses a
 * two-pointer sweep over pre-sorted session windows, running in
 * O(commits + sessions). */
export function correlateCommitsWithSessions(
  commits: GitCommitRecord[],
  sessions: { startedAt: number; endedAt: number }[]
): GitCommitRecord[] {
  if (commits.length === 0) return commits;

  // Pre-sort session windows by start time. The same sort is reused
  // for every commit lookup; the per-commit scan advances pointers
  // monotonic in ts.
  const windows = sessions
    .map((s) => [s.startedAt, s.endedAt + 15 * 60 * 1000] as const)
    .sort((a, b) => a[0] - b[0]);

  for (const commit of commits) {
    // Explicit trailer wins — don't downgrade it.
    if (commit.attributionSource === "explicit") continue;

    const window = findAttributionWindow(commit.ts, windows);
    if (window) {
      commit.attributionSource = "correlated";
      commit.attributionConfidence = "low";
    } else {
      commit.attributionSource = "unknown";
      commit.attributionConfidence = "unknown";
    }
    // Bump algorithm version so analytics can tell the row was
    // re-evaluated.
    commit.attributionAlgorithmVersion = ATTRIBUTION_ALGORITHM_VERSION;
  }
  return commits;
}

/** A "ghost day" is a calendar day with AI-attributed commits (explicit
 * OR correlated) but no recorded interactive session. BUG #34 — the
 * day key is now the local-timezone day so an evening commit
 * doesn't roll into the next calendar day. */
export function findGhostDays(commits: GitCommitRecord[], sessions: { startedAt: number }[]): string[] {
  const sessionDays = new Set(sessions.map((s) => dayKeyLocal(s.startedAt)));
  const ghostDays = new Set<string>();
  for (const commit of commits) {
    // Exclude both low/no-confidence sources: the ghost-day contract
    // (git-activity.ts) and this function's docstring both say ghost days
    // are explicit-or-correlated only, never "unknown"/"inferred".
    if (commit.attributionSource === "unknown" || commit.attributionSource === "inferred") continue;
    const day = dayKeyLocal(commit.ts);
    if (!sessionDays.has(day)) ghostDays.add(day);
  }
  return [...ghostDays].sort();
}
