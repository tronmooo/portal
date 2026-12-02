// shared/exec-visuals.ts — the picture behind every figure on the Executive tab.
//
// Owner, 2026-12-01: "Everything on the executive tab should be pressable
// showing you a visualization that works for whatever it is — chart, graph,
// whatever the best way of illustrating — timelines, whatever."
//
// Each function turns the SAME lists the card already drew (Rule 1) into a
// typed chart description (`VisualSpec`); `ExecVisualSheet` draws it. The
// shape is chosen by what the data is:
//   - dated things ahead (Timeline, Needs Attention, Documents, bills,
//     agenda)               → `lanes`: one lane per kind on a day axis;
//   - counts per day (tasks due / done, entries, spending, calories)
//                           → `days`: a column per day;
//   - a habit's days        → `grid`: a heatmap, a row per habit;
//   - parts of a whole, progress, values → `bars`;
//   - one reading over time (a tracker) → `line`.
// A list that is not loaded is the caller's to say (Rule 7): these functions
// are only handed loaded lists. Nothing is stored. Pure.
// Pinned by tests/exec-visuals.test.ts.

import { isHabitDueOn } from "./habit-schedule";
import { localDayOf } from "./timezone";
import { classifyTask, isDoneTask, taskCompletionDay, taskDueDay } from "./task-day";
import { caloriesForStoredEntry } from "./fitness-metrics";
import { isWorkoutTracker } from "./wellness-readout";
import { nextBillDate } from "./bills-timeline";
import { isActiveObligation } from "./obligation-windows";
import { resolveAssetValue } from "./asset-value";
import { routeForEntity } from "./entity-routes";
import type { ExecWidget, WidgetData } from "./exec-widgets";

export interface DayColumn { day: string; label: string; values: Record<string, number> }
export interface LanePoint { key: string; title: string; offset: number; sub?: string; href?: string }

export type VisualSpec =
  | { type: "bars"; title: string; unit?: "money" | "percent" | "count" | "kcal"; bars: Array<{ key: string; label: string; value: number; href?: string }> }
  | { type: "days"; title: string; unit?: "money" | "count" | "kcal"; series: Array<{ key: string; label: string; tone: "accent" | "good" | "bad" | "muted" }>; days: DayColumn[]; todayIndex?: number }
  | { type: "lanes"; title: string; span: number; lanes: Array<{ label: string; points: LanePoint[] }>; overdue: LanePoint[] }
  | { type: "grid"; title: string; days: string[]; rows: Array<{ key: string; label: string; cells: Array<"done" | "missed" | "off" | "future">; rate: number | null; href?: string }> }
  | { type: "line"; title: string; unit?: string; points: Array<{ day: string; label: string; value: number }> }
  | { type: "empty"; title: string; reason: string };

// ── Days ─────────────────────────────────────────────────────────────────────

export function addDaysISO(iso: string, n: number): string {
  const [y, m, d] = iso.slice(0, 10).split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}
export function dayDiff(fromISO: string, toISO: string): number {
  const a = Date.UTC(+fromISO.slice(0, 4), +fromISO.slice(5, 7) - 1, +fromISO.slice(8, 10));
  const b = Date.UTC(+toISO.slice(0, 4), +toISO.slice(5, 7) - 1, +toISO.slice(8, 10));
  return Math.round((b - a) / 86400000);
}
const DAY = /^\d{4}-\d{2}-\d{2}/;
const WD = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** "Tue 2" for a column; today is "Today". */
export function dayLabel(iso: string, todayISO: string): string {
  if (iso === todayISO) return "Today";
  const [y, m, d] = iso.split("-").map(Number);
  return `${WD[new Date(Date.UTC(y, m - 1, d)).getUTCDay()]} ${d}`;
}
export function shortDate(iso: string): string {
  const [, m, d] = iso.split("-").map(Number);
  return `${MON[m - 1]} ${d}`;
}
function dayRange(fromISO: string, count: number): string[] {
  return Array.from({ length: count }, (_, i) => addDaysISO(fromISO, i));
}

