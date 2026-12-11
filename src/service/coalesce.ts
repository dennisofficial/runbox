/**
 * Coalesces concurrent runs per key inside one process: while a run is in flight, later calls
 * share one follow-up run that starts when it ends. So a burst of calls costs at most two runs.
 */
export function coalesce<K, R>(): (key: K, run: () => Promise<R>) => Promise<R> {
  const active = new Map<K, Promise<R>>();
  const next = new Map<K, Promise<R>>();

  const launch = (key: K, run: () => Promise<R>): Promise<R> => {
    const promise: Promise<R> = run().finally(() => {
      if (active.get(key) === promise) active.delete(key);
    });
    active.set(key, promise);
    return promise;
  };

  return (key, run) => {
    const waiting = next.get(key);
    if (waiting !== undefined) return waiting;
    const current = active.get(key);
    if (current === undefined) return launch(key, run);
    const followUp = current
      .then(
        () => undefined,
        () => undefined,
      )
      .then(() => {
        next.delete(key);
        return launch(key, run);
      });
    next.set(key, followUp);
    return followUp;
  };
}
