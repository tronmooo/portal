// What an asset is worth to its owner and what it costs to hold, on its
// Financials tab (owner, 2026-12-02: "Asset profiles should display current
// market value, outstanding financing debt, net equity, recurring operating
// costs, income generated, monthly cash flow, cost of ownership, and
// associated tasks").
//
// Every figure is the server's one computation, GET /api/assets/financials →
// `position` / `totalPosition` (shared/asset-relationships through
// shared/asset-financials): the same answer chat's `get_asset_financials`
// gives (Rule 1). Only FINANCING debt is subtracted from value; insurance,
// plans and subscriptions are operating costs; principal repaid is neither a
// cost nor income. Each linked liability shows its relationship and opens its
// own page; the relationship is changed on the liability rows below or on the
// liability's page. Opening this writes nothing (Rule 3).
import { useQuery } from "@tanstack/react-query";
import { useLocation } from "wouter";
import { apiRequest } from "@/lib/queryClient";
import { formatMoney } from "@/lib/format";
import { Button } from "@/components/ui/button";
import type { AssetFinancials } from "@shared/asset-financials";
import { RELATIONSHIP_LABELS } from "@shared/asset-relationships";
import { openTasksPage } from "@/lib/open-tasks";

const money = (n: number | null | undefined) => n == null ? "—" : `${n < 0 ? "−" : ""}${formatMoney(Math.abs(n))}`;

export function AssetPositionSection({ assetId, assetName, tasks }: { assetId: string; assetName: string; tasks?: any[] | null }) {
  const [, navigate] = useLocation();
  const finQ = useQuery<AssetFinancials>({
    queryKey: ["/api/assets/financials", assetId],
    queryFn: () => apiRequest("GET", `/api/assets/financials?id=${encodeURIComponent(assetId)}`).then((r) => r.json()),
  });
  if (finQ.isError) {
    return (
      <section data-testid="asset-position">
        <p className="micro-label text-muted-foreground mb-2 px-0.5">Ownership &amp; cash flow</p>
        <div className="rounded-xl border border-destructive/40 p-3 text-xs">Couldn't load {assetName}'s figures.{" "}
          <Button size="sm" variant="outline" className="h-6 ml-1" onClick={() => finQ.refetch()} data-testid="asset-position-retry">Retry</Button></div>
      </section>
    );
  }
  const fin = finQ.data;
  const p = fin?.totalPosition ?? fin?.position;
  const openTasks = (tasks || []).filter((t: any) => !/^(done|completed)$/i.test(String(t?.status || "")));
  return (
    <section data-testid="asset-position">
      <p className="micro-label text-muted-foreground mb-2 px-0.5">Ownership &amp; cash flow</p>
      {!p ? <p className="text-xs text-muted-foreground px-0.5">Loading…</p> : (
        <div className="rounded-xl border border-border/40 p-3 space-y-2">
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
            {([
              ["Market value", money(p.marketValue), "pos-market-value"],
              ["Financing debt", money(p.financingDebt), "pos-financing-debt"],
              ["Net equity", money(p.netEquity), "pos-net-equity"],
              ["Operating costs / mo", money(p.operatingMonthly), "pos-operating"],
              ["Income / mo", money(p.incomeMonthly), "pos-income"],
              ["Loan payments / mo", money(p.financingMonthlyPayment), "pos-financing-payment"],
              ["Monthly cash flow", money(p.monthlyCashFlow), "pos-cash-flow"],
              ["Cost of ownership / mo", money(p.monthlyCostOfOwnership), "pos-cost-of-ownership"],
            ] as Array<[string, string, string]>).map(([l, v, id]) => (
              <div key={id} className="rounded-lg border border-border/40 px-2 py-1.5 min-w-0" data-testid={id}>
                <p className="micro-label text-muted-foreground truncate">{l}</p>
                <p className="text-sm font-bold tabular-nums truncate">{v}</p>
              </div>
            ))}
          </div>
          {p.liabilities.length > 0 && (
            <ul className="divide-y divide-border/30" data-testid="asset-position-links">
              {p.liabilities.map((l) => (
                <li key={`${l.liabilityId}:${l.linkId ?? ""}`}>
                  <button type="button" className="w-full flex items-center justify-between gap-2 py-1.5 text-xs text-left"
                    onClick={() => navigate(`/profiles/${l.liabilityId}`)} data-testid={`asset-position-link-${l.liabilityId}`}>
                    <span className="min-w-0 truncate">
                      {l.name} <span className="text-muted-foreground">· {RELATIONSHIP_LABELS[l.kind].label}</span>
                    </span>
                    <span className="tabular-nums shrink-0">
                      {l.kind === "financing" ? `${money(l.balance)} owed · ` : ""}{money(l.monthlyPayment)}/mo
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
          {openTasks.length > 0 && (
            <div data-testid="asset-position-tasks">
              <p className="micro-label text-muted-foreground mt-1">Tasks</p>
              <ul className="divide-y divide-border/30">
                {openTasks.slice(0, 5).map((t: any) => (
                  <li key={t.id}>
                    <button type="button" className="w-full flex items-center justify-between gap-2 py-1.5 text-xs text-left"
                      onClick={() => openTasksPage(t.id)} data-testid={`asset-position-task-${t.id}`}>
                      <span className="truncate">{t.title}</span>
                      <span className="text-muted-foreground shrink-0">{t.dueDate ? String(t.dueDate).slice(0, 10) : "No date"}</span>
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}
          <p className="text-[11px] text-muted-foreground">
            Net equity = market value − financing debt. Insurance, subscriptions and maintenance plans are operating costs:
            they count in cash flow and cost of ownership, never against equity. Cash flow = income − operating costs − loan
            payments. Cost of ownership counts loan interest, not principal (principal pays the debt down).
            {fin && fin.childIds.length > 0 ? " Includes what is nested under it." : ""}
          </p>
        </div>
      )}
    </section>
  );
}
