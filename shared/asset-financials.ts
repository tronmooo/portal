// An asset's financial profile (owner, 2026-12-01: "asset financial profiles
// … gross revenue, net cash flow, ROI, total cost of ownership, historical
// performance, projected profitability"; "Which assets are costing me more
// than they're making?").
//
// Pure: the server reads the records once (server/asset-financials.ts) and
// every screen and chat answer reads this one computation (Rule 1).
//
//  - Revenue is RECEIVED money from the payments ledger (shared/income-ledger,
//    IS6) of each income linked to the asset (`income-link:<id>`), times the
//    asset's share of that income (`incomeLinkShares`: stated, else an even
//    split). An income linked to several assets is therefore counted once
//    across them, never in full on each.
//  - Costs are the expenses linked to the asset, each belonging to the DEEPEST
//    linked asset (`attributeAssetExpenses`, LC3), so a nested asset's cost is
//    never also its parent's own. Loan interest is a cost; principal never is
//    an expense to begin with (A4).
//  - Nested assets roll up: `total` = the asset's own figures plus every
//    descendant's own figures, each counted once.
//  - Value change is today's value against the purchase price. Future income
//    never enters a value (net worth is untouched by this module).
import { attributeAssetExpenses } from "./asset-lifecycle";
import { incomeLedgerForMonth, paycheckBelongsTo, type LedgerIncome, type LedgerPaycheck } from "./income-ledger";
import { buildIncomeSourceView } from "./income-sources";
import { incomeLinkShares } from "./income-status";
import { addAssetPositions, computeAssetPosition, expensesWithLinkedLiabilities, type AssetPosition } from "./asset-relationships";

export interface FinancialsAssetInput {
  id: string;
  name: string;
  parentProfileId?: string | null;
  /** Today's value (the caller's canonical reader); null when unknown. */
  currentValue: number | null;
  purchasePrice: number | null;
  purchaseDate?: string | null;
}

export interface AssetCostEntry {
  id: string;
  date: string | null;
  amount: number;
  description: string;
  category: string;
  /** Set when the expense reached the asset through a linked liability. */
  viaLiabilityId: string | null;
  viaLiabilityName: string | null;
}

export const MAX_COST_ENTRIES = 200;

export interface MonthFigure { month: string; revenue: number; costs: number; net: number }

export interface AssetFinancialFigures {
  revenueYear: number;
  revenueAllTime: number;
  costsYear: number;
  costsAllTime: number;
  netYear: number;
  netAllTime: number;
  /** Income expected in a month now (active sources × share). */
  expectedMonthlyIncome: number;
  /** Average monthly cost over the last 12 months. */
  averageMonthlyCost: number;
  /** The last 12 months, oldest first (this month included). */
  months: MonthFigure[];
  /** Next 12 months: expected income − the last year's average cost. */
  projectedNext12: number;
}

export interface AssetIncomeLink { incomeId: string; name: string; share: number; expectedMonthly: number; receivedYear: number; status: string }

export interface AssetFinancials {
  id: string;
  name: string;
  parentProfileId: string | null;
  childIds: string[];
  currentValue: number | null;
  purchasePrice: number | null;
  /** currentValue − purchasePrice, when both are known. */
  valueChange: number | null;
  /** The asset alone. */
  own: AssetFinancialFigures;
  /** The asset and everything nested under it, each counted once. */
  total: AssetFinancialFigures;
  totalValue: number | null;
  totalPurchase: number | null;
  /** totalValue − totalPurchase (the asset and what is nested under it). */
  totalValueChange: number | null;
  /** (net cash flow all time + value change) ÷ purchase price, as a percent. */
  roiPct: number | null;
  /** Purchase price + every cost − today's value (what owning it has cost). */
  totalCostOfOwnership: number | null;
  incomes: AssetIncomeLink[];
  /** The asset alone against its linked liabilities and income
   *  (shared/asset-relationships): market value, financing debt, net equity,
   *  operating costs, monthly cash flow and monthly cost of ownership.
   *  Operating costs never reduce equity. */
  position: AssetPosition;
  /** The same for the asset and everything nested under it. */
  totalPosition: AssetPosition;
  /** The recorded costs counted as this asset's own (newest first, at most
   *  `MAX_COST_ENTRIES`): its expenses, plus what a linked liability's payments
   *  recorded (`viaLiabilityId` — an operating bill's payment, a loan's
   *  interest and fees; never principal, A4). The asset's Bills & expenses
   *  list shows these, so it agrees with `own.costs*`. */
  costEntries: AssetCostEntry[];
  /** "earning": made more than it cost this year; "costing": the reverse;
   *  "no-activity": nothing either way. */
  verdict: "earning" | "costing" | "no-activity";
}

