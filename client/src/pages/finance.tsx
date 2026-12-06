import { isAssumedExpense } from "@shared/autopay";
import { changedFieldsOnly } from "@shared/field-patch";
import { localTodayISO, formatLocalDate, monthKeyLabel } from "@/lib/dates";
import { addDays } from "@shared/timezone";
import { buildCashTrend } from "@/lib/cash-trend";
import { formatApiError } from "@/lib/formatError";
import { Skeleton } from "@/components/ui/skeleton";
import { BubbleSkeletonGrid } from "@/components/ui/skeleton";
import { StuckLoadingGuard } from "@/components/StuckLoadingGuard";
import { stopProp } from "@/lib/event-utils";
import { normalizeFilter } from "@/lib/filter-utils";
import { EXPENSE_CATEGORIES, categoryLabel, canonicalExpenseCategory } from "@shared/category-canon";
import { passesProfileFilter } from "@shared/profile-filter";
import { isInScope, ownerCandidatesForProfile } from "@shared/scope";
import { matchesExpenseSearch, sortExpenses, findDuplicateExpense, type ExpenseSort } from "@shared/expense-view";
import { guessExpenseCategory } from "@shared/expense-category-guess";
import { formatMoney, formatListDate } from "@/lib/format";
import { parseHighlight, stripHighlight, HIGHLIGHT_MS } from "@shared/record-highlight";
import { EmptyState } from "@/components/ui/empty-state";
import { resolveAssetValue } from "@shared/asset-value";
import { incomeStatus, annualSalaryOf, perPaymentAmount } from "@shared/income-status";
import { monthCashFlow } from "@shared/month-cash-flow";
import { incomeScheduleLabel, nextIncomePayDay } from "@shared/income-sources";
import { toMonthlyAmount, canonicalIncomeFrequency, latePaychecks, reconcileExpectedPaychecks, paycheckStatus } from "@shared/obligation-windows";
import { incomeArrivedNow } from "@shared/income-ledger";
import { useState, useEffect, useMemo, useRef } from "react";
import { dateInputState, isCommittableDay, UNFINISHED_DATE_MESSAGE } from "@/lib/date-input";
import { useQuery, useMutation } from "@tanstack/react-query";
import { useProfileScope } from "@/hooks/useProfileScope";
import { MultiProfileFilter } from "@/components/MultiProfileFilter";
import { useHubChrome } from "@/components/hub/hub-context";
import { MoneyOverview } from "@/components/finance/MoneyOverview";
import { ConnectedFinance } from "@/components/finance/ConnectedFinance";
import { AccountsSection } from "@/components/finance/AccountsSection";
import { accountViews } from "@shared/finance-accounts";
import { NetWorthPopup, BudgetPopup } from "@/components/dashboard/HeroKPIPopups";
import {
  CashFlowWaterfallPopup, SpendPopup, IncomePopup, BillsDuePopup,
  SavingsRatePopup, CashFlowOverviewPopup,
} from "@/components/finance/MoneyPopups";
import { readBillsTimeline } from "@/components/finance/BillsTimelineView";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { DollarSign, TrendingUp, ShoppingCart, ArrowLeft, Plus, Filter, AlertCircle, Pencil, Trash2, Check, Wallet, Landmark, BarChart3, Loader2, Repeat, ChevronDown, ChevronRight, Search, ArrowUpDown, X, CalendarDays } from "lucide-react";
import { cn } from "@/lib/utils";
import { Link, useLocation } from "wouter";
import { isNetWorthLiabilityProfile, resolveLiabilityBalance } from "@shared/asset-value";
import { isAmortizable } from "@shared/liability-types";
import { resolveAnnualRate } from "@shared/liability-calc";
import { sumExpenses, spendByCategory, savingsRatePct, monthlySpend } from "@shared/expense-ledger";
import { loanPayoff, loanStoredTermMonths } from "@shared/loan-facts";
import { apiRequest, queryClient, BROWSER_TIMEZONE } from "@/lib/queryClient";
import { ActiveFilterNotice } from "@/components/ActiveFilterNotice";
import { readNetWorthHistory, isInsufficient, changeFailed } from "@/lib/net-worth-history";
import { LifecycleFinanceSummary } from "@/components/asset/AssetLifecycle";
import { invalidateDomain, invalidateDomains } from "@/lib/cache-bus";
import { showUndoToast, recreateDeleted } from "@/lib/undo-delete";
import { useToast } from "@/hooks/use-toast";
import type { Expense } from "@shared/schema";
import { isWholeCents, SUB_CENT_AMOUNT_MESSAGE } from "@shared/schema";
import {
  BarChart,
  Bar,
  XAxis,
  YAxis,
  Tooltip,
  ResponsiveContainer,
  CartesianGrid,
} from "recharts";
import { TimeRangeSelector } from "@/components/ui/time-range";
import { accentScope, tone, SectionTitle } from "@/components/tracker-detail";
import { CategoryBreakdown, FINANCE_HS, rankSlices, trendMonths, periodLabel, axisDollars } from "@/components/finance/finance-visuals";
import { netWorthFromTotals } from "@shared/net-worth";
import { FinanceOutlook } from "@/components/finance/FinanceOutlook";
import { cashFlowForPeriod, CASH_FLOW_PERIODS, CASH_FLOW_PERIOD_LABELS, type CashFlowPeriod, type PeriodCashFlow } from "@shared/cash-flow-period";
import type { MonthCashFlow } from "@shared/month-cash-flow";

// The Expenses card's date range. A view of the list held in page state —
// never persisted (rule 4), and named in the ActiveFilterNotice when it hides rows.
type ExpenseRange = "all" | "month" | "30d" | "year";
const EXPENSE_RANGE_OPTIONS: ReadonlyArray<{ value: ExpenseRange; label: string }> = [
  { value: "all", label: "All time" },
  { value: "month", label: "This month" },
  { value: "30d", label: "30 days" },
  { value: "year", label: "This year" },
];
const EXPENSE_RANGE_LABEL: Record<ExpenseRange, string> = {
  all: "All time", month: "This month", "30d": "Last 30 days", year: "This year",
};

// ONE expense vocabulary for this page: shared/category-canon's
// EXPENSE_CATEGORIES, alphabetical by the label the user reads. There used to
// be three lists — nine lowercase words in Add, fourteen capitalized ones in
// Edit (with "Automotive" but no "Vehicle"), and a third built from whatever
// was in the data, which offered "phone" and "personal" that neither form
// could produce. Editing an older expense silently changed its category
// because the value it was saved with wasn't in the form's list.
const EXPENSE_CATEGORY_OPTIONS = [...EXPENSE_CATEGORIES]
  .sort((a, b) => categoryLabel(a).localeCompare(categoryLabel(b)));

/** Order profile-picker options: self ("Me") pinned first, everyone else A→Z. */
function sortProfilesForSelect(a: { type?: string; name?: string }, b: { type?: string; name?: string }) {
  if (a.type === "self" && b.type !== "self") return -1;
  if (b.type === "self" && a.type !== "self") return 1;
  return (a.name || "").localeCompare(b.name || "");
}

/**
 * Collapsible list row used by the Expenses / Income / Paychecks lists.
 *
 * Replaces the old always-on rows with hover-only edit/delete buttons (which
 * the user couldn't discover on touch and which crammed every detail onto one
 * line). The row now shows a compact summary; clicking it expands a drop-down
 * panel with the full details + actions. Self-contained open state so the big
 * page component doesn't need to track per-row toggles.
 */
function ExpandableRow({
  summary, detail, testId, highlighted = false,
}: {
  summary: React.ReactNode;
  detail: React.ReactNode;
  testId?: string;
  /** Landed on from a search result: scroll here and flash the row (F-52). */
  highlighted?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const rowRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!highlighted) return;
    try { rowRef.current?.scrollIntoView({ behavior: "smooth", block: "center" }); } catch { /* jsdom */ }
  }, [highlighted]);
  return (
    <div data-testid={testId} ref={rowRef}
      data-highlighted={highlighted ? "true" : undefined}
      className={cn("rounded-md transition-colors duration-700", highlighted && "bg-primary/10 ring-2 ring-primary/40")}>
      <div
        role="button"
        tabIndex={0}
        aria-expanded={open}
        className="flex items-center gap-3 px-3 py-2.5 cursor-pointer hover:bg-muted/40 transition-colors select-none"
        onClick={() => setOpen((o) => !o)}
        onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); setOpen((o) => !o); } }}
      >
        <ChevronDown className={cn("h-3.5 w-3.5 text-muted-foreground shrink-0 transition-transform", open ? "rotate-0" : "-rotate-90")} />
        {summary}
      </div>
      {open && (
        <div className="px-3 pb-3 pl-9 bg-muted/20" onClick={stopProp(() => {})}>
          {detail}
        </div>
      )}
    </div>
  );
}

/** "$X received · $Y assumed · $Z still to come" under the Income figure. */
function incomePartsLabel(cf: MonthCashFlow): string {
  const parts = [`${formatMoney(cf.receivedIn)} received`];
  if (cf.assumedIn > 0.5) parts.push(`${formatMoney(cf.assumedIn)} assumed on its pay day`);
  if (cf.comingIn > 0.5) parts.push(`${formatMoney(cf.comingIn)} still to come`);
  return parts.join(" · ");
}

