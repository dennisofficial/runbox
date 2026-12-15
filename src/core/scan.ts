/** Which repos one reconcile pass should scan for queued jobs, pure. */

export type ScanDecision =
  /** Scan every installed repo: the safety net for a lost webhook. */
  | { full: true }
  /** Scan only these `owner/repo` values; an empty list scans nothing this pass. */
  | { full: false; repos: string[] };

/**
 * Reconcile scans only repos with recent activity, so its cost tracks active work, not the number
 * of installed repos. A full scan runs as a safety net when no full scan has run in the window, so
 * a lost webhook in an otherwise idle repo is still recovered.
 */
export function decideScan(input: {
  /** Repos with a live VM or a recent webhook, `owner/repo`. */
  active: string[];
  /** Epoch ms of the last full scan, or null when none has run in this process. */
  lastFullScanAt: number | null;
  now: number;
  fullIntervalMs: number;
}): ScanDecision {
  if (input.lastFullScanAt === null) return { full: true };
  if (input.now - input.lastFullScanAt >= input.fullIntervalMs) return { full: true };
  return { full: false, repos: input.active };
}
