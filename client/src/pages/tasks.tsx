import { formatApiError } from "@/lib/formatError";
import { Skeleton } from "@/components/ui/skeleton";
import { EmptyState } from "@/components/ui/empty-state";
import { BubbleSkeletonGrid } from "@/components/ui/skeleton";
import { PageContainer, PageHeader } from "@/components/ui/page-shell";

// Tasks live on the Executive tab; the page takes its accent so opening the
// full list doesn't feel like leaving the app.
const TASKS_ACCENT = "262 70% 62%";
import { useQuery, useMutation } from "@tanstack/react-query";
import { apiRequest, queryClient, BROWSER_TIMEZONE } from "@/lib/queryClient";
import { getUserToday, formatClockTime, normalizeClockTime } from "@shared/timezone";
import { taskGroupOf, type TaskGroupKind } from "@shared/task-groups";
import { isAssetTabProfile, isLiabilityTabProfile } from "@shared/asset-value";
import { hashNavigate } from "@/lib/hashNavigate";
import { isRecurring, humanSummary, parseRecurrence, scheduledDateOf, userTags, withAnchorDay, RECUR_PRESETS } from "@shared/recurrence";
import { TaskBoard } from "@/components/tasks/TaskBoard";
import { QuickAddTask } from "@/components/tasks/QuickAddTask";
import { isRetiredMigratedReminderTask } from "@shared/legacy-reminder-tasks";
import { invalidateDomain } from "@/lib/cache-bus";
import { withFullLimit } from "@/lib/list-limit";
import { useProfileScope, useActiveCreateProfileId } from "@/hooks/useProfileScope";
import { formatStoredDate, farFutureWarning } from "@/lib/dates";
import { passesProfileFilter } from "@shared/profile-filter";
import { useProfileFilterCtx } from "@/hooks/useProfileFilterCtx";
import { useRecordHighlight } from "@/hooks/useRecordHighlight";
import { MultiProfileFilter } from "@/components/MultiProfileFilter";
import { ActiveFilterNotice, FilteredEmptyState } from "@/components/ActiveFilterNotice";
import { setFilterEveryone, scopeLabel } from "@/lib/profileFilter";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from "@/components/ui/dialog";
import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectTrigger, SelectValue } from "@/components/ui/select";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { showUndoToast } from "@/lib/undo-delete";
import { SkipForward, ListTodo, Calendar, CalendarDays, AlertCircle, AlertTriangle, Flame, Plus, Trash2, CheckCircle2, Inbox, Flag, User, Car, Layers, Home, Landmark, CreditCard, Package, ChevronDown, ExternalLink, type LucideIcon } from "lucide-react";
import type { Task, Profile } from "@shared/schema";
import { useState, useEffect, useRef, useMemo } from "react";
import { changedFieldsOnly } from "@shared/field-patch";
import { useToast } from "@/hooks/use-toast";
import { dateInputState, UNFINISHED_DATE_MESSAGE } from "@/lib/date-input";

const TASK_NOUN = { one: "task", many: "tasks" };

const PRIORITY_CYCLE = ["low", "medium", "high"];
/** The priority a tap on the row's badge moves to: low → medium → high → low. */

export function nextPriority(current: string | null | undefined): string {
  const i = PRIORITY_CYCLE.indexOf(String(current || "medium"));
  return PRIORITY_CYCLE[(i + 1) % PRIORITY_CYCLE.length];
}

// Cache bus: the "tasks" domain ripples to every linked surface (task lists,
// dashboard KPIs, stats, activity feed, calendar timeline, insights) in one
// call instead of a hand-maintained key list.
const invalidateTaskQueries = () => invalidateDomain("tasks");

/** A new task's tags with its repeat rule (and a month/year rule's anchor day). */
function withRepeatTags(tags: string[], freq: string, dueDate: string): string[] {
  if (!freq) return tags;
  const out = [...tags.filter(t => !t.startsWith("recur:")), `recur:${freq}`];
  const anchored = withAnchorDay(parseRecurrence(out), dueDate || undefined);
  if (anchored.anchorDay != null && !out.some(t => t.startsWith("ranchor:"))) out.push(`ranchor:${anchored.anchorDay}`);
  return out;
}

