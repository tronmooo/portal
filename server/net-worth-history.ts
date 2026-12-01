// ── Net worth over time: the server half ─────────────────────────────────────
// Builds the items shared/net-worth-history.ts reasons about from the SAME
// share-aware balance sheet the dashboard's finance snapshot draws
// (`balanceSheetLines`: getDashboardEnhanced's assetBreakdown /
// liabilityBreakdown are these lines with share > 0), plus the records that
// say how each line got where it is: valuation histories, the payment ledger
// and the ownership history. Invariant (tests/net-worth-history-route.test.ts):
// netWorthAt(items, today) === the live net worth for the same scope.
//
// Every read here throws on a failed query (Rule 7): a history drawn without
// the payment ledger would call every payment "the balance was always this".

import { resolveAssetValue, resolveLiabilityValue, isAssetProfile, isNetWorthLiabilityProfile } from "../shared/asset-value";
import { shareForParties, type OwnershipLink } from "../shared/ownership-model";
import { isAccountProfile, balanceHistory } from "../shared/finance-accounts";
import { billsServicingDebt } from "../shared/liability-types";
import { acquisitionDateOf } from "../shared/net-worth-change";
import { flattenFieldGroups, PURCHASE_PRICE_KEYS } from "../shared/valuation/context";
import { parseMoney } from "../shared/asset-value";
import { getUserToday, DEFAULT_TIMEZONE } from "../shared/timezone";
import { isTestEntity } from "../shared/test-data";
import { buildNetWorthHistory, rangeChanges, type NetWorthItem, type NetWorthHistoryPayload, type NetWorthChanges, type NetWorthChangeResult, type NetWorthChangeError } from "../shared/net-worth-history";

/**
 * A calendar day in `tz` for a date or instant — one formatter per zone and a
 * memo per input: a fresh toLocaleDateString per valuation point cost ~1 s on
 * 200 assets × 120 valuations (verifier, 2026-12-01).
 */
const DAY_FORMATTERS = new Map<string, Intl.DateTimeFormat>();
function dayIn(tz: string, memo: Map<string, string | null>, value: unknown): string | null {
  if (value == null || value === "") return null;
  const raw = String(value);
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw;
  const hit = memo.get(raw);
  if (hit !== undefined) return hit;
  const t = Date.parse(raw);
  let out: string | null = null;
  if (Number.isFinite(t)) {
    let f = DAY_FORMATTERS.get(tz);
    if (!f) {
      try { f = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }); }
      catch { f = new Intl.DateTimeFormat("en-CA", { timeZone: DEFAULT_TIMEZONE, year: "numeric", month: "2-digit", day: "2-digit" }); }
      DAY_FORMATTERS.set(tz, f);
    }
    out = f.format(new Date(t));
  }
  memo.set(raw, out);
  return out;
}


export interface BalanceSheetLine {
  id: string;
  name: string;
  type: string;
  grossValue: number;
  share: number;
  value: number;
  profile: any;
}

type LinkRow = { id?: string; partyProfileId?: string | null; ownershipPercentage?: number | string | null; role?: string | null };

function indexLinks(rows: ReadonlyArray<any> | null | undefined, itemKey: "assetProfileId" | "liabilityProfileId"): Map<string, Array<LinkRow & { partyProfileId: string }>> {
  const out = new Map<string, Array<LinkRow & { partyProfileId: string }>>();
  for (const l of rows || []) {
    const item = l?.[itemKey]; const party = l?.partyProfileId;
    if (!item || !party) continue;
    const list = out.get(item) || [];
    list.push({ id: l.id, partyProfileId: party, ownershipPercentage: l.ownershipPercentage, role: l.role });
    out.set(item, list);
  }
  return out;
}

const toOwnership = (links: ReadonlyArray<LinkRow & { partyProfileId: string }>): OwnershipLink[] =>
  links.map((l) => ({ partyProfileId: l.partyProfileId, ownershipPercentage: Number(l.ownershipPercentage ?? 100), role: l.role as any }));

/** The scope's share (0–100) of one item, given its owner links. */
export function scopeShare(fpIds: readonly string[] | undefined, itemId: string, links: OwnershipLink[] | undefined, selfId: string | null | undefined): number {
  if (!fpIds || fpIds.length === 0) return 100;
  if (fpIds.includes(itemId)) return 100;
  return shareForParties([...fpIds], links || null, selfId ?? null);
}

