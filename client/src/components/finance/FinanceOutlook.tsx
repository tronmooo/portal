/**
 * Two cards that exist only when the person's records support them (owner,
 * 2026-12-06: "The finance tab should be dynamic that it knows your data and
 * what your link data"):
 *  - Confirmed by your bank: this month's money out, split into what a bank
 *    row stands behind, what was entered by hand and what is only assumed —
 *    shown once bank rows have reached the ledger.
 *  - Safe to spend: cash today, less what is due before the next pay day,
 *    less the usual spending for those days — shown once a cash account exists.
 * Every figure is `shared/finance-outlook.ts` over the lists this page already
 * holds (Rule 1). Each card opens its explanation: Breakdown, Sources,
 * Calculation. Opening writes nothing (Rule 3); a list still loading draws no
 * card (Rule 7).
 */
import { useMemo, useState } from "react";
import { Link } from "wouter";
import { ShieldCheck, Wallet, ChevronRight, AlertTriangle } from "lucide-react";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { formatMoneyCents as money, parseLocalDate } from "@/lib/format";
import { safeToSpend, verifiedOutlook, type SafeToSpend, type VerifiedOutlook } from "@shared/finance-outlook";

export interface FinanceOutlookProps {
  today: string;
  expenses: any[] | undefined;
  obligations: any[] | undefined;
  incomes: any[] | undefined;
  paychecks: any[] | undefined;
  /** Profiles in the current scope (accounts are read from these). */
  profiles: any[] | undefined;
  /** The bills timeline's upcoming rows (bills and loan payments). */
  upcoming: any[] | undefined;
}

function day(d: string | null | undefined, weekday = false): string {
  const t = parseLocalDate(d || "");
  return t ? t.toLocaleDateString("en-US", weekday ? { weekday: "short", month: "short", day: "numeric" } : { month: "short", day: "numeric" }) : "";
}

function Rows({ rows }: { rows: Array<{ key: string; label: React.ReactNode; value: string; tone?: "minus" | "total" }> }) {
  return (
    <ul className="divide-y divide-border/60">
      {rows.map((r) => (
        <li key={r.key} className={`flex items-baseline justify-between gap-3 py-1.5 text-xs ${r.tone === "total" ? "font-semibold" : ""}`}>
          <span className="min-w-0 truncate">{r.label}</span>
          <span className="tabular-nums shrink-0">{r.tone === "minus" ? "− " : ""}{r.value}</span>
        </li>
      ))}
    </ul>
  );
}

function Part({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section>
      <h4 className="micro-label mb-1">{title}</h4>
      {children}
    </section>
  );
}

function VerifiedDialog({ v }: { v: VerifiedOutlook }) {
  const late = v.unconfirmedBills.filter((b) => b.noChargeFound);
  return (
    <>
      <DialogHeader>
        <DialogTitle>Confirmed by your bank</DialogTitle>
        <DialogDescription>Money out, {day(v.start)} – {day(v.end)}</DialogDescription>
      </DialogHeader>
      <div className="space-y-4 max-h-[65vh] overflow-y-auto" data-testid="verified-explain">
        <Part title="Breakdown">
          <Rows rows={[
            { key: "c", label: "Confirmed by a bank transaction", value: money(v.confirmed) },
            { key: "m", label: "Entered by you, not seen at the bank", value: money(v.manual) },
            { key: "a", label: "Bills assumed paid on their due day", value: money(v.assumed) },
            { key: "t", label: "Money out this month", value: money(v.out), tone: "total" },
          ]} />
        </Part>
        {v.unconfirmedBills.length > 0 && (
          <Part title="Bills not confirmed yet">
            <ul className="space-y-1.5" data-testid="verified-unconfirmed">
              {v.unconfirmedBills.map((b) => (
                <li key={`${b.billId}:${b.date}`} className="text-xs">
                  <Link href={`/profiles/${b.billId}`} className="flex items-baseline justify-between gap-3 rounded-md px-2 py-1.5 hover:bg-muted/60">
                    <span className="min-w-0">
                      <span className="font-medium">{b.name}</span>
                      <span className="text-muted-foreground"> · assumed paid {day(b.date)}{b.noChargeFound ? " · no bank charge found" : " · may still post"}</span>
                    </span>
                    <span className="tabular-nums shrink-0">{money(b.amount)}</span>
                  </Link>
                </li>
              ))}
            </ul>
            {late.length > 0 && (
              <p className="text-[11px] text-muted-foreground mt-1.5">
                A bill with no charge after {late.length === 1 ? "its" : "their"} due day may not have gone through, may be paid from an account that is not connected, or may be billed under another name. Open it to record or mark the payment.
              </p>
            )}
          </Part>
        )}
        <Part title="Sources">
          <p className="text-xs text-muted-foreground">Your expenses (those a bank transaction brought in or confirmed), your own entries, and your bills' due dates.</p>
        </Part>
        <Part title="Calculation">
          <p className="text-xs text-muted-foreground">
            {money(v.confirmed)} confirmed ÷ {money(v.out)} out{v.pct != null ? ` = ${v.pct}%` : ""}. An amount you entered yourself is real spending; it just has no bank row behind it.
          </p>
        </Part>
      </div>
    </>
  );
}

