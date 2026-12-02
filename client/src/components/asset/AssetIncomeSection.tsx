// The income an asset brings in, on its Financials tab (owner, 2026-12-01:
// "Allow any asset to have one or multiple associated income streams …
// Users must be able to link existing income sources to assets or create new
// income sources directly from an asset's detail page").
//
// An income source is linked to the asset by its `income-link:<assetId>` tag
// (shared/income-status), written by POST /api/incomes/:id/links — the same
// link the income's own page edits, so it is editable from either side. Every
// figure is the source's ledger view (shared/income-sources ←
// shared/income-ledger) over the same income and paycheck lists the Finance
// tab reads; the asset's own costs are its expenses. Nothing is stored here,
// and an income linked to an asset is still ONE income in every total.
//
// The figures (revenue by share, costs, net, value change, ROI, total cost of
// ownership, 12 months, a projection, nested assets rolled up) are the
// server's one computation, GET /api/assets/financials (shared/asset-financials)
// — the same answer chat's `get_asset_financials` gives (Rule 1).
import { useMemo, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useLocation } from "wouter";
import { TrendingUp, Plus } from "lucide-react";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { localTodayISO } from "@/lib/dates";
import { formatMoney } from "@/lib/format";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { buildIncomeSourceView } from "@shared/income-sources";
import type { AssetFinancials } from "@shared/asset-financials";
import { incomeLinkIds } from "@shared/income-status";

const listOf = (d: any): any[] => (Array.isArray(d) ? d : Array.isArray(d?.items) ? d.items : []);

const money = (n: number | null | undefined) => n == null ? "—" : `${n < 0 ? "−" : ""}${formatMoney(Math.abs(n))}`;

