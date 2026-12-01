// Weekly Review generator + anomaly detection.
// - generateWeeklyReview(storage): builds a 1-week summary doc artifact (HTML)
//   covering finance, trackers, tasks, journal, habits. Runs Claude to write a
//   short narrative intro at the top.
// - detectAnomalies(storage): returns a list of high-signal anomalies
//   (category spending vs avg, tracker idle, large expense, budget breach).
//
// Both functions read from the request-scoped storage proxy so they
// automatically operate on the calling user's data.

import Anthropic from "@anthropic-ai/sdk";
import { DEFAULT_TIMEZONE, getUserToday, zonedTimeToUTC, addDays as tzAddDays } from "@shared/timezone";
import { withEffectiveCategories, debtPaymentLiabilityIds } from "@shared/expense-effective-category";
import { getAnthropicClient } from "./anthropic-client";
import {
  computeBaseline,
  currentMonthYM,
  detectCategoryAnomalies,
  expenseAmount,
  filterByWindow,
  sumByCategory,
  topCategories,
  totalSpend,
} from "@shared/spending-baseline";

function getAnthropic(): Anthropic {
  // Bounded + shared client (see server/anthropic-client.ts). This used to
  // build a brand-new unbounded SDK client on every call.
  return getAnthropicClient("standard");
}

function fmtMoney(n: number): string {
  return `$${n.toLocaleString("en-US", { maximumFractionDigits: 0 })}`;
}

function fmtDate(iso: string): string {
  try {
    return new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric" });
  } catch { return iso; }
}

