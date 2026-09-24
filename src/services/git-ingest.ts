import type { Db } from "../db/database.js";
import { GitCommitRepository, SessionRepository } from "../db/repositories.js";
import { collectRepoCommits, correlateCommitsWithSessions } from "./git-service.js";
import { canonicalizeRepoPath } from "./git-paths.js";
import { logger } from "../core/logger.js";

export interface GitIngestResult {
  reposScanned: number;
  commitsInserted: number;
  /** BUG #18 — number of distinct canonical paths we collapsed.
   *  Useful for surfacing the case where the user has `./repo` and
   *  `/home/me/repo` separately in their config and we're treating
   *  them as the same row set. */
  reposAfterCanonicalization: number;
}

export interface GitIngestOptions {
  /** Only ingest commits within this many days of now. Defaults to a year,
   * which is the meaningful window for ghost-day / productivity scoring.
   * Set to 0 to disable the cutoff and read the full git history. */
  sinceDays?: number;
  /** Privacy controls (BUG #40): when storeEmails is false, git author
   * emails are dropped before persistence; when redactEmails is true they
   * are masked to `local@…tld`. Previously these config flags were inert. */
  privacy?: { storeEmails: boolean; redactEmails: boolean };
}

/** Honor the storeEmails/redactEmails privacy flags at the persistence
 * boundary. storeEmails=false wins over redactEmails (drop entirely). */
function scrubEmail(
  email: string | null,
  privacy?: { storeEmails: boolean; redactEmails: boolean }
): string | null {
  if (!email || !privacy) return email;
  if (!privacy.storeEmails) return null;
  if (privacy.redactEmails) {
    const at = email.indexOf("@");
    return at > 0 ? `…${email.slice(at)}` : "…@redacted";
  }
  return email;
}

export async function ingestGitActivity(
  db: Db,
  repoPaths: string[],
  options: GitIngestOptions = {}
): Promise<GitIngestResult> {
  const commitRepo = new GitCommitRepository(db);
  const sessionRepo = new SessionRepository(db);
  const sessions = sessionRepo.all();

  const sinceDays = options.sinceDays ?? 365;
  const since = sinceDays > 0 ? new Date(Date.now() - sinceDays * 24 * 60 * 60 * 1000) : undefined;

  // BUG #18: dedupe by canonical path so the same repo under
  // `./repo` and `/home/me/repo` doesn't double-scan. We report the
  // collapsed count back to the caller for observability.
  const canonicalByPath = new Map<string, string>();
  for (const p of repoPaths) {
    const c = canonicalizeRepoPath(p);
    if (c) canonicalByPath.set(c, p);
  }

  let commitsInserted = 0;
  for (const [canonical, original] of canonicalByPath.entries()) {
    try {
      const raw = await collectRepoCommits({ repoPath: original, since });
      // BUG #2 / #20: re-evaluate attribution on every sync so a
      // commit that had no matching session at first ingest gets
      // upgraded later. The repository's UPSERT preserves explicit
      // trailers across re-evaluation.
      const correlated = correlateCommitsWithSessions(raw, sessions).map((c) => ({
        ...c,
        repo: canonical, // store under canonical path
        authorEmail: scrubEmail(c.authorEmail, options.privacy),
      }));
      commitRepo.upsertMany(correlated);
      commitsInserted += correlated.length;
    } catch (err) {
      logger.warn(`Failed to read git history for ${original}: ${(err as Error).message}`);
    }
  }

  return {
    reposScanned: repoPaths.length,
    commitsInserted,
    reposAfterCanonicalization: canonicalByPath.size,
  };
}
