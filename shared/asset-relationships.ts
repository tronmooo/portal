// How a liability or an income relates to an asset — and what each kind of
// relationship does to the asset's money (owner, 2026-12-02: "linking a
// liability to an asset does not automatically mean it reduces the asset's net
// equity"; the motorcycle's insurance had been read as debt against it, or not
// linked at all).
//
// THREE relationships, one module. Every screen, summary and chat answer that
// says what an asset is worth to its owner reads `relationshipKindForLink` and
// `computeAssetPosition` here (Rule 1):
//
//   financing  — a loan, mortgage, HELOC or other outstanding debt secured
//                against or financing the asset. Its outstanding principal
//                REDUCES the asset's equity; its interest is a cost of owning
//                it; its principal repayments only pay the debt down (A4).
//   operating  — insurance, a subscription, a maintenance plan, registration,
//                storage: recurring costs of owning the asset. They affect cash
//                flow and cost of ownership and NEVER reduce equity.
//   income     — rent, business revenue: money the asset makes. Stored as an
//                income's `income-link:<assetId>` tag (IS10,
//                shared/income-status.ts), never on a liability link.
//
// A liability ↔ asset link stores its relationship in the link's `role` column
// (`liability_asset_links.role`, free text): "financing" or "operating". Rows
// written before this module carry "collateral", "financed", "secured_by",
// "improvement", "shared" or nothing — even on insurance — and are read by what the LIABILITY is
// (a recurring bill is operating, a debt with a balance is financing), so an
// insurance policy linked years ago as "collateral" stops reducing equity
// without anything being rewritten.
//
// Pure and dependency-light: client, server and tests share one definition.

import { liabilityFamily, liabilityTypeKeyOf } from "./liability-types";
import { readAnnualRate } from "./liability-fields";
import { resolveLiabilityBalance } from "./asset-value";
import { monthlyEquivalent } from "./overview-compose";

export type AssetRelationshipKind = "financing" | "operating" | "income";
/** The two kinds a liability link can carry (income is an income's tag). */
export type LiabilityLinkKind = Exclude<AssetRelationshipKind, "income">;

export const LIABILITY_LINK_KINDS: readonly LiabilityLinkKind[] = ["financing", "operating"];

export const RELATIONSHIP_LABELS: Record<AssetRelationshipKind, { label: string; short: string; effect: string }> = {
  financing: {
    label: "Financing debt",
    short: "Financing",
    effect: "Outstanding principal reduces this asset's equity; interest counts toward cost of ownership.",
  },
  operating: {
    label: "Operating cost",
    short: "Operating",
    effect: "Counts toward cash flow and cost of ownership. Does not reduce equity.",
  },
  income: {
    label: "Income stream",
    short: "Income",
    effect: "Adds to this asset's cash flow and profitability.",
  },
};

/** The role a link is STORED with for a kind. */
export function roleForLinkKind(kind: LiabilityLinkKind): string {
  return kind === "operating" ? "operating" : "financing";
}

const OPERATING_ROLES = new Set([
  "operating", "operating_cost", "insurance", "subscription", "maintenance", "service",
  "service_plan", "registration", "warranty", "membership", "coverage", "expense",
]);
// Only the word this module writes is an explicit financing choice. The older
// roles ("collateral", "financed", "secured_by") were what the pickers and chat
// offered when no operating option existed — production holds insurance linked
// "secured_by" (2026-12-02) — so they are read from the liability itself.
const FINANCING_ROLES = new Set(["financing"]);

/** Words that name a recurring cost of owning something, not a debt. */
const OPERATING_WORDS =
  /\b(insur\w*|polic(?:y|ies)|premium|coverage|subscription|membership|maintenance|service plan|servicing|warranty|extended warranty|registration|license|licence|tags?\b|renewal|storage|parking|garage rental|hoa|dues|utilit\w*|electric\w*|water|gas bill|internet|cleaning|lawn|pest|roadside|monitoring|alarm|protection plan)\b/i;
/** Words that name a debt against or financing something. */
const FINANCING_WORDS =
  /\b(loan|mortgage|heloc|home equity|lien|financ\w*|note payable|line of credit|credit line|balloon|refinanc\w*|principal|apr|owe|owed|borrow\w*|secured)\b/i;

/**
 * Which relationship a liability has to an asset, from what the liability IS
 * and the words used about it. A recurring bill (insurance, a subscription, a
 * plan) is operating; a debt that carries a balance is financing. Words win
 * over a missing type ("Motorcycle insurance" with no subtype is operating;
 * "Motorcycle loan" financing).
 */