// ── Create / Edit Dialog ─────────────────────────────────────────────────────

/** What was typed into a new task, handed back when its save failed. */
export interface TaskDraft { title: string; description: string; priority: string; dueDate: string; dueTime: string; tagsInput: string; profileId: string }

function TaskDialog({
  open,
  onClose,
  task,
  draft,
  onCreateFailed,
}: {
  open: boolean;
  onClose: () => void;
  task?: Task | null;
  /** A failed create's typed values: the form reopens holding them. */
  draft?: TaskDraft | null;
  /** A create that failed after the form closed hands back what was typed
   *  (the form closes on Save for a snappy feel; a lost connection or an
   *  expired session used to throw the typed task away — 2026-11-28,
   *  resilience.session-expired-save). */
  onCreateFailed?: (draft: TaskDraft) => void;
}) {
  const { toast } = useToast();
  const isEdit = !!task;

  const [title, setTitle] = useState(task?.title ?? draft?.title ?? "");
  const [description, setDescription] = useState(task?.description ?? draft?.description ?? "");
  const [priority, setPriority] = useState<string>(task?.priority ?? draft?.priority ?? "medium");
  const [dueDate, setDueDate] = useState(task?.dueDate?.slice(0, 10) ?? draft?.dueDate ?? "");
  // The clock time is the task's own `dueTime` ("HH:MM", the wall-clock time
  // on dueDate in the user's zone) — the field chat's create_task/update_task
  // and the Calendar use. It is never folded into dueDate as a timestamp, so
  // no zone conversion can move the day. "" = all day. A time needs a day:
  // with no due date there is no time either.
  const seededDueTime = normalizeClockTime(task?.dueTime) ?? draft?.dueTime ?? "";
  const [dueTime, setDueTime] = useState(seededDueTime);
  const effectiveDueTime = dueDate ? dueTime : "";
  // The box holds the person's own labels; the repeat rule's bookkeeping tags
  // (recur:, rdone:, rskip: …) are not labels and are kept as stored.
  const [tagsInput, setTagsInput] = useState(task ? userTags(task.tags ?? []).join(", ") : (draft?.tagsInput ?? ""));
  const [selectedProfileId, setSelectedProfileId] = useState<string>(draft?.profileId ?? "");
  // How often it repeats: "" = one-time. A new task stores it as its
  // `recur:` tag; an existing task's schedule is changed on the stored row by
  // POST /api/tasks/:id/schedule (O3) — never by PATCHing a rebuilt tag list.
  const seededFreq = parseRecurrence(task?.tags ?? []).freq || "";
  const [repeat, setRepeat] = useState<string>(seededFreq);

  const { data: profiles = [] } = useQuery<Profile[]>({
    queryKey: ["/api/profiles"],
    queryFn: () => apiRequest("GET", "/api/profiles").then(r => r.json()),
  });

  // Co-ownership widens a person's scope to the assets they co-own (shared/profile-filter).

  // Default the new task's profile to whichever profile is ACTIVE in the global
  // scope (the one the user is working in) — not unconditionally "me". Creating
  // a task while "Jane" is selected must link it to Jane so it stays visible.
  const activeCreateProfileId = useActiveCreateProfileId(profiles);
  useEffect(() => {
    if (activeCreateProfileId && !selectedProfileId) setSelectedProfileId(activeCreateProfileId);
  }, [activeCreateProfileId]);

  const mutation = useMutation<any, Error, void, { prev: [readonly unknown[], unknown][]; tempId: string }>({
    mutationFn: async () => {
      const body: Record<string, any> = {
        title: title.trim(),
        description: description.trim() || undefined,
        priority,
        dueDate: dueDate || undefined,
        dueTime: effectiveDueTime || undefined,
        tags: tagsInput.split(",").map(t => t.trim()).filter(Boolean),
        ...(selectedProfileId && !isEdit ? { linkedProfiles: [selectedProfileId] } : {}),
      };
      if (!isEdit && repeat) body.tags = withRepeatTags(body.tags, repeat, dueDate);
      if (isEdit) {
        // Only what the user changed. The form was seeded from the task when
        // it opened and used to hand the whole thing back, so the priority or
        // due date the phone changed while this dialog sat open was written
        // back to its stale value. A cleared description or due date goes as
        // "" (the schema's clear) — as `undefined` it fell out of the JSON
        // and the clear silently did nothing.
        const seeded = {
          title: task!.title,
          description: task!.description ?? "",
          priority: task!.priority ?? "medium",
          dueDate: task!.dueDate?.slice(0, 10) ?? "",
          // A recurring task's editor edits the SERIES (O2): its time is the
          // series' time, and only a changed field is sent.
          dueTime: seededDueTime,
          tags: userTags(task!.tags ?? []),
        };
        // A cleared time goes as "" — the route's "make it all-day" clear.
        const next = { ...body, description: description.trim(), dueDate: dueDate || "", dueTime: effectiveDueTime };
        const patch = changedFieldsOnly(seeded, next);
        // Only the labels were edited: the rule's own tags ride along as stored.
        if ("tags" in patch) {
          const ruleTags = (task!.tags ?? []).filter(t => !userTags([t]).length);
          (patch as any).tags = [...ruleTags, ...((patch as any).tags as string[])];
        }
        let saved: any = task;
        if (Object.keys(patch).length > 0) saved = await (await apiRequest("PATCH", `/api/tasks/${task!.id}`, patch)).json();
        if (repeat !== seededFreq) {
          saved = await (await apiRequest("POST", `/api/tasks/${task!.id}/schedule`, { freq: repeat })).json();
        }
        return saved;
      }
      const res = await apiRequest("POST", "/api/tasks", body);
      return res.json();
    },
    onMutate: async () => {
      // Optimistic create/edit so the task list updates the moment the user
      // hits Save and the dialog can close without waiting for the network.
      await queryClient.cancelQueries({ queryKey: ["/api/tasks"] });
      const prev = queryClient.getQueriesData({ queryKey: ["/api/tasks"] });
      const tempId = `temp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const tags = tagsInput.split(",").map(t => t.trim()).filter(Boolean);
      if (isEdit && task?.id) {
        const patch: any = {
          title: title.trim(),
          description: description.trim() || null,
          priority,
          dueDate: dueDate || null,
          dueTime: effectiveDueTime || undefined,
          tags,
        };
        queryClient.setQueriesData({ queryKey: ["/api/tasks"] }, (old: any) =>
          Array.isArray(old) ? old.map((t: any) => t?.id === task.id ? { ...t, ...patch } : t) : old
        );
      } else {
        const tempTask: any = {
          id: tempId,
          title: title.trim(),
          description: description.trim() || null,
          priority,
          dueDate: dueDate || null,
          dueTime: effectiveDueTime || undefined,
          status: "todo",
          completed: false,
          tags,
          linkedProfiles: selectedProfileId ? [selectedProfileId] : [],
          createdAt: new Date().toISOString(),
          _optimistic: true,
        };
        queryClient.setQueriesData({ queryKey: ["/api/tasks"] }, (old: any) =>
          Array.isArray(old) ? [tempTask, ...old] : old
        );
      }
      return { prev, tempId };
    },
    onSuccess: (data, _v, ctx) => {
      // Swap the optimistic temp row for the real server row (real id) so
      // toggle/delete on the fresh task works before the refetch settles
      // (temp ids are guarded with a "Still saving…" toast).
      if (!isEdit && data?.id && ctx?.tempId) {
        queryClient.setQueriesData({ queryKey: ["/api/tasks"] }, (old: any) =>
          Array.isArray(old) ? old.map((t: any) => t?.id === ctx.tempId ? { ...t, ...data, _optimistic: undefined } : t) : old
        );
      }
      invalidateTaskQueries();
      // `warning` is set when the server stripped unsafe markup from the title
      // or description — surface it instead of silently changing their text.
      toast({
        title: isEdit ? `"${title.trim()}" updated` : `"${title.trim()}" created`,
        description: (data as any)?.warning || (dueDate ? `Due ${formatStoredDate(dueDate)}${formatClockTime(effectiveDueTime) ? ` at ${formatClockTime(effectiveDueTime)}` : ""}` : undefined),
      });
    },
    onError: (err: Error, _v, ctx) => {
      if (ctx?.prev) { for (const [k, d] of ctx.prev) queryClient.setQueryData(k, d); }
      toast({
        title: isEdit ? "Update failed" : "Create failed",
        description: isEdit ? formatApiError(err) : `${formatApiError(err)} — what you typed is back in the form.`,
        variant: "destructive",
      });
      if (!isEdit) onCreateFailed?.({ title, description, priority, dueDate, dueTime, tagsInput, profileId: selectedProfileId });
    },
  });

  const dueInputRef = useRef<HTMLInputElement>(null);
  const dueTimeInputRef = useRef<HTMLInputElement>(null);
  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim()) {
      toast({ title: "Title required", description: "Enter a task title", variant: "destructive" });
      return;
    }
    // A half-typed date is not "no date" (lib/date-input): keep the form open.
    if (dateInputState(dueInputRef.current) === "partial") {
      toast({ title: "Due date isn't finished", description: UNFINISHED_DATE_MESSAGE, variant: "destructive" });
      dueInputRef.current?.focus();
      return;
    }
    // Same for a half-typed time ("3:__ PM" reads as ""): it is not "all day".
    if (dueDate && dueTimeInputRef.current?.value === "" && dueTimeInputRef.current?.validity?.badInput) {
      toast({ title: "Due time isn't finished", description: "Finish the time or clear it for an all-day task.", variant: "destructive" });
      dueTimeInputRef.current?.focus();
      return;
    }
    // Close dialog immediately for snappy UX — optimistic insert/patch is in onMutate.
    mutation.mutate();
    onClose();
  };

  return (
    <Dialog open={open} onOpenChange={(v) => !v && onClose()}>
      <DialogContent className="max-w-md max-h-[85dvh] overflow-y-auto" data-testid={isEdit ? "dialog-edit-task" : "dialog-create-task"}>
        <DialogHeader>
          <DialogTitle>{isEdit ? "Edit Task" : "New Task"}</DialogTitle>
          <DialogDescription>{isEdit ? "Update task details." : "Create a new task."}</DialogDescription>
        </DialogHeader>
        <form onSubmit={handleSubmit} className="space-y-3">
          <div className="space-y-1">
            <Label>Title *</Label>
            <Input
              value={title}
              onChange={e => setTitle(e.target.value)}
              placeholder="Task title"
              autoFocus
              data-testid="input-task-title"
            />
          </div>
          <div className="space-y-1">
            <Label>Description</Label>
            <Textarea
              value={description}
              onChange={e => setDescription(e.target.value)}
              placeholder="Optional description"
              rows={2}
              data-testid="input-task-description"
            />
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1">
              <Label>Priority</Label>
              <Select value={priority} onValueChange={setPriority}>
                <SelectTrigger data-testid="select-task-priority"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="low">Low</SelectItem>
                  <SelectItem value="medium">Medium</SelectItem>
                  <SelectItem value="high">High</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1">
              <Label htmlFor="task-due-date">Due Date</Label>
              <Input
                id="task-due-date"
                ref={dueInputRef}
                type="date"
                value={dueDate}
                onChange={e => setDueDate(e.target.value)}
                data-testid="input-task-due-date"
              />
              {/* A due date a century out is a mistyped year, not a plan
                  (QA 2026-07-29 EDGE-004). Warn, don't block — someone may
                  genuinely be tracking a 30-year bond. */}
              {farFutureWarning(dueDate) && (
                <p className="text-xs text-amber-600 dark:text-amber-500" data-testid="warn-task-due-date">
                  {farFutureWarning(dueDate)}
                </p>
              )}
            </div>
          </div>
          <div className="space-y-1">
            {/* Optional. Empty = all day. Writes the task's `dueTime`, the
                same field chat sets "for 3 PM" and the Calendar places by. */}
            <Label htmlFor="task-due-time">Due Time</Label>
            <div className="flex items-center gap-2">
              <Input
                id="task-due-time"
                ref={dueTimeInputRef}
                type="time"
                value={effectiveDueTime}
                onChange={e => setDueTime(e.target.value)}
                disabled={!dueDate}
                aria-describedby="task-due-time-hint"
                className="flex-1"
                data-testid="input-task-due-time"
              />
              {effectiveDueTime && (
                <Button type="button" variant="ghost" size="sm" onClick={() => setDueTime("")} data-testid="button-task-clear-time">
                  All day
                </Button>
              )}
            </div>
            <p id="task-due-time-hint" className="text-xs text-muted-foreground">
              {!dueDate ? "Set a due date to add a time." : effectiveDueTime ? `At ${formatClockTime(effectiveDueTime)}` : "All day"}
            </p>
          </div>
          <div className="space-y-1">
            {/* One-time or a routine. A routine's Done counts for one date and
                it comes back on its schedule (O7). */}
            <Label htmlFor="task-repeat">Repeats</Label>
            <Select value={repeat || "none"} onValueChange={(v) => setRepeat(v === "none" ? "" : v)}>
              <SelectTrigger id="task-repeat" data-testid="select-task-repeat"><SelectValue /></SelectTrigger>
              <SelectContent>
                {RECUR_PRESETS.map(p => (
                  <SelectItem key={p.value || "none"} value={p.value || "none"} data-testid={`option-task-repeat-${p.value || "none"}`}>
                    {p.value ? p.label : "Does not repeat (one-time)"}
                  </SelectItem>
                ))}
                {repeat && !RECUR_PRESETS.some(p => p.value === repeat) && (
                  <SelectItem value={repeat}>{humanSummary(parseRecurrence([`recur:${repeat}`]))}</SelectItem>
                )}
              </SelectContent>
            </Select>
            {repeat && !dueDate && (
              <p className="text-xs text-muted-foreground">Set a due date — a routine starts from its first date.</p>
            )}
          </div>
          <div className="space-y-1">
            <Label>Tags</Label>
            <Input
              value={tagsInput}
              onChange={e => setTagsInput(e.target.value)}
              placeholder="work, personal (comma-separated)"
              data-testid="input-task-tags"
            />
          </div>
          {!isEdit && (
            <div className="space-y-1">
              {/* What the task is about. An asset or a liability can be
                  chosen here, and the page lists the task under it. */}
              <Label>Related to</Label>
              <Select value={selectedProfileId} onValueChange={setSelectedProfileId}>
                <SelectTrigger data-testid="select-task-profile"><SelectValue placeholder="Me" /></SelectTrigger>
                <SelectContent>
                  {([
                    ["People", profiles.filter(p => ["self", "person", "pet"].includes(p.type))],
                    ["Assets", profiles.filter(p => isAssetTabProfile(p))],
                    ["Liabilities", profiles.filter(p => isLiabilityTabProfile(p))],
                  ] as const).filter(([, list]) => list.length > 0).map(([label, list]) => (
                    <SelectGroup key={label}>
                      <SelectLabel>{label}</SelectLabel>
                      {list.map(p => (
                        <SelectItem key={p.id} value={p.id} data-testid={`option-task-profile-${p.id}`}>
                          {p.type === "self" ? "Me" : p.name}
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  ))}
                </SelectContent>
              </Select>
            </div>
          )}
          {isEdit && task && <TaskEditorActions task={task} onDone={onClose} />}
          <DialogFooter className="pt-2">
            <Button type="button" variant="outline" onClick={onClose}>Cancel</Button>
            <Button type="submit" disabled={mutation.isPending} data-testid="button-submit-task">
              {mutation.isPending ? "Saving…" : isEdit ? "Save" : "Create"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

// ── The editor's own actions: Skip one date, open what it is tied to, Delete ──

/** Inside the editor for one task: the actions a row's menu used to hold. */
function TaskEditorActions({ task, onDone }: { task: Task; onDone: () => void }) {
  const { toast } = useToast();
  const [confirmOpen, setConfirmOpen] = useState(false);
  const { data: profiles = [] } = useQuery<Profile[]>({
    queryKey: ["/api/profiles"],
    queryFn: () => apiRequest("GET", "/api/profiles").then(r => r.json()),
  });
  const profilesById = useMemo(() => new Map(profiles.map(p => [p.id, p])), [profiles]);
  const group = taskGroupOf(task, profilesById);
  const linked = group.profileId ? profilesById.get(group.profileId) : undefined;
  const repeating = isRecurring(task.tags || []);
  const scheduled = repeating ? scheduledDateOf(task.dueDate, parseRecurrence(task.tags || [])) : "";
  const isTemp = /^te?mp-/.test(String(task.id));

  const restore = useMutation<unknown, Error, void>({
    mutationFn: () => apiRequest("PATCH", `/api/tasks/${task.id}/restore`),
    onSuccess: () => toast({ title: `"${task.title}" restored` }),
    onError: (err) => toast({ title: `Failed to restore "${task.title}"`, description: formatApiError(err), variant: "destructive" }),
    onSettled: () => invalidateTaskQueries(),
  });
  const remove = useMutation<unknown, Error, void, { prev: [readonly unknown[], unknown][] }>({
    mutationFn: async () => {
      if (isTemp) throw new Error("STILL_SAVING");
      return apiRequest("DELETE", `/api/tasks/${task.id}`);
    },
    onMutate: async () => {
      await queryClient.cancelQueries({ queryKey: ["/api/tasks"] });
      const prev = queryClient.getQueriesData({ queryKey: ["/api/tasks"] });
      queryClient.setQueriesData<Task[]>({ queryKey: ["/api/tasks"] }, (old) => (old || []).filter(t => t.id !== task.id));
      showUndoToast({ title: `"${task.title}" deleted`, onUndo: () => restore.mutate() });
      return { prev };
    },
    onError: (err, _v, ctx) => {
      for (const [key, data] of ctx?.prev ?? []) queryClient.setQueryData(key, data);
      toast({ title: `Failed to delete "${task.title}"`, description: formatApiError(err), variant: "destructive" });
    },
    onSettled: () => invalidateTaskQueries(),
  });
  // Skip ONE date of a routine (O1: a mark on that date; the series keeps its
  // schedule) — the occurrence route applies it to the stored row (O3).
  const skip = useMutation<unknown, Error, void>({
    mutationFn: () => apiRequest("POST", `/api/tasks/${task.id}/occurrence`, { action: "skip", date: scheduled }),
    onSuccess: () => {
      invalidateTaskQueries();
      toast({ title: `"${task.title}": skipped ${formatStoredDate(scheduled) || scheduled}`, description: "Only that date — the routine keeps its schedule." });
      onDone();
    },
    onError: (err) => toast({ title: `Couldn't skip "${task.title}"`, description: formatApiError(err), variant: "destructive" }),
  });

  return (
    <div className="flex flex-wrap items-center gap-2 border-t border-border pt-3" data-testid="task-editor-actions">
      {repeating && scheduled && task.status !== "done" && (
        <Button type="button" variant="outline" size="sm" onClick={() => skip.mutate()} disabled={skip.isPending || isTemp} data-testid={`button-skip-task-${task.id}`}>
          <SkipForward className="h-3.5 w-3.5 mr-1" /> Skip {formatStoredDate(scheduled) || scheduled}
        </Button>
      )}
      {linked && (
        <Button type="button" variant="outline" size="sm" onClick={() => { onDone(); hashNavigate(`/profiles/${linked.id}`); }} data-testid={`menu-open-linked-${task.id}`}>
          <ExternalLink className="h-3.5 w-3.5 mr-1" /> Open {linked.name}
        </Button>
      )}
      <Button type="button" variant="ghost" size="sm" className="ml-auto text-destructive hover:text-destructive"
        onClick={() => setConfirmOpen(true)} disabled={remove.isPending} data-testid={`button-delete-task-${task.id}`}>
        <Trash2 className="h-3.5 w-3.5 mr-1" /> Delete
      </Button>
      <AlertDialog open={confirmOpen} onOpenChange={setConfirmOpen}>
        <AlertDialogContent data-testid={`alert-delete-task-${task.id}`}>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete "{task.title}"?</AlertDialogTitle>
            <AlertDialogDescription>
              {repeating ? "This deletes the routine — every future date. To miss just one date, use Skip." : "This task will be deleted."} You can undo this briefly after deletion.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => { remove.mutate(); onDone(); }}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
              data-testid="button-confirm-delete-task"
            >
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

// ── Tasks Page ───────────────────────────────────────────────────────────────

export default function TasksPage() {
  useEffect(() => { document.title = "Tasks — Portol"; }, []);
  const [createOpen, setCreateOpen] = useState(false);
  // A new task whose save failed after its form closed comes back here and
  // reopens the form holding it; closing the form (Save or Cancel) drops it.
  const [failedDraft, setFailedDraft] = useState<TaskDraft | null>(null);
  // Rules 23/24: `?highlight=task:<id>` (a search result, a chat receipt, a
  // calendar tap, a dashboard row — lib/open-tasks) scrolls to and flashes
  // that task's row. The board opens on All for it, so the row is there.
  const [highlighting] = useState(() => typeof window !== "undefined" && /[?&]highlight=task:/.test(window.location.hash || ""));
  useRecordHighlight("task");
  // QA Bug 7: when the command palette sends us here with ?new=1, auto-open
  // the New Task dialog so the "New task" command actually creates instead of
  // just navigating. The query lives in the hash (#/tasks?new=1).
  useEffect(() => {
    const hash = window.location.hash || "";
    const q = hash.includes("?") ? hash.split("?")[1] : "";
    if (q && new URLSearchParams(q).get("new") === "1") {
      setCreateOpen(true);
      const cleaned = hash.split("?")[0];
      window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}${cleaned}`);
    }
  }, []);
  const [editTask, setEditTask] = useState<Task | null>(null);
  // The app-wide profile scope (useProfileScope), applied with the shared
  // rule (passesProfileFilter); a scope that hides tasks says so (Rule 4).
  const { mode: filterMode, selectedIds: filterIds, selectedNames: filterNames } = useProfileScope();

  // The WHOLE task list, scoped below — so the page can say how many rows the
  // scope hides instead of reading as "nothing on your list".
  const { data: tasks, isLoading, error, refetch } = useQuery<Task[]>({
    queryKey: ["/api/tasks", "everyone"],
    queryFn: () => apiRequest("GET", withFullLimit("/api/tasks")).then(r => r.json()),
  });
  const { data: allProfiles = [] } = useQuery<Profile[]>({
    queryKey: ["/api/profiles"],
    queryFn: () => apiRequest("GET", "/api/profiles").then(r => r.json()),
  });
  // Today's habits share the Today list (owner's design). Their own list, the
  // one the Habits screens read; a failure is said on the board (Rule 7).
  const habitsQuery = useQuery<any[]>({
    queryKey: ["/api/habits", "everyone"],
    queryFn: () => apiRequest("GET", "/api/habits").then(r => r.json()),
  });
  const scopeCtx = useProfileFilterCtx(filterIds, allProfiles);

  const todayStr = getUserToday(BROWSER_TIMEZONE);
  // A migrated reminder whose series has already ended is a closed chapter
  // (shared/legacy-reminder-tasks, F-29).
  const liveTasks = useMemo<Task[] | undefined>(
    () => (tasks ? tasks.filter(t => !isRetiredMigratedReminderTask(t, todayStr)) : undefined),
    [tasks, todayStr],
  );
  const scopeActive = filterMode === "selected" && filterIds.length > 0;
  const visibleTasks = useMemo<Task[]>(() => {
    if (!liveTasks) return [];
    if (!scopeActive) return liveTasks;
    return liveTasks.filter(t => passesProfileFilter(t.linkedProfiles, scopeCtx));
  }, [liveTasks, scopeActive, scopeCtx]);
  const visibleHabits = useMemo(() => {
    const list = Array.isArray(habitsQuery.data) ? habitsQuery.data : undefined;
    if (!list) return undefined;
    return scopeActive ? list.filter((h: any) => passesProfileFilter(h.linkedProfiles, scopeCtx)) : list;
  }, [habitsQuery.data, scopeActive, scopeCtx]);
  const totalTasks = liveTasks?.length ?? 0;
  const hiddenByScope = scopeActive ? totalTasks - visibleTasks.length : 0;
  const scopeLabels = scopeActive ? [scopeLabel(filterNames, filterMode, filterIds.length)] : [];
  const profilesById = useMemo(() => new Map(allProfiles.map(p => [p.id, p])), [allProfiles]);

  if (isLoading) {
    return (
      <div className="p-4 space-y-3">
        <Skeleton className="h-8 w-48 rounded-full" />
        <BubbleSkeletonGrid count={4} rows={2} height={140} className="grid-cols-1 sm:grid-cols-2" />
      </div>
    );
  }

  if (error) return (
    <div className="p-4 text-center">
      <AlertCircle className="h-8 w-8 text-destructive mx-auto mb-2" />
      <p className="text-sm text-destructive">Failed to load data</p>
      <Button variant="outline" size="sm" className="mt-2" onClick={() => refetch()}>Retry</Button>
    </div>
  );

  return (
    <PageContainer testId="page-tasks">
      <PageHeader
        title={<span className="text-2xl">Tasks</span>}
        subtitle={<span className="text-xs">Task Command Center</span>}
        icon={CheckCircle2}
        accent={TASKS_ACCENT}
        backHref="/dashboard"
        actions={
          <Button size="sm" onClick={() => setCreateOpen(true)} data-testid="button-new-task">
            <Plus className="h-3.5 w-3.5 mr-1" /> New Task
          </Button>
        }
      />

      {/* "I want to…": the quick add. */}
      <QuickAddTask />

      <div className="min-w-0">
        <MultiProfileFilter onChange={() => {}} compact />
      </div>

      {hiddenByScope > 0 && visibleTasks.length > 0 && (
        <ActiveFilterNotice
          shown={visibleTasks.length}
          total={totalTasks}
          noun={TASK_NOUN}
          labels={scopeLabels}
          onClear={() => setFilterEveryone()}
          testId="tasks-scope-notice"
        />
      )}

      {visibleTasks.length === 0 && hiddenByScope > 0 ? (
        <FilteredEmptyState
          total={hiddenByScope}
          noun={TASK_NOUN}
          labels={scopeLabels}
          onClear={() => setFilterEveryone()}
          testId="tasks-scope-empty"
        />
      ) : visibleTasks.length === 0 && !(visibleHabits && visibleHabits.length) ? (
        <EmptyState scope="none"
          icon={ListTodo}
          accent={TASKS_ACCENT}
          label="Nothing on your list"
          hint="Add a task here, or just tell Portol in chat — “remind me to renew the registration”."
          ctaLabel="Create your first task"
          onCta={() => setCreateOpen(true)}
        />
      ) : (
        <TaskBoard
          tasks={visibleTasks}
          habits={visibleHabits}
          habitsFailed={habitsQuery.isError}
          profilesById={profilesById}
          today={todayStr}
          onEdit={setEditTask}
          initialTab={highlighting ? "all" : "today"}
          scopeHidden={hiddenByScope > 0 ? { count: hiddenByScope, label: scopeLabels[0] ?? "profile", onClear: () => setFilterEveryone() } : null}
        />
      )}

      {createOpen && (
        <TaskDialog
          key={failedDraft ? `draft-${failedDraft.title}` : "new"}
          open={createOpen}
          onClose={() => { setCreateOpen(false); setFailedDraft(null); }}
          draft={failedDraft}
          onCreateFailed={(d) => { setFailedDraft(d); setCreateOpen(true); }}
        />
      )}

      {editTask && (
        <TaskDialog open={!!editTask} onClose={() => setEditTask(null)} task={editTask} />
      )}
    </PageContainer>
  );
}
