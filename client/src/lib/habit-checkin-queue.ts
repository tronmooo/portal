// ─── Habit check-ins: one path for every screen ─────────────────────────────
//
// Owner, 2026-12-01: "When I check off both occurrences of a twice-daily habit
// and then uncheck them, the completion status doesn't update correctly. Make
// sure checking and unchecking habits immediately updates the corresponding
// tracker entries, completion percentages, and dashboard across the entire
// app without creating duplicate entries or leaving stale data."
//
// What went wrong, and what this module holds instead:
//   1. Three screens wrote three optimistic updates (one removed BOTH of the
//      day's check-ins when one was un-checked). The update is now ONE rule,
//      shared/habit-toggle.ts.
//   2. Taps were not ordered. A second tap could reach the server before the
//      first, or name a check-in id the server had never issued (a swallowed
//      404, and the check-in stayed). Here each habit's taps run one after
//      another, and an un-check of a check-in still being saved asks the
//      server for the day's latest (POST /api/habits/:id/uncheck).
//   3. Every write's manifest refetches the habits list in the background.
//      Landing between two quick taps, that answer wiped the second tap off
//      the screen ("2 of 2" → "1 of 2" → "2 of 2"). Until a tap is answered,
//      it is laid back over every fresh habits list (`overlayPending`).
//   4. The popup's completion ring counted "any check-in today" as done. The
//      ring is the server's occurrence rollup (habitsDayRollup) of the same
//      list.
// When the habit's last tap is answered, the server's habit is written into
// every list and the habits domain — trackers, stats, the dashboard, profile
// pages, the calendar — is read again (cache-bus).

import type { QueryClient, QueryKey } from "@tanstack/react-query";
import { apiRequest } from "./queryClient";
import { invalidateDomain } from "./cache-bus";
import { optimisticCheckin, optimisticUncheck, uncheckTarget } from "@shared/habit-toggle";
import { habitsDayRollup } from "@shared/habit-progress";

type Op =
  | { kind: "checkin"; date: string; seq: number }
  | { kind: "uncheck"; date: string; checkinId: string | null; seq: number };

const queues = new Map<string, Promise<unknown>>();
const pendingOps = new Map<string, Op[]>();
const overlaid = new WeakSet<object>();
const subscribed = new WeakSet<QueryClient>();
let seq = 0;

// A habits LIST: ["/api/habits", scope, ...ids]. Not the trends payload.
const isHabitsKey = (key: QueryKey) => Array.isArray(key) && key[0] === "/api/habits" && !key.includes("trends");

function applyOps(habit: any, ops: Op[]): any {
  let h = habit;
  for (const op of ops) {
    h = op.kind === "checkin" ? optimisticCheckin(h, op.date) : optimisticUncheck(h, op.date, op.checkinId);
  }
  return h;
}

/** The habit list with every tap not yet answered laid over it. */
export function overlayPending(list: unknown): unknown {
  if (!Array.isArray(list) || pendingOps.size === 0) return list;
  let changed = false;
  const next = list.map((h: any) => {
    const ops = h && typeof h.id === "string" ? pendingOps.get(h.id) : undefined;
    if (!ops || ops.length === 0) return h;
    const next = applyOps(h, ops);
    if (next !== h) changed = true;
    return next;
  });
  return changed ? next : list;
}

/** The completion ring beside a habits list: the server's own occurrence
 *  rollup over the same habits (getStats), so the ring and the rows agree. */
function syncStatsRing(qc: QueryClient, habitsKey: QueryKey, list: unknown, date: string) {
  if (!Array.isArray(list)) return;
  const statsKey = ["/api/stats", ...(habitsKey as unknown[]).slice(1)];
  const active = list.filter((h: any) => h && !h.archivedAt && (h.frequency === "daily" || h.frequency === "weekly"));
  const rollup = habitsDayRollup(active as any[], date);
  if (rollup.required <= 0) return;
  qc.setQueryData<any>(statsKey, (old: any) => (old && typeof old === "object" ? { ...old, habitCompletionRate: rollup.percent } : old));
}

/** Write a list and remember the object the cache ACTUALLY keeps (structural
 *  sharing may keep another), so the subscription never lays the taps over a
 *  list that already has them — that looped forever in microtasks. */
function store(qc: QueryClient, key: QueryKey, next: unknown) {
  overlaid.add(next as object);
  qc.setQueryData(key, next);
  const kept = qc.getQueryData(key);
  if (kept && typeof kept === "object") overlaid.add(kept as object);
}

