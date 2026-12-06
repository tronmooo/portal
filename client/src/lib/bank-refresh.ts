// Bank refresh when the app opens (owner, 2026-12-06: "connect my bank account
// and have it updated automatically. Every time I open my app").
//
// ONE request per signed-in app load. The SERVER decides what it means
// (POST /api/finance/refresh-on-open): nothing with no bank connected, a real
// refresh at most once an hour, and the connected bank's stored rows added to
// the Portol ledger by the bank-sync rules (BS6). The screen never decides,
// never retries on its own and never loops on what the answer says (I9).
import { apiRequest, queryClient } from "@/lib/queryClient";

export interface OpenRefreshAnswer {
  status: "not_connected" | "fresh" | "refreshed" | "failed";
  refreshed: boolean;
  sync?: { status: string; transactionsInserted: number; transactionsUpdated: number; errorCode: string | null } | null;
  ledger?: { expensesAdded: number; incomesAdded: number; confirmedExisting: number } | null;
  ledgerError?: string | null;
}

/** Did this answer change anything a Finance screen draws? */
export function openRefreshChanged(a: OpenRefreshAnswer | null | undefined): boolean {
  if (!a) return false;
  const bank = (a.sync?.transactionsInserted ?? 0) + (a.sync?.transactionsUpdated ?? 0);
  const ledger = (a.ledger?.expensesAdded ?? 0) + (a.ledger?.incomesAdded ?? 0) + (a.ledger?.confirmedExisting ?? 0);
  return bank + ledger > 0;
}

const asked = new Set<string>();

/** Test seam. */
export function __resetBankOpenRefresh(): void { asked.clear(); }

/**
 * Ask once for this user in this app load. A failure is left alone: the Finance
 * page's own Refresh and the next app open are the retries.
 */
export async function refreshBankOnOpen(userId: string): Promise<OpenRefreshAnswer | null> {
  if (!userId || asked.has(userId)) return null;
  asked.add(userId);
  try {
    const answer = (await (await apiRequest("POST", "/api/finance/refresh-on-open", {})).json()) as OpenRefreshAnswer;
    if (answer.refreshed || openRefreshChanged(answer)) {
      // The bank's own lists; the ledger lists follow the write's manifest.
      for (const key of ["/api/finance/connections", "/api/finance/accounts", "/api/finance/summary", "/api/finance/transactions", "/api/finance/sync-runs"]) {
        queryClient.invalidateQueries({ queryKey: [key] });
      }
    }
    return answer;
  } catch {
    return null;
  }
}
