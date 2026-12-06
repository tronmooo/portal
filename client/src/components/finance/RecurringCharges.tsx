/**
 * Recurring charges the bank shows, each tied to the person's own bills.
 *
 * Owner, 2026-12-06: pressing "Save as subscription" on Anytime Fitness made a
 * card reading "No balance set · No due date", and there was no way to say
 * "this charge IS the bill I already have". A charge is now linked to an
 * existing bill, added as a complete bill (amount, how often, next date), or
 * set aside — the rules are `shared/bank-recurring.ts`, the write is
 * `POST /api/finance/recurring-links`. Opening this list writes nothing.
 */
import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Link } from "wouter";
import { Check, Link2, Loader2, Plus, Repeat, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useToast } from "@/hooks/use-toast";
import { apiRequest, queryClient, BROWSER_TIMEZONE } from "@/lib/queryClient";
import { formatMinor } from "@shared/money";
import { formatMoneyCents as money } from "@/lib/format";
import { getUserToday } from "@shared/timezone";
import type { RecurringGroup } from "@shared/finance-calc";
import {
  billDraftFromCharge, chargeStatus, parseRecurringLinks,
  type BillForMatch, type ChargeStatus, type RecurringChoice,
} from "@shared/bank-recurring";

const LINKS_KEY = ["/api/finance/recurring-links"] as const;
const BILLS_KEY = ["/api/obligations", "bank-recurring"] as const;

function fmtDay(d: string | null | undefined): string {
  if (!d) return "";
  const t = new Date(`${String(d).slice(0, 10)}T00:00:00`);
  return isNaN(t.getTime()) ? "" : t.toLocaleDateString("en-US", { month: "short", day: "numeric" });
}


function billLine(b: BillForMatch): string {
  const parts = [Number(b.amount) > 0 ? `${money(Number(b.amount))} · ${b.frequency || "monthly"}` : "No amount yet"];
  if (b.nextDueDate) parts.push(`next ${fmtDay(b.nextDueDate)}`);
  return parts.join(" · ");
}

