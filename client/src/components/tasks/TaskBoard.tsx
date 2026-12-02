// The Tasks board — the owner's design (2026-12-02, a phone screenshot):
// four count tiles (Today / Due Soon / Recurring / Asset Tasks — tapping the
// open one again shows everything), the "14 of 15 done today" card with its
// ring, one row of filters (All / One-Time / Recurring / Asset / Completed),
// the category row (a Category menu, the chips of the categories present, a
// sort menu), and one card per task: check, icon, title, "Kind • detail", the
// dated pill ("Due in 2 days • 7 PM") and a chevron that opens it — plus a
// delete button on every card (owner, same day: "allow me to delete stuff"),
// two taps (Rule 8), a repeating task deleted whole (lib/delete-task).
//
// What a row says and where it belongs is shared/task-board (no figure is
// computed here — Rule 1). A task's check is the task PATCH (a repeating
// task's tick counts for ONE date, and the server refuses a second tick
// landing on next week — shared/routine-completion). A ticked row stays where
// it was, struck through and "Completed", for the rest of the visit: a tick
// never makes a row disappear under the finger. Habits are not tasks and are
// not on this page ("tasks are not habits"). The box above the board both
// finds (it filters these rows as you type) and adds (Enter or +).

import { useMemo, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import {
  ArrowUpDown, Car, Check, ChevronDown, ChevronRight, Clock, CreditCard, Filter, Home, Landmark,
  Package, Repeat, CalendarDays, Trash2, type LucideIcon,
} from "lucide-react";
import type { Task, Profile } from "@shared/schema";
import { tabShowingItem,
  BOARD_FILTERS, BOARD_SORTS, BOARD_TILES, boardCategories, buildBoard, filterByKind, findInBoard, sortBoardItems,
  type BoardItem, type BoardKind, type BoardSort, type BoardTab, type BadgeTone,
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
const TILE_ICONS: Partial<Record<BoardTab, LucideIcon>> = { today: CalendarDays, soon: Clock, recurring: Repeat, assets: Car };

export function TaskBoard({
  tasks,
  profilesById,
  today,
  onEdit,
  initialTab = "today",
  scopeHidden = null,
  query = "",
  revealId = null,
}: {
  /** The tasks in view (the profile scope already applied). */
  tasks: Task[];
  profilesById: ReadonlyMap<string, Profile>;
  today: string;
  onEdit: (task: Task) => void;
  initialTab?: BoardTab;
  /** The profile scope hides this many tasks (Rule 4: an empty list says so). */
  scopeHidden?: { count: number; label: string; onClear: () => void } | null;
  /** What is typed in the "Add or find a task…" box: the rows are filtered by it. */
  query?: string;
  /** A task this page just added: the board shows the tab that lists it (tabShowingItem). */
  revealId?: string | null;
}) {
  const { toast } = useToast();
  const [tab, setTab] = useState<BoardTab>(initialTab);
  const [kind, setKind] = useState<BoardKind>("all");
  const [keep, setKeep] = useState<Set<string>>(() => new Set());
  // A new day is a new visit: what was ticked yesterday is history, and the
  // routines it settled open on their next date (owner, 2026-12-02).
  const [keepDay, setKeepDay] = useState(today);
  if (keepDay !== today) { setKeepDay(today); setKeep(new Set()); }
  const [showAllDone, setShowAllDone] = useState(initialTab === "all");
  const [category, setCategory] = useState<string | null>(null);
  const [sortBy, setSortBy] = useState<BoardSort>("due");
  const [catMenu, setCatMenu] = useState(false);
  const [sortMenu, setSortMenu] = useState(false);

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
  // A task just added on this page is shown: once per task, the board moves to
  // the tab that lists it and drops the kind / category filters that would
  // hide it. A view change, nothing is written (Rule 3).
  const [revealed, setRevealed] = useState<string | null>(null);
  if (revealId && revealId !== revealed && board.items.all.some((i) => i.id === revealId)) {
    setRevealed(revealId);
    const to = tabShowingItem(board.items, revealId, tab);
    if (to !== tab || kind !== "all" || category !== null) { setTab(to); setKind("all"); setCategory(null); }
  }
  // Completed lists every done task, whatever tile is open; the rest filter
  // the open tile's rows. Then the category chip, the find box, the sort.
  const base = useMemo(() => kind === "completed" ? board.completed : filterByKind(board.items[tab], kind), [board, tab, kind]);
  const categories = useMemo(() => boardCategories(base), [base]);
  const rows = useMemo(() => {
    const inCat = category ? base.filter((i) => i.taskCategory === category) : base;
    return sortBoardItems(findInBoard(inCat, query), sortBy);
  }, [base, category, query, sortBy]);
  const searching = query.trim().length > 0;
  // Today is laid out by the one task day's buckets (shared/task-day):
  // Overdue, Due today, No date, Done today — each under its own heading, so
  // a late task is never read as today's and a done occurrence never as open.
  const sections = useMemo(() => {
    if (tab !== "today" || kind === "completed" || sortBy !== "due") return [{ key: "", label: "", rows }];
    const of = (it: BoardItem): string => {
      if (it.source !== "task") return it.done ? "doneToday" : "today";
      const b = board.bucketOf.get(it.id) ?? "today";
      return b === "doneEarlier" || b === "upcoming" ? (it.done ? "doneToday" : "today") : b;
    };
    return TODAY_SECTIONS.map(([key, label]) => ({ key, label, rows: rows.filter((it) => of(it) === key) })).filter((x) => x.rows.length > 0);
  }, [tab, kind, sortBy, rows, board]);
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
  const R = 42;
  const C = 2 * Math.PI * R;
  const left = board.ring.total - board.ring.done;
  const chips = categories; // the row scrolls sideways (T1)
  const pickTile = (key: BoardTab) => setTab((cur) => (cur === key ? "all" : key));

  return (
    <div className="space-y-3 min-w-0" data-testid="tasks-board">
      {/* The four count tiles: what is due by when, and by what it is about.
          Tapping the open tile again shows everything. */}
      <div className="grid grid-cols-4 gap-2" role="tablist" aria-label="Task views" data-testid="tasks-tabs">
        {BOARD_TILES.map(({ key, label }) => {
          const on = tab === key;
          const Icon = TILE_ICONS[key] ?? CalendarDays;
          return (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={on}
              onClick={() => pickTile(key)}
              className={`min-w-0 flex flex-col items-center justify-center gap-1 rounded-2xl border px-1 py-2.5 transition-colors touch-manipulation ${on ? "border-primary/70 bg-primary/15 shadow-[0_0_18px_hsl(var(--primary)/0.35)]" : "border-border/70 bg-card/60 hover:bg-foreground/5"}`}
              data-testid={`tasks-tab-${key}`}
            >
              <Icon className="h-5 w-5" aria-hidden="true" />
              <span className="text-xs leading-tight text-center">{label}</span>
              <span className="text-xl font-bold tabular-nums leading-none" data-testid={`tasks-tab-count-${key}`}>{board.counts[key]}</span>
            </button>
          );
        })}
      </div>
      {tab === "all" && (
        <p className="text-xs text-muted-foreground px-1" data-testid="tasks-showing-all">
          Showing every open task — tap a tile to narrow it.
        </p>
      )}

      {/* Today's progress. */}
      <div className="bubble flex items-center gap-4 px-4 py-3" style={{ borderRadius: "1.1rem" }} data-testid="tasks-progress">
        <div className="relative shrink-0 h-20 w-20" data-testid="tasks-ring" aria-label={`${board.ring.done} of ${board.ring.total} done today`}>
          <svg viewBox="0 0 100 100" className="h-full w-full -rotate-90" aria-hidden="true">
            <circle cx="50" cy="50" r={R} fill="none" stroke="hsl(var(--foreground) / 0.12)" strokeWidth="9" />
            <circle cx="50" cy="50" r={R} fill="none" stroke="hsl(155 70% 50%)" strokeWidth="9" strokeLinecap="round"
              strokeDasharray={`${C * ringPct} ${C}`} />
          </svg>
          <div className="absolute inset-0 flex items-center justify-center">
            <span className="text-sm font-bold tabular-nums" data-testid="tasks-ring-value">{board.ring.done} of {board.ring.total}</span>
          </div>
        </div>
        <div className="min-w-0 border-l border-border/70 pl-4">
          <p className="text-lg font-bold leading-tight" data-testid="tasks-progress-title">
            {board.ring.total === 0 ? "Nothing due today" : <><i>{board.ring.done} of {board.ring.total}</i> done today</>}
          </p>
          <p className="text-sm text-muted-foreground mt-0.5" data-testid="tasks-progress-line">
            {board.ring.total === 0 ? "Enjoy the free day." : left === 0 ? "All done for today." : `Keep it up! ${left} ${left === 1 ? "task" : "tasks"} left today.`}
          </p>
          {board.overdue > 0 && (
            <button type="button" className="text-sm font-semibold text-red-500 mt-0.5 underline-offset-2 hover:underline"
              onClick={() => { setTab("today"); setKind("all"); }} data-testid="tasks-progress-overdue">
              {board.overdue} overdue
            </button>
          )}
        </div>
      </div>

      {/* What the task is. */}
      <div className="bubble flex gap-1 p-1 overflow-x-auto" style={{ borderRadius: "1rem" }} data-swipe-ignore role="radiogroup" aria-label="Task types">
        {BOARD_FILTERS.map(({ key, label }) => {
          const on = kind === key;
          return (
            <button
              key={key}
              type="button"
              role="radio"
              aria-checked={on}
              onClick={() => { setKind(key); setCategory(null); }}
              className={`flex-1 shrink-0 whitespace-nowrap rounded-xl px-2 sm:px-3 py-2 text-[13px] sm:text-sm transition-colors touch-manipulation ${on ? "bg-primary text-primary-foreground font-semibold shadow-sm" : "text-muted-foreground hover:text-foreground"}`}
              data-testid={`tasks-kind-${key}`}
            >
              {label}
            </button>
          );
        })}
      </div>

      {/* Category: a menu of every category present, chips for the main ones, and the sort. */}
      <div className="flex items-center gap-2 min-w-0">
        <div className="relative shrink-0">
          <button type="button" onClick={() => { setCatMenu((v) => !v); setSortMenu(false); }}
            className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-sm ${category ? "border-primary/70 text-foreground" : "border-border/70 text-muted-foreground"}`}
            aria-haspopup="menu" aria-expanded={catMenu} data-testid="tasks-category-menu">
            <Filter className="h-3.5 w-3.5" aria-hidden="true" /> {category ?? "Category"} <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
          {catMenu && (
            <div role="menu" className="absolute left-0 top-full mt-1 z-30 min-w-[10rem] rounded-xl border border-border bg-popover p-1 shadow-lg" data-testid="tasks-category-options">
              {[null, ...categories].map((c) => (
                <button key={c ?? "all"} type="button" role="menuitemradio" aria-checked={category === c}
                  onClick={() => { setCategory(c); setCatMenu(false); }}
                  className={`block w-full text-left rounded-lg px-3 py-2 text-sm hover:bg-foreground/5 ${category === c ? "font-semibold" : ""}`}
                  data-testid={`tasks-category-option-${c ?? "all"}`}>
                  {c ?? "All categories"}
                </button>
              ))}
            </div>
          )}
        </div>
        <div className="flex-1 min-w-0 flex gap-2 overflow-x-auto" data-swipe-ignore aria-label="Categories">
          {([null, ...chips, ...(category && !chips.includes(category) ? [category] : [])] as (string | null)[]).map((c) => {
            const on = category === c;
            return (
              <button key={c ?? "all"} type="button" aria-pressed={on} onClick={() => setCategory(c)}
                className={`shrink-0 rounded-full border px-3.5 py-1.5 text-sm whitespace-nowrap touch-manipulation ${on ? "border-primary/70 bg-primary/20 text-foreground" : "border-border/70 text-muted-foreground hover:text-foreground"}`}
                data-testid={`tasks-category-${c ?? "all"}`}>
                {c ?? "All"}
              </button>
            );
          })}
        </div>
        <div className="relative shrink-0">
          <button type="button" onClick={() => { setSortMenu((v) => !v); setCatMenu(false); }}
            className="h-9 w-9 inline-flex items-center justify-center rounded-full border border-border/70 text-muted-foreground hover:text-foreground"
            aria-haspopup="menu" aria-expanded={sortMenu} aria-label={`Sort: ${BOARD_SORTS.find((x) => x.key === sortBy)?.label}`} data-testid="tasks-sort">
            <ArrowUpDown className="h-4 w-4" aria-hidden="true" />
          </button>
          {sortMenu && (
            <div role="menu" className="absolute right-0 top-full mt-1 z-30 min-w-[9rem] rounded-xl border border-border bg-popover p-1 shadow-lg">
              {BOARD_SORTS.map(({ key, label }) => (
                <button key={key} type="button" role="menuitemradio" aria-checked={sortBy === key}
                  onClick={() => { setSortBy(key); setSortMenu(false); }}
                  className={`block w-full text-left rounded-lg px-3 py-2 text-sm hover:bg-foreground/5 ${sortBy === key ? "font-semibold" : ""}`}
                  data-testid={`tasks-sort-${key}`}>
                  {label}
                </button>
              ))}
            </div>
          )}
        </div>
      </div>

      <div className="space-y-2 min-w-0" data-testid="tasks-board-rows">
        {rows.length === 0 ? (
          <div className="bubble px-4 py-8 text-center text-sm text-muted-foreground" style={{ borderRadius: "1rem" }} data-testid="tasks-board-empty">
            {searching ? <>No task matches “{query.trim()}” here — press Enter or + to add it.</>
              : kind === "completed" ? "Nothing completed yet." : EMPTY_LINES[tab]}
            {(kind !== "all" && kind !== "completed") && <> · showing {BOARD_FILTERS.find((k) => k.key === kind)?.label} only — <button type="button" className="underline" onClick={() => setKind("all")}>show all</button></>}
            {category && <> · in {category} only — <button type="button" className="underline" onClick={() => setCategory(null)}>every category</button></>}
            {scopeHidden && scopeHidden.count > 0 && (
              <span className="block mt-1" data-testid="tasks-board-scope">
                {scopeHidden.count} {scopeHidden.count === 1 ? "task is" : "tasks are"} hidden by the {scopeHidden.label} filter, not deleted —{" "}
                <button type="button" className="underline" onClick={scopeHidden.onClear}>Show everyone</button>
              </span>
            )}
          </div>
        ) : sections.map((sec) => (
          <div key={sec.key} className="space-y-2" data-testid={sec.key ? `tasks-section-${sec.key}` : undefined}>
            {sec.label && (
              <p className="micro-label text-muted-foreground px-1 pt-1" data-testid={`tasks-section-label-${sec.key}`}>
                {sec.label} · {sec.rows.length}
              </p>
            )}
            {sec.rows.map((it) => {
          const t = taskById.get(it.id);
          return (
            <BoardRow
              key={it.key}
              item={it}
              task={t}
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
        ))}
        {tab === "all" && kind !== "completed" && board.doneTotal > 0 && (
          <button type="button" className="px-2 py-1 text-xs font-medium text-muted-foreground hover:text-foreground"
            onClick={() => setShowAllDone((v) => !v)} data-testid="tasks-show-done">
            {showAllDone ? "Hide completed" : `Show ${board.doneTotal} completed`}
          </button>
        )}
      </div>
    </div>
  );
}

const TODAY_SECTIONS: [string, string][] = [
  ["overdue", "Overdue"], ["today", "Due today"], ["undated", "No date"], ["doneToday", "Done today"],
];

const EMPTY_LINES: Record<BoardTab, string> = {
  today: "Nothing due today.",
  soon: "Nothing due in the next week.",
  recurring: "No repeating tasks.",
  assets: "No tasks tied to your assets.",
  liabilities: "No tasks tied to your liabilities.",
  all: "No open tasks.",
};

function BoardRow({ item, task, profilesById, busy, deleting, armed, onCheck, onOpen, onDelete }: {
  item: BoardItem;
  task?: Task;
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
  const time = !item.done && item.dueDate ? formatClockTime(task?.dueTime) : "";
  // The dated pill: "Due in 2 days • 7 PM", "Dec 22 • 9 AM", "Completed".
  const pill = (testId: string) => (
    <span
      className="inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-semibold whitespace-nowrap"
      style={{ color: `hsl(${badgeHs} 65%)`, background: `hsl(${badgeHs} 55% / 0.16)`, boxShadow: `inset 0 0 0 1px hsl(${badgeHs} 60% / 0.25)` }}
      data-testid={testId}
    >
      {item.done ? <Check className="h-3.5 w-3.5" strokeWidth={3} /> : <CalendarDays className="h-3.5 w-3.5" aria-hidden="true" />}
      {item.badge.label}
      {/* A timed task keeps its hour ("Friday at 10am" stored 10:00). */}
      {time && <span className="-ml-0.5" data-testid={testId.includes("-badge-m-") ? undefined : `text-task-due-time-${item.id}`}>• {time}</span>}
    </span>
  );
  const kindText = `${item.kindLabel}${item.detail ? ` • ${item.detail}` : ""}`;
  return (
    <div
      className={`bubble-row flex items-center gap-2.5 pl-1.5 pr-1 py-2 ${deleting ? "opacity-50" : ""}`}
      style={{ borderRadius: "1rem", boxShadow: "inset 0 0 0 1px hsl(var(--border) / 0.6)" }}
      data-testid={`card-task-${item.id}`}
      data-record-id={item.id}
      data-tone={item.badge.tone}
      data-done={item.done ? "true" : undefined}
    >
      <button
        type="button"
        role="checkbox"
        aria-checked={item.done}
        aria-label={item.done ? `Mark "${item.title}" not done` : `Mark "${item.title}" done`}
        onClick={onCheck}
        aria-busy={busy || undefined}
        className="shrink-0 h-11 w-11 flex items-center justify-center touch-manipulation select-none [-webkit-tap-highlight-color:transparent]"
        data-testid={`checkbox-task-${item.id}`}
      >
        <span className={`h-6 w-6 rounded-lg border-2 flex items-center justify-center transition-colors ${item.done ? "bg-primary border-primary text-primary-foreground" : "border-muted-foreground/50 hover:border-primary"} ${busy ? "opacity-70" : ""}`}>
          {item.done && <Check className="h-4 w-4" strokeWidth={3} />}
        </span>
      </button>
      <span className="shrink-0 h-11 w-11 rounded-xl flex items-center justify-center"
        style={{ background: `hsl(${hs} 55% / 0.18)`, color: `hsl(${hs} 70%)` }} aria-hidden="true">
        <Icon className="h-5 w-5" />
      </span>
      <div
        className="flex-1 min-w-0 cursor-pointer"
        role="button"
        tabIndex={0}
        onClick={onOpen}
        onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onOpen(); } }}
        aria-label={`Open ${item.title}`}
        data-testid={`task-edit-trigger-${item.id}`}
      >
        <p className={`text-[15px] font-semibold leading-tight truncate ${item.done ? "line-through text-muted-foreground" : ""}`}
          title={item.title} data-testid={`text-task-title-${item.id}`}>{item.title}</p>
        <p className="text-xs text-muted-foreground mt-0.5 truncate flex items-center gap-1" data-testid={`text-task-kind-${item.id}`}>
          <span className="truncate">{kindText}</span>
        </p>
        {/* On a narrow phone the pill sits under the title, where it has room. */}
        <div className="sm:hidden mt-1">{pill(`task-badge-m-${item.id}`)}</div>
        {optimistic && (
          // A new row before the server has it says so (I21): offline, the
          // save waits for the connection.
          <p className="text-[11px] text-amber-600 dark:text-amber-400" data-testid={`task-unsaved-${item.id}`}>
            {online ? "Saving…" : "Not saved yet — waiting for the connection"}
          </p>
        )}
      </div>
      <span className="hidden sm:inline-flex shrink-0">{pill(`task-badge-${item.id}`)}</span>
      {item.repeating && (
        <span className="sr-only" title={repeatTitle} data-testid={`badge-task-recurrence-${item.id}`}>{repeatTitle}</span>
      )}
      <button
        type="button"
        onClick={onDelete}
        disabled={deleting}
        aria-label={armed ? `Tap again to delete "${item.title}"` : `Delete "${item.title}"`}
        title={armed ? "Tap again to delete" : item.repeating ? "Delete (every date)" : "Delete"}
        className={`shrink-0 h-11 w-11 rounded-xl flex items-center justify-center touch-manipulation transition-colors ${armed ? "bg-destructive text-destructive-foreground" : "text-muted-foreground/70 hover:text-destructive"}`}
        data-testid={`task-delete-${item.id}`}
        data-armed={armed ? "true" : undefined}
      >
        {armed ? <span className="text-[11px] font-bold leading-none">Sure?</span> : <Trash2 className="h-4 w-4" />}
      </button>
      <button type="button" onClick={onOpen} className="shrink-0 h-11 w-6 flex items-center justify-center text-muted-foreground hover:text-foreground"
        aria-label={`Open ${item.title}`} data-testid={`task-open-${item.id}`}>
        <ChevronRight className="h-5 w-5" />
      </button>
    </div>
  );
}
