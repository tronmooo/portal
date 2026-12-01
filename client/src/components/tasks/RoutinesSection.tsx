// Routines: the Tasks page's section for repeating tasks (owner, 2026-12-01).
//
// A repeating task is ONE routine, drawn once: what it is, how often, the
// date "Done" counts for, and when it was last done. "Done for <date>" marks
// that ONE date (shared/routine-completion); the card then says so — "Done
// for Tue, Dec 1 · next Tue, Dec 8" — and its button stays disabled until the
// next date has loaded, so a second tap can never land on next week. (On
// production one tap on a checkbox row was followed by two more, because the
// next week's row replaced it in the same spot and looked untouched.)
// The server refuses that second tap anyway (ROUTINE_JUST_COMPLETED).

import { useEffect, useMemo, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { Check, CheckCircle2, ChevronDown, Pencil, Repeat, SkipForward } from "lucide-react";
import type { Task } from "@shared/schema";
import { humanSummary, parseRecurrence, scheduledDateOf } from "@shared/recurrence";
import {
  routineCompletionMessage,
  routineCompletionSummary,
  routineDayLabel,
  routineFacts,
  routineSeriesKey,
  type RoutineCompletionSummary,
} from "@shared/routine-completion";
import { apiRequest } from "@/lib/queryClient";
import { invalidateDomain } from "@/lib/cache-bus";
import { formatApiError } from "@/lib/formatError";
import { useToast } from "@/hooks/use-toast";
import { Button } from "@/components/ui/button";
import { ToastAction } from "@/components/ui/toast";

/** How long the "Done for …" state stays on a card after the next date has loaded. */
const DONE_STATE_MS = 4000;
/** How long a card waits for its next row before it lets go of the done state anyway. */
const NEXT_ROW_WAIT_MS = 15_000;

interface JustDone {
  /** The row as it was when it was completed (drawn while the next row loads). */
  task: Task;
  summary: RoutineCompletionSummary;
  startedAt: number;
  /** Set once the next date's row has loaded. */
  settledAt?: number;
}

const ROUTINE_HS = "190 75% 50%";

export function RoutinesSection({
  routines,
  done,
  today,
  ownerName,
  onEdit,
  doneRow,
}: {
  /** The open rows of repeating tasks (one per routine). */
  routines: Task[];
  /** Every completed task in view (each routine reads its own). */
  done: Task[];
  today: string;
  /** The owner's name to print beside a routine, when it is someone else's. */
  ownerName: (task: Task) => string | null;
  onEdit: (task: Task) => void;
  /** How a completed row is drawn in the history list (reopen lives there). */
  doneRow: (task: Task) => React.ReactNode;
}) {
  const [justDone, setJustDone] = useState<Record<string, JustDone>>({});
  const [collapsed, setCollapsed] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);

  // A card keeps its "Done for …" line until the next date's row has loaded
  // (or the routine has ended), then a moment longer, then goes back to the
  // plain routine. A next row that never arrives (a failed refetch) lets go
  // after NEXT_ROW_WAIT_MS so the card is not stuck.
  useEffect(() => {
    const keys = Object.keys(justDone);
    if (keys.length === 0) return;
    const now = Date.now();
    let changed = false;
    const next = { ...justDone };
    for (const k of keys) {
      const v = justDone[k];
      const arrived = v.summary.ended
        || routines.some(r => routineSeriesKey(r) === k && r.id !== v.task.id)
        || now - v.startedAt > NEXT_ROW_WAIT_MS;
      if (arrived && !v.settledAt) { next[k] = { ...v, settledAt: now }; changed = true; }
      else if (v.settledAt && now - v.settledAt >= DONE_STATE_MS) { delete next[k]; changed = true; }
    }
    if (changed) { setJustDone(next); return; }
    const t = setTimeout(() => setJustDone(j => ({ ...j })), 400);
    return () => clearTimeout(t);
  }, [justDone, routines]);

  // One card per routine: the open row, or — while its next row loads — the
  // row that was just completed.
  const cards = useMemo(() => {
    const byKey = new Map<string, Task>();
    for (const r of routines) {
      const k = routineSeriesKey(r);
      const cur = byKey.get(k);
      // Two open rows of one routine (an old fork): the earlier date leads.
      if (!cur || String(r.dueDate || "") < String(cur.dueDate || "")) byKey.set(k, r);
    }
    for (const [k, v] of Object.entries(justDone)) if (!byKey.has(k)) byKey.set(k, v.task);
    return Array.from(byKey.entries())
      .map(([key, task]) => ({ key, task }))
      .sort((a, b) => {
        const da = justDone[a.key]?.summary.completedFor ?? scheduledDateOf(a.task.dueDate, parseRecurrence(a.task.tags || [])) ?? "";
        const db = justDone[b.key]?.summary.completedFor ?? scheduledDateOf(b.task.dueDate, parseRecurrence(b.task.tags || [])) ?? "";
        return (String(da || "9999") ).localeCompare(String(db || "9999")) || String(a.task.title).localeCompare(String(b.task.title));
      });
  }, [routines, justDone]);

  const history = useMemo(
    () => done
      .filter(t => (t.tags || []).some(tag => String(tag).startsWith("recur:")))
      .sort((a, b) => String(b.dueDate || "").localeCompare(String(a.dueDate || ""))),
    [done],
  );

  if (cards.length === 0 && history.length === 0) return null;

  return (
    <section
      className="td-scope td-hero td-rise"
      style={{ borderRadius: "1rem", borderLeft: `3px solid hsl(${ROUTINE_HS})` }}
      data-testid="tasks-routines"
    >
      <div className="relative z-[1]">
        <button
          type="button"
          className="w-full flex items-center gap-3 px-3 py-2.5 text-left"
          onClick={() => setCollapsed(c => !c)}
          aria-expanded={!collapsed}
          data-testid="tasks-routines-toggle"
        >
          <span className="medallion medallion-sm" aria-hidden="true"><Repeat className="h-4 w-4" strokeWidth={2.2} /></span>
          <span className="flex-1 min-w-0">
            <span className="block text-lg font-bold tracking-tight leading-tight">Routines</span>
            <span className="block text-[11px] text-muted-foreground truncate mt-0.5">Repeating tasks · each Done counts for one date</span>
          </span>
          <span
            className="shrink-0 rounded-full px-2.5 py-0.5 text-xs font-semibold tabular-nums"
            style={{ color: `hsl(${ROUTINE_HS})`, boxShadow: `inset 0 0 0 1px hsl(${ROUTINE_HS} / 0.45)`, background: `hsl(${ROUTINE_HS} / 0.10)` }}
            data-testid="tasks-routines-count"
          >
            {routines.length} {routines.length === 1 ? "routine" : "routines"}
          </span>
          <ChevronDown className={`h-4 w-4 shrink-0 text-muted-foreground transition-transform ${collapsed ? "" : "rotate-180"}`} aria-hidden="true" />
        </button>

        {!collapsed && (
          <div className="px-1.5 pb-1.5 space-y-1.5" data-testid="tasks-routines-rows">
            {cards.length === 0 && <p className="px-2 py-1 text-xs text-muted-foreground">No routines running.</p>}
            {cards.map(({ key, task }) => (
              <RoutineCard
                key={key}
                task={task}
                done={done}
                today={today}
                owner={ownerName(task)}
                justDone={justDone[key]}
                onCompleted={(summary) => setJustDone(j => ({ ...j, [key]: { task, summary, startedAt: Date.now() } }))}
                onCompleteFailed={() => setJustDone(j => { const n = { ...j }; delete n[key]; return n; })}
                onEdit={onEdit}
              />
            ))}

            {history.length > 0 && (
              <>
                <button
                  type="button"
                  className="flex items-center gap-1.5 px-2 py-1 text-xs font-medium text-muted-foreground hover:text-foreground"
                  onClick={() => setHistoryOpen(o => !o)}
                  aria-expanded={historyOpen}
                  data-testid="tasks-routines-history-toggle"
                >
                  <CheckCircle2 className="h-3.5 w-3.5" />
                  {historyOpen ? "Hide" : "Show"} {history.length} past {history.length === 1 ? "completion" : "completions"}
                </button>
                {historyOpen && history.slice(0, 60).map(t => <div key={t.id}>{doneRow(t)}</div>)}
              </>
            )}
          </div>
        )}
      </div>
    </section>
  );
}