export function inferLiabilityLinkKind(liability: {
  name?: string | null;
  type?: string | null;
  type_key?: string | null;
  typeKey?: string | null;
  fields?: Record<string, any> | null;
} | null | undefined, words?: string | null): LiabilityLinkKind {
  const text = `${words || ""} ${liability?.name || ""} ${liability?.fields?.category || ""}`.trim();
  const typeKey = liabilityTypeKeyOf(liability as any);
  const family = typeKey ? liabilityFamily(typeKey) : null;
  if (family === "amortizing" || family === "revolving") return "financing";
  if (family === "recurring") {
    // A bill typed as recurring that the words call a loan ("loan payment"
    // filed as a bill) is still the debt's payment.
    return FINANCING_WORDS.test(text) && !OPERATING_WORDS.test(text) ? "financing" : "operating";
  }
  if (OPERATING_WORDS.test(text)) return "operating";
  if (FINANCING_WORDS.test(text)) return "financing";
  if (String(liability?.type || "").toLowerCase() === "subscription") return "operating";
  // A plain liability with a balance is a debt; with only an amount and a
  // cadence, a recurring cost.
  const f = liability?.fields || {};
  if (resolveLiabilityBalance(f) > 0) return "financing";
  if (Number(f.amount) > 0 && f.frequency && !/once|one.?time/i.test(String(f.frequency))) return "operating";
  return "financing";
}

/**
 * The relationship a stored link has. An explicit "financing" / "operating"
 * role is the person's (or chat's) choice and stands. A legacy or empty role
 * ("collateral", the old default) is read from the liability itself.
 */
export function relationshipKindForLink(
  link: { role?: string | null } | null | undefined,
  liability?: Parameters<typeof inferLiabilityLinkKind>[0],
): LiabilityLinkKind {
  const role = String(link?.role || "").toLowerCase().trim();
  if (OPERATING_ROLES.has(role)) return "operating";
  if (FINANCING_ROLES.has(role)) return "financing";
  return inferLiabilityLinkKind(liability);
}

/** True when the link's role was set explicitly (not inferred from a legacy row). */
export function linkKindIsExplicit(link: { role?: string | null } | null | undefined): boolean {
  const role = String(link?.role || "").toLowerCase().trim();
  return OPERATING_ROLES.has(role) || FINANCING_ROLES.has(role);
}

/**
 * The relationship a person's words ask for, if they name one: "it's financing",
 * "treat it as an operating cost", "that's insurance, not a loan". Null when the
 * words do not say.
 */