function SafeDialog({ s }: { s: SafeToSpend }) {
  return (
    <>
      <DialogHeader>
        <DialogTitle>Safe to spend</DialogTitle>
        <DialogDescription>
          Through {day(s.through, true)}{s.nextPayDay ? ` — the day before ${s.nextPayName || "your next pay"} (${day(s.nextPayDay)})` : " — no pay day is scheduled, so this looks two weeks ahead"}
        </DialogDescription>
      </DialogHeader>
      <div className="space-y-4 max-h-[65vh] overflow-y-auto" data-testid="safe-explain">
        <Part title="Breakdown">
          <Rows rows={[
            ...s.accounts.map((a) => ({
              key: `a:${a.id}`,
              label: <Link href={`/profiles/${a.id}`} className="underline underline-offset-2">{a.name}{a.asOf ? <span className="text-muted-foreground no-underline"> · as of {day(a.asOf)}</span> : null}</Link>,
              value: money(a.balance),
            })),
            { key: "cash", label: "Cash today", value: money(s.cash), tone: "total" as const },
          ]} />
        </Part>
        <Part title={`Due before then (${s.bills.length})`}>
          {s.bills.length === 0
            ? <p className="text-xs text-muted-foreground">Nothing is due in these {s.days} days.</p>
            : <Rows rows={s.bills.map((b) => ({
                key: `b:${b.billId}:${b.date}`,
                label: <Link href={`/profiles/${b.billId}`} className="underline underline-offset-2">{b.name} <span className="text-muted-foreground no-underline">· {day(b.date)}</span></Link>,
                value: money(b.amount), tone: "minus" as const,
              }))} />}
        </Part>
        <Part title="Usual spending">
          {s.usualPerDay == null
            ? <p className="text-xs text-muted-foreground">Not enough spending history yet ({s.usualDaysOfHistory} of 14 days) to estimate everyday spending, so nothing is subtracted for it.</p>
            : <Rows rows={[{ key: "u", label: `${money(s.usualPerDay)} a day × ${s.days} days`, value: money(s.usualTotal), tone: "minus" }]} />}
        </Part>
        <Part title="Sources">
          <p className="text-xs text-muted-foreground">
            Your checking, savings and cash accounts; the bills and loan payments on your timeline; your expenses over the last {Math.min(90, s.usualDaysOfHistory)} days (bill and loan payments left out — they are counted by their own dates).
          </p>
        </Part>
        <Part title="Calculation">
          <p className="text-xs text-muted-foreground" data-testid="safe-calculation">
            {money(s.cash)} − {money(s.billsTotal)} due − {money(s.usualTotal)} usual spending = <span className="font-semibold text-foreground">{money(s.amount)}</span>
          </p>
        </Part>
      </div>
    </>
  );
}

