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
import { incomeLinkIds } from "@shared/income-status";

const listOf = (d: any): any[] => (Array.isArray(d) ? d : Array.isArray(d?.items) ? d.items : []);

/** Income linked to an asset, and what it earned after the asset's costs. */
export function assetIncomeSummary(
  assetId: string,
  incomes: any[],
  paychecks: any[],
  expenses: any[],
  today: string,
) {
  const year = today.slice(0, 4);
  const linked = incomes.filter((i) => incomeLinkIds(i).includes(assetId));
  const views = linked.map((i) => buildIncomeSourceView(i, paychecks, today));
  const monthly = views.reduce((s, v) => s + (v.monthly || 0), 0);
  const receivedYear = views.reduce((s, v) => s + v.received.year, 0);
  const receivedAll = views.reduce((s, v) => s + v.received.allTime, 0);
  const costYear = expenses
    .filter((e) => String(e?.date || "").startsWith(year))
    .reduce((s, e) => s + (Number(e?.amount) || 0), 0);
  const round = (n: number) => Math.round(n * 100) / 100;
  return {
    views,
    monthly: round(monthly),
    receivedYear: round(receivedYear),
    receivedAll: round(receivedAll),
    costYear: round(costYear),
    netYear: round(receivedYear - costYear),
  };
}

export function AssetIncomeSection({ assetId, assetName, expenses }: { assetId: string; assetName: string; expenses: any[] }) {
  const { toast } = useToast();
  const [, navigate] = useLocation();
  const today = localTodayISO();
  const incomesQ = useQuery<any>({ queryKey: ["/api/incomes", "income-source"], queryFn: () => apiRequest("GET", "/api/incomes").then((r) => r.json()) });
  const paychecksQ = useQuery<any>({ queryKey: ["/api/paychecks", "income-source"], queryFn: () => apiRequest("GET", "/api/paychecks").then((r) => r.json()) });
  const incomes = listOf(incomesQ.data);
  const sum = useMemo(
    () => (incomesQ.data && paychecksQ.data ? assetIncomeSummary(assetId, incomes, listOf(paychecksQ.data), expenses || [], today) : null),
    [incomesQ.data, paychecksQ.data, assetId, expenses, today],
  );
  const [adding, setAdding] = useState<"" | "link" | "new">("");
  const [pick, setPick] = useState("");
  const [form, setForm] = useState({ name: "", amount: "", frequency: "monthly", date: today });
  const refresh = () => {
    queryClient.invalidateQueries({ queryKey: ["/api/incomes"] });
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

  if (incomesQ.isError || paychecksQ.isError) {
    return (
      <section data-testid="asset-income">
        <p className="micro-label text-muted-foreground mb-2 px-0.5">Income</p>
        <div className="rounded-xl border border-destructive/40 p-3 text-xs">Couldn't load this asset's income.{" "}
          <Button size="sm" variant="outline" className="h-6 ml-1" onClick={() => { incomesQ.refetch(); paychecksQ.refetch(); }}>Retry</Button></div>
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
      {!sum ? <p className="text-xs text-muted-foreground px-0.5">Loading…</p> : (
        <div className="rounded-xl border border-border/40 p-3 space-y-2">
          {sum.views.length === 0 ? (
            <p className="text-xs text-muted-foreground">No income linked to {assetName}. Link a source (rent, deliveries, dividends) to see what it earns after its costs.</p>
          ) : (
            <>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2" data-testid="asset-income-figures">
                {[
                  ["Expected / month", formatMoney(sum.monthly)],
                  ["Received this year", formatMoney(sum.receivedYear)],
                  ["Costs this year", formatMoney(sum.costYear)],
                  ["Net this year", `${sum.netYear < 0 ? "−" : ""}${formatMoney(Math.abs(sum.netYear))}`],
                ].map(([l, v]) => (
                  <div key={l} className="rounded-lg border border-border/40 px-2 py-1.5 min-w-0">
                    <p className="micro-label text-muted-foreground truncate">{l}</p>
                    <p className="text-sm font-bold tabular-nums truncate">{v}</p>
                  </div>
                ))}
              </div>
              <p className="text-[11px] text-muted-foreground">Net = income received this year − this asset's expenses this year. Received all time: {formatMoney(sum.receivedAll)}.</p>
              <ul className="divide-y divide-border/30">
                {sum.views.map((v) => (
                  <li key={v.id}>
                    <button type="button" className="w-full flex items-center justify-between gap-2 py-1.5 text-xs text-left" onClick={() => navigate(`/finance/income/${v.id}`)} data-testid={`asset-income-source-${v.id}`}>
                      <span className="flex items-center gap-1.5 min-w-0"><TrendingUp className="h-3.5 w-3.5 text-emerald-500 shrink-0" /><span className="truncate">{v.name}</span>
                        <span className="text-muted-foreground">· {v.scheduleLabel}{v.status !== "active" ? ` · ${v.status}` : ""}</span></span>
                      <span className="tabular-nums font-semibold shrink-0">{formatMoney(v.perPayment)}</span>
                    </button>
                  </li>
                ))}
              </ul>
            </>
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