export function linkKindFromWords(text: string | null | undefined): LiabilityLinkKind | null {
  const t = String(text || "").toLowerCase();
  if (!t.trim()) return null;
  if (/\boperating\b|\brecurring cost\b|\bnot (?:a )?(?:debt|loan|financing)\b|\bdoesn'?t reduce (?:my )?equity\b/.test(t)) return "operating";
  if (/\bfinancing\b|\bfinanced\b|\bsecured (?:by|against)\b|\breduces? (?:my |the )?equity\b|\bcollateral\b/.test(t)) return "financing";
  return null;
}

const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

/** What one liability costs a month, by its kind. */
export interface LinkedLiabilityFigures {
  /** Outstanding principal (financing only; 0 for an operating cost). */
  balance: number;
  /** The scheduled payment a month (a debt's payment, a bill's amount per month). */
  monthlyPayment: number;
  /** This month's interest at today's balance (financing only). */
  monthlyInterest: number;
  /** monthlyPayment − monthlyInterest, never below 0 (financing only). */
  monthlyPrincipal: number;
}

/**
 * The money one linked liability carries, read from its own record. A bill's
 * `monthlyAmount` is its per-occurrence amount (storage writes both), so a
 * bill is always converted by its frequency; a debt's payment is monthly.
 */
export function linkedLiabilityFigures(
  liability: { type?: string | null; type_key?: string | null; typeKey?: string | null; fields?: Record<string, any> | null } | null | undefined,
  kind: LiabilityLinkKind,
): LinkedLiabilityFigures {
  const f: Record<string, any> = liability?.fields || {};
  const num = (v: unknown) => {
    const n = typeof v === "number" ? v : parseFloat(String(v ?? "").replace(/[$,\s]/g, ""));
    return Number.isFinite(n) && n > 0 ? n : 0;
  };
  const typeKey = liabilityTypeKeyOf(liability as any);
  const isBill = (typeKey ? liabilityFamily(typeKey) === "recurring" : false)
    || String(liability?.type || "").toLowerCase() === "subscription"
    || (!num(f.monthlyPayment) && !num(f.minimumPayment) && num(f.amount) > 0 && !!f.frequency);
  const freq = f.frequency || f.billingFrequency || f.paymentFrequency || "monthly";
  const payment = isBill
    ? monthlyEquivalent(num(f.amount) || num(f.monthlyAmount), freq)
    : num(f.monthlyPayment) || num(f.monthly_payment) || num(f.minimumPayment)
      || (num(f.amount) && f.frequency ? monthlyEquivalent(num(f.amount), freq) : 0);
  if (kind === "operating") {
    return { balance: 0, monthlyPayment: round2(payment), monthlyInterest: 0, monthlyPrincipal: 0 };
  }
  const balance = resolveLiabilityBalance(f);
  const rate = readAnnualRate(f);
  const interest = balance > 0 && rate > 0 ? balance * (rate / 12) : 0;
  const monthlyInterest = payment > 0 ? Math.min(interest, payment) : interest;
  return {
    balance: round2(balance),
    monthlyPayment: round2(payment),
    monthlyInterest: round2(monthlyInterest),
    monthlyPrincipal: round2(Math.max(0, payment - monthlyInterest)),
  };
}

/** One liability as it stands against one asset. */
export interface AssetLinkedLiability {
  linkId: string | null;
  liabilityId: string;
  name: string;
  kind: LiabilityLinkKind;
  /** True when the kind was stored explicitly; false when read from the liability. */
  explicit: boolean;
  /** This asset's share of the liability (0..1), from the link's allocation. */
  share: number;
  /** The asset's share of the liability's figures. */
  balance: number;
  monthlyPayment: number;
  monthlyInterest: number;
  monthlyPrincipal: number;
}

export interface AssetPosition {
  /** Today's market value (the caller's canonical reader); null when unknown. */
  marketValue: number | null;
  /** Outstanding financing principal against the asset. */
  financingDebt: number;
  /** marketValue − financingDebt; null without a market value. Operating costs never enter it. */
  netEquity: number | null;
  /** Scheduled financing payments a month (principal + interest). */
  financingMonthlyPayment: number;
  /** This month's interest on the financing (a cost of ownership). */
  financingMonthlyInterest: number;
  /** Principal repaid a month (pays the debt down; not a cost). */
  financingMonthlyPrincipal: number;
  /** Recurring operating costs a month (insurance, plans, registration…). */
  operatingMonthly: number;
  /** Income the asset is expected to make a month. */
  incomeMonthly: number;
  /** incomeMonthly − operatingMonthly − financingMonthlyPayment: money in and out. */
  monthlyCashFlow: number;
  /** operatingMonthly + financingMonthlyInterest: what owning it costs a month (principal excluded). */
  monthlyCostOfOwnership: number;
  liabilities: AssetLinkedLiability[];
}

/**
 * THE computation of an asset's position from its links. Financing principal
 * is subtracted from value; operating costs and interest are costs; principal
 * repayment is neither a cost nor income (it moves money from cash to equity).
 * A liability linked to several assets is split by each link's allocation, so
 * it is never counted in full on each.
 */
export function computeAssetPosition(input: {
  marketValue: number | null;
  links: ReadonlyArray<{
    id?: string | null;
    liabilityProfileId: string;
    role?: string | null;
    ownershipPercentage?: number | string | null;
    allocationAmount?: number | string | null;
  }>;
  liabilitiesById: ReadonlyMap<string, { id: string; name?: string | null; type?: string | null; type_key?: string | null; typeKey?: string | null; fields?: Record<string, any> | null; deletedAt?: string | null }>;
  incomeMonthly?: number | null;
}): AssetPosition {
  const seen = new Set<string>();
  const liabilities: AssetLinkedLiability[] = [];
  for (const link of input.links || []) {
    const l = input.liabilitiesById.get(link.liabilityProfileId);
    if (!l || l.deletedAt || seen.has(l.id)) continue;
    seen.add(l.id);
    const kind = relationshipKindForLink(link, l);
    const full = linkedLiabilityFigures(l, kind);
    const pctRaw = Number(link.ownershipPercentage);
    let share = Number.isFinite(pctRaw) && pctRaw >= 0 ? Math.min(100, pctRaw) / 100 : 1;
    const alloc = Number(link.allocationAmount);
    let balance = full.balance * share;
    if (kind === "financing" && Number.isFinite(alloc) && alloc > 0 && full.balance > 0) {
      balance = Math.min(alloc, full.balance);
      share = balance / full.balance;
    }
    liabilities.push({
      linkId: link.id ?? null,
      liabilityId: l.id,
      name: String(l.name || "Liability"),
      kind,
      explicit: linkKindIsExplicit(link),
      share: round2(share * 10000) / 10000,
      balance: round2(balance),
      monthlyPayment: round2(full.monthlyPayment * share),
      monthlyInterest: round2(full.monthlyInterest * share),
      monthlyPrincipal: round2(full.monthlyPrincipal * share),
    });
  }
  const fin = liabilities.filter((x) => x.kind === "financing");
  const op = liabilities.filter((x) => x.kind === "operating");
  const sum = (xs: AssetLinkedLiability[], k: keyof AssetLinkedLiability) => round2(xs.reduce((s, x) => s + (x[k] as number), 0));
  const financingDebt = sum(fin, "balance");
  const financingMonthlyPayment = sum(fin, "monthlyPayment");
  const financingMonthlyInterest = sum(fin, "monthlyInterest");
  const financingMonthlyPrincipal = sum(fin, "monthlyPrincipal");
  const operatingMonthly = sum(op, "monthlyPayment");
  const incomeMonthly = round2(Number(input.incomeMonthly) > 0 ? Number(input.incomeMonthly) : 0);
  const marketValue = input.marketValue != null && Number.isFinite(input.marketValue) ? round2(input.marketValue) : null;
  return {
    marketValue,
    financingDebt,
    netEquity: marketValue != null ? round2(marketValue - financingDebt) : null,
    financingMonthlyPayment,
    financingMonthlyInterest,
    financingMonthlyPrincipal,
    operatingMonthly,
    incomeMonthly,
    monthlyCashFlow: round2(incomeMonthly - operatingMonthly - financingMonthlyPayment),
    monthlyCostOfOwnership: round2(operatingMonthly + financingMonthlyInterest),
    liabilities,
  };
}

/** Add positions (an asset and what is nested under it), each counted once. */
export function addAssetPositions(positions: ReadonlyArray<AssetPosition>): AssetPosition {
  const out: AssetPosition = {
    marketValue: null, financingDebt: 0, netEquity: null, financingMonthlyPayment: 0, financingMonthlyInterest: 0,
    financingMonthlyPrincipal: 0, operatingMonthly: 0, incomeMonthly: 0, monthlyCashFlow: 0, monthlyCostOfOwnership: 0,
    liabilities: [],
  };
  const seen = new Set<string>();
  for (const p of positions) {
    if (p.marketValue != null) out.marketValue = (out.marketValue ?? 0) + p.marketValue;
    for (const l of p.liabilities) {
      // One liability linked to a parent and its child is still split by its
      // links' shares; the same link is never added twice.
      const key = `${l.liabilityId}:${l.linkId ?? ""}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.liabilities.push(l);
    }
    out.incomeMonthly += p.incomeMonthly;
  }
  const fin = out.liabilities.filter((x) => x.kind === "financing");
  const op = out.liabilities.filter((x) => x.kind === "operating");
  const s = (xs: AssetLinkedLiability[], k: keyof AssetLinkedLiability) => round2(xs.reduce((a, x) => a + (x[k] as number), 0));
  out.financingDebt = s(fin, "balance");
  out.financingMonthlyPayment = s(fin, "monthlyPayment");
  out.financingMonthlyInterest = s(fin, "monthlyInterest");
  out.financingMonthlyPrincipal = s(fin, "monthlyPrincipal");
  out.operatingMonthly = s(op, "monthlyPayment");
  out.incomeMonthly = round2(out.incomeMonthly);
  out.marketValue = out.marketValue != null ? round2(out.marketValue) : null;
  out.netEquity = out.marketValue != null ? round2(out.marketValue - out.financingDebt) : null;
  out.monthlyCashFlow = round2(out.incomeMonthly - out.operatingMonthly - out.financingMonthlyPayment);
  out.monthlyCostOfOwnership = round2(out.operatingMonthly + out.financingMonthlyInterest);
  return out;
}

/**
 * Recorded money a linked liability moved belongs to the asset's history: a
 * payment's expense (A4: an operating bill's whole payment; a debt's interest
 * and fees only, never principal) names the liability, or carries its
 * payment's `payment:<id>` / `payment-cost:<id>` tag. Such an expense is
 * attributed to the asset too; one that already names the asset is left as it
 * is, so nothing is counted twice.
 */
export function expensesWithLinkedLiabilities<E extends { id?: string; linkedProfiles?: string[] | null; tags?: string[] | null }>(
  expenses: ReadonlyArray<E>,
  liabilityToAssets: ReadonlyMap<string, ReadonlyArray<string>>,
  paymentToLiability: ReadonlyMap<string, string> = new Map(),
): E[] {
  if (!liabilityToAssets.size) return expenses.slice();
  return expenses.map((e) => {
    const lp = Array.isArray(e.linkedProfiles) ? e.linkedProfiles : [];
    const liabIds = new Set<string>(lp);
    for (const t of Array.isArray(e.tags) ? e.tags : []) {
      const m = /^payment(?:-cost)?:(.+)$/.exec(String(t));
      const lid = m ? paymentToLiability.get(m[1].trim()) : undefined;
      if (lid) liabIds.add(lid);
    }
    const add: string[] = [];
    for (const id of liabIds) {
      for (const a of liabilityToAssets.get(id) || []) if (!lp.includes(a) && !add.includes(a)) add.push(a);
    }
    return add.length ? { ...e, linkedProfiles: [...lp, ...add] } : e;
  });
}