export function RecurringList({ groups, testId }: { groups: RecurringGroup[]; testId?: string }) {
  const { toast } = useToast();
  const [open, setOpen] = useState<RecurringGroup | null>(null);
  const today = getUserToday(BROWSER_TIMEZONE);

  const linksQ = useQuery({
    queryKey: LINKS_KEY,
    queryFn: () => apiRequest("GET", "/api/finance/recurring-links").then((r) => r.json()).then(parseRecurringLinks),
    refetchOnWindowFocus: false,
    retry: 1,
  });
  const billsQ = useQuery<BillForMatch[]>({
    queryKey: BILLS_KEY,
    queryFn: async () => {
      const rows = await apiRequest("GET", "/api/obligations").then((r) => r.json());
      // A response that is not the list is a failure, never "no bills" (Rule 7).
      if (!Array.isArray(rows)) throw new Error("Unexpected bills response");
      return rows.map((o: any) => ({ id: o.id, name: o.name, amount: Number(o.amount) || 0, frequency: o.frequency ?? null, nextDueDate: o.nextDueDate || null, status: o.status ?? null }));
    },
    refetchOnWindowFocus: false,
    retry: 1,
  });

  const choose = useMutation({
    mutationFn: async (v: { g: RecurringGroup; choice: RecurringChoice }) => {
      const res = await apiRequest("POST", "/api/finance/recurring-links", { key: v.g.key, ...v.choice });
      return res.json() as Promise<{ bill: BillForMatch | null; created: boolean; filled: string[] }>;
    },
    onSuccess: (out, v) => {
      queryClient.invalidateQueries({ queryKey: LINKS_KEY });
      queryClient.invalidateQueries({ queryKey: ["/api/obligations"] });
      queryClient.invalidateQueries({ queryKey: ["/api/profiles"] });
      queryClient.invalidateQueries({ queryKey: ["/api/dashboard-enhanced"] });
      setOpen(null);
      const name = out.bill?.name ?? v.g.merchantName;
      if (v.choice.action === "create") toast({ title: out.created ? "Added to your bills" : "Linked to your bill", description: `${name} · ${out.bill ? billLine(out.bill) : ""}` });
      else if (v.choice.action === "link") toast({ title: `Linked to ${name}`, description: out.filled.length ? "Its missing details were filled in from the bank's charge." : "Future charges will count as this bill's payment." });
      else if (v.choice.action === "exclude") toast({ title: "Set aside", description: `${v.g.merchantName} is not treated as a bill.` });
      else toast({ title: "Link removed" });
    },
    onError: (e: any) => toast({ title: "Couldn't save that", description: String(e?.message || "").replace(/^\d+:\s*/, "") || "Try again.", variant: "destructive" }),
  });

  const ready = !!linksQ.data && !!billsQ.data;
  const failed = !ready && (linksQ.isError || billsQ.isError);
  const statusOf = (g: RecurringGroup): ChargeStatus | null => (ready ? chargeStatus(g, linksQ.data!, billsQ.data!) : null);
  const busyKey = choose.isPending ? choose.variables?.g.key : null;

  return (
    <div className="bubble p-4" style={{ ["--accent-hsl" as any]: "275 65% 52%" }} data-testid={testId}>
      <div className="flex items-center gap-2 mb-3">
        <span className="medallion medallion-sm" aria-hidden="true"><Repeat className="h-4 w-4" /></span>
        <div className="min-w-0">
          <h3 className="text-sm font-semibold tracking-tight">Recurring charges from your bank</h3>
          <p className="text-xs text-muted-foreground">Link each to a bill you have, or add it. Nothing is saved until you choose.</p>
        </div>
      </div>

      {failed && (
        <div className="mb-3 flex items-center justify-between gap-2 rounded-lg border border-destructive/30 px-3 py-2 text-xs" data-testid="recurring-load-error">
          <span>Couldn't load your bills, so these can't be matched yet.</span>
          <Button size="sm" variant="outline" className="h-7 text-[11px]" onClick={() => { linksQ.refetch(); billsQ.refetch(); }}>Retry</Button>
        </div>
      )}

      <ul className="space-y-2.5">
        {groups.slice(0, 10).map((g) => {
          const st = statusOf(g);
          const busy = busyKey === g.key;
          return (
            <li key={g.key} className="flex items-center justify-between gap-2" data-testid={`recurring-${g.key}`}>
              <div className="min-w-0">
                <p className="text-sm font-medium truncate">{g.merchantName}</p>
                <p className="text-[11px] text-muted-foreground">
                  {formatMinor(g.typicalAmount, g.currency)} · {g.cadence} · {g.occurrences} charges
                  {g.nextExpectedDate && ` · next ~${fmtDay(g.nextExpectedDate)}`}
                </p>
                {st?.state === "linked" && (
                  <p className="text-[11px] mt-0.5 flex items-center gap-1 min-w-0" data-testid={`recurring-linked-${g.key}`}>
                    <Check className="h-3 w-3 shrink-0 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
                    <Link href={`/profiles/${st.bill.id}`} className="underline underline-offset-2 truncate">
                      {st.by === "choice" ? "Linked to" : "Your bill:"} {st.bill.name}
                    </Link>
                  </p>
                )}
                {st?.state === "excluded" && <p className="text-[11px] mt-0.5 text-muted-foreground" data-testid={`recurring-excluded-${g.key}`}>Not a bill</p>}
              </div>
              {busy ? <Loader2 className="h-4 w-4 animate-spin shrink-0" aria-label="Saving" />
                : !st ? (failed ? null : <span className="text-[11px] text-muted-foreground shrink-0">Loading…</span>)
                : st.state === "linked" && st.needsDetails ? (
                  <Button size="sm" variant="outline" className="h-7 text-[11px] shrink-0" data-testid={`btn-recurring-fill-${g.key}`}
                    onClick={() => choose.mutate({ g, choice: { action: "link", billId: st.bill.id } })}>
                    Fill in amount &amp; date
                  </Button>
                ) : (
                  <Button size="sm" variant={st.state === "open" ? "outline" : "ghost"} className="h-7 text-[11px] shrink-0"
                    onClick={() => setOpen(g)} data-testid={`btn-recurring-choose-${g.key}`}>
                    {st.state === "open" ? "Link or add" : "Change"}
                  </Button>
                )}
            </li>
          );
        })}
      </ul>

      <Dialog open={!!open} onOpenChange={(o) => { if (!o) setOpen(null); }}>
        <DialogContent className="max-w-md" data-testid="recurring-choice-dialog">
          {open && ready && (() => {
            const g = open;
            const st = chargeStatus(g, linksQ.data!, billsQ.data!);
            const draft = billDraftFromCharge(g, today);
            const linkedId = st.state === "linked" ? st.bill.id : null;
            const suggested = st.state === "open" ? st.suggestions : [];
            const others = billsQ.data!.filter((b) => b.id !== linkedId && !suggested.some((s) => s.id === b.id))
              .sort((a, b) => a.name.localeCompare(b.name));
            const pending = choose.isPending;
            const BillButton = ({ b, hint }: { b: BillForMatch; hint?: string }) => (
              <button type="button" disabled={pending}
                className="w-full text-left rounded-lg border px-3 py-2 hover:bg-muted/60 disabled:opacity-50"
                onClick={() => choose.mutate({ g, choice: { action: "link", billId: b.id } })}
                data-testid={`recurring-link-bill-${b.id}`}>
                <span className="flex items-center justify-between gap-2">
                  <span className="text-sm font-medium truncate">{b.name}</span>
                  {hint && <span className="micro-label shrink-0">{hint}</span>}
                </span>
                <span className="block text-[11px] text-muted-foreground">{billLine(b)}</span>
              </button>
            );
            return (
              <>
                <DialogHeader>
                  <DialogTitle className="truncate">{g.merchantName}</DialogTitle>
                  <DialogDescription>
                    {formatMinor(g.typicalAmount, g.currency)} · {g.cadence} · {g.occurrences} charges seen at your bank
                  </DialogDescription>
                </DialogHeader>
                <div className="space-y-4 max-h-[60vh] overflow-y-auto">
                  {st.state === "linked" && (
                    <div className="rounded-lg bg-muted/50 px-3 py-2 text-xs" data-testid="recurring-current-link">
                      This charge counts as <span className="font-medium">{st.bill.name}</span>
                      {st.by === "name" ? " (matched by its name)." : "."}
                    </div>
                  )}
                  <section>
                    <h4 className="text-xs font-semibold mb-1.5 flex items-center gap-1.5"><Link2 className="h-3.5 w-3.5" aria-hidden="true" />Link to a bill you already have</h4>
                    {suggested.length + others.length === 0
                      ? <p className="text-xs text-muted-foreground">{linkedId ? "You have no other bills." : "You have no bills yet."}</p>
                      : (
                        <div className="space-y-1.5">
                          {suggested.map((b) => <BillButton key={b.id} b={b} hint="Likely match" />)}
                          {others.map((b) => <BillButton key={b.id} b={b} />)}
                        </div>
                      )}
                    <p className="text-[11px] text-muted-foreground mt-1.5">
                      The bill keeps its own amount, notes and history. The bank's charge is recorded as its payment, never as a second expense.
                    </p>
                  </section>
                  {st.state !== "linked" && (
                    <section>
                      <h4 className="text-xs font-semibold mb-1.5 flex items-center gap-1.5"><Plus className="h-3.5 w-3.5" aria-hidden="true" />Add it as a new bill</h4>
                      <Button className="w-full justify-between h-auto py-2" variant="outline" disabled={pending}
                        onClick={() => choose.mutate({ g, choice: { action: "create" } })} data-testid="recurring-create-bill">
                        <span className="text-sm font-medium truncate">{draft.name}</span>
                        <span className="text-[11px] text-muted-foreground shrink-0">{money(draft.amount)} · {draft.frequency} · next {fmtDay(draft.nextDueDate)}</span>
                      </Button>
                    </section>
                  )}
                  <section className="flex flex-wrap gap-2">
                    {st.state === "linked" && st.by === "choice" && (
                      <Button size="sm" variant="ghost" className="h-8 text-xs" disabled={pending}
                        onClick={() => choose.mutate({ g, choice: { action: "reopen" } })} data-testid="recurring-unlink">
                        Remove this link
                      </Button>
                    )}
                    {st.state === "excluded" ? (
                      <Button size="sm" variant="ghost" className="h-8 text-xs" disabled={pending}
                        onClick={() => choose.mutate({ g, choice: { action: "reopen" } })} data-testid="recurring-reopen">
                        Treat it as a bill again
                      </Button>
                    ) : (
                      <Button size="sm" variant="ghost" className="h-8 text-xs" disabled={pending}
                        onClick={() => choose.mutate({ g, choice: { action: "exclude" } })} data-testid="recurring-exclude">
                        <X className="h-3.5 w-3.5 mr-1" aria-hidden="true" />Not a bill
                      </Button>
                    )}
                  </section>
                </div>
              </>
            );
          })()}
        </DialogContent>
      </Dialog>
    </div>
  );
}
