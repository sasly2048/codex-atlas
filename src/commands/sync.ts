import type { Db } from "../db/database.js";
import type { ToolkitConfig } from "../core/config.js";
import { ingestTranscripts } from "../services/ingest.js";
import { ingestGitActivity } from "../services/git-ingest.js";
import { CODEX_SESSIONS_DIR } from "../core/paths.js";
import { withSpinner } from "../ui/spinner.js";
import { good, subtle, warn, bad } from "../ui/theme.js";

/** Enforce privacy.retentionDays (BUG #41): delete rows older than the cutoff
 * across the three time-stamped tables. Previously retentionDays was validated
 * and warned about but never enforced -- a silent false promise of deletion. */
function pruneOldData(db: Db, retentionDays: number): number {
  if (retentionDays <= 0) return 0;
  const cutoff = Date.now() - retentionDays * 24 * 60 * 60 * 1000;
  let removed = 0;
  removed += db.prepare(`DELETE FROM tool_calls WHERE ts < ?`).run(cutoff).changes;
  removed += db.prepare(`DELETE FROM git_commits WHERE ts < ?`).run(cutoff).changes;
  removed += db.prepare(`DELETE FROM sessions WHERE started_at < ?`).run(cutoff).changes;
  return removed;
}

export async function runSync(db: Db, config: ToolkitConfig): Promise<void> {
  const projectsDir = config.codexProjectsDir || CODEX_SESSIONS_DIR;

  const pruned = pruneOldData(db, config.privacy.retentionDays);
  if (pruned > 0) {
    console.log(subtle(`  Pruned ${pruned} row(s) older than ${config.privacy.retentionDays} days (retention policy).`));
  }

  const ingestResult = await withSpinner("Scanning Codex session transcripts", () =>
    ingestTranscripts(db, {
      projectsDir,
      maxAgeDays: config.ingest.maxAgeDays,
      sourceLabel: "you",
      reconcileDeletions: true,
      privacy: config.privacy,
    })
  );

  // BUG #6 / #11 / #12: surface every per-file outcome and every data
  // quality signal the ingester produced. The bare "ingested / skipped"
  // line hid everything else.
  const lines: string[] = [];
  lines.push(
    good(
      `  ${ingestResult.filesIngested} file(s) ingested, ${ingestResult.filesUnchanged} unchanged, ` +
        `${ingestResult.sessionsUpserted} session(s), ${ingestResult.toolCallsInserted} tool call(s) ` +
        `(${ingestResult.durationMs}ms)`
    )
  );
  if (ingestResult.filesSkipped > 0) {
    lines.push(subtle(`  ${ingestResult.filesSkipped} file(s) skipped (older than maxAgeDays).`));
  }
  if (ingestResult.filesDeleted > 0) {
    lines.push(subtle(`  ${ingestResult.filesDeleted} file(s) deleted from disk since last sync (rows cleared).`));
  }
  if (ingestResult.sessionsRejected > 0) {
    lines.push(warn(`  ${ingestResult.sessionsRejected} file(s) had no usable session_meta and were skipped.`));
  }
  if (ingestResult.totalLinesMalformed > 0) {
    lines.push(
      warn(
        `  ${ingestResult.totalLinesMalformed} malformed JSON line(s) skipped (of ${ingestResult.totalLinesScanned}).`
      )
    );
  }
  if (ingestResult.failures.length > 0) {
    lines.push(bad(`  ${ingestResult.failures.length} file(s) failed to ingest:`));
    for (const f of ingestResult.failures.slice(0, 5)) {
      lines.push(bad(`    - ${f.path}: ${f.reason}`));
    }
    if (ingestResult.failures.length > 5) {
      lines.push(bad(`    … and ${ingestResult.failures.length - 5} more.`));
    }
  }
  for (const line of lines) console.log(line);

  for (const member of config.team.members) {
    if (!member.codexProjectsDir) {
      console.log(warn(`  ${member.name}: no Codex sessions directory configured — skipping.`));
      continue;
    }
    const memberResult = await withSpinner(`Scanning ${member.name}'s session transcripts`, () =>
      ingestTranscripts(db, {
        projectsDir: member.codexProjectsDir,
        maxAgeDays: config.ingest.maxAgeDays,
        sourceLabel: member.name,
        reconcileDeletions: true,
        privacy: config.privacy,
      })
    );
    console.log(
      good(
        `  ${member.name}: ${memberResult.filesIngested} file(s) ingested, ${memberResult.filesUnchanged} unchanged, ` +
          `${memberResult.sessionsUpserted} session(s)`
      )
    );
    if (memberResult.failures.length > 0) {
      console.log(bad(`  ${member.name}: ${memberResult.failures.length} file(s) failed to ingest.`));
    }
  }

  if (config.gitRepos.length === 0) {
    console.log(subtle("  No git repos configured — add some in Settings to enable git activity analytics."));
    return;
  }

  const gitResult = await withSpinner(`Reading git history for ${config.gitRepos.length} repo(s)`, () =>
    ingestGitActivity(db, config.gitRepos, { sinceDays: config.gitMaxAgeDays, privacy: { storeEmails: config.privacy.storeEmails, redactEmails: config.privacy.redactEmails } })
  );
  console.log(good(`  ${gitResult.commitsInserted} commit(s) synced across ${gitResult.reposScanned} repo(s)`));
}
