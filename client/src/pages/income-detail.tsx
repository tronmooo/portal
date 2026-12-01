// One income source's own page (owner, 2026-12-01: "Each income source
// should have its own detailed page containing payment frequency, expected
// amount, actual payments received, payment history, next expected payment,
// assigned profile, start and end dates").
//
// Every figure is `buildIncomeSourceView` (shared/income-sources.ts) over the
// SAME income and paycheck lists the Finance tab reads (Rule 1). Opening the
// page writes nothing (Rule 3); each change is one server operation applied
// to the stored row (server/income-sources.ts, Rule 6); delete and end take
// two taps (Rule 8); a failed list is an error with a retry (Rule 7).
import { useMemo, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useLocation, useRoute } from "wouter";
import { ArrowLeft, CheckCircle2, CircleDashed, Loader2, Pause, Play, Square, Trash2, TrendingUp } from "lucide-react";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { useConfirmArm } from "@/hooks/useConfirmArm";
import { formatFullDate, formatMoney } from "@/lib/format";
import { localTodayISO } from "@/lib/dates";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { buildIncomeSourceView, type IncomeSourceInput } from "@shared/income-sources";
import { IncomePaymentRow } from "@/components/finance/IncomePayments";
import { INCOME_KINDS, INCOME_KIND_LABELS } from "@shared/income-status";

const SCHEDULES: Array<[string, string]> = [
  ["weekly", "Weekly"], ["biweekly", "Every 2 weeks"], ["semimonthly", "Twice a month"],
  ["monthly", "Monthly"], ["quarterly", "Quarterly"], ["yearly", "Yearly"], ["daily", "Daily"], ["once", "One time"],
];

const listOf = (d: any): any[] => (Array.isArray(d) ? d : Array.isArray(d?.items) ? d.items : []);