/** Which rows a balance sheet counts: test-patterned rows only on request. */
export interface BalanceSheetOptions {
  /**
   * `?includeTestData=1` — the client's "show test data" preference. Without
   * it a test-patterned holding (shared/test-data: "SMOKE House", "QA_TEST…")
   * is in NO figure: not today's totals, not the breakdown, not the history,
   * not a change. (2026-12-01: the hub tile counted the smoke account's
   * $175,000 while the popup, which hid those rows, read $0 over a graph at
   * $175k.) One switch, applied here, so every surface agrees.
   */
  includeTestData?: boolean;
}

/**
 * The balance sheet for a scope: every asset and net-worth debt with a value,
 * its gross figure and the scope's share. Lines with share 0 are included
 * (they may have been someone's earlier); the finance snapshot keeps share > 0.
 * Test-patterned holdings are left out unless `opts.includeTestData`.
 */
export function balanceSheetLines(
  profiles: ReadonlyArray<any>,
  assetLinks: ReadonlyArray<any> | null | undefined,
  liabilityLinks: ReadonlyArray<any> | null | undefined,
  fpIds: readonly string[] | undefined,
  opts: BalanceSheetOptions = {},
): { assets: BalanceSheetLine[]; liabilities: BalanceSheetLine[]; selfId: string | null; assetLinksBy: ReturnType<typeof indexLinks>; liabLinksBy: ReturnType<typeof indexLinks> } {
  const selfId = (profiles || []).find((p: any) => p?.type === "self")?.id ?? null;
  const assetLinksBy = indexLinks(assetLinks, "assetProfileId");
  const liabLinksBy = indexLinks(liabilityLinks, "liabilityProfileId");
  const assets: BalanceSheetLine[] = [];
  const liabilities: BalanceSheetLine[] = [];
  for (const p of profiles || []) {
    if (!opts.includeTestData && isTestEntity(p)) continue;
    if (isAssetProfile(p)) {
      // I7: the PROFILE, never bare fields — the loan rule needs its type.
      const gross = resolveAssetValue(p);
      if (gross > 0) {
        const share = scopeShare(fpIds, p.id, toOwnership(assetLinksBy.get(p.id) || []), selfId);
        assets.push({ id: p.id, name: p.name, type: p.type, grossValue: gross, share, value: gross * share / 100, profile: p });
      }
    }
    if (isNetWorthLiabilityProfile(p)) {
      const gross = resolveLiabilityValue(p);
      if (gross > 0) {
        const share = scopeShare(fpIds, p.id, toOwnership(liabLinksBy.get(p.id) || []), selfId);
        liabilities.push({ id: p.id, name: p.name, type: p.type, grossValue: gross, share, value: gross * share / 100, profile: p });
      }
    }
  }
  return { assets, liabilities, selfId, assetLinksBy, liabLinksBy };
}

export interface NetWorthHistorySources {
  profiles: any[];
  assetLinks: any[];
  liabilityLinks: any[];
  /** profileId → valuation history entries (gross). */
  valuationHistories: Record<string, ReadonlyArray<{ valuedAt: string; value: number | null }>>;
  /** Every liability_payments row of the account. */
  payments: ReadonlyArray<{ liabilityProfileId: string; paymentDate: string; principalPortion?: number | null; paymentType?: string | null; notes?: string | null; remainingBalanceAfter?: number | null }>;
  /** ownership_history rows. */
  ownershipHistory: ReadonlyArray<{ linkKind: string; linkId?: string | null; subjectId?: string | null; counterpartyId?: string | null; action: string; fieldChanged?: string | null; oldValue?: string | null; newValue?: string | null; changedAt: string }>;
  timezone: string;
}

const LOAN_ORIGIN_KEYS = ["originationDate", "origination_date", "loanStartDate", "loan_start_date", "startDate", "start_date", "openedDate", "opened_date", "openDate"];
const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** The day a debt began: an origination / start date, else a month before its first payment. */
function debtOriginOf(fields: any): string | null {
  const flat = flattenFieldGroups(fields || {});
  for (const k of LOAN_ORIGIN_KEYS) {
    const d = String(flat[k] ?? "").slice(0, 10);
    if (DAY.test(d)) return d;
  }
  const closing = acquisitionDateOf(fields);
  if (closing) return closing;
  const first = String(flat.firstPaymentDate ?? flat.first_payment_date ?? "").slice(0, 10);
  if (DAY.test(first)) {
    // The debt existed at least one period before its first payment.
    const [y, m, d] = first.split("-").map(Number);
    const t = new Date(Date.UTC(y, m - 2, Math.min(d, 28)));
    return t.toISOString().slice(0, 10);
  }
  return null;
}

