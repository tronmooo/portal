// ── Executive-briefing detail popups (2026-07-15 v2) ─────────────────────────
// Every stat tile / section row on the briefing opens one of these in place.
// v2 (user request): "more detailed, useful, and visually polished … not
// simple placeholder boxes". Each popup now shows what the item is, who it
// belongs to, its important dates, current status, related records, and REAL
// in-place actions (pay/skip/edit/delete/renew/dismiss) — not just nav links.
// TasksPopup/HabitsPopup already live in TaskHabitPopups.tsx.
import { ownerLabelForDatedItem } from "@shared/birthday-event";
import { useMemo, useState } from "react";
import { useLocation } from "wouter";
import { BubbleModal } from "@/components/ui/bubble-modal";
import { useMutation, useQuery } from "@tanstack/react-query";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { invalidateDomain } from "@/lib/cache-bus";
import { addMonthsClamped, addYearsClamped, toISODate } from "@shared/date-math";
import { useToast } from "@/hooks/use-toast";
import { useDocSnoozeMap } from "@/lib/docSnooze";
import { useDismissedAlerts } from "@/hooks/useDismissedAlerts";
import { alertIdsOfDateRow, isDateRowDismissed } from "@shared/alert-ids";
import { groupDocumentDates, countDocumentDateRecords } from "@shared/document-dates";
import { Button } from "@/components/ui/button";
import {
  Dialog, DialogContent, DialogHeader, DialogTitle,
  // (kept for the confirm dialogs below)
} from "@/components/ui/dialog";
import {
  AlertTriangle, ArrowRight, BellOff, CalendarDays, Check, ChevronDown,
  Clock, CreditCard, FileText, MapPin, Pencil, RefreshCw,
  Trash2, User,
  Receipt, Wifi, Phone, Music, Tv, Droplets, Zap, Car, ShieldCheck, Home,
  Flame, Dumbbell, Pill as PillIcon, Plus, CircleDollarSign, CheckCircle2,
  type LucideIcon,
} from "lucide-react";
import { QuickAddDialog } from "@/components/dashboard/quick-add/QuickAddDialog";
import { StatTile } from "@/components/tracker-detail";
import { EmptyState } from "@/components/ui/empty-state";
import { formatMoney } from "@/lib/format";
import { useProfileScope } from "@/hooks/useProfileScope";
import { useShowTestData } from "@/lib/showTestData";
import { isTestDataRow } from "@shared/test-data";
import { dateRuleVerbs } from "@shared/date-rules";
import { allBillsRows } from "@shared/bills-all-tab";
import { routeForEntity } from "@shared/entity-routes";
import { withTestDataParam, testDataKeyPart } from "@/lib/test-data-query";

// ── Shared date/format helpers ───────────────────────────────────────────────
function fmtDate(d?: string | null): string {
  const s = String(d || "").slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return s || "—";
  return new Date(s + "T00:00:00").toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
}
function fmtTime(iso?: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (isNaN(d.getTime())) return "";
  return d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}
/** "14:30" → "2:30 PM". Calendar rows store bare HH:MM strings, not ISO. */
export function fmtClock(t?: string | null): string {
  const m = /^(\d{1,2}):(\d{2})/.exec(String(t || ""));
  if (!m) return String(t || "");
  const h = parseInt(m[1], 10);
  return `${h % 12 || 12}:${m[2]} ${h >= 12 ? "PM" : "AM"}`;
}
/** "Expires in 7 days" / "Expires today" / "Expired 3 days ago" */
/**
 * The countdown on a dated record, phrased by what the date MEANS.
 *
 * This list is no longer expirations-only: a document's DUE date (a citation,
 * an invoice) belongs here too, and reading "Expires in 31 days" against a
 * parking ticket was wrong on the noun as well as unhelpful. The day count is
 * always the real remaining count — never a fixed window.
 */
function expiryLabel(daysUntil: number, ruleType?: string): string {
  const [future, past] = dateRuleVerbs((ruleType as any) || "expiration");
  if (daysUntil === 0) return `${future} today`;
  if (daysUntil === 1) return `${future} tomorrow`;
  if (daysUntil > 0) return `${future} in ${daysUntil} days`;
  const ago = Math.abs(daysUntil);
  return ago === 1 ? `${past} yesterday` : `${past} ${ago} days ago`;
}
function dueLabel(daysUntil: number): string {
  if (daysUntil === 0) return "Due today";
  if (daysUntil === 1) return "Due tomorrow";
  if (daysUntil > 0) return `Due in ${daysUntil} days`;
  const ago = Math.abs(daysUntil);
  return ago === 1 ? "1 day overdue" : `${ago} days overdue`;
}
const FREQ_LABEL: Record<string, string> = {
  weekly: "Weekly", biweekly: "Every 2 weeks", monthly: "Monthly",
  quarterly: "Quarterly", yearly: "Yearly", once: "One-time",
};
const FREQ_DAYS: Record<string, number> = { weekly: 7, biweekly: 14, monthly: 30, quarterly: 91, yearly: 365 };
function addFrequency(dateStr: string, freq: string, anchorDay?: number): string | null {
  const d = new Date(dateStr + "T00:00:00");
  if (isNaN(d.getTime())) return null;
  if (freq === "once") return null;
  // Month/year steps clamp to the target month's last day (shared/date-math)
  // instead of overflowing a "day 31" bill into the following month.
  if (freq === "monthly") return toISODate(addMonthsClamped(d, 1, anchorDay));
  if (freq === "quarterly") return toISODate(addMonthsClamped(d, 3, anchorDay));
  if (freq === "yearly") return toISODate(addYearsClamped(d, 1, anchorDay));
  d.setDate(d.getDate() + (FREQ_DAYS[freq] || 30));
  return d.toLocaleDateString("en-CA");
}

/** Owner names for a linkedProfiles list. Empty links = primary (Self). */
function useOwnerNames() {
  const { data: profiles = [] } = useQuery<any[]>({ queryKey: ["/api/profiles"], staleTime: 60_000 });
  const byId = useMemo(() => new Map((profiles || []).map((p: any) => [p.id, p])), [profiles]);
  const selfName = useMemo(() => (profiles || []).find((p: any) => p.type === "self")?.name, [profiles]);
  return {
    byId,
    names(linked?: string[] | null, fallbackToSelf = true): string {
      const ids = Array.isArray(linked) ? linked : [];
      const named = ids.map(id => byId.get(id)?.name).filter(Boolean);
      if (named.length > 0) return named.join(", ");
      return fallbackToSelf && selfName ? selfName : "";
    },
    nameOf(id?: string | null): string { return (id && byId.get(id)?.name) || ""; },
  };
}

// ── Shared shell + primitives ────────────────────────────────────────────────
// PopupShell is now BubbleModal — this file used to hand-roll a fourth popup
// header (a glowing dot, a bare icon, a 14px title) alongside the finance
// heroes, the ModalShell chip and the hub tabs' medallion. The signature is
// unchanged so the three popups below didn't move.
function PopupShell({ open, onClose, title, icon, accent, count, subtitle, footerLabel, footerHref, children }: {
  open: boolean; onClose: () => void; title: string; icon: any; accent: string;
  count?: number; subtitle?: string; footerLabel?: string; footerHref?: string; children: React.ReactNode;
}) {
  return (
    <BubbleModal
      open={open} onClose={onClose} title={title} icon={icon} accent={accent}
      count={count} subtitle={subtitle} footerLabel={footerLabel} footerHref={footerHref}
    >
      {children}
    </BubbleModal>
  );
}

