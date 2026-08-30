/** Find the session window that contains a given commit timestamp.
 *
 * BUG #17: the previous code used `windows.some(...)` for every commit,
 * running in O(commits × sessions). This two-pointer sweep runs in
 * O(commits + sessions) over windows that are pre-sorted by start.
 *
 * NOTE: this function expects `sortedWindows` to already include any
 * trailing buffer on the `end` value. `correlateCommitsWithSessions`
 * adds 15 minutes to `endedAt` before calling, so this function
 * must NOT add another buffer. The `bufferMs` parameter is
 * retained as a no-op for API stability. */
export function findAttributionWindow(
  commitTs: number,
  sortedWindows: ReadonlyArray<readonly [number, number]>,
  // The trailing buffer is applied by the caller. Kept as a no-op
  // parameter so future call sites that don't pre-extend the window
  // can pass it explicitly without an API change.
  bufferMs = 0
): readonly [number, number] | null {
  // Suppress the unused-variable warning that would otherwise be
  // emitted by lint. The parameter is part of the public API and
  // must not be removed without coordinating with all callers.
  void bufferMs;
  if (sortedWindows.length === 0) return null;

  // Two-pointer: advance past windows that end before our commit
  // (i.e. commit is after the window), and stop as soon as the
  // next window starts after our commit (i.e. commit is before the
  // window). Because the windows are sorted by start, the two
  // pointers together cover all "currently possible" overlapping
  // windows in a single pass.
  let left = 0;
  const right = sortedWindows.length - 1;
  while (left <= right) {
    const window = sortedWindows[left]!;
    const [start, end] = window;
    if (commitTs < start) {
      // Commit is before this window. The window to the right starts
      // even later, so nothing here can match. We're done.
      return null;
    }
    if (commitTs <= end) {
      // Commit is within this window.
      return window;
    }
    // Commit is after this window. Advance to the next window.
    left++;
  }
  return null;
}