function purchasePriceOf(fields: any): number | null {
  const flat = flattenFieldGroups(fields || {});
  for (const k of PURCHASE_PRICE_KEYS) {
    const n = parseMoney(flat[k]);
    if (n > 0) return n;
  }
  return null;
}

/** What a ledger row did to the debt's balance (it fell by this much). */
function balanceDrop(row: { principalPortion?: number | null; paymentType?: string | null; notes?: string | null }): number {
  const magnitude = Math.abs(Number(row?.principalPortion) || 0);
  if (row?.paymentType === "skipped" || row?.paymentType === "deferred") return 0;
  if (row?.paymentType === "reversal") return -magnitude;
  let written = 0;
  if (row?.paymentType === "payoff") {
    const m = /Settled: \$([\d,]+(?:\.\d+)?) of the balance written off/.exec(String(row?.notes || ""));
    written = m ? Number(m[1].replace(/,/g, "")) || 0 : 0;
  }
  return magnitude + written;
}

/**
 * Today's share and every recorded change, walked back. Changes recorded on
 * the day the item was entered are its initial setup, not an ownership change. ownership_history is written best-effort, so a change
 * it never recorded counts as having always been so.
 */
function shareHistoryOf(
  item: { id: string; createdDay: string | null },
  linkKind: "asset_party" | "liability_party",
  linksNow: ReadonlyArray<LinkRow & { partyProfileId: string }>,
  history: NetWorthHistorySources["ownershipHistory"],
  fpIds: readonly string[] | undefined,
  selfId: string | null,
  day: (v: unknown) => string | null,
): Array<{ at: string; shareBefore: number }> {
  if (!fpIds || fpIds.length === 0 || fpIds.includes(item.id)) return [];
  // Owners set on the day the item was entered are its setup, not a change.
  const setupDay = item.createdDay;
  const entries = history
    .filter((h) => h.linkKind === linkKind && h.subjectId === item.id)
    .map((h) => ({ ...h, day: day(h.changedAt) }))
    .filter((h): h is typeof h & { day: string } => !!h.day && (!setupDay || h.day > setupDay))
    .sort((a, b) => String(b.changedAt).localeCompare(String(a.changedAt)));
  if (entries.length === 0) return [];
  const state = new Map<string, { partyProfileId: string; pct: number }>();
  linksNow.forEach((l, i) => state.set(String(l.id ?? `now-${i}`), { partyProfileId: l.partyProfileId, pct: Number(l.ownershipPercentage ?? 100) }));
  const shareOf = () => scopeShare(fpIds, item.id, Array.from(state.values()).map((s) => ({ partyProfileId: s.partyProfileId, ownershipPercentage: s.pct })), selfId);
  const out: Array<{ at: string; shareBefore: number }> = [];
  for (const e of entries) {
    const key = String(e.linkId ?? "");
    const after = shareOf();
    if (e.action === "update" && e.fieldChanged === "ownership_percentage") {
      const cur = state.get(key);
      const old = Number(e.oldValue);
      if (!cur || !Number.isFinite(old)) continue;
      cur.pct = old;
    } else if (e.action === "create") {
      if (!state.has(key)) continue;
      state.delete(key);
    } else if (e.action === "delete") {
      if (!e.counterpartyId || state.has(key)) continue;
      let pct = 100;
      try { const v = JSON.parse(String(e.oldValue || "{}")); if (Number.isFinite(Number(v?.pct))) pct = Number(v.pct); } catch { /* keep 100 */ }
      state.set(key, { partyProfileId: e.counterpartyId, pct });
    } else continue;
    const before = shareOf();
    if (before !== after) out.push({ at: e.day, shareBefore: before });
  }
  return out;
}

/**
 * Items already built in this request, keyed by the source lists themselves:
 * with the request memo on, the finance snapshot and the history route read
 * the same arrays, so the bootstrap builds the items once.
 */
const ITEMS_CACHE = new WeakMap<object, Array<{ src: NetWorthHistorySources; rows: any[]; key: string; items: NetWorthItem[] }>>();
function sameSources(a: NetWorthHistorySources, b: NetWorthHistorySources): boolean {
  return a.assetLinks === b.assetLinks && a.liabilityLinks === b.liabilityLinks && a.valuationHistories === b.valuationHistories
    && a.payments === b.payments && a.ownershipHistory === b.ownershipHistory && a.timezone === b.timezone;
}

