import type { IStorage } from "./storage";

/**
 * ONE way to hold a per-user lock (remediation register F10–F12).
 *
 * Nine files each had their own copy of this loop, with different waits and
 * different answers to "what if the lock cannot be had": some threw, the
 * payment path and the dismissed-alerts path went ahead WITHOUT the lock —
 * the very race the lock was added for (two payments each charging the
 * month's interest; a dismissal lost to a concurrent one).
 *
 * This helper fails CLOSED: when the lock is not obtained within `waitMs`, or
 * the claim itself errors, it throws and `fn` never runs. The storage layer
 * releases only the claim this request made (an owner token), so a holder that
 * outlived its ttl cannot free its successor's lock.
 */
export class LockBusyError extends Error {
  status = 409;
  code = "LOCK_BUSY";
  constructor(public lockName: string, message?: string) {
    super(message || "Another change is still being saved. Try again in a moment.");
  }
}

export interface UserLockOptions {
  ttlMs: number;
  waitMs: number;
  /** Poll interval while waiting. */
  everyMs?: number;
  /** The error to throw when the lock cannot be had (default: LockBusyError). */
  busy?: () => Error;
}

export async function withUserLock<T>(store: IStorage, name: string, opts: UserLockOptions, fn: () => Promise<T>): Promise<T> {
  const deadline = Date.now() + opts.waitMs;
  const every = opts.everyMs ?? 120;
  for (;;) {
    // A claim that errors is not a lock: it propagates, fn does not run.
    if ((await store.acquireUserLock(name, opts.ttlMs)) === true) break;
    if (Date.now() > deadline) throw opts.busy ? opts.busy() : new LockBusyError(name);
    await new Promise((r) => setTimeout(r, every + Math.floor(Math.random() * 30)));
  }
  try {
    return await fn();
  } finally {
    // A failed release is not a failed operation: the claim expires by its ttl.
    try { await store.releaseUserLock(name); } catch (e: any) {
      console.warn(`[lock] release of "${name}" failed (expires by ttl): ${e?.message || e}`);
    }
  }
}