/** "Sep 2" for a YYYY-MM-DD day — read at noon UTC so no zone shifts it. */
function fmtDay(day: string): string {
  try {
    return new Date(`${day.slice(0, 10)}T12:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
  } catch { return day; }
}

// ============================================================
// ANOMALY DETECTION
// ============================================================

export type Anomaly = {
  id: string;
  severity: "low" | "medium" | "high";
  category: "spending" | "tracker" | "habit" | "budget" | "income";
  title: string;
  detail: string;
  amount?: number;
  vsBaseline?: number;     // percentage delta vs baseline
};

export async function detectAnomalies(storage: any, profileIds?: string[]): Promise<Anomaly[]> {
  const anomalies: Anomaly[] = [];

  // Pull ~90 days of data to compute baselines. When a profile filter is
  // active, scope the data to it so anomalies don't leak across profiles.
  const now = Date.now();
  const ninetyDayAgo = new Date(now - 90 * 86400000);
  const sevenDayAgo = new Date(now - 7 * 86400000);
  const thirtyDayAgo = new Date(now - 30 * 86400000);

  const fp = profileIds && profileIds.length > 0 ? profileIds : undefined;
  const [rawExpenses, trackers, budgets, profilesForDebt] = await Promise.all([
    storage.getExpenses(fp).catch(() => []),
    storage.getTrackers(120, fp).catch(() => []),
    // The month is required: called without one, both storages throw, the
    // catch answered [] and no budget anomaly was ever raised.
    storage.getBudgets(currentMonthYM(), fp).catch(() => []),
    Promise.resolve().then(() => storage.getProfiles?.()).catch(() => []),
  ]);
  // A payment against a loan (or the bill that pays one) is "debt" spending,
  // whatever category the row was stored with — two $912 car payments stored
  // as "general" used to raise "general spending up 543%" (F-17).
  const expenses = withEffectiveCategories(rawExpenses as any[], debtPaymentLiabilityIds((profilesForDebt || []) as any[]));

  // ── Spending category anomalies ──
  // Weekly avg per category over last 90 days vs last 7 days, via the
  // canonical shared/spending-baseline module (shared with the insights
  // engine). Canonical definition change: the weekly baseline divisor is
  // lookbackDays / 7 (≈12.86 weeks for 90 days) instead of the old hardcoded
  // 13 weeks (≈91 days), which understated weekly averages by ~1.1%.
  const last90 = filterByWindow(expenses as any[], { since: ninetyDayAgo });
  const weeklyBaseline = computeBaseline(last90, 90, "week", new Date(now));
  const last7ByCat = sumByCategory(last90, { since: sevenDayAgo });
  const catAnomalies = detectCategoryAnomalies(last7ByCat, weeklyBaseline, {
    minBaseline: 20, // ignore low-signal categories (< $20/wk baseline)
    ratio: 1.4,
    minAbsDelta: 30,
    highPctDelta: 80,
  });
  for (const a of catAnomalies) {
    anomalies.push({
      id: `spend-up-${a.category}`,
      severity: a.severity,
      category: "spending",
      title: `${a.category} spending up ${Math.round(a.pctDelta)}% this week`,
      detail: `${fmtMoney(a.current)} this week vs ${fmtMoney(a.baseline)} weekly avg over the past 90 days.`,
      amount: a.current,
      vsBaseline: a.pctDelta,
    });
  }

  // ── Large single expense ──
  // Last 7 days, any single expense > 3× the user's avg expense.
  const allAmts = last90.map(expenseAmount).filter(a => a > 0);
  const avgExp = allAmts.length > 0 ? allAmts.reduce((a, b) => a + b, 0) / allAmts.length : 0;
  for (const e of last90) {
    const d = new Date(e.date);
    if (d < sevenDayAgo) continue;
    const amt = expenseAmount(e);
    if (avgExp > 0 && amt > avgExp * 4 && amt > 100) {
      anomalies.push({
        id: `big-expense-${e.id || e.date}-${amt}`,
        severity: amt > avgExp * 8 ? "high" : "medium",
        category: "spending",
        title: `Unusually large expense: ${fmtMoney(amt)}`,
        detail: `${e.description || e.category || "expense"} on ${fmtDate(e.date)} (${(amt / avgExp).toFixed(1)}× your average).`,
        amount: amt,
      });
    }
  }

  // ── Budget breach ──
  // For each budget, if month-to-date spend in that category exceeds amount.
  // Canonical definition change: "this month" is now the YYYY-MM prefix of
  // the expense date string (same timezone-stable definition the insights
  // engine uses, via shared/spending-baseline) instead of Date-parsing each
  // expense against a server-local month start, which could mis-bucket
  // boundary-dated expenses on non-UTC servers.
  const monthByCat = sumByCategory(expenses as any[], { month: currentMonthYM() });
  for (const b of (budgets as any[])) {
    const cat = String(b.category || "").toLowerCase();
    if (!cat) continue;
    const spent = Object.entries(monthByCat)
      .filter(([k]) => k.toLowerCase() === cat)
      .reduce((s, [, v]) => s + v, 0);
    const cap = Number(b.amount || 0);
    if (cap > 0 && spent > cap) {
      const overPct = ((spent - cap) / cap) * 100;
      anomalies.push({
        id: `budget-${b.category}`,
        severity: overPct > 50 ? "high" : "medium",
        category: "budget",
        title: `${b.category} budget exceeded by ${Math.round(overPct)}%`,
        detail: `Spent ${fmtMoney(spent)} of ${fmtMoney(cap)} budget this month.`,
        amount: spent - cap,
        vsBaseline: overPct,
      });
    } else if (cap > 0 && spent > cap * 0.85) {
      anomalies.push({
        id: `budget-warn-${b.category}`,
        severity: "low",
        category: "budget",
        title: `${b.category} budget at ${Math.round((spent / cap) * 100)}%`,
        detail: `Spent ${fmtMoney(spent)} of ${fmtMoney(cap)} budget this month.`,
        amount: spent,
      });
    }
  }

  // ── Tracker idle ──
  // If a tracker has 30+ days of historical data but no entries in the last 14 days, flag.
  for (const t of (trackers as any[])) {
    const entries = Array.isArray(t.entries) ? t.entries : [];
    if (entries.length < 5) continue;
    const sorted = [...entries].sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
    const latestTs = new Date(sorted[0].timestamp).getTime();
    const oldestTs = new Date(sorted[sorted.length - 1].timestamp).getTime();
    const span = latestTs - oldestTs;
    if (span < 30 * 86400000) continue;
    const sinceDays = Math.floor((now - latestTs) / 86400000);
    if (sinceDays >= 14) {
      anomalies.push({
        id: `tracker-idle-${t.id}`,
        severity: sinceDays > 30 ? "medium" : "low",
        category: "tracker",
        title: `${t.name} hasn't been logged in ${sinceDays} days`,
        detail: `You usually log this regularly. Last entry: ${fmtDate(sorted[0].timestamp)}.`,
      });
    }
  }

  // Sort high → medium → low.
  const sevRank: Record<string, number> = { high: 0, medium: 1, low: 2 };
  anomalies.sort((a, b) => sevRank[a.severity] - sevRank[b.severity]);
  return anomalies;
}

// ============================================================
// WEEKLY REVIEW
// ============================================================

