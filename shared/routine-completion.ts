// Routines: what completing a repeating task means, in one place.
//
// Owner, 2026-12-01 ("I literally pressed it and it's still there"): a
// repeating task is ONE routine, not a row. Completing it marks ONE date done
// (the nearest open one) and the routine moves to its next date. On
// production one tap on "Mow the lawn" completed Dec 1; the next week's row
// took its place in the same spot within a second, looked untouched, and the
// two taps that followed completed Dec 8 and Dec 15 — weeks that had not
// happened yet.
//
// So:
//   - The Tasks page lists repeating tasks apart from one-time tasks
//     (`splitRoutines`), each as a routine with "Done for <date>", its next
//     date and when it was last done (`routineFacts`).
//   - A completion reports the date it counted for and the next one
//     (`routineCompletionSummary`), on the page and in chat.
//   - A completion of an occurrence that a completion created moments ago
//     and that is not due yet is refused (`checkRoutineCompletion`): one tap,
//     one date. The storage layer enforces it, so every door (the page, a
//     swipe, chat, MCP) holds it.

import {
  isRecurring,
  nextRecurringTaskSpawn,
  parseRecurrence,
  scheduledDateOf,
} from "./recurrence";

/** How long after a completion created the next occurrence a second completion of it is taken as the same tap. */
export const ROUTINE_REPEAT_GUARD_MS = 20_000;

export const ROUTINE_JUST_COMPLETED = "ROUTINE_JUST_COMPLETED";

export interface RoutineRow {
  id?: string;
  title?: string | null;
  status?: string | null;
  dueDate?: string | null;
  tags?: string[] | null;
  linkedProfiles?: string[] | null;
  createdAt?: string | null;
}

const day = (v: unknown) => String(v ?? "").slice(0, 10);
const isDay = (v: string) => /^\d{4}-\d{2}-\d{2}$/.test(v);

/** Is this a repeating task (a routine)? */
export function isRoutine(task: RoutineRow): boolean {
  return isRecurring(Array.isArray(task.tags) ? task.tags.map(String) : []);
}

/** The calendar day ONE completion of this row counts for: its scheduled date. */
export function occurrenceDateOf(task: RoutineRow): string | null {
  const rule = parseRecurrence(Array.isArray(task.tags) ? task.tags.map(String) : []);
  const d = day(scheduledDateOf(task.dueDate, rule));
  return isDay(d) ? d : null;
}

/** Same routine = same title and same owners (a completion's next row copies both). */
export function routineSeriesKey(task: RoutineRow): string {
  const owners = (Array.isArray(task.linkedProfiles) ? task.linkedProfiles.map(String) : []).sort().join(",");
  return `${String(task.title || "").trim().toLowerCase()}|${owners}`;
}

/** One-time tasks and routines, in the order given. */
export function splitRoutines<T extends RoutineRow>(tasks: T[]): { oneTime: T[]; routines: T[] } {
  const oneTime: T[] = [];
  const routines: T[] = [];
  for (const t of tasks) (isRoutine(t) ? routines : oneTime).push(t);
  return { oneTime, routines };
}

export interface RoutineFacts {
  /** The date "Done" counts for (the open row's scheduled date), or null for an undated routine. */
  nextDate: string | null;
  /** "overdue" | "today" | "upcoming" | "undated" against today. */
  when: "overdue" | "today" | "upcoming" | "undated";
  /** The latest date of this routine that was completed, from its done rows. */
  lastDone: string | null;
  /** How many dates of this routine were completed (done rows). */
  timesDone: number;
}

/**
 * What a routine's card says, from its open row and the account's completed
 * rows (Rule 5: derived, nothing stored). `done` may hold every completed
 * task; only this routine's are counted.
 */
export function routineFacts(open: RoutineRow, done: RoutineRow[], today: string): RoutineFacts {
  const nextDate = occurrenceDateOf(open);
  const key = routineSeriesKey(open);
  let lastDone: string | null = null;
  let timesDone = 0;
  for (const r of done) {
    if (r.status !== "done" || !isRoutine(r) || routineSeriesKey(r) !== key) continue;
    timesDone++;
    const d = occurrenceDateOf(r);
    if (d && (!lastDone || d > lastDone)) lastDone = d;
  }
  const when: RoutineFacts["when"] = !nextDate ? "undated" : nextDate < today ? "overdue" : nextDate === today ? "today" : "upcoming";
  return { nextDate, when, lastDone, timesDone };
}

/** The date one completion counts for, and the date the routine moves to. */
export interface RoutineCompletionSummary {
  completedFor: string | null;
  nextDate: string | null;
  /** True when the routine has reached its end (`runtil:` / `rcount:`). */
  ended: boolean;
}

/** What completing `task` (still open) does to its routine. Null for a one-time task. */
export function routineCompletionSummary(task: RoutineRow, today: string): RoutineCompletionSummary | null {
  if (!isRoutine(task)) return null;
  const completedFor = occurrenceDateOf(task);
  const next = nextRecurringTaskSpawn({ dueDate: task.dueDate ?? null, tags: task.tags ?? [] }, today);
  return { completedFor, nextDate: next ? next.dueDate : null, ended: !next };
}