/** The history items for a scope. Exported for tests. */
export function netWorthItemsFrom(src: NetWorthHistorySources, fpIds: readonly string[] | undefined, opts: BalanceSheetOptions = {}): NetWorthItem[] {
  const key = `${(fpIds || []).join(",")}|${opts.includeTestData ? "test" : ""}`;
  // A list changed in place (an in-memory store) is not the list cached: the
  // rows themselves must be the same objects.
  const sameRows = (rows: any[]) => rows.length === src.profiles.length && rows.every((r, i) => r === src.profiles[i]);
  const cached = ITEMS_CACHE.get(src.profiles)?.find((e) => e.key === key && sameSources(e.src, src) && sameRows(e.rows));
  if (cached) return cached.items;
  const items = buildItems(src, fpIds, opts);
  const list = (ITEMS_CACHE.get(src.profiles) || []).filter((e) => sameRows(e.rows));
  list.push({ src, rows: [...src.profiles], key, items });
  ITEMS_CACHE.set(src.profiles, list);
  return items;
}

function buildItems(src: NetWorthHistorySources, fpIds: readonly string[] | undefined, opts: BalanceSheetOptions): NetWorthItem[] {
  const sheet = balanceSheetLines(src.profiles, src.assetLinks, src.liabilityLinks, fpIds, opts);
  const tz = src.timezone;
  const memo = new Map<string, string | null>();
  const day = (v: unknown) => dayIn(tz, memo, v);
  const paymentsBy = new Map<string, NetWorthHistorySources["payments"][number][]>();
  for (const p of src.payments || []) {
    const list = paymentsBy.get(p.liabilityProfileId) || [];
    list.push(p);
    paymentsBy.set(p.liabilityProfileId, list);
  }
  const items: NetWorthItem[] = [];
  const keep = (shareNow: number, hist: Array<{ shareBefore: number }>) => shareNow > 0 || hist.some((h) => h.shareBefore > 0);

  for (const line of sheet.assets) {
    const p = line.profile;
    const createdDay = day(p?.createdAt);
    const shareHistory = shareHistoryOf({ id: p.id, createdDay }, "asset_party", sheet.assetLinksBy.get(p.id) || [], src.ownershipHistory, fpIds, sheet.selfId, day);
    if (!keep(line.share, shareHistory)) continue;
    const account = isAccountProfile(p);
    items.push({
      id: `${p.id}:asset`, profileId: p.id, name: line.name,
      kind: account ? "account" : "asset", sign: 1,
      grossNow: line.grossValue, shareNow: line.share, shareHistory,
      acquiredOn: acquisitionDateOf(p.fields), createdAt: createdDay,
      // An account's recorded balance changes are observations of its real
      // balance: a deposit is a change, a loan payment's debit offsets the
      // debt paid down (shared/finance-accounts balanceHistory, Rule 1).
      ...(account ? { balancePoints: balanceHistory(p).filter((b) => b.date).map((b) => ({ date: b.date, previousBalance: b.previousBalance, newBalance: b.newBalance })) } : {
        valuePoints: (src.valuationHistories[p.id] || [])
          .filter((h) => h && h.value != null && Number(h.value) > 0)
          .map((h) => ({ date: day(h.valuedAt) || "", value: Number(h.value) })),
        purchasePrice: purchasePriceOf(p.fields),
      }),
    });
  }
  for (const line of sheet.liabilities) {
    const p = line.profile;
    const createdDay = day(p?.createdAt);
    const shareHistory = shareHistoryOf({ id: p.id, createdDay }, "liability_party", sheet.liabLinksBy.get(p.id) || [], src.ownershipHistory, fpIds, sheet.selfId, day);
    if (!keep(line.share, shareHistory)) continue;
    const account = String(p.type) === "account";
    // A debt's ledger is its own rows plus the rows of the bills that pay it,
    // where the payment moved THIS debt's balance (the row records where the
    // debt's balance landed). A plain service-bill row never touches a debt.
    const own = (paymentsBy.get(p.id) || []).map((r) => ({ date: String(r.paymentDate).slice(0, 10), principal: balanceDrop(r) }));
    const viaBills = billsServicingDebt(src.profiles, p).flatMap((b: any) => (paymentsBy.get(b.id) || [])
      .filter((r) => r.remainingBalanceAfter != null)
      .map((r) => ({ date: String(r.paymentDate).slice(0, 10), principal: balanceDrop(r) })));
    items.push({
      id: `${p.id}:liability`, profileId: p.id, name: line.name,
      kind: account ? "account" : "liability", sign: -1,
      grossNow: line.grossValue, shareNow: line.share, shareHistory,
      acquiredOn: account ? acquisitionDateOf(p.fields) : debtOriginOf(p.fields),
      createdAt: createdDay,
      ...(account
        ? { balancePoints: balanceHistory(p).filter((b) => b.date).map((b) => ({ date: b.date, previousBalance: b.previousBalance, newBalance: b.newBalance })) }
        : { payments: [...own, ...viaBills] }),
    });
  }
  return items;
}

