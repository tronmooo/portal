// The Tasks board — the owner's design (2026-12-01): tabs across the top
// (Today / Due Soon / Recurring / Assets / Liabilities / All, each with its
// open count), the "done / total Today" ring and the side list (All Tasks /
// One-Time / Recurring / Asset Tasks / Liability Tasks) at the left, and one
// row per item: a check, an icon, the title, "Kind • detail", a status badge,
// a repeat mark and a chevron that opens it. The rows are a SHEET (owner,
// 2026-12-02: "make it Excel list view … allow me to delete stuff and make it
// mobile"): a header row, one thin line per task with gridlines, and a delete
// button on every line (two taps, Rule 8; a repeating task is deleted whole —
// lib/delete-task). Habits are not tasks and are not on this page (same day:
// "tasks are not habits").
//
// What a row says and where it belongs is shared/task-board (no figure is
// computed here — Rule 1). Writes are the app's own: a task's check is the
// task PATCH (a repeating task's tick counts for ONE date, and the server
// refuses a second tick landing on next week — shared/routine-completion). A ticked row stays where it was, struck
// through and "Completed", for the rest of the visit: a tick never makes a
// row disappear under the finger.

import { useMemo, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import {
  Car, Check, ChevronRight, CreditCard, Home, Landmark, ListChecks, ListTodo, Package,
  Repeat, CalendarDays, Trash2, type LucideIcon,
} from "lucide-react";
import type { Task, Profile } from "@shared/schema";
import {
  BOARD_KINDS, BOARD_TABS, buildBoard, filterByKind,
  type BoardItem, type BoardKind, type BoardTab, type BadgeTone,
} from "@shared/task-board";
import { humanSummary, parseRecurrence, scheduledDateOf } from "@shared/recurrence";
import { routineCompletionMessage, routineCompletionSummary } from "@shared/routine-completion";
import { formatClockTime } from "@shared/timezone";
import { taskGroupOf } from "@shared/task-groups";
import { ToastAction } from "@/components/ui/toast";
import { apiRequest, queryClient, BROWSER_TIMEZONE } from "@/lib/queryClient";
import { invalidateDomain } from "@/lib/cache-bus";
import { deleteTaskEverywhere } from "@/lib/delete-task";
import { useConfirmArm } from "@/hooks/useConfirmArm";
import { hashNavigate } from "@/lib/hashNavigate";
import { formatApiError } from "@/lib/formatError";
import { useToast } from "@/hooks/use-toast";
import { useOnline } from "@/components/PendingWritesGuard";

const CATEGORY_HS: Record<BoardItem["category"], string> = {
  onetime: "262 70%",
  recurring: "28 90%",
  asset: "213 85%",
  liability: "275 70%",
  habit: "195 85%",
};
const BADGE_STYLE: Record<BadgeTone, string> = {
  done: "155 60%",
  overdue: "0 72%",
  today: "0 72%",
  soon: "38 92%",
  date: "213 85%",
  none: "220 10%",
};
const ASSET_ICONS: Record<string, LucideIcon> = { vehicle: Car, property: Home, home: Home, account: Landmark, investment: Landmark };
const KIND_ICONS: Record<BoardKind, LucideIcon> = { all: ListChecks, onetime: ListTodo, recurring: Repeat, asset: Car, liability: CreditCard };

export function TaskBoard({
  tasks,
  profilesById,
  today,
  onEdit,
  initialTab = "today",
  scopeHidden = null,
}: {
  /** The tasks in view (the profile scope already applied). */
  tasks: Task[];
  profilesById: ReadonlyMap<string, Profile>;
  today: string;
  onEdit: (task: Task) => void;
  initialTab?: BoardTab;
  /** The profile scope hides this many tasks (Rule 4: an empty list says so). */
  scopeHidden?: { count: number; label: string; onClear: () => void } | null;
}) {
  const { toast } = useToast();
  const [tab, setTab] = useState<BoardTab>(initialTab);
  const [kind, setKind] = useState<BoardKind>("all");
  const [keep, setKeep] = useState<Set<string>>(() => new Set());
  const [showAllDone, setShowAllDone] = useState(initialTab === "all");

  // Each row is ticked on its own: a save on its way for one row never makes
  // another row's tap do nothing (owner, 2026-12-01: "responsive to the touch
  // every time"). Until its save is answered, the status a tap asked for is
  // laid over every fresh task list, so a refetch started by another row's
  // tick cannot flick this row back for a moment.
  const [pending, setPending] = useState<Map<string, Task["status"]>>(() => new Map());
  const setRowPending = (id: string, status: Task["status"] | null) => setPending((cur) => {
    if (status === null ? !cur.has(id) : cur.get(id) === status) return cur;
    const next = new Map(cur);
    if (status === null) next.delete(id); else next.set(id, status);
    return next;
  });
  const shownTasks = useMemo(() => pending.size === 0 ? tasks
    : tasks.map((t) => {
      const want = pending.get(t.id);
      return want && t.status !== want ? { ...t, status: want, completedAt: want === "done" ? ((t as any).completedAt ?? new Date().toISOString()) : null } as Task : t;
    }), [tasks, pending]);

  const board = useMemo(
    () => buildBoard({ tasks: shownTasks, profilesById, today, timezone: BROWSER_TIMEZONE, keep, showAllDone }),
    [shownTasks, profilesById, today, keep, showAllDone],
  );
  const rows = useMemo(() => filterByKind(board.items[tab], kind), [board, tab, kind]);
  const taskById = useMemo(() => new Map(tasks.map((t) => [t.id, t])), [tasks]);
  const arm = useConfirmArm();
  const [deleting, setDeleting] = useState<Set<string>>(() => new Set());
  const removeTask = (t: Task) => {
    setDeleting((d) => new Set(d).add(t.id));
    void deleteTaskEverywhere(t, {
      onError: (err) => toast({ title: `Couldn't delete "${t.title}"`, description: formatApiError(err), variant: "destructive" }),
      onRestoreError: (err) => toast({ title: `Couldn't restore "${t.title}"`, description: formatApiError(err), variant: "destructive" }),
    }).finally(() => setDeleting((d) => { const n = new Set(d); n.delete(t.id); return n; }));
  };

  const toggleTask = useMutation<unknown, Error, Task, { prev: [readonly unknown[], unknown][]; completing: boolean }>({
    mutationFn: async (task) => {
      if (/^te?mp-/.test(String(task.id))) throw new Error("STILL_SAVING");
      await apiRequest("PATCH", `/api/tasks/${task.id}`, { status: task.status === "done" ? "todo" : "done" });
    },
    onMutate: async (task) => {
      const completing = task.status !== "done";
      await queryClient.cancelQueries({ queryKey: ["/api/tasks"] });
      const prev = queryClient.getQueriesData({ queryKey: ["/api/tasks"] });
      const now = new Date().toISOString();
      queryClient.setQueriesData<Task[]>({ queryKey: ["/api/tasks"] }, (old) =>
        Array.isArray(old) ? old.map((t) => t.id === task.id ? { ...t, status: completing ? "done" : "todo", completedAt: completing ? now : null, updatedAt: now } as Task : t) : old);
      setKeep((k) => new Set(k).add(task.id));
      setRowPending(task.id, completing ? "done" : "todo");
      return { prev, completing };
    },
    onSuccess: (_d, task, ctx) => {
      const summary = ctx?.completing ? routineCompletionSummary(task, today) : null;
      const title = summary ? routineCompletionMessage(task.title, summary, today)
        : ctx?.completing ? `"${task.title}" completed` : `"${task.title}" reopened`;
      // Ticking a bill's reminder closes the reminder, not the bill: the
      // payment is its own record (A1 — no screen records one by itself), so
      // the confirmation offers the way to it.
      const g = taskGroupOf(task, profilesById);
      const bill = ctx?.completing && g.kind === "liability" && g.profileId ? profilesById.get(g.profileId) : undefined;
      toast(bill ? {
        title,
        description: `If you paid ${bill.name}, record the payment so its history stays right.`,
        action: (
          <ToastAction altText={`Open ${bill.name}`} onClick={() => hashNavigate(`/profiles/${bill.id}`)} data-testid="toast-open-linked">
            Open {bill.name}
          </ToastAction>
        ),
      } : { title });
      invalidateDomain("tasks");
    },
    onError: (err, task, ctx) => {
      // Put back THIS row only: another row ticked meanwhile keeps its tick.
      const before = new Map<unknown, Task>();
      for (const [, data] of ctx?.prev ?? []) {
        if (Array.isArray(data)) for (const t of data as Task[]) if (t.id === task.id) before.set(t.id, t);
      }
      const old = before.get(task.id);
      if (old) queryClient.setQueriesData<Task[]>({ queryKey: ["/api/tasks"] }, (list) =>
        Array.isArray(list) ? list.map((t) => t.id === task.id ? old : t) : list);
      invalidateDomain("tasks");
      if (err.message === "STILL_SAVING") {
        toast({ title: "Still saving…", description: "This task is a moment from being created — try again in a second." });
      } else if (/^409:.*just marked done/i.test(err.message)) {
        toast({ title: err.message.replace(/^409:\s*/, "") });
      } else {
        toast({ title: `Couldn't update "${task.title}"`, description: formatApiError(err), variant: "destructive" });
      }
    },
    onSettled: (_d, _e, task) => setRowPending(task.id, null),
  });

  const pressCheck = (it: BoardItem) => {
    const t = taskById.get(it.id);
    if (!t || pending.has(t.id)) return;
    // The tick shows on the tap itself, before the save is even sent.
    setRowPending(t.id, t.status === "done" ? "todo" : "done");
    setKeep((k) => k.has(t.id) ? k : new Set(k).add(t.id));
    toggleTask.mutate(t);
  };
  const open = (it: BoardItem) => {
    const t = taskById.get(it.id);
    if (t) onEdit(t);
  };

  const ringPct = board.ring.total ? board.ring.done / board.ring.total : 0;
  const R = 44;
  const C = 2 * Math.PI * R;

  return (
    <div className="space-y-3 min-w-0" data-testid="tasks-board">
      {/* Tabs — what is due, by when or by what it is about. */}
      <div className="flex gap-1.5 overflow-x-auto pb-1 -mx-1 px-1" data-swipe-ignore role="tablist" aria-label="Task views" data-testid="tasks-tabs">
        {BOARD_TABS.map(({ key, label }) => {
          const on = tab === key;
          return (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={on}
              onClick={() => setTab(key)}
              className={`shrink-0 inline-flex items-center gap-2 rounded-xl px-3.5 py-2 text-sm font-medium transition-colors ${on ? "bg-primary text-primary-foreground shadow-sm" : "text-muted-foreground hover:text-foreground hover:bg-foreground/5"}`}
              data-testid={`tasks-tab-${key}`}
            >
              {label}
              {key !== "all" && (
                <span className={`min-w-[1.4rem] rounded-full px-1.5 py-0.5 text-xs tabular-nums ${on ? "bg-white/25" : "bg-foreground/10"}`} data-testid={`tasks-tab-count-${key}`}>
                  {board.counts[key]}
                </span>
              )}
            </button>
          );
        })}
      </div>

      <div className="grid grid-cols-[minmax(0,1fr)] gap-3 md:grid-cols-[220px_minmax(0,1fr)]">
        {/* Left: the Today ring and what kind of task to show. */}
        <aside className="bubble p-3 min-w-0 flex md:flex-col items-center md:items-stretch gap-3" style={{ borderRadius: "1rem" }}>
          <div className="relative shrink-0 mx-auto h-20 w-20 md:h-36 md:w-36" data-testid="tasks-ring" aria-label={`${board.ring.done} of ${board.ring.total} done today`}>
            <svg viewBox="0 0 100 100" className="h-full w-full -rotate-90" aria-hidden="true">
              <circle cx="50" cy="50" r={R} fill="none" stroke="hsl(var(--foreground) / 0.12)" strokeWidth="8" />
              <circle cx="50" cy="50" r={R} fill="none" stroke="hsl(155 65% 50%)" strokeWidth="8" strokeLinecap="round"
                strokeDasharray={`${C * ringPct} ${C}`} />
            </svg>
            <div className="absolute inset-0 flex flex-col items-center justify-center">
              <span className="text-base md:text-2xl font-bold tabular-nums" data-testid="tasks-ring-value">{board.ring.done} / {board.ring.total}</span>
              <span className="text-[11px] md:text-xs text-muted-foreground">Today</span>
            </div>
          </div>
          <nav className="flex-1 min-w-0 flex md:flex-col gap-1 overflow-x-auto" data-swipe-ignore aria-label="Task types">
            {BOARD_KINDS.map(({ key, label }) => {
              const Icon = KIND_ICONS[key];
              const on = kind === key;
              return (
                <button
                  key={key}
                  type="button"
                  aria-pressed={on}
                  onClick={() => setKind(key)}
                  className={`shrink-0 flex items-center gap-2.5 rounded-lg px-3 py-2 text-sm text-left ${on ? "bg-primary/20 text-foreground font-medium" : "text-muted-foreground hover:text-foreground hover:bg-foreground/5"}`}
                  data-testid={`tasks-kind-${key}`}
                >
                  <Icon className="h-4 w-4 shrink-0" aria-hidden="true" />
                  <span className="whitespace-nowrap">{label}</span>
                </button>
              );
            })}
          </nav>
        </aside>

        {/* Right: the rows. */}
        <div className="space-y-2 min-w-0" data-testid="tasks-board-rows">
          {rows.length === 0 ? (
            <div className="bubble px-4 py-8 text-center text-sm text-muted-foreground" style={{ borderRadius: "1rem" }} data-testid="tasks-board-empty">
              {EMPTY_LINES[tab]}
              {kind !== "all" && <> · showing {BOARD_KINDS.find((k) => k.key === kind)?.label} only — <button type="button" className="underline" onClick={() => setKind("all")}>show all</button></>}
              {scopeHidden && scopeHidden.count > 0 && (
                <span className="block mt-1" data-testid="tasks-board-scope">
                  {scopeHidden.count} {scopeHidden.count === 1 ? "task is" : "tasks are"} hidden by the {scopeHidden.label} filter, not deleted —{" "}
                  <button type="button" className="underline" onClick={scopeHidden.onClear}>Show everyone</button>
                </span>
              )}
            </div>
          ) : (
            // The sheet: a header row, then one line per task with gridlines.
            <div className="bubble overflow-hidden min-w-0" style={{ borderRadius: "0.9rem" }} role="table" aria-label="Tasks" data-testid="tasks-sheet">
              <div role="row" className={`${SHEET_COLS} items-center bg-foreground/[0.06] micro-label`}>
                <span role="columnheader" className="sr-only">Done</span>
                <span role="columnheader" className="px-2 py-2">Task</span>
                <span role="columnheader" className="hidden sm:block px-2 py-2 border-l border-border/60">Type</span>
                <span role="columnheader" className="hidden sm:block px-2 py-2 border-l border-border/60">Due</span>
                <span role="columnheader" className="sr-only">Delete</span>
              </div>
              {rows.map((it, i) => {
                const t = taskById.get(it.id);
                return (
                  <BoardRow
                    key={it.key}
                    item={it}
                    task={t}
                    striped={i % 2 === 1}
                    profilesById={profilesById}
                    busy={pending.has(it.id)}
                    deleting={deleting.has(it.id)}
                    armed={arm.isArmed(`del:${it.id}`)}
                    onCheck={() => pressCheck(it)}
                    onOpen={() => open(it)}
                    onDelete={() => { if (t) arm.confirm(`del:${it.id}`, () => removeTask(t)); }}
                  />
                );
              })}
            </div>
          )}
          {tab === "all" && board.doneTotal > 0 && (
            <button type="button" className="px-2 py-1 text-xs font-medium text-muted-foreground hover:text-foreground"
              onClick={() => setShowAllDone((v) => !v)} data-testid="tasks-show-done">
              {showAllDone ? "Hide completed" : `Show ${board.doneTotal} completed`}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

const EMPTY_LINES: Record<BoardTab, string> = {
  today: "Nothing due today.",
  soon: "Nothing due in the next week.",
  recurring: "No repeating tasks.",
  assets: "No tasks tied to your assets.",
  liabilities: "No tasks tied to your liabilities.",
  all: "No open tasks.",
};

/** ✓ | Task | Type | Due | Delete — Type and Due fold under the title on a phone. */
const SHEET_COLS = "grid grid-cols-[2.75rem_minmax(0,1fr)_2.75rem] sm:grid-cols-[2.75rem_minmax(0,1fr)_minmax(0,11rem)_8.5rem_2.75rem]";

function BoardRow({ item, task, striped, profilesById, busy, deleting, armed, onCheck, onOpen, onDelete }: {
  item: BoardItem;
  task?: Task;
  striped: boolean;
  profilesById: ReadonlyMap<string, Profile>;
  busy: boolean;
  deleting: boolean;
  armed: boolean;
  onCheck: () => void;
  onOpen: () => void;
  onDelete: () => void;
}) {
  const hs = CATEGORY_HS[item.category];
  const linked = item.linkedProfileId ? profilesById.get(item.linkedProfileId) : undefined;
  const Icon: LucideIcon = item.category === "asset" ? (ASSET_ICONS[String(linked?.type ?? "")] ?? Package)
    : item.category === "liability" ? CreditCard
      : item.category === "recurring" ? Repeat
        : CalendarDays;
  const badgeHs = BADGE_STYLE[item.badge.tone];
  const repeatTitle = task && item.repeating
    ? (() => { const rule = parseRecurrence(task.tags || []); return humanSummary(rule, scheduledDateOf(task.dueDate, rule) || undefined); })()
    : item.repeating ? item.detail : "";
  const optimistic = !!(task as any)?._optimistic;
  const online = useOnline();
  const badge = (testId: string) => (
    <span
      className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] font-semibold whitespace-nowrap"
      style={{ color: `hsl(${badgeHs} 62%)`, background: `hsl(${badgeHs} 55% / 0.14)` }}
      data-testid={testId}
    >
      {item.done && <Check className="h-3 w-3" strokeWidth={3} />}
      {item.badge.label}
      {/* A timed task keeps its hour ("Friday at 10am" stored 10:00). */}
      {!item.done && item.dueDate && formatClockTime(task?.dueTime) && (
        <span data-testid={testId.includes("-badge-m-") ? undefined : `text-task-due-time-${item.id}`}>· {formatClockTime(task?.dueTime)}</span>
      )}
    </span>
  );
  const kindText = `${item.kindLabel}${item.detail ? ` • ${item.detail}` : ""}`;
  return (
    <div
      role="row"
      className={`${SHEET_COLS} items-stretch border-t border-border/60 text-sm ${striped ? "bg-foreground/[0.025]" : ""} ${deleting ? "opacity-50" : ""}`}
      data-testid={`card-task-${item.id}`}
      data-record-id={item.id}
      data-tone={item.badge.tone}
      data-done={item.done ? "true" : undefined}
    >
      <span role="cell" className="flex items-center justify-center">
        <button
          type="button"
          role="checkbox"
          aria-checked={item.done}
          aria-label={item.done ? `Mark "${item.title}" not done` : `Mark "${item.title}" done`}
          onClick={onCheck}
          aria-busy={busy || undefined}
          className="h-11 w-11 flex items-center justify-center touch-manipulation select-none [-webkit-tap-highlight-color:transparent]"
          data-testid={`checkbox-task-${item.id}`}
        >
          <span className={`h-5 w-5 rounded border-2 flex items-center justify-center transition-colors ${item.done ? "bg-primary border-primary text-primary-foreground" : "border-muted-foreground/50 hover:border-primary"} ${busy ? "opacity-70" : ""}`}>
            {item.done && <Check className="h-3.5 w-3.5" strokeWidth={3} />}
          </span>
        </button>
      </span>
      <span role="cell" className="min-w-0 flex items-center gap-1 border-l border-border/60 pl-2 pr-1 py-1.5">
        <span
          className="flex-1 min-w-0 cursor-pointer"
          role="button"
          tabIndex={0}
          onClick={onOpen}
          onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onOpen(); } }}
          aria-label={`Open ${item.title}`}
          data-testid={`task-edit-trigger-${item.id}`}
        >
          <span className={`block font-medium leading-snug truncate ${item.done ? "line-through text-muted-foreground" : ""}`}
            title={item.title} data-testid={`text-task-title-${item.id}`}>{item.title}</span>
          {/* On a phone the Type and Due columns fold under the title. */}
          <span className="sm:hidden flex items-center gap-1.5 mt-0.5 min-w-0">
            {badge(`task-badge-m-${item.id}`)}
            <span className="text-[11px] text-muted-foreground truncate">{kindText}</span>
          </span>
          {optimistic && (
            // A new row before the server has it says so (I21): offline, the
            // save waits for the connection.
            <span className="block text-[11px] text-amber-600 dark:text-amber-400" data-testid={`task-unsaved-${item.id}`}>
              {online ? "Saving…" : "Not saved yet — waiting for the connection"}
            </span>
          )}
        </span>
        {item.repeating && (
          <span className="shrink-0 inline-flex text-muted-foreground" title={repeatTitle} aria-label={repeatTitle}
            data-testid={`badge-task-recurrence-${item.id}`}>
            <Repeat className="h-3.5 w-3.5" aria-hidden="true" />
          </span>
        )}
        <button type="button" onClick={onOpen} className="shrink-0 h-8 w-6 flex items-center justify-center text-muted-foreground hover:text-foreground"
          aria-label={`Open ${item.title}`} data-testid={`task-open-${item.id}`}>
          <ChevronRight className="h-4 w-4" />
        </button>
      </span>
      <span role="cell" className="hidden sm:flex items-center gap-1.5 min-w-0 border-l border-border/60 px-2">
        <Icon className="h-3.5 w-3.5 shrink-0" style={{ color: `hsl(${hs} 65%)` }} aria-hidden="true" />
        <span className="text-xs text-muted-foreground truncate" title={kindText} data-testid={`text-task-kind-${item.id}`}>{kindText}</span>
      </span>
      <span role="cell" className="hidden sm:flex items-center border-l border-border/60 px-2">
        {badge(`task-badge-${item.id}`)}
      </span>
      <span role="cell" className="flex items-center justify-center border-l border-border/60">
        <button
          type="button"
          onClick={onDelete}
          disabled={deleting}
          aria-label={armed ? `Tap again to delete "${item.title}"` : `Delete "${item.title}"`}
          title={armed ? "Tap again to delete" : item.repeating ? "Delete (every date)" : "Delete"}
          className={`h-11 w-11 flex items-center justify-center touch-manipulation transition-colors ${armed ? "bg-destructive text-destructive-foreground" : "text-muted-foreground hover:text-destructive"}`}
          data-testid={`task-delete-${item.id}`}
          data-armed={armed ? "true" : undefined}
        >
          {armed ? <span className="text-[11px] font-bold leading-none">Sure?</span> : <Trash2 className="h-4 w-4" />}
        </button>
      </span>
    </div>
  );
}
