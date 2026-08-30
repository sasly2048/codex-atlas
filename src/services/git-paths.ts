import fs from "node:fs";
import path from "node:path";

/** Resolve a repository path to a canonical, comparable form.
 *
 *  - Resolves symlinks (`fs.realpathSync`).
 *  - Normalizes separators and `.`/`..` segments.
 *  - Lower-cased on case-insensitive filesystems (Windows / macOS
 *    default) so that the same repo under `./repo` and
 *    `C:\Users\me\repo\..\repo` map to the same identity.
 *
 * BUG #18: without this, the same repo under different path forms
 * would be treated as different repos in the git_commits table,
 * fragmenting commit history. */
export function canonicalizeRepoPath(input: string): string {
  if (!input) return "";
  const absolute = path.resolve(input);
  try {
    const real = fs.realpathSync(absolute);
    return process.platform === "win32" ? real.toLowerCase() : real;
  } catch {
    // realpathSync throws if the path doesn't exist; fall back to the
    // best we can do.
    const normalized = path.normalize(absolute);
    return process.platform === "win32" ? normalized.toLowerCase() : normalized;
  }
}
