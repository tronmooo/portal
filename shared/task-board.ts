// The Tasks board (owner's design, 2026-12-01: tabs Today / Due Soon /
// Recurring / Assets / Liabilities / All; a "6 / 8 Today" ring; a side list
// All Tasks / One-Time / Recurring / Asset Tasks / Liability Tasks; one row
// per item — a check, an icon, the title, "Kind • detail", a status badge, a
// repeat mark and a chevron). This module decides, from the records, what
// each row says and which tab and filter it belongs to. It owns no data
// (Rule 1): tasks, habits and profiles come from the lists every screen reads,
// and the day buckets are shared/task-counts' (the dashboard's).

import { parseRecurrence, isRecurring, type RecurrenceRule } from "./recurrence";
import { taskGroupOf, type TaskGroupKind, type TaskGroupProfile } from "./task-groups";
import { isDoneToday } from "./task-counts";
import { habitDayProgress, type HabitProgressShape } from "./habit-progress";
import { occurrenceDateOf, routineSeriesKey, routineDayLabel } from "./routine-completion";

export type BoardTab = "today" | "soon" | "recurring" | "assets" | "liabilities" | "all";
export type BoardKind = "all" | "onetime" | "recurring" | "asset" | "liability";
export type BoardCategory = "onetime" | "recurring" | "asset" | "liability" | "habit";
export type BadgeTone = "done" | "overdue" | "today" | "soon" | "date" | "none";

export const BOARD_TABS: { key: BoardTab; label: string }[] = [
  { key: "today", label: "Today" },
  { key: "soon", label: "Due Soon" },
  { key: "recurring", label: "Recurring" },
  { key: "assets", label: "Assets" },
  { key: "liabilities", label: "Liabilities" },
  { key: "all", label: "All" },
];
export const BOARD_KINDS: { key: BoardKind; label: string }[] = [
  { key: "all", label: "All Tasks" },
  { key: "onetime", label: "One-Time" },
  { key: "recurring", label: "Recurring" },
  { key: "asset", label: "Asset Tasks" },
  { key: "liability", label: "Liability Tasks" },
];
/** "Due Soon" is the next week after today. */
export const DUE_SOON_DAYS = 7;

export interface BoardTask {
  id: string;
  title?: string | null;
  status?: string | null;
  dueDate?: string | null;
  dueTime?: string | null;
  tags?: string[] | null;
  linkedProfiles?: string[] | null;
  completedAt?: string | null;
  updatedAt?: string | null;
  createdAt?: string | null;
}
export interface BoardHabit extends HabitProgressShape {
  id: string;
  name?: string | null;
  targetDays?: number[] | null;
  archivedAt?: string | null;
  linkedProfiles?: string[] | null;
}

export interface BoardItem {
  /** "task:<id>" / "habit:<id>" — unique across sources. */
  key: string;
  source: "task" | "habit";
  id: string;
  title: string;
  category: BoardCategory;
  /** What the task is about (shared/task-groups); "habit" for a habit. */
  group: TaskGroupKind | "habit";
  /** "Asset", "Liability", "Recurring", "One-Time", "Habit". */
  kindLabel: string;
  /** The part after the dot: the item's name, the cadence, a person. */
  detail: string;
  done: boolean;
  repeating: boolean;
  /** The calendar day the row is due (a routine: its scheduled date). */
  dueDate: string | null;
  badge: { tone: BadgeTone; label: string };
  /** The asset / liability / person the task is tied to. */
  linkedProfileId: string | null;
  /** A habit's progress today. */
  habit?: { completed: number; required: number };
}

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const day = (v: unknown) => String(v ?? "").slice(0, 10);

function daysBetween(fromISO: string, toISO: string): number {
  const [a, b] = [fromISO, toISO].map((d) => { const [y, m, dd] = d.split("-").map(Number); return Date.UTC(y, m - 1, dd); });
  return Math.round((b - a) / 86_400_000);
}