function RoutineCard({
  task,
  done,
  today,
  owner,
  justDone,
  onCompleted,
  onCompleteFailed,
  onEdit,
}: {
  task: Task;
  done: Task[];
  today: string;
  owner: string | null;
  justDone?: JustDone;
  onCompleted: (s: RoutineCompletionSummary) => void;
  onCompleteFailed: () => void;
  onEdit: (t: Task) => void;
}) {
  const { toast } = useToast();
  const rule = parseRecurrence(task.tags || []);
  const facts = routineFacts(task, done, today);
  const isTemp = /^te?mp-/.test(String(task.id));

  const complete = useMutation<unknown, Error, void, { summary: RoutineCompletionSummary | null }>({
    mutationFn: async () => {
      if (isTemp) throw new Error("STILL_SAVING");
      await apiRequest("PATCH", `/api/tasks/${task.id}`, { status: "done" });
    },
    onMutate: () => {
      const summary = routineCompletionSummary(task, today);
      if (summary) onCompleted(summary);
      return { summary };
    },
    onSuccess: (_d, _v, ctx) => {
      if (ctx?.summary) toast({ title: routineCompletionMessage(task.title, ctx.summary, today) });
      invalidateDomain("tasks");
    },
    onError: (err) => {
      onCompleteFailed();
      invalidateDomain("tasks");
      if (err.message === "STILL_SAVING") {
        toast({ title: "Still saving…", description: "This routine is a moment from being created — try again in a second." });
        return;
      }
      if (/^409:.*just marked done/i.test(err.message)) {
        toast({ title: err.message.replace(/^409:\s*/, "") });
        return;
      }
      toast({ title: `Couldn't mark "${task.title}" done`, description: formatApiError(err), variant: "destructive" });
    },
  });

  const skip = useMutation<unknown, Error, string>({
    mutationFn: async (date) => { await apiRequest("POST", `/api/tasks/${task.id}/occurrence`, { action: "skip", date }); },
    onSuccess: (_d, date) => {
      invalidateDomain("tasks");
      toast({
        title: `${task.title}: skipped ${routineDayLabel(date, today)}`,
        description: "Only that date — the routine keeps its schedule.",
        action: (
          <ToastAction altText="Undo skip" onClick={() => {
            apiRequest("POST", `/api/tasks/${task.id}/occurrence`, { action: "unskip", date })
              .then(() => invalidateDomain("tasks"))
              .catch((e: any) => toast({ title: "Couldn't undo the skip", description: formatApiError(e), variant: "destructive" }));
          }}>Undo</ToastAction>
        ),
      });
    },
    onError: (err) => toast({ title: `Couldn't skip "${task.title}"`, description: formatApiError(err), variant: "destructive" }),
  });

  const busy = complete.isPending || skip.isPending || !!justDone;
  const dateLabel = facts.nextDate ? routineDayLabel(facts.nextDate, today) : "";
  const whenLine = justDone
    ? (justDone.summary.ended || !justDone.summary.nextDate
      ? `Done${justDone.summary.completedFor ? ` for ${routineDayLabel(justDone.summary.completedFor, today)}` : ""} · that was the last one`
      : `Done${justDone.summary.completedFor ? ` for ${routineDayLabel(justDone.summary.completedFor, today)}` : ""} · next ${routineDayLabel(justDone.summary.nextDate, today)}`)
    : facts.when === "overdue" ? `Overdue · was due ${dateLabel}`
      : facts.when === "today" ? "Due today"
        : facts.when === "upcoming" ? `Next: ${dateLabel}`
          : "No date set";
  const tone = justDone ? "142 70% 45%" : facts.when === "overdue" ? "0 80% 60%" : facts.when === "today" ? "38 92% 55%" : ROUTINE_HS;
  const lastLine = facts.lastDone ? `Last done ${routineDayLabel(facts.lastDone, today)}` : "Not done yet";

  return (
    <div
      className="rounded-[0.8rem] p-2.5"
      style={{ boxShadow: `inset 0 0 0 1px hsl(${tone} / 0.30)`, background: `hsl(${tone} / 0.06)` }}
      data-testid={`routine-${task.id}`}
      data-record-id={task.id}
      data-routine-state={justDone ? "done" : facts.when}
      // The summary tiles find their rows by these (pages/tasks.tsx jumpTo).
      data-tone={justDone ? "done" : facts.when === "today" ? "dueToday" : facts.when}
      data-due={facts.nextDate ?? undefined}
    >
      <div className="flex items-start gap-2">
        <Repeat className="h-4 w-4 mt-0.5 shrink-0" style={{ color: `hsl(${tone})` }} aria-hidden="true" />
        <div className="flex-1 min-w-0">
          <div className="text-[15px] font-semibold leading-tight break-words" data-testid={`routine-title-${task.id}`}>{task.title}</div>
          <div className="text-[11px] text-muted-foreground mt-0.5" data-testid={`badge-task-recurrence-${task.id}`}>
            {humanSummary(rule, scheduledDateOf(task.dueDate, rule) || undefined)}{owner ? ` · ${owner}` : ""}
          </div>
          <div className="text-xs mt-1 font-medium" style={{ color: `hsl(${tone})` }} data-testid={`routine-when-${task.id}`} aria-live="polite">
            {justDone && <Check className="inline h-3.5 w-3.5 mr-0.5 -mt-0.5" aria-hidden="true" />}
            {whenLine}
          </div>
          {!justDone && <div className="text-[11px] text-muted-foreground mt-0.5" data-testid={`routine-last-${task.id}`}>{lastLine}</div>}
        </div>
        <button
          type="button"
          className="shrink-0 h-8 w-8 inline-flex items-center justify-center rounded-full text-muted-foreground hover:text-foreground hover:bg-foreground/5"
          onClick={() => onEdit(task)}
          aria-label={`Edit ${task.title}`}
          data-testid={`routine-edit-${task.id}`}
        >
          <Pencil className="h-3.5 w-3.5" />
        </button>
      </div>
      {!justDone && (
        <div className="flex items-center gap-1.5 mt-2 pl-6">
          <Button
            size="sm"
            className="h-8"
            disabled={busy}
            onClick={() => complete.mutate()}
            data-testid={`routine-done-${task.id}`}
          >
            <Check className="h-3.5 w-3.5 mr-1" />
            {facts.nextDate ? (facts.when === "today" ? "Done for today" : `Done for ${dateLabel}`) : "Done"}
          </Button>
          {facts.nextDate && (
            <Button
              size="sm"
              variant="outline"
              className="h-8"
              disabled={busy}
              onClick={() => skip.mutate(facts.nextDate!)}
              data-testid={`routine-skip-${task.id}`}
            >
              <SkipForward className="h-3.5 w-3.5 mr-1" /> Skip
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
