// Reads the records once and hands them to the one computation of an asset's
// financial profile (shared/asset-financials). GET /api/assets/financials and
// chat's `get_asset_financials` both call this: they can never disagree (Rule 1).
// Writes nothing.
import type { IStorage } from "./storage";
import { computeAssetFinancials, type AssetFinancials } from "@shared/asset-financials";
import { resolveAssetValue } from "@shared/asset-value";
import { buildValuationContext, currentAssetValue, isAutoValuationEnabled } from "@shared/valuation";
import { isValuableProfile } from "./valuation/service";

export async function readAssetFinancials(storage: IStorage, today: string): Promise<AssetFinancials[]> {
  const [profiles, records, incomes, paychecks, expenses] = await Promise.all([
    storage.getProfiles(),
    Promise.resolve().then(() => storage.listAssetValuations()).catch(() => ({} as Record<string, any>)),
    storage.getIncomes(),
    storage.getPaychecks(),
    storage.getExpenses(),
  ]);
  const assets = (profiles as any[]).filter((p) => !p.deletedAt && isValuableProfile(p));
  const now = new Date(`${today}T12:00:00Z`);
  const input = assets.map((p) => {
    const fields = p.fields || {};
    const record = (records as any)[p.id] ?? null;
    // The same current value the asset page and lifecycle show (Rule 1).
    const cur = isAutoValuationEnabled(fields)
      ? currentAssetValue(fields, record, resolveAssetValue)
      : { value: resolveAssetValue(fields) || null };
    const ctx = buildValuationContext({ profile: { id: p.id, name: p.name, type: p.type, type_key: p.type_key ?? null, tags: p.tags, fields, notes: p.notes ?? null } }, now);
    return {
      id: p.id,
      name: p.name,
      parentProfileId: p.parentProfileId ?? null,
      currentValue: cur.value ?? null,
      purchasePrice: ctx.purchase.price != null && ctx.purchase.price > 0 ? ctx.purchase.price : null,
      purchaseDate: ctx.purchase.date,
    };
  });
  const map = computeAssetFinancials({ assets: input, incomes: incomes as any[], paychecks: paychecks as any[], expenses: expenses as any[], today });
  return input.map((a) => map.get(a.id)!).filter(Boolean);
}
