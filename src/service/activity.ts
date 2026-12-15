/**
 * Recently active repos, learned from `workflow_job` webhooks. Reconcile polls only these (plus
 * repos with a live VM) so its per-minute cost does not grow with the number of idle installs.
 *
 * This is best effort in one warm process, not a database: on a cold start the window is empty
 * and the reconcile safety-net full scan recovers any queued job it would otherwise miss.
 */

/** How long a repo stays active after its last webhook: long enough for a slow job to be adopted. */
export const ACTIVITY_WINDOW_MS = 30 * 60_000;

export class ActivityWindow {
  private readonly seen = new Map<string, number>();

  constructor(private readonly windowMs: number = ACTIVITY_WINDOW_MS) {}

  /** Records a webhook for `owner/repo` under an installation, as of `now`. */
  note(installationId: number, repo: string, now: number): void {
    this.seen.set(`${installationId} ${repo}`, now);
  }

  /** The repos that had a webhook within the window, for one installation. */
  repos(installationId: number, now: number): string[] {
    const repos: string[] = [];
    for (const [key, at] of this.seen) {
      if (now - at > this.windowMs) {
        this.seen.delete(key);
        continue;
      }
      const [installation, ...rest] = key.split(' ');
      if (Number(installation) === installationId) repos.push(rest.join(' '));
    }
    return repos;
  }
}

/** The process-wide window the webhook handlers feed and reconcile reads. */
export const activity = new ActivityWindow();