export default function FinancePage() {
  const [, navigate] = useLocation();
  useEffect(() => { document.title = "Finance — Portol"; }, []);
  const { toast } = useToast();
  // Hub consolidation (2026-07): shell owns back-nav + profile switcher.
  const hubEmbedded = useHubChrome();
  // PROFILE-CONTEXT FIX: read the active scope reactively from the single source
  // of truth. The old code only resynced on the window `focus` event, so a
  // filter change made elsewhere (or by the chip on this page) left Finance
  // showing the previous profile's numbers until you tabbed away and back.
  const { mode: filterMode, selectedIds: filterIds } = useProfileScope();
  const { data: profiles } = useQuery<any[]>({ queryKey: ["/api/profiles"] });
  // Ownership link tables, so the subscription filter below sees co-owners
  // the way the dashboard roll-ups do (shared/scope.ts).
  const { data: assetPartyLinks = [] } = useQuery<any[]>({
    queryKey: ["/api/asset-party-links"],
    queryFn: () => apiRequest("GET", "/api/asset-party-links").then(r => r.json()),
  });
  const { data: liabilityProfileLinks = [] } = useQuery<any[]>({
    queryKey: ["/api/liability-profile-links"],
    queryFn: () => apiRequest("GET", "/api/liability-profile-links").then(r => r.json()),
  });
  // Accounts, for the "Paid from" picker. Derived from the profile list that is
  // already loaded — one fetch, one source of truth, no second account list.
  const accountOptions = useMemo(() => accountViews(profiles || []), [profiles]);
  const accountIdSet = useMemo(() => new Set(accountOptions.map((a) => a.id)), [accountOptions]);
  // "Dinner at Chili's" $100 was saved twice four minutes apart and nothing
  // noticed. An expense with the same description, amount and date as one
  // already logged is almost always a double submit, so ask before adding it.
  // Held payload — set when a save is paused on the duplicate question.
  const [duplicateExpense, setDuplicateExpense] = useState<{ payload: NewExpenseVars; existing: any } | null>(null);
  const profileParam = filterMode === "selected" && filterIds.length > 0 ? `?profileIds=${filterIds.join(",")}` : "";
  // CRITICAL: each filtered query MUST set its own queryFn that appends
  // ?profileIds=... to the URL. Without an explicit queryFn the default fetcher
  // hits the bare endpoint and returns unfiltered data — the cache key changes
  // when filter flips but the response never does, so the page silently shows
  // everyone's data even when a profile is selected.
  const { data: obligations } = useQuery<any[]>({
    queryKey: ["/api/obligations", filterMode, ...filterIds],
    queryFn: () => apiRequest("GET", `/api/obligations${profileParam}`).then(r => r.json()),
  });
  // PERF (2026-08-17): refetchOnMount:"always" was dropped from both queries
  // below. It forced a network round-trip on EVERY Finance mount, gating the
  // whole page on a cold serverless recompute. staleTime + mutation-driven
  // invalidation (every write invalidates these keys) already keep them fresh.
  const { data: enhanced } = useQuery<any>({
    queryKey: ["/api/dashboard-enhanced", filterMode, ...filterIds],
    // The snapshot and the expense list read the same rows: test rows are
    // excluded by the storage reads (Rule 27), never by a screen.
    queryFn: () => apiRequest("GET", `/api/dashboard-enhanced${profileParam}`).then(r => r.json()),
  });
  const { data: expenses, isLoading, error, refetch } = useQuery<Expense[]>({
    queryKey: ["/api/expenses", filterMode, ...filterIds],
    queryFn: () => apiRequest("GET", `/api/expenses${profileParam}`).then(r => r.json()),
  });
  // Expenses page controls. Only the SORT is remembered across reloads — it
  // reorders, it never hides. The category and date-range filters HIDE rows
  // (and move the Expenses total), so they are page state that starts clear
  // on every visit (rules 3/4, client/src/lib/view-filters.ts): a category
  // picked last week, or one that no longer exists, used to keep filtering
  // with a blank picker and nothing saying why expenses were missing.
  const [filterCategory, setFilterCategory] = useState<string>("all");
  const [searchQuery, setSearchQuery] = useState<string>("");
  const [sortBy, setSortBy] = useState<ExpenseSort>(() => { try { return (localStorage.getItem("portol_exp_sort") as ExpenseSort) || "date-desc"; } catch { return "date-desc"; } });
  const [dateRange, setDateRange] = useState<ExpenseRange>("all");
  useEffect(() => { try { localStorage.removeItem("portol_exp_cat"); localStorage.removeItem("portol_exp_range"); } catch {} }, []);
  useEffect(() => { try { localStorage.setItem("portol_exp_sort", sortBy); } catch {} }, [sortBy]);
  const [addOpen, setAddOpen] = useState(false);
  // QA Bug 7: open Add Expense dialog when arriving via command palette with ?new=expense
  useEffect(() => {
    const hash = window.location.hash || "";
    const q = hash.includes("?") ? hash.split("?")[1] : "";
    if (q && new URLSearchParams(q).get("new") === "expense") {
      setAddOpen(true);
      const cleaned = hash.split("?")[0];
      window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}${cleaned}`);
    }
  }, []);
  // A search result arrives with `?highlight=expense:<id>` (shared/record-
  // highlight): widen whatever filter hides that row, page it into view, and
  // flash it — landing at the top of the tab told the user nothing (F-52).
  const [highlightId, setHighlightId] = useState<string | null>(() => {
    try {
      const h = parseHighlight(window.location.hash || "");
      return h && h.type === "expense" ? h.id : null;
    } catch { return null; }
  });
  // Rules 23/24: an income source (or the paycheck series it belongs to)
  // lands on its row in the Income section the same way.
  const [highlightIncomeId, setHighlightIncomeId] = useState<string | null>(() => {
    try {
      const h = parseHighlight(window.location.hash || "");
      return h && h.type === "income" ? h.id : null;
    } catch { return null; }
  });
  useEffect(() => {
    if (!highlightIncomeId) return;
    try {
      const hash = window.location.hash || "";
      const cleaned = stripHighlight(hash);
      if (cleaned !== hash) window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}${cleaned}`);
    } catch { /* ignore */ }
    const t = setTimeout(() => setHighlightIncomeId(null), HIGHLIGHT_MS);
    return () => clearTimeout(t);
  }, [highlightIncomeId]);
  useEffect(() => {
    if (!highlightId) return;
    try {
      const hash = window.location.hash || "";
      const cleaned = stripHighlight(hash);
      if (cleaned !== hash) window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}${cleaned}`);
    } catch { /* ignore */ }
    setFilterCategory("all");
    setDateRange("all");
    setSearchQuery("");
    const t = setTimeout(() => setHighlightId(null), HIGHLIGHT_MS);
    return () => clearTimeout(t);
  }, [highlightId]);
  // Round-6 fix (BUG-016): Add Expense dialog previously had no Date field and
  // always silently used today's date. Edit Expense had a Date field, so the two
  // were inconsistent. Initialise the form's date to today in the user's timezone
  // and let the user override it.
  const todayLocalISO = new Date().toLocaleDateString('en-CA', { timeZone: BROWSER_TIMEZONE });
  const [newExpense, setNewExpense] = useState({ description: "", amount: "", category: "general", vendor: "", date: todayLocalISO });
  // True once the user chose a category by hand — the description-driven
  // suggestion (F-23) never overrides an explicit pick.
  const [categoryPicked, setCategoryPicked] = useState(false);
  // BUG-023: track whether the user has attempted to submit so we can show
  // red borders on empty required fields instead of just a quiet inline hint.
  const [addAttempt, setAddAttempt] = useState(false);
  const [expenseProfileId, setExpenseProfileId] = useState<string>("");
  /** Which account the expense was paid from. "" = don't touch any balance. */
  const [expenseAccountId, setExpenseAccountId] = useState<string>("");
  const selfProfile = (profiles || []).find((p: any) => p.type === "self");
  useEffect(() => {
    if (selfProfile && !expenseProfileId) setExpenseProfileId(selfProfile.id);
  }, [selfProfile]);
  const [editingExpense, setEditingExpense] = useState<Expense | null>(null);
  // Round-6 fix (BUG-017): Edit Expense was missing a Profile field, even though
  // Add Expense had one. Result: re-assigning an expense to a different family
  // member required deleting and recreating the row. Add profileId to the edit
  // form so the field is reachable everywhere it can be set.
  const [editForm, setEditForm] = useState({ description: "", amount: "", category: "", vendor: "", date: "", profileId: "", accountId: "" });
  /* ST5: re-sync the form whenever the editing target changes. Previously
     the form was seeded inside the click handler, so if React re-used the
     dialog without remount the second open briefly showed the prior
     expense's values. Keying the effect on editingExpense?.id keeps the
     form authoritatively in sync with the currently-selected row. */
  // Pre-select the existing linked PERSON, and separately the account the
  // expense was paid from. `linkedProfiles` mixes the two (Add writes
  // [person, account]), and Edit used to write back [person] alone — so
  // re-assigning an expense silently cut it loose from its account.
  const linkageOf = (e: any, accounts: Set<string>) => ({
    profileId: ((e?.linkedProfiles || []) as string[]).find((id) => !accounts.has(id)) ?? "",
    accountId: ((e?.linkedProfiles || []) as string[]).find((id) => accounts.has(id)) ?? "",
  });
  /** The linkage the form was last seeded with, so a later account-list change
   *  can correct an untouched picker without touching anything the user typed. */
  const seededLinkageRef = useRef<{ profileId: string; accountId: string } | null>(null);
  useEffect(() => {
    if (editingExpense) {
      const linkage = linkageOf(editingExpense, accountIdSet);
      seededLinkageRef.current = linkage;
      setEditForm({
        description: editingExpense.description ?? "",
        amount: String((editingExpense as any).amount ?? ""),
        category: (editingExpense as any).category ?? "",
        vendor: (editingExpense as any).vendor ?? "",
        date: (editingExpense as any).date?.slice(0, 10) ?? "",
        ...linkage,
      });
    } else {
      seededLinkageRef.current = null;
      setEditForm({ description: "", amount: "", category: "", vendor: "", date: "", profileId: "", accountId: "" });
    }
    // Seeded once per expense. QA 2026-11-24 (bug 9): this effect also ran on
    // every change of `accountIdSet` — i.e. whenever /api/profiles refetched
    // with different data (a refetch on window focus after the native date
    // picker closed, a balance moved elsewhere) — and re-seeded EVERY field
    // from the stored row. A date typed into the open dialog went back to the
    // stored day before Save, the PATCH carried no date, and the toast said
    // "updated". The account list now only corrects the two pickers below.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editingExpense?.id]);
  useEffect(() => {
    if (!editingExpense || !seededLinkageRef.current) return;
    const seeded = seededLinkageRef.current;
    const next = linkageOf(editingExpense, accountIdSet);
    if (next.profileId === seeded.profileId && next.accountId === seeded.accountId) return;
    seededLinkageRef.current = next;
    // Only pickers the user has not changed follow the late-loaded accounts.
    setEditForm((f) => (f.profileId === seeded.profileId && f.accountId === seeded.accountId ? { ...f, ...next } : f));
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [accountIdSet]);
  const [editSaving, setEditSaving] = useState(false);
  // Rule 6: a half-typed native date reports "" — the same as an empty field.
  // The forms read the element itself so "" from a half-typed day is refused
  // instead of being filed as today (Add) or dropped as "unchanged" (Edit).
  const addDateRef = useRef<HTMLInputElement | null>(null);
  const editDateRef = useRef<HTMLInputElement | null>(null);
  const [addDateError, setAddDateError] = useState<string | null>(null);
  const [editDateError, setEditDateError] = useState<string | null>(null);
  // What the Edit dialog refuses to save, said out loud. A negative or empty
  // amount used to grey the Save button out with no explanation at all.
  const editAmountNum = parseFloat(editForm.amount);
  const editError =
    !editForm.description.trim() ? "Give the expense a description."
    : !editForm.amount.trim() ? "Enter an amount."
    : !Number.isFinite(editAmountNum) ? "That amount isn't a number."
    : editAmountNum <= 0 ? "An expense amount has to be greater than zero."
    : null;
  const [deleteConfirmId, setDeleteConfirmId] = useState<string | null>(null);
  // U2 fix: confirmation state for paycheck deletion. Holds the FULL paycheck
  // row pending confirmation (P2 undo needs every field for the re-create),
  // or null when no dialog is showing.
  const [paycheckToDelete, setPaycheckToDelete] = useState<any | null>(null);
  const [addPaycheckOpen, setAddPaycheckOpen] = useState(false);
  const [newPaycheck, setNewPaycheck] = useState({ source: "", amount: "", expectedDate: "" });

  // ── Income CRUD state ──────────────────────────────────────────────
  // Bug #5: both dialogs now carry profileId so users can re-assign income
  // ownership without delete + recreate (matches Edit Expense at line ~831).
  const [addIncomeOpen, setAddIncomeOpen] = useState(false);
  const [newIncome, setNewIncome] = useState({ description: "", amount: "", category: "salary", frequency: "monthly", date: "", profileId: "", basis: "payment", hours: "", variable: false, accountId: "", linkId: "" });
  const [editingIncome, setEditingIncome] = useState<any | null>(null);
  const [editIncomeForm, setEditIncomeForm] = useState({ description: "", amount: "", category: "salary", frequency: "monthly", date: "", profileId: "" });
  // P2 undo: hold the FULL income row (not just id/description/amount) so the
  // delete mutation can capture everything the restore re-create needs.
  const [incomeToDelete, setIncomeToDelete] = useState<any | null>(null);
  useEffect(() => {
    if (editingIncome) {
      // Bug #18 (income subset): re-seed every time the income changes so the
      // dialog never shows stale state from the previously-edited row.
      setEditIncomeForm({
        description: editingIncome.description ?? "",
        amount: String(editingIncome.amount ?? ""),
        category: editingIncome.category ?? "salary",
        frequency: editingIncome.frequency ?? "monthly",
        date: editingIncome.date?.slice(0, 10) ?? "",
        profileId: (editingIncome.linkedProfiles?.[0]) ?? "",
      });
    }
  }, [editingIncome?.id]);

  // Finance redesign (2026-07): deeper tools (paychecks, income, loan
  // schedules, cashflow grid) collapse below the Money overview so the tab
  // leads with the snapshot. Default collapsed.
  // Command-center drill-down popups (the SAME dashboard popups — reused).
  // Every Money KPI card now opens its OWN bespoke popup (2026-07 redesign) —
  // previously spend/income/bills/savings all funneled into "cashflow".
  // `?open=income|cashflow|savings|…` opens that breakdown on arrival — the
  // Executive Money card's figures go to the payments behind them (owner,
  // 2026-12-01: "I should never have to guess where a financial number came
  // from"). Opening writes nothing (Rule 3); the parameter is removed.
  const [financePopup, setFinancePopup] = useState<
    "networth" | "cashflow" | "budget" | "spend" | "income" | "bills" | "savings" | "overview" | null
  >(() => {
    try {
      const hash = window.location.hash || "";
      const q = hash.includes("?") ? new URLSearchParams(hash.split("?")[1]) : null;
      const want = q?.get("open");
      return want && ["networth", "cashflow", "budget", "spend", "income", "bills", "savings", "overview"].includes(want) ? want as any : null;
    } catch { return null; }
  });
  useEffect(() => {
    const hash = window.location.hash || "";
    if (!/[?&]open=/.test(hash)) return;
    const [path, query] = hash.split("?");
    const q = new URLSearchParams(query || "");
    q.delete("open");
    const rest = q.toString();
    window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}${path}${rest ? `?${rest}` : ""}`);
  }, []);

  // ── Cashflow entry state ─────────────────────────────────────────────────
  const [addCashflowOpen, setAddCashflowOpen] = useState(false);
  const [newCashflow, setNewCashflow] = useState({
    month: new Date().toISOString().slice(0, 7),
    week: "1",
    projected_income: "",
    projected_expenses: "",
    actual_income: "",
    actual_expenses: "",
  });

  // RACE FIX (user report: "Failed to add expense — Amount must be a positive
  // number" despite a filled form): the submit handler called mutate() and then
  // synchronously RESET the form state. React Query re-reads mutationFn's
  // closure after that reset re-render, so the request was built from the
  // EMPTIED form (parseFloat("") = NaN → 400). The payload is now built in the
  // click handler and passed as mutation VARIABLES — captured at call time and
  // immune to re-renders. Same fix applied to paycheck + income below.
  type NewExpenseVars = { description: string; amount: number; category: string; categoryChosen?: boolean; vendor?: string; date: string; profileId?: string; accountId?: string };
  const addExpenseMutation = useMutation<{ amount: number; description: string; created: any }, Error, NewExpenseVars, { prev: [readonly unknown[], unknown][]; tempId: string }>({
    mutationFn: async (vars) => {
      // Defense-in-depth: validate amount before sending. The submit button
      // already guards this, but if mutation is invoked any other way we
      // refuse to send a non-finite amount that would coerce to $0 server-side.
      if (!isFinite(vars.amount) || vars.amount <= 0) {
        throw new Error("Amount must be a positive number");
      }
      const desc = (vars.description || "").trim();
      if (!desc) {
        throw new Error("Description is required");
      }
      // Round-6 fix (BUG-016): honour the user-entered date. Falls back to today
      // in the user's timezone if for some reason the field is cleared.
      const expenseDate = (vars.date || "").trim()
        || new Date().toLocaleDateString('en-CA', { timeZone: BROWSER_TIMEZONE });
      const res = await apiRequest("POST", "/api/expenses", {
        description: desc,
        amount: vars.amount,
        category: vars.category,
        // The user's own pick is stored as picked (never re-categorized).
        ...(vars.categoryChosen ? { categoryChosen: true } : {}),
        vendor: vars.vendor || undefined,
        date: expenseDate,
        tags: [],
        // The account is linked ALONGSIDE the person, never instead of them:
        // the person link is what the profile filter scopes on, and replacing
        // it would hide the expense from its owner's view.
        ...(vars.profileId || vars.accountId
          ? { linkedProfiles: [vars.profileId, vars.accountId].filter(Boolean) as string[] }
          : {}),
      });
      // Parse the created row so onSuccess can swap the optimistic temp id for
      // the real server id (otherwise edit/delete on the fresh row 404s until
      // the background refetch lands).
      const created = await res.json().catch(() => null);
      // Money spent from an account leaves that account. Without this the
      // expense is recorded while the balance it came out of never moves, and
      // Finance shows two numbers that disagree about the same event.
      if (vars.accountId) {
        await apiRequest("POST", `/api/accounts/${vars.accountId}/adjust`, {
          delta: -vars.amount,
          date: expenseDate,
          reason: desc,
        }).catch(() => { /* the expense is saved either way — never lose it over a balance nudge */ });
      }
      return { amount: vars.amount, description: desc, created };
    },
    onMutate: async (vars) => {
      const amt = vars.amount;
      const desc = (vars.description || "").trim();
      const tempId = `temp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      if (!isFinite(amt) || amt <= 0 || !desc) {
        // mutationFn will throw — nothing to do
        return { prev: [], tempId };
      }
      const expenseDate = (vars.date || "").trim() || todayLocalISO;
      await queryClient.cancelQueries({ queryKey: ["/api/expenses"] });
      const prev = queryClient.getQueriesData({ queryKey: ["/api/expenses"] });
      const tempExpense: any = {
        id: tempId,
        description: desc,
        amount: amt,
        category: vars.category,
        vendor: vars.vendor || undefined,
        date: expenseDate,
        tags: [],
        linkedProfiles: [vars.profileId, vars.accountId].filter(Boolean) as string[],
        createdAt: new Date().toISOString(),
        _optimistic: true,
      };
      // Prepend to every cached /api/expenses variant (handles filtered keys)
      queryClient.setQueriesData({ queryKey: ["/api/expenses"] }, (old: any) => {
        if (!old) return old;
        if (Array.isArray(old)) return [tempExpense, ...old];
        if (Array.isArray(old?.items)) return { ...old, items: [tempExpense, ...old.items] };
        return old;
      });
      return { prev, tempId };
    },
    onSuccess: (result, _vars, ctx) => {
      // Swap the optimistic temp row for the real server row (real id) so
      // immediate edit/delete on it works before the refetch settles.
      if (result.created?.id && ctx?.tempId) {
        queryClient.setQueriesData({ queryKey: ["/api/expenses"] }, (old: any) => {
          const swap = (e: any) => (e?.id === ctx.tempId ? { ...e, ...result.created } : e);
          if (!old) return old;
          if (Array.isArray(old)) return old.map(swap);
          if (Array.isArray(old?.items)) return { ...old, items: old.items.map(swap) };
          return old;
        });
      }
      // No invalidation declared here: the write went out through apiRequest,
      // and the server reported the expense row AND — when the spend came from
      // an account — the account balance it moved, along with every domain
      // those feed. See lib/write-sync.ts applyWriteManifest.
      toast({ title: `$${result.amount.toFixed(2)} expense added`, description: result.description });
    },
    onError: (err: Error, _v, ctx) => {
      if (ctx?.prev) {
        for (const [key, data] of ctx.prev) queryClient.setQueryData(key, data);
      }
      toast({ title: "Failed to add expense", description: formatApiError(err), variant: "destructive" });
    },
  });

  // ── ALL hooks MUST be above early returns (React Rules of Hooks) ──
  // Paychecks — profile-scoped like every other query here (BUG-20260709):
  // the bare query leaked all profiles' paychecks into the "Expected Paychecks"
  // list under every profile. Server filters /api/paychecks by profileIds.
  const { data: paychecksData } = useQuery<any[]>({
    queryKey: ["/api/paychecks", filterMode, ...filterIds],
    queryFn: () => apiRequest("GET", `/api/paychecks${profileParam}`).then(r => r.json()),
  });
  const paychecks: any[] = paychecksData ?? [];
  // RACE FIX: payload passed as variables — see addExpenseMutation comment.
  // (User hit "400: source is required" because the form was reset before the
  // mutation read it.)
  const addPaycheckMut = useMutation<void, Error, { source: string; amount: number; expectedDate: string }, { prev: [readonly unknown[], unknown][]; tempId: string }>({
    mutationFn: async (vars) => {
      await apiRequest("POST", "/api/paychecks", {
        source: vars.source.trim(),
        amount: vars.amount,
        expected_date: vars.expectedDate,
      });
    },
    onMutate: async (vars) => {
      const tempId = `temp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      await queryClient.cancelQueries({ queryKey: ["/api/paychecks"] });
      const prev = queryClient.getQueriesData({ queryKey: ["/api/paychecks"] });
      const temp = {
        id: tempId,
        source: vars.source.trim(),
        amount: vars.amount,
        expected_date: vars.expectedDate,
        confirmed: false,
        _optimistic: true,
      };
      queryClient.setQueriesData({ queryKey: ["/api/paychecks"] }, (old: any) =>
        Array.isArray(old) ? [temp, ...old] : old
      );
      return { prev, tempId };
    },
    onSuccess: (_d, vars) => {
      // Cache bus: "incomes" covers paychecks + cashflow + dashboard + stats.
      invalidateDomain("incomes");
      toast({ title: "Paycheck added", description: `${vars.source} — $${vars.amount.toFixed(2)}` });
    },
    onError: (err: Error, _v, ctx) => {
      if (ctx?.prev) { for (const [key, data] of ctx.prev) queryClient.setQueryData(key, data); }
      toast({ title: "Failed to add paycheck", description: formatApiError(err), variant: "destructive" });
    },
  });
  const confirmPaycheckMut = useMutation<void, Error, { id: string; actual_amount?: number }, { prev: [readonly unknown[], unknown][] }>({
    mutationFn: async ({ id, actual_amount }: { id: string; actual_amount?: number }) => {
      await apiRequest("PATCH", `/api/paychecks/${id}/confirm`, { actual_amount });
    },
    onMutate: async ({ id, actual_amount }) => {
      await queryClient.cancelQueries({ queryKey: ["/api/paychecks"] });
      const prev = queryClient.getQueriesData({ queryKey: ["/api/paychecks"] });
      queryClient.setQueriesData({ queryKey: ["/api/paychecks"] }, (old: any) => {
        if (!Array.isArray(old)) return old;
        return old.map((p: any) => p.id === id ? { ...p, confirmed: true, actual_amount: actual_amount ?? p.amount } : p);
      });
      return { prev };
    },
    onSuccess: () => {
      // Confirming a paycheck touches income surfaces AND creates an expense-side
      // ledger effect — bust both domains via the bus.
      invalidateDomains("incomes", "expenses");
      toast({ title: "Paycheck confirmed" });
    },
    onError: (err: Error, _v, ctx) => {
      if (ctx?.prev) { for (const [key, data] of ctx.prev) queryClient.setQueryData(key, data); }
      toast({ title: "Failed to confirm paycheck", description: formatApiError(err), variant: "destructive" });
    },
  });
  // P2 undo: variables carry the FULL paycheck row so the delete toast can
  // offer Undo — restore re-creates via POST /api/paychecks and, if the
  // deleted paycheck had already been marked received, re-confirms it.
  const deletePaycheckMut = useMutation<any, Error, any, { prev: [readonly unknown[], unknown][] }>({
    mutationFn: async (pc: any) => { await apiRequest("DELETE", `/api/paychecks/${pc.id}`); return pc; },
    onMutate: async (pc) => {
      await queryClient.cancelQueries({ queryKey: ["/api/paychecks"] });
      const prev = queryClient.getQueriesData({ queryKey: ["/api/paychecks"] });
      queryClient.setQueriesData({ queryKey: ["/api/paychecks"] }, (old: any) =>
        Array.isArray(old) ? old.filter((item: any) => item.id !== pc.id) : old
      );
      return { prev };
    },
    onSuccess: (_d, pc) => {
      invalidateDomain("incomes");
      showUndoToast({
        title: "Paycheck deleted",
        description: `${pc.source} — $${Number(pc.actual_amount ?? pc.amount ?? 0).toFixed(2)}`,
        onUndo: async () => {
          const created = await recreateDeleted<any>({
            url: "/api/paychecks",
            body: {
              source: pc.source,
              amount: Number(pc.amount),
              expected_date: pc.expected_date,
              notes: pc.notes || undefined,
            },
            domains: ["incomes"],
            queryKeyHead: "/api/paychecks",
            applyOptimistic: (old: any) => Array.isArray(old) ? [pc, ...old] : old,
            successTitle: "Paycheck restored",
            errorTitle: "Couldn't restore paycheck",
          });
          // The create route can't set confirmed/actual_amount — replay the
          // confirmation so a received paycheck comes back received.
          if (created?.id && pc.confirmed) {
            try {
              await apiRequest("PATCH", `/api/paychecks/${created.id}/confirm`, { actual_amount: pc.actual_amount });
            } catch { /* best-effort — the row itself is restored */ }
            invalidateDomain("incomes");
          }
        },
      });
    },
    onError: (err: Error, _v, ctx) => {
      if (ctx?.prev) { for (const [key, data] of ctx.prev) queryClient.setQueryData(key, data); }
      toast({ title: "Failed to delete paycheck", description: formatApiError(err), variant: "destructive" });
    },
  });

  // Loan Amortization
  const { data: loanSchedules = [] } = useQuery<any[]>({ queryKey: ["/api/loans/schedule"] });
  const markLoanPaymentMut = useMutation<void, Error, string, { prev: [readonly unknown[], unknown][] }>({
    mutationFn: async (id: string) => { await apiRequest("PATCH", `/api/loans/payment/${id}/mark`, {}); },
    onMutate: async (id) => {
      // Optimistic: flip the payment row to paid immediately so the UI feels instant.
      await queryClient.cancelQueries({ queryKey: ["/api/loans/schedule"] });
      const prev = queryClient.getQueriesData({ queryKey: ["/api/loans/schedule"] });
      queryClient.setQueriesData({ queryKey: ["/api/loans/schedule"] }, (old: any) => {
        if (!Array.isArray(old)) return old;
        const today = new Date().toLocaleDateString('en-CA', { timeZone: BROWSER_TIMEZONE });
        return old.map((schedule: any) => {
          if (!schedule || !Array.isArray(schedule.payments)) return schedule;
          return {
            ...schedule,
            payments: schedule.payments.map((p: any) =>
              p?.id === id ? { ...p, paid: true, paidDate: p.paidDate || today, status: "paid" } : p
            ),
          };
        });
      });
      return { prev };
    },
    onSuccess: () => {
      // The obligation domain (loans/schedule, cashflow, dashboard, stats) and
      // the expense row a payment writes both come back on the write's own
      // manifest — the server names what it wrote, so this screen doesn't.
      toast({ title: "Loan payment marked as paid" });
    },
    onError: (err: Error, _v, ctx) => {
      if (ctx?.prev) { for (const [key, data] of ctx.prev) queryClient.setQueryData(key, data); }
      toast({ title: "Failed to mark payment", description: formatApiError(err), variant: "destructive" });
    },
  });

  // ── Incomes (separate from paychecks: recurring income streams) ──────────
  // PROFILE-SCOPE FIX (BUG-20260709-income-leak): this query MUST send the
  // active profile filter, like every other query on this page. Without the
  // explicit queryFn + scoped key it hit the bare /api/incomes and summed ALL
  // incomes into `monthlyIncome` — so INCOME · MTD and CASH FLOW showed the
  // same total (e.g. $32,700) under EVERY profile, including brand-new ones
  // that have no income. The server already scopes /api/incomes by profileIds
  // (orphans fall through to the self profile only), so passing the param is
  // all that's needed; keying on mode/ids makes switching profiles refetch.
  const { data: incomesData } = useQuery<any[]>({
    queryKey: ["/api/incomes", filterMode, ...filterIds],
    queryFn: () => apiRequest("GET", `/api/incomes${profileParam}`).then(r => r.json()),
  });
  const incomes: any[] = incomesData ?? [];

  // RACE FIX: payload passed as variables — see addExpenseMutation comment.
  type NewIncomeVars = {
    description: string; amount: number; category: string; frequency: string; date?: string; profileId?: string;
    /** How the amount was stated: one payment, a yearly salary or an hourly rate (shared/income-status). */
    basis?: "payment" | "year" | "hour"; hours?: number; variable?: boolean; accountId?: string; linkId?: string;
  };
  const addIncomeMut = useMutation<{ description: string; amount: number }, Error, NewIncomeVars, { prev: [readonly unknown[], unknown][]; tempId: string }>({
    mutationFn: async (vars) => {
      const amt = vars.amount;
      if (!isFinite(amt) || amt <= 0) throw new Error("Amount must be a positive number");
      const desc = vars.description.trim();
      if (!desc) throw new Error("Description is required");
      // Bug #5: prefer the dialog's own profile picker; fall back to the
      // page-level expenseProfileId chip so users who don't change it still
      // get correct attribution.
      const chosenProfileId = vars.profileId || expenseProfileId;
      await apiRequest("POST", "/api/incomes", {
        description: desc,
        amount: amt,
        category: vars.category,
        frequency: vars.frequency,
        date: vars.date || new Date().toLocaleDateString('en-CA', { timeZone: BROWSER_TIMEZONE }),
        tags: [],
        ...(chosenProfileId ? { linkedProfiles: [chosenProfileId] } : {}),
        // The server cuts a yearly salary or an hourly rate into one payment
        // from the schedule and keeps the statement (POST /api/incomes terms).
        ...(vars.basis === "year" || vars.basis === "hour" || vars.variable
          ? { terms: {
              ...(vars.basis === "year" ? { annual: amt } : {}),
              ...(vars.basis === "hour" ? { hourlyRate: amt, hoursPerWeek: vars.hours } : {}),
              ...(vars.variable ? { variable: true } : {}),
            } }
          : {}),
        ...(vars.accountId || vars.linkId ? { links: { accountId: vars.accountId || null, linkIds: vars.linkId ? [vars.linkId] : [] } } : {}),
      });
      return { description: desc, amount: amt };
    },
    onMutate: async (vars) => {
      const amt = vars.amount;
      const desc = vars.description.trim();
      const tempId = `temp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      if (!isFinite(amt) || amt <= 0 || !desc) return { prev: [], tempId };
      const chosenProfileId = vars.profileId || expenseProfileId;
      await queryClient.cancelQueries({ queryKey: ["/api/incomes"] });
      const prev = queryClient.getQueriesData({ queryKey: ["/api/incomes"] });
      const temp: any = {
        id: tempId,
        description: desc,
        // One payment, as the server will store it (perPaymentAmount).
        amount: vars.basis === "year" ? (perPaymentAmount(vars.frequency, { annual: amt }) ?? amt)
          : vars.basis === "hour" ? (perPaymentAmount(vars.frequency, { hourlyRate: amt, hoursPerWeek: vars.hours }) ?? amt)
          : amt,
        category: vars.category,
        frequency: vars.frequency,
        date: vars.date || new Date().toLocaleDateString('en-CA', { timeZone: BROWSER_TIMEZONE }),
        tags: [],
        linkedProfiles: chosenProfileId ? [chosenProfileId] : [],
        _optimistic: true,
      };
      queryClient.setQueriesData({ queryKey: ["/api/incomes"] }, (old: any) =>
        Array.isArray(old) ? [temp, ...old] : old
      );
      return { prev, tempId };
    },
    onSuccess: ({ description, amount }) => {
      invalidateDomain("incomes");
      toast({ title: `Income added`, description: `${description} — $${amount.toFixed(2)}` });
    },
    onError: (err: Error, _v, ctx) => {
      if (ctx?.prev) { for (const [key, data] of ctx.prev) queryClient.setQueryData(key, data); }
      toast({ title: "Failed to add income", description: formatApiError(err), variant: "destructive" });
    },
  });

  const editIncomeMut = useMutation<void, Error, { id: string; before: any }, { prev: [readonly unknown[], unknown][] }>({
    // `before` travels with the call: the save handler clears `editingIncome`
    // right after `mutate`, and the mutation runs after that re-render, so
    // reading the state here saw null and the whole form went out again.
    mutationFn: async (input: { id: string; before: any }) => {
      const amt = parseFloat(editIncomeForm.amount);
      if (!isFinite(amt) || amt <= 0) throw new Error("Amount must be a positive number");
      const desc = editIncomeForm.description.trim();
      if (!desc) throw new Error("Description is required");
      // Bug #5: Edit Income previously never sent linkedProfiles, so users
      // could not re-attribute an income without delete+recreate. Now sends
      // the chosen profile (or [] to clear). Pairs with bug #4 server fix.
      // Only what changed (D213): the form was seeded from the income and
      // used to write every field back, reverting whatever another device
      // changed while this dialog sat open.
      const before = input.before;
      const seededIncome = before ? {
        description: before.description ?? "",
        amount: Number(before.amount ?? 0),
        category: before.category ?? "salary",
        frequency: before.frequency ?? "monthly",
        date: before.date?.slice(0, 10) ?? "",
        linkedProfiles: before.linkedProfiles ?? [],
      } : undefined;
      const incomePatch = changedFieldsOnly(seededIncome, {
        description: desc,
        amount: amt,
        category: editIncomeForm.category,
        frequency: editIncomeForm.frequency,
        ...(editIncomeForm.date ? { date: editIncomeForm.date } : {}),
        linkedProfiles: editIncomeForm.profileId ? [editIncomeForm.profileId] : [],
      });
      if (Object.keys(incomePatch).length > 0) await apiRequest("PATCH", `/api/incomes/${input.id}`, incomePatch);
    },
    onMutate: async ({ id }) => {
      const amt = parseFloat(editIncomeForm.amount);
      const desc = editIncomeForm.description.trim();
      if (!isFinite(amt) || amt <= 0 || !desc) return { prev: [] };
      await queryClient.cancelQueries({ queryKey: ["/api/incomes"] });
      const prev = queryClient.getQueriesData({ queryKey: ["/api/incomes"] });
      queryClient.setQueriesData({ queryKey: ["/api/incomes"] }, (old: any) => {
        if (!Array.isArray(old)) return old;
        return old.map((i: any) => i.id === id ? {
          ...i,
          description: desc,
          amount: amt,
          category: editIncomeForm.category,
          frequency: editIncomeForm.frequency,
          ...(editIncomeForm.date ? { date: editIncomeForm.date } : {}),
          linkedProfiles: editIncomeForm.profileId ? [editIncomeForm.profileId] : [],
        } : i);
      });
      return { prev };
    },
    onSuccess: () => {
      invalidateDomain("incomes");
      toast({ title: "Income updated" });
    },
    onError: (err: Error, _v, ctx) => {
      if (ctx?.prev) { for (const [key, data] of ctx.prev) queryClient.setQueryData(key, data); }
      toast({ title: "Failed to update income", description: formatApiError(err), variant: "destructive" });
    },
  });

  // P2 undo: variables carry the FULL income row (not just the id) so the
  // delete toast can offer Undo — restore re-creates via POST /api/incomes
  // (the insert schema accepts every user-entered field; only id/createdAt
  // are server-generated).
  const deleteIncomeMut = useMutation<any, Error, any, { prev: [readonly unknown[], unknown][] }>({
    mutationFn: async (income: any) => { await apiRequest("DELETE", `/api/incomes/${income.id}`); return income; },
    onMutate: async (income) => {
      await queryClient.cancelQueries({ queryKey: ["/api/incomes"] });
      const prev = queryClient.getQueriesData({ queryKey: ["/api/incomes"] });
      queryClient.setQueriesData({ queryKey: ["/api/incomes"] }, (old: any) =>
        Array.isArray(old) ? old.filter((i: any) => i.id !== income.id) : old
      );
      return { prev };
    },
    onSuccess: (_d, income) => {
      invalidateDomain("incomes");
      showUndoToast({
        title: "Income deleted",
        description: `${income.description} — $${Number(income.amount || 0).toFixed(2)}`,
        onUndo: () => recreateDeleted({
          url: "/api/incomes",
          body: {
            description: income.description,
            amount: Number(income.amount),
            category: income.category || "salary",
            frequency: income.frequency || "monthly",
            date: income.date ? String(income.date).slice(0, 10) : undefined,
            tags: income.tags || [],
            linkedProfiles: income.linkedProfiles || [],
          },
          domains: ["incomes"],
          queryKeyHead: "/api/incomes",
          applyOptimistic: (old: any) => Array.isArray(old) ? [income, ...old] : old,
          successTitle: `"${income.description}" restored`,
          errorTitle: "Couldn't restore income",
        }),
      });
    },
    onError: (err: Error, _v, ctx) => {
      if (ctx?.prev) { for (const [key, data] of ctx.prev) queryClient.setQueryData(key, data); }
      toast({ title: "Failed to delete income", description: formatApiError(err), variant: "destructive" });
    },
  });

  // Cashflow
  // BUG-021: must use user-local month — toISOString() returns UTC, which can
  // tip into next month for Pacific users in the evening (Dashboard shows May
  // while Finance showed April). Match dashboard's `currentMonth` derivation.
  const cfMonth = new Date().toLocaleDateString('en-CA', { timeZone: BROWSER_TIMEZONE }).slice(0, 7);
  const { data: cashflow = [] } = useQuery<any[]>({ queryKey: ["/api/cashflow", cfMonth] });

  // ── Money-overview data (2026-07 Finance redesign) ───────────────────────
  // Budgets (per-category limits) + net-worth trend history power the new
  // snapshot/budget cards. Scoped like every other query on this page.
  const { data: budgetData, isError: budgetsFailed, isLoading: budgetsLoading, refetch: refetchBudgets } = useQuery<any>({
    queryKey: ["/api/budgets", cfMonth, filterMode, ...filterIds],
    queryFn: () => apiRequest("GET", `/api/budgets?month=${cfMonth}${profileParam ? `&${profileParam.slice(1)}` : ""}`).then(r => r.json()),
  });
  const budgets: any[] = Array.isArray(budgetData?.budgets) ? budgetData.budgets : (Array.isArray(budgetData) ? budgetData : []);
  // Net worth over time, rebuilt by the server from the records
  // (shared/net-worth-history) — the sparkline's last point is today's total.
  const { data: nwHistory } = useQuery<any>({
    queryKey: ["/api/net-worth/history", filterMode, ...filterIds],
    queryFn: () => apiRequest("GET", `/api/net-worth/history${profileParam}${profileParam ? "&" : "?"}lookbackDays=120`).then(r => r.json()),
  });

  // ── The Finance tab's period (owner, 2026-12-02: "a 30 / 90 / 1 year cash
  // flow … that filter for the finance tab in general and all time"). A view,
  // never stored (Rule 4): every visit opens on this month. Every in / out /
  // net / savings / spending figure and popup below reads ONE computation for
  // the period (shared/cash-flow-period), the one the server's snapshot uses
  // for the month — everything on its day, a pay day still ahead not counted.
  const [cfPeriod, setCfPeriod] = useState<CashFlowPeriod>("month");
  const periodFlow: PeriodCashFlow | null = useMemo(() => {
    // Every list must have LOADED: a list still on its way is not an empty
    // one (Rule 7) — the tab counted a paycheck as missing while its list
    // was in flight (live check, 2026-12-02).
    if (!Array.isArray(expenses) || !Array.isArray(obligations) || !Array.isArray(incomesData) || !Array.isArray(paychecksData)) return null;
    return cashFlowForPeriod(cfPeriod, {
      incomes: incomes || [], paychecks: paychecks || [], expenses: expenses as any[],
      obligations: obligations as any[], profiles: (profiles || []) as any[],
      today: new Date().toLocaleDateString("en-CA", { timeZone: BROWSER_TIMEZONE }),
    });
  }, [cfPeriod, expenses, obligations, incomesData, paychecksData, profiles]);
  /** The period's figures in the shape every card reads; the month falls back
   *  to the snapshot's own while the lists load. Null: still loading. */
  const flowFigures = (snap: any): MonthCashFlow | null => periodFlow
    ? { receivedIn: periodFlow.received, assumedIn: periodFlow.assumedIn, incomeIn: periodFlow.in,
        comingIn: cfPeriod === "month" ? periodFlow.comingInTotal : 0, spent: periodFlow.spent,
        assumedBills: periodFlow.assumedBills, out: periodFlow.out, net: periodFlow.net, savingsRatePct: periodFlow.savingsRatePct }
    : cfPeriod === "month" ? monthCashFlow(snap) : null;

  // The Finance Bills card and popup have no Pay button (owner 2026-11-21):
  // a recurring bill's elapsed due dates are assumed paid
  // (shared/bills-timeline). A payment is still recorded from the bill's page.

  // ── Cashflow upsert mutation (POST /api/cashflow) ────────────────────────
  // RACE FIX: payload passed as variables — see addExpenseMutation comment.
  type CashflowVars = { month: string; week: string; projected_income: string; projected_expenses: string; actual_income: string; actual_expenses: string };
  const addCashflowMut = useMutation<void, Error, CashflowVars, { prev: [readonly unknown[], unknown][] }>({
    mutationFn: async (vars) => {
      const wk = parseInt(vars.week, 10);
      if (!isFinite(wk) || wk < 1 || wk > 6) throw new Error("Week must be between 1 and 6");
      if (!/^\d{4}-\d{2}$/.test(vars.month)) throw new Error("Month must be in YYYY-MM format");
      const body: Record<string, any> = { month: vars.month, week: wk };
      for (const k of ["projected_income", "projected_expenses", "actual_income", "actual_expenses"] as const) {
        const raw = (vars as any)[k] as string;
        if (raw === "" || raw == null) continue;
        const n = Number(raw);
        if (!isFinite(n)) throw new Error(`${k} must be a number`);
        body[k] = n;
      }
      await apiRequest("POST", "/api/cashflow", body);
    },
    onMutate: async (vars) => {
      // Optimistic upsert: merge the new row into the cached cashflow list so the
      // chart/table updates immediately. Server is the source of truth on refetch.
      const wk = parseInt(vars.week, 10);
      if (!isFinite(wk) || wk < 1 || wk > 6) return { prev: [] };
      if (!/^\d{4}-\d{2}$/.test(vars.month)) return { prev: [] };
      const numeric: Record<string, number> = {};
      for (const k of ["projected_income", "projected_expenses", "actual_income", "actual_expenses"] as const) {
        const raw = (vars as any)[k] as string;
        if (raw === "" || raw == null) continue;
        const n = Number(raw);
        if (isFinite(n)) numeric[k] = n;
      }
      await queryClient.cancelQueries({ queryKey: ["/api/cashflow"] });
      const prev = queryClient.getQueriesData({ queryKey: ["/api/cashflow"] });
      queryClient.setQueriesData({ queryKey: ["/api/cashflow"] }, (old: any) => {
        if (!Array.isArray(old)) return old;
        const idx = old.findIndex((c: any) => c?.month === vars.month && Number(c?.week) === wk);
        if (idx >= 0) {
          const merged = { ...old[idx], ...numeric, month: vars.month, week: wk };
          return old.map((c: any, i: number) => i === idx ? merged : c);
        }
        const temp = {
          id: `temp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          month: vars.month,
          week: wk,
          projected_income: numeric.projected_income ?? 0,
          projected_expenses: numeric.projected_expenses ?? 0,
          actual_income: numeric.actual_income ?? 0,
          actual_expenses: numeric.actual_expenses ?? 0,
          _optimistic: true,
        };
        return [...old, temp];
      });
      return { prev };
    },
    onSuccess: () => {
      // No dedicated "cashflow" bus domain — keep the direct key, and let the
      // "dashboard" domain ripple the derived surfaces (stats, insights, digest).
      queryClient.invalidateQueries({ queryKey: ["/api/cashflow"] });
      invalidateDomain("dashboard");
      toast({ title: "Cashflow entry saved" });
    },
    onError: (err: Error, _v, ctx) => {
      if (ctx?.prev) { for (const [key, data] of ctx.prev) queryClient.setQueryData(key, data); }
      toast({ title: "Failed to save cashflow", description: formatApiError(err), variant: "destructive" });
    },
  });

  // ── ALL useMemo hooks MUST be before early returns (React Rules of Hooks) ──
  // Apply profile filter client-side using the shared rule so finance,
  // calendar, dashboard and the server agree on what "active filter" means.
  const filterCtx = useMemo(() => ({
    selectedIds: filterMode === "everyone" ? [] : filterIds,
    allProfiles: (profiles || []).map((p: any) => ({ id: p.id, type: p.type, parentProfileId: (p as any).parentProfileId ?? null })),
    assetPartyLinks: assetPartyLinks || [],
    liabilityProfileLinks: liabilityProfileLinks || [],
  }), [filterMode, filterIds, profiles, assetPartyLinks, liabilityProfileLinks]);
  const profileFiltered = useMemo(
    () => (expenses || []).filter(e => passesProfileFilter(e.linkedProfiles, filterCtx)),
    [expenses, filterCtx],
  );
  // Category + free-text search + date range (shared/expense-view drives search).
  const rangeStart = useMemo(() => {
    if (dateRange === "all") return null;
    const now = new Date();
    if (dateRange === "month") return new Date(now.getFullYear(), now.getMonth(), 1);
    if (dateRange === "year") return new Date(now.getFullYear(), 0, 1);
    return new Date(now.getTime() - 30 * 86400000); // 30d
  }, [dateRange]);
  const filtered = useMemo(() => profileFiltered.filter(e => {
    // Compare CANONICAL categories, so a row stored under an older spelling
    // ("phone", "automotive") is found by the bucket the forms offer.
    if (filterCategory !== "all" && canonicalExpenseCategory(e.category) !== canonicalExpenseCategory(filterCategory)) return false;
    if (rangeStart) {
      const d = new Date((e.date?.slice(0, 10) || "") + "T00:00:00");
      if (isNaN(d.getTime()) || d < rangeStart) return false;
    }
    return matchesExpenseSearch(e, searchQuery);
  }), [profileFiltered, filterCategory, searchQuery, rangeStart]);
  // List ordering is user-selectable. Filters (above) drive totals/chart; sort
  // only reorders the rendered rows.
  const sortedExpenses = useMemo(() => sortExpenses(filtered, sortBy), [filtered, sortBy]);
  // Render the list in pages. Every row is a component tree with two
  // formatted strings, and this card used to mount ALL of them at once — with
  // ~900 expenses that was 1.2s of main-thread time on open and ~3s after each
  // add (the optimistic patch re-rendered the whole list several times).
  // Totals, the chart and the category chips still read the full filtered set
  // above; only the rows on screen are paged.
  const EXPENSE_PAGE = 60;
  const [visibleCount, setVisibleCount] = useState(EXPENSE_PAGE);
  useEffect(() => { setVisibleCount(EXPENSE_PAGE); }, [filterCategory, searchQuery, rangeStart, sortBy, filterMode, filterIds.join(",")]);
  const visibleExpenses = useMemo(() => sortedExpenses.slice(0, visibleCount), [sortedExpenses, visibleCount]);
  // A highlighted row beyond the first page is paged in, never left unseen.
  useEffect(() => {
    if (!highlightId) return;
    const idx = sortedExpenses.findIndex((e) => e.id === highlightId);
    if (idx >= visibleCount) setVisibleCount(idx + 1);
  }, [highlightId, sortedExpenses, visibleCount]);
  // Rule 15: the manual `expenses` ledger, summed by the ONE shared calc.
  const total = useMemo(() => sumExpenses(filtered), [filtered]);

  // Group by category
  // Canonical keys, so a row saved as "automotive" and one saved as "vehicle"
  // are one bar rather than two.
  const byCategory = useMemo(() => spendByCategory(filtered, { keyOf: canonicalExpenseCategory }), [filtered]);
  // Donut slices: the same canonical buckets, ranked, the tail folded into "Other".
  const categorySlices = useMemo(() => rankSlices(
    Object.entries(byCategory).map(([key, amount]) => ({ key, label: categoryLabel(key), amount })),
    { max: 7 },
  ), [byCategory]);
  // Spending per month for the same filtered set — each bucket summed by the
  // ONE ledger calc (shared/expense-ledger monthlySpend).
  const monthlyData = useMemo(() => trendMonths(dateRange, localTodayISO())
    .map((ym) => ({ key: ym, label: periodLabel(ym), amount: Math.round(monthlySpend(filtered, ym) * 100) / 100 })), [filtered, dateRange]);
  const activeExpenseFilters = [
    ...(filterCategory !== "all" ? [categoryLabel(filterCategory as any)] : []),
    ...(dateRange !== "all" ? [EXPENSE_RANGE_LABEL[dateRange]] : []),
    ...(searchQuery.trim() ? [`"${searchQuery.trim()}"`] : []),
  ];
  // The filter offers the canonical buckets actually present in the data — so
  // every option it lists is one the Add and Edit forms can also produce.
  const categories = useMemo(
    () => [...new Set(profileFiltered.map(e => canonicalExpenseCategory(e.category)))]
      .sort((a, b) => categoryLabel(a).localeCompare(categoryLabel(b))),
    [profileFiltered],
  );

  // BUG-G: Subscriptions section. Subscription profiles (type==="subscription")
  // are owned by a person via parentProfileId. Respect the active profile filter:
  // show all when "everyone", otherwise only subs whose parent is selected (or
  // the sub itself is directly selected). Exclude soft-deleted rows.
  const subscriptions = useMemo(() => {
    const emptySelfIds = new Set<string>();
    return (profiles || []).filter((p: any) => {
      if (p.type !== "subscription") return false;
      if (p.deletedAt || p.deleted_at) return false;
      if (filterMode === "everyone" || filterIds.length === 0) return true;
      // Canonical ownership candidates (id, parent, linked co-owners) — the
      // inline parent-only check hid a subscription owned through a linked party.
      return isInScope(
        ownerCandidatesForProfile(p, assetPartyLinks, liabilityProfileLinks, profiles),
        { selectedIds: filterIds, selfIds: emptySelfIds },
        "out_of_scope",
      );
    });
  }, [profiles, filterMode, filterIds, assetPartyLinks, liabilityProfileLinks]);

  // Group loans by loan_name
  const loanGroups = useMemo(() => loanSchedules.reduce((acc: Record<string, any[]>, entry: any) => {
    const name = entry.loan_name || "Unknown";
    (acc[name] = acc[name] || []).push(entry);
    return acc;
  }, {}), [loanSchedules]);
  // Loans that CAN be amortized but have no stored schedule row. This section
  // counted only the `loan_amortization` table, which nothing populates on its
  // own — so a car loan with a balance, a 6.49% rate and a monthly payment
  // showed as "Loan Schedules (0) · No loan schedules found." Its projected
  // schedule lives on the loan's own page, so list it and link there.
  // ONE scope test for the profile-backed money on this page. The Accounts
  // card was handed the unfiltered list, so "Loan balances" carried another
  // person's student loan while the page was scoped to you.
  const profileInScope = useMemo(() => {
    const emptySelfIds = new Set<string>();
    return (p: any) => filterMode === "everyone" || filterIds.length === 0 || isInScope(
      ownerCandidatesForProfile(p, assetPartyLinks, liabilityProfileLinks, profiles),
      { selectedIds: filterIds, selfIds: emptySelfIds },
      "out_of_scope",
    );
  }, [profiles, filterMode, filterIds, assetPartyLinks, liabilityProfileLinks]);
  const scopedProfiles = useMemo(() => ((profiles as any[]) || []).filter(profileInScope), [profiles, profileInScope]);
  const loansWithoutSchedule = useMemo(() => {
    const scheduled = new Set(loanSchedules.map((e: any) => String(e.loan_name || "").toLowerCase()));
    const inScope = profileInScope;
    return (profiles || [])
      .filter((p: any) => !p.deletedAt && !p.deleted_at && inScope(p)
        && isNetWorthLiabilityProfile(p)
        && isAmortizable((p as any).type_key ?? (p as any).typeKey)
        && !scheduled.has(String(p.name || "").toLowerCase()))
      .map((p: any) => {
        const f = p.fields || {};
        const balance = resolveLiabilityBalance(f);
        const rate = resolveAnnualRate(f);
        // ONE payoff (shared/loan-facts): the same amortization the loan's
        // own page shows. Reading the stored contract term here said "67 mo
        // left" against the page's "64 mo" for the same loan (F-12).
        const payoff = loanPayoff(f, localTodayISO());
        const months = payoff.monthlyPayment > 0 && !payoff.neverAmortizes && !payoff.beyondHorizon ? payoff.remainingMonths : loanStoredTermMonths(f);
        const payment = payoff.monthlyPayment;
        return { id: p.id, name: p.name as string, balance, rate, months, payment };
      })
      .filter((l: { balance: number }) => l.balance > 0)
      .sort((a: { balance: number }, b: { balance: number }) => b.balance - a.balance);
  }, [profiles, loanSchedules, profileInScope]);

  // ── Early returns (after ALL hooks including useMemo) ──
  if (isLoading) {
    return (
      <StuckLoadingGuard active onRetry={() => refetch()}>
        <div className="p-4 space-y-3">
          <Skeleton className="h-8 w-48 rounded-full" />
          <BubbleSkeletonGrid count={4} rows={2} height={140} className="grid-cols-1 sm:grid-cols-2" />
        </div>
      </StuckLoadingGuard>
    );
  }

  if (error) return (
    <div className="p-4 text-center">
      <AlertCircle className="h-8 w-8 text-destructive mx-auto mb-2" />
      <p className="text-sm text-destructive">Failed to load data</p>
      <Button variant="outline" size="sm" className="mt-2" onClick={() => refetch()}>Retry</Button>
    </div>
  );

  return (
    <div className="p-4 md:p-6 space-y-6 overflow-y-auto h-full pb-24" data-testid="page-finance">
      {/* Standalone only: the hub shell owns back-nav and the profile
          switcher, and the tab row above already names this tab — so
          embedded there is no page header at all (2026-08-13). */}
      {!hubEmbedded && (
        <div className="flex items-center gap-3">
          {/* Round-6 fix (BUG-014): previously rendered a wouter <Link href="/dashboard"/>
              which navigates but does not pop history. On some platforms (mobile back
              gesture, dashboard → finance → expense detail → back) this could end up
              looking inert. Use a real button that calls history.back() with a hard
              fallback to /dashboard when there's nothing to pop. */}
          <button
            type="button"
            onClick={() => {
              if (window.history.length > 1) {
                window.history.back();
              } else {
                window.location.href = "/dashboard";
              }
            }}
            className="inline-flex items-center justify-center rounded-md w-8 h-8 hover:bg-muted transition-colors"
            aria-label="Back"
            data-testid="button-back"
          >
            <ArrowLeft className="w-4 h-4" />
          </button>

          <MultiProfileFilter
            // Reactive via useProfileScope — the chip writes to the global store
            // and this page re-renders from it; no local state to sync.
            onChange={() => {}}
            compact
          />
        </div>
      )}
            {/* ADD EXPENSE LIVES WITH THE EXPENSES (2026-08-13, user request).
                Logging a spend was the first thing on the page — above net
                worth, cash flow and every account — which made Finance read as
                a data-entry form rather than a picture of your money. The
                dialog stays here (it is a portal, and `addOpen` is also driven
                by the ?new=expense deep link), but its trigger now sits in the
                Recent Expenses header, where expenses are actually browsed. */}
            <Dialog open={addOpen} onOpenChange={(open) => { setAddOpen(open); if (!open) { setNewExpense({ description: "", amount: "", category: "general", vendor: "", date: todayLocalISO }); setCategoryPicked(false); setAddAttempt(false); setAddDateError(null); } }}>
              <DialogContent>
                <DialogHeader>
                  <DialogTitle>Add Expense</DialogTitle>
                </DialogHeader>
                <div className="space-y-3">
                  <div><Label className="text-xs">Description <span className="text-destructive">*</span></Label>
                    <Input
                      placeholder="What was it for?"
                      value={newExpense.description}
                      // Suggest the category from the words (the same classifier
                      // chat uses) until the user picks one themselves (F-23).
                      onChange={e => setNewExpense(p => ({ ...p, description: e.target.value, ...(categoryPicked ? {} : { category: guessExpenseCategory(e.target.value, p.vendor) || "general" }) }))}
                      data-testid="input-expense-description"
                      aria-invalid={addAttempt && !newExpense.description.trim() ? true : undefined}
                      className={addAttempt && !newExpense.description.trim() ? "border-destructive focus-visible:ring-destructive" : ""}
                    /></div>
                  <div className="grid grid-cols-2 gap-3">
                    <div><Label className="text-xs">Amount ($) <span className="text-destructive">*</span></Label>
                      {/* U5: enforce non-negative amounts at the input level */}
                      <Input
                        type="number" inputMode="decimal" step="0.01" min="0" max="999999999"
                        placeholder="0.00"
                        value={newExpense.amount}
                        onChange={e => setNewExpense(p => ({ ...p, amount: e.target.value }))}
                        data-testid="input-expense-amount"
                        aria-invalid={addAttempt && (!newExpense.amount || parseFloat(newExpense.amount) <= 0) ? true : undefined}
                        className={addAttempt && (!newExpense.amount || parseFloat(newExpense.amount) <= 0) ? "border-destructive focus-visible:ring-destructive" : ""}
                      /></div>
                    <div><Label className="text-xs">Category</Label>
                      <Select value={newExpense.category} onValueChange={v => { setCategoryPicked(true); setNewExpense(p => ({ ...p, category: v })); }}>
                        <SelectTrigger data-testid="select-expense-category"><SelectValue /></SelectTrigger>
                        <SelectContent>
                          {EXPENSE_CATEGORY_OPTIONS.map(c => (<SelectItem key={c} value={c}>{categoryLabel(c)}</SelectItem>))}
                        </SelectContent>
                      </Select></div>
                  </div>
                  <div><Label className="text-xs">Vendor (optional)</Label>
                    <Input placeholder="Store or vendor name" value={newExpense.vendor} onChange={e => setNewExpense(p => ({ ...p, vendor: e.target.value }))} data-testid="input-expense-vendor" /></div>
                  {/* Round-6 fix (BUG-016): Add Expense was missing a Date field, while Edit Expense had one.
                      Default to today (user TZ); user can override for backdated entries. */}
                  <div><Label className="text-xs">Date</Label>
                    <Input type="date" ref={addDateRef} value={newExpense.date}
                      onChange={e => { setAddDateError(null); setNewExpense(p => ({ ...p, date: e.target.value })); }}
                      aria-invalid={addDateError ? true : undefined}
                      data-testid="input-expense-date" />
                    {addDateError && <p className="text-xs text-destructive mt-1" role="alert" data-testid="expense-date-error">{addDateError}</p>}
                  </div>
                  <div><Label className="text-xs">Profile</Label>
                    <Select value={expenseProfileId} onValueChange={setExpenseProfileId}>
                      <SelectTrigger data-testid="select-expense-profile"><SelectValue placeholder="Profile" /></SelectTrigger>
                      <SelectContent>
                        {(profiles || []).filter((p: any) => ["self", "person", "pet"].includes(p.type)).sort(sortProfilesForSelect).map((p: any) => (
                          <SelectItem key={p.id} value={p.id}>{p.type === "self" ? "Me" : p.name}</SelectItem>
                        ))}
                      </SelectContent>
                    </Select></div>
                  {/* Paid from — optional. Choosing an account links the expense
                      to it AND moves that account's balance, so the ledger and
                      the balance can't drift apart. Only rendered once the user
                      actually has accounts. */}
                  {accountOptions.length > 0 && (
                    <div><Label className="text-xs">Paid from (optional)</Label>
                      <Select value={expenseAccountId || "__none"} onValueChange={v => setExpenseAccountId(v === "__none" ? "" : v)}>
                        <SelectTrigger data-testid="select-expense-account"><SelectValue placeholder="No account" /></SelectTrigger>
                        <SelectContent>
                          <SelectItem value="__none">Don't track an account</SelectItem>
                          {accountOptions.map((a) => (
                            <SelectItem key={a.id} value={a.id}>
                              {a.name} — {formatMoney(a.balance)}{a.isDebt ? " owed" : ""}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select></div>
                  )}
                  {/* BUG-023: validation feedback. Before submit attempt: show
                      a muted hint. After submit attempt with errors: show a
                      prominent destructive-colour message AND highlight the
                      offending field(s) with red borders (see aria-invalid /
                      className on inputs above). */}
                  {(!newExpense.description.trim() || !newExpense.amount || parseFloat(newExpense.amount) <= 0) && (
                    <p
                      className={addAttempt ? "text-xs font-medium text-destructive" : "text-xs text-muted-foreground"}
                      data-testid="hint-expense-required"
                    >
                      {!newExpense.description.trim() && !newExpense.amount
                        ? "Description and amount are required"
                        : !newExpense.description.trim()
                        ? "Description is required"
                        : !newExpense.amount
                        ? "Amount is required"
                        : "Amount must be greater than $0"}
                    </p>
                  )}
                  <Button
                    className="w-full"
                    onClick={() => {
                      // BUG-023: mark submit-attempted so red borders appear
                      // on the empty required fields. Defensive client-side
                      // checks still surface a toast; server validates too.
                      setAddAttempt(true);
                      if (!newExpense.description.trim()) {
                        toast({ title: "Description is required", variant: "destructive" });
                        return;
                      }
                      const amt = parseFloat(newExpense.amount);
                      if (!newExpense.amount || isNaN(amt) || amt <= 0) {
                        toast({ title: "Amount must be greater than $0", variant: "destructive" });
                        return;
                      }
                      // The server refuses a third decimal (D286); saying so here keeps
                      // the form open with what was typed instead of closing it on
                      // the optimistic path and losing the entry to a toast (D287).
                      if (!isWholeCents(amt)) {
                        toast({ title: SUB_CENT_AMOUNT_MESSAGE, variant: "destructive" });
                        return;
                      }
                      // A half-typed date is not "no date" (Rule 6): it used to
                      // be sent as "" and filed TODAY (QA 2026-11-24, bug 9).
                      const addDateState = dateInputState(addDateRef.current);
                      if (addDateState === "partial" || (newExpense.date && !isCommittableDay(newExpense.date))) {
                        setAddDateError(UNFINISHED_DATE_MESSAGE);
                        return;
                      }
                      // Snapshot the payload BEFORE resetting the form (see the
                      // RACE FIX comment on addExpenseMutation).
                      const payload: NewExpenseVars = {
                        description: newExpense.description,
                        amount: amt,
                        category: newExpense.category,
                        categoryChosen: categoryPicked || undefined,
                        vendor: newExpense.vendor || undefined,
                        date: newExpense.date,
                        profileId: expenseProfileId || undefined,
                        accountId: expenseAccountId || undefined,
                      };
                      const twin = findDuplicateExpense(expenses, payload);
                      if (twin) {
                        setDuplicateExpense({ payload, existing: twin });
                        setAddAttempt(false);
                        return;
                      }
                      addExpenseMutation.mutate(payload);
                      // Close immediately — optimistic insert already populated the list.
                      setAddOpen(false);
                      setNewExpense({ description: "", amount: "", category: "general", vendor: "", date: todayLocalISO }); setCategoryPicked(false);
                      setExpenseAccountId("");
                      setAddAttempt(false);
                    }}
                    disabled={!newExpense.description.trim() || !newExpense.amount || !Number.isFinite(parseFloat(newExpense.amount)) || parseFloat(newExpense.amount) <= 0 || addExpenseMutation.isPending}
                    data-testid="button-save-expense"
                  >
                    {addExpenseMutation.isPending ? "Saving..." : "Save Expense"}
                  </Button>
                </div>
              </DialogContent>
            </Dialog>

      {/* ── Connected accounts (Stripe Financial Connections) ──
          Real bank balances, transactions, cash flow, spending, income and
          liabilities. Renders a compact "connect a bank" prompt when nothing is
          linked, so it never crowds out the manual view below. All totals come
          from the server's shared/finance-calc.ts module. */}
      {/* Sync from bank (Claude + Plaid): the button, when it last ran, and
          whether bank rows count in Portol's own figures (BS1–BS7). */}
      {/* Bank setup (connect a bank, sync from bank) is in Settings →
          Connections, never on this page (owner, 2026-12-06). */}
      {/* What this person's own records can say (owner, 2026-12-06: "dynamic
          that it knows your data and what your link data"): safe to spend
          once a cash account exists, confirmed-by-bank once bank rows have
          reached the ledger. Neither card exists without its records. */}
      <FinanceOutlook
        today={new Date().toLocaleDateString("en-CA", { timeZone: BROWSER_TIMEZONE })}
        expenses={Array.isArray(expenses) ? (expenses as any[]) : undefined}
        obligations={Array.isArray(obligations) ? obligations : undefined}
        incomes={Array.isArray(incomesData) ? incomes : undefined}
        paychecks={Array.isArray(paychecksData) ? paychecks : undefined}
        profiles={Array.isArray(profiles) ? profiles.filter((p: any) => !p.deletedAt && !p.deleted_at && profileInScope(p)) : undefined}
        upcoming={Array.isArray(enhanced?.financeSnapshot?.billsTimeline?.upcoming) ? enhanced.financeSnapshot.billsTimeline.upcoming : undefined}
      />

      <ConnectedFinance />

      {/* ── Money overview (2026-07 redesign) ── replaces the two ad-hoc KPI
          grids with the mockup snapshot/budgets/bills/balance-sheet/breakdown
          cards. All values derive from data already fetched above. */}
      {(() => {
        const snap = enhanced?.financeSnapshot || {};
        const ymNowTop = new Date().toLocaleDateString("en-CA", { timeZone: BROWSER_TIMEZONE }).slice(0, 7);
        const assetValue = Number(snap.totalAssetValue || 0);
        const liabilities = Number(snap.totalLiabilities || 0);
        const netWorth = netWorthFromTotals(assetValue, liabilities);

        // This month's change: the ONE figure every surface shows
        // (financeSnapshot.netWorthChange, shared/net-worth-history) — a % only
        // when the month's start can honestly be measured.
        const nwChange = snap.netWorthChange ?? null;
        const nwInsufficient = isInsufficient(nwChange);
        const nwChangeFailed = changeFailed(nwChange);
        const momPct = nwInsufficient || nwChangeFailed ? null : (nwChange?.pct ?? null);
        // Sparkline points, oldest → newest.
        const nwSeries = (readNetWorthHistory(nwHistory)?.points ?? []).map((r) => r.netWorth);

        // Cash flow, from the ONE definition the snapshot owns:
        //   IN  = recurring income streams + paychecks actually received
        //   OUT = this month's expenses + the bill money still owed this month
        // OUT used to be `spend + the monthly-equivalent of every bill`, which
        // counted a paid bill twice (paying one writes an expense) and pulled
        // next month's bills into this month. The snapshot fields are the
        // authority; the client fallbacks only cover an older cached payload.
        // QA 2026-09-18 BUG-05: month-to-date income is money that has
        // ARRIVED (snapshot.monthlyIncome is received-to-date now). The
        // full-month expectation is `projectedIncome`, shown as a labelled
        // aside, never as the headline.
        const monthlyIncome = snap.monthlyIncome != null
          ? Number(snap.monthlyIncome) || 0
          : incomeArrivedNow(incomes || [], paychecks || [], BROWSER_TIMEZONE);
        const projectedIncome = snap.projectedIncome != null ? Number(snap.projectedIncome) || 0 : null;
        // The one-off part of this month's income, so the card can say what
        // the figure is made of (the snapshot's recurringIncome includes it).
        // Dated on or before today — a bonus due next week has not arrived.
        const oneTimeIncomeNow = (incomes || []).reduce((sum: number, i: any) =>
          canonicalIncomeFrequency(i?.frequency) === "once" && String(i?.date || "").slice(0, 7) === ymNowTop && String(i?.date || "").slice(0, 10) <= todayLocalISO ? sum + (Number(i?.amount) || 0) : sum, 0);
        const spendMtd = Number(snap.totalMonthlySpend || 0);
        const billsStillOwed = Number(snap.unpaidBillsThisMonth ?? snap.monthlyObligationTotal ?? 0) || 0;
        // The month's cash flow, savings rate and income — ONE definition for
        // every surface (shared/month-cash-flow): the month's expected income
        // against what was spent plus the bills still due.
        const cf: MonthCashFlow = flowFigures(snap) ?? monthCashFlow(snap);
        const cashOut = cf.out;
        const savingsRate = cf.savingsRatePct;

        // Budgets are monthly: their spent is the MONTH's (snapshot); the
        // category breakdown follows the period picked.
        const monthSpendByCat: Record<string, number> = snap.spendByCategory || {};
        const spendByCat: Record<string, number> = periodFlow ? periodFlow.spendByCategory : monthSpendByCat;
        const budgetRows = (budgets || [])
          .map((b: any) => ({
            category: String(b.category || "general"),
            limit: Number(b.amount ?? b.limit ?? 0),
            spent: Number(monthSpendByCat[String(b.category || "").toLowerCase()] ?? monthSpendByCat[b.category] ?? 0),
          }))
          .filter((b: { limit: number }) => b.limit > 0);

        // ONE timeline for the Bills Due KPI, the Bills card and the
        // BillsDuePopup it opens: the server's billsTimeline, untrimmed
        // (ARCHITECTURE §10.1). A recurring bill's elapsed due dates are
        // assumed paid there (owner 2026-11-21), so nothing is "overdue".
        const billsTimeline = readBillsTimeline(snap);
        const upcomingBillsList = billsTimeline.upcoming;

        const monthLabel = cfPeriod === "month"
          ? new Date().toLocaleDateString("en-US", { month: "short", timeZone: BROWSER_TIMEZONE }).toUpperCase()
          : CASH_FLOW_PERIOD_LABELS[cfPeriod].toUpperCase();

        // Financial alerts & insights — derived, honest, each deep-links.
        const alerts: Array<{ id: string; text: string; tone: "pos" | "neg" | "warn"; onClick?: () => void }> = [];
        const breached = budgetRows.filter(b => b.spent > b.limit);
        for (const b of breached.slice(0, 2)) alerts.push({ id: `budget-${b.category}`, tone: "warn", text: `${b.category[0].toUpperCase()}${b.category.slice(1)} spending is over budget (${Math.round((b.spent / b.limit) * 100)}%).`, onClick: () => setFinancePopup("budget") });
        if (savingsRate != null && savingsRate >= 15) alerts.push({ id: "savings", tone: "pos", text: `Great job — you're saving ${savingsRate}% of income this month.` });
        // An expected paycheck whose date has passed and that was never marked
        // received. Two of them sat overdue in the list while nothing above it
        // said a word. One that a received row for the same day and amount
        // already covers is satisfied, not late (F-14 / BUG-07).
        const lateRows = latePaychecks(paychecks || [], todayLocalISO);
        if (lateRows.length > 0) alerts.push({
          id: "paychecks-late", tone: "warn",
          text: `${lateRows.length} expected paycheck${lateRows.length > 1 ? "s are" : " is"} past its date and not marked received (${formatMoney(lateRows.reduce((sum: number, pc: any) => sum + (Number(pc.actual_amount ?? pc.amount) || 0), 0))}).`,
          onClick: () => document.querySelector('[data-testid="finance-paychecks"]')?.scrollIntoView({ behavior: "smooth", block: "start" }),
        });
        const soonBill = upcomingBillsList.filter((b: any) => b.daysUntil >= 0 && b.daysUntil <= 7);
        if (soonBill.length > 0) alerts.push({ id: "soon", tone: "warn", text: `${soonBill.length} bill${soonBill.length > 1 ? "s" : ""} due in the next 7 days totaling $${soonBill.reduce((s: number, b: any) => s + (Number(b.amount) || 0), 0).toLocaleString()}.`, onClick: () => setFinancePopup("bills") });

        // Multi-month cash-flow trend (last 6 months) — shared helper so the
        // Cash Flow Overview popup plots the exact same series.
        const cashTrend = buildCashTrend(expenses as any[], incomes || [], localTodayISO(), BROWSER_TIMEZONE,
          { paychecks: paychecks || [], obligations: (obligations || []) as any[] });
        // Per-KPI mini-chart series.
        const spendSeries = cashTrend.map(c => c.outflow);
        const incomeSeries = cashTrend.map(c => c.inflow);
        const billsSeries = upcomingBillsList.map((b: any) => Number(b.amount) || 0);

        return (
          <>
          {/* The period every figure below is for (a view, not stored). */}
          <div className="flex gap-1.5 overflow-x-auto pb-1" data-swipe-ignore data-testid="finance-period">
            {CASH_FLOW_PERIODS.map((p) => (
              <button key={p} type="button" onClick={() => setCfPeriod(p)} data-testid={`finance-period-${p}`}
                aria-pressed={cfPeriod === p}
                className={`shrink-0 rounded-full border px-3 py-1 text-xs font-semibold ${cfPeriod === p ? "bg-primary text-primary-foreground border-primary" : "border-border/60 text-muted-foreground hover:text-foreground"}`}>
                {CASH_FLOW_PERIOD_LABELS[p]}
              </button>
            ))}
          </div>
          <MoneyOverview
            netWorth={netWorth}
            assets={assetValue}
            liabilities={liabilities}
            momPct={momPct}
            nwInsufficient={nwInsufficient}
            nwChangeFailed={nwChangeFailed}
            nwSeries={nwSeries}
            cashIn={cf.incomeIn}
            cashOut={cashOut}
            spendMtd={cf.spent}
            spendTrendPct={cfPeriod === "month" && typeof snap.spendTrend === "number" ? snap.spendTrend : null}
            incomeMtd={cf.incomeIn}
            savingsRatePct={savingsRate}
            incomeParts={incomePartsLabel(cf)}
            budgets={budgetRows}
            budgetsStatus={budgetData != null ? "ready" : budgetsFailed ? "error" : budgetsLoading ? "loading" : "ready"}
            onRetryBudgets={() => { void refetchBudgets(); }}
            billsTimeline={billsTimeline}
            spendByCategory={spendByCat}
            cashTrend={cashTrend}
            spendSeries={spendSeries}
            incomeSeries={incomeSeries}
            billsSeries={billsSeries}
            alerts={alerts}
            assetBreakdown={Array.isArray(snap.assetBreakdown) ? snap.assetBreakdown.map((a: any) => ({ id: a.id, name: a.name, type: a.accountKind || a.type, value: Number(a.value ?? a.grossValue ?? 0) })) : []}
            liabilityBreakdown={Array.isArray(snap.liabilityBreakdown) ? snap.liabilityBreakdown.map((l: any) => ({ id: l.id, name: l.name, type: l.type, value: Number(l.value ?? l.grossValue ?? 0) })) : []}
            monthLabel={monthLabel}
            onOpenNetWorth={() => setFinancePopup("networth")}
            onOpenCashFlow={() => setFinancePopup("cashflow")}
            onOpenBudget={() => setFinancePopup("budget")}
            onOpenSpend={() => setFinancePopup("spend")}
            onOpenIncome={() => setFinancePopup("income")}
            onAddIncome={() => setAddIncomeOpen(true)}
            onOpenBills={() => setFinancePopup("bills")}
            onOpenSavings={() => setFinancePopup("savings")}
            onOpenOverview={() => setFinancePopup("overview")}
            onCategoryClick={(cat) => { setFilterCategory(cat === "all" ? "all" : canonicalExpenseCategory(cat)); setSearchQuery(""); }}
          />
          </>
        );
      })()}

      {/* Money drill-down popups (2026-07 redesign): every KPI card opens its
          OWN bespoke popup — waterfall for cash flow, heat calendar for spend,
          source streams for income, due-date timeline for bills, gauge for
          savings rate, analytics donut+trend for the overview. Net Worth and
          Budget keep their full CRUD popups from HeroKPIPopups. */}
      {(() => {
        const fc: "all" | "selected" | "everyone" = (filterMode === "selected" ? "selected" : "everyone");
        const snap = enhanced?.financeSnapshot || {};
        const monthlyIncome = snap.monthlyIncome != null
          ? Number(snap.monthlyIncome) || 0
          : incomeArrivedNow(incomes || [], paychecks || [], BROWSER_TIMEZONE);
        const spendMtd = Number(snap.totalMonthlySpend || 0);
        // The popups plot the same OUT the cards do — bills still owed, not the
        // monthly-equivalent of bills already paid (see the Money overview).
        const recurringOut = Number(snap.unpaidBillsThisMonth ?? snap.monthlyObligationTotal ?? 0) || 0;
        // ONE cash flow for every popup: the period the tab shows.
        const cfP: MonthCashFlow = flowFigures(snap) ?? monthCashFlow(snap);
        const spendByCat: Record<string, number> = periodFlow ? periodFlow.spendByCategory : (snap.spendByCategory || {});
        const monthLabel = cfPeriod === "month"
          ? new Date().toLocaleDateString("en-US", { month: "short", timeZone: BROWSER_TIMEZONE }).toUpperCase()
          : CASH_FLOW_PERIOD_LABELS[cfPeriod];
        const ymNow = new Date().toLocaleDateString("en-CA", { timeZone: BROWSER_TIMEZONE }).slice(0, 7);
        const todayNow = new Date().toLocaleDateString("en-CA", { timeZone: BROWSER_TIMEZONE });
        // Actual spend: this month AND not after today (shared/domain/financial-period).
        const monthExpenses = periodFlow ? (periodFlow.expenseRows as any[])
          : (Array.isArray(expenses) ? expenses : []).filter((e: any) => String(e.date || "").slice(0, 7) === ymNow && String(e.date || "").slice(0, 10) <= todayNow);
        // The payments behind the income figure: what came in (received and
        // assumed on its pay day), then this month's pay days still to come.
        const periodLedger = periodFlow ? [...periodFlow.incomeRows, ...periodFlow.comingIn]
          : (Array.isArray((snap as any).incomeLedger) ? (snap as any).incomeLedger : null);
        const cashTrend = buildCashTrend(expenses as any[], incomes || [], localTodayISO(), BROWSER_TIMEZONE,
          { paychecks: paychecks || [], obligations: (obligations || []) as any[] });
        const closer = (o: boolean) => !o && setFinancePopup(null);
        return (
          <>
            <NetWorthPopup open={financePopup === "networth"} onOpenChange={closer} filterMode={fc} filterIds={filterIds} />
            <BudgetPopup open={financePopup === "budget"} onOpenChange={closer} filterMode={fc} filterIds={filterIds} monthlyIncome={monthCashFlow(snap).incomeIn} />
            <CashFlowWaterfallPopup open={financePopup === "cashflow"} onOpenChange={closer}
              monthLabel={monthLabel} cashIn={cfP.incomeIn} spendMtd={cfP.spent} recurringOut={cfP.assumedBills}
              expectedIn={cfP.incomeIn}
              ledger={periodLedger}
              debtPrincipalPaid={Number((snap as any).debtPrincipalPaidThisMonth) || 0}
              incomes={incomes || []} spendByCategory={spendByCat} />
            <SpendPopup open={financePopup === "spend"} onOpenChange={closer}
              monthLabel={monthLabel} spendMtd={cfP.spent}
              spendTrendPct={cfPeriod === "month" && typeof snap.spendTrend === "number" ? snap.spendTrend : null}
              spendByCategory={spendByCat} monthExpenses={monthExpenses} />
            <IncomePopup open={financePopup === "income"} onOpenChange={closer}
              incomes={incomes || []} paychecks={paychecks || []} monthlyIncome={cfP.incomeIn} receivedIncome={cfP.receivedIn}
              assumedIncome={cfP.assumedIn} comingIncome={cfP.comingIn} periodLabel={monthLabel} ym={ymNow}
              ledger={periodLedger}
              onOpenSource={(sid) => { setFinancePopup(null); navigate(`/finance/income/${sid}`); }}
              onAddIncome={() => { setFinancePopup(null); setAddIncomeOpen(true); }}
              onEditIncome={(inc) => { setFinancePopup(null); setEditingIncome(inc); }}
              onDeleteIncome={(inc) => { setFinancePopup(null); setIncomeToDelete(inc); }}
              // The row's two taps ARE the confirmation (Rule 8); deleting
              // in place keeps the popup open so the figure is seen to drop.
              // Undo is offered by the toast.
              onDeletePaycheck={(pc) => deletePaycheckMut.mutate(pc)} />
            <BillsDuePopup open={financePopup === "bills"} onOpenChange={closer}
              timeline={readBillsTimeline(snap)} />
            <SavingsRatePopup open={financePopup === "savings"} onOpenChange={closer}
              incomeMtd={cfP.incomeIn} spendMtd={cfP.out} />
            <CashFlowOverviewPopup open={financePopup === "overview"} onOpenChange={closer}
              cashIn={cfP.incomeIn} cashOut={cfP.out}
              cashTrend={cashTrend} monthLabel={monthLabel} />
          </>
        );
      })()}

      {/* Spending by category for exactly the rows the Expenses list shows:
          a donut + ranked meters, then the same set by month. The header names
          every active filter, so a narrowed chart never passes for "all". */}
      {categorySlices.slices.length > 0 && (
        <Card className="p-4" data-testid="expense-category-chart">
          <div className="td-scope space-y-4" style={accentScope(FINANCE_HS.accent, FINANCE_HS.accent2)}>
            <SectionTitle
              title="Spending by Category"
              hint={`${formatMoney(total)} · ${activeExpenseFilters.length > 0 ? activeExpenseFilters.join(" · ") : "All time"} · manual ledger`}
            />
            <CategoryBreakdown
              slices={categorySlices.slices}
              total={categorySlices.total}
              format={formatMoney}
              centerLabel="Spent"
              onSelect={(key) => { setFilterCategory(key); }}
              rowTestId={(key) => `expense-cat-${key}`}
              selectHint={filterCategory === "all" ? "Tap a category to filter the list below" : undefined}
              testId="expense-category-breakdown"
            />
            {monthlyData.some((m) => m.amount > 0) && (
              <div data-testid="expense-month-chart">
                <p className="micro-label text-muted-foreground mb-1.5">By month</p>
                <div className="h-40">
                  <ResponsiveContainer width="100%" height="100%">
                    <BarChart data={monthlyData} margin={{ top: 6, right: 4, left: 0, bottom: 0 }}>
                      <defs>
                        <linearGradient id="exp-month" x1="0" y1="0" x2="0" y2="1">
                          <stop offset="0%" stopColor={tone(FINANCE_HS.expense)} stopOpacity={0.95} />
                          <stop offset="100%" stopColor={tone(FINANCE_HS.expense)} stopOpacity={0.45} />
                        </linearGradient>
                      </defs>
                      <CartesianGrid vertical={false} stroke="hsl(var(--border))" strokeOpacity={0.5} />
                      <XAxis dataKey="label" tick={{ fontSize: 11 }} axisLine={false} tickLine={false} stroke="hsl(var(--muted-foreground))" />
                      <YAxis tick={{ fontSize: 11 }} axisLine={false} tickLine={false} width={44} stroke="hsl(var(--muted-foreground))" tickFormatter={axisDollars} />
                      <Tooltip
                        cursor={{ fill: "hsl(var(--muted) / 0.5)" }}
                        formatter={(v: number) => [formatMoney(Number(v)), "Spent"]}
                        contentStyle={{
                          background: "hsl(var(--popover))",
                          border: "1px solid hsl(var(--border))",
                          borderRadius: "10px",
                          fontSize: "12px",
                        }}
                      />
                      <Bar dataKey="amount" fill="url(#exp-month)" radius={[6, 6, 2, 2]} maxBarSize={28} isAnimationActive={false} />
                    </BarChart>
                  </ResponsiveContainer>
                </div>
              </div>
            )}
          </div>
        </Card>
      )}

      {subscriptions.length > 0 && (
        <Card data-testid="subscriptions-card">
          <CardHeader className="pb-2">
            <CardTitle className="text-sm font-semibold">Subscriptions</CardTitle>
          </CardHeader>
          <CardContent>
            <div className="divide-y divide-border">
              {subscriptions.slice().sort((a: any, b: any) => (a.name || "").localeCompare(b.name || "")).map((sub: any) => {
                const cost = Number(sub.fields?.cost ?? sub.fields?.amount ?? 0);
                const freq = sub.fields?.frequency || "monthly";
                const parent = (profiles || []).find((p: any) => p.id === sub.parentProfileId);
                return (
                  <Link key={sub.id} href={`/profiles/${sub.id}`}>
                    <div className="flex items-center gap-3 py-3 cursor-pointer hover:bg-muted/40 rounded-md px-1" data-testid={`subscription-${sub.id}`}>
                      <div className="w-8 h-8 rounded-full bg-primary/10 flex items-center justify-center shrink-0">
                        <Repeat className="h-3.5 w-3.5 text-primary" />
                      </div>
                      <div className="flex-1 min-w-0">
                        <p className="text-sm truncate">{sub.name}</p>
                        <div className="flex items-center gap-2 mt-0.5">
                          <Badge variant="secondary" className="text-xs capitalize">{freq}</Badge>
                          {parent && <span className="text-xs text-muted-foreground truncate">{parent.name}</span>}
                        </div>
                      </div>
                      {cost > 0 && <span className="text-sm font-semibold tabular-nums shrink-0">{formatMoney(cost)}</span>}
                    </div>
                  </Link>
                );
              })}
            </div>
          </CardContent>
        </Card>
      )}

      {/* ── Accounts ──
          Sits down here rather than at the top: the KPIs and cash flow above
          are what you check daily, while account balances are reference data
          you maintain occasionally. These are profiles (`type: "account"`, and
          investment/brokerage profiles too), so the balances here are the same
          rows that feed Net Worth, the balance sheet and cash flow above —
          one record per account, never a second copy of the same money. */}
      <AccountsSection profiles={scopedProfiles} people={(profiles as any[]) || []}
        debtBreakdown={Array.isArray(enhanced?.financeSnapshot?.liabilityBreakdown) ? enhanced.financeSnapshot.liabilityBreakdown : undefined} />

      {/* What owned assets lose in value over the next year (Asset Lifecycle
          Intelligence, shared/asset-lifecycle.ts) — the same figures as each
          asset's page. */}
      <LifecycleFinanceSummary filterMode={filterMode} filterIds={filterIds} />

      {/* ── Expenses ──────────────────────────────────────────────────────
          THE place you look up a spend, and therefore the place the search,
          category, date-range and sort controls live (2026-08-13). They used
          to sit in the page header, three sections above the only list they
          filter — so the first thing the Finance tab asked you to do was
          filter expenses, before it had shown you a single number. The tab now
          reads top to bottom: connected accounts → the money overview →
          accounts → your expenses, with the tools for the list attached to the
          list. */}
      <Card>
        <CardHeader className="pb-2 space-y-2">
          <div className="flex items-center justify-between gap-2">
            <div className="min-w-0">
              <CardTitle className="text-sm font-semibold">Expenses</CardTitle>
              <p className="text-[11px] text-muted-foreground mt-0.5">
                {sortedExpenses.length === profileFiltered.length
                  ? `${profileFiltered.length} ${profileFiltered.length === 1 ? "expense" : "expenses"}`
                  : `${sortedExpenses.length} of ${profileFiltered.length} expenses`}
                {filterCategory !== "all" && ` · ${categoryLabel(filterCategory)}`}
              </p>
            </div>
            {/* The one manual Add Expense affordance, next to the list it adds to. */}
            <Button size="sm" className="h-8 text-xs shrink-0" onClick={() => setAddOpen(true)} data-testid="button-add-expense">
              <Plus className="h-3.5 w-3.5 mr-1" /> Add Expense
            </Button>
          </div>
          {/* Date range: the shared segmented time-frame control. */}
          <div className="td-scope flex items-center gap-2 min-w-0" style={accentScope(FINANCE_HS.accent, FINANCE_HS.accent2)}>
            <CalendarDays className="h-3.5 w-3.5 text-muted-foreground shrink-0" aria-hidden="true" />
            <TimeRangeSelector
              value={dateRange}
              options={EXPENSE_RANGE_OPTIONS}
              onChange={setDateRange}
              label="Expense date range"
              testId="select-expense-range"
            />
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative flex-1 min-w-[160px]">
              <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-muted-foreground pointer-events-none" />
              <Input
                value={searchQuery}
                onChange={e => setSearchQuery(e.target.value)}
                placeholder="Search expenses…"
                className="h-8 w-full pl-8 pr-7 text-xs"
                data-testid="input-expense-search"
              />
              {searchQuery && (
                <button
                  type="button"
                  onClick={() => setSearchQuery("")}
                  className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                  aria-label="Clear search"
                  data-testid="btn-clear-expense-search"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
            <Select value={filterCategory} onValueChange={setFilterCategory}>
              <SelectTrigger className="flex-1 min-w-[120px] sm:w-[130px] sm:flex-none h-8 text-xs" data-testid="select-category-filter">
                <Filter className="h-3 w-3 mr-1" />
                <SelectValue placeholder="All" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All Categories</SelectItem>
                {filterCategory !== "all" && !(categories as string[]).includes(filterCategory) && (
                  <SelectItem value={filterCategory}>{categoryLabel(filterCategory as any)}</SelectItem>
                )}
                {categories.map(c => (
                  <SelectItem key={c} value={c}>{categoryLabel(c)}</SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Select value={sortBy} onValueChange={(v) => setSortBy(v as typeof sortBy)}>
              <SelectTrigger className="flex-1 min-w-[130px] sm:w-[150px] sm:flex-none h-8 text-xs" data-testid="select-expense-sort">
                <ArrowUpDown className="h-3 w-3 mr-1" />
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="date-desc">Newest first</SelectItem>
                <SelectItem value="date-asc">Oldest first</SelectItem>
                <SelectItem value="amount-desc">Amount: high → low</SelectItem>
                <SelectItem value="amount-asc">Amount: low → high</SelectItem>
                <SelectItem value="name-asc">Name: A → Z</SelectItem>
              </SelectContent>
            </Select>
          </div>
        </CardHeader>
        <CardContent>
          {profileFiltered.length === 0 ? (
            <EmptyState scope="global" icon={DollarSign} label="No expenses logged yet." hint={'Try: "spent $50 on groceries"'} />
          ) : (
            <div className="divide-y divide-border">
              {/* Rule 4: say what is hiding rows, and offer the way back. */}
              {filtered.length < profileFiltered.length && (filterCategory !== "all" || dateRange !== "all" || searchQuery.trim() !== "") && (
                <div className="py-2">
                  <ActiveFilterNotice
                    shown={filtered.length}
                    total={profileFiltered.length}
                    noun={{ one: "expense", many: "expenses" }}
                    labels={activeExpenseFilters}
                    onClear={() => { setFilterCategory("all"); setDateRange("all"); setSearchQuery(""); }}
                    testId="expenses-active-filter"
                  />
                </div>
              )}
              {filtered.length === 0 && profileFiltered.length > 0 && (
                <EmptyState scope="global" icon={Filter} label="No expenses match the selected filter." />
              )}
              {/* Order driven by the Sort control (defaults to newest first). */}
              {visibleExpenses.map((expense) => (
                <ExpandableRow
                  key={expense.id}
                  testId={`expense-${expense.id}`}
                  highlighted={highlightId === expense.id}
                  summary={
                    <>
                      <div className="w-8 h-8 rounded-full bg-primary/10 flex items-center justify-center shrink-0">
                        <ShoppingCart className="h-3.5 w-3.5 text-primary" />
                      </div>
                      <div className="flex-1 min-w-0">
                        <p className="text-sm truncate">{expense.description}</p>
                        <span className="text-xs text-muted-foreground">
                          {formatListDate(expense.date)}
                          {/* Recorded by Auto Pay and not confirmed yet: it counts
                              in the totals, and says what it is. */}
                          {isAssumedExpense(expense) && (
                            <span className="ml-1.5 text-sky-600" title="Recorded automatically because Auto Pay is on. Confirm it on the liability's Payments tab, or it is confirmed when your bank transaction matches." data-testid={`expense-assumed-${expense.id}`}>
                              · Assumed (Auto Pay)
                            </span>
                          )}
                        </span>
                      </div>
                      <span className="text-sm font-semibold tabular-nums shrink-0">{formatMoney(expense.amount)}</span>
                    </>
                  }
                  detail={
                    <div className="space-y-2 pt-1">
                      <div className="flex flex-wrap items-center gap-2 text-xs">
                        <Badge variant="secondary" className="capitalize">{expense.category}</Badge>
                        {expense.vendor && <span className="text-muted-foreground">{expense.vendor}</span>}
                        <span className="text-muted-foreground">
                          {new Date((expense.date?.slice(0, 10) || "") + "T00:00:00").toLocaleDateString(undefined, { weekday: "short", month: "long", day: "numeric", year: "numeric" })}
                        </span>
                      </div>
                      <div className="flex items-center gap-2">
                        <Button variant="outline" size="sm" className="h-7 text-xs gap-1" onClick={stopProp(() => setEditingExpense(expense))} data-testid={`btn-edit-expense-${expense.id}`}><Pencil className="h-3 w-3" /> Edit</Button>
                        <Button variant="outline" size="sm" className="h-7 text-xs gap-1 text-destructive" onClick={stopProp(() => setDeleteConfirmId(expense.id))} data-testid={`btn-delete-expense-${expense.id}`}><Trash2 className="h-3 w-3" /> Delete</Button>
                      </div>
                    </div>
                  }
                />
              ))}
              {sortedExpenses.length > visibleExpenses.length && (
                <div className="pt-3 flex justify-center">
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => setVisibleCount((n) => n + 100)}
                    data-testid="button-show-more-expenses"
                  >
                    Show more ({sortedExpenses.length - visibleExpenses.length} remaining)
                  </Button>
                </div>
              )}
            </div>
          )}
        </CardContent>
      </Card>

      {/* Edit Expense Dialog */}
      <Dialog open={!!editingExpense} onOpenChange={(open) => { if (!open) { setEditingExpense(null); setEditForm({ description: "", amount: "", category: "", vendor: "", date: "", profileId: "", accountId: "" }); setEditSaving(false); } }}>
        {/* QA 2026-09-18: the form outgrew a 950px window and its title was
            clipped at the top with no way to scroll — cap it to the viewport
            and let the body scroll. */}
        <DialogContent className="max-w-sm max-h-[90dvh] overflow-y-auto">
          <DialogHeader><DialogTitle>Edit Expense</DialogTitle></DialogHeader>
          <div className="space-y-3">
            <div><Label>Description</Label><Input value={editForm.description} onChange={e => setEditForm(f => ({...f, description: e.target.value}))} /></div>
            {/* U5: enforce non-negative amounts at the input level */}
            <div><Label>Amount</Label>
              <Input type="number" inputMode="decimal" step="0.01" min="0" max="999999999"
                value={editForm.amount} onChange={e => setEditForm(f => ({...f, amount: e.target.value}))}
                aria-invalid={editError && editForm.amount.trim() ? true : undefined}
                className={editError && editForm.amount.trim() ? "border-destructive focus-visible:ring-destructive" : ""}
                data-testid="input-edit-expense-amount" /></div>
            <div><Label>Category</Label>
              <Select value={editForm.category} onValueChange={v => setEditForm(f => ({...f, category: v}))}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  {EXPENSE_CATEGORY_OPTIONS.map(c => (
                    <SelectItem key={c} value={c}>{categoryLabel(c)}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div><Label>Vendor</Label><Input value={editForm.vendor} onChange={e => setEditForm(f => ({...f, vendor: e.target.value}))} placeholder="Optional" /></div>
            {/* U11: prevent picking a future date for an already-incurred expense */}
            <div><Label>Date</Label><Input type="date" ref={editDateRef} max={localTodayISO()} value={editForm.date}
              onChange={e => { setEditDateError(null); setEditForm(f => ({...f, date: e.target.value})); }}
              aria-invalid={editDateError ? true : undefined}
              data-testid="input-edit-expense-date" />
              {editDateError && <p className="text-xs text-destructive mt-1" role="alert" data-testid="edit-expense-date-error">{editDateError}</p>}
            </div>
            {/* Round-6 fix (BUG-017): Edit Expense was missing the Profile field that Add Expense already had.
                Match parity so re-assigning is possible without delete+recreate. */}
            <div><Label>Profile</Label>
              <Select value={editForm.profileId} onValueChange={v => setEditForm(f => ({ ...f, profileId: v }))}>
                <SelectTrigger data-testid="select-edit-expense-profile"><SelectValue placeholder="Profile" /></SelectTrigger>
                <SelectContent>
                  {(profiles || []).filter((p: any) => ["self", "person", "pet"].includes(p.type)).sort(sortProfilesForSelect).map((p: any) => (
                    <SelectItem key={p.id} value={p.id}>{p.type === "self" ? "Me" : p.name}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            {/* Paid from — the field Add Expense has always had. Without it here,
                the account an expense was paid from was invisible on edit and
                (because Edit rewrote linkedProfiles) quietly discarded. */}
            {accountOptions.length > 0 && (
              <div><Label>Paid from</Label>
                <Select value={editForm.accountId || "__none"} onValueChange={v => setEditForm(f => ({ ...f, accountId: v === "__none" ? "" : v }))}>
                  <SelectTrigger data-testid="select-edit-expense-account"><SelectValue placeholder="No account" /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="__none">Don't track an account</SelectItem>
                    {accountOptions.map((a) => (
                      <SelectItem key={a.id} value={a.id}>{a.name} — {formatMoney(a.balance)}{a.isDebt ? " owed" : ""}</SelectItem>
                    ))}
                  </SelectContent>
                </Select></div>
            )}
            {editError && (
              <p className="text-xs text-destructive" role="alert" data-testid="edit-expense-error">{editError}</p>
            )}
            <div className="flex gap-2">
              <Button variant="outline" className="flex-1" onClick={() => setEditingExpense(null)} disabled={editSaving}>Cancel</Button>
              <Button className="flex-1" disabled={!!editError || editSaving} data-testid="btn-save-edit-expense" onClick={async () => {
                if (!editingExpense) return;
                // A half-typed date reports "" and used to read as "date
                // unchanged": nothing was sent and the toast still said
                // "updated" (QA 2026-11-24, bug 9). Refuse it and keep the form.
                if (dateInputState(editDateRef.current) === "partial" || (editForm.date && !isCommittableDay(editForm.date))) {
                  setEditDateError(UNFINISHED_DATE_MESSAGE);
                  return;
                }
                const targetId = editingExpense.id;
                const newDesc = editForm.description;
                const newAmount = parseFloat(editForm.amount);
                const newCategory = editForm.category;
                const newVendor = editForm.vendor || undefined;
                const newDate = editForm.date || undefined;
                // Keep BOTH linkages: the person and the paying account.
                const prevAccountId = ((editingExpense as any).linkedProfiles || []).find((id: string) => accountIdSet.has(id)) ?? "";
                const prevAmount = Number((editingExpense as any).amount ?? 0);
                const newAccountId = editForm.accountId;
                const linkage = [editForm.profileId, newAccountId].filter(Boolean) as string[];
                const newProfiles = linkage.length > 0 ? linkage : undefined;
                // Optimistic in-place edit across every cached expense list
                await queryClient.cancelQueries({ queryKey: ["/api/expenses"] });
                const prev = queryClient.getQueriesData({ queryKey: ["/api/expenses"] });
                queryClient.setQueriesData({ queryKey: ["/api/expenses"] }, (old: any) => {
                  const patch = (e: any) => e.id !== targetId ? e : {
                    ...e,
                    description: newDesc,
                    amount: newAmount,
                    category: newCategory,
                    vendor: newVendor,
                    ...(newDate ? { date: newDate } : {}),
                    ...(newProfiles ? { linkedProfiles: newProfiles } : {}),
                  };
                  if (!old) return old;
                  if (Array.isArray(old)) return old.map(patch);
                  if (Array.isArray(old?.items)) return { ...old, items: old.items.map(patch) };
                  return old;
                });
                // Close the dialog immediately; say "updated" only once the
                // server has the change, never before the write lands.
                setEditingExpense(null);
                setEditSaving(true);
                try {
                  // Only what changed: the form was seeded from the expense
                  // and used to write every field back, reverting whatever
                  // another device changed while this dialog sat open. A
                  // cleared vendor goes as "" — as `undefined` the clear
                  // fell out of the JSON and did nothing.
                  const seeded = {
                    description: editingExpense.description ?? "",
                    amount: Number((editingExpense as any).amount ?? 0),
                    category: (editingExpense as any).category ?? "",
                    vendor: (editingExpense as any).vendor ?? "",
                    date: (editingExpense as any).date?.slice(0, 10) ?? "",
                    linkedProfiles: (editingExpense as any).linkedProfiles ?? [],
                  };
                  const patch = changedFieldsOnly(seeded, {
                    description: newDesc,
                    amount: newAmount,
                    category: newCategory,
                    vendor: editForm.vendor ?? "",
                    ...(newDate ? { date: newDate } : {}),
                    // Round-6 fix (BUG-017): persist the chosen profile linkage.
                    ...(newProfiles ? { linkedProfiles: newProfiles } : {}),
                  });
                  if (Object.keys(patch).length > 0) {
                    const res = await apiRequest("PATCH", `/api/expenses/${targetId}`, patch);
                    // The list shows the row the SERVER saved, not the form's
                    // hope of it: a field it did not take reads as stored.
                    const saved = await res.json().catch(() => null);
                    if (saved && saved.id === targetId) {
                      queryClient.setQueriesData({ queryKey: ["/api/expenses"] }, (old: any) => {
                        const put = (e: any) => (e?.id === targetId ? { ...e, ...saved } : e);
                        if (!old) return old;
                        if (Array.isArray(old)) return old.map(put);
                        if (Array.isArray(old?.items)) return { ...old, items: old.items.map(put) };
                        return old;
                      });
                    }
                    toast({ title: `"${newDesc}" updated` });
                  } else {
                    toast({ title: "Nothing changed", description: `"${newDesc}" already had these details.` });
                  }
                  // Money that moved has to move back. Re-pointing an expense at
                  // another account, or changing its amount, used to leave the
                  // account balances exactly where the original save put them.
                  // The expense itself is saved above and must not be rolled
                  // back over a balance nudge (same rule as Add Expense) — but
                  // a failed nudge is reported rather than swallowed.
                  try {
                    if (prevAccountId !== newAccountId) {
                      if (prevAccountId) await apiRequest("POST", `/api/accounts/${prevAccountId}/adjust`, { delta: prevAmount, reason: `Expense moved off — ${newDesc}` });
                      if (newAccountId) await apiRequest("POST", `/api/accounts/${newAccountId}/adjust`, { delta: -newAmount, reason: `Expense — ${newDesc}` });
                      invalidateDomain("profiles");
                    } else if (newAccountId && newAmount !== prevAmount) {
                      await apiRequest("POST", `/api/accounts/${newAccountId}/adjust`, { delta: prevAmount - newAmount, reason: `Expense edited — ${newDesc}` });
                      invalidateDomain("profiles");
                    }
                  } catch (balanceErr: any) {
                    toast({ title: "Expense saved, but the account balance didn't move", description: formatApiError(balanceErr), variant: "destructive" });
                  }
                  invalidateDomain("expenses");
                } catch (err: any) {
                  for (const [key, data] of prev) queryClient.setQueryData(key, data);
                  toast({ title: "Failed to update", description: formatApiError(err), variant: "destructive" });
                }
                finally { setEditSaving(false); }
              }}>{editSaving ? "Saving…" : "Save Changes"}</Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>

      {/* Duplicate-expense guard — see findDuplicateExpense. */}
      <AlertDialog open={!!duplicateExpense} onOpenChange={(open) => { if (!open) setDuplicateExpense(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>You already logged this</AlertDialogTitle>
            <AlertDialogDescription>
              {duplicateExpense
                ? `"${duplicateExpense.payload.description}" for ${formatMoney(duplicateExpense.payload.amount)} is already on ${formatLocalDate(duplicateExpense.existing?.date, { month: "long", day: "numeric" })}. Add it a second time?`
                : ""}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel data-testid="btn-cancel-duplicate-expense">Don't add</AlertDialogCancel>
            <AlertDialogAction
              data-testid="btn-confirm-duplicate-expense"
              onClick={() => {
                if (duplicateExpense) {
                  addExpenseMutation.mutate(duplicateExpense.payload);
                  setAddOpen(false);
                  setNewExpense({ description: "", amount: "", category: "general", vendor: "", date: todayLocalISO }); setCategoryPicked(false);
                  setExpenseAccountId("");
                }
                setDuplicateExpense(null);
              }}
            >Add anyway</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* ── Income sources: always on the Finance tab (owner, 2026-12-01: "a
          dedicated Income Sources section … Allow me to add income manually").
          It sat behind "More" until then, so Add Income was out of sight. */}
      {/* ── Income Section ── */}
      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <h2 className="micro-label text-muted-foreground flex items-center gap-1.5">
            <TrendingUp className="h-3.5 w-3.5" /> Income sources ({incomes.length})
          </h2>
          <Button size="sm" variant="outline" className="h-7 text-xs" onClick={() => setAddIncomeOpen(true)} data-testid="button-add-income">
            <Plus className="h-3 w-3 mr-1" /> Add Income
          </Button>
        </div>
        {incomes.length === 0 ? (
          <div className="rounded-xl border border-border/40 px-3 py-6 text-center">
            <p className="text-sm text-muted-foreground">No income sources yet — add a recurring one (salary, rent you collect) or a one-time one (a bonus, a side job).</p>
          </div>
        ) : (
          <div className="rounded-xl border border-border/40 divide-y divide-border/30 overflow-hidden">
            {/* Newest first by date (was alphabetical by description). */}
            {incomes.slice().sort((a: any, b: any) => new Date(b.date || '').getTime() - new Date(a.date || '').getTime() || (b.description || '').localeCompare(a.description || '')).map((inc: any) => (
              <ExpandableRow
                key={inc.id}
                testId={`income-${inc.id}`}
                highlighted={highlightIncomeId === inc.id}
                summary={
                  <>
                    <div className="flex-1 min-w-0">
                      <p className="text-xs font-medium truncate">{inc.description}
                        {incomeStatus(inc, localTodayISO()) !== "active" && (
                          <span className="ml-1.5 rounded-full bg-muted px-1.5 py-0.5 text-[11px] font-semibold capitalize text-muted-foreground" data-testid={`income-status-${inc.id}`}>{incomeStatus(inc, localTodayISO())}</span>
                        )}</p>
                      <p className="text-[11px] text-muted-foreground">
                        {/* Say which kind it is; "monthly" and "once" alone read as
                            the same list, which is how a one-off bonus and a salary
                            looked interchangeable. */}
                        {canonicalIncomeFrequency(inc.frequency) === "once"
                          ? `One-time${inc.date ? ` · ${formatLocalDate(inc.date, { month: 'short', day: 'numeric', year: 'numeric' })}` : ''}`
                          : `${incomeScheduleLabel(inc.frequency)}${annualSalaryOf(inc) ? ` · ${formatMoney(annualSalaryOf(inc)!)}/yr` : ''}${(() => { const n = incomeStatus(inc, localTodayISO()) === "active" ? nextIncomePayDay(inc, localTodayISO()) : null; return n ? ` · next ${formatLocalDate(n, { month: 'short', day: 'numeric' })}` : ''; })()}`}
                      </p>
                    </div>
                    <span className="text-xs font-bold tabular-nums">{formatMoney(Number(inc.amount || 0))}</span>
                  </>
                }
                detail={
                  <div className="space-y-2 pt-1">
                    <div className="flex flex-wrap items-center gap-2 text-xs">
                      <Badge variant="secondary" className="capitalize">{inc.category || 'income'}</Badge>
                      <span className="text-muted-foreground capitalize">{inc.frequency || 'monthly'}</span>
                      {inc.date && <span className="text-muted-foreground">{formatLocalDate(inc.date, { weekday: 'short', month: 'long', day: 'numeric', year: 'numeric' })}</span>}
                    </div>
                    <div className="flex items-center gap-2">
                      <Button variant="outline" size="sm" className="h-7 text-xs gap-1" onClick={stopProp(() => navigate(`/finance/income/${inc.id}`))} data-testid={`btn-open-income-${inc.id}`}>Open</Button>
                      <Button variant="outline" size="sm" className="h-7 text-xs gap-1" onClick={stopProp(() => setEditingIncome(inc))} data-testid={`btn-edit-income-${inc.id}`}><Pencil className="h-3 w-3" /> Edit</Button>
                      <Button variant="outline" size="sm" className="h-7 text-xs gap-1 text-destructive" disabled={deleteIncomeMut.isPending} onClick={stopProp(() => setIncomeToDelete(inc))} data-testid={`btn-delete-income-${inc.id}`}>
                        {deleteIncomeMut.isPending ? <Loader2 className="h-3 w-3 animate-spin" /> : <Trash2 className="h-3 w-3" />} Delete
                      </Button>
                    </div>
                  </div>
                }
              />
            ))}
          </div>
        )}
      </div>

      {/* Add Income Dialog */}
      <Dialog open={addIncomeOpen} onOpenChange={(open) => { if (!open) setNewIncome({ description: "", amount: "", category: "salary", frequency: "monthly", date: "", profileId: "", basis: "payment", hours: "", variable: false, accountId: "", linkId: "" }); setAddIncomeOpen(open); }}>
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>Add Income</DialogTitle>
          </DialogHeader>
          <div className="space-y-3">
            <div>
              <Label className="text-xs">Description <span className="text-destructive">*</span></Label>
              <Input placeholder="e.g. Salary, Rental, Dividends" value={newIncome.description}
                onChange={e => setNewIncome(p => ({ ...p, description: e.target.value }))}
                data-testid="input-income-description" />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <Label className="text-xs">{newIncome.basis === "year" ? "Salary per year ($)" : newIncome.basis === "hour" ? "Rate per hour ($)" : "Amount per payment ($)"} <span className="text-destructive">*</span></Label>
                <Input type="number" inputMode="decimal" step="0.01" min="0" max="999999999" placeholder="0.00"
                  value={newIncome.amount}
                  onChange={e => setNewIncome(p => ({ ...p, amount: e.target.value }))}
                  data-testid="input-income-amount" />
              </div>
              <div>
                <Label className="text-xs">Date</Label>
                <Input type="date" value={newIncome.date}
                  onChange={e => setNewIncome(p => ({ ...p, date: e.target.value }))}
                  data-testid="input-income-date" />
              </div>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <Label className="text-xs">Category</Label>
                <Select value={newIncome.category} onValueChange={v => setNewIncome(p => ({ ...p, category: v }))}>
                  <SelectTrigger data-testid="select-income-category"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="salary">Salary</SelectItem>
                    <SelectItem value="freelance">Freelance</SelectItem>
                    <SelectItem value="business">Business</SelectItem>
                    <SelectItem value="rental">Rental</SelectItem>
                    <SelectItem value="investment">Investment</SelectItem>
                    <SelectItem value="gift">Gift</SelectItem>
                    <SelectItem value="other">Other</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div>
                <Label className="text-xs">Frequency</Label>
                <Select value={newIncome.frequency} onValueChange={v => setNewIncome(p => ({ ...p, frequency: v }))}>
                  <SelectTrigger data-testid="select-income-frequency"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="one_time">One-time</SelectItem>
                    <SelectItem value="daily">Daily</SelectItem>
                    <SelectItem value="weekly">Weekly</SelectItem>
                    <SelectItem value="biweekly">Every 2 weeks</SelectItem>
                    <SelectItem value="semimonthly">Twice a month</SelectItem>
                    <SelectItem value="monthly">Monthly</SelectItem>
                    <SelectItem value="quarterly">Quarterly</SelectItem>
                    <SelectItem value="yearly">Yearly</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            </div>
            {/* How the amount is stated, whether it varies, where it lands and
                what it comes from (owner, 2026-12-01: "Allow me to add income
                manually"). The same terms and links the source's page edits. */}
            <div className="space-y-1">
              <Label className="text-xs">The amount above is</Label>
              <div className="grid grid-cols-3 gap-1" data-testid="income-basis">
                {([["payment", "Per payment"], ["year", "Per year"], ["hour", "Per hour"]] as const).map(([k, l]) => (
                  <Button key={k} type="button" size="sm" variant={newIncome.basis === k ? "default" : "outline"} className="h-7 text-xs"
                    onClick={() => setNewIncome(p => ({ ...p, basis: k, ...(k !== "payment" && p.frequency === "one_time" ? { frequency: k === "hour" ? "weekly" : "biweekly" } : {}) }))}
                    data-testid={`income-basis-${k}`}>{l}</Button>
                ))}
              </div>
              {newIncome.basis === "hour" && (
                <Input inputMode="decimal" placeholder="Hours per week" value={newIncome.hours}
                  onChange={e => setNewIncome(p => ({ ...p, hours: e.target.value }))} data-testid="input-income-hours" />
              )}
              {newIncome.basis !== "payment" && (
                <p className="text-[11px] text-muted-foreground">Each payment is worked out from the schedule (e.g. $85,000 a year paid every 2 weeks = $3,269.23).</p>
              )}
              <label className="flex items-center gap-2 text-xs pt-1">
                <input type="checkbox" checked={newIncome.variable} onChange={e => setNewIncome(p => ({ ...p, variable: e.target.checked }))} data-testid="input-income-variable" />
                The amount varies (it is an estimate)
              </label>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <Label className="text-xs">Paid into</Label>
                <Select value={newIncome.accountId || "none"} onValueChange={v => setNewIncome(p => ({ ...p, accountId: v === "none" ? "" : v }))}>
                  <SelectTrigger data-testid="select-income-account"><SelectValue placeholder="No account" /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="none">No account</SelectItem>
                    {(profiles || []).filter((p: any) => p.type === "account").map((p: any) => (
                      <SelectItem key={p.id} value={p.id}>{p.name}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div>
                <Label className="text-xs">Comes from</Label>
                <Select value={newIncome.linkId || "none"} onValueChange={v => setNewIncome(p => ({ ...p, linkId: v === "none" ? "" : v }))}>
                  <SelectTrigger data-testid="select-income-link"><SelectValue placeholder="Nothing linked" /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="none">Nothing linked</SelectItem>
                    {(profiles || []).filter((p: any) => !["account", "self", "person", "pet"].includes(p.type)).map((p: any) => (
                      <SelectItem key={p.id} value={p.id}>{p.name}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </div>
            {/* Bug #5: Income now has a profile picker. Defaults to the
                page-level expenseProfileId chip so users who don't touch it
                still get attribution. */}
            <div>
              <Label className="text-xs">Profile</Label>
              <Select value={newIncome.profileId || expenseProfileId} onValueChange={v => setNewIncome(p => ({ ...p, profileId: v }))}>
                <SelectTrigger data-testid="select-income-profile"><SelectValue placeholder="Profile" /></SelectTrigger>
                <SelectContent>
                  {(profiles || []).filter((p: any) => ["self", "person", "pet", "business"].includes(p.type)).sort(sortProfilesForSelect).map((p: any) => (
                    <SelectItem key={p.id} value={p.id}>{p.type === "self" ? "Me" : p.name}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <Button
              className="w-full"
              onClick={() => {
                // Snapshot payload BEFORE resetting the form (race fix), then
                // close immediately — optimistic insert is in onMutate.
                addIncomeMut.mutate({
                  description: newIncome.description,
                  amount: parseFloat(newIncome.amount),
                  category: newIncome.category,
                  frequency: newIncome.frequency,
                  date: newIncome.date || undefined,
                  profileId: newIncome.profileId || undefined,
                  basis: newIncome.basis as "payment" | "year" | "hour",
                  hours: newIncome.basis === "hour" ? parseFloat(newIncome.hours) : undefined,
                  variable: newIncome.variable,
                  accountId: newIncome.accountId || undefined,
                  linkId: newIncome.linkId || undefined,
                });
                setAddIncomeOpen(false);
                setNewIncome({ description: "", amount: "", category: "salary", frequency: "monthly", date: "", profileId: "", basis: "payment", hours: "", variable: false, accountId: "", linkId: "" });
              }}
              disabled={!newIncome.description.trim() || !newIncome.amount || parseFloat(newIncome.amount) <= 0
                || (newIncome.basis === "hour" && !(parseFloat(newIncome.hours) > 0))
                || (newIncome.basis !== "payment" && newIncome.frequency === "one_time")
                || addIncomeMut.isPending}
              data-testid="button-save-income"
            >
              {addIncomeMut.isPending ? "Saving..." : "Add Income"}
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      {/* Edit Income Dialog */}
      <Dialog open={editingIncome !== null} onOpenChange={(open) => { if (!open) setEditingIncome(null); }}>
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>Edit Income</DialogTitle>
          </DialogHeader>
          <div className="space-y-3">
            <div>
              <Label className="text-xs">Description <span className="text-destructive">*</span></Label>
              <Input value={editIncomeForm.description}
                onChange={e => setEditIncomeForm(p => ({ ...p, description: e.target.value }))}
                data-testid="input-edit-income-description" />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <Label className="text-xs">Amount ($) <span className="text-destructive">*</span></Label>
                <Input type="number" inputMode="decimal" step="0.01" min="0" value={editIncomeForm.amount}
                  onChange={e => setEditIncomeForm(p => ({ ...p, amount: e.target.value }))}
                  data-testid="input-edit-income-amount" />
              </div>
              <div>
                <Label className="text-xs">Date</Label>
                <Input type="date" value={editIncomeForm.date}
                  onChange={e => setEditIncomeForm(p => ({ ...p, date: e.target.value }))}
                  data-testid="input-edit-income-date" />
              </div>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <Label className="text-xs">Category</Label>
                <Select value={editIncomeForm.category} onValueChange={v => setEditIncomeForm(p => ({ ...p, category: v }))}>
                  <SelectTrigger data-testid="select-edit-income-category"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="salary">Salary</SelectItem>
                    <SelectItem value="freelance">Freelance</SelectItem>
                    <SelectItem value="business">Business</SelectItem>
                    <SelectItem value="rental">Rental</SelectItem>
                    <SelectItem value="investment">Investment</SelectItem>
                    <SelectItem value="gift">Gift</SelectItem>
                    <SelectItem value="other">Other</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div>
                <Label className="text-xs">Frequency</Label>
                <Select value={editIncomeForm.frequency} onValueChange={v => setEditIncomeForm(p => ({ ...p, frequency: v }))}>
                  <SelectTrigger data-testid="select-edit-income-frequency"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="one_time">One-time</SelectItem>
                    <SelectItem value="weekly">Weekly</SelectItem>
                    <SelectItem value="biweekly">Biweekly</SelectItem>
                    <SelectItem value="monthly">Monthly</SelectItem>
                    <SelectItem value="quarterly">Quarterly</SelectItem>
                    <SelectItem value="yearly">Yearly</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            </div>
            {/* Bug #5: Edit Income now has a profile picker so users can
                re-attribute income without delete + recreate. */}
            <div>
              <Label className="text-xs">Profile</Label>
              <Select value={editIncomeForm.profileId} onValueChange={v => setEditIncomeForm(p => ({ ...p, profileId: v }))}>
                <SelectTrigger data-testid="select-edit-income-profile"><SelectValue placeholder="Profile" /></SelectTrigger>
                <SelectContent>
                  {(profiles || []).filter((p: any) => ["self", "person", "pet", "business"].includes(p.type)).sort(sortProfilesForSelect).map((p: any) => (
                    <SelectItem key={p.id} value={p.id}>{p.type === "self" ? "Me" : p.name}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <Button
              className="w-full"
              onClick={() => {
                if (!editingIncome) return;
                // Close immediately for snappy UX — optimistic edit is in onMutate.
                editIncomeMut.mutate({ id: editingIncome.id, before: editingIncome });
                setEditingIncome(null);
              }}
              disabled={!editIncomeForm.description.trim() || !editIncomeForm.amount || parseFloat(editIncomeForm.amount) <= 0 || editIncomeMut.isPending}
              data-testid="button-save-edit-income"
            >
              {editIncomeMut.isPending ? "Saving..." : "Save Changes"}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
      <AlertDialog open={incomeToDelete !== null} onOpenChange={(open) => { if (!open) setIncomeToDelete(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete this income?</AlertDialogTitle>
            <AlertDialogDescription>
              {incomeToDelete ? `"${incomeToDelete.description}" ($${Number(incomeToDelete.amount || 0).toLocaleString()}) will be removed.` : "This income will be removed."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
              data-testid="btn-confirm-delete-income"
              onClick={() => {
                if (incomeToDelete) deleteIncomeMut.mutate(incomeToDelete);
                setIncomeToDelete(null);
              }}
            >Delete</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <AlertDialog open={paycheckToDelete !== null} onOpenChange={(open) => { if (!open) setPaycheckToDelete(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete this paycheck?</AlertDialogTitle>
            <AlertDialogDescription>
              {paycheckToDelete ? `“${paycheckToDelete.source}” ($${Number(paycheckToDelete.actual_amount ?? paycheckToDelete.amount ?? 0).toLocaleString()}) will be removed.` : "This paycheck will be removed."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
              data-testid="btn-confirm-delete-paycheck"
              onClick={() => {
                if (paycheckToDelete) deletePaycheckMut.mutate(paycheckToDelete);
                setPaycheckToDelete(null);
              }}
            >Delete</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      {/* ── Paychecks, loan schedules and cash flow are on the page (owner,
          2026-12-02): the collapsed "More" block hid an expected paycheck
          that was in the income figure with no way to find it. */}
      <>
      {/* ── Paychecks Section ── */}
      <div className="space-y-2" data-testid="finance-paychecks">
        <div className="flex items-center justify-between">
          <h2 className="micro-label text-muted-foreground flex items-center gap-1.5">
            <Wallet className="h-3.5 w-3.5" /> Expected Paychecks ({paychecks.length})
          </h2>
          <Button size="sm" variant="outline" className="h-7 text-xs" onClick={() => setAddPaycheckOpen(true)} data-testid="button-add-paycheck">
            <Plus className="h-3 w-3 mr-1" /> Add Paycheck
          </Button>
        </div>
        {paychecks.length === 0 ? (
          <div className="rounded-xl border border-border/40 px-3 py-6 text-center">
            <p className="text-sm text-muted-foreground">No paychecks scheduled.</p>
          </div>
        ) : (
          <div className="rounded-xl border border-border/40 divide-y divide-border/30 overflow-hidden">
            {/* Most recent expected date first (was alphabetical by source, which
                buried recent paychecks under old stale ones the user flagged). */}
            {(() => {
              // QA 2026-09-18 BUG-07: the pending twin of a received paycheck
              // (same day, same amount) reads Received, not Overdue.
              const matched = new Map<any, any>();
              for (const r of reconcileExpectedPaychecks(paychecks as any[])) if (r.matchedTo) matched.set(r.paycheck, r.matchedTo);
              return paychecks.slice().sort((a: any, b: any) => new Date(b.expected_date || '').getTime() - new Date(a.expected_date || '').getTime() || (a.source || '').localeCompare(b.source || '')).map((pc: any) => {
              const matchedTo = matched.get(pc) as any | undefined;
              // Round-6 fix (BUG-024): user reported the "Received" badge appearing on
              // paychecks before their expected date. The server allowed confirm at any
              // time. Gate the Received button at the UI layer so a paycheck can only be
              // marked received once expected_date has actually arrived (in the user's TZ).
              const todayISO = new Date().toLocaleDateString('en-CA', { timeZone: BROWSER_TIMEZONE });
              const expectedISO = (pc.expected_date || '').slice(0, 10);
              const isFuture = expectedISO && expectedISO > todayISO;
              // ONE status rule (shared/obligation-windows): a row a received
              // twin already covers reads "Covered", never "Overdue" (F-14).
              const status = paycheckStatus(pc, paychecks, todayISO);
              return (
              <ExpandableRow
                key={pc.id}
                testId={`paycheck-${pc.id}`}
                summary={
                  <>
                    <div className="flex-1 min-w-0">
                      <p className="text-xs font-medium truncate">{pc.source}</p>
                      <p className="text-[11px] text-muted-foreground">
                        Expected {formatLocalDate(pc.expected_date, { month: 'short', day: 'numeric', year: 'numeric' })}
                      </p>
                    </div>
                    <span className="text-xs font-bold tabular-nums">{formatMoney(pc.actual_amount || pc.amount)}</span>
                    {pc.confirmed ? (
                      <span className="text-[11px] font-semibold text-green-500 flex items-center gap-0.5 shrink-0"><Check className="h-3 w-3" /> Received</span>
                    ) : status === "satisfied" || matchedTo ? (
                      <span className="text-[11px] font-medium text-muted-foreground shrink-0" title={matchedTo ? `Covered by the received "${matchedTo.source}" paycheck for the same day and amount` : "A received paycheck for the same day and amount already covers this one"}>Covered</span>
                    ) : isFuture ? (
                      <span className="text-[11px] font-medium text-muted-foreground shrink-0">Upcoming</span>
                    ) : (
                      <span className="text-[11px] font-semibold text-red-500 shrink-0">Overdue</span>
                    )}
                  </>
                }
                detail={
                  <div className="space-y-2 pt-1">
                    <p className="text-[11px] text-muted-foreground">
                      Expected {formatLocalDate(pc.expected_date, { weekday: 'short', month: 'long', day: 'numeric', year: 'numeric' })}
                      {pc.confirmed && pc.received_date && <> · Received {formatLocalDate(pc.received_date, { month: 'long', day: 'numeric', year: 'numeric' })}</>}
                    </p>
                    <div className="flex items-center gap-2">
                      {!pc.confirmed && !isFuture && (
                        <Button variant="outline" size="sm" className="h-7 text-xs gap-1 text-green-600 border-green-500/30"
                          disabled={confirmPaycheckMut.isPending}
                          onClick={stopProp(() => confirmPaycheckMut.mutate({ id: pc.id }))}>
                          <Check className="h-3 w-3" /> Mark received
                        </Button>
                      )}
                      <Button variant="outline" size="sm" className="h-7 text-xs gap-1 text-destructive"
                        type="button"
                        disabled={deletePaycheckMut.isPending}
                        data-testid={`btn-delete-paycheck-${pc.id}`}
                        onClick={stopProp(() => setPaycheckToDelete(pc))}>
                        {deletePaycheckMut.isPending ? <Loader2 className="h-3 w-3 animate-spin" /> : <Trash2 className="h-3 w-3" />} Delete
                      </Button>
                    </div>
                  </div>
                }
              />
              );
              });
            })()}
          </div>
        )}
      </div>

      {/* Add Paycheck Dialog */}
      <Dialog open={addPaycheckOpen} onOpenChange={(open) => { if (!open) setNewPaycheck({ source: "", amount: "", expectedDate: "" }); setAddPaycheckOpen(open); }}>
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>Add Paycheck</DialogTitle>
          </DialogHeader>
          <div className="space-y-3">
            <div><Label className="text-xs">Source Name <span className="text-destructive">*</span></Label>
              <Input placeholder="e.g. Employer, Freelance" value={newPaycheck.source} onChange={e => setNewPaycheck(p => ({ ...p, source: e.target.value }))} data-testid="input-paycheck-source" /></div>
            <div className="grid grid-cols-2 gap-3">
              {/* U5: enforce non-negative paycheck amounts */}
              <div><Label className="text-xs">Expected Amount ($) <span className="text-destructive">*</span></Label>
                <Input type="number" inputMode="decimal" step="0.01" min="0" max="999999999" placeholder="0.00" value={newPaycheck.amount} onChange={e => setNewPaycheck(p => ({ ...p, amount: e.target.value }))} data-testid="input-paycheck-amount" /></div>
              {/* U12: paycheck is expected/future income — disallow past dates */}
              <div><Label className="text-xs">Expected Date <span className="text-destructive">*</span></Label>
                <Input type="date" min={localTodayISO()} value={newPaycheck.expectedDate} onChange={e => setNewPaycheck(p => ({ ...p, expectedDate: e.target.value }))} data-testid="input-paycheck-date" /></div>
            </div>
            <Button className="w-full" onClick={() => {
              if (!newPaycheck.source.trim() || !newPaycheck.amount || parseFloat(newPaycheck.amount) <= 0 || !newPaycheck.expectedDate) return;
              // Two $2,000 paychecks for the same day slipped in unnoticed.
              const twin = (paychecks || []).find((pc: any) =>
                Math.abs(Number(pc.amount) - parseFloat(newPaycheck.amount)) < 0.005
                && String(pc.expected_date || "").slice(0, 10) === newPaycheck.expectedDate);
              if (twin && !window.confirm(`"${twin.source}" already expects ${formatMoney(Number(twin.amount))} on that day. Add another?`)) return;
              // Snapshot payload BEFORE resetting the form (race fix).
              addPaycheckMut.mutate({ source: newPaycheck.source, amount: parseFloat(newPaycheck.amount), expectedDate: newPaycheck.expectedDate });
              // Close immediately — optimistic insert already populated the list.
              setAddPaycheckOpen(false);
              setNewPaycheck({ source: "", amount: "", expectedDate: "" });
            }} disabled={!newPaycheck.source.trim() || !newPaycheck.amount || parseFloat(newPaycheck.amount) <= 0 || !newPaycheck.expectedDate || addPaycheckMut.isPending} data-testid="button-save-paycheck">
              {addPaycheckMut.isPending ? "Saving..." : "Add Paycheck"}
            </Button>
          </div>
        </DialogContent>
      </Dialog>


      {/* Delete Income Confirmation */}

      {/* ── Loan Amortization Section ── */}
      <div className="space-y-2">
        <h2 className="micro-label text-muted-foreground flex items-center gap-1.5">
          <Landmark className="h-3.5 w-3.5" /> Loan Schedules ({Object.keys(loanGroups).length + loansWithoutSchedule.length})
        </h2>
        {loansWithoutSchedule.length > 0 && (
          <div className="rounded-xl border border-border/40 divide-y divide-border/30 overflow-hidden">
            {loansWithoutSchedule.map((l) => (
              <Link key={l.id} href={`/profiles/${l.id}`}
                className="w-full px-3 py-2 flex items-center gap-3 text-left hover:bg-muted/40"
                data-testid={`loan-projected-${l.id}`}>
                <div className="flex-1 min-w-0">
                  <p className="text-xs font-semibold truncate">{l.name}</p>
                  <p className="text-[11px] text-muted-foreground tabular-nums">
                    {formatMoney(l.balance)} owed
                    {l.rate > 0 && ` · ${(l.rate * 100).toFixed(2)}%`}
                    {l.months > 0 && ` · ${l.months} mo left`}
                  </p>
                </div>
                {l.payment > 0 && (
                  <span className="text-xs font-semibold tabular-nums shrink-0">{formatMoney(l.payment)}/mo</span>
                )}
                <ChevronRight className="h-3.5 w-3.5 text-muted-foreground/60 shrink-0" />
              </Link>
            ))}
          </div>
        )}
        {Object.keys(loanGroups).length === 0 && loansWithoutSchedule.length === 0 ? (
          <div className="rounded-xl border border-border/40 px-3 py-6 text-center">
            <p className="text-sm text-muted-foreground">No loans with a balance and a term yet.</p>
          </div>
        ) : Object.keys(loanGroups).length === 0 ? null : (
          <>{Object.entries(loanGroups).sort(([a], [b]) => a.localeCompare(b)).map(([loanName, payments]: [string, any[]]) => {
            const nextUnpaid = payments.find((p: any) => !p.paid);
            return (
              <div key={loanName} className="rounded-xl border border-border/40 overflow-hidden">
                <div className="px-3 py-2 bg-muted/30 border-b border-border/30">
                  <p className="text-xs font-semibold">{loanName}</p>
                  <p className="text-[11px] text-muted-foreground">{payments.filter((p: any) => p.paid).length}/{payments.length} payments made</p>
                </div>
                <div className="max-h-48 overflow-y-auto">
                  <table className="w-full text-[11px]">
                    <thead className="sticky top-0 bg-background">
                      <tr className="text-muted-foreground">
                        <th className="text-left px-2 py-1 font-medium">#</th>
                        <th className="text-left px-2 py-1 font-medium">Date</th>
                        <th className="text-right px-2 py-1 font-medium">Principal</th>
                        <th className="text-right px-2 py-1 font-medium">Interest</th>
                        <th className="text-right px-2 py-1 font-medium">Total</th>
                        <th className="text-right px-2 py-1 font-medium">Remaining</th>
                        <th className="px-2 py-1"></th>
                      </tr>
                    </thead>
                    <tbody>
                      {payments.map((p: any) => {
                        const isCurrent = nextUnpaid?.id === p.id;
                        return (
                          <tr key={p.id}
                            className={` ${p.paid ? 'bg-green-500/5 text-muted-foreground' : ''} ${isCurrent ? 'bg-primary/10 font-medium' : ''}`}>
                            <td className="px-2 py-1">{p.payment_number}</td>
                            <td className="px-2 py-1">{formatLocalDate(p.payment_date, { month: 'short', day: 'numeric', year: '2-digit' })}</td>
                            <td className="px-2 py-1 text-right tabular-nums">${p.principal_amount?.toFixed(0)}</td>
                            <td className="px-2 py-1 text-right tabular-nums">${p.interest_amount?.toFixed(0)}</td>
                            <td className="px-2 py-1 text-right tabular-nums font-medium">${p.total_payment?.toFixed(0)}</td>
                            <td className="px-2 py-1 text-right tabular-nums">${p.remaining_balance?.toLocaleString()}</td>
                            <td className="px-2 py-1 text-center">
                              {p.paid ? (
                                <Check className="h-3 w-3 text-green-500 inline" />
                              ) : isCurrent ? (
                                <Button variant="ghost" size="sm" className="h-5 px-1 text-[11px]"
                                  disabled={markLoanPaymentMut.isPending}
                                  onClick={stopProp(() => markLoanPaymentMut.mutate(p.id))}>
                                  Mark Paid
                                </Button>
                              ) : null}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            );
          })}</>
        )}
      </div>

      {/* ── Cash Flow Section ── */}
      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <h2 className="micro-label text-muted-foreground flex items-center gap-1.5">
            <BarChart3 className="h-3.5 w-3.5" /> Cash Flow — {monthKeyLabel(cfMonth)}
          </h2>
          <Button size="sm" variant="outline" className="h-7 text-xs" onClick={() => setAddCashflowOpen(true)} data-testid="button-add-cashflow">
            <Plus className="h-3 w-3 mr-1" /> Add Entry
          </Button>
        </div>
        {cashflow.length === 0 ? (
          <div className="rounded-xl border border-border/40 px-3 py-6 text-center space-y-1">
            <p className="text-sm text-muted-foreground">No weekly plan for {monthKeyLabel(cfMonth)} yet.</p>
            <p className="text-[11px] text-muted-foreground/80">
              "Add Entry" projects a week's money in and out. The cards above already
              show this month's actual cash flow.
            </p>
          </div>
        ) : (
          <div className="rounded-xl border border-border/40 overflow-hidden">
            <div className="grid grid-cols-4 sm:grid-cols-5 divide-x divide-border/30">
              {cashflow.map((wk: any) => {
                const projNet = (wk.projected_income || 0) - (wk.projected_expenses || 0);
                const actNet = wk.actual_income != null || wk.actual_expenses != null
                  ? (wk.actual_income || 0) - (wk.actual_expenses || 0)
                  : null;
                return (
                  <div key={wk.week} className="px-2 py-2 space-y-1">
                    <p className="text-[11px] font-semibold text-muted-foreground">Week {wk.week}</p>
                    <div className="space-y-0.5">
                      <div className="flex justify-between text-[11px]">
                        <span className="text-green-500">In</span>
                        <span className="tabular-nums font-medium text-green-500">${(wk.projected_income || 0).toLocaleString()}</span>
                      </div>
                      <div className="flex justify-between text-[11px]">
                        <span className="text-red-400">Out</span>
                        <span className="tabular-nums font-medium text-red-400">${(wk.projected_expenses || 0).toLocaleString()}</span>
                      </div>
                      <div className="flex justify-between text-[11px] border-t border-border/30 pt-0.5">
                        <span className="font-medium">Net</span>
                        <span className={`tabular-nums font-bold ${projNet >= 0 ? 'text-green-500' : 'text-red-400'}`}>
                          {projNet >= 0 ? '+' : ''}${projNet.toLocaleString()}
                        </span>
                      </div>
                    </div>
                    {actNet != null && (
                      <div className="mt-1 pt-1 border-t border-dashed border-border/30 space-y-0.5">
                        <p className="text-[11px] font-medium text-muted-foreground uppercase">Actual</p>
                        <div className="flex justify-between text-[11px]">
                          <span className="text-green-500">In</span>
                          <span className="tabular-nums text-green-500">${(wk.actual_income || 0).toLocaleString()}</span>
                        </div>
                        <div className="flex justify-between text-[11px]">
                          <span className="text-red-400">Out</span>
                          <span className="tabular-nums text-red-400">${(wk.actual_expenses || 0).toLocaleString()}</span>
                        </div>
                        <div className="flex justify-between text-[11px]">
                          <span className="font-medium">Net</span>
                          <span className={`tabular-nums font-bold ${actNet >= 0 ? 'text-green-500' : 'text-red-400'}`}>
                            {actNet >= 0 ? '+' : ''}${actNet.toLocaleString()}
                          </span>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>

      {/* Add Cashflow Entry Dialog (POST /api/cashflow upserts {month, week, projected_*, actual_*}) */}
      <Dialog open={addCashflowOpen} onOpenChange={(open) => { if (!open) {
        setNewCashflow({ month: new Date().toISOString().slice(0,7), week: "1", projected_income: "", projected_expenses: "", actual_income: "", actual_expenses: "" });
      } setAddCashflowOpen(open); }}>
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>Add Cashflow Entry</DialogTitle>
          </DialogHeader>
          <div className="space-y-3">
            <div className="grid grid-cols-2 gap-3">
              <div>
                <Label className="text-xs">Month <span className="text-destructive">*</span></Label>
                <Input type="month" value={newCashflow.month}
                  onChange={e => setNewCashflow(p => ({ ...p, month: e.target.value }))}
                  data-testid="input-cashflow-month" />
              </div>
              <div>
                <Label className="text-xs">Week (1-6) <span className="text-destructive">*</span></Label>
                <Input type="number" min="1" max="6" step="1" value={newCashflow.week}
                  onChange={e => setNewCashflow(p => ({ ...p, week: e.target.value }))}
                  data-testid="input-cashflow-week" />
              </div>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <Label className="text-xs">Projected Income ($)</Label>
                <Input type="number" inputMode="decimal" step="0.01" placeholder="0.00" value={newCashflow.projected_income}
                  onChange={e => setNewCashflow(p => ({ ...p, projected_income: e.target.value }))}
                  data-testid="input-cashflow-projected-income" />
              </div>
              <div>
                <Label className="text-xs">Projected Expenses ($)</Label>
                <Input type="number" inputMode="decimal" step="0.01" placeholder="0.00" value={newCashflow.projected_expenses}
                  onChange={e => setNewCashflow(p => ({ ...p, projected_expenses: e.target.value }))}
                  data-testid="input-cashflow-projected-expenses" />
              </div>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <Label className="text-xs">Actual Income ($)</Label>
                <Input type="number" inputMode="decimal" step="0.01" placeholder="0.00" value={newCashflow.actual_income}
                  onChange={e => setNewCashflow(p => ({ ...p, actual_income: e.target.value }))}
                  data-testid="input-cashflow-actual-income" />
              </div>
              <div>
                <Label className="text-xs">Actual Expenses ($)</Label>
                <Input type="number" inputMode="decimal" step="0.01" placeholder="0.00" value={newCashflow.actual_expenses}
                  onChange={e => setNewCashflow(p => ({ ...p, actual_expenses: e.target.value }))}
                  data-testid="input-cashflow-actual-expenses" />
              </div>
            </div>
            <p className="text-[11px] text-muted-foreground">Upserts on (month, week). Leave any number blank to keep its current value.</p>
            <Button
              className="w-full"
              onClick={() => {
                // Snapshot payload BEFORE resetting the form (race fix), then
                // close immediately — optimistic upsert is in onMutate.
                addCashflowMut.mutate({ ...newCashflow });
                setAddCashflowOpen(false);
                setNewCashflow({
                  month: new Date().toISOString().slice(0, 7),
                  week: "1", projected_income: "", projected_expenses: "", actual_income: "", actual_expenses: "",
                });
              }}
              disabled={
                !/^\d{4}-\d{2}$/.test(newCashflow.month) ||
                !newCashflow.week ||
                parseInt(newCashflow.week, 10) < 1 ||
                parseInt(newCashflow.week, 10) > 6 ||
                addCashflowMut.isPending
              }
              data-testid="button-save-cashflow"
            >
              {addCashflowMut.isPending ? "Saving..." : "Save Entry"}
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      </>

      {/* U2 fix: Delete Paycheck Confirmation — mirrors the expense pattern below. */}

      {/* Delete Expense Confirmation */}
      <AlertDialog open={deleteConfirmId !== null} onOpenChange={(open) => { if (!open) setDeleteConfirmId(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete Expense?</AlertDialogTitle>
            <AlertDialogDescription>
              {deleteConfirmId && (() => { const e = profileFiltered.find(x => x.id === deleteConfirmId); return e ? `"${e.description}" ($${e.amount.toFixed(2)}) will be removed.` : 'This expense will be removed.'; })()}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
              onClick={async () => {
                if (!deleteConfirmId) return;
                const targetId = deleteConfirmId;
                const expense = profileFiltered.find(x => x.id === targetId);
                // Close dialog immediately and apply optimistic remove before the network call.
                setDeleteConfirmId(null);
                await queryClient.cancelQueries({ queryKey: ["/api/expenses"] });
                const prev = queryClient.getQueriesData({ queryKey: ["/api/expenses"] });
                queryClient.setQueriesData(
                  { queryKey: ["/api/expenses"] },
                  (old: any) => {
                    if (!old) return old;
                    if (Array.isArray(old)) return old.filter((item: any) => item.id !== targetId);
                    if (Array.isArray(old?.items)) return { ...old, items: old.items.filter((item: any) => item.id !== targetId) };
                    return old;
                  }
                );
                // P2 undo: the full expense row is captured client-side, so the
                // toast offers Undo — restore re-creates via POST /api/expenses
                // (id/createdAt are server-generated and stripped; everything
                // the insert schema accepts is preserved).
                if (expense) {
                  const exp: any = expense;
                  showUndoToast({
                    title: `"${exp.description}" deleted`,
                    onUndo: () => recreateDeleted({
                      url: "/api/expenses",
                      body: {
                        description: exp.description,
                        amount: Number(exp.amount),
                        category: exp.category || "general",
                        vendor: exp.vendor || undefined,
                        isRecurring: exp.isRecurring || undefined,
                        date: exp.date ? String(exp.date).slice(0, 10) : undefined,
                        tags: exp.tags || [],
                        linkedProfiles: exp.linkedProfiles || [],
                      },
                      domains: ["expenses"],
                      queryKeyHead: "/api/expenses",
                      applyOptimistic: (old: any) => {
                        if (Array.isArray(old)) return [exp, ...old];
                        if (Array.isArray(old?.items)) return { ...old, items: [exp, ...old.items] };
                        return old;
                      },
                      successTitle: `"${exp.description}" restored`,
                      errorTitle: "Couldn't restore expense",
                    }),
                  });
                } else {
                  toast({ title: "Expense deleted" });
                }
                try {
                  await apiRequest("DELETE", `/api/expenses/${targetId}`);
                  invalidateDomain("expenses");
                } catch (err: any) {
                  for (const [key, data] of prev) queryClient.setQueryData(key, data);
                  toast({ title: "Failed to delete", description: err?.message || "Unknown error", variant: "destructive" });
                }
              }}
            >
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
