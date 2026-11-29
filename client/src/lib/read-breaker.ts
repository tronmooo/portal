// A circuit breaker for the app's reads.
//
// WHY (production incident, 2026-11-29): when the server stopped answering,
// every open tab kept sending reads — refetches, retries, version checks —
// into it, and that load kept it down. While the reads are failing in a burst
// (server errors, 429s, timeouts), this tab stops sending them for a while and
// fails them at once instead; React Query keeps the last good data on screen
// (Rule 7). After the pause ONE read goes out: an answer closes the breaker,
// another failure pauses longer (doubling, capped). Writes are never held
// here — a person's save always goes out.
// Guard: tests/read-breaker.test.ts.

export const BREAKER_FAILURES = 6;          // failures…
export const BREAKER_WINDOW_MS = 15_000;    // …within this window open it
export const BREAKER_FIRST_PAUSE_MS = 20_000;
export const BREAKER_MAX_PAUSE_MS = 120_000;

let failures: number[] = [];
let openUntil = 0;
let pause = 0;
/** When the half-open probe went out (0: none). A probe that never reports
 *  back (cancelled) frees the slot after a timeout's worth of waiting. */
let probeAt = 0;
const PROBE_STALE_MS = 30_000;

/** Whether a read may go out now. In the half-open state only one read probes. */
export function readAllowed(now = Date.now()): boolean {
  if (openUntil === 0) return true;
  if (now < openUntil) return false;
  if (probeAt !== 0 && now - probeAt < PROBE_STALE_MS) return false;
  probeAt = now;
  return true;
}

/** A read's outcome: `true` when the server answered (any status that is not a server failure). */
export function recordRead(ok: boolean, now = Date.now()): void {
  if (ok) {
    failures = [];
    openUntil = 0;
    pause = 0;
    probeAt = 0;
    return;
  }
  if (openUntil !== 0) {
    // The probe failed: pause again, longer.
    pause = Math.min(pause * 2, BREAKER_MAX_PAUSE_MS);
    openUntil = now + pause;
    probeAt = 0;
    return;
  }
  failures = failures.filter((t) => now - t < BREAKER_WINDOW_MS);
  failures.push(now);
  if (failures.length >= BREAKER_FAILURES) {
    pause = BREAKER_FIRST_PAUSE_MS;
    openUntil = now + pause;
    failures = [];
  }
}

/** A status that counts as the server failing (not the request being wrong). */
export function isServerFailure(status: number): boolean {
  return status === 429 || status >= 500;
}

/** Tests and sign-out. */
export function resetReadBreaker(): void {
  failures = []; openUntil = 0; pause = 0; probeAt = 0;
}