export function shortDate(iso: string, todayISO: string): string {
  const [y, m, d] = iso.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  const sameYear = iso.slice(0, 4) === todayISO.slice(0, 4);
  return dt.toLocaleDateString("en-US", { month: "short", day: "numeric", ...(sameYear ? {} : { year: "numeric" }), timeZone: "UTC" });
}

/** "Daily", "Weekly", "Every 2 weeks", "Monthly", "Weekdays", "Yearly". */
export function cadenceLabel(rule: RecurrenceRule): string {
  const n = Math.max(1, Number(rule.interval) || 1);
  switch (rule.unit) {
    case "day": return n === 1 ? "Daily" : `Every ${n} days`;
    case "weekday": return "Weekdays";
    case "week": return n === 1 ? "Weekly" : `Every ${n} weeks`;
    case "month": return n === 1 ? "Monthly" : `Every ${n} months`;
    case "year": return n === 1 ? "Yearly" : `Every ${n} years`;
    default: return "Repeats";
  }
}

const DOW = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
export function habitCadenceLabel(h: BoardHabit): string {
  const target = Math.max(1, Math.floor(Number(h.targetPerDay ?? 1)) || 1);
  const base = h.frequency === "weekly" ? "Weekly"
    : h.frequency === "custom" && Array.isArray(h.targetDays) && h.targetDays.length
      ? h.targetDays.slice().sort((a, b) => a - b).map((d) => DOW[d] ?? "").filter(Boolean).join(", ")
      : "Daily";
  return target > 1 ? `${base} · ${target}× a day` : base;
}

export function taskBadge(t: BoardTask, dueDate: string | null, todayISO: string): BoardItem["badge"] {
  if (t.status === "done") return { tone: "done", label: "Completed" };
  if (!dueDate) return { tone: "none", label: "No date" };
  const n = daysBetween(todayISO, dueDate);
  if (n < 0) return { tone: "overdue", label: n === -1 ? "1 day late" : `${-n} days late` };
  if (n === 0) return { tone: "today", label: "Today" };
  if (n === 1) return { tone: "soon", label: "Tomorrow" };
  if (n < DUE_SOON_DAYS) return { tone: "soon", label: `Due in ${n} days` };
  return { tone: "date", label: shortDate(dueDate, todayISO) };
}

/** One task as a row. `profilesById` names what it is tied to. */
export function taskItem<P extends TaskGroupProfile & { name?: string | null }>(
  t: BoardTask, profilesById: ReadonlyMap<string, P>, todayISO: string,
): BoardItem {
  const tags = Array.isArray(t.tags) ? t.tags.map(String) : [];
  const repeating = isRecurring(tags);
  const rule = repeating ? parseRecurrence(tags) : null;
  const g = taskGroupOf(t, profilesById);
  const linked = g.profileId ? profilesById.get(g.profileId) ?? null : null;
  // A routine's row is due on its scheduled date (a moved date counts for
  // the day it was moved FROM, O2) — the same date its Done counts for.
  const dueDate = repeating ? occurrenceDateOf(t) : (DAY_RE.test(day(t.dueDate)) ? day(t.dueDate) : null);
  const shownDue = DAY_RE.test(day(t.dueDate)) ? day(t.dueDate) : dueDate;
  let category: BoardCategory;
  let kindLabel: string;
  let detail: string;
  if (g.kind === "asset") {
    category = "asset"; kindLabel = "Asset"; detail = String(linked?.name ?? "");
  } else if (g.kind === "liability") {
    category = "liability"; kindLabel = "Liability"; detail = rule ? cadenceLabel(rule) : String(linked?.name ?? "");
  } else if (rule) {
    category = "recurring"; kindLabel = "Recurring"; detail = cadenceLabel(rule);
  } else {
    category = "onetime"; kindLabel = "One-Time"; detail = "";
  }
  return {
    key: `task:${t.id}`,
    source: "task",
    id: t.id,
    title: String(t.title ?? "").trim() || "Untitled task",
    category,
    group: g.kind,
    kindLabel,
    detail,
    done: t.status === "done",
    repeating,
    dueDate: shownDue,
    badge: taskBadge(t, shownDue, todayISO),
    linkedProfileId: g.profileId,
  };
}