export default function IncomeDetailPage() {
  const [, params] = useRoute("/finance/income/:id");
  const id = params?.id || "";
  const [, navigate] = useLocation();
  const { toast } = useToast();
  const arm = useConfirmArm();
  const today = localTodayISO();

  // Unscoped: this page is about one record, whatever the profile filter shows.
  const incomesQ = useQuery<any>({ queryKey: ["/api/incomes", "income-source"], queryFn: () => apiRequest("GET", "/api/incomes").then((r) => r.json()) });
  const paychecksQ = useQuery<any>({ queryKey: ["/api/paychecks", "income-source"], queryFn: () => apiRequest("GET", "/api/paychecks").then((r) => r.json()) });
  const profilesQ = useQuery<any>({ queryKey: ["/api/profiles", "income-source-owners"], queryFn: () => apiRequest("GET", "/api/profiles").then((r) => r.json()) });

  const income = useMemo(() => listOf(incomesQ.data).find((i: any) => i.id === id) as IncomeSourceInput | undefined, [incomesQ.data, id]);
  const view = useMemo(() => (income && paychecksQ.data ? buildIncomeSourceView(income, listOf(paychecksQ.data), today) : null), [income, paychecksQ.data, today]);
  const owners = useMemo(() => {
    const ids: string[] = (income?.linkedProfiles as string[]) || [];
    const all = listOf(profilesQ.data);
    return ids.map((pid) => all.find((p: any) => p.id === pid)?.name).filter(Boolean) as string[];
  }, [income, profilesQ.data]);

  const refresh = () => {
    queryClient.invalidateQueries({ queryKey: ["/api/incomes"] });
    queryClient.invalidateQueries({ queryKey: ["/api/paychecks"] });
  };
  const op = useMutation({
    mutationFn: async ({ path, body }: { path: string; body: any }) => (await apiRequest("POST", `/api/incomes/${id}/${path}`, body)).json(),
    onSuccess: (r: any, v) => {
      refresh();
      const msg = v.path === "received" ? (r?.already ? "Already recorded" : "Payment recorded") : v.path === "links" ? "Links saved"
        : v.path === "status" ? (v.body.status === "active" ? "Resumed" : v.body.status === "paused" ? "Paused" : "Ended") : "Saved";
      toast({ title: msg });
    },
    onError: (e: Error) => toast({ title: "Couldn't save", description: e.message, variant: "destructive" }),
  });
  const del = useMutation({
    mutationFn: async () => apiRequest("DELETE", `/api/incomes/${id}`),
    onSuccess: () => { refresh(); toast({ title: "Income source deleted" }); navigate("/finance"); },
    onError: (e: Error) => toast({ title: "Couldn't delete", description: e.message, variant: "destructive" }),
  });

  const [recvAmount, setRecvAmount] = useState("");
  const [recvDay, setRecvDay] = useState(today);
  const [stopDay, setStopDay] = useState(today);
  const [editing, setEditing] = useState(false);
  const [terms, setTerms] = useState({ frequency: "", annual: "", rate: "", hours: "", variable: false, kind: "" });

  const failed = incomesQ.isError || paychecksQ.isError;
  if (failed) {
    return (
      <Shell onBack={() => navigate("/finance")}>
        <div className="rounded-xl border border-destructive/40 p-4 text-sm" data-testid="income-detail-error">
          Couldn't load this income source.{" "}
          <Button size="sm" variant="outline" className="ml-2 h-7" onClick={() => { incomesQ.refetch(); paychecksQ.refetch(); }}>Retry</Button>
        </div>
      </Shell>
    );
  }
  if (incomesQ.isLoading || paychecksQ.isLoading) {
    return <Shell onBack={() => navigate("/finance")}><Skeleton className="h-40 w-full rounded-xl" /><p className="sr-only">Loading…</p></Shell>;
  }
  if (!income || !view) {
    return <Shell onBack={() => navigate("/finance")}><p className="text-sm text-muted-foreground" data-testid="income-detail-missing">This income source no longer exists.</p></Shell>;
  }

  const statusTone = view.status === "active" ? "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400" : view.status === "paused" ? "bg-amber-500/15 text-amber-600" : "bg-muted text-muted-foreground";
  const stated = view.annualSalary ? `${formatMoney(view.annualSalary)} a year`
    : view.hourly ? `${formatMoney(view.hourly.rate)}/hour · ${view.hourly.hoursPerWeek} h/week` : null;

  const startEdit = () => {
    setTerms({
      frequency: String(income.frequency || "monthly"),
      annual: view.annualSalary ? String(view.annualSalary) : "",
      rate: view.hourly ? String(view.hourly.rate) : "",
      hours: view.hourly ? String(view.hourly.hoursPerWeek) : "",
      variable: view.variable,
      kind: view.kind,
    });
    setEditing(true);
  };
  const saveTerms = () => {
    const body: any = { variable: terms.variable, kind: terms.kind || undefined };
    if (terms.frequency && terms.frequency !== income.frequency) body.frequency = terms.frequency;
    if (terms.annual) body.annual = Number(terms.annual);
    else if (terms.rate || terms.hours) { body.hourlyRate = Number(terms.rate); body.hoursPerWeek = Number(terms.hours); }
    op.mutate({ path: "terms", body }, { onSuccess: () => setEditing(false) });
  };

  return (
    <Shell onBack={() => navigate("/finance")}>
      {/* Header */}
      <div className="bubble p-4 space-y-3" data-testid="income-detail">
        <div className="flex items-start gap-3">
          <div className="h-10 w-10 rounded-xl bg-emerald-500/15 flex items-center justify-center shrink-0"><TrendingUp className="h-5 w-5 text-emerald-500" /></div>
          <div className="min-w-0 flex-1">
            <p className="micro-label text-muted-foreground">Income source · {view.kindLabel}</p>
            <h1 className="text-lg font-bold truncate">{view.name}</h1>
            <div className="flex flex-wrap items-center gap-1.5 mt-1 text-[11px]">
              <span className={`rounded-full px-2 py-0.5 font-semibold capitalize ${statusTone}`} data-testid="income-status">{view.status}{view.stopDay && view.status !== "active" ? ` · ${formatFullDate(view.stopDay)}` : ""}</span>
              <Badge variant="secondary">{view.scheduleLabel}</Badge>
              {view.variable && <Badge variant="outline">Varies</Badge>}
              <span className="text-muted-foreground">{owners.length ? owners.join(", ") : "Yours"}</span>
            </div>
          </div>
        </div>
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
          <Figure label={view.variable ? "Per payment (est.)" : "Per payment"} value={formatMoney(view.perPayment)} />
          <Figure label="Per month" value={view.status === "active" && view.monthly ? formatMoney(view.monthly) : "—"} />
          <Figure label="Per year" value={view.yearly ? formatMoney(view.yearly) : "—"} hint={stated} />
          <Figure label="Next payment" value={view.nextPayDay ? formatFullDate(view.nextPayDay) : view.status === "active" ? "—" : "None"} testId="income-next-pay" />
        </div>
        <p className="text-[11px] text-muted-foreground">
          {view.startDay ? `Since ${formatFullDate(view.startDay)}` : "No first pay day on record"}
          {view.stopDay ? ` · ${view.status === "ended" || view.stopDay <= today ? (view.status === "paused" ? "paused" : "ended") : "stops"} ${formatFullDate(view.stopDay)}` : ""}
        </p>
        {/* Received — money that arrived, in the month it arrived (shared/income-ledger). */}
        <div className="grid grid-cols-3 gap-2" data-testid="income-received-totals">
          <Figure label="Received this month" value={formatMoney(view.received.month)} testId="income-received-month" />
          <Figure label="This year" value={formatMoney(view.received.year)} hint={view.yearToDate.assumed ? `${formatMoney(view.yearToDate.assumed)} overdue, not confirmed` : null} />
          <Figure label="All time" value={formatMoney(view.received.allTime)} />
        </div>
      </div>

      {/* Where it lands and what it comes from */}
      <IncomeLinksCard income={income} accountId={view.accountId} linkIds={view.linkIds} profiles={listOf(profilesQ.data)}
        saving={op.isPending} onSave={(body) => op.mutate({ path: "links", body })} />

      {/* Upcoming payments */}
      <div className="bubble p-4 space-y-2">
        <h2 className="text-sm font-semibold">Upcoming payments</h2>
        {view.upcoming.length === 0
          ? <p className="text-xs text-muted-foreground">{view.status === "active" ? "No pay day scheduled ahead." : "None — this source is " + view.status + "."}</p>
          : <ul className="divide-y divide-border/30" data-testid="income-upcoming">{view.upcoming.map((r) => <IncomePaymentRow key={r.key} row={r} />)}</ul>}
      </div>

      {/* Record a payment */}
      <div className="bubble p-4 space-y-2">
        <h2 className="text-sm font-semibold">Record a payment received</h2>
        <div className="flex flex-wrap items-end gap-2">
          <div className="space-y-1"><Label className="text-[11px]">Amount</Label>
            <Input className="h-8 w-32" inputMode="decimal" placeholder={String(view.perPayment)} value={recvAmount} onChange={(e) => setRecvAmount(e.target.value)} data-testid="income-received-amount" /></div>
          <div className="space-y-1"><Label className="text-[11px]">Day</Label>
            <Input className="h-8 w-40" type="date" value={recvDay} onChange={(e) => setRecvDay(e.target.value)} /></div>
          <Button size="sm" className="h-8" disabled={op.isPending || !/^\d{4}-\d{2}-\d{2}$/.test(recvDay)}
            onClick={() => op.mutate({ path: "received", body: { day: recvDay, amount: recvAmount ? Number(recvAmount) : undefined } }, { onSuccess: () => setRecvAmount("") })}
            data-testid="income-record-received">
            {op.isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <CheckCircle2 className="h-3.5 w-3.5 mr-1" />} Received
          </Button>
        </div>
      </div>

      {/* Pay terms */}
      <div className="bubble p-4 space-y-2">
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-semibold">Pay terms</h2>
          {!editing && <Button size="sm" variant="outline" className="h-7 text-xs" onClick={startEdit} data-testid="income-edit-terms">Edit</Button>}
        </div>
        {!editing ? (
          <p className="text-xs text-muted-foreground">{stated ? `${stated}, paid ${view.scheduleLabel.toLowerCase()}` : `${formatMoney(view.perPayment)}, ${view.scheduleLabel.toLowerCase()}`}{view.variable ? " · amount varies" : ""}</p>
        ) : (
          <div className="space-y-2">
            <div className="grid grid-cols-2 gap-2">
              <div className="space-y-1"><Label className="text-[11px]">Paid</Label>
                <select className="h-8 w-full rounded-md border bg-background px-2 text-sm" value={terms.frequency} onChange={(e) => setTerms({ ...terms, frequency: e.target.value })}>
                  {SCHEDULES.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
                </select></div>
              <div className="space-y-1"><Label className="text-[11px]">Kind</Label>
                <select className="h-8 w-full rounded-md border bg-background px-2 text-sm" value={terms.kind} onChange={(e) => setTerms({ ...terms, kind: e.target.value })}>
                  {INCOME_KINDS.map((k) => <option key={k} value={k}>{INCOME_KIND_LABELS[k]}</option>)}
                </select></div>
              <div className="space-y-1"><Label className="text-[11px]">Salary per year</Label>
                <Input className="h-8" inputMode="decimal" value={terms.annual} onChange={(e) => setTerms({ ...terms, annual: e.target.value, rate: "", hours: "" })} data-testid="income-terms-annual" /></div>
              <div className="grid grid-cols-2 gap-1">
                <div className="space-y-1"><Label className="text-[11px]">$/hour</Label><Input className="h-8" inputMode="decimal" value={terms.rate} onChange={(e) => setTerms({ ...terms, rate: e.target.value, annual: "" })} /></div>
                <div className="space-y-1"><Label className="text-[11px]">h/week</Label><Input className="h-8" inputMode="decimal" value={terms.hours} onChange={(e) => setTerms({ ...terms, hours: e.target.value, annual: "" })} /></div>
              </div>
            </div>
            <label className="flex items-center gap-2 text-xs"><input type="checkbox" checked={terms.variable} onChange={(e) => setTerms({ ...terms, variable: e.target.checked })} /> The amount varies (it is an estimate)</label>
            <p className="text-[11px] text-muted-foreground">A yearly salary or an hourly rate sets each payment from the schedule.</p>
            <div className="flex gap-2">
              <Button size="sm" className="h-7 text-xs" disabled={op.isPending} onClick={saveTerms} data-testid="income-terms-save">Save</Button>
              <Button size="sm" variant="ghost" className="h-7 text-xs" onClick={() => setEditing(false)}>Cancel</Button>
            </div>
          </div>
        )}
      </div>

      {/* Payments */}
      <div className="bubble p-4 space-y-2">
        <h2 className="text-sm font-semibold">Payments</h2>
        <p className="text-[11px] text-muted-foreground">Each payment can be confirmed, corrected, skipped or reopened on its own; the schedule above does not change.</p>
        {view.history.length === 0 ? (
          <p className="text-xs text-muted-foreground">No pay days yet.</p>
        ) : (
          <ul className="divide-y divide-border/30" data-testid="income-history">
            {view.history.map((r) => <IncomePaymentRow key={r.key} row={r} />)}
          </ul>
        )}
      </div>

      {/* Manage */}
      <div className="bubble p-4 space-y-2">
        <h2 className="text-sm font-semibold">Manage</h2>
        <div className="flex flex-wrap items-end gap-2">
          {view.status === "active" ? (
            <>
              <div className="space-y-1"><Label className="text-[11px]">From</Label>
                <Input className="h-8 w-40" type="date" value={stopDay} onChange={(e) => setStopDay(e.target.value)} /></div>
              <Button size="sm" variant="outline" className="h-8" disabled={op.isPending || !/^\d{4}-\d{2}-\d{2}$/.test(stopDay)} onClick={() => op.mutate({ path: "status", body: { status: "paused", day: stopDay } })} data-testid="income-pause">
                <Pause className="h-3.5 w-3.5 mr-1" /> Pause</Button>
              <Button size="sm" variant="outline" className="h-8" disabled={op.isPending || !/^\d{4}-\d{2}-\d{2}$/.test(stopDay)}
                onClick={() => arm.confirm("end", () => op.mutate({ path: "status", body: { status: "ended", day: stopDay } }))} data-testid="income-end">
                <Square className="h-3.5 w-3.5 mr-1" /> {arm.isArmed("end") ? "Tap again to end" : "End"}</Button>
            </>
          ) : (
            <Button size="sm" variant="outline" className="h-8" disabled={op.isPending} onClick={() => op.mutate({ path: "status", body: { status: "active" } })} data-testid="income-resume">
              <Play className="h-3.5 w-3.5 mr-1" /> Resume</Button>
          )}
          <Button size="sm" variant="outline" className="h-8 text-destructive" disabled={del.isPending}
            onClick={() => arm.confirm("delete", () => del.mutate())} data-testid="income-delete">
            <Trash2 className="h-3.5 w-3.5 mr-1" /> {arm.isArmed("delete") ? "Tap again to delete" : "Delete"}</Button>
        </div>
        <p className="text-[11px] text-muted-foreground">Pausing or ending keeps every payment already received; it only stops future pay days from counting.</p>
      </div>
    </Shell>
  );
}

function Shell({ children, onBack }: { children: React.ReactNode; onBack: () => void }) {
  return (
    <div className="max-w-2xl mx-auto px-4 py-4 space-y-3">
      <button type="button" onClick={onBack} className="flex items-center gap-1 text-xs text-muted-foreground" data-testid="income-detail-back">
        <ArrowLeft className="h-3.5 w-3.5" /> Finance
      </button>
      {children}
    </div>
  );
}

function Figure({ label, value, hint, testId }: { label: string; value: string; hint?: string | null; testId?: string }) {
  return (
    <div className="rounded-xl border border-border/40 px-3 py-2 min-w-0" data-testid={testId}>
      <p className="micro-label text-muted-foreground truncate">{label}</p>
      <p className="text-sm font-bold tabular-nums truncate">{value}</p>
      {hint && <p className="text-[11px] text-muted-foreground truncate">{hint}</p>}
    </div>
  );
}

/** The destination account and the assets / employers / businesses the income comes from. */
function IncomeLinksCard({ income, accountId, linkIds, profiles, saving, onSave }: {
  income: IncomeSourceInput; accountId: string | null; linkIds: string[]; profiles: any[];
  saving: boolean; onSave: (body: { accountId?: string | null; linkIds?: string[] }) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [acct, setAcct] = useState<string>(accountId ?? "");
  const [links, setLinks] = useState<string[]>(linkIds);
  const accounts = profiles.filter((p: any) => p.type === "account");
  const linkable = profiles.filter((p: any) => p.type !== "account" && p.type !== "self" && p.id !== (income as any).id);
  const name = (id: string) => profiles.find((p: any) => p.id === id)?.name || "A removed record";
  return (
    <div className="bubble p-4 space-y-2" data-testid="income-links">
      <div className="flex items-center justify-between">
        <h2 className="text-sm font-semibold">Paid into · comes from</h2>
        {!editing && <Button size="sm" variant="outline" className="h-7 text-xs" onClick={() => { setAcct(accountId ?? ""); setLinks(linkIds); setEditing(true); }} data-testid="income-links-edit">Edit</Button>}
      </div>
      {!editing ? (
        <div className="text-xs space-y-1">
          <p><span className="text-muted-foreground">Paid into: </span>{accountId ? name(accountId) : <span className="text-muted-foreground">+ Add an account</span>}</p>
          <p><span className="text-muted-foreground">Comes from: </span>{linkIds.length ? linkIds.map(name).join(", ") : <span className="text-muted-foreground">+ Link an asset, employer or business</span>}</p>
        </div>
      ) : (
        <div className="space-y-2 text-xs">
          <div className="space-y-1"><Label className="text-[11px]">Paid into</Label>
            <select className="h-8 w-full rounded-md border bg-background px-2 text-sm" value={acct} onChange={(e) => setAcct(e.target.value)} data-testid="income-links-account">
              <option value="">No account</option>
              {accounts.map((a: any) => <option key={a.id} value={a.id}>{a.name}</option>)}
            </select>
            {accounts.length === 0 && <p className="text-[11px] text-muted-foreground">No accounts yet — add one under Finance or Assets.</p>}
          </div>
          <div className="space-y-1"><Label className="text-[11px]">Comes from</Label>
            <div className="max-h-40 overflow-y-auto rounded-md border p-2 space-y-1">
              {linkable.length === 0 ? <p className="text-muted-foreground">Nothing to link yet.</p> : linkable.map((p: any) => (
                <label key={p.id} className="flex items-center gap-2">
                  <input type="checkbox" checked={links.includes(p.id)} onChange={(e) => setLinks(e.target.checked ? [...links, p.id] : links.filter((x) => x !== p.id))} />
                  <span>{p.name}</span><span className="text-muted-foreground">· {String(p.type)}</span>
                </label>
              ))}
            </div>
          </div>
          <div className="flex gap-2">
            <Button size="sm" className="h-7 text-xs" disabled={saving} onClick={() => { onSave({ accountId: acct || null, linkIds: links }); setEditing(false); }} data-testid="income-links-save">Save</Button>
            <Button size="sm" variant="ghost" className="h-7 text-xs" onClick={() => setEditing(false)}>Cancel</Button>
          </div>
        </div>
      )}
    </div>
  );
}
