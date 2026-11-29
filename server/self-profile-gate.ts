/**
 * An account's Self profile exists before its first request is answered.
 *
 * The auth middleware used to create it fire-and-forget: the account's first
 * requests were answered before it existed, so a new account's first screen
 * could load with no profile at all, and the first task or expense linked to
 * nobody. It also marked the account "done" BEFORE creating, so one failed
 * creation left a warm instance never trying again (integrity run 2026-11-29,
 * accounts.signup-and-first-data: eight first requests at once, then no Self
 * row — under load, about one run in twenty).
 *
 * Now: one creation per account at a time (parallel first requests share it),
 * the request waits for it (bounded — sign-in never hangs on it), and "done"
 * is remembered only after a Self is known to exist.
 */
export interface SelfProfileStore {
  getProfiles(): Promise<Array<{ type?: string }>>;
  createProfile(p: { name: string; type: "self"; notes: string; fields: Record<string, never>; tags: string[] }): Promise<unknown>;
}

export interface SelfProfileGateDeps {
  isDone: (userId: string) => boolean;
  markDone: (userId: string) => void;
  /** A unique-index refusal: another request created it first — it exists. */
  isUniqueViolation: (e: unknown) => boolean;
  onError?: (e: unknown) => void;
}

const inFlight = new Map<string, Promise<void>>();

export function selfDisplayName(email: string | undefined): string {
  const n = email?.split("@")[0] || "Me";
  return n.charAt(0).toUpperCase() + n.slice(1);
}

/** Resolves once the account has a Self (or the attempt failed); never rejects. */
export function ensureSelfProfile(userId: string, email: string | undefined, store: SelfProfileStore, deps: SelfProfileGateDeps): Promise<void> {
  if (deps.isDone(userId)) return Promise.resolve();
  const running = inFlight.get(userId);
  if (running) return running;
  const p = (async () => {
    try {
      const profiles = await store.getProfiles();
      if (!profiles.some((x) => x.type === "self")) {
        await store.createProfile({ name: selfDisplayName(email), type: "self", notes: "", fields: {}, tags: [] });
      }
      deps.markDone(userId);
    } catch (e) {
      if (deps.isUniqueViolation(e)) deps.markDone(userId); // created by a concurrent instance: it exists
      else deps.onError?.(e);                                // not marked: the next request tries again
    } finally {
      inFlight.delete(userId);
    }
  })();
  inFlight.set(userId, p);
  return p;
}

/** Waits for `p`, but never longer than `ms`. */
export function boundedWait(p: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([p.then(() => undefined), new Promise<void>((r) => { timer = setTimeout(r, ms); })]).finally(() => clearTimeout(timer));
}
