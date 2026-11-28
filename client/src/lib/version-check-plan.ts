/**
 * When to ask the server for its version map after a navigation (I9).
 *
 * The server's answer can be up to VERSION_MEMO_MS (2 s) behind a write made
 * on another device, so every navigation needs one ask that lands at least the
 * min gap (3 s) after it. The first ask goes now, or when the gap since the
 * previous ask has passed; the second always one full gap after the first.
 *
 * WHY (2026-11-28, browser.written-elsewhere failing about one run in three on
 * production): a navigation within 3 s of the previous ask cleared the pending
 * follow-up and scheduled ONE deferred ask — which could land inside the 2 s
 * window and read a pre-write map; nothing asked again for 30 s, so a payment
 * made elsewhere stayed off a reopened loan, and a task made elsewhere off a
 * reloaded list (the app changes its own address while loading).
 *
 * Returns the delays (ms from now) of the asks to schedule.
 */
export function planVersionChecks(msSinceLastAsk: number, minGapMs: number): [number, number] {
  const first = Math.max(0, minGapMs - msSinceLastAsk);
  return [first, first + minGapMs];
}
