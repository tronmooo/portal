// The Tasks board (owner's design, 2026-12-01: tabs Today / Due Soon /
// Recurring / Assets / Liabilities / All; a "6 / 8 Today" ring; a side list
// All Tasks / One-Time / Recurring / Asset Tasks / Liability Tasks; one row
// per item — a check, an icon, the title, "Kind • detail", a status badge, a
// repeat mark and a chevron). This module decides, from the records, what
// each row says and which tab and filter it belongs to. It owns no data
// (Rule 1): tasks, habits and profiles come from the lists every screen reads,
// and the day buckets are shared/task-day's `classifyTask` — THE one task
// calculation the dashboard, the header chip, the chat and this page share
// (owner, 2026-12-02). Each occurrence of a repeating task is its own row with
// its own state: today's done date is under Done today, the next date under
// Due Soon with its own date — never one row standing for both.

import { parseRecurrence, isRecurring, type RecurrenceRule } from "./recurrence";
import { taskGroupOf, taskGroupItemKind, type TaskGroupKind, type TaskGroupProfile } from "./task-groups";
import { classifyTask, daysUntilDue, summarizeTaskDay, type TaskDay, type TaskDayBucket } from "./task-day";
import { habitDayProgress, type HabitProgressShape } from "./habit-progress";
import { occurrenceDateOf, routineSeriesKey, routineDayLabel } from "./routine-completion";

export type BoardTab = "today" | "soon" | "recurring" | "assets" | "liabilities" | "all";
export type BoardKind = "all" | "onetime" | "recurring" | "asset" | "liability" | "completed";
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
/** The views the page offers (owner's design, 2026-12-02): four count tiles
 *  over the rows (tapping the open one again shows everything), and one row
 *  of filters by what the task is. */