export function AssetIncomeSection({ assetId, assetName }: { assetId: string; assetName: string; expenses?: any[] }) {
  const { toast } = useToast();
  const [, navigate] = useLocation();
  const today = localTodayISO();
  const incomesQ = useQuery<any>({ queryKey: ["/api/incomes", "income-source"], queryFn: () => apiRequest("GET", "/api/incomes").then((r) => r.json()) });
  const paychecksQ = useQuery<any>({ queryKey: ["/api/paychecks", "income-source"], queryFn: () => apiRequest("GET", "/api/paychecks").then((r) => r.json()) });
  const finQ = useQuery<AssetFinancials>({
    queryKey: ["/api/assets/financials", assetId],
    queryFn: () => apiRequest("GET", `/api/assets/financials?id=${encodeURIComponent(assetId)}`).then((r) => r.json()),
  });
  const incomes = listOf(incomesQ.data);
  const views = useMemo(
    () => (incomesQ.data && paychecksQ.data
      ? incomes.filter((i) => incomeLinkIds(i).includes(assetId)).map((i) => buildIncomeSourceView(i, listOf(paychecksQ.data), today))
      : null),
    [incomesQ.data, paychecksQ.data, assetId, today],
  );
  const fin = finQ.data;
  const [shareEdit, setShareEdit] = useState<{ id: string; pct: string } | null>(null);
  const [adding, setAdding] = useState<"" | "link" | "new">("");
  const [pick, setPick] = useState("");
  const [form, setForm] = useState({ name: "", amount: "", frequency: "monthly", date: today });
  const refresh = () => {
    queryClient.invalidateQueries({ queryKey: ["/api/incomes"] });
    queryClient.invalidateQueries({ queryKey: ["/api/assets/financials"] });
    queryClient.invalidateQueries({ queryKey: ["/api/dashboard-enhanced"] });
  };
  const link = useMutation({
    mutationFn: async (incomeId: string) => {
      const inc = incomes.find((i) => i.id === incomeId);
      return (await apiRequest("POST", `/api/incomes/${incomeId}/links`, { linkIds: Array.from(new Set([...incomeLinkIds(inc), assetId])) })).json();
    },
    onSuccess: () => { refresh(); setAdding(""); toast({ title: "Income linked" }); },
    onError: (e: Error) => toast({ title: "Couldn't link it", description: e.message, variant: "destructive" }),
  });
  // This asset's share of an income linked to several records (blank: even split).
  const setShare = useMutation({
    mutationFn: async ({ incomeId, pct }: { incomeId: string; pct: string }) =>
      (await apiRequest("POST", `/api/incomes/${incomeId}/links`, { shares: { [assetId]: pct.trim() === "" ? null : Number(pct) } })).json(),
    onSuccess: () => { refresh(); setShareEdit(null); toast({ title: "Share saved" }); },
    onError: (e: Error) => toast({ title: "Couldn't save the share", description: e.message, variant: "destructive" }),
  });
  const create = useMutation({
    mutationFn: async () => {
      const created = await (await apiRequest("POST", "/api/incomes", {
        description: form.name.trim(), amount: Number(form.amount), frequency: form.frequency,
        category: "rental", date: form.date,
      })).json();
      await apiRequest("POST", `/api/incomes/${created.id}/links`, { linkIds: [assetId] });
      return created;
    },
    onSuccess: () => { refresh(); setAdding(""); setForm({ name: "", amount: "", frequency: "monthly", date: today }); toast({ title: "Income added" }); },
    onError: (e: Error) => toast({ title: "Couldn't add the income", description: e.message, variant: "destructive" }),
  });

  if (incomesQ.isError || paychecksQ.isError || finQ.isError) {
    return (
      <section data-testid="asset-income">
        <p className="micro-label text-muted-foreground mb-2 px-0.5">Income</p>
        <div className="rounded-xl border border-destructive/40 p-3 text-xs">Couldn't load this asset's income.{" "}
          <Button size="sm" variant="outline" className="h-6 ml-1" onClick={() => { incomesQ.refetch(); paychecksQ.refetch(); finQ.refetch(); }}>Retry</Button></div>
      </section>
    );
  }
  const unlinked = incomes.filter((i) => !incomeLinkIds(i).includes(assetId));
  return (
    <section data-testid="asset-income">
      <div className="flex items-center justify-between mb-2 px-0.5">
        <p className="micro-label text-muted-foreground">Income</p>
        {!adding && (
          <div className="flex gap-1">
            {unlinked.length > 0 && <Button size="sm" variant="outline" className="h-7 text-xs" onClick={() => setAdding("link")} data-testid="asset-income-link">Link income</Button>}
            <Button size="sm" variant="outline" className="h-7 text-xs" onClick={() => setAdding("new")} data-testid="asset-income-new"><Plus className="h-3 w-3 mr-1" />New income</Button>
          </div>
        )}
      </div>
      {!views || !fin ? <p className="text-xs text-muted-foreground px-0.5">Loading…</p> : (
        <div className="rounded-xl border border-border/40 p-3 space-y-2">
          <AssetFinancialFiguresView fin={fin} />
          {views.length === 0 ? (
            <p className="text-xs text-muted-foreground">No income linked to {assetName}. Link a source (rent, deliveries, dividends) to see what it earns after its costs.</p>
          ) : (
            <ul className="divide-y divide-border/30" data-testid="asset-income-sources">
              {views.map((v) => {
                const link = fin.incomes.find((x) => x.incomeId === v.id);
                const shared = incomeLinkIds(incomes.find((i) => i.id === v.id)).length > 1;
                return (
                  <li key={v.id} className="py-1.5">
                    <button type="button" className="w-full flex items-center justify-between gap-2 text-xs text-left" onClick={() => navigate(`/finance/income/${v.id}`)} data-testid={`asset-income-source-${v.id}`}>
                      <span className="flex items-center gap-1.5 min-w-0"><TrendingUp className="h-3.5 w-3.5 text-emerald-500 shrink-0" /><span className="truncate">{v.name}</span>
                        <span className="text-muted-foreground">· {v.scheduleLabel}{v.status !== "active" ? ` · ${v.status}` : ""}</span></span>
                      <span className="tabular-nums font-semibold shrink-0">{formatMoney(v.perPayment)}</span>
                    </button>
                    {(shared || (link && link.share < 1)) && (
                      <div className="flex items-center gap-2 text-[11px] text-muted-foreground mt-1 pl-5">
                        {shareEdit?.id === v.id ? (
                          <>
                            <Input className="h-7 w-20" inputMode="decimal" placeholder="Even" value={shareEdit.pct} onChange={(e) => setShareEdit({ id: v.id, pct: e.target.value })} data-testid={`asset-income-share-input-${v.id}`} />
                            <span>%</span>
                            <Button size="sm" className="h-7" disabled={setShare.isPending || (shareEdit.pct.trim() !== "" && !(Number(shareEdit.pct) >= 0 && Number(shareEdit.pct) <= 100))}
                              onClick={() => setShare.mutate({ incomeId: v.id, pct: shareEdit.pct })} data-testid={`asset-income-share-save-${v.id}`}>Save</Button>
                            <Button size="sm" variant="ghost" className="h-7" onClick={() => setShareEdit(null)}>Cancel</Button>
                          </>
                        ) : (
                          <button type="button" className="underline-offset-2 hover:underline" onClick={() => setShareEdit({ id: v.id, pct: link ? String(Math.round(link.share * 1000) / 10) : "" })} data-testid={`asset-income-share-${v.id}`}>
                            {assetName}'s share: {link ? `${Math.round(link.share * 1000) / 10}%` : "0%"} — change
                          </button>
                        )}
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
          {adding === "link" && (
            <div className="flex flex-wrap items-end gap-2">
              <select className="h-8 flex-1 min-w-[10rem] rounded-md border bg-background px-2 text-sm" value={pick} onChange={(e) => setPick(e.target.value)} data-testid="asset-income-pick">
                <option value="">Choose an income source</option>
                {unlinked.map((i) => <option key={i.id} value={i.id}>{i.description}</option>)}
              </select>
              <Button size="sm" className="h-8" disabled={!pick || link.isPending} onClick={() => link.mutate(pick)}>Link</Button>
              <Button size="sm" variant="ghost" className="h-8" onClick={() => setAdding("")}>Cancel</Button>
            </div>
          )}
          {adding === "new" && (
            <div className="grid grid-cols-2 gap-2">
              <Input className="h-8 col-span-2" placeholder={`e.g. Rent from ${assetName}`} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} data-testid="asset-income-name" />
              <Input className="h-8" inputMode="decimal" placeholder="Amount per payment" value={form.amount} onChange={(e) => setForm({ ...form, amount: e.target.value })} data-testid="asset-income-amount" />
              <select className="h-8 rounded-md border bg-background px-2 text-sm" value={form.frequency} onChange={(e) => setForm({ ...form, frequency: e.target.value })}>
                {[["weekly", "Weekly"], ["biweekly", "Every 2 weeks"], ["semimonthly", "Twice a month"], ["monthly", "Monthly"], ["quarterly", "Quarterly"], ["yearly", "Yearly"], ["daily", "Daily"], ["once", "One time"]].map(([k, l]) => <option key={k} value={k}>{l}</option>)}
              </select>
              <Input className="h-8" type="date" value={form.date} onChange={(e) => setForm({ ...form, date: e.target.value })} aria-label="First pay day" />
              <div className="flex gap-2">
                <Button size="sm" className="h-8" disabled={!form.name.trim() || !(Number(form.amount) > 0) || !/^\d{4}-\d{2}-\d{2}$/.test(form.date) || create.isPending} onClick={() => create.mutate()} data-testid="asset-income-save">Add</Button>
                <Button size="sm" variant="ghost" className="h-8" onClick={() => setAdding("")}>Cancel</Button>
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  );
}

/** The asset's money at a glance: this year, all time, value and return, the
 *  last 12 months and the next 12. Every figure is the server's. */
function AssetFinancialFiguresView({ fin }: { fin: AssetFinancials }) {
  const t = fin.total;
  const nested = fin.childIds.length > 0;
  const tiles: Array<[string, string, string]> = [
    ["Income this year", money(t.revenueYear), "fin-revenue-year"],
    ["Costs this year", money(t.costsYear), "fin-costs-year"],
    ["Net this year", money(t.netYear), "fin-net-year"],
    ["Expected / month", money(t.expectedMonthlyIncome), "fin-expected-month"],
    ["Value change", money(fin.totalValueChange), "fin-value-change"],
    ["Return (ROI)", fin.roiPct == null ? "—" : `${fin.roiPct}%`, "fin-roi"],
    ["Cost of ownership", money(fin.totalCostOfOwnership), "fin-tco"],
    ["Next 12 months", money(t.projectedNext12), "fin-projection"],
  ];
  const peak = Math.max(1, ...t.months.map((m) => Math.max(m.revenue, m.costs)));
  return (
    <div className="space-y-2" data-testid="asset-financials">
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
        {tiles.map(([l, v, id]) => (
          <div key={id} className="rounded-lg border border-border/40 px-2 py-1.5 min-w-0" data-testid={id}>
            <p className="micro-label text-muted-foreground truncate">{l}</p>
            <p className="text-sm font-bold tabular-nums truncate">{v}</p>
          </div>
        ))}
      </div>
      <div className="flex items-end gap-1 h-14" aria-label="Income and costs, last 12 months" data-testid="fin-months">
        {t.months.map((m) => (
          <div key={m.month} className="flex-1 flex items-end gap-px h-full" title={`${m.month}: income ${money(m.revenue)}, costs ${money(m.costs)}`}>
            <div className="flex-1 bg-emerald-500/70 rounded-t-sm" style={{ height: `${(m.revenue / peak) * 100}%` }} />
            <div className="flex-1 bg-rose-500/60 rounded-t-sm" style={{ height: `${(m.costs / peak) * 100}%` }} />
          </div>
        ))}
      </div>
      <p className="text-[11px] text-muted-foreground">
        {fin.verdict === "costing" ? "This year it has cost more than it brought in. " : fin.verdict === "earning" ? "This year it brought in more than it cost. " : ""}
        Income is money received (this asset's share of each linked source); costs are expenses linked to it.
        {nested ? " Includes what is nested under it." : ""} All time: {money(t.revenueAllTime)} in, {money(t.costsAllTime)} out.
        {" "}ROI = (net cash flow + value change) ÷ purchase price. Cost of ownership = purchase price + costs − today's value. Next 12 months = expected income − the last year's average cost.
      </p>
    </div>
  );
}
