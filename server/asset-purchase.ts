// The money that left when something was bought (owner, 2026-12-02: "I put
// $2000 down on the motorcycle. I obviously spent $2000 but there's no …
// expense for $2000"; "yes, spending this month").
//
// Buying an asset with a loan is three things: the asset, the loan, and the
// cash paid at purchase — the down payment (or the whole price, for a cash
// purchase). The first two were recorded; the cash never was, so cash flow,
// "Spend this month" and the asset's own Financials all left it out.
// `recordAssetPurchase` writes it as ONE expense, linked to the asset and
// tagged `asset-purchase:<assetId>:<kind>`, so it counts in spending on its
// day (shared/cash-flow-period) and as a cost of the asset
// (shared/asset-financials). The same asset and kind twice is answered with
// the expense already there, never a second one. The amount the screen
// suggests is the purchase price less what its linked loans financed
// (`suggestedDownPayment`); the person can change it.
import type { Expense } from "@shared/schema";
import type { IStorage } from "./storage";
import { createExpense } from "./commands/expense";
import { buildValuationContext } from "@shared/valuation";
import { isValuableProfile } from "./valuation/service";

export type AssetPurchaseKind = "down_payment" | "cash_purchase";
export const ASSET_PURCHASE_TAG = "asset-purchase";
export const assetPurchaseTag = (assetId: string, kind: AssetPurchaseKind) => `${ASSET_PURCHASE_TAG}:${assetId}:${kind}`;

export interface AssetPurchaseStorage {
  getProfiles(): Promise<any[]>;
  getExpenses(): Promise<Expense[]>;
  createExpense(data: any): Promise<Expense>;
  getLiabilityAssetLinksForAsset?(assetId: string): Promise<Array<{ liabilityProfileId: string }>>;
}

type OpResult<T> = { ok: true; row: T; existing: boolean } | { ok: false; status: number; error: string };

const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** What was put down: purchase price − what the asset's loans financed (null when unknown). */
export async function suggestedDownPayment(storage: AssetPurchaseStorage, assetId: string): Promise<{
  purchasePrice: number | null; financed: number; suggested: number | null; recorded: Expense | null; purchaseDate: string | null;
}> {
  const profiles = await storage.getProfiles();
  const asset = profiles.find((p) => p.id === assetId);
  const ctx = asset ? buildValuationContext({ profile: { id: asset.id, name: asset.name, type: asset.type, type_key: asset.type_key ?? null, tags: asset.tags, fields: asset.fields || {}, notes: asset.notes ?? null } }) : null;
  const price = ctx?.purchase.price != null && ctx.purchase.price > 0 ? ctx.purchase.price : null;
  const links = storage.getLiabilityAssetLinksForAsset ? await storage.getLiabilityAssetLinksForAsset(assetId).catch(() => []) : [];
  const loanIds = new Set<string>([
    ...links.map((l: any) => l.liabilityProfileId ?? l.liability_profile_id).filter(Boolean),
    ...profiles.filter((p) => p.parentProfileId === assetId).map((p) => p.id),
  ]);
  let financed = 0;
  for (const p of profiles) {
    if (!loanIds.has(p.id)) continue;
    const f = p.fields || {};
    const orig = Number(f.originalBalance ?? f.loanAmount ?? f.principal);
    if (Number.isFinite(orig) && orig > 0 && !["bill", "subscription", "insurance"].includes(String(p.type_key || ""))) financed += orig;
  }
  const recorded = (await storage.getExpenses()).find((e) => (e.tags || []).some((t) => t.startsWith(`${ASSET_PURCHASE_TAG}:${assetId}:`))) ?? null;
  return {
    purchasePrice: price,
    financed: round2(financed),
    suggested: price != null && price - financed > 0.005 ? round2(price - financed) : null,
    recorded,
    purchaseDate: ctx?.purchase.date ?? null,
  };
}

export async function recordAssetPurchase(
  storage: AssetPurchaseStorage,
  assetId: string,
  input: { amount?: unknown; date?: unknown; kind?: unknown },
  today: string,
  timezone: string,
): Promise<OpResult<Expense>> {
  const profiles = await storage.getProfiles();
  const asset = profiles.find((p) => p.id === assetId);
  if (!asset || !isValuableProfile(asset)) return { ok: false, status: 404, error: "Not an asset" };
  const kind: AssetPurchaseKind = input.kind === "cash_purchase" ? "cash_purchase" : "down_payment";
  const amount = Number(input.amount);
  if (!Number.isFinite(amount) || amount <= 0 || amount > 1e9) return { ok: false, status: 400, error: "amount must be a positive number" };
  const date = typeof input.date === "string" && DAY.test(input.date) ? input.date : today;
  if (date > today) return { ok: false, status: 400, error: "a purchase is recorded on or before today" };
  const tag = assetPurchaseTag(assetId, kind);
  const existing = (await storage.getExpenses()).find((e) => (e.tags || []).includes(tag));
  if (existing) return { ok: true, row: existing, existing: true };
  const vehicle = ["vehicle"].includes(String(asset.type)) || String(asset.type_key || "") === "vehicle";
  // The one expense command (F62); this pipeline's own tag is kept (source "system").
  const made = await createExpense(
    { storage: storage as unknown as IStorage, timezone, source: "system" },
    {
      amount: round2(amount),
      category: vehicle ? "vehicle" : "shopping",
      description: `${kind === "down_payment" ? "Down payment" : "Purchase"} — ${asset.name}`,
      date,
      linkedProfiles: [assetId],
      tags: [tag],
    },
  );
  if (!made.ok) return { ok: false, status: made.status, error: made.error };
  return { ok: true, row: made.expense, existing: false };
}
