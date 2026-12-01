// The profiles a net-worth total may count, under the "show test data"
// choice (CLAUDE.md NW5). A test-patterned HOLDING (an asset or a net-worth
// debt whose name matches shared/test-data) is left out unless the caller
// opted in; owners, people and everything else stay, since they carry no
// value of their own, only shares. The same rule as the server's balance
// sheet (server/net-worth-history balanceSheetLines), for the places that
// run computeNetWorth over a profile list: chat's Financial Snapshot line and
// the Everyone dashboard's household / per-person cards.
import { isTestEntity } from "./test-data";
import { isAssetProfile, isNetWorthLiabilityProfile } from "./asset-value";

export function netWorthProfiles<T>(profiles: readonly T[] | null | undefined, includeTestData: boolean | undefined): T[] {
  const list = [...(profiles || [])];
  if (includeTestData) return list;
  return list.filter((p: any) => !(isTestEntity(p) && (isAssetProfile(p) || isNetWorthLiabilityProfile(p))));
}
