// ── Money overview (Finance tab redesign, 2026-07) ───────────────────────────
// The mockup "Money" dashboard: snapshot row (Net Worth + trend, Cash Flow
// in/out, Spend MTD + worst budget), budget chips (MTD vs limit), Bills &
// Payments (Upcoming / Past — shared/bills-timeline, no Pay button), Balance Sheet, and compact Assets / Liabilities summaries.
// Pure presentation over data finance.tsx already fetches — all values come in
// as props so this stays testable and finance.tsx owns the queries/mutations.
import { useMemo, useState } from "react";
import { Link } from "wouter";
import { EmptyState } from "@/components/ui/empty-state";
import { formatMoney, formatMoneyRound, metricValueSize } from "@/lib/format";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import {
  ComposedChart, Bar, Line, XAxis, YAxis, Tooltip as RTooltip, ResponsiveContainer, CartesianGrid, ReferenceLine,
} from "recharts";
import {
  ShoppingCart, Utensils, Car, HeartPulse, Home, Zap, Film, CreditCard, Package,
  Wallet, ArrowLeftRight, TrendingUp, Receipt, PiggyBank, Scale, PieChart,
  BarChart3, Target, Landmark, TrendingDown, Sparkles, Plus, type LucideIcon,
} from "lucide-react";
import { categoryLabel } from "@shared/category-canon";
import { UPCOMING_BILLS_EMPTY_COPY } from "@shared/obligation-windows";
import type { BillsTimeline } from "@shared/bills-timeline";
import { BillsTimelineView, EMPTY_BILLS_TIMELINE } from "./BillsTimelineView";
import { savingsRatePct } from "@shared/expense-ledger";
import { Medallion, MiniBars } from "@/components/dashboard/visuals";
import { AreaChart } from "@/components/tracker-viz";
import { accentScope, tone } from "@/components/tracker-detail";
import { CategoryBreakdown, FINANCE_HS, rankSlices, axisDollars } from "./finance-visuals";
import { SectionHeading } from "@/components/ui/section-heading";

export interface MoneyBill {
  id: string; name: string; amount: number; dueDate?: string;
  daysUntil: number; status?: string; category?: string;
}
export interface Breakdown { id: string; name: string; type: string; value: number; }

// Both of these were whole-dollar formatters spelled two different ways.
const money = formatMoneyRound;
const money2 = formatMoneyRound;
// QA 2026-09-18 BUG-17: line items and the totals they add up to use the
// SAME formatter as the Assets tab — cents when the value has cents. Rounding
// each row ($39.75 → $40, $66.68 → $67) while summing the exact values meant
// the printed rows never added to the printed total (F-21: rows and the
// totals above them share ONE formatter so a column visually sums).
const moneyExact = formatMoney;

function budgetTone(pct: number): { bar: string; text: string; ring: string } {
  if (pct > 100) return { bar: "bg-red-500", text: "text-red-500", ring: "border-red-500/40 bg-red-500/5" };
  if (pct >= 85) return { bar: "bg-amber-500", text: "text-amber-500", ring: "border-amber-500/40 bg-amber-500/5" };
  return { bar: "bg-emerald-500", text: "text-emerald-500", ring: "border-emerald-500/30 bg-emerald-500/5" };
}

// One compact KPI card: label, big value, trend %, mini chart, color, click.
const TONE_HSL: Record<"pos" | "neg" | "warn" | "neutral", string> = {
  pos: "155 65% 45%", neg: "0 72% 58%", warn: "38 96% 54%", neutral: "213 90% 62%",
};