const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
const addMonths = (ym: string, n: number) => {
  const [y, m] = ym.split("-").map(Number);
  const d = new Date(Date.UTC(y, m - 1 + n, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
};

function emptyFigures(months: string[]): AssetFinancialFigures {
  return {
    revenueYear: 0, revenueAllTime: 0, costsYear: 0, costsAllTime: 0, netYear: 0, netAllTime: 0,
    expectedMonthlyIncome: 0, averageMonthlyCost: 0,
    months: months.map((month) => ({ month, revenue: 0, costs: 0, net: 0 })),
    projectedNext12: 0,
  };
}

function finish(f: AssetFinancialFigures): AssetFinancialFigures {
  const months = f.months.map((m) => ({ month: m.month, revenue: round2(m.revenue), costs: round2(m.costs), net: round2(m.revenue - m.costs) }));
  const costs12 = months.reduce((s, m) => s + m.costs, 0);
  const averageMonthlyCost = round2(costs12 / 12);
  return {
    revenueYear: round2(f.revenueYear),
    revenueAllTime: round2(f.revenueAllTime),
    costsYear: round2(f.costsYear),
    costsAllTime: round2(f.costsAllTime),
    netYear: round2(f.revenueYear - f.costsYear),
    netAllTime: round2(f.revenueAllTime - f.costsAllTime),
    expectedMonthlyIncome: round2(f.expectedMonthlyIncome),
    averageMonthlyCost,
    months,
    projectedNext12: round2(f.expectedMonthlyIncome * 12 - averageMonthlyCost * 12),
  };
}

function addInto(into: AssetFinancialFigures, from: AssetFinancialFigures) {
  into.revenueYear += from.revenueYear;
  into.revenueAllTime += from.revenueAllTime;
  into.costsYear += from.costsYear;
  into.costsAllTime += from.costsAllTime;
  into.expectedMonthlyIncome += from.expectedMonthlyIncome;
  from.months.forEach((m, i) => { into.months[i].revenue += m.revenue; into.months[i].costs += m.costs; });
}

export function computeAssetFinancials(input: {
  assets: ReadonlyArray<FinancialsAssetInput>;
  incomes: ReadonlyArray<LedgerIncome & { id?: string | null; description?: string | null }>;
  paychecks: ReadonlyArray<LedgerPaycheck>;
  expenses: ReadonlyArray<{ id?: string; amount?: number | string | null; linkedProfiles?: string[] | null; date?: string | null; description?: string | null; category?: string | null; tags?: string[] | null }>;
  /** liability ↔ asset links (`liability_asset_links`), each with its role. */
  liabilityLinks?: ReadonlyArray<{ id?: string | null; liabilityProfileId: string; assetProfileId: string; role?: string | null; ownershipPercentage?: number | string | null; allocationAmount?: number | string | null }>;
  /** The liability records those links name. */
  liabilities?: ReadonlyArray<{ id: string; name?: string | null; type?: string | null; type_key?: string | null; fields?: Record<string, any> | null; deletedAt?: string | null }>;
  /** payment id → liability id, so a payment's expense finds its liability. */
  paymentToLiability?: ReadonlyMap<string, string>;
  today: string;
}): Map<string, AssetFinancials> {
  const { assets, today } = input;
  const liabilitiesById = new Map((input.liabilities || []).map((l) => [l.id, l]));
  const linksByAsset = new Map<string, NonNullable<typeof input.liabilityLinks>[number][]>();
  const liabilityToAssets = new Map<string, string[]>();
  for (const l of input.liabilityLinks || []) {
    if (!liabilitiesById.has(l.liabilityProfileId)) continue;
    linksByAsset.set(l.assetProfileId, [...(linksByAsset.get(l.assetProfileId) || []), l]);
    // A financing debt's recorded cost is its interest and fees (A4); an
    // operating bill's is its whole payment. Both are the asset's costs.
    liabilityToAssets.set(l.liabilityProfileId, [...(liabilityToAssets.get(l.liabilityProfileId) || []), l.assetProfileId]);
  }
  const year = today.slice(0, 4);
  const thisYm = today.slice(0, 7);
  const months = Array.from({ length: 12 }, (_, i) => addMonths(thisYm, i - 11));
  const monthIdx = new Map(months.map((m, i) => [m, i]));
  const ids = new Set(assets.map((a) => a.id));

  const own = new Map<string, AssetFinancialFigures>(assets.map((a) => [a.id, emptyFigures(months)]));
  const incomeLinks = new Map<string, AssetIncomeLink[]>(assets.map((a) => [a.id, []]));

  // ── Income, by share ──
  for (const inc of input.incomes || []) {
    if (!inc?.id) continue;
    const shares = incomeLinkShares(inc);
    const mine = Array.from(shares.entries()).filter(([id, share]) => ids.has(id) && share > 0);
    if (!mine.length) continue;
    const pcs = (input.paychecks || []).filter((p) => paycheckBelongsTo(p, inc));
    const view = buildIncomeSourceView(inc as any, pcs as any, today);
    // Received money by the month it arrived, over the last 12 months.
    const byMonth = new Array(12).fill(0);
    for (const ym of months) {
      for (const r of incomeLedgerForMonth([inc], pcs, ym, today)) {
        if (r.sourceId !== inc.id && r.kind !== "unscheduled") continue;
        if (r.status !== "received" && r.status !== "partial") continue;
        const got = (r.receivedDay ?? r.day ?? "").slice(0, 7);
        const i = monthIdx.get(got);
        if (i != null && got === ym) byMonth[i] += r.actual ?? 0;
      }
    }
    for (const [id, share] of mine) {
      const f = own.get(id)!;
      f.revenueYear += view.received.year * share;
      f.revenueAllTime += view.received.allTime * share;
      f.expectedMonthlyIncome += (view.monthly || 0) * share;
      byMonth.forEach((v, i) => { f.months[i].revenue += v * share; });
      incomeLinks.get(id)!.push({
        incomeId: String(inc.id), name: String(inc.description || "Income"), share: round2(share),
        expectedMonthly: round2((view.monthly || 0) * share), receivedYear: round2(view.received.year * share), status: view.status,
      });
    }
  }

  // ── Costs: each expense to its deepest linked asset (LC3) ──
  const expensesForAssets = expensesWithLinkedLiabilities(input.expenses as any[], liabilityToAssets, input.paymentToLiability);
  const attributed = attributeAssetExpenses(expensesForAssets as any[], assets.map((a) => ({ id: a.id, parentProfileId: a.parentProfileId ?? null })));
  // Which liability brought an expense to an asset it does not itself name.
  const original = new Map<string, any>((input.expenses || []).filter((e) => e?.id).map((e) => [String(e.id), e]));
  const viaLiability = (expenseId: string, assetId: string): string | null => {
    const e = original.get(expenseId);
    if (!e || (e.linkedProfiles || []).includes(assetId)) return null;
    for (const lid of e.linkedProfiles || []) if ((liabilityToAssets.get(lid) || []).includes(assetId)) return lid;
    for (const t of e.tags || []) {
      const m = /^payment(?:-cost)?:(.+)$/.exec(String(t));
      const lid = m ? input.paymentToLiability?.get(m[1].trim()) : undefined;
      if (lid && (liabilityToAssets.get(lid) || []).includes(assetId)) return lid;
    }
    return null;
  };
  const costEntries = new Map<string, AssetCostEntry[]>();
  for (const [id, list] of attributed) {
    const f = own.get(id);
    if (!f) continue;
    const rows: AssetCostEntry[] = [];
    for (const e of list) {
      const lid = viaLiability(String(e.id), id);
      rows.push({
        id: String(e.id), date: e.date ? String(e.date).slice(0, 10) : null, amount: round2(e.share),
        description: e.description, category: e.category,
        viaLiabilityId: lid, viaLiabilityName: lid ? String(liabilitiesById.get(lid)?.name || "Liability") : null,
      });
    }
    rows.sort((a, b) => String(b.date || "").localeCompare(String(a.date || "")));
    costEntries.set(id, rows.slice(0, MAX_COST_ENTRIES));
    for (const e of list) {
      const d = (e.date || "").slice(0, 10);
      f.costsAllTime += e.share;
      if (d.startsWith(year)) f.costsYear += e.share;
      const i = monthIdx.get(d.slice(0, 7));
      if (i != null) f.months[i].costs += e.share;
    }
  }

  // ── Nesting ──
  const children = new Map<string, string[]>();
  for (const a of assets) {
    const p = a.parentProfileId;
    if (p && ids.has(p) && p !== a.id) children.set(p, [...(children.get(p) || []), a.id]);
  }
  const descendants = (id: string): string[] => {
    const out: string[] = [];
    const seen = new Set([id]);
    const queue = [...(children.get(id) || [])];
    while (queue.length) {
      const c = queue.shift()!;
      if (seen.has(c)) continue;
      seen.add(c);
      out.push(c);
      queue.push(...(children.get(c) || []));
    }
    return out;
  };

  const byId = new Map(assets.map((a) => [a.id, a]));
  const positionOf = new Map<string, AssetPosition>(assets.map((a) => [a.id, computeAssetPosition({
    marketValue: a.currentValue,
    links: linksByAsset.get(a.id) || [],
    liabilitiesById,
    incomeMonthly: finish(own.get(a.id)!).expectedMonthlyIncome,
  })]));
  const out = new Map<string, AssetFinancials>();
  for (const a of assets) {
    const ownFig = finish(own.get(a.id)!);
    const totalRaw = emptyFigures(months);
    addInto(totalRaw, own.get(a.id)!);
    const desc = descendants(a.id);
    let totalValue: number | null = a.currentValue;
    let totalPurchase: number | null = a.purchasePrice;
    for (const d of desc) {
      addInto(totalRaw, own.get(d)!);
      const da = byId.get(d)!;
      if (da.currentValue != null) totalValue = (totalValue ?? 0) + da.currentValue;
      if (da.purchasePrice != null) totalPurchase = (totalPurchase ?? 0) + da.purchasePrice;
    }
    const total = finish(totalRaw);
    const valueChange = totalValue != null && totalPurchase != null ? round2(totalValue - totalPurchase) : null;
    const roiPct = totalPurchase && totalPurchase > 0
      ? round2(((total.netAllTime + (valueChange ?? 0)) / totalPurchase) * 100)
      : null;
    const tco = totalPurchase != null || total.costsAllTime > 0
      ? round2((totalPurchase ?? 0) + total.costsAllTime - (totalValue ?? 0))
      : null;
    const verdict: AssetFinancials["verdict"] = total.revenueYear === 0 && total.costsYear === 0
      ? "no-activity"
      : total.netYear >= 0 ? "earning" : "costing";
    out.set(a.id, {
      id: a.id,
      name: a.name,
      parentProfileId: a.parentProfileId ?? null,
      childIds: children.get(a.id) || [],
      currentValue: a.currentValue,
      purchasePrice: a.purchasePrice,
      valueChange: a.currentValue != null && a.purchasePrice != null ? round2(a.currentValue - a.purchasePrice) : null,
      own: ownFig,
      total,
      totalValue: totalValue != null ? round2(totalValue) : null,
      totalPurchase: totalPurchase != null ? round2(totalPurchase) : null,
      totalValueChange: valueChange,
      roiPct,
      totalCostOfOwnership: tco,
      incomes: incomeLinks.get(a.id) || [],
      position: positionOf.get(a.id)!,
      costEntries: costEntries.get(a.id) || [],
      totalPosition: desc.length ? addAssetPositions([positionOf.get(a.id)!, ...desc.map((d) => positionOf.get(d)!)]) : positionOf.get(a.id)!,
      verdict,
    });
  }
  return out;
}