export async function generateWeeklyReview(storage: any, profileIds?: string[]): Promise<{
  artifactId: string;
  title: string;
  highlights: number;
}> {
  const fp = profileIds && profileIds.length > 0 ? profileIds : undefined;
  // The week is the USER's last seven days, not the server's: at 01:00 UTC
  // the review for a Los Angeles user was titled "Aug 27 – Sep 3" while her
  // day was still Sep 2, and a Sep 3 expense logged elsewhere in the world
  // would have counted as this week's.
  const tz: string = (storage && storage._timezone) || DEFAULT_TIMEZONE;
  const todayStr = getUserToday(tz);
  const weekAgoStr = tzAddDays(todayStr, -7);
  const monthAgoStr = tzAddDays(todayStr, -30);
  const now = new Date();
  const weekAgo = zonedTimeToUTC(weekAgoStr, 0, 0, tz);

  // Pull data in parallel.
  const [tasks, expenses, trackers, journal, habits, anomalies] = await Promise.all([
    storage.getTasks(fp).catch(() => []),
    storage.getExpenses(fp).catch(() => []),
    storage.getTrackers(120, fp).catch(() => []),
    storage.getJournalEntries(fp).catch(() => []),
    storage.getHabits(fp).catch(() => []),
    detectAnomalies(storage, fp).catch(() => []),
  ]);

  // Tasks completed this week
  const tasksDoneThisWeek = (tasks as any[]).filter((t: any) => {
    if (t.status !== "done") return false;
    const completed = t.completedAt || t.updatedAt || t.createdAt;
    return completed && new Date(completed) >= weekAgo;
  });
  const tasksOpen = (tasks as any[]).filter((t: any) => t.status !== "done").length;

  // Spending this week + by category — canonical math from
  // shared/spending-baseline (same implementation the insights engine uses).
  const expWeek = filterByWindow(expenses as any[], { sinceDateStr: weekAgoStr });
  const weekSpend = totalSpend(expWeek);
  const byCat = sumByCategory(expWeek);
  const topCats = topCategories(byCat, 5);

  // Tracker entries this week
  const trkSummary = (trackers as any[]).map((t: any) => {
    const entries = (t.entries || []).filter((e: any) => new Date(e.timestamp) >= weekAgo);
    return { name: t.name, count: entries.length };
  }).filter(t => t.count > 0).sort((a, b) => b.count - a.count);

  // Journal entries this week
  const journalThisWeek = (journal as any[]).filter((j: any) => new Date(j.timestamp || j.createdAt || j.date) >= weekAgo);

  // Habit streaks
  const habitSummary = (habits as any[]).map((h: any) => ({
    name: h.name,
    streak: h.currentStreak ?? h.streak ?? 0, // Habit has currentStreak; `streak` never existed, so this section never rendered
  })).filter(h => h.streak > 0).sort((a, b) => b.streak - a.streak).slice(0, 5);

  // ── AI narrative intro ──
  let narrative = "";
  try {
    const ctx = {
      tasksDone: tasksDoneThisWeek.length,
      tasksOpen,
      totalSpend: Math.round(weekSpend),
      topCategories: topCats.map(([c, a]) => ({ category: c, amount: Math.round(a) })),
      trackersLogged: trkSummary.length,
      journalEntries: journalThisWeek.length,
      anomaliesCount: anomalies.length,
    };
    const client = getAnthropic();
    const resp = await client.messages.create({
      model: process.env.ANTHROPIC_MODEL || "claude-haiku-4-5-20251001",
      max_tokens: 400,
      system:
        "You write a 2–3 sentence personal weekly recap based on the user's data. Be warm, specific, and motivating without being saccharine. Reference 1–2 concrete numbers from the data. No headings, no bullets — just flowing prose.",
      messages: [{ role: "user", content: `Here's my data:\n${JSON.stringify(ctx, null, 2)}\n\nWrite my weekly recap.` }],
    });
    const block = resp.content?.find((b: any) => b.type === "text") as any;
    narrative = (block?.text || "").trim();
  } catch {
    narrative = `You completed ${tasksDoneThisWeek.length} task${tasksDoneThisWeek.length === 1 ? "" : "s"} and spent ${fmtMoney(weekSpend)} this week.`;
  }

  // ── Build HTML doc body ──
  const dateRange = `${fmtDay(weekAgoStr)} – ${fmtDay(todayStr)}`;
  const parts: string[] = [];
  parts.push(`<h1>Weekly Review</h1>`);
  parts.push(`<p><em>${dateRange}</em></p>`);
  parts.push(`<p>${escapeHtml(narrative)}</p>`);

  // Highlights
  parts.push(`<h2>Highlights</h2>`);
  parts.push(`<ul>`);
  parts.push(`<li><strong>${tasksDoneThisWeek.length}</strong> task${tasksDoneThisWeek.length === 1 ? "" : "s"} completed (${tasksOpen} still open)</li>`);
  parts.push(`<li><strong>${fmtMoney(weekSpend)}</strong> spent across ${expWeek.length} transaction${expWeek.length === 1 ? "" : "s"}</li>`);
  if (trkSummary.length > 0) parts.push(`<li><strong>${trkSummary.reduce((s, t) => s + t.count, 0)}</strong> tracker entries across ${trkSummary.length} tracker${trkSummary.length === 1 ? "" : "s"}</li>`);
  if (journalThisWeek.length > 0) parts.push(`<li><strong>${journalThisWeek.length}</strong> journal entr${journalThisWeek.length === 1 ? "y" : "ies"}</li>`);
  parts.push(`</ul>`);

  // Spending breakdown
  if (topCats.length > 0) {
    parts.push(`<h2>Spending</h2>`);
    parts.push(`<ul>`);
    for (const [cat, amt] of topCats) {
      const pct = weekSpend > 0 ? Math.round((amt / weekSpend) * 100) : 0;
      parts.push(`<li><strong>${escapeHtml(cat)}</strong>: ${fmtMoney(amt)} <em>(${pct}%)</em></li>`);
    }
    parts.push(`</ul>`);
  }

  // Tasks this week
  if (tasksDoneThisWeek.length > 0) {
    parts.push(`<h2>Tasks Completed</h2>`);
    parts.push(`<ul>`);
    for (const t of tasksDoneThisWeek.slice(0, 15)) {
      parts.push(`<li>${escapeHtml(t.title || "(untitled)")}</li>`);
    }
    if (tasksDoneThisWeek.length > 15) parts.push(`<li><em>+${tasksDoneThisWeek.length - 15} more</em></li>`);
    parts.push(`</ul>`);
  }

  // Trackers
  if (trkSummary.length > 0) {
    parts.push(`<h2>Trackers</h2>`);
    parts.push(`<ul>`);
    for (const t of trkSummary.slice(0, 10)) {
      parts.push(`<li><strong>${escapeHtml(t.name)}</strong>: ${t.count} entr${t.count === 1 ? "y" : "ies"}</li>`);
    }
    parts.push(`</ul>`);
  }

  // Habits
  if (habitSummary.length > 0) {
    parts.push(`<h2>Habit Streaks</h2>`);
    parts.push(`<ul>`);
    for (const h of habitSummary) {
      parts.push(`<li><strong>${escapeHtml(h.name)}</strong>: ${h.streak} day${h.streak === 1 ? "" : "s"}</li>`);
    }
    parts.push(`</ul>`);
  }

  // Anomalies
  if (anomalies.length > 0) {
    parts.push(`<h2>Things to Watch</h2>`);
    parts.push(`<ul>`);
    for (const a of anomalies.slice(0, 8)) {
      parts.push(`<li><strong>${escapeHtml(a.title)}</strong> — ${escapeHtml(a.detail)}</li>`);
    }
    parts.push(`</ul>`);
  }

  parts.push(`<hr/>`);
  parts.push(`<p><em>Generated automatically. Edit freely — autosave will preserve your changes.</em></p>`);

  const html = parts.join("\n");
  const title = `Weekly Review · ${dateRange}`;

  // Create artifact via storage.
  // One review per week and scope: a second run (a cron retry, the button
  // pressed twice) refreshes the existing document instead of stacking a
  // twin. The scoped review is linked to its person so it shows under them.
  const scopeTag = `scope:${fp ? fp.slice().sort().join(",") : "all"}`;
  let existing: any;
  try {
    const all: any[] = await storage.getArtifacts();
    existing = (all || []).find((a) => a && a.title === title && (a.tags || []).includes("weekly-review") && (a.tags || []).includes(scopeTag));
  } catch { existing = undefined; }
  if (existing && typeof storage.updateArtifact === "function") {
    const updated = await storage.updateArtifact(existing.id, { content: html });
    if (updated) {
      return { artifactId: existing.id, title, highlights: tasksDoneThisWeek.length + expWeek.length + journalThisWeek.length };
    }
  }

  const artifact = await storage.createArtifact({
    type: "doc",
    title,
    content: html,
    items: [],
    tags: ["weekly-review", "auto-generated", scopeTag],
    pinned: false,
    source: "weekly-review-cron",
    ...(fp ? { linkedProfiles: fp } : {}),
  });

  return {
    artifactId: artifact.id,
    title,
    highlights: tasksDoneThisWeek.length + expWeek.length + journalThisWeek.length,
  };
}

function escapeHtml(s: string): string {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}