export const BOARD_TILES: { key: BoardTab; label: string }[] = [
  { key: "today", label: "Today" },
  { key: "soon", label: "Due Soon" },
  { key: "recurring", label: "Recurring" },
  { key: "assets", label: "Asset Tasks" },
];
export const BOARD_FILTERS: { key: BoardKind; label: string }[] = [
  { key: "all", label: "All" },
  { key: "onetime", label: "One-Time" },
  { key: "recurring", label: "Recurring" },
  { key: "asset", label: "Asset" },
  { key: "completed", label: "Completed" },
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
  /** Its category chip: Vehicle, Household, Bills, Personal… (`taskCategory`). */
  taskCategory: string;
  /** For sorting by priority: high 0, medium 1, low 2. */
  priorityRank: number;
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

const HOUSEHOLD_ASSET_TYPES = new Set(["property", "home", "house", "real_estate", "appliance", "furniture"]);
// Chores about the home ("Put out the trash", "Mow the lawn", "Replace home air
// filter"). A category is a LABEL the board derives for its chips — nothing is
// stored — and a task's own `category:<name>` tag always wins over it.
const HOUSEHOLD_WORDS = /\b(trash|garbage|recycling|lawn|mow|yard|garden|weeds?|leaves|gutters?|laundry|dishes|dishwasher|vacuum|clean(?:ing)?|dust(?:ing)?|mop|groceries|air filter|furnace|hvac|smoke detector|plumb(?:er|ing)|fridge|kitchen|bathroom|bedroom|house|home|chores?)\b/i;

/** The category a task's chip names: its own `category:` tag; else what it is
 *  tied to (a vehicle → Vehicle, a home → Household, a bill → Bills); else a
 *  household chore by its words; else Personal. */
export function taskCategory<P extends TaskGroupProfile>(t: BoardTask, profilesById: ReadonlyMap<string, P>): string {
  const tag = (Array.isArray(t.tags) ? t.tags : []).map(String).find((x) => /^category:./i.test(x));
  if (tag) { const v = tag.slice(9).trim(); return v.charAt(0).toUpperCase() + v.slice(1); }
  const g = taskGroupOf(t, profilesById);
  const linked = g.profileId ? profilesById.get(g.profileId) : undefined;
  if (g.kind === "liability") return "Bills";
  if (g.kind === "asset" && linked) {
    const type = String(linked.type || "").toLowerCase();
    if (type === "vehicle") return "Vehicle";
    if (HOUSEHOLD_ASSET_TYPES.has(type)) return "Household";
    return taskGroupItemKind(linked) || "Asset";
  }
  return HOUSEHOLD_WORDS.test(String(t.title || "")) ? "Household" : "Personal";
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
    // "Asset • Vehicle" (owner's design, 2026-12-02): the kind of thing; its
    // name is usually in the title ("Oil change for Honda CR-V").
    category = "asset"; kindLabel = "Asset"; detail = taskGroupItemKind(linked) || String(linked?.name ?? "");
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
    taskCategory: taskCategory(t, profilesById),
    priorityRank: (t as any).priority === "high" ? 0 : (t as any).priority === "low" ? 2 : 1,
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
    taskCategory: "Habit",
    priorityRank: 1,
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
  /** The number on each tile: Today is LEFT today (open, due today); Due Soon
   *  the open occurrences of the next week; the rest their open rows. */
  counts: Record<BoardTab, number>;
  /** "N of M done today" — shared/task-day `progress`. */
  ring: { done: number; total: number };
  /** Open and past due (shared/task-day). */
  overdue: number;
  /** The one task day the board was built from. */
  day: TaskDay<BoardTask>;
  /** Which bucket each task row is in (by task id). */
  bucketOf: ReadonlyMap<string, TaskDayBucket>;
  /** How many completed tasks All can show. */
  doneTotal: number;
  /** Every completed task, newest first — the Completed filter. */
  completed: BoardItem[];
}

function inTab(tab: BoardTab, it: BoardItem, bucket: TaskDayBucket, due: number | null, kept: boolean, showAllDone: boolean): boolean {
  if (tab === "all") return !it.done || kept || showAllDone;
  // A completed occurrence stays on Today for the day it was done, and on any
  // tab where it was ticked during this visit; otherwise it has left the
  // open lists.
  if (it.done) return kept || (tab === "today" && bucket === "doneToday");
  switch (tab) {
    // Today: late, due today, and what has no date yet (so a task just added
    // is on the screen it was added from). Upcoming dates are Due Soon's.
    case "today": return bucket === "overdue" || bucket === "today" || bucket === "undated";
    case "soon": return bucket === "upcoming" && due != null && due <= DUE_SOON_DAYS;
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
  const day = summarizeTaskDay(tasks, today, timezone);
  const bucketOf = new Map<string, TaskDayBucket>();
  // A completed date of a routine names the series' next open date in its
  // detail ("next Thu, Dec 10"); that next date is its own row, in its own
  // bucket, with its own tick.
  const nextOf = new Map<string, string>();
  for (const t of tasks) {
    if (t.status === "done") continue;
    const tags = Array.isArray(t.tags) ? t.tags.map(String) : [];
    const due = day.upcoming.includes(t) ? String(t.dueDate).slice(0, 10) : null;
    if (!due || !isRecurring(tags)) continue;
    const key = routineSeriesKey(t);
    if (!nextOf.has(key) || due < nextOf.get(key)!) nextOf.set(key, due);
  }
  let doneTotal = 0;
  for (const t of tasks) {
    const bucket = classifyTask(t, today, timezone);
    bucketOf.set(t.id, bucket);
    let it = taskItem(t, profilesById, today);
    if (it.done) doneTotal++;
    if (it.done && it.repeating) {
      const next = nextOf.get(routineSeriesKey(t));
      if (next) it = { ...it, detail: [it.detail, `next ${routineDayLabel(next, today)}`].filter(Boolean).join(" · ") };
    }
    const kept = !!keep?.has(t.id);
    const due = daysUntilDue(t, today);
    for (const tab of BOARD_TABS.map((x) => x.key)) {
      if (inTab(tab, it, bucket, due, kept, !!showAllDone)) items[tab].push(it);
    }
  }
  for (const h of habits || []) {
    const it = habitItem(h, today);
    if (it) items.today.push(it);
  }
  for (const k of Object.keys(items) as BoardTab[]) items[k].sort(sortItems);
  const counts = Object.fromEntries((Object.keys(items) as BoardTab[]).map((k) => [k, items[k].filter((i) => !i.done).length])) as Record<BoardTab, number>;
  // The Today tile is what is LEFT today — the dashboard's "Left" (late tasks
  // are counted apart, as Overdue).
  counts.today = day.counts.leftToday;
  const doneAt = (t: BoardTask) => String(t.completedAt || t.updatedAt || "");
  const completed = tasks.filter((t) => t.status === "done")
    .slice().sort((a, b) => doneAt(b).localeCompare(doneAt(a)))
    .map((t) => taskItem(t, profilesById, today));
  return { items, counts, ring: day.progress, overdue: day.counts.overdue, day, bucketOf, doneTotal, completed };
}

/** The side list's filter over one tab's rows. Habits are on All Tasks only. */
export function filterByKind(items: readonly BoardItem[], kind: BoardKind): BoardItem[] {
  switch (kind) {
    case "all": return items.slice();
    case "onetime": return items.filter((i) => i.source === "task" && !i.repeating);
    case "recurring": return items.filter((i) => i.source === "task" && i.repeating);
    case "asset": return items.filter((i) => i.group === "asset");
    case "liability": return items.filter((i) => i.group === "liability");
    case "completed": return items.filter((i) => i.done);
  }
}

export type BoardSort = "due" | "name" | "priority";
export const BOARD_SORTS: { key: BoardSort; label: string }[] = [
  { key: "due", label: "Due date" },
  { key: "name", label: "Name" },
  { key: "priority", label: "Priority" },
];

/** Rows in the order asked for. "due" is the board's own order (open first, late first). */
export function sortBoardItems(items: readonly BoardItem[], by: BoardSort): BoardItem[] {
  if (by === "due") return items.slice();
  const open = (a: BoardItem, b: BoardItem) => (a.done === b.done ? 0 : a.done ? 1 : -1);
  if (by === "name") return items.slice().sort((a, b) => open(a, b) || a.title.localeCompare(b.title));
  return items.slice().sort((a, b) => open(a, b) || a.priorityRank - b.priorityRank
    || String(a.dueDate ?? "9999").localeCompare(String(b.dueDate ?? "9999")));
}

/** The categories present in these rows, most used first (the chips). */
export function boardCategories(items: readonly BoardItem[]): string[] {
  const n = new Map<string, number>();
  for (const i of items) n.set(i.taskCategory, (n.get(i.taskCategory) ?? 0) + 1);
  return Array.from(n.entries()).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([k]) => k);
}

/** Rows whose title, kind or category hold every word typed ("find a task"). */
export function findInBoard(items: readonly BoardItem[], query: string): BoardItem[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return items.slice();
  return items.filter((i) => {
    const hay = `${i.title} ${i.kindLabel} ${i.detail} ${i.taskCategory}`.toLowerCase();
    return words.every((w) => hay.includes(w));
  });
}

/**
 * The tab a just-added task is shown on. The board opens on Today, which by
 * the task-day rule holds only what is overdue, due today, undated or done
 * today; a task added for Saturday is not on it. Saved and not on screen reads
 * as not saved (Rule 4), so the board moves to the first tab that lists the
 * task: the one that is open when it is there, else Due Soon, else All. An id
 * the board does not hold changes nothing.
 */
export function tabShowingItem(items: Record<BoardTab, readonly { id: string }[]>, id: string, current: BoardTab): BoardTab {
  const has = (tab: BoardTab) => (items[tab] || []).some((i) => i.id === id);
  if (has(current)) return current;
  if (has("soon")) return "soon";
  return has("all") ? "all" : current;
}