/** "Tue, Dec 8" (a calendar day, no time zone shift). */
export function routineDayLabel(date: string | null | undefined, today?: string): string {
  const d = day(date);
  if (!isDay(d)) return "";
  if (today && d === today) return "today";
  const [y, m, dd] = d.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, dd));
  const sameYear = !today || today.slice(0, 4) === d.slice(0, 4);
  return dt.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", ...(sameYear ? {} : { year: "numeric" }), timeZone: "UTC" });
}

/** The sentence every door confirms a routine completion with. */
export function routineCompletionMessage(title: string, s: RoutineCompletionSummary, today: string): string {
  const name = String(title || "").trim() || "Task";
  const forPart = s.completedFor ? ` for ${routineDayLabel(s.completedFor, today)}` : "";
  if (s.ended || !s.nextDate) return `${name}: done${forPart}. That was the last one in this routine.`;
  return `${name}: done${forPart}. Next: ${routineDayLabel(s.nextDate, today)}.`;
}

export type RoutineCompletionCheck =
  | { ok: true }
  | { ok: false; code: typeof ROUTINE_JUST_COMPLETED; message: string };

/**
 * May this open row be completed now? Refused only when it is the occurrence
 * a completion created moments ago (`rdone:` ≥ 1, created within
 * ROUTINE_REPEAT_GUARD_MS) and its date has not come yet: that is a second
 * tap landing on next week, not the person doing next week's chore. A row
 * that is due, a routine the person just created, and a one-time task are
 * never refused.
 */
export function checkRoutineCompletion(task: RoutineRow, today: string, nowMs: number = Date.now()): RoutineCompletionCheck {
  if (!isRoutine(task) || task.status === "done") return { ok: true };
  const rule = parseRecurrence((task.tags || []).map(String));
  if (!(rule.done >= 1)) return { ok: true };
  const created = Date.parse(String(task.createdAt || ""));
  if (!Number.isFinite(created) || nowMs - created > ROUTINE_REPEAT_GUARD_MS || nowMs < created - 5_000) return { ok: true };
  const date = occurrenceDateOf(task);
  if (!date || date <= today) return { ok: true };
  const name = String(task.title || "").trim() || "This task";
  return {
    ok: false,
    code: ROUTINE_JUST_COMPLETED,
    message: `${name} was just marked done. The next one is ${routineDayLabel(date, today)}; it was not marked done.`,
  };
}

/** The error the storage layer throws for a refused completion (409, with its code). */
export class RoutineJustCompletedError extends Error {
  statusCode = 409;
  code = ROUTINE_JUST_COMPLETED;
  constructor(message: string) {
    super(message);
    this.name = "RoutineJustCompletedError";
  }
}

/**
 * Every row of the routine `task` belongs to — its done dates and its next one
 * — so "delete" removes the routine, not one date of it (owner, 2026-12-02:
 * "delete reoccurring task … so it's totally removed"). A one-time task is
 * only itself.
 */
export function routineSeriesIds<T extends RoutineRow & { id: string }>(task: T, all: readonly T[]): string[] {
  if (!isRoutine(task)) return [task.id];
  const key = routineSeriesKey(task);
  const ids = all.filter((t) => t.id !== task.id && isRoutine(t) && routineSeriesKey(t) === key).map((t) => t.id);
  return [task.id, ...ids];
}

/**
 * Repeating tasks that are finished with nothing open: every live row of the
 * routine is done, so nothing would ever bring it back (owner, 2026-12-02:
 * "make sure the reoccurring tasks get reset and open up when it needs to open
 * up"). Completing a date makes the next row at once, but a completion that
 * failed to make it — or one recorded before that step existed — left the
 * routine "done" forever. For each such routine this answers its LATEST done
 * row; the storage layer makes that row's next occurrence (the same step a
 * completion takes, idempotent by id). Left alone:
 *   - a paused routine, and one whose series has ended (`runtil:`, `rcount:`
 *     used up — the step itself answers nothing);
 *   - a routine whose open row the person DELETED (a deleted row dated after
 *     the last done one): taking it off the list was their choice.
 */
export function routinesToReopen<T extends RoutineRow & { id: string; completedAt?: string | null; updatedAt?: string | null }>(
  live: readonly T[],
  deleted: readonly T[] = [],
  today?: string,
): T[] {
  const groups = new Map<string, T[]>();
  for (const t of live) {
    if (!isRoutine(t)) continue;
    const k = routineSeriesKey(t);
    const g = groups.get(k);
    if (g) g.push(t); else groups.set(k, [t]);
  }
  const order = (t: T) => `${occurrenceDateOf(t) ?? ""}|${String(t.completedAt || t.updatedAt || "")}`;
  const out: T[] = [];
  for (const [key, rows] of Array.from(groups.entries())) {
    if (rows.some((t) => t.status !== "done")) continue;
    const last = rows.slice().sort((a, b) => order(b).localeCompare(order(a)))[0];
    const tags = Array.isArray(last.tags) ? last.tags.map(String) : [];
    if (tags.includes("rpaused")) continue;
    if (!nextRecurringTaskSpawn({ dueDate: last.dueDate ?? null, tags }, today)) continue;
    const lastDay = occurrenceDateOf(last) ?? "";
    const removedLater = deleted.some((d) => isRoutine(d) && routineSeriesKey(d) === key
      && (occurrenceDateOf(d) ?? "") > lastDay);
    if (removedLater) continue;
    out.push(last);
  }
  return out;
}