export function FinanceOutlook(p: FinanceOutlookProps) {
  const [open, setOpen] = useState<"verified" | "safe" | null>(null);
  const inputs = useMemo(() => ({
    incomes: p.incomes, paychecks: p.paychecks, expenses: p.expenses, obligations: p.obligations, profiles: p.profiles, today: p.today,
  }), [p.incomes, p.paychecks, p.expenses, p.obligations, p.profiles, p.today]);
  // Every list must have loaded: one still on its way is not an empty one.
  const loaded = Array.isArray(p.expenses) && Array.isArray(p.obligations) && Array.isArray(p.incomes) && Array.isArray(p.paychecks);
  const verified = useMemo(() => (loaded ? verifiedOutlook(inputs as any) : null), [loaded, inputs]);
  const safe = useMemo(() => (loaded && Array.isArray(p.profiles) && Array.isArray(p.upcoming) ? safeToSpend({ ...(inputs as any), upcoming: p.upcoming }) : null), [loaded, inputs, p.profiles, p.upcoming]);
  if (!verified && !safe) return null;
  const late = verified?.unconfirmedBills.filter((b) => b.noChargeFound).length ?? 0;

  return (
    <div className={`grid gap-3 ${verified && safe ? "sm:grid-cols-2" : ""}`} data-testid="finance-outlook">
      {safe && (
        <button type="button" onClick={() => setOpen("safe")} className="bubble p-4 text-left w-full" style={{ ["--accent-hsl" as any]: "160 60% 40%" }} data-testid="card-safe-to-spend">
          <span className="flex items-center gap-2">
            <span className="medallion medallion-sm" aria-hidden="true"><Wallet className="h-4 w-4" /></span>
            <span className="micro-label">Safe to spend</span>
            <ChevronRight className="h-4 w-4 ml-auto text-muted-foreground/60" aria-hidden="true" />
          </span>
          <span className={`block mt-2 text-2xl font-semibold tabular-nums ${safe.amount < 0 ? "text-destructive" : ""}`} data-testid="safe-amount">{money(safe.amount)}</span>
          <span className="block text-xs text-muted-foreground mt-0.5">
            {safe.nextPayDay ? `until ${day(safe.nextPayDay, true)}, your next pay day` : `for the next ${safe.days} days`}
            {safe.bills.length > 0 ? ` · after ${safe.bills.length} bill${safe.bills.length === 1 ? "" : "s"} (${money(safe.billsTotal)})` : ""}
          </span>
        </button>
      )}
      {verified && (
        <button type="button" onClick={() => setOpen("verified")} className="bubble p-4 text-left w-full" style={{ ["--accent-hsl" as any]: "215 70% 50%" }} data-testid="card-verified">
          <span className="flex items-center gap-2">
            <span className="medallion medallion-sm" aria-hidden="true"><ShieldCheck className="h-4 w-4" /></span>
            <span className="micro-label">Confirmed by your bank</span>
            <ChevronRight className="h-4 w-4 ml-auto text-muted-foreground/60" aria-hidden="true" />
          </span>
          <span className="block mt-2 text-2xl font-semibold tabular-nums" data-testid="verified-pct">{verified.pct == null ? "—" : `${verified.pct}%`}</span>
          <span className="block text-xs text-muted-foreground mt-0.5">
            {money(verified.confirmed)} of {money(verified.out)} out this month
          </span>
          {late > 0 && (
            <span className="mt-1.5 flex items-center gap-1 text-xs text-amber-600 dark:text-amber-400" data-testid="verified-late">
              <AlertTriangle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              {late} bill{late === 1 ? "" : "s"} assumed paid with no bank charge found
            </span>
          )}
        </button>
      )}
      <Dialog open={!!open} onOpenChange={(o) => { if (!o) setOpen(null); }}>
        <DialogContent className="max-w-md">
          {open === "verified" && verified && <VerifiedDialog v={verified} />}
          {open === "safe" && safe && <SafeDialog s={safe} />}
        </DialogContent>
      </Dialog>
    </div>
  );
}
