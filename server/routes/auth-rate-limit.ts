export function createIpFailureLimiter(
  windowMs: number,
  maxFailures: number,
  maxTrackedIps: number,
) {
  const attemptsByIp = new Map<string, number[]>();
  const inFlightByIp = new Map<string, number>();

  const prune = (ip: string, now: number): number[] => {
    const list = attemptsByIp.get(ip);
    if (!list || list.length === 0) return [];
    const cutoff = now - windowMs;
    const kept = list.filter((ts) => ts > cutoff);
    if (kept.length === 0) {
      attemptsByIp.delete(ip);
    } else {
      attemptsByIp.set(ip, kept);
    }
    return kept;
  };

  return {
    checkBlocked(
      ip: string,
      now: number,
    ): { blocked: true; retryAfterSec: number } | { blocked: false } {
      const failures = prune(ip, now);
      const inFlight = inFlightByIp.get(ip) ?? 0;
      if (failures.length + inFlight >= maxFailures) {
        const retryAfterSec =
          failures.length > 0
            ? Math.max(1, Math.ceil((failures[0]! + windowMs - now) / 1000))
            : 5;
        return { blocked: true, retryAfterSec };
      }
      return { blocked: false };
    },
    checkAndBegin(
      ip: string,
      now: number,
    ):
      | { blocked: true; retryAfterSec: number }
      | { blocked: false; release: () => void } {
      const failures = prune(ip, now);
      const inFlight = inFlightByIp.get(ip) ?? 0;
      if (failures.length + inFlight >= maxFailures) {
        const retryAfterSec =
          failures.length > 0
            ? Math.max(1, Math.ceil((failures[0]! + windowMs - now) / 1000))
            : 5;
        return { blocked: true, retryAfterSec };
      }
      inFlightByIp.set(ip, inFlight + 1);
      let released = false;
      return {
        blocked: false,
        release: () => {
          if (released) return;
          released = true;
          const next = (inFlightByIp.get(ip) ?? 1) - 1;
          if (next <= 0) {
            inFlightByIp.delete(ip);
          } else {
            inFlightByIp.set(ip, next);
          }
        },
      };
    },
    recordFailure(ip: string, now = Date.now()): void {
      const current = prune(ip, now);
      if (!attemptsByIp.has(ip) && attemptsByIp.size >= maxTrackedIps) {
        for (const trackedIp of Array.from(attemptsByIp.keys())) {
          prune(trackedIp, now);
        }
        while (attemptsByIp.size >= maxTrackedIps) {
          const oldestIp = attemptsByIp.keys().next().value;
          if (oldestIp === undefined) break;
          attemptsByIp.delete(oldestIp);
        }
      }
      current.push(now);
      attemptsByIp.set(ip, current);
    },
    clear(ip: string): void {
      attemptsByIp.delete(ip);
    },
  };
}