function writeLists(qc: QueryClient, date: string, edit: (list: any[]) => any[]) {
  for (const query of qc.getQueryCache().findAll({ queryKey: ["/api/habits"] })) {
    if (!isHabitsKey(query.queryKey)) continue;
    const data = query.state.data;
    if (!Array.isArray(data)) continue;
    const next = edit(data);
    if (next === data) continue;
    store(qc, query.queryKey, next);
    syncStatsRing(qc, query.queryKey, next, date);
  }
}

/** A fresh habits list from anywhere (a refetch, the bootstrap seed) gets
 *  the taps that are still on their way laid back over it. */
function ensureSubscribed(qc: QueryClient, date: string) {
  if (subscribed.has(qc)) return;
  subscribed.add(qc);
  qc.getQueryCache().subscribe((event: any) => {
    if (event?.type !== "updated" || pendingOps.size === 0) return;
    const query = event.query;
    if (!query || !isHabitsKey(query.queryKey)) return;
    const data = query.state.data;
    if (!Array.isArray(data) || overlaid.has(data)) return;
    overlaid.add(data);
    const next = overlayPending(data);
    if (next === data) return;
    // Deferred: the cache is mid-notification.
    queueMicrotask(() => {
      if (query.state.data !== data) return;
      store(qc, query.queryKey, next);
      syncStatsRing(qc, query.queryKey, next, date);
    });
  });
}

export interface HabitTapResult {
  /** The server's answer: the habit as stored, plus `completion` / `progress`. */
  response: any;
}

function enqueue(qc: QueryClient, habitId: string, op: Op, send: () => Promise<any>): Promise<HabitTapResult> {
  ensureSubscribed(qc, op.date);
  void qc.cancelQueries({ queryKey: ["/api/habits"] });
  // 1. On screen now, on every list that shows the habit.
  pendingOps.set(habitId, [...(pendingOps.get(habitId) || []), op]);
  writeLists(qc, op.date, (list) => list.map((h: any) => (h?.id === habitId ? applyOps(h, [op]) : h)));

  // 2. Sent after this habit's earlier taps have been answered.
  const prior = queues.get(habitId) ?? Promise.resolve();
  const run = prior.catch(() => undefined).then(send);
  const tail = run.catch(() => undefined);
  queues.set(habitId, tail);

  const settle = (response: any, failed: boolean) => {
    const rest = (pendingOps.get(habitId) || []).filter((o) => o.seq !== op.seq);
    if (rest.length > 0) pendingOps.set(habitId, rest);
    else pendingOps.delete(habitId);
    if (queues.get(habitId) === tail) queues.delete(habitId);
    if (rest.length > 0) return; // later taps are still on their way
    // 3. The last tap is answered: the server's habit is the truth on screen,
    //    and everything a check-in feeds is read again.
    if (!failed && response && typeof response === "object" && response.id === habitId && Array.isArray(response.checkins)) {
      const { completion: _c, progress: _p, success: _s, removedCheckinId: _r, removedTrackerEntryIds: _t, ...row } = response;
      writeLists(qc, op.date, (list) => list.map((h: any) => (h?.id === habitId ? { ...h, ...row } : h)));
    }
    void invalidateDomain("habits");
    void qc.invalidateQueries({ queryKey: ["/api/calendar/timeline"] });
  };

  return run.then(
    (response) => { settle(response, false); return { response }; },
    (err) => { settle(null, true); throw err; },
  );
}

async function json(res: Response): Promise<any> {
  try { return await res.json(); } catch { return null; }
}

/** Record ONE more occurrence of the habit on `date`. */
export function checkInHabit(qc: QueryClient, habitId: string, date: string): Promise<HabitTapResult> {
  const op: Op = { kind: "checkin", date, seq: ++seq };
  return enqueue(qc, habitId, op, async () => json(await apiRequest("POST", `/api/habits/${habitId}/checkin`, { date })));
}

/**
 * Remove ONE occurrence of the habit on `date`: the check-in named, when the
 * server has confirmed it, else that day's latest.
 */
export function uncheckHabit(qc: QueryClient, habitId: string, date: string, checkinId?: string | null): Promise<HabitTapResult> {
  const named = uncheckTarget(checkinId);
  const op: Op = { kind: "uncheck", date, checkinId: checkinId ?? null, seq: ++seq };
  return enqueue(qc, habitId, op, async () => {
    try {
      return await json(await apiRequest("POST", `/api/habits/${habitId}/uncheck`, named ? { date, checkinId: named } : { date }));
    } catch (e: any) {
      // Already gone (another device, a double tap): the state asked for holds.
      if (String(e?.message || "").startsWith("404")) return null;
      throw e;
    }
  });
}

/** For tests: forget queued state. */
export function __resetHabitQueueForTests(): void {
  queues.clear();
  pendingOps.clear();
  seq = 0;
}