/** A habit scheduled today, as a row of Today. Null when it is not due today. */
export function habitItem(h: BoardHabit, todayISO: string): BoardItem | null {
  if (h.archivedAt) return null;
  const p = habitDayProgress(h, todayISO);
  if (!p.isScheduled) return null;
  const done = p.isComplete;
  return {
    key: `habit:${h.id}`,
    source: "habit",
    id: h.id,
    title: String(h.name ?? "").trim() || "Habit",
    category: "habit",
    group: "habit",
    kindLabel: "Habit",
    detail: habitCadenceLabel(h),
    done,
    repeating: true,
    dueDate: todayISO,
    badge: done ? { tone: "done", label: "Completed" }
      : p.required > 1 ? { tone: "today", label: `${p.completed} of ${p.required} today` }
        : { tone: "today", label: "Today" },
    linkedProfileId: null,
    habit: { completed: p.completed, required: p.required },
  };
}

export interface BoardInput<P extends TaskGroupProfile & { name?: string | null }> {
  tasks: readonly BoardTask[];
  habits?: readonly BoardHabit[] | null;
  profilesById: ReadonlyMap<string, P>;
  today: string;
  timezone?: string;
  /** Tasks completed during this visit: they stay on the board, struck
   *  through, in the tab they were ticked in (a tick never makes a row
   *  vanish under the finger — 2026-12-01, "it's still there"). */
  keep?: ReadonlySet<string>;
  /** Show every completed task on All. */
  showAllDone?: boolean;
}

export interface Board {
  items: Record<BoardTab, BoardItem[]>;
  /** Open items per tab — the number on each tab. */
  counts: Record<BoardTab, number>;
  /** The Today ring: done / what is due today (late included). */
  ring: { done: number; total: number };
  /** How many completed tasks All can show. */
  doneTotal: number;
}

function inTab(tab: BoardTab, it: BoardItem, t: BoardTask, today: string, timezone: string | undefined, kept: boolean, showAllDone: boolean): boolean {
  if (tab === "all") return !it.done || kept || showAllDone;
  const doneToday = it.done && isDoneToday(t as any, today, timezone);
  // A completed task stays on Today for the day it was done, and anywhere it
  // was ticked during this visit; otherwise it has left the open lists.
  if (it.done && !kept) return tab === "today" && doneToday;
  const due = it.dueDate;
  switch (tab) {
    // Today is the agenda (owner's design: today's items beside "Due in 3
    // days" and "Dec 4"): late, today, the coming week, and what has no date
    // yet — so a task just added is on the screen it was added from.
    case "today": return doneToday || !due || due <= today || daysBetween(today, due) <= DUE_SOON_DAYS;
    case "soon": return !!due && due > today && daysBetween(today, due) <= DUE_SOON_DAYS;
    case "recurring": return it.repeating;
    case "assets": return it.group === "asset";
    case "liabilities": return it.group === "liability";
  }
}

const TONE_ORDER: Record<BadgeTone, number> = { overdue: 0, today: 1, soon: 2, date: 3, none: 4, done: 5 };
function sortItems(a: BoardItem, b: BoardItem): number {
  if (a.done !== b.done) return a.done ? 1 : -1;
  return TONE_ORDER[a.badge.tone] - TONE_ORDER[b.badge.tone]
    || String(a.dueDate ?? "9999").localeCompare(String(b.dueDate ?? "9999"))
    || (a.source === b.source ? 0 : a.source === "habit" ? 1 : -1)
    || a.title.localeCompare(b.title);
}