/** Read everything the history needs. Throws on any failed read (Rule 7). */
export async function loadNetWorthHistorySources(storage: any): Promise<NetWorthHistorySources> {
  const [profiles, assetLinks, liabilityLinks, valuationHistories, payments, ownershipHistory] = await Promise.all([
    storage.getProfiles(),
    storage.getAssetPartyLinks(),
    storage.getLiabilityProfileLinks(),
    storage.listAssetValuationHistories(),
    storage.getAllLiabilityPayments(),
    storage.getOwnershipHistory(),
  ]);
  const asArray = (v: any, what: string): any[] => {
    if (!Array.isArray(v)) throw new Error(`net-worth history: ${what} did not load`);
    return v;
  };
  const histories = valuationHistories && typeof valuationHistories === "object" && !Array.isArray(valuationHistories) ? valuationHistories : {};
  return {
    profiles: asArray(profiles, "profiles"),
    assetLinks: asArray(assetLinks, "asset owners"),
    liabilityLinks: asArray(liabilityLinks, "debt owners"),
    valuationHistories: histories,
    payments: asArray(payments, "payments"),
    ownershipHistory: asArray(ownershipHistory, "ownership history"),
    timezone: String(storage._timezone || DEFAULT_TIMEZONE),
  };
}

/** The full history payload for a scope (GET /api/net-worth/history). */
export async function netWorthHistoryFor(storage: any, fpIds: readonly string[] | undefined, lookbackDays: number, opts: BalanceSheetOptions = {}): Promise<NetWorthHistoryPayload> {
  const src = await loadNetWorthHistorySources(storage);
  const today = getUserToday(src.timezone);
  return buildNetWorthHistory(netWorthItemsFrom(src, fpIds, opts), today, lookbackDays);
}

/** Every range's change for a scope, from sources already loaded. */
export function netWorthChangesFrom(src: NetWorthHistorySources, fpIds: readonly string[] | undefined, today: string, opts: BalanceSheetOptions = {}): NetWorthChanges {
  return rangeChanges(netWorthItemsFrom(src, fpIds, opts), today);
}

/**
 * This month's change for the finance snapshot, over the profiles and links
 * the snapshot already read. A failed read (ledger, valuations, ownership
 * history) is `{ status: "error" }` IN PLACE of the change (Rule 7): the
 * dashboard and today's totals still load, and the screens say "Couldn't load".
 */
export async function netWorthChangeForSnapshot(
  storage: any,
  base: { profiles: any[]; assetLinks: any[]; liabilityLinks: any[] },
  fpIds: readonly string[] | undefined,
  today: string,
  opts: BalanceSheetOptions = {},
): Promise<NetWorthChangeResult | NetWorthChangeError> {
  try {
    const [valuationHistories, payments, ownershipHistory] = await Promise.all([
      storage.listAssetValuationHistories(),
      storage.getAllLiabilityPayments(),
      storage.getOwnershipHistory(),
    ]);
    if (!Array.isArray(payments) || !Array.isArray(ownershipHistory)) throw new Error("net-worth history sources did not load");
    return netWorthChangesFrom({
      ...base,
      valuationHistories: valuationHistories && typeof valuationHistories === "object" && !Array.isArray(valuationHistories) ? valuationHistories : {},
      payments, ownershipHistory,
      timezone: String(storage._timezone || DEFAULT_TIMEZONE),
    }, fpIds, today, opts).month;
  } catch (e: any) {
    console.warn("[net-worth-history] change unavailable:", e?.message || e);
    return { status: "error", message: "Couldn't load the net worth history" };
  }
}
