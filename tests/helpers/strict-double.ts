// ONE strict storage double for tests (remediation register F92).
//
// Fifty-odd test files each built their own Proxy whose `get` trap answered
// ANY storage method the test had not written with an invented value: `[]`,
// `undefined`, or "a write that returns nothing". A route or tool that called
// a new or renamed storage method passed on an empty answer; a write the
// double did not model "succeeded" and stored nothing; a lock that was never
// granted read as "no lock here, proceed" (19 payment tests passed that way).
//
// `strictDouble(impl, opts)` returns the methods `impl` defines and REFUSES
// everything else: calling an unmodelled method throws, naming it. What a test
// genuinely needs answered "nothing here" is declared, by name:
//   empty: reads that have no rows in this test        → async () => []
//   noop:  housekeeping / an incidental write, ignored → async () => undefined
//   absent: a method this storage does not have        → undefined (feature detection)
// There is no catch-all. tests/strict-double.test.ts fails on a new one.
//
// It is installed as a global by tests/helpers/strict-double.setup.ts
// (vitest `setupFiles`), because most doubles are built inside `vi.hoisted` /
// `vi.mock` factories, which run before a test file's own imports.
export interface StrictDoubleOptions {
  /** Shown in the error, so a failure names its double. */
  name?: string;
  /** Reads that answer an empty list in this test. */
  empty?: readonly string[];
  /** Calls that are accepted and do nothing (say why beside the name when it is a write). */
  noop?: readonly string[];
  /** Methods this double does NOT have: the property reads undefined, for code that feature-detects (`typeof storage.x === "function"`). */
  absent?: readonly string[];
  /** Told the name of an unmodelled method as it is called (it still throws): lets a test count writes nobody asked for. */
  onUnmodelled?: (method: string, args: unknown[]) => void;
}

export function strictDouble<T extends object>(impl: T, opts: StrictDoubleOptions = {}): any {
  const name = opts.name || "storage double";
  const empty = new Set(opts.empty || []);
  const noop = new Set(opts.noop || []);
  const absent = new Set(opts.absent || []);
  return new Proxy(impl as any, {
    get(target, prop) {
      if (prop in target) return target[prop as any];
      if (typeof prop !== "string" || prop === "then" || prop === "toJSON") return undefined;
      if (absent.has(prop)) return undefined;
      if (empty.has(prop)) return async () => [];
      if (noop.has(prop)) return async () => undefined;
      return async (...args: unknown[]) => {
        opts.onUnmodelled?.(prop, args);
        throw new Error(`${name}: storage.${prop}() is not modelled by this test double — add it to the double or declare it in empty/noop`);
      };
    },
    set(target, prop, value) { target[prop as any] = value; return true; },
  });
}

declare global {
  // eslint-disable-next-line no-var
  var strictDouble: typeof import("./strict-double").strictDouble;
}
