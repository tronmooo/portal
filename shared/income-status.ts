// An income source's lifecycle and its pay terms, stored in its own `tags`
// (owner, 2026-12-01: "create, view, edit, pause, and delete income streams";
// "I make $85,000 a year and get paid every two weeks"; "I no longer work at
// that company"). No new columns: every reader of an income — the totals in
// shared/obligation-windows.ts, the Finance screens, chat — reads the same
// tags through this module, and the server writes them on the STORED row
// (POST /api/incomes/:id/status, Rule 6).
//
// Tags:
//   income-stop:paused:YYYY-MM-DD   paused from that day (no pay on or after)
//   income-stop:ended:YYYY-MM-DD    ended on that day (no pay after it)
//   income-annual:<dollars>         a salary stated per year (amount = per pay)
//   income-hourly:<rate>x<hours>    hourly pay: rate and hours per week
//   income-variable                 the amount is an estimate; it varies
//   income-kind:<kind>              what sort of income it is (INCOME_KINDS)
//
// This file imports nothing so obligation-windows can depend on it.

export type IncomeStatus = "active" | "paused" | "ended";

export const INCOME_KINDS = [
  "salary", "hourly", "variable", "gig", "self-employment", "rental",
  "investment", "pension", "one-time", "other",
] as const;
export type IncomeKind = typeof INCOME_KINDS[number];

export const INCOME_KIND_LABELS: Record<IncomeKind, string> = {
  salary: "Salary",
  hourly: "Hourly wages",
  variable: "Variable income",
  gig: "Gig / delivery",
  "self-employment": "Self-employment",
  rental: "Rental income",
  investment: "Investment income",
  pension: "Pension / retirement",
  "one-time": "One-time income",
  other: "Other income",
};

const STOP_RE = /^income-stop:(paused|ended):(\d{4}-\d{2}-\d{2})$/;
const ANNUAL_RE = /^income-annual:(\d+(?:\.\d+)?)$/;
const HOURLY_RE = /^income-hourly:(\d+(?:\.\d+)?)x(\d+(?:\.\d+)?)$/;
const KIND_RE = /^income-kind:([a-z-]+)$/;
export const VARIABLE_TAG = "income-variable";

/** Every tag this module owns — the rest of an income's tags are the user's. */
export function isIncomeTermsTag(t: unknown): boolean {
  const s = String(t ?? "");
  return STOP_RE.test(s) || ANNUAL_RE.test(s) || HOURLY_RE.test(s) || KIND_RE.test(s) || s === VARIABLE_TAG || isIncomeMarkTag(s);
}

type Tagged = { tags?: ReadonlyArray<unknown> | null } | null | undefined;
const tagsOf = (i: Tagged): string[] => (Array.isArray(i?.tags) ? i!.tags!.map(String) : []);

/** The pause / end on record, if any. */
export function incomeStop(i: Tagged): { status: Exclude<IncomeStatus, "active">; day: string } | null {
  for (const t of tagsOf(i)) {
    const m = STOP_RE.exec(t);
    if (m) return { status: m[1] as "paused" | "ended", day: m[2] };
  }
  return null;
}

/**
 * The first day this stream pays NOTHING on: a pause starts on its day, an
 * end takes effect the day after it ("I worked there through the 15th").
 * Null for an active stream.
 */