function KpiCard({ label, value, icon, trend, tone, trendTone, series, chartKind = "line", sub, onClick, testId }: {
  label: string; value: string; icon: LucideIcon; trend?: string;
  tone: "pos" | "neg" | "warn" | "neutral";
  /** Tone for the trend line alone — a FALLING spend is good news on a card
   *  whose own colour is amber, and used to be painted as a warning. */
  trendTone?: "pos" | "neg" | "warn" | "neutral";
  series?: number[]; chartKind?: "line" | "bars"; sub?: string; onClick: () => void; testId: string;
}) {
  const color = TONE_HSL[tone];
  const trendColor = TONE_HSL[trendTone ?? tone];
  const hasChart = series && series.length >= 2;
  return (
    <button onClick={onClick} data-testid={testId}
      // `min-w-0` + `overflow-hidden` so a seven-figure value shrinks (font
      // stepped down by its length) instead of clipping on the card's rounded
      // edge, and the subtitle wraps with a tooltip instead of "one-t…"
      // (QA 2026-09-18 F-60 / BUG-26).
      className="text-left bubble bubble-interactive pressable p-3 basis-[8.5rem] flex-1 flex flex-col min-w-0 overflow-hidden"
      style={{ ["--accent-hsl" as any]: color }}>
      {/* Icon on a tinted circle — the Executive tab's card head, so a KPI here
          reads as the same species of thing it does there. */}
      <div className="flex items-center gap-2">
        <Medallion icon={icon} accent={color} size="sm" />
        <span className="micro-label text-muted-foreground leading-tight">{label}</span>
      </div>
      {/* The number shrinks to fit rather than running over the border into
          the next tile ("$1,608,307" at 915px — QA 2026-09-18, F-60). */}
      <div className="metric-value leading-none mt-2 whitespace-nowrap tabular-nums min-w-0" title={value}
        style={{ color: `hsl(${color})`, fontSize: `${metricValueSize(value)}px` }}>{value}</div>
      {trend && <div className="text-[11px] font-semibold mt-1" style={{ color: `hsl(${trendColor})` }}>{trend}</div>}
      {sub && <div className="text-[11px] text-muted-foreground mt-1 break-words line-clamp-2" title={sub}>{sub}</div>}
      {/* The shared mini charts (dashboard MiniBars, tracker-viz AreaChart) —
          this card used to carry its own copies of both. A line rising over
          the period is green, a falling one red. */}
      {hasChart && (chartKind === "bars"
        ? <MiniBars values={series!} accent={color} height={32} className="mt-2" />
        : <div className="mt-2 -mx-1"><AreaChart values={series!} height={40}
            color={series![series!.length - 1] >= series![0] ? "hsl(155 60% 45%)" : "hsl(0 72% 55%)"} /></div>)}
    </button>
  );
}

// Category → icon for the Budget Progress list (reference has these).
const CAT_ICON: Record<string, any> = {
  groceries: ShoppingCart, food: Utensils, dining: Utensils, "food & dining": Utensils,
  transport: Car, vehicle: Car, health: HeartPulse, medical: HeartPulse,
  housing: Home, rent: Home, utilities: Zap, entertainment: Film,
  subscriptions: CreditCard, shopping: ShoppingCart, debt: Landmark, "debt payments": Landmark,
};
function catIcon(name: string): any {
  return CAT_ICON[name.toLowerCase()] || Package;
}

// Donut ring (inflow vs outflow) for the Cash Flow Overview.
function DonutRing({ inflow, outflow, net }: { inflow: number; outflow: number; net: number }) {
  const total = inflow + outflow;
  const inPct = total > 0 ? inflow / total : 0;
  const r = 42, c = 2 * Math.PI * r;
  return (
    <svg viewBox="0 0 120 120" className="w-28 h-28">
      {/* The track is neutral when nothing has moved; red only stands for real
          outflow. A rounded cap on a zero-length inflow arc still painted a
          green sliver, so $0 of income read as "some income". */}
      <circle cx="60" cy="60" r={r} fill="none"
        stroke={outflow > 0 ? "hsl(0 72% 55%)" : "hsl(var(--muted))"} strokeWidth="12" />
      {inflow > 0 && (
        <circle cx="60" cy="60" r={r} fill="none" stroke="hsl(155 60% 48%)" strokeWidth="12"
          strokeDasharray={`${(c * inPct).toFixed(1)} ${c.toFixed(1)}`}
          strokeLinecap={inPct > 0.03 ? "round" : "butt"}
          transform="rotate(-90 60 60)" />
      )}
      {/* The net is signed. A month $1,421 in the red rendered as "$1,421",
          identical to a month $1,421 ahead. */}
      <text x="60" y="56" textAnchor="middle" className="fill-foreground" style={{ fontSize: 15, fontWeight: 700 }}>{net < 0 ? `-${money(Math.abs(net))}` : money(net)}</text>
      <text x="60" y="72" textAnchor="middle" className="fill-muted-foreground" style={{ fontSize: 8 }}>NET · MONTH</text>
    </svg>
  );
}