// ── Tasks: due ahead, done behind ───────────────────────────────────────────

/**
 * Two weeks back and two ahead: what was completed each day, what is due each
 * day, and what is overdue (open, due before today) on the day it was due.
 * Undated open tasks are counted, not placed (they are Unscheduled).
 */
export function taskDays(tasks: any[], todayISO: string, timezone?: string, back = 13, ahead = 13):
  { spec: VisualSpec; earlierOverdue: number; undated: number } {
  const days = dayRange(addDaysISO(todayISO, -back), back + ahead + 1);
  const cols: DayColumn[] = days.map((d) => ({ day: d, label: dayLabel(d, todayISO), values: { done: 0, due: 0, overdue: 0 } }));
  const at = new Map(days.map((d, i) => [d, i]));
  let earlierOverdue = 0, undated = 0;
  for (const t of tasks || []) {
    if (!t) continue;
    // Buckets are shared/task-day's — the card, the page and the chat count the same.
    if (isDoneTask(t)) {
      const day = taskCompletionDay(t, timezone);
      const i = day ? at.get(day) : undefined;
      if (i != null) cols[i].values.done++;
      continue;
    }
    const bucket = classifyTask(t, todayISO, timezone);
    if (bucket === "undated") { undated++; continue; }
    const i = at.get(taskDueDay(t)!);
    if (bucket === "overdue") { if (i != null) cols[i].values.overdue++; else earlierOverdue++; }
    else if (i != null) cols[i].values.due++;
  }
  return {
    spec: {
      type: "days", title: "Tasks by day — done, due and overdue", unit: "count", todayIndex: back,
      series: [{ key: "done", label: "Completed", tone: "good" }, { key: "due", label: "Due", tone: "accent" }, { key: "overdue", label: "Overdue", tone: "bad" }],
      days: cols,
    },
    earlierOverdue, undated,
  };
}

// ── Dated things ahead: lanes ────────────────────────────────────────────────

export interface DatedRow { key: string; title: string; daysUntil: number | null; kind?: string; reason?: string; href?: string }

const KIND_LANES: Record<string, string> = {
  task: "Tasks", event: "Events", appointment: "Events", bill: "Bills", document: "Documents",
  birthday: "Birthdays & occasions", occasion: "Birthdays & occasions", importantDate: "Birthdays & occasions",
  goal: "Goals", health: "Health", medication: "Health", lifecycle: "Assets", asset: "Assets",
};
const laneOf = (kind?: string) => KIND_LANES[String(kind ?? "")] ?? (kind ? kind.replace(/^./, (c) => c.toUpperCase()).replace(/_/g, " ") : "Other");

/**
 * Dated rows on a day axis from today to `span` days out, one lane per kind;
 * anything past due sits in its own Overdue column (never off the edge), and
 * anything beyond the span is left to the list ("+N later").
 */
export function datedLanes(rows: DatedRow[], title: string, span = 30, laneFor: (r: DatedRow) => string = (r) => laneOf(r.kind)):
  { spec: VisualSpec; later: number; undated: number } {
  const lanes = new Map<string, LanePoint[]>();
  const overdue: LanePoint[] = [];
  let later = 0, undated = 0;
  for (const r of rows || []) {
    if (!r) continue;
    if (r.daysUntil == null) { undated++; continue; }
    const p: LanePoint = { key: r.key, title: r.title, offset: r.daysUntil, ...(r.reason ? { sub: r.reason } : {}), ...(r.href ? { href: r.href } : {}) };
    if (r.daysUntil < 0) { overdue.push(p); continue; }
    if (r.daysUntil > span) { later++; continue; }
    const lane = laneFor(r);
    lanes.set(lane, [...(lanes.get(lane) ?? []), p]);
  }
  const ordered = Array.from(lanes.entries())
    .map(([label, points]) => ({ label, points: points.sort((a, b) => a.offset - b.offset) }))
    .sort((a, b) => a.points[0].offset - b.points[0].offset);
  if (ordered.length === 0 && overdue.length === 0) {
    return { spec: { type: "empty", title, reason: later > 0 ? `Nothing in the next ${span} days — ${later} later.` : "Nothing dated to show." }, later, undated };
  }
  return { spec: { type: "lanes", title, span, lanes: ordered, overdue: overdue.sort((a, b) => a.offset - b.offset) }, later, undated };
}