export function incomeStopDay(i: Tagged): string | null {
  const stop = incomeStop(i);
  if (!stop) return null;
  if (stop.status === "paused") return stop.day;
  const d = new Date(`${stop.day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

/** Active, paused or ended as of `today` (a stop dated later is not in force yet). */
export function incomeStatus(i: Tagged, today: string): IncomeStatus {
  const stop = incomeStop(i);
  const day = incomeStopDay(i);
  if (!stop || !day) return "active";
  return day <= today ? stop.status : "active";
}

/** Does the stream pay on `day`? Only its stop decides here; the schedule is the caller's. */
export function incomePaysOn(i: Tagged, day: string): boolean {
  const stop = incomeStopDay(i);
  return !stop || day < stop;
}

/** Does any of month `ym` fall before the stream stopped? */
export function incomeRunsInMonth(i: Tagged, ym: string): boolean {
  const stop = incomeStopDay(i);
  return !stop || `${ym}-01` < stop;
}

export function annualSalaryOf(i: Tagged): number | null {
  for (const t of tagsOf(i)) { const m = ANNUAL_RE.exec(t); if (m) return Number(m[1]); }
  return null;
}

export function hourlyTermsOf(i: Tagged): { rate: number; hoursPerWeek: number } | null {
  for (const t of tagsOf(i)) { const m = HOURLY_RE.exec(t); if (m) return { rate: Number(m[1]), hoursPerWeek: Number(m[2]) }; }
  return null;
}

export function isVariableIncome(i: Tagged): boolean {
  return tagsOf(i).includes(VARIABLE_TAG);
}

export function incomeKindOf(i: (Tagged & { category?: string | null; frequency?: string | null }) | null | undefined): IncomeKind {
  for (const t of tagsOf(i)) {
    const m = KIND_RE.exec(t);
    if (m && (INCOME_KINDS as readonly string[]).includes(m[1])) return m[1] as IncomeKind;
  }
  if (String(i?.frequency || "").toLowerCase() === "once") return "one-time";
  if (hourlyTermsOf(i)) return "hourly";
  if (isVariableIncome(i)) return "variable";
  switch (String(i?.category || "").toLowerCase()) {
    case "salary": return "salary";
    case "freelance": case "business": return "self-employment";
    case "rental": return "rental";
    case "investment": return "investment";
    default: return "other";
  }
}

/** `tags` with the terms replaced: the user's own tags are kept as they are. */
export function withIncomeTerms(
  tags: ReadonlyArray<unknown> | null | undefined,
  terms: {
    stop?: { status: "paused" | "ended"; day: string } | null;
    annual?: number | null;
    hourly?: { rate: number; hoursPerWeek: number } | null;
    variable?: boolean;
    kind?: IncomeKind | null;
  },
): string[] {
  const keep = (tags || []).map(String).filter((t) => {
    if ("stop" in terms && STOP_RE.test(t)) return false;
    if ("annual" in terms && ANNUAL_RE.test(t)) return false;
    if ("hourly" in terms && HOURLY_RE.test(t)) return false;
    if ("variable" in terms && t === VARIABLE_TAG) return false;
    if ("kind" in terms && KIND_RE.test(t)) return false;
    return true;
  });
  if (terms.stop) keep.push(`income-stop:${terms.stop.status}:${terms.stop.day}`);
  if (terms.annual != null && terms.annual > 0) keep.push(`income-annual:${round2(terms.annual)}`);
  if (terms.hourly && terms.hourly.rate > 0 && terms.hourly.hoursPerWeek > 0) {
    keep.push(`income-hourly:${round2(terms.hourly.rate)}x${round2(terms.hourly.hoursPerWeek)}`);
  }
  if (terms.variable) keep.push(VARIABLE_TAG);
  if (terms.kind) keep.push(`income-kind:${terms.kind}`);
  return keep;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/** Pay periods in a year for a schedule (null: not a fixed schedule). */
export function paysPerYear(frequency: unknown): number | null {
  switch (String(frequency ?? "").toLowerCase()) {
    case "daily": return 365;
    case "weekly": return 52;
    case "biweekly": return 26;
    case "semimonthly": return 24;
    case "monthly": return 12;
    case "bimonthly": return 6;
    case "quarterly": return 4;
    case "semiannual": return 2;
    case "yearly": return 1;
    default: return null;
  }
}

/**
 * The amount of ONE payment, from how the person stated their pay:
 * "$85,000 a year, every two weeks" → 85000 / 26; "$25 an hour, 40 hours,
 * paid weekly" → 25 × 40 × 52 / 52. Cents, rounded half up.
 */
export function perPaymentAmount(
  frequency: unknown,
  stated: { annual?: number | null; hourlyRate?: number | null; hoursPerWeek?: number | null },
): number | null {
  const n = paysPerYear(frequency);
  if (!n) return null;
  let yearly: number | null = null;
  if (stated.annual != null && stated.annual > 0) yearly = stated.annual;
  else if (stated.hourlyRate != null && stated.hourlyRate > 0 && stated.hoursPerWeek != null && stated.hoursPerWeek > 0) {
    yearly = stated.hourlyRate * stated.hoursPerWeek * 52;
  }
  if (yearly == null) return null;
  return Math.round((yearly / n) * 100 + Number.EPSILON * 100) / 100;
}

// ─── Per-payment marks, destination account, links (owner, 2026-12-01) ──────
//   income-skip:YYYY-MM-DD      that one pay day is skipped (the source is not)
//   income-account:<profileId>  the account the pay lands in
//   income-link:<profileId>     an asset, employer or business it comes from
const SKIP_RE = /^income-skip:(\d{4}-\d{2}-\d{2})$/;
const ACCOUNT_RE = /^income-account:(.+)$/;
const LINK_RE = /^income-link:(.+)$/;
//   income-share:<profileId>:<percent>  that linked record's share of the
//   income, when it is not split evenly (owner, 2026-12-01: "income across
//   multiple assets with explicit allocation")
const SHARE_RE = /^income-share:(.+):(\d+(?:\.\d+)?)$/;

export function isIncomeMarkTag(t: unknown): boolean {
  const s = String(t ?? "");
  return SKIP_RE.test(s) || ACCOUNT_RE.test(s) || LINK_RE.test(s) || SHARE_RE.test(s);
}

export function skippedIncomeDays(i: Tagged): Set<string> {
  const out = new Set<string>();
  for (const t of tagsOf(i)) { const m = SKIP_RE.exec(t); if (m) out.add(m[1]); }
  return out;
}

export function incomeAccountId(i: Tagged): string | null {
  for (const t of tagsOf(i)) { const m = ACCOUNT_RE.exec(t); if (m) return m[1]; }
  return null;
}

export function incomeLinkIds(i: Tagged): string[] {
  const out: string[] = [];
  for (const t of tagsOf(i)) { const m = LINK_RE.exec(t); if (m && !out.includes(m[1])) out.push(m[1]); }
  return out;
}

/**
 * Each linked record's share of the income (0..1). A stated share is kept;
 * what is left is split evenly among the links with none. Stated shares over
 * 100% are scaled down so the income is never counted more than once.
 */
export function incomeLinkShares(i: Tagged): Map<string, number> {
  const ids = incomeLinkIds(i);
  const stated = new Map<string, number>();
  for (const t of tagsOf(i)) {
    const m = SHARE_RE.exec(t);
    if (m && ids.includes(m[1])) stated.set(m[1], Math.max(0, Number(m[2])) / 100);
  }
  const out = new Map<string, number>();
  if (!ids.length) return out;
  const statedSum = Array.from(stated.values()).reduce((a, b) => a + b, 0);
  const rest = ids.filter((id) => !stated.has(id));
  if (statedSum >= 1 || !rest.length) {
    const scale = statedSum > 1 ? 1 / statedSum : 1;
    for (const id of ids) out.set(id, (stated.get(id) ?? 0) * scale);
    return out;
  }
  const each = (1 - statedSum) / rest.length;
  for (const id of ids) out.set(id, stated.has(id) ? stated.get(id)! : each);
  return out;
}

/** Tags with one pay day skipped (true) or un-skipped (false). */
export function withSkippedDay(tags: ReadonlyArray<unknown> | null | undefined, day: string, skipped: boolean): string[] {
  const keep = (tags || []).map(String).filter((t) => t !== `income-skip:${day}`);
  if (skipped) keep.push(`income-skip:${day}`);
  return keep;
}

/** Tags with the destination account and the links replaced (undefined: unchanged). */
export function withIncomeLinks(
  tags: ReadonlyArray<unknown> | null | undefined,
  change: { accountId?: string | null; linkIds?: string[] | null; shares?: Record<string, number | null> | null },
): string[] {
  let keep = (tags || []).map(String);
  if (change.accountId !== undefined) {
    keep = keep.filter((t) => !ACCOUNT_RE.test(t));
    if (change.accountId) keep.push(`income-account:${change.accountId}`);
  }
  if (change.linkIds !== undefined) {
    keep = keep.filter((t) => !LINK_RE.test(t));
    for (const id of Array.from(new Set(change.linkIds || []))) if (id) keep.push(`income-link:${id}`);
    // A share belongs to a link: an unlinked record loses its share.
    const linked = new Set(change.linkIds || []);
    keep = keep.filter((t) => { const m = SHARE_RE.exec(t); return !m || linked.has(m[1]); });
  }
  if (change.shares) {
    for (const [id, pct] of Object.entries(change.shares)) {
      keep = keep.filter((t) => { const m = SHARE_RE.exec(t); return !m || m[1] !== id; });
      if (pct != null && Number.isFinite(pct) && pct >= 0 && pct <= 100) keep.push(`income-share:${id}:${Math.round(pct * 100) / 100}`);
    }
  }
  return keep;
}