export function MoneyOverview(props: {
  netWorth: number;
  assets: number;
  liabilities: number;
  momPct: number | null;          // this month's net-worth % (server: financeSnapshot.netWorthChange)
  /** The month's start cannot honestly be measured: say "Insufficient history", no %. */
  nwInsufficient?: boolean;
  /** The month's change could not be computed (a read failed): "Couldn't load", never a figure (Rule 7). */
  nwChangeFailed?: boolean;
  nwSeries: number[];             // oldest→newest net-worth points
  cashIn: number;
  cashOut: number;
  spendMtd: number;
  spendTrendPct?: number | null;  // spend vs last month %
  incomeMtd?: number;
  /** The month's savings rate from shared/month-cash-flow (null: no income). When
   *  given, it is THE figure; otherwise (income − spend) ÷ income. */
  savingsRatePct?: number | null;
  /** "recurring $X · one-time $Y · paychecks $Z" — what the Income figure is
   *  made of, so a number nobody can find the source of never appears alone. */
  incomeParts?: string;
  budgets: Array<{ category: string; limit: number; spent: number }>;
  /** Where the budget list stands. "loading" and "error" are not "no budgets"
   *  (Rule 7): the card says Loading… / Couldn't load instead of offering a
   *  first budget over a list it has not read. Default "ready". */
  budgetsStatus?: "loading" | "error" | "ready";
  onRetryBudgets?: () => void;
  // The server's Bills & Payments timeline (financeSnapshot.billsTimeline,
  // shared/bills-timeline) exactly as the BillsDuePopup receives it. ONE list:
  // the KPI count, the card rows and the popup rows are the same arrays
  // (ARCHITECTURE §10.1 — tile count equals popup row count).
  billsTimeline?: BillsTimeline;
  spendByCategory?: Record<string, number>;
  // Multi-month cash-flow trend for the trend chart (oldest→newest).
  cashTrend?: Array<{ month: string; inflow: number; outflow: number; net: number }>;
  // Small per-card mini-chart series (oldest→newest) for the KPI cards.
  spendSeries?: number[];
  incomeSeries?: number[];
  billsSeries?: number[];
  alerts?: Array<{ id: string; text: string; tone: "pos" | "neg" | "warn"; onClick?: () => void }>;
  assetBreakdown: Breakdown[];
  liabilityBreakdown: Breakdown[];
  monthLabel: string;
  onOpenNetWorth?: () => void;
  onOpenCashFlow?: () => void;
  onOpenBudget?: () => void;
  // Per-card drill-downs (2026-07): each KPI card opens its OWN popup. When a
  // handler is absent the card falls back to the older shared behavior so
  // existing mounts keep working.
  onOpenSpend?: () => void;
  onOpenIncome?: () => void;
  /** Opens the Add Income form (owner, 2026-12-02: "let me add an income source manually" — the form was at the bottom of the page). */
  onAddIncome?: () => void;
  onOpenBills?: () => void;
  onOpenSavings?: () => void;
  onOpenOverview?: () => void;
  onCategoryClick?: (category: string) => void;
}) {
  const {
    netWorth, assets, liabilities, momPct, nwInsufficient = false, nwChangeFailed = false, nwSeries, cashIn, cashOut, spendMtd,
    spendTrendPct, incomeMtd = 0, incomeParts, savingsRatePct: savingsRateGiven, budgets, budgetsStatus = "ready", onRetryBudgets, spendByCategory = {}, alerts = [],
    assetBreakdown, liabilityBreakdown, monthLabel,
    cashTrend = [], spendSeries, incomeSeries, billsSeries,
    onOpenNetWorth, onOpenCashFlow, onOpenBudget, onCategoryClick,
    onOpenSpend, onOpenIncome, onOpenBills, onOpenSavings, onOpenOverview, onAddIncome,
  } = props;
  const cashFlow = cashIn - cashOut;
  // finance.tsx rebuilds the trend array on every render; the same months
  // and amounts get one stable reference here so Recharts does not treat
  // every scroll-triggered re-render as new data (QA 2026-09-18, F-64).
  const trendKey = cashTrend.map(c => `${c.month}:${c.inflow}:${c.outflow}:${c.net}`).join("|");
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const trendData = useMemo(() => cashTrend, [trendKey]);
  // The Assets / Liabilities cards list every row once asked: "Assets 14"
  // over eight rows and no way to the other six (F-18). Short lists (≤ 12)
  // never collapse.
  const ROW_PREVIEW = 8;
  const [showAllAssets, setShowAllAssets] = useState(false);
  const [showAllLiabilities, setShowAllLiabilities] = useState(false);
  const visibleAssets = showAllAssets || assetBreakdown.length <= ROW_PREVIEW + 4 ? assetBreakdown : assetBreakdown.slice(0, ROW_PREVIEW);
  const visibleLiabilities = showAllLiabilities || liabilityBreakdown.length <= ROW_PREVIEW + 4 ? liabilityBreakdown : liabilityBreakdown.slice(0, ROW_PREVIEW);
  const worstBudget = budgets.slice().sort((a, b) => (b.spent / (b.limit || 1)) - (a.spent / (a.limit || 1)))[0];
  const worstPct = worstBudget ? Math.round((worstBudget.spent / (worstBudget.limit || 1)) * 100) : 0;
  // ONE savings-rate definition (shared/expense-ledger) — the Finance tab
  // used the same formula with a different numerator; now both call this.
  const savingsRate = savingsRateGiven !== undefined ? savingsRateGiven : savingsRatePct(incomeMtd, spendMtd);
  // A move that rounds to 0.0% is flat, not a fall: net worth off by four
  // cents used to draw a red ▼ beside "0.0% mo".
  const nwTrend = (() => {
    if (nwChangeFailed) return { trend: "Couldn't load", trendTone: "neutral" as const };
    if (nwInsufficient) return { trend: "Insufficient history", trendTone: "neutral" as const };
    if (momPct == null) return {} as { trend?: string; trendTone?: "pos" | "neg" | "neutral" };
    const flat = Math.abs(momPct) < 0.05;
    return {
      trend: `${flat ? "—" : momPct > 0 ? "▲" : "▼"} ${Math.abs(momPct).toFixed(1)}% mo`,
      trendTone: (flat ? "neutral" : momPct > 0 ? "pos" : "neg") as "pos" | "neg" | "neutral",
    };
  })();
  // THE bills timeline (shared/bills-timeline): the tile counts the card's
  // Upcoming rows. Elapsed due dates are assumed paid, so nothing is overdue.
  const timeline = props.billsTimeline ?? EMPTY_BILLS_TIMELINE;
  const bills = timeline.upcoming;
  const billsTotal = bills.reduce((s, b) => s + (Number(b.amount) || 0), 0);
  // Ranked category slices with their share of spend. Past seven categories
  // the tail folds into one "Other" slice — it used to be cut off at eight
  // with nothing saying the rest existed.
  const { slices: categories, total: catTotal } = rankSlices(
    Object.entries(spendByCategory).map(([name, amt]) => ({ key: name, label: categoryLabel(name), amount: Number(amt) || 0 })),
    { max: 8 },
  );

  return (
    // .td-scope + the Finance accent: the tracker-popup look (tone() lightness,
    // segmented controls, meters) for every visual inside.
    <div className="td-scope space-y-3" style={accentScope(FINANCE_HS.accent, FINANCE_HS.accent2)} data-testid="money-overview">
      {/* Top KPI cards — each opens a drill-down popup or filters. */}
      <div className="flex flex-wrap gap-2">
        <KpiCard label="Net Worth" icon={Wallet} value={money(netWorth)} tone={netWorth < 0 ? "neg" : "pos"}
          {...nwTrend} series={nwSeries} onClick={() => onOpenNetWorth?.()} testId="money-networth" />
        <KpiCard label={`Cash Flow · ${monthLabel}`} icon={ArrowLeftRight} value={`${cashFlow >= 0 ? "+" : "-"}${money(Math.abs(cashFlow))}`}
          tone={cashFlow >= 0 ? "pos" : "neg"} sub={`IN ${money(cashIn)} · OUT ${money(cashOut)}`}
          onClick={() => onOpenCashFlow?.()} testId="money-cashflow" />
        {/* trendTone: spending LESS than last month is good news, not a warning. */}
        <KpiCard label="Spend · MTD" icon={ShoppingCart} value={money(spendMtd)} tone="warn"
          trend={spendTrendPct != null ? `${spendTrendPct > 0 ? "▲" : spendTrendPct < 0 ? "▼" : "—"} ${Math.abs(spendTrendPct).toFixed(0)}% mo` : undefined}
          trendTone={spendTrendPct == null ? undefined : spendTrendPct < 0 ? "pos" : spendTrendPct > 0 ? "neg" : "neutral"}
          // Rule 15: this is the MANUAL expenses ledger; the connected-account
          // spend (ConnectedFinance) is a separate ledger and says so too.
          sub={[worstBudget ? `${worstBudget.category} ${worstPct}%` : null, "manual ledger"].filter(Boolean).join(" · ")}
          series={spendSeries} chartKind="bars"
          onClick={() => (onOpenSpend ? onOpenSpend() : onCategoryClick?.("all"))} testId="money-spend" />
        <KpiCard label={`Income · ${monthLabel}`} icon={TrendingUp} value={money(incomeMtd)} tone="pos"
          sub={incomeParts ?? "this month"}
          series={incomeSeries} chartKind="bars"
          onClick={() => (onOpenIncome ?? onOpenCashFlow)?.()} testId="money-income" />
        <KpiCard label="Bills Due" icon={Receipt} value={String(bills.length)} tone="warn"
          sub={bills.length === 0 ? UPCOMING_BILLS_EMPTY_COPY : `${money(billsTotal)} upcoming`} series={billsSeries} chartKind="bars"
          onClick={() => (onOpenBills ?? onOpenCashFlow)?.()} testId="money-bills-kpi" />
        <KpiCard label="Savings Rate" icon={PiggyBank} value={savingsRate != null ? `${savingsRate}%` : "—"}
          tone={savingsRate != null && savingsRate >= 15 ? "pos" : savingsRate != null && savingsRate < 0 ? "neg" : "neutral"}
          sub={savingsRateGiven !== undefined ? "kept of this month's income" : "income − spend"} onClick={() => (onOpenSavings ?? onOpenCashFlow)?.()} testId="money-savings" />
      </div>
      {onAddIncome && (
        <button type="button" onClick={onAddIncome} data-testid="money-add-income"
          className="w-full flex items-center justify-center gap-2 rounded-xl border border-emerald-500/40 bg-emerald-500/10 px-3 py-2.5 text-sm font-semibold text-emerald-600 dark:text-emerald-400 hover:bg-emerald-500/15">
          <Plus className="h-4 w-4" /> Add income source
        </button>
      )}

      {/* Cash Flow Overview + Spending by Category */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
        <Card className="p-4 cursor-pointer card-lift" data-testid="money-cashflow-overview"
          onClick={() => (onOpenOverview ?? onOpenCashFlow)?.()}>
          <SectionHeading
            title="Cash Flow Overview" icon={ArrowLeftRight} accent="213 90% 62%"
            meta={<button className="text-[11px] text-primary hover:underline" onClick={(e) => { e.stopPropagation(); (onOpenOverview ?? onOpenCashFlow)?.(); }} data-testid="money-view-cashflow">View →</button>}
          />
          <div className="flex items-center gap-4">
            <DonutRing inflow={cashIn} outflow={cashOut} net={cashFlow} />
            <div className="space-y-1.5 text-sm">
              <div className="flex items-center gap-2"><span className="w-2 h-2 rounded-full bg-emerald-500" /><span className="text-muted-foreground">Inflow</span><span className="ml-auto tabular-nums font-semibold">{money(cashIn)}</span></div>
              <div className="flex items-center gap-2"><span className="w-2 h-2 rounded-full bg-red-500" /><span className="text-muted-foreground">Outflow</span><span className="ml-auto tabular-nums font-semibold text-red-500">{money(cashOut)}</span></div>
              <div className="flex items-center gap-2 border-t border-border/50 pt-1.5"><span className="text-muted-foreground">Net</span><span className={`ml-auto tabular-nums font-bold ${cashFlow >= 0 ? "text-emerald-500" : "text-red-500"}`}>{cashFlow >= 0 ? "+" : "-"}{money(Math.abs(cashFlow))}</span></div>
            </div>
          </div>
        </Card>

        <Card className="p-4" data-testid="money-categories">
          <SectionHeading title="Spending by Category · MTD" icon={PieChart} accent="262 80% 66%" count={categories.length} />
          {categories.length === 0 ? (
            <EmptyState tone="good" icon={PieChart} label="Nothing spent yet this month"
              hint="Categories appear here as expenses come in." />
          ) : (
            <CategoryBreakdown
              slices={categories} total={catTotal} format={money} centerLabel={`Spent · ${monthLabel}`}
              onSelect={onCategoryClick ? (key) => onCategoryClick(key) : undefined}
              rowTestId={(key) => `money-cat-${key}`}
              selectHint={onCategoryClick ? "Tap a category to filter your expenses" : undefined}
            />
          )}
        </Card>
      </div>

      {/* Cash Flow Trend — multi-month inflow/outflow bars + net line. */}
      {cashTrend.length >= 2 && (
        <Card className="p-4" data-testid="money-cashflow-trend">
          <SectionHeading title="Cash Flow Trend" icon={BarChart3} accent="199 89% 60%"
            meta={
            <span className="flex items-center gap-3 text-[11px] text-muted-foreground">
              <span className="flex items-center gap-1"><span className="w-2 h-2 rounded-sm" style={{ background: tone(FINANCE_HS.income) }} />In</span>
              <span className="flex items-center gap-1"><span className="w-2 h-2 rounded-sm" style={{ background: tone(FINANCE_HS.expense) }} />Out</span>
              <span className="flex items-center gap-1"><span className="w-3 h-[2px]" style={{ background: tone(FINANCE_HS.net) }} />Net</span>
            </span>
            }
          />
          {/* Income vs spending per month with the net as a line: did each month
              end ahead? The latest month is still in progress. */}
          <div className="h-52 w-full">
            <ResponsiveContainer width="100%" height="100%">
              <ComposedChart data={trendData} margin={{ top: 6, right: 4, left: -10, bottom: 0 }} barGap={2}>
                <defs>
                  <linearGradient id="mo-in" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0%" stopColor={tone(FINANCE_HS.income)} stopOpacity={0.95} />
                    <stop offset="100%" stopColor={tone(FINANCE_HS.income)} stopOpacity={0.5} />
                  </linearGradient>
                  <linearGradient id="mo-out" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0%" stopColor={tone(FINANCE_HS.expense)} stopOpacity={0.95} />
                    <stop offset="100%" stopColor={tone(FINANCE_HS.expense)} stopOpacity={0.5} />
                  </linearGradient>
                </defs>
                <CartesianGrid vertical={false} stroke="hsl(var(--border))" strokeOpacity={0.5} />
                <XAxis dataKey="month" tick={{ fontSize: 11 }} axisLine={false} tickLine={false} stroke="hsl(var(--muted-foreground))" />
                <YAxis tick={{ fontSize: 11 }} axisLine={false} tickLine={false} stroke="hsl(var(--muted-foreground))" width={44}
                  tickFormatter={axisDollars} />
                <ReferenceLine y={0} stroke="hsl(var(--border))" />
                <RTooltip
                  cursor={{ fill: "hsl(var(--muted) / 0.5)" }}
                  contentStyle={{ background: "hsl(var(--popover))", border: "1px solid hsl(var(--border))", borderRadius: 10, fontSize: 12 }}
                  formatter={(v: number, n: string) => [money(Number(v)), n]} />
                {/* No entrance animation: a re-render on scroll replayed the
                    bars growing from zero, so the chart flickered (F-64). */}
                <Bar dataKey="inflow" name="In" fill="url(#mo-in)" radius={[5, 5, 1, 1]} maxBarSize={20} isAnimationActive={false} />
                <Bar dataKey="outflow" name="Out" fill="url(#mo-out)" radius={[5, 5, 1, 1]} maxBarSize={20} isAnimationActive={false} />
                <Line dataKey="net" name="Net" type="monotone" stroke={tone(FINANCE_HS.net)} strokeWidth={2.5}
                  dot={{ r: 3, strokeWidth: 0, fill: tone(FINANCE_HS.net) }} activeDot={{ r: 4 }} isAnimationActive={false} />
              </ComposedChart>
            </ResponsiveContainer>
          </div>
        </Card>
      )}

      {/* Budgets. Drawn with no budget too, whenever the page can open the
          budget editor: the card used to appear only once a budget existed,
          so no screen offered a way to make the FIRST one (integrity run,
          2026-11-27; the owner asked for a first budget to be verified). */}
      {(budgets.length > 0 || onOpenBudget) && (
        <Card className="p-4" data-testid="money-budgets">
          <div className="flex items-center justify-between mb-3">
            <SectionHeading title="Budgets · MTD vs limit" icon={Target} accent="38 96% 54%" count={budgets.length}
              onClick={() => onOpenBudget?.()} testId="money-budgets-header" />
            {/* "+ Expense" removed 2026-08-13: adding a spend belongs with the
                Expenses list, not inside the Budgets card. Budgets keeps its
                own add. */}
            <div className="flex gap-1.5">
              {onOpenBudget && <Button size="sm" variant="outline" className="h-7 text-xs" onClick={onOpenBudget} data-testid="money-manage-budgets">+ Budget</Button>}
            </div>
          </div>
          {budgets.length === 0 ? (
            budgetsStatus === "loading" ? (
              <p className="text-xs text-muted-foreground py-2" role="status" data-testid="money-budgets-loading">Loading…</p>
            ) : budgetsStatus === "error" ? (
              <div className="flex items-center gap-2 py-2 text-xs" role="alert" data-testid="money-budgets-error">
                <span className="text-muted-foreground">Couldn't load budgets.</span>
                {onRetryBudgets && <Button size="sm" variant="ghost" className="h-7 text-xs" onClick={onRetryBudgets} data-testid="money-budgets-retry">Retry</Button>}
              </div>
            ) : (
              <EmptyState compact scope="global" icon={Target} accent="38 96% 54%" testId="money-budgets-empty"
                label="No budget set for this month."
                hint="Set a monthly limit for a category to see what's left." />
            )
          ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-2.5">
            {budgets.map(b => {
              const pct = Math.round((b.spent / (b.limit || 1)) * 100);
              const tone = budgetTone(pct);
              const Icon = catIcon(b.category);
              return (
                <div key={b.category} className="flex items-center gap-3" data-testid={`money-budget-${b.category}`}>
                  <span className={`shrink-0 w-8 h-8 rounded-lg border flex items-center justify-center ${tone.ring}`}>
                    <Icon className={`w-4 h-4 ${tone.text}`} />
                  </span>
                  <div className="flex-1 min-w-0">
                    <div className="flex items-baseline gap-2">
                      <span className="text-xs font-semibold truncate">{categoryLabel(b.category)}</span>
                      <span className={`ml-auto text-sm font-bold tabular-nums ${tone.text}`}>{pct}%</span>
                    </div>
                    <div className="mt-1 h-1.5 rounded-full bg-muted overflow-hidden">
                      <div className={`h-full ${tone.bar}`} style={{ width: `${Math.min(100, pct)}%` }} />
                    </div>
                    <div className="text-[11px] text-muted-foreground tabular-nums mt-0.5">{money2(b.spent)} / {money2(b.limit)}</div>
                  </div>
                </div>
              );
            })}
          </div>
          )}
        </Card>
      )}

      {/* Bills + Balance sheet */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
        <Card className="p-4" data-testid="money-bills">
          <SectionHeading title="Bills & Payments" icon={Receipt} accent="25 90% 58%" meta="Upcoming and past payments" />
          {/* The owner's design (2026-11-21): Upcoming / Past, no Pay button.
              A few rows per section here; the Bills popup lists them all. */}
          <BillsTimelineView timeline={timeline} limit={4} />
          {(timeline.upcoming.length > 4 || timeline.past.length > 4) && (onOpenBills || onOpenCashFlow) && (
            <Button variant="ghost" size="sm" className="w-full mt-1 h-7 text-xs" onClick={() => (onOpenBills ?? onOpenCashFlow)?.()} data-testid="money-bills-see-all">
              See all payments
            </Button>
          )}
        </Card>

        <Card className="p-4" data-testid="money-balance-sheet">
          <SectionHeading title="Balance Sheet" icon={Scale} accent="155 65% 45%" meta="Assets vs Liabilities" />
          {(() => {
            const scale = Math.max(assets, liabilities, 1);
            return (
              <div className="space-y-3">
                <div>
                  <div className="flex justify-between text-sm mb-1"><span className="text-muted-foreground">Assets</span><span className="tabular-nums font-semibold text-emerald-500">{moneyExact(assets)}</span></div>
                  <div className="h-2.5 rounded-full bg-muted overflow-hidden"><div className="h-full bg-emerald-500" style={{ width: `${(assets / scale) * 100}%` }} /></div>
                </div>
                <div>
                  <div className="flex justify-between text-sm mb-1"><span className="text-muted-foreground">Liabilities</span><span className="tabular-nums font-semibold text-red-500">{moneyExact(liabilities)}</span></div>
                  <div className="h-2.5 rounded-full bg-muted overflow-hidden"><div className="h-full bg-red-500" style={{ width: `${(liabilities / scale) * 100}%` }} /></div>
                </div>
                <div className="border-t border-border pt-2 flex justify-between text-sm font-bold">
                  <span>Net worth</span><span className={`tabular-nums ${netWorth < 0 ? "text-red-500" : "text-emerald-500"}`}>{moneyExact(netWorth)}</span>
                </div>
              </div>
            );
          })()}
        </Card>
      </div>

      {/* Assets + Liabilities summaries */}
      {(assetBreakdown.length > 0 || liabilityBreakdown.length > 0) && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
          {assetBreakdown.length > 0 && (
            <Card className="p-4" data-testid="money-assets">
              <SectionHeading title="Assets" icon={Landmark} accent="155 65% 45%" count={assetBreakdown.length} meta={moneyExact(assets)} />
              <div className="divide-y divide-border/60">
                {visibleAssets.map(a => (
                  <Link key={a.id} href={`/profiles/${a.id}`}>
                    <div className="flex items-center gap-2 py-2 cursor-pointer hover:bg-muted/40 rounded px-1" data-testid={`money-asset-${a.id}`}>
                      <span className="text-[11px] font-semibold uppercase px-1.5 py-0.5 rounded bg-emerald-500/10 text-emerald-500 shrink-0">{a.type}</span>
                      <span className="flex-1 text-sm truncate">{a.name}</span>
                      <span className="text-sm font-semibold tabular-nums">{moneyExact(a.value)}</span>
                    </div>
                  </Link>
                ))}
              </div>
              {visibleAssets.length < assetBreakdown.length && (
                <Button variant="ghost" size="sm" className="w-full mt-1 h-7 text-xs" onClick={() => setShowAllAssets(true)} data-testid="money-assets-show-all">
                  Show all {assetBreakdown.length}
                </Button>
              )}
            </Card>
          )}
          {liabilityBreakdown.length > 0 && (
            <Card className="p-4" data-testid="money-liabilities">
              <SectionHeading title="Liabilities" icon={TrendingDown} accent="0 72% 58%" count={liabilityBreakdown.length} meta={moneyExact(liabilities)} />
              <div className="divide-y divide-border/60">
                {visibleLiabilities.map(l => (
                  <Link key={l.id} href={`/profiles/${l.id}`}>
                    <div className="flex items-center gap-2 py-2 cursor-pointer hover:bg-muted/40 rounded px-1" data-testid={`money-liability-${l.id}`}>
                      <span className="text-[11px] font-semibold uppercase px-1.5 py-0.5 rounded bg-red-500/10 text-red-500 shrink-0">{l.type}</span>
                      <span className="flex-1 text-sm truncate">{l.name}</span>
                      <span className="text-sm font-semibold tabular-nums text-red-500">{moneyExact(l.value)}</span>
                    </div>
                  </Link>
                ))}
              </div>
              {visibleLiabilities.length < liabilityBreakdown.length && (
                <Button variant="ghost" size="sm" className="w-full mt-1 h-7 text-xs" onClick={() => setShowAllLiabilities(true)} data-testid="money-liabilities-show-all">
                  Show all {liabilityBreakdown.length}
                </Button>
              )}
            </Card>
          )}
        </div>
      )}

      {/* Financial Alerts & Insights — derived, each row deep-links. */}
      {alerts.length > 0 && (
        <Card className="p-4" data-testid="money-alerts">
          <SectionHeading title="Financial Alerts & Insights" icon={Sparkles} accent="280 75% 62%" count={alerts.length} />
          <div className="space-y-1">
            {alerts.map(a => (
              <button key={a.id} onClick={a.onClick} disabled={!a.onClick}
                className={`w-full flex items-start gap-2 py-1 px-1 text-left text-xs rounded-sm ${a.onClick ? "hover:bg-muted/40" : ""} ${a.tone === "neg" ? "text-red-500" : a.tone === "warn" ? "text-amber-500" : "text-emerald-500"}`}
                data-testid={`money-alert-${a.id}`}>
                <span className="mt-[2px]">{a.tone === "neg" ? "⚠" : a.tone === "warn" ? "!" : "✓"}</span>
                <span className="flex-1">{a.text}</span>
              </button>
            ))}
          </div>
        </Card>
      )}
    </div>
  );
}
