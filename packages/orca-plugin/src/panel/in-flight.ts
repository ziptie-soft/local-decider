/**
 * Wraps a poll so a new call is skipped while the previous one is unanswered: a slow gateway
 * never gets overlapping requests, and a stale answer never overwrites a newer one.
 */
export function skipWhileInFlight(poll: () => Promise<void>): () => void {
  let inFlight = false;
  return () => {
    if (inFlight) return;
    inFlight = true;
    // The loaders keep the last answer on a failure; a poll never throws into the timer.
    poll()
      .catch(() => {})
      .finally(() => {
        inFlight = false;
      });
  };
}
