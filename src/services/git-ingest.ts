import type { Db } from "../db/database.js";
import { GitCommitRepository, SessionRepository } from "../db/repositories.js";
import { collectRepoCommits, correlateCommitsWithSessions } from "./git-service.js";
import { logger } from "../core/logger.js";

export interface GitIngestResult {
  reposScanned: number;
  commitsInserted: number;
}

export interface GitIngestOptions {
  /** Only ingest commits within this many days of now. Defaults to a year,
   * which is the meaningful window for ghost-day / productivity scoring.
   * Set to 0 to disable the cutoff and read the full git history. */
  sinceDays?: number;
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

  let commitsInserted = 0;
  for (const repoPath of repoPaths) {
    try {
      const commits = await collectRepoCommits({ repoPath, since });
      const correlated = correlateCommitsWithSessions(commits, sessions);
      commitRepo.insertMany(correlated);
      commitsInserted += correlated.length;
    } catch (err) {
      logger.warn(`Failed to read git history for ${repoPath}: ${(err as Error).message}`);
    }
  }

  return { reposScanned: repoPaths.length, commitsInserted };
}