// ── Habits: a heatmap ────────────────────────────────────────────────────────

/** Four weeks of each habit: done, missed (scheduled, not done), off (not scheduled). */
export function habitGrid(habits: any[], todayISO: string, days = 28): VisualSpec {
  const range = dayRange(addDaysISO(todayISO, -(days - 1)), days);
  const rows = (habits || []).filter(Boolean).map((h: any) => {
    const done = new Set((Array.isArray(h.checkins) ? h.checkins : []).map((c: any) => String(c?.date ?? "").slice(0, 10)));
    let due = 0, hit = 0;
    const cells = range.map((d) => {
      if (d > todayISO) return "future" as const;
      const scheduled = isHabitDueOn(h, d);
      if (done.has(d)) { if (scheduled) { due++; hit++; } return "done" as const; }
      if (!scheduled) return "off" as const;
      if (d === todayISO) return "future" as const; // today is still open
      due++;
      return "missed" as const;
    });
    return { key: `habit:${h.id}`, label: String(h.name || "Habit"), cells, rate: due > 0 ? Math.round((hit / due) * 100) : null, ...(h.id ? { href: routeForEntity("habit", h.id) } : {}) };
  });
  if (rows.length === 0) return { type: "empty", title: "Habits", reason: "No habits yet." };
  return { type: "grid", title: `Last ${days} days`, days: range, rows };
}

// ── Parts and counts ─────────────────────────────────────────────────────────

/** How many of each kind ("3 tasks, 2 tracker logs"). */
export function countsByKind(rows: Array<{ kind?: string }>, title: string): VisualSpec {
  const n = new Map<string, number>();
  for (const r of rows || []) n.set(laneOf(r?.kind), (n.get(laneOf(r?.kind)) ?? 0) + 1);
  const bars = Array.from(n.entries()).sort((a, b) => b[1] - a[1]).map(([label, value]) => ({ key: label, label, value }));
  return bars.length ? { type: "bars", title, unit: "count", bars } : { type: "empty", title, reason: "Nothing to count yet." };
}

// ── A custom card's picture ──────────────────────────────────────────────────

const money = (v: unknown) => Number(v) || 0;

/** Per-day totals over the last `days` days ending today. */
function perDay(items: Array<{ day: string | null; value: number }>, todayISO: string, days: number): DayColumn[] {
  const range = dayRange(addDaysISO(todayISO, -(days - 1)), days);
  const at = new Map(range.map((d, i) => [d, i]));
  const cols = range.map((d) => ({ day: d, label: dayLabel(d, todayISO), values: { v: 0 } }));
  for (const it of items) { const i = it.day ? at.get(it.day) : undefined; if (i != null) cols[i].values.v += it.value; }
  return cols;
}

/**
 * The picture for a card the person built, from the same lists the card read
 * (`data`). One or two specs: the shape that fits the source, and where it
 * helps, its parts.
 */