/** Every tab's rows, counts and the Today ring, from the records. */
export function buildBoard<P extends TaskGroupProfile & { name?: string | null }>(input: BoardInput<P>): Board {
  const { tasks, habits, profilesById, today, timezone, keep, showAllDone } = input;
  const items = { today: [], soon: [], recurring: [], assets: [], liabilities: [], all: [] } as Record<BoardTab, BoardItem[]>;
  let doneTotal = 0;
  const seriesOf = new Map<string, string>();
  for (const t of tasks) {
    const it = taskItem(t, profilesById, today);
    if (it.repeating) seriesOf.set(it.id, routineSeriesKey(t));
    if (it.done) doneTotal++;
    const kept = !!keep?.has(t.id);
    for (const tab of BOARD_TABS.map((x) => x.key)) {
      if (inTab(tab, it, t, today, timezone, kept, !!showAllDone)) items[tab].push(it);
    }
  }
  for (const h of habits || []) {
    const it = habitItem(h, today);
    if (it) items.today.push(it);
  }
  // One row per repeating task on a tab. Completing a routine's date makes
  // the next date's row at once; shown beside the one just ticked, it read
  // as "my tick did nothing", and its own tick was refused (2026-12-01:
  // "Pet my dog", tapped 22 times in five seconds, every tap refused). Where
  // a tab shows a series' completed row, that row names the next date and
  // the next row waits for its day.
  // A series is settled when its date was done today or ticked this visit;
  // its next open row (not yet due) is what the completed row names.
  const settled = new Set<string>();
  const nextOf = new Map<string, string>();
  for (const t of tasks) {
    const key = seriesOf.get(t.id);
    if (!key) continue;
    const it = taskItem(t, profilesById, today);
    if (it.done && (keep?.has(t.id) || isDoneToday(t as any, today, timezone))) settled.add(key);
    if (!it.done && it.dueDate && it.dueDate > today && (!nextOf.has(key) || it.dueDate < nextOf.get(key)!)) nextOf.set(key, it.dueDate);
  }
  const waits = (i: BoardItem) => {
    const key = seriesOf.get(i.id);
    return i.source === "task" && i.repeating && !i.done && !!key && settled.has(key) && !(i.dueDate && i.dueDate <= today);
  };
  for (const k of Object.keys(items) as BoardTab[]) {
    const doneHere = new Set(items[k].filter((i) => i.source === "task" && i.repeating && i.done).map((i) => seriesOf.get(i.id)));
    // The agenda (Today, Due Soon) never offers a settled routine's next date;
    // a list tab hides it only where the completed row stands in its place.
    items[k] = items[k]
      .filter((i) => !waits(i) || (k !== "today" && k !== "soon" && !doneHere.has(seriesOf.get(i.id))))
      .map((i) => {
        const next = i.source === "task" && i.repeating && i.done && settled.has(seriesOf.get(i.id)!) ? nextOf.get(seriesOf.get(i.id)!) : undefined;
        return next ? { ...i, detail: [i.detail, `next ${routineDayLabel(next, today)}`].filter(Boolean).join(" · ") } : i;
      });
  }
  for (const k of Object.keys(items) as BoardTab[]) items[k].sort(sortItems);
  const counts = Object.fromEntries((Object.keys(items) as BoardTab[]).map((k) => [k, items[k].filter((i) => !i.done).length])) as Record<BoardTab, number>;
  // The ring is TODAY only: what is due today or late, what was done today,
  // and today's habits — not the week the Today list also shows.
  const dueNow = items.today.filter((i) => i.done || (!!i.dueDate && i.dueDate <= today));
  const ring = { done: dueNow.filter((i) => i.done).length, total: dueNow.length };
  return { items, counts, ring, doneTotal };
}

/** The side list's filter over one tab's rows. Habits are on All Tasks only. */
export function filterByKind(items: readonly BoardItem[], kind: BoardKind): BoardItem[] {
  switch (kind) {
    case "all": return items.slice();
    case "onetime": return items.filter((i) => i.source === "task" && !i.repeating);
    case "recurring": return items.filter((i) => i.source === "task" && i.repeating);
    case "asset": return items.filter((i) => i.group === "asset");
    case "liability": return items.filter((i) => i.group === "liability");
  }
}