/** Label/value detail rows — two columns at a readable 12px, one fact per row. */
type DetailRow = [React.ReactNode, React.ReactNode, string?] | false | null | undefined | "";
function DetailRows({ rows }: { rows: DetailRow[] }) {
  const shown = rows.filter(Boolean) as Array<[React.ReactNode, React.ReactNode, string?]>;
  return (
    <dl className="divide-y divide-border/30">
      {shown.map(([label, value, valueCls], i) => (
        <div key={i} className="flex items-baseline justify-between gap-3 py-1.5 text-[12px]">
          <dt className="text-muted-foreground shrink-0">{label}</dt>
          <dd className={`text-right min-w-0 break-words ${valueCls ?? "text-foreground"}`}>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

/** Tiny labelled chip for type/category/status metadata. */
function Chip({ children, tone }: { children: React.ReactNode; tone?: "neg" | "warn" | "pos" | "muted" }) {
  const cls = tone === "neg" ? "bg-red-500/10 text-red-500"
    : tone === "warn" ? "bg-amber-500/10 text-amber-600 dark:text-amber-400"
    : tone === "pos" ? "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400"
    : "bg-muted text-muted-foreground";
  return <span className={`inline-flex items-center gap-0.5 text-[11px] px-1.5 py-px rounded-full font-medium ${cls}`}>{children}</span>;
}

/** Pill action button for expanded cards, tinted with the popup's accent
 *  (--td-hs, set by BubbleModal and by BillsView); `danger` is always red. */
function ActionBtn({ label, icon: Icon, onClick, danger, disabled, testId }: {
  label: string; icon?: any; onClick: () => void; danger?: boolean; disabled?: boolean; testId?: string;
}) {
  const style: React.CSSProperties = danger
    ? { background: "hsl(0 72% 55% / 0.12)", color: "hsl(0 72% 55%)" }
    : { background: "hsl(var(--td-hs, 155 65%) var(--td-l, 45%) / 0.14)", color: "hsl(var(--td-hs, 155 65%) var(--td-l, 45%))" };
  return (
    <button type="button" onClick={onClick} disabled={disabled} data-testid={testId} style={style}
      className="pressable inline-flex items-center gap-1.5 h-8 px-3 rounded-full text-xs font-semibold whitespace-nowrap transition-[filter,opacity] hover:brightness-110 disabled:opacity-50">
      {Icon && <Icon className="h-3.5 w-3.5" />}{label}
    </button>
  );
}

/** Urgency colours shared by the document cards and their band headers. */
const URGENCY_HSL = { red: "0 72% 58%", amber: "38 92% 50%", none: "215 16% 52%" } as const;

/** Expandable detail card: a bubble-row with an urgency accent on its left
 *  edge (via --accent-hsl); tap to reveal detail + actions. */
function ExpandCard({ summary, urgentBorder, children, testId }: {
  summary: React.ReactNode; urgentBorder?: "red" | "amber"; children?: React.ReactNode; testId?: string;
}) {
  const [open, setOpen] = useState(false);
  const accent = URGENCY_HSL[urgentBorder ?? "none"];
  return (
    <div className="bubble-row relative overflow-hidden mb-1.5" style={{ ["--accent-hsl" as any]: accent }} data-testid={testId}>
      <span aria-hidden="true" className="absolute left-0 top-2.5 bottom-2.5 w-1 rounded-r-full" style={{ background: "hsl(var(--accent-hsl))" }} />
      <button type="button" onClick={() => setOpen(o => !o)} aria-expanded={children ? open : undefined} className="w-full text-left pl-4 pr-3 py-2.5">
        <div className="flex items-start gap-2">
          <div className="flex-1 min-w-0">{summary}</div>
          {children && <ChevronDown className={`h-4 w-4 mt-0.5 shrink-0 text-muted-foreground transition-transform ${open ? "rotate-180" : ""}`} aria-hidden="true" />}
        </div>
      </button>
      {open && children && <div className="pl-4 pr-3 pb-3 border-t border-border/30">{children}</div>}
    </div>
  );
}

const invalidateFinance = () => {
  // Cache bus: obligations domain covers /api/obligations + dashboard-enhanced
  // + stats + cashflow + loans/schedule. Bootstrap + timeline have no matching
  // domain entry, so they stay explicit.
  invalidateDomain("obligations");
  queryClient.invalidateQueries({ queryKey: ["/api/dashboard-bootstrap"] });
  queryClient.invalidateQueries({ queryKey: ["/api/calendar/timeline"] });
};

// ── Bills ────────────────────────────────────────────────────────────────────
// Redesigned 2026-08-13 to the user's reference mock: a four-stat header
// (Total Due · Due Soon · Overdue · Paid), filter chips, and icon rows with a
// status badge — each row expands in place into the full detail card
// (recurrence, owners, payment history, Mark-paid / Skip / Edit / Delete).
//
// Row source: enhanced.financeSnapshot.upcomingBills (30-day window), enriched
// from /api/obligations. The Paid tab is derived from obligation payments
// recorded this calendar month, so paying a bill anywhere moves it here.

/** Icon + tint for a bill, recognised from its name/category the way the mock
 *  draws them (wifi for internet, a droplet for water, …). Order matters:
 *  "Car Insurance" is a car before it is an insurance. */
const BILL_VISUALS: Array<[RegExp, LucideIcon, string]> = [
  [/internet|wifi|comcast|broadband|fiber|isp/i, Wifi, "199 89% 60%"],
  [/phone|mobile|verizon|t-?mobile|at&t|cellular/i, Phone, "155 65% 45%"],
  [/spotify|music|audible|podcast/i, Music, "141 73% 45%"],
  [/netflix|hulu|disney|hbo|stream|cable|tv/i, Tv, "262 70% 62%"],
  [/water|sewer/i, Droplets, "199 89% 60%"],
  [/electric|power|energy|pg&e|utilit/i, Zap, "48 96% 53%"],
  [/car|auto|vehicle/i, Car, "217 91% 65%"],
  [/insurance|coverage|policy/i, ShieldCheck, "217 91% 65%"],
  [/rent|mortgage|hoa|home/i, Home, "25 95% 58%"],
  [/gas|fuel|propane/i, Flame, "25 95% 58%"],
  [/gym|fitness|club/i, Dumbbell, "155 65% 45%"],
  [/medic|pharma|prescription|rx|health/i, PillIcon, "350 85% 62%"],
  [/loan|credit|card|debt/i, CreditCard, "0 72% 58%"],
];
function billVisual(name: any, category: any): { Icon: LucideIcon; hsl: string } {
  const hay = `${name || ""} ${category || ""}`;
  const hit = BILL_VISUALS.find(([re]) => re.test(hay));
  return hit ? { Icon: hit[1], hsl: hit[2] } : { Icon: Receipt, hsl: "155 65% 45%" };
}

/** One of the four headline tiles — the tracker popup's StatTile, so the Bills
 *  header reads like every other drill-down. `accent` is "H S% L%"; StatTile
 *  takes the "H S%" part and supplies its own theme-aware lightness. */
function BillStat({ icon, accent, label, value, sub, testId, i }: {
  icon: LucideIcon; accent: string; label: string; value: string; sub: string; testId?: string; i?: number;
}) {
  const hs = accent.trim().split(/\s+/).slice(0, 2).join(" ");
  return (
    <div className="min-w-0" data-testid={testId}>
      <StatTile label={label} value={value} basis={sub} icon={icon} hs={hs} i={i} />
    </div>
  );
}

/** A bill's status: a tone badge plus a short caption ("in 4 days"). */
function billStatus(status: string, daysUntil: number | null, paidDate?: string): { label: string; tone: string; sub: string } {
  let label = "Upcoming", tone = "bg-muted text-muted-foreground", sub = "";
  if (status === "paid") {
    label = "Paid"; tone = "bg-emerald-500/15 text-emerald-500";
    sub = paidDate ? fmtDate(paidDate) : "";
  } else if (status === "overdue" || (daysUntil != null && daysUntil < 0)) {
    label = "Overdue"; tone = "bg-red-500/15 text-red-500";
    const ago = Math.abs(daysUntil ?? 0);
    sub = ago === 1 ? "1 day overdue" : `${ago} days overdue`;
  } else if (daysUntil === 0) {
    label = "Due Today"; tone = "bg-amber-500/15 text-amber-500"; sub = "today";
  } else if (daysUntil != null && daysUntil <= 7) {
    label = "Due Soon"; tone = "bg-violet-500/15 text-violet-400";
    sub = daysUntil === 1 ? "tomorrow" : `in ${daysUntil} days`;
  } else if (daysUntil != null) {
    sub = `in ${daysUntil} days`;
  }
  return { label, tone, sub };
}

type BillFilter = "all" | "soon" | "overdue" | "paid";

const normName = (s: any) => String(s || "").toLowerCase().replace(/[^a-z0-9 ]+/g, " ").replace(/\s+/g, " ").trim();

/** Display-level bill dedupe: "Verizon Phone Bill payment" and "Phone Bill
 *  payment" at the same $86.50 are one bill entered twice. Collapses rows only
 *  when the amounts match exactly AND the normalized names match or nest —
 *  "rent the 1st" ($2,500) vs "rent" ($300) stays two rows for the user to
 *  reconcile. The row with the more specific (longer) name survives. */
export function dedupeBills(rows: any[]): any[] {
  const out: any[] = [];
  for (const b of rows || []) {
    const n = normName(b.name);
    const idx = out.findIndex(o => Number(o.amount) === Number(b.amount) && (() => {
      const m = normName(o.name);
      return m === n || (n && m && (m.includes(n) || n.includes(m)));
    })());
    if (idx === -1) out.push(b);
    else if (n.length > normName(out[idx].name).length) out[idx] = b;
  }
  return out;
}

/**
 * THE Bills UI (user rule 2026-08-13: one data type = one canonical UI).
 * Rendered full-page on /dashboard/obligations and inside BillsPopup from the
 * Executive tab — the same component, so there is exactly one Bills interface
 * in the app. `bills` may be passed by a caller that already holds the
 * (deduped, test-filtered) rows; without it the view fetches its own from the
 * scoped finance snapshot.
 */
export function BillsView({ bills, onViewAll }: { bills?: any[]; onViewAll?: () => void }) {
  const { toast } = useToast();
  const owners = useOwnerNames();
  // (navigation out of the view is the caller's business — see onViewAll)
  const scope = useProfileScope();
  const scopeParam = scope.mode === "selected" && scope.selectedIds.length > 0 ? `?profileIds=${scope.selectedIds.join(",")}` : "";
  const showTestData = useShowTestData();
  // Self-fetch fallback for the full-page route — same cache slot the
  // dashboard fills, so on the happy path this is a cache hit.
  const { data: enhanced } = useQuery<any>({
    queryKey: ["/api/dashboard-enhanced", scope.mode, ...scope.selectedIds, ...testDataKeyPart(showTestData)],
    queryFn: async () => (await apiRequest("GET", withTestDataParam(`/api/dashboard-enhanced${scopeParam}`, showTestData))).json(),
    enabled: bills === undefined,
    staleTime: 30_000,
  });
  const sourceBills = useMemo(
    () => bills ?? dedupeBills((enhanced?.financeSnapshot?.upcomingBills || [])
      .filter((b: any) => showTestData || !isTestDataRow(b?.name))),
    [bills, enhanced, showTestData]);
  const { data: obligationsRaw } = useQuery<any[]>({ queryKey: ["/api/obligations"], staleTime: 30_000 });
  const obById = useMemo(() => new Map((Array.isArray(obligationsRaw) ? obligationsRaw : []).map((o: any) => [o.id, o])), [obligationsRaw]);
  const [editId, setEditId] = useState<string | null>(null);
  const [editAmount, setEditAmount] = useState("");
  const [editDue, setEditDue] = useState("");
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [filter, setFilter] = useState<BillFilter>("all");
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [addOpen, setAddOpen] = useState(false);

  const payBill = useMutation({
    mutationFn: async (id: string) => { await apiRequest("POST", `/api/obligations/${id}/pay`, {}); },
    onSuccess: () => { toast({ title: "Payment recorded" }); invalidateFinance(); },
    onError: (e: any) => toast({ title: "Payment failed", description: e?.message, variant: "destructive" }),
  });
  const skipBill = useMutation({
    mutationFn: async (b: any) => {
      const due = String(b.dueDate || b.nextDueDate || "").slice(0, 10);
      await apiRequest("POST", `/api/obligation-occurrences/${b.id}:${due}/status`, { status: "skipped" });
    },
    onSuccess: () => { toast({ title: "Payment skipped", description: "This occurrence was skipped; the next one stays scheduled." }); invalidateFinance(); },
    onError: (e: any) => toast({ title: "Couldn't skip", description: e?.message, variant: "destructive" }),
  });
  // The row answers the tap. An edit or a delete used to show only after the
  // finance snapshot had been fetched again (~1.3 s on production, measured
  // 2026-11-24, while every other page changed at once). The change is drawn
  // into the lists this view reads straight away, the refetch that follows
  // confirms it, and a failed write puts the lists back as they were.
  const patchBillLists = (id: string, change: ((bill: any) => any) | null) => {
    const apply = (rows: any) => (Array.isArray(rows)
      ? (change ? rows.map((b: any) => (b?.id === id ? change(b) : b)) : rows.filter((b: any) => b?.id !== id))
      : rows);
    const before = [
      ...queryClient.getQueriesData<any>({ queryKey: ["/api/dashboard-enhanced"] }),
      ...queryClient.getQueriesData<any>({ queryKey: ["/api/obligations"], exact: true }),
    ];
    queryClient.setQueriesData<any>({ queryKey: ["/api/dashboard-enhanced"] }, (d: any) => (d?.financeSnapshot?.upcomingBills
      ? { ...d, financeSnapshot: { ...d.financeSnapshot, upcomingBills: apply(d.financeSnapshot.upcomingBills) } }
      : d));
    queryClient.setQueriesData<any>({ queryKey: ["/api/obligations"], exact: true }, (d: any) => apply(d));
    return () => { for (const [key, data] of before) queryClient.setQueryData(key, data); };
  };
  const editBill = useMutation({
    mutationFn: async (vars: { id: string; amount?: number; nextDueDate?: string }) => {
      const { id, ...body } = vars;
      await apiRequest("PATCH", `/api/obligations/${id}`, body);
    },
    onMutate: (vars) => {
      // Only the amount is drawn ahead: a changed date moves the row between
      // lists by rules the server owns.
      if (vars.amount === undefined) return { undo: undefined as undefined | (() => void) };
      setEditId(null);
      return { undo: patchBillLists(vars.id, (b) => ({ ...b, amount: vars.amount })) };
    },
    onSuccess: () => { toast({ title: "Bill updated" }); setEditId(null); invalidateFinance(); },
    onError: (e: any, _vars, ctx) => { ctx?.undo?.(); toast({ title: "Update failed", description: e?.message, variant: "destructive" }); },
  });
  const deleteBill = useMutation({
    mutationFn: async (id: string) => { await apiRequest("DELETE", `/api/obligations/${id}`); },
    onMutate: (id) => { setConfirmDeleteId(null); return { undo: patchBillLists(id, null) }; },
    onSuccess: () => { toast({ title: "Bill deleted" }); setConfirmDeleteId(null); invalidateFinance(); },
    onError: (e: any, _id, ctx) => { ctx?.undo?.(); toast({ title: "Delete failed", description: e?.message, variant: "destructive" }); },
  });

  const rows = useMemo(() => (sourceBills || []).slice().sort((a, b) => (a.daysUntil ?? 1e9) - (b.daysUntil ?? 1e9)), [sourceBills]);
  const monthStr = new Date().toLocaleDateString("en-CA").slice(0, 7);

  // Paid this month — from obligation payments, the same ledger Mark-as-paid
  // writes, so paying a bill anywhere moves it onto this tab immediately.
  const paidRows = useMemo(() => {
    const out: any[] = [];
    for (const o of (Array.isArray(obligationsRaw) ? obligationsRaw : [])) {
      const pays = (Array.isArray(o?.payments) ? o.payments : [])
        .filter((p: any) => String(p?.date || "").slice(0, 7) === monthStr)
        .sort((a: any, b: any) => String(b.date || "").localeCompare(String(a.date || "")));
      if (pays.length === 0) continue;
      out.push({
        id: o.id, name: o.name || "Bill",
        amount: Number(pays[0].amount ?? o.amount) || 0,
        paidTotal: pays.reduce((s: number, p: any) => s + (Number(p.amount) || 0), 0),
        paidDate: String(pays[0].date || "").slice(0, 10),
        category: o.category || o.kind, status: "paid", daysUntil: null,
        dueDate: o.nextDueDate,
      });
    }
    return out.sort((a, b) => String(b.paidDate).localeCompare(String(a.paidDate)));
  }, [obligationsRaw, monthStr]);

  const soonRows = rows.filter((b) => typeof b.daysUntil === "number" && b.daysUntil >= 0 && b.daysUntil <= 7);
  const overdueRows = rows.filter((b) => b.status === "overdue" || (typeof b.daysUntil === "number" && b.daysUntil < 0));
  const sum = (xs: any[], k = "amount") => xs.reduce((s, b) => s + (Number(b[k]) || 0), 0);
  const totalDue = sum(rows);
  const paidTotal = paidRows.reduce((s, b) => s + b.paidTotal, 0);
  const money = formatMoney;

  const FILTERS: Array<{ id: BillFilter; label: string; count?: number }> = [
    { id: "all", label: "All Bills" },
    { id: "soon", label: "Due Soon", count: soonRows.length },
    { id: "overdue", label: "Overdue", count: overdueRows.length },
    { id: "paid", label: "Paid", count: paidRows.length },
  ];
  // All Bills keeps a bill paid this month on the list, on its next date
  // (shared/bills-all-tab.ts): a monthly bill just paid is next due past the
  // snapshot's 30 days, and the tab used to read as if there were no bills.
  // It carries the bill's own amount, not the amount of the last payment.
  const allRows = useMemo(
    () => allBillsRows(rows, paidRows.map((p) => ({ ...p, amount: Number(obById.get(p.id)?.amount ?? p.amount) || 0 })), new Date().toLocaleDateString("en-CA")),
    [rows, paidRows, obById],
  );
  const visible = filter === "soon" ? soonRows : filter === "overdue" ? overdueRows : filter === "paid" ? paidRows : allRows;

  // The expandable detail card under a row — recurrence, links, history, and
  // the real in-place actions. Identical write paths to the previous popup.
  const renderDetail = (b: any) => {
    const full = obById.get(b.id) || {};
    const freq = full.frequency || "monthly";
    const payments: any[] = Array.isArray(full.payments) ? full.payments.slice().sort((x: any, y: any) => String(y.date || "").localeCompare(String(x.date || ""))) : [];
    const ownerNames = owners.names(full.linkedProfiles);
    const assetName = owners.nameOf(full.linkedAssetId);
    const liabilityName = owners.nameOf(full.linkedLiabilityId);
    const due = String(b.dueDate || full.nextDueDate || "").slice(0, 10);
    const upcoming: string[] = [];
    let cursor: string | null = due;
    for (let i = 0; i < 3 && cursor; i++) {
      cursor = addFrequency(cursor, freq);
      if (!cursor) break;
      if (full.recurrenceEnd && cursor > String(full.recurrenceEnd).slice(0, 10)) break;
      upcoming.push(cursor);
    }
    let remaining: number | null = null;
    if (full.recurrenceEnd && freq !== "once") {
      let c: string | null = due; remaining = 0;
      const end = String(full.recurrenceEnd).slice(0, 10);
      while (c && c <= end && remaining < 500) { remaining++; c = addFrequency(c, freq); }
    }
    return (
      <div className="px-3 pb-3 pt-1 border-t border-border/30 space-y-3">
        <DetailRows rows={[
          ["Category", b.category || full.category || "general", "text-foreground capitalize"],
          ["Frequency", FREQ_LABEL[freq] || freq],
          ["Status",
            b.status === "paid" ? `Paid ${fmtDate(b.paidDate)}`
              : b.status === "overdue" ? "Overdue — payment missed"
              : b.daysUntil === 0 ? "Due today" : "Scheduled",
            b.status === "overdue" ? "text-red-500" : undefined],
          due && [b.status === "paid" ? "Next due" : "Due date", fmtDate(due)],
          b.autopay && ["Autopay", "on", "text-emerald-500"],
          full.status === "paused" && ["Series", "paused", "text-amber-500"],
          ownerNames && ["Owner", ownerNames],
          remaining !== null && ["Payments left", `${remaining} (ends ${fmtDate(full.recurrenceEnd)})`],
          assetName && ["Linked asset", assetName],
          liabilityName && ["Linked liability", liabilityName],
        ]} />
        {upcoming.length > 0 && (
          <div>
            <p className="micro-label text-muted-foreground mb-0.5">Upcoming</p>
            <DetailRows rows={upcoming.map(d => [fmtDate(d), <span className="tabular-nums">{money(Number(b.amount) || 0)}</span>] as DetailRow)} />
          </div>
        )}
        <div>
          <p className="micro-label text-muted-foreground mb-0.5">Payment history</p>
          {payments.length === 0 ? <p className="text-[12px] text-muted-foreground py-1.5">No payments recorded yet.</p> :
            <DetailRows rows={payments.slice(0, 6).map((p: any) => [
              `${fmtDate(p.date)}${p.method ? ` · ${p.method}` : ""}`,
              <span className="tabular-nums">{money(Number(p.amount) || 0)}</span>,
              "text-emerald-600 dark:text-emerald-400",
            ] as DetailRow)} />}
        </div>
        {editId === b.id ? (
          <div className="flex items-center flex-wrap gap-2">
            <input type="number" value={editAmount} onChange={e => setEditAmount(e.target.value)} placeholder="Amount"
              className="w-24 h-8 px-2.5 rounded-full border border-border bg-background text-xs" data-testid={`bill-edit-amount-${b.id}`} />
            <input type="date" value={editDue} onChange={e => setEditDue(e.target.value)}
              className="h-8 px-2.5 rounded-full border border-border bg-background text-xs" data-testid={`bill-edit-due-${b.id}`} />
            <ActionBtn label="Save" icon={Check} disabled={editBill.isPending} testId={`bill-edit-save-${b.id}`}
              onClick={() => editBill.mutate({ id: b.id, ...(editAmount ? { amount: Number(editAmount) } : {}), 
                // Only a date the user CHANGED is written. The box opens on the
                // date the list shows (the bill's next date, which may be rolled
                // forward from a stale stored one); sending it back untouched
                // would turn that read rule into a write on an amount-only edit.
                ...(editDue && editDue !== due ? { nextDueDate: editDue } : {}) })} />
            <ActionBtn label="Cancel" onClick={() => setEditId(null)} />
          </div>
        ) : confirmDeleteId === b.id ? (
          <div className="flex items-center flex-wrap gap-2">
            <span className="text-[12px] text-red-500 w-full">Delete "{b.name}" and stop tracking it?</span>
            <ActionBtn label="Delete" icon={Trash2} danger disabled={deleteBill.isPending} onClick={() => deleteBill.mutate(b.id)} testId={`bill-delete-confirm-${b.id}`} />
            <ActionBtn label="Keep" onClick={() => setConfirmDeleteId(null)} />
          </div>
        ) : (
          <div className="flex items-center flex-wrap gap-2">
            {b.status !== "paid" && (
              <ActionBtn label="Mark as paid" icon={Check} disabled={payBill.isPending} onClick={() => payBill.mutate(b.id)} testId={`popup-pay-${b.id}`} />
            )}
            {b.status !== "paid" && (
              <ActionBtn label="Skip payment" icon={RefreshCw} disabled={skipBill.isPending} onClick={() => skipBill.mutate(b)} testId={`popup-skip-${b.id}`} />
            )}
            <ActionBtn label="Edit" icon={Pencil} onClick={() => { setEditId(b.id); setEditAmount(String(b.amount ?? "")); setEditDue(due); }} testId={`popup-edit-${b.id}`} />
            <ActionBtn label="Delete" icon={Trash2} danger onClick={() => setConfirmDeleteId(b.id)} testId={`popup-delete-${b.id}`} />
          </div>
        )}
      </div>
    );
  };

  return (
    <div
      className="space-y-3"
      data-testid="bills-view"
      // The Bills accent for the segmented filter and the action pills, so the
      // full-page route (no BubbleModal scope around it) matches the popup.
      style={{ ["--td-hs" as any]: "155 65%", ["--td-hs2" as any]: "155 65%" }}
    >
      {/* The four headline stats. */}
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
          <BillStat i={0} icon={CircleDollarSign} accent="155 65% 45%" label="Total Due" value={money(totalDue)} sub="This Month" testId="bills-stat-total" />
          <BillStat i={1} icon={CalendarDays} accent="262 70% 62%" label="Due Soon" value={money(sum(soonRows))} sub="Next 7 Days" testId="bills-stat-soon" />
          <BillStat i={2} icon={AlertTriangle} accent="25 95% 58%" label="Overdue" value={money(sum(overdueRows))} sub={`${overdueRows.length} Bill${overdueRows.length === 1 ? "" : "s"}`} testId="bills-stat-overdue" />
          <BillStat i={3} icon={CheckCircle2} accent="217 91% 65%" label="Paid" value={money(paidTotal)} sub="This Month" testId="bills-stat-paid" />
        </div>

        {/* Filter — the shared segmented control, in the popup's accent. */}
        <div className="max-w-full overflow-x-auto overflow-y-hidden scrollbar-hide">
          <div className="td-seg" role="group" aria-label="Filter bills">
            {FILTERS.map(f => (
              <button
                key={f.id}
                type="button"
                onClick={() => setFilter(f.id)}
                data-testid={`bills-filter-${f.id}`}
                aria-pressed={filter === f.id}
                className="td-seg-item"
              >
                {f.label}
                {typeof f.count === "number" && f.count > 0 && (
                  <span className={`rounded-full px-1.5 py-px text-[11px] font-bold tabular-nums ${
                    f.id === "overdue" ? "bg-red-500/20 text-red-500" : f.id === "soon" ? "bg-violet-500/20 text-violet-400" : "bg-muted text-muted-foreground"
                  }`}>{f.count}</span>
                )}
              </button>
            ))}
          </div>
        </div>

        {/* Rows — tap to expand into the full detail card. */}
        {visible.length === 0 ? (
          filter === "all" ? (
            <EmptyState scope="global" icon={Receipt} accent="155 65% 45%" label="No bills in the next 30 days"
              hint="Add a bill to see what's due and when." ctaLabel="Add a bill" onCta={() => setAddOpen(true)} />
          ) : (
            // A filter hid the rows — say which one, and offer the way back.
            <EmptyState scope="global"
              icon={filter === "paid" ? CheckCircle2 : filter === "overdue" ? AlertTriangle : CalendarDays}
              tone={filter === "paid" ? "neutral" : "good"}
              label={filter === "paid" ? "Nothing paid yet this month" : filter === "overdue" ? "Nothing overdue" : "Nothing due in the next 7 days"}
              hint={allRows.length > 0 ? `${allRows.length} bill${allRows.length === 1 ? "" : "s"} in All Bills.` : undefined}
              ctaLabel={rows.length > 0 ? "Show all bills" : undefined}
              onCta={() => setFilter("all")}
            />
          )
        ) : (
          <div className="bubble divide-y divide-border/30 overflow-hidden" style={{ ["--accent-hsl" as any]: "155 65% 45%" }}>
            {visible.map((b: any) => {
              const { Icon, hsl } = billVisual(b.name, b.category || obById.get(b.id)?.category);
              const rowOpen = expandedId === `${filter}:${b.id}`;
              const due = String(b.dueDate || obById.get(b.id)?.nextDueDate || "").slice(0, 10);
              const st = billStatus(b.status, b.daysUntil, b.paidDate);
              const when = b.status === "paid" ? "" : due ? fmtDate(due) : "";
              // Under All Bills a bill paid this month says so beside its next date.
              const paidNote = b.status !== "paid" && b.paidDate ? `paid ${fmtDate(b.paidDate)}` : "";
              const caption = [st.sub, when, paidNote].filter(Boolean).join(" · ");
              return (
                <div key={`${filter}:${b.id}`} data-testid={`bill-card-${b.id}`} data-record-id={b.id}>
                  <button
                    type="button"
                    onClick={() => setExpandedId(rowOpen ? null : `${filter}:${b.id}`)}
                    aria-expanded={rowOpen}
                    className="w-full flex items-center gap-3 px-3 py-3 text-left hover:bg-muted/30 transition-colors"
                    data-testid={`bill-row-${b.id}`}
                  >
                    <span
                      className="h-10 w-10 rounded-xl flex items-center justify-center shrink-0"
                      style={{ background: `hsl(${hsl} / 0.15)`, color: `hsl(${hsl})` }}
                      aria-hidden="true"
                    >
                      <Icon className="h-[18px] w-[18px]" strokeWidth={2.1} />
                    </span>
                    <span className="flex-1 min-w-0">
                      <span className="flex items-baseline gap-2">
                        <span className="flex-1 min-w-0 text-[14px] font-semibold leading-tight truncate">{b.name}</span>
                        <span className="shrink-0 text-[14px] font-bold tabular-nums leading-tight">{money(Number(b.amount) || 0)}</span>
                      </span>
                      <span className="mt-1 flex items-center gap-1.5 min-w-0">
                        <span className={`shrink-0 rounded-full px-2 py-px text-[11px] font-semibold ${st.tone}`}>{st.label}</span>
                        {caption && (
                          <span className={`text-[12px] truncate ${st.label === "Overdue" ? "text-red-500" : "text-muted-foreground"}`}>{caption}</span>
                        )}
                      </span>
                    </span>
                    <ChevronDown className={`h-4 w-4 shrink-0 text-muted-foreground transition-transform ${rowOpen ? "rotate-180" : ""}`} aria-hidden="true" />
                  </button>
                  {rowOpen && renderDetail(b)}
                </div>
              );
            })}
          </div>
        )}

      {/* Bottom actions — Add Bill everywhere; View All only when embedded
          somewhere that isn't already the full Bills page. */}
      <div className="flex items-center justify-between gap-2 pt-1">
        <button
          onClick={() => setAddOpen(true)}
          className="pressable inline-flex items-center gap-1.5 text-[13px] font-semibold text-emerald-500"
          data-testid="bills-add"
        >
          <Plus className="h-4 w-4" /> Add Bill
        </button>
        {onViewAll && (
          <button
            onClick={onViewAll}
            className="pressable inline-flex items-center gap-1.5 text-[13px] font-semibold text-muted-foreground hover:text-foreground"
            data-testid="bills-view-all"
          >
            View All Bills <ArrowRight className="h-3.5 w-3.5" />
          </button>
        )}
      </div>
      {addOpen && <QuickAddDialog open kind="bill" onClose={() => setAddOpen(false)} />}
    </div>
  );
}

/** The Bills UI in a modal — the Executive tab's quick drill-down. Same
 *  BillsView as the /dashboard/obligations page; only the frame differs. */
export function BillsPopup({ open, onClose, bills }: { open: boolean; onClose: () => void; bills?: any[] }) {
  const [, navigate] = useLocation();
  return (
    <BubbleModal
      open={open} onClose={onClose} title="Bills" icon={Receipt}
      accent="155 65% 45%" width="lg"
      subtitle="Track and manage your bills"
      testId="bills-popup"
    >
      <BillsView bills={bills} onViewAll={() => { onClose(); navigate("/dashboard/obligations"); }} />
    </BubbleModal>
  );
}

// ── Document expirations ─────────────────────────────────────────────────────
// Rows: enhanced.expiringDocuments ({documentId, documentName, documentType,
// fieldName, expirationDate, daysUntil, status}). Grouped by urgency band with
// a 30-day "expiring soon" window; enriched with owner from /api/documents.
export function DocsPopup({ open, onClose, docs }: { open: boolean; onClose: () => void; docs: any[] }) {
  const [, navigate] = useLocation();
  const { toast } = useToast();
  const owners = useOwnerNames();
  const { data: allDocsRaw } = useQuery<any[]>({ queryKey: ["/api/documents"], staleTime: 60_000, enabled: open });
  const docById = useMemo(() => new Map((Array.isArray(allDocsRaw) ? allDocsRaw : []).map((d: any) => [d.id, d])), [allDocsRaw]);
  // Snoozes taken on this device before dismissals moved to the server are
  // still honoured until they lapse; this panel no longer writes new ones.
  const [snoozeMap] = useDocSnoozeMap();
  const { ids: dismissedIds, dismiss: dismissAlerts } = useDismissedAlerts(open);
  const [renewId, setRenewId] = useState<string | null>(null);
  const [renewDate, setRenewDate] = useState("");

  /** Where this expiration's record actually lives. */
  const recordHref = (row: any): string =>
    String(row?.href || "").replace(/^#/, "") || routeForEntity("document", row?.documentId);

  /**
   * What a row IS, for per-row state.
   *
   * One record can now carry several expirations — a person with a passport and
   * a licence, a vehicle with insurance and registration. Keying snooze,
   * dismiss and the renew editor on the record id made them act on all of them
   * at once: dismissing one hid the rest, and opening the date editor opened
   * every row's.
   */
  const rowKey = (row: any): string =>
    String((Array.isArray(row?.ruleIds) && row.ruleIds[0]) || row?.ruleId || row?.documentId || "");

  const renew = useMutation({
    mutationFn: async (vars: { row: any; newDate: string }) => {
      // Read the document being edited rather than hoping it is in the list.
      // `/api/documents` is paginated, so a document past the first page missed
      // the map and the fallback `{}` then PATCHed an empty extractedData over
      // it — wiping every other field the document held.
      const full = docById.get(vars.row.documentId)
        ?? await apiRequest("GET", `/api/documents/${vars.row.documentId}`).then((r) => r.json());
      if (!full) throw new Error("Couldn't load that document.");
      // Write the date back WHERE IT LIVES. A document's dates can sit inside a
      // nested group, and writing the leaf name at the top level left the stale
      // nested one in place — so renewing a licence gave the record two
      // expirations instead of moving the one it had.
      const path = String(vars.row.fieldPath || vars.row.fieldName || "").split(".").filter(Boolean);
      if (path.length === 0) throw new Error("This expiration has no field to write back to.");
      const extractedData = { ...(full?.extractedData || {}) };
      let cursor: any = extractedData;
      for (let i = 0; i < path.length - 1; i++) {
        const key = path[i];
        cursor[key] = { ...(cursor[key] && typeof cursor[key] === "object" ? cursor[key] : {}) };
        cursor = cursor[key];
      }
      cursor[path[path.length - 1]] = vars.newDate;
      await apiRequest("PATCH", `/api/documents/${vars.row.documentId}`, { extractedData });
    },
    onSuccess: () => {
      toast({ title: "Expiration updated", description: "The document now carries the renewed date." });
      setRenewId(null);
      // Cache bus: documents domain covers /api/documents + dashboard-enhanced
      // + stats + activity.
      invalidateDomain("documents");
    },
    onError: (e: any) => toast({ title: "Couldn't update", description: e?.message, variant: "destructive" }),
  });
  /**
   * Dismiss every rule a card stands for.
   *
   * A card is one record on one day and may cover several dated fields (a
   * policy that expires and takes its premium the same day). Snoozing only the
   * first rule left its twin on screen, which read as "dismiss did nothing".
   */
  const dismissRows = (rows: any[], label: string) => {
    // Stored on the server under each date's alert id (shared/alert-ids): the
    // same list the bell and Needs Attention read, so the date is hidden in
    // every shape and on every device, until restored or renewed. It used to
    // be a 30-day mark in this browser only, which is how a dismissed
    // expiration came back as an "Expired: …" alert (2026-11-22).
    const ids = Array.from(new Set(rows.flatMap((d: any) => alertIdsOfDateRow(d))));
    if (ids.length === 0) return;
    dismissAlerts.mutate(ids, {
      onSuccess: () => toast({ title: label, description: "Hidden until you restore it (Needs Attention → filters → Dismissed) or the date changes." }),
    });
  };

  // Per-rule, with the record id still honoured so snoozes taken before rows
  // became per-rule keep working…
  const unsnoozed = (docs || []).filter((d: any) =>
    !snoozeMap[d.ruleId] && !snoozeMap[d.documentId] && !isDateRowDismissed(d, dismissedIds));
  // …then ONE CARD PER RECORD PER DAY. A homeowners policy that expires and
  // takes its premium on June 1 is one thing to act on, not two rows with the
  // same name and the same date — the "why does it say two documents when
  // there is only one" report. Nothing is lost: the card names both kinds of
  // date and dismissing it dismisses both rules.
  const visible = groupDocumentDates(unsnoozed);
  const recordCount = countDocumentDateRecords(unsnoozed);
  const bands: Array<{ key: string; label: string; tone: "neg" | "warn" | "muted"; rows: any[] }> = [
    { key: "expired", label: "Expired or overdue", tone: "neg", rows: visible.filter((d: any) => d.daysUntil < 0) },
    { key: "soon", label: "Due or expiring · next 30 days", tone: "warn", rows: visible.filter((d: any) => d.daysUntil >= 0 && d.daysUntil <= 30) },
    { key: "later", label: "Upcoming · 31–90 days", tone: "muted", rows: visible.filter((d: any) => d.daysUntil > 30) },
  ];

  const renderRow = (d: any) => {
    const full = docById.get(d.documentId);
    const ownerNames = ownerLabelForDatedItem(
      d.baseName || d.documentName || full?.name || d.name, owners.names(full?.linkedProfiles),
    ) || "";
    const urgent = d.daysUntil < 0 ? "red" as const : d.daysUntil <= 30 ? "amber" as const : undefined;
    const name = d.baseName || d.documentName || full?.name || d.name || "Document";
    const type = d.documentType || full?.type;
    const fieldLabel = String(d.fieldName || "expiration").replace(/[_-]+/g, " ");
    // Every kind of date this card covers, so a merged row still says what it
    // merged ("Expiration · Payment due") instead of hiding one behind the other.
    const typesLabel = String(d.typesLabel || "");
    return (
      <ExpandCard key={rowKey(d)} urgentBorder={urgent} testId={`doc-card-${rowKey(d)}`}
        summary={
          <div>
            <div className="flex items-center gap-2">
              {d.daysUntil < 0
                ? <AlertTriangle className="h-4 w-4 shrink-0" style={{ color: "hsl(var(--accent-hsl))" }} aria-hidden="true" />
                : <FileText className="h-4 w-4 shrink-0" style={{ color: "hsl(var(--accent-hsl))" }} aria-hidden="true" />}
              <span className="flex-1 min-w-0 text-[13px] font-semibold truncate">{name}</span>
              <span className={`text-[12px] font-semibold shrink-0 tabular-nums ${d.daysUntil < 0 ? "text-red-500" : d.daysUntil <= 30 ? "text-amber-500" : "text-muted-foreground"}`}>
                {expiryLabel(d.daysUntil, d.ruleType)}
              </span>
            </div>
            <div className="flex items-center flex-wrap gap-1 mt-1.5 pl-6">
              {typesLabel && <Chip>{typesLabel}</Chip>}
              {type && <Chip>{type}</Chip>}
              {ownerNames && <Chip><User className="h-2.5 w-2.5" />{ownerNames}</Chip>}
              <Chip tone={d.daysUntil < 0 ? "neg" : d.daysUntil <= 30 ? "warn" : "muted"}>
                <CalendarDays className="h-2.5 w-2.5" />{fmtDate(d.expirationDate)}
              </Chip>
            </div>
          </div>
        }>
        <div className="space-y-2.5 pt-1">
          <DetailRows rows={[
            ["Field", fieldLabel, "text-foreground capitalize"],
            ["Type", String(d.ruleType || "expiration").replace(/_/g, " "), "text-foreground capitalize"],
            ["Exact date", fmtDate(d.expirationDate)],
            ["Days remaining", d.daysUntil >= 0 ? d.daysUntil : `${Math.abs(d.daysUntil)} past`, "text-foreground tabular-nums"],
          ]} />
          {renewId === rowKey(d) ? (
            <div className="flex items-center flex-wrap gap-2">
              <input type="date" value={renewDate} onChange={e => setRenewDate(e.target.value)}
                className="h-8 px-2.5 rounded-full border border-border bg-background text-xs" data-testid={`doc-renew-date-${rowKey(d)}`} />
              <ActionBtn label="Save new date" icon={Check} disabled={renew.isPending || !renewDate}
                onClick={() => renew.mutate({ row: d, newDate: renewDate })} testId={`doc-renew-save-${rowKey(d)}`} />
              <ActionBtn label="Cancel" onClick={() => setRenewId(null)} />
            </div>
          ) : (
            <div className="flex items-center flex-wrap gap-2">
              {/* This list is no longer documents-only: an expiration can be
                  carried by a PROFILE (a passport typed onto a person), and
                  `/documents/<profileId>` is not a page. The row carries the
                  link to its own record. */}
              <ActionBtn label="View" icon={FileText} onClick={() => { onClose(); navigate(recordHref(d)); }} testId={`doc-view-${rowKey(d)}`} />
              <ActionBtn label="Edit" icon={Pencil} onClick={() => { onClose(); navigate(recordHref(d)); }} testId={`doc-edit-${rowKey(d)}`} />
              {/* "Renewed" PATCHes the DOCUMENT's extractedData, so it is only
                  offered for a row a document actually owns. A profile-carried
                  expiration is edited on the profile, which Edit opens. */}
              {d.sourceEntityType !== "profile" && (
                <ActionBtn label="Renewed — set new date" icon={RefreshCw} onClick={() => { setRenewId(rowKey(d)); setRenewDate(""); }} testId={`doc-renew-${rowKey(d)}`} />
              )}
              <ActionBtn label="Dismiss" icon={BellOff}
                onClick={() => dismissRows([d], "Alert dismissed")}
                testId={`doc-dismiss-${rowKey(d)}`} />
            </div>
          )}
        </div>
      </ExpandCard>
    );
  };

  const soonCount = visible.filter((d: any) => d.daysUntil <= 30).length;
  // Says how many RECORDS the list covers, not just how many rows — the count
  // badge and "2 documents" reading are what sent the user hunting for a
  // second document that never existed.
  const subtitle = visible.length
    ? `${soonCount} due, expiring or already past within 30 days · ${recordCount} ${recordCount === 1 ? "record" : "records"}`
    : undefined;
  /** Clear the whole list in one action — the "how do I clear this?" ask. */
  const dismissAll = () => {
    dismissRows(visible, `Cleared ${visible.length} alert${visible.length === 1 ? "" : "s"}`);
  };
  return (
    <PopupShell open={open} onClose={onClose} title="Document Dates · Due & Expiring" icon={FileText}
      accent="0 72% 58%" count={visible.length}
      subtitle={subtitle}
      footerLabel="Open Documents" footerHref="/linked?tab=documents">
      {visible.length > 0 && (
        <div className="flex justify-end px-1 pt-1">
          <ActionBtn label="Clear all" icon={BellOff} onClick={dismissAll} testId="doc-dismiss-all" />
        </div>
      )}
      {visible.length === 0 ? (
        // Dismissed alerts are hidden, not gone — say so instead of reading
        // as an empty account.
        <EmptyState scope="global" icon={CheckCircle2} tone="good" label="You're clear for the next 90 days"
          hint={(docs || []).length > 0
            ? `${(docs || []).length} dismissed date${(docs || []).length === 1 ? " is" : "s are"} hidden for now.`
            : "Nothing due or expiring in the next 90 days."} />
      ) : bands.map(band => {
        if (band.rows.length === 0) return null;
        const hsl = band.tone === "neg" ? URGENCY_HSL.red : band.tone === "warn" ? URGENCY_HSL.amber : URGENCY_HSL.none;
        return (
          <div key={band.key}>
            <div className="flex items-center gap-1.5 px-1 pt-3 pb-1.5">
              <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full shrink-0" style={{ background: `hsl(${hsl})` }} />
              <span className={`micro-label truncate ${band.tone === "neg" ? "text-red-500" : band.tone === "warn" ? "text-amber-500" : "text-muted-foreground"}`}>
                {band.label}
              </span>
              <span className="ml-auto rounded-full px-1.5 py-px text-[11px] font-bold tabular-nums" style={{ background: `hsl(${hsl} / 0.15)`, color: `hsl(${hsl})` }}>
                {band.rows.length}
              </span>
            </div>
            {band.rows.map(renderRow)}
          </div>
        );
      })}
    </PopupShell>
  );
}

// ── Events / calendar (also serves birthdays, appointments, important dates) ─
export function EventsPopup({ open, onClose, items, todayStr, title = "Calendar · Next 45 days" }: {
  open: boolean; onClose: () => void; items: any[]; todayStr: string; title?: string;
}) {
  const owners = useOwnerNames();
  const days = useMemo(() => {
    const buckets: Array<{ day: string; date: string; items: any[] }> = [];
    const tomorrowStr = (() => {
      const t = new Date(todayStr + "T00:00:00");
      if (isNaN(t.getTime())) return "";
      t.setDate(t.getDate() + 1);
      return t.toLocaleDateString("en-CA");
    })();
    for (const item of items || []) {
      const d = String(item.date || "").slice(0, 10);
      if (!d) continue;
      const label = d === todayStr ? "Today" : d === tomorrowStr ? "Tomorrow"
        : new Date(d + "T00:00:00").toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" });
      const bucket = buckets.find(b => b.day === label);
      if (bucket) bucket.items.push(item);
      else buckets.push({ day: label, date: d, items: [item] });
    }
    return buckets;
  }, [items, todayStr]);
  const daysAway = (d: string) => Math.round((new Date(d + "T00:00:00").getTime() - new Date(todayStr + "T00:00:00").getTime()) / 86400000);
  return (
    <PopupShell open={open} onClose={onClose} title={title} icon={CalendarDays}
      accent="239 84% 67%" count={(items || []).length}
      subtitle={(items || []).length ? "Events, tasks and bills on your combined calendar" : undefined}
      footerLabel="Open Calendar" footerHref="/calendar">
      {days.length === 0 ? (
        <EmptyState scope="global" icon={CalendarDays} accent="239 84% 67%" label="Nothing scheduled"
          hint="Events, tasks and bills with a date show up here." />
      ) : days.map(d => {
        const away = daysAway(d.date);
        return (
        <div key={d.day} className="pb-1">
          <div className="flex items-baseline gap-2 px-1 pt-3 pb-1.5">
            <span className={`text-[13px] font-semibold ${away === 0 ? "" : "text-foreground"}`} style={away === 0 ? { color: "hsl(239 84% 67%)" } : undefined}>{d.day}</span>
            {away > 1 && <span className="text-[12px] text-muted-foreground tabular-nums">in {away}d</span>}
            <span className="ml-auto rounded-full bg-muted px-1.5 py-px text-[11px] font-bold tabular-nums text-muted-foreground"
              aria-label={`${d.items.length} item${d.items.length === 1 ? "" : "s"}`}>{d.items.length}</span>
          </div>
          <div className="space-y-1.5">
          {d.items.map((i: any) => {
            const ownerNames = ownerLabelForDatedItem(i.title, owners.names(i.linkedProfiles, false)) || "";
            const urgent = i.type === "bill" || i.type === "obligation";
            const hasChips = (i.type && i.type !== "event") || (i.category && i.category !== "general") || i.location || ownerNames;
            return (
              <div key={i.id} className="bubble-row px-3 py-2.5">
                <div className="flex items-baseline gap-3">
                  <span className="text-[12px] tabular-nums text-muted-foreground w-16 shrink-0 truncate">{i.time || (i.allDay ? "All day" : "")}</span>
                  <span className={`text-[13px] min-w-0 truncate ${urgent ? "text-red-500 font-semibold" : "font-medium"}`}>{i.title}</span>
                </div>
                {hasChips && <div className="flex items-center flex-wrap gap-1 mt-1 pl-[76px]">
                  {i.type && i.type !== "event" && <Chip tone={urgent ? "neg" : "muted"}>{i.type}</Chip>}
                  {/* QA 2026-09-18: a task's category is "task" too — one
                      chip, not "task task". */}
                  {i.category && i.category !== "general" && String(i.category).toLowerCase() !== String(i.type || "").toLowerCase() && <Chip>{i.category}</Chip>}
                  {i.location && <Chip><MapPin className="h-2.5 w-2.5" />{i.location}</Chip>}
                  {ownerNames && <Chip><User className="h-2.5 w-2.5" />{ownerNames}</Chip>}
                </div>}
              </div>
            );
          })}
          </div>
        </div>
        );
      })}
    </PopupShell>
  );
}


// Projects, Quick Notes, Reminders, Attention Required and Today's Overview
// popups lived here until the Executive tab became an attention feed. Their
// sections are gone from that tab, and each surface has a real home:
//   goals    -> /goals            notes -> /journal
//   reminders -> /calendar        "attention"/"today" -> the feed itself
// They were removed rather than left unreferenced so the next reader does not
// find two competing answers to "what needs attention".