export function widgetVisuals(w: ExecWidget, data: WidgetData, todayISO: string, timezone?: string): VisualSpec[] {
  const needle = String(w.match ?? "").toLowerCase();
  const has = (hay: unknown[]) => !needle || hay.some((h) => String(h ?? "").toLowerCase().includes(needle));
  switch (w.source) {
    case "expenses": {
      const span = w.days ?? Math.max(1, dayDiff(`${todayISO.slice(0, 7)}-01`, todayISO) + 1);
      const from = addDaysISO(todayISO, -(span - 1));
      const rows = (data.expenses || []).filter((e) => e && !e.deletedAt && String(e.date).slice(0, 10) >= from && String(e.date).slice(0, 10) <= todayISO && has([e.category, e.description, e.vendor]));
      const byCat = new Map<string, number>();
      for (const e of rows) { const c = String(e.category || "other").replace(/_/g, " "); byCat.set(c, (byCat.get(c) ?? 0) + money(e.amount)); }
      return [
        { type: "days", title: "Spent each day", unit: "money", series: [{ key: "v", label: "Spent", tone: "bad" }], days: perDay(rows.map((e) => ({ day: String(e.date).slice(0, 10), value: money(e.amount) })), todayISO, span), todayIndex: span - 1 },
        byCat.size ? { type: "bars", title: "By category", unit: "money", bars: Array.from(byCat.entries()).sort((a, b) => b[1] - a[1]).map(([label, value]) => ({ key: label, label: label.replace(/^./, (c) => c.toUpperCase()), value })) }
          : { type: "empty", title: "By category", reason: "No spending in this period." },
      ];
    }
    case "trackers": {
      const trackers = (data.trackers || []).filter((t) => t && has([t.name, t.category]));
      if (w.metric === "caloriesBurned") {
        const span = w.days ?? 14;
        const items: Array<{ day: string | null; value: number }> = [];
        const byAct = new Map<string, number>();
        for (const t of trackers.filter((x) => isWorkoutTracker(x))) for (const e of t.entries || []) {
          const c = caloriesForStoredEntry(t, e)?.value;
          if (!(typeof c === "number" && c > 0)) continue;
          const day = localDayOf(e?.timestamp ?? null, timezone);
          items.push({ day, value: c });
          if (day && day >= addDaysISO(todayISO, -(span - 1))) byAct.set(String(t.name), (byAct.get(String(t.name)) ?? 0) + c);
        }
        return [
          { type: "days", title: "Calories burned each day", unit: "kcal", series: [{ key: "v", label: "Burned", tone: "good" }], days: perDay(items, todayISO, span), todayIndex: span - 1 },
          byAct.size ? { type: "bars", title: "By activity", unit: "kcal", bars: Array.from(byAct.entries()).sort((a, b) => b[1] - a[1]).map(([label, value]) => ({ key: label, label, value: Math.round(value) })) }
            : { type: "empty", title: "By activity", reason: "No workout calories in this period." },
        ];
      }
      // Each tracker's first number over time: the tracker most recently logged.
      const series = trackers.map((t) => {
        const pts = (Array.isArray(t.entries) ? t.entries : [])
          .map((e: any) => {
            const vals = e?.values && typeof e.values === "object" ? e.values : {};
            const first = Object.entries(vals).find(([, v]) => v !== "" && v !== null && Number.isFinite(Number(v)));
            const day = localDayOf(e?.timestamp ?? null, timezone);
            return first && day ? { day, value: Number(first[1]), field: first[0] } : null;
          })
          .filter(Boolean) as Array<{ day: string; value: number; field: string }>;
        return { t, pts: pts.sort((a, b) => a.day.localeCompare(b.day)) };
      }).filter((s) => s.pts.length > 0).sort((a, b) => b.pts[b.pts.length - 1].day.localeCompare(a.pts[a.pts.length - 1].day));
      if (series.length === 0) return [{ type: "empty", title: "Trackers", reason: "Nothing logged yet." }];
      return series.slice(0, 2).map(({ t, pts }) => {
        const field = pts[pts.length - 1].field;
        const unit = (t.fields || []).find((f: any) => f?.name === field)?.unit || t.unit || "";
        const last = pts.filter((p) => p.field === field).slice(-30);
        return { type: "line" as const, title: String(t.name), unit, points: last.map((p) => ({ day: p.day, label: shortDate(p.day), value: p.value })) };
      });
    }
    case "goals": {
      const bars = (data.goals || []).filter((g) => g && g.status !== "abandoned" && g.status !== "completed" && has([g.title, g.category, g.type]))
        .map((g) => {
          const target = Number(g.target), current = Number(g.current);
          return Number.isFinite(target) && target !== 0 && Number.isFinite(current)
            ? { key: `goal:${g.id}`, label: String(g.title || "Goal"), value: Math.max(0, Math.min(100, Math.round((current / target) * 100))) } : null;
        }).filter(Boolean) as Array<{ key: string; label: string; value: number }>;
      return [bars.length ? { type: "bars", title: "How far along each goal is", unit: "percent", bars } : { type: "empty", title: "Goals", reason: "No goal has a target to measure against." }];
    }
    case "habits":
      return [habitGrid((data.habits || []).filter((h) => h && has([h.name])), todayISO)];
    case "tasks":
      return [taskDays((data.tasks || []).filter((t) => t && has([t.title, t.description])), todayISO, timezone).spec];
    case "journal":
    case "notes": {
      const list = (w.source === "journal" ? data.journal : data.notes) || [];
      const span = w.days ?? 30;
      const items = list.filter((x) => x && has([x.title, x.content])).map((x) => ({ day: localDayOf(x.date || x.updatedAt || x.createdAt || null, timezone), value: 1 }));
      return [{ type: "days", title: w.source === "journal" ? "Entries each day" : "Notes written each day", unit: "count", series: [{ key: "v", label: "Written", tone: "accent" }], days: perDay(items, todayISO, span), todayIndex: span - 1 }];
    }
    case "bills":
    case "events":
    case "agenda": {
      const span = w.days ?? (w.source === "bills" ? 30 : w.source === "events" ? 60 : 7);
      const rows: DatedRow[] = [];
      if (w.source !== "events") for (const b of data.bills || []) {
        if (!b || !isActiveObligation(b) || !has([b.name, b.category])) continue;
        const next = nextBillDate(b, todayISO);
        if (next) rows.push({ key: `bill:${b.id}`, title: String(b.name || "Bill"), daysUntil: dayDiff(todayISO, next), kind: "bill", reason: `$${Math.round(money(b.amount)).toLocaleString("en-US")}` });
      }
      if (w.source !== "bills") for (const e of data.events || []) {
        const day = String(e?.date ?? "").slice(0, 10);
        if (!e || (e.type && e.type !== "event") || !DAY.test(day) || day < todayISO || !has([e.title, e.category, e.location])) continue;
        rows.push({ key: `event:${e.id}:${day}`, title: String(e.title || "Event"), daysUntil: dayDiff(todayISO, day), kind: "event", ...(e.time ? { reason: String(e.time).slice(0, 5) } : {}) });
      }
      if (w.source === "agenda") for (const t of data.tasks || []) {
        if (!t || !has([t.title, t.description])) continue;
        const b = classifyTask(t, todayISO, timezone);
        if (b !== "overdue" && b !== "today" && b !== "upcoming") continue;
        const due = taskDueDay(t)!;
        rows.push({ key: `task:${t.id}`, title: String(t.title || "Task"), daysUntil: dayDiff(todayISO, due), kind: "task" });
      }
      return [datedLanes(rows, `Next ${span} days`, span).spec];
    }
    case "profiles": {
      const types = new Set(w.types ?? []);
      const bars = (data.profiles || [])
        .filter((p) => p && p.type !== "self" && (types.size === 0 || types.has(String(p.type))) && has([p.name, p.type_key ?? p.typeKey]))
        .map((p) => ({ key: `profile:${p.id}`, label: String(p.name || "Untitled"), value: ["vehicle", "property", "asset", "investment", "account"].includes(String(p.type)) ? resolveAssetValue(p) : 0 }))
        .filter((b) => b.value > 0).sort((a, b) => b.value - a.value);
      return [bars.length ? { type: "bars", title: "Value of each", unit: "money", bars } : { type: "empty", title: "Value", reason: "None of these records has a value to compare." }];
    }
  }
  return [{ type: "empty", title: w.title, reason: "Nothing to draw for this card." }];
}
