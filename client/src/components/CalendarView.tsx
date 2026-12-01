import { changedFieldsOnly } from "@shared/field-patch";
import { bareDateOf } from "@shared/date-rules";
import { GridDetailHost } from "@/components/calendar/GridDetailHost";
import { liveTimelineItem } from "@/lib/calendar-live-item";
import { formatApiError } from "@/lib/formatError";
import { setEventOccurrence } from "@/lib/event-occurrence";
import { Skeleton } from "@/components/ui/skeleton";
import { StuckLoadingGuard } from "@/components/StuckLoadingGuard";
import { useState, useMemo, useEffect, useRef, type CSSProperties } from "react";
import { revealAgendaPanel } from "@/components/calendar/reveal-agenda";
import { groupProfilesForLinking, ownerCandidates } from "@shared/profile-link-groups";
import { useActiveCreateProfileId } from "@/hooks/useProfileScope";
import { useLocation } from "wouter";
import { useQuery, useMutation, keepPreviousData } from "@tanstack/react-query";
import { queryClient, apiRequest } from "@/lib/queryClient";
import { invalidateDomains } from "@/lib/cache-bus";
import { stopProp } from "@/lib/event-utils";
import { normalizeFilter } from "@/lib/filter-utils";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
  DialogDescription,
} from "@/components/ui/dialog";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useToast } from "@/hooks/use-toast";
import {
  Calendar as CalendarIcon, CalendarDays, ChevronLeft, ChevronRight, Plus,
  Clock, MapPin, Repeat, Trash2, Pencil, X,
  ListTodo, Flame, CreditCard, Users, FileText,
  CheckSquare, ChevronDown, RefreshCw, CheckCircle2, Settings2,
  Banknote, Cake, Heart, Stethoscope, Wrench,
  SlidersHorizontal, Check, Circle, CalendarCheck,
} from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import CalendarManagerPanel from "@/components/CalendarManagerPanel";
import { WeekdayPicker, isCustomDaySet, seedDaySet, CUSTOM_DAYS_VALUE } from "@/components/recurring/WeekdayPicker";
import type {
  CalendarTimelineItem, CalendarEvent, EventCategory, Profile,
} from "@shared/schema";
import { EVENT_CATEGORY_COLORS } from "@shared/schema";
import { KIND_LABELS, calendarItemLabel, calendarSourceKind } from "@shared/calendar-occurrences";
import { isInScope, selfIdsFrom, withAncestorOwnerIds } from "@shared/scope";
import { isOfferablePerson } from "@shared/entity-classify";
import { addDaysISO } from "@shared/date-math";
import { canonicalTimelineWindow } from "@shared/calendar-window";
import { routeForEntity } from "@shared/entity-routes";
import { flashRecordElement } from "@/hooks/useRecordHighlight";

// ─── Helpers ──────────────────────────────────────────────────────────────────

function toLocalDateStr(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function getMonthDays(year: number, month: number) {
  const firstDay = new Date(year, month, 1);
  const lastDay = new Date(year, month + 1, 0);
  const startPad = firstDay.getDay(); // 0=Sun
  const totalDays = lastDay.getDate();
  
  const days: { date: string; dayNum: number; isCurrentMonth: boolean }[] = [];
  
  // Pad from previous month
  const prevMonth = new Date(year, month, 0);
  for (let i = startPad - 1; i >= 0; i--) {
    const d = prevMonth.getDate() - i;
    const dt = new Date(year, month - 1, d);
    days.push({
      date: toLocalDateStr(dt),
      dayNum: d,
      isCurrentMonth: false,
    });
  }

  // Current month days
  for (let d = 1; d <= totalDays; d++) {
    const dt = new Date(year, month, d);
    days.push({
      date: toLocalDateStr(dt),
      dayNum: d,
      isCurrentMonth: true,
    });
  }

  // Pad from next month
  // Only as many weeks as the month touches (5 for most months, 4 or 6 for a
  // few): a sixth row of next month's days was a row of nothing.
  const remaining = (7 - (days.length % 7)) % 7;
  for (let d = 1; d <= remaining; d++) {
    const dt = new Date(year, month + 1, d);
    days.push({
      date: toLocalDateStr(dt),
      dayNum: d,
      isCurrentMonth: false,
    });
  }
  
  return days;
}

function fmtMonthYear(year: number, month: number) {
  return new Date(year, month).toLocaleDateString("en-US", {
    month: "long",
    year: "numeric",
  });
}

/** Convert "18:00" → "6 PM", "08:30" → "8:30 AM" */
function fmt12(time: string | undefined): string {
  if (!time) return '';
  const [hStr, mStr] = time.split(':');
  const h = parseInt(hStr, 10);
  const m = parseInt(mStr || '0', 10);
  if (isNaN(h)) return time;
  const ampm = h >= 12 ? 'PM' : 'AM';
  const h12 = h % 12 || 12;
  return m === 0 ? `${h12} ${ampm}` : `${h12}:${String(m).padStart(2,'0')} ${ampm}`;
}

function fmtDateFull(dateStr: string) {
  return new Date(dateStr + "T12:00:00").toLocaleDateString("en-US", {
    weekday: "long",
    month: "long",
    day: "numeric",
    year: "numeric",
  });
}

const TYPE_ICONS: Record<string, any> = {
  event: CalendarIcon,
  task: ListTodo,
  habit: Flame,
  obligation: CreditCard,
};

const TYPE_LABELS: Record<string, string> = {
  event: "Event",
  task: "Task",
  habit: "Habit",
  obligation: "Bill Due",
};

// Rule 37: an item is labelled and iconed by what it CAME FROM (item.sourceType,
// stamped by the timeline builders; legacy rows fall back to meta.kind), so a
// paycheck reads "Income", a birthday "Birthday", a licence "Document
// Expiration" — never all "Event". TYPE_* above are the coarse fallback.
const SOURCE_ICONS: Record<string, any> = {
  income: Banknote,
  birthday: Cake,
  anniversary: Heart,
  appointment: Stethoscope,
  maintenance: Wrench,
  document: FileText,
  expiration: FileText,
  renewal: FileText,
  bill: CreditCard,
  liability: CreditCard,
  subscription: CreditCard,
  payment: CreditCard,
  task: ListTodo,
  habit: Flame,
  event: CalendarIcon,
};
const itemIcon = (item: { type: string; sourceType?: string | null; meta?: Record<string, any> }) =>
  SOURCE_ICONS[calendarSourceKind(item)] || TYPE_ICONS[item.type] || CalendarIcon;
const itemLabel = (item: { type: string; sourceType?: string | null; meta?: Record<string, any> }) =>
  calendarItemLabel(item) || TYPE_LABELS[item.type] || "Event";
// The colour an item is drawn in on the day panel: its row, its icon tile.
// One colour per KIND of thing (the legend's four, plus the source kinds that
// have their own icon), as HSL channels for the .cal-item --accent-hsl.
const TYPE_ACCENTS: Record<string, string> = {
  event: "215 92% 62%",
  task: "262 88% 68%",
  obligation: "36 95% 55%",
  habit: "152 72% 48%",
};
const SOURCE_ACCENTS: Record<string, string> = {
  birthday: "270 88% 70%",
  anniversary: "330 85% 66%",
  income: "152 72% 48%",
  appointment: "190 90% 52%",
  maintenance: "25 92% 58%",
  document: "12 88% 62%",
  expiration: "12 88% 62%",
  renewal: "12 88% 62%",
  bill: "36 95% 55%",
  liability: "36 95% 55%",
  subscription: "36 95% 55%",
  payment: "36 95% 55%",
};
const itemAccent = (item: { type: string; sourceType?: string | null; meta?: Record<string, any> }) =>
  SOURCE_ACCENTS[calendarSourceKind(item)] || TYPE_ACCENTS[item.type] || TYPE_ACCENTS.event;
/** The four filterable types, in the legend's colours. */
const TYPE_FILTERS = [
  { key: "event", label: "Events", icon: CalendarIcon, accent: TYPE_ACCENTS.event },
  { key: "task", label: "Tasks", icon: Check, accent: TYPE_ACCENTS.task },
  { key: "obligation", label: "Bills", icon: CreditCard, accent: TYPE_ACCENTS.obligation },
  { key: "habit", label: "Habits", icon: Heart, accent: TYPE_ACCENTS.habit },
] as const;
const RECURRENCE_LABELS: Record<string, string> = {
  daily: "Daily", weekdays: "Weekdays", weekends: "Weekends", weekly: "Weekly",
  biweekly: "Every 2 weeks", monthly: "Monthly", quarterly: "Quarterly", yearly: "Yearly", annual: "Yearly",
};
/** "Bill · $2,400", "Birthday · Yearly", "Task · Weekly": what the thing is, then its one fact. */
function itemSubtitle(item: CalendarTimelineItem): string {
  const parts = [itemLabel(item)];
  // A task with no due date sits on the day it was added; say so, or that day
  // reads as a due date the task does not have.
  if (isUndatedTask(item)) parts.push("No due date");
  const amount = Number(item.meta?.amount);
  if (Number.isFinite(amount) && amount > 0) {
    parts.push(amount.toLocaleString("en-US", { style: "currency", currency: "USD", maximumFractionDigits: amount % 1 === 0 ? 0 : 2 }));
  }
  const rec = RECURRENCE_LABELS[String(item.meta?.recurrence ?? item.meta?.frequency ?? "")];
  if (rec) parts.push(rec);
  if (item.location) parts.push(item.location);
  return parts.join(" · ");
}
/** A task the timeline placed on its creation day because it has no due date. */
const isUndatedTask = (item: { type: string; meta?: Record<string, any> }) =>
  item.type === "task" && item.meta?.undated === true;
const isRecurring = (item: CalendarTimelineItem) => {
  const r = String(item.meta?.recurrence ?? "");
  return !!r && r !== "none" && r !== "once";
};
/** Things that get done (and so show a done / not-done mark). */
const isCompletable = (item: CalendarTimelineItem) =>
  item.type === "task" || item.type === "obligation" || item.type === "habit";
function fmtDateShort(dateStr: string) {
  return new Date(dateStr + "T12:00:00").toLocaleDateString("en-US", {
    weekday: "short", month: "short", day: "numeric", year: "numeric",
  });
}

const kindLabel = (kind: unknown) => (KIND_LABELS as Record<string, string>)[String(kind)] ?? String(kind);

const CATEGORY_LABELS: Record<EventCategory, string> = {
  personal: "Personal",
  work: "Work",
  health: "Health",
  finance: "Finance",
  family: "Family",
  social: "Social",
  travel: "Travel",
  education: "Education",
  other: "Other",
};

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const TYPE_COLORS: Record<string, string> = {
  event: "#4F98A3", task: "#E5A545", obligation: "#C75B5B",
  habit: "#8B5CF6", goal: "#10B981", tracker: "#6366F1",
};

// ─── Event Create/Edit Dialog ──────────────────────────────────────────────────

interface EventFormData {
  title: string;
  date: string;
  time: string;
  endTime: string;
  allDay: boolean;
  description: string;
  location: string;
  category: EventCategory;
  recurrence: string;
  recurrenceEnd: string;
  linkedProfiles: string[];
}

function EventFormDialog({
  open,
  onClose,
  initial,
  eventId,
  defaultDate,
  onSaved,
}: {
  open: boolean;
  onClose: () => void;
  initial?: Partial<EventFormData>;
  eventId?: string;
  defaultDate?: string;
  /** Fired once when the form is submitted — lets a caller chain a follow-up
   *  write (e.g. skip the original occurrence after "edit just this date"). */
  onSaved?: () => void;
}) {
  const { toast } = useToast();
  const isEdit = !!eventId;
  const todayStr = toLocalDateStr(new Date());

  // Captured ONCE, like `form` below: the submit handler closes the dialog
  // right after `mutate`, and the mutation runs after the re-render in which
  // `initial` is already gone — re-deriving the seed there would diff the
  // form against blanks and send nearly everything again.
  const [seededForm] = useState<EventFormData>(() => ({
    title: initial?.title ?? "",
    date: initial?.date ?? defaultDate ?? todayStr,
    time: initial?.time ?? "",
    endTime: initial?.endTime ?? "",
    allDay: initial?.allDay ?? false,
    description: initial?.description ?? "",
    location: initial?.location ?? "",
    category: initial?.category ?? "personal",
    recurrence: initial?.recurrence ?? "none",
    recurrenceEnd: initial?.recurrenceEnd ?? "",
    linkedProfiles: initial?.linkedProfiles ?? [],
  }));
  const [form, setForm] = useState<EventFormData>(seededForm);

  const { data: profiles = [] } = useQuery<Profile[]>({
    queryKey: ["/api/profiles"],
  });

  // WHO the event is for (QA 2026-09-18 F-31). The owner is linkedProfiles[0]
  // — the same slot every server reader treats as the owner — and defaults,
  // for a NEW event, to the profile active in the global scope, exactly as
  // the task dialog does. Extra "link to" chips fill the rest of the list.
  const activeCreateProfileId = useActiveCreateProfileId(profiles);
  useEffect(() => {
    if (isEdit || !activeCreateProfileId) return;
    setForm(f => (f.linkedProfiles.length === 0 ? { ...f, linkedProfiles: [activeCreateProfileId] } : f));
  }, [activeCreateProfileId, isEdit]);
  const ownerId = form.linkedProfiles[0] ?? "";
  const owners = ownerCandidates(profiles);
  const setOwner = (id: string) => setForm(f => ({
    ...f,
    linkedProfiles: [id, ...f.linkedProfiles.filter(p => p !== id && p !== f.linkedProfiles[0])],
  }));
  const linkGroups = groupProfilesForLinking(profiles.filter(p => p.id !== ownerId));

  const mutation = useMutation<any, Error, void, { prevEvents: [readonly unknown[], unknown][]; prevTimeline: [readonly unknown[], unknown][]; tempId: string }>({
    mutationFn: async () => {
      const buildPayload = (f: EventFormData) => {
        const p: any = {
          title: f.title,
          date: f.date,
          allDay: f.allDay,
          category: f.category,
          recurrence: f.recurrence,
          // "Recurring events go forever" fix: an optional last date the series
          // generates occurrences for. Cleared automatically for one-offs.
          recurrenceEnd: f.recurrence !== "none" && f.recurrenceEnd ? f.recurrenceEnd : undefined,
          linkedProfiles: f.linkedProfiles,
          source: "manual",
        };
        if (!f.allDay && f.time) p.time = f.time;
        if (!f.allDay && f.endTime) p.endTime = f.endTime;
        if (f.description) p.description = f.description;
        if (f.location) p.location = f.location;
        return p;
      };
      const payload: any = buildPayload(form);

      if (isEdit) {
        // Only what the user changed: the whole form used to go back, so the
        // location another device set while this dialog sat open was
        // reverted to the value the form was seeded with.
        const patch = changedFieldsOnly(buildPayload(seededForm), payload);
        const res = await apiRequest("PATCH", `/api/events/${eventId}`, patch);
        return res.json();
      } else {
        const res = await apiRequest("POST", "/api/events", payload);
        return res.json();
      }
    },
    onMutate: async () => {
      // Optimistic update for BOTH create and edit: patch the matching event in
      // every cached list immediately so the calendar reflects the change before
      // the round-trip completes. On edit we don't add a temp row — we mutate
      // the existing one in place by id.
      const tempId = `temp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      await queryClient.cancelQueries({ queryKey: ["/api/events"] });
      await queryClient.cancelQueries({ queryKey: ["/api/calendar/timeline"] });
      const prevEvents = queryClient.getQueriesData({ queryKey: ["/api/events"] });
      const prevTimeline = queryClient.getQueriesData({ queryKey: ["/api/calendar/timeline"] });
      if (isEdit && eventId) {
        // Patch existing event in caches.
        const patch: any = {
          title: form.title,
          date: form.date,
          allDay: form.allDay,
          category: form.category,
          recurrence: form.recurrence,
          linkedProfiles: form.linkedProfiles,
          time: !form.allDay && form.time ? form.time : null,
          endTime: !form.allDay && form.endTime ? form.endTime : null,
          description: form.description || null,
          location: form.location || null,
        };
        queryClient.setQueriesData<any[]>({ queryKey: ["/api/events"] }, (old) =>
          Array.isArray(old) ? old.map((e: any) => e?.id === eventId ? { ...e, ...patch } : e) : old
        );
        queryClient.setQueriesData<any>({ queryKey: ["/api/calendar/timeline"] }, (old: any) => {
          if (!old) return old;
          const patchItem = (it: any) => (it && it.sourceId === eventId && (it.type === "event" || it.kind === "event"))
            ? { ...it, ...patch }
            : it;
          if (Array.isArray(old)) return old.map(patchItem);
          if (Array.isArray(old.items)) return { ...old, items: old.items.map(patchItem) };
          return old;
        });
        return { prevEvents, prevTimeline, tempId };
      }
      const tempEvent: any = {
        id: tempId,
        title: form.title,
        date: form.date,
        allDay: form.allDay,
        category: form.category,
        recurrence: form.recurrence,
        linkedProfiles: form.linkedProfiles,
        source: "manual",
        time: !form.allDay && form.time ? form.time : null,
        endTime: !form.allDay && form.endTime ? form.endTime : null,
        description: form.description || null,
        location: form.location || null,
        _optimistic: true,
      };
      // Append to events lists (create only)
      queryClient.setQueriesData<any[]>({ queryKey: ["/api/events"] }, (old) =>
        Array.isArray(old) ? [...old, tempEvent] : old
      );
      // Append a timeline item that matches CalendarTimelineItem shape
      const tempTimelineItem: any = {
        id: tempId,
        sourceId: tempId,
        type: "event",
        title: form.title,
        date: form.date,
        time: !form.allDay && form.time ? form.time : null,
        endTime: !form.allDay && form.endTime ? form.endTime : null,
        allDay: form.allDay,
        category: form.category,
        linkedProfiles: form.linkedProfiles,
        location: form.location || null,
        description: form.description || null,
        _optimistic: true,
      };
      queryClient.setQueriesData<any[]>({ queryKey: ["/api/calendar/timeline"] }, (old) =>
        Array.isArray(old) ? [...old, tempTimelineItem] : old
      );
      return { prevEvents, prevTimeline, tempId };
    },
    onSuccess: () => {
      // Cache bus, as the delete path already does: it also covers
      // /api/date-rules and the bootstrap seed, and reaches other open tabs.
      void invalidateDomains("events", "dashboard");
      queryClient.invalidateQueries({ queryKey: ["/api/cashflow"] });
    },
    onError: (err: Error, _vars, ctx) => {
      // Rollback optimistic insert
      if (ctx?.prevEvents) {
        for (const [key, data] of ctx.prevEvents) queryClient.setQueryData(key, data);
      }
      if (ctx?.prevTimeline) {
        for (const [key, data] of ctx.prevTimeline) queryClient.setQueryData(key, data);
      }
      toast({ title: isEdit ? "Failed to update event" : "Failed to create event", description: formatApiError(err), variant: "destructive" });
    },
  });

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!form.title.trim() || !form.date) return;
    mutation.mutate();
    onSaved?.();
    // Confirm INSTANTLY, matching the optimistic cache update — waiting for
    // the server roundtrip left no visible confirmation on slow links, and
    // testers retried into duplicates (2026-07-29 report). A failure still
    // surfaces via the error toast + rollback.
    toast({ title: isEdit ? `"${form.title}" updated` : `"${form.title}" created`, description: form.date ? new Date(form.date + "T12:00").toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" }) : undefined });
    // Close dialog immediately for snappy UX (optimistic update already in cache)
    onClose();
  };

  const toggleProfile = (id: string) => {
    setForm(f => ({
      ...f,
      linkedProfiles: f.linkedProfiles.includes(id)
        ? f.linkedProfiles.filter(p => p !== id)
        : [...f.linkedProfiles, id],
    }));
  };

  return (
    <Dialog open={open} onOpenChange={o => { if (!o) onClose(); }}>
      <DialogContent className="max-w-md max-h-[85dvh] overflow-y-auto" data-testid={isEdit ? "dialog-edit-event" : "dialog-add-event"}>
        <DialogHeader>
          <DialogTitle>{isEdit ? "Edit Event" : "New Event"}</DialogTitle>
        </DialogHeader>
        <form onSubmit={handleSubmit} className="space-y-4">
          {/* Title */}
          <div className="space-y-1.5">
            <Label htmlFor="ev-title">Title</Label>
            <Input
              id="ev-title"
              value={form.title}
              onChange={e => setForm(f => ({ ...f, title: e.target.value }))}
              placeholder="Event title"
              required
              data-testid="input-event-title"
            />
          </div>

          {/* Category */}
          <div className="space-y-1.5">
            <Label>Category</Label>
            <div className="flex flex-wrap gap-1.5">
              {(Object.keys(CATEGORY_LABELS) as EventCategory[]).slice().sort((a, b) => (CATEGORY_LABELS[a as EventCategory] || '').localeCompare(CATEGORY_LABELS[b as EventCategory] || '')).map(cat => (
                <button
                  key={cat}
                  type="button"
                  className={`px-2.5 py-1 rounded-full text-xs font-medium border transition-all ${
                    form.category === cat
                      ? "border-transparent text-white"
                      : "border-border text-muted-foreground hover:border-foreground/30"
                  }`}
                  style={form.category === cat ? { backgroundColor: EVENT_CATEGORY_COLORS[cat] } : {}}
                  onClick={() => setForm(f => ({ ...f, category: cat }))}
                  data-testid={`btn-category-${cat}`}
                >
                  {CATEGORY_LABELS[cat]}
                </button>
              ))}
            </div>
          </div>

          {/* All Day Toggle */}
          <div className="flex items-center gap-2">
            <Switch
              id="ev-allday"
              checked={form.allDay}
              onCheckedChange={v => setForm(f => ({ ...f, allDay: v }))}
              data-testid="switch-allday"
            />
            <Label htmlFor="ev-allday">All day event</Label>
          </div>

          {/* Date + Time */}
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <Label htmlFor="ev-date">Date</Label>
              <Input
                id="ev-date"
                type="date"
                value={form.date}
                onChange={e => setForm(f => ({ ...f, date: e.target.value }))}
                required
                data-testid="input-event-date"
              />
            </div>
            {!form.allDay && (
              <div className="space-y-1.5">
                <Label htmlFor="ev-time">Start Time</Label>
                <Input
                  id="ev-time"
                  type="time"
                  value={form.time}
                  onChange={e => setForm(f => ({ ...f, time: e.target.value }))}
                  data-testid="input-event-time"
                />
              </div>
            )}
          </div>

          {!form.allDay && (
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <Label htmlFor="ev-endtime">End Time</Label>
                <Input
                  id="ev-endtime"
                  type="time"
                  value={form.endTime}
                  onChange={e => setForm(f => ({ ...f, endTime: e.target.value }))}
                  data-testid="input-event-endtime"
                />
              </div>
              <div />
            </div>
          )}

          {/* Location */}
          <div className="space-y-1.5">
            <Label htmlFor="ev-location">Location</Label>
            <Input
              id="ev-location"
              value={form.location}
              onChange={e => setForm(f => ({ ...f, location: e.target.value }))}
              placeholder="Optional location"
              data-testid="input-event-location"
            />
          </div>

          {/* Description */}
          <div className="space-y-1.5">
            <Label htmlFor="ev-desc">Description</Label>
            <Textarea
              id="ev-desc"
              value={form.description}
              onChange={e => setForm(f => ({ ...f, description: e.target.value }))}
              placeholder="Optional details"
              rows={2}
              data-testid="input-event-description"
            />
          </div>

          {/* Recurrence */}
          {/* BUG-CAL-004: Radix Select inside a Dialog occasionally swallowed
              the very first onValueChange when pointerdown+up happened on the
              same frame as the dialog opened. The fix is twofold: ensure the
              underlying value is always present (so SelectValue resolves on
              first paint) and expose stable test ids on each option so QA
              automation can target them directly. */}
          <div className="space-y-1.5">
            <Label htmlFor="ev-recurrence">Repeat</Label>
            <Select
              value={isCustomDaySet(form.recurrence) ? CUSTOM_DAYS_VALUE : (form.recurrence || "none")}
              onValueChange={v => setForm(f => ({
                ...f,
                recurrence: v === CUSTOM_DAYS_VALUE ? seedDaySet(f.date) : v,
              }))}
            >
              <SelectTrigger id="ev-recurrence" data-testid="select-event-recurrence">
                <SelectValue placeholder="Does not repeat" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="none" data-testid="recurrence-option-none">Does not repeat</SelectItem>
                <SelectItem value="daily" data-testid="recurrence-option-daily">Daily</SelectItem>
                <SelectItem value="weekdays" data-testid="recurrence-option-weekdays">Every weekday (Mon–Fri)</SelectItem>
                <SelectItem value="weekends" data-testid="recurrence-option-weekends">Weekends (Sat/Sun)</SelectItem>
                <SelectItem value="weekly" data-testid="recurrence-option-weekly">Weekly</SelectItem>
                <SelectItem value="biweekly" data-testid="recurrence-option-biweekly">Bi-weekly</SelectItem>
                <SelectItem value="monthly" data-testid="recurrence-option-monthly">Monthly</SelectItem>
                <SelectItem value="yearly" data-testid="recurrence-option-yearly">Yearly</SelectItem>
                <SelectItem value={CUSTOM_DAYS_VALUE} data-testid="recurrence-option-custom-days">Specific days…</SelectItem>
              </SelectContent>
            </Select>
            {/* One event for "Mon, Wed and Fri" instead of three separate
                weekly events that have to be edited and cancelled one by one. */}
            {isCustomDaySet(form.recurrence) && (
              <WeekdayPicker
                recurrence={form.recurrence}
                onChange={r => setForm(f => ({ ...f, recurrence: r }))}
                testId="event-weekday-picker"
              />
            )}
          </div>

          {/* Series end date — recurring events used to have no way to stop. */}
          {form.recurrence !== "none" && (
            <div className="space-y-1.5">
              <Label htmlFor="ev-recurrence-end">Ends on <span className="text-muted-foreground font-normal">(optional)</span></Label>
              <Input
                id="ev-recurrence-end"
                type="date"
                value={form.recurrenceEnd}
                min={form.date}
                onChange={e => setForm(f => ({ ...f, recurrenceEnd: e.target.value }))}
                data-testid="input-event-recurrence-end"
              />
              <p className="text-[11px] text-muted-foreground">Leave empty to repeat indefinitely.</p>
            </div>
          )}

          {/* Owner — whose calendar this lands on */}
          {owners.length > 0 && (
            <div className="space-y-1.5">
              <Label htmlFor="ev-owner">For</Label>
              <Select value={ownerId} onValueChange={setOwner}>
                <SelectTrigger id="ev-owner" data-testid="select-event-owner"><SelectValue placeholder="Who is this for?" /></SelectTrigger>
                <SelectContent>
                  {owners.map(p => (
                    <SelectItem key={p.id} value={p.id} data-testid={`event-owner-option-${p.id}`}>
                      {p.type === "self" ? "Me" : p.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          )}

          {/* Link Profiles — grouped and labelled by what each profile is */}
          {linkGroups.length > 0 && (
            <div className="space-y-1.5">
              <Label>Link to Profiles</Label>
              <div className="space-y-1.5 max-h-36 overflow-y-auto" data-testid="event-link-groups">
                {linkGroups.map(g => (
                  <div key={g.id} data-testid={`event-link-group-${g.id}`}>
                    <p className="micro-label mb-0.5">{g.label}</p>
                    <div className="flex flex-wrap gap-1.5">
                      {g.items.map(p => {
                        const linked = form.linkedProfiles.includes(p.id);
                        return (
                          <button
                            key={p.id}
                            type="button"
                            className={`px-2 py-0.5 rounded-md text-xs border transition-all ${
                              linked
                                ? "bg-primary/10 border-primary text-primary"
                                : "border-border text-muted-foreground hover:border-foreground/30"
                            }`}
                            onClick={() => toggleProfile(p.id)}
                            data-testid={`btn-link-profile-${p.id}`}
                          >
                            {linked ? <CheckSquare className="h-3 w-3 inline mr-1" /> : null}
                            {p.type === "self" ? "Me" : p.name}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>Cancel</Button>
            <Button type="submit" disabled={mutation.isPending} data-testid="btn-save-event">
              {mutation.isPending ? "Saving\u2026" : isEdit ? "Save Changes" : "Create Event"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

// ─── Event Detail Popup ────────────────────────────────────────────────────────

// Exported for regression tests (tests/calendar-event-actions.test.tsx), which
// assert that Edit never reaches the delete path and that Delete is confirm-gated.
/** A press on the grid this soon after a form closed is that button's second click. */
export const GRID_PRESS_AFTER_CLOSE_MS = 600;

export function EventDetailDialog({
  open,
  onClose,
  item,
  onEdit,
}: {
  open: boolean;
  onClose: () => void;
  item: CalendarTimelineItem;
  onEdit: () => void;
}) {
  const { toast } = useToast();
  const [, setLocation] = useLocation();
  const [confirmDelete, setConfirmDelete] = useState(false);
  const Icon = itemIcon(item);
  // A single dated occurrence of a recurring bill — deleting it skips that date
  // rather than destroying the whole series.
  const isOccurrence = item.type === "obligation" && !!item.meta?.occurrenceId;

  const { data: profiles = [] } = useQuery<Profile[]>({
    queryKey: ["/api/profiles"],
  });

  // A bill occurrence action (pay / skip) hits the liability's occurrence
  // endpoint via the back-compat shim, then resyncs every finance + calendar
  // surface so the dashboard, cash flow and the bill's own page all update.
  const billOccurrenceAction = async (status: "done" | "skipped") => {
    if (!item.meta?.occurrenceId) return;
    try {
      await apiRequest("POST", `/api/obligation-occurrences/${item.meta.occurrenceId}/status`, { status });
      // Invalidate every surface that reads this occurrence — including the
      // liability's own Schedule & Calendar section (/api/liabilities/:id/
      // schedule) so an action taken here stays in sync with the profile page.
      for (const key of ["/api/calendar/timeline", "/api/obligations", "/api/liabilities", "/api/dashboard-enhanced", "/api/profiles", "/api/stats"]) {
        queryClient.invalidateQueries({ queryKey: [key] });
      }
      toast({ title: status === "done" ? "Marked paid" : "Payment skipped", description: item.title });
      onClose();
    } catch (e: any) {
      toast({ title: "Couldn't update the bill", description: e?.message || "Please try again.", variant: "destructive" });
    }
  };

  const linkedProfileNames = item.linkedProfiles
    .map(id => profiles.find(p => p.id === id)?.name)
    .filter(Boolean);

  // A recurring EVENT needs delete scope — "just this date / this and
  // following / whole series" — like every serious calendar. Before this,
  // deleting one week's Lawn Care silently destroyed the entire series
  // (2026-07-29 tester report).
  const isRecurringEvent = item.type === "event" && !!item.meta?.recurrence && item.meta.recurrence !== "none";
  type DeleteScope = "one" | "future" | "all";
  const deleteMutation = useMutation<void, Error, DeleteScope, { prevTimeline: [readonly unknown[], unknown][]; prevEntity: [readonly unknown[], unknown][]; entityKey: string }>({
    mutationFn: async (scope) => {
      if (item.type === "event") {
        const occDate = String(item.date || "").slice(0, 10);
        if (isRecurringEvent && scope === "one") {
          // Skip just this occurrence — the series survives. Same tag write
          // the Recurring Dates manager uses (shared/recurring-dates).
          // Applied server-side to the stored tags (Rule 7 — no lost updates).
          await setEventOccurrence(item.sourceId, occDate, "skip");
        } else if (isRecurringEvent && scope === "future") {
          // End the series the day before this occurrence; history survives.
          await apiRequest("PATCH", `/api/events/${item.sourceId}`, { recurrenceEnd: addDaysISO(occDate, -1) });
        } else {
          await apiRequest("DELETE", `/api/events/${item.sourceId}`);
        }
      } else if (item.type === "task") {
        await apiRequest("DELETE", `/api/tasks/${item.sourceId}`);
      } else if (item.type === "obligation") {
        // A bill occurrence is ONE date in a recurring series — deleting it here
        // must remove just that calendar entry (skip it), not wipe the entire
        // liability. Skipping goes through the same store the profile's Schedule
        // & Calendar reads, so both views stay in sync. Only a whole-series item
        // (no occurrenceId) deletes the obligation itself.
        if (item.meta?.occurrenceId) {
          await apiRequest("POST", `/api/obligation-occurrences/${item.meta.occurrenceId}/status`, { status: "skipped" });
        } else {
          await apiRequest("DELETE", `/api/obligations/${item.sourceId}`);
        }
      }
    },
    onMutate: async (scope) => {
      // Optimistically remove from the timeline + the underlying entity list so
      // the dialog can close and the row vanishes instantly.
      const entityKey = item.type === "event" ? "/api/events" : item.type === "task" ? "/api/tasks" : "/api/obligations";
      await queryClient.cancelQueries({ queryKey: ["/api/calendar/timeline"] });
      await queryClient.cancelQueries({ queryKey: [entityKey] });
      const prevTimeline = queryClient.getQueriesData({ queryKey: ["/api/calendar/timeline"] });
      const prevEntity = queryClient.getQueriesData({ queryKey: [entityKey] });
      // For a single occurrence, drop only that dated entry; scoped recurring-
      // event deletes drop this date / this date forward; otherwise drop every
      // timeline row sourced from the deleted entity.
      const occId = item.type === "obligation" ? item.meta?.occurrenceId : undefined;
      const occDate = String(item.date || "").slice(0, 10);
      const dropFromTimeline = (it: any) => {
        if (!it) return false;
        if (occId) return it.meta?.occurrenceId !== occId;
        if (it.sourceId !== item.sourceId) return true;
        if (isRecurringEvent && scope === "one") return String(it.date || "").slice(0, 10) !== occDate;
        if (isRecurringEvent && scope === "future") return String(it.date || "").slice(0, 10) < occDate;
        return false;
      };
      queryClient.setQueriesData<any>({ queryKey: ["/api/calendar/timeline"] }, (old: any) => {
        if (!old) return old;
        if (Array.isArray(old)) return old.filter(dropFromTimeline);
        if (Array.isArray(old.items)) return { ...old, items: old.items.filter(dropFromTimeline) };
        return old;
      });
      // Skipping a single occurrence / ending a series must NOT remove the
      // parent record from the entity list — only a full delete does.
      if (!occId && !(isRecurringEvent && scope !== "all")) {
        queryClient.setQueriesData<any[]>({ queryKey: [entityKey] }, (old) =>
          Array.isArray(old) ? old.filter((e: any) => e.id !== item.sourceId) : old
        );
      }
      return { prevTimeline, prevEntity, entityKey };
    },
    onSuccess: (_data, scope) => {
      // Cache bus (not bare queryClient calls) so the dashboard's Upcoming
      // section — and every OTHER open tab, via the bus's BroadcastChannel —
      // refreshes from this delete without a hard reload.
      void invalidateDomains("events", "tasks", "obligations", "liabilities", "dashboard");
      queryClient.invalidateQueries({ queryKey: ["/api/cashflow"] });
      toast({
        title: item.type === "obligation" && item.meta?.occurrenceId
          ? `Removed ${item?.title || "occurrence"} on ${fmtDateFull(item.date)}`
          : isRecurringEvent && scope === "one"
            ? `Removed ${item?.title || "event"} on ${fmtDateFull(item.date)} — series unchanged`
          : isRecurringEvent && scope === "future"
            ? `"${item?.title || "Series"}" ended before ${fmtDateFull(item.date)}`
          : `"${item?.title || "Item"}" deleted`,
      });
    },
    onError: (err: Error, _v, ctx) => {
      if (ctx?.prevTimeline) { for (const [k, d] of ctx.prevTimeline) queryClient.setQueryData(k, d); }
      if (ctx?.prevEntity) { for (const [k, d] of ctx.prevEntity) queryClient.setQueryData(k, d); }
      toast({ title: `Failed to delete "${item?.title || "item"}"`, description: formatApiError(err), variant: "destructive" });
    },
  });

  // The variable is the state being ASKED for. `item` follows the live
  // timeline, so by the time the write lands it has already flipped; reading
  // `item.completed` then announced a completion as "reopened".
  const toggleTaskMutation = useMutation<any, Error, boolean, { prevTimeline: [readonly unknown[], unknown][]; prevTasks: [readonly unknown[], unknown][] }>({
    mutationFn: async (newCompleted) => {
      const newStatus = newCompleted ? "done" : "todo";
      const res = await apiRequest("PATCH", `/api/tasks/${item.sourceId}`, { status: newStatus });
      return res.json();
    },
    onMutate: async (newCompleted) => {
      // Optimistically flip the calendar timeline item & the underlying task
      await queryClient.cancelQueries({ queryKey: ["/api/calendar/timeline"] });
      await queryClient.cancelQueries({ queryKey: ["/api/tasks"] });
      const prevTimeline = queryClient.getQueriesData<any>({ queryKey: ["/api/calendar/timeline"] });
      const prevTasks = queryClient.getQueriesData<any>({ queryKey: ["/api/tasks"] });
      const newStatus = newCompleted ? "done" : "todo";
      // Calendar timeline: items can live under .items or be the array itself
      queryClient.setQueriesData<any>({ queryKey: ["/api/calendar/timeline"] }, (old: any) => {
        if (!old) return old;
        // Only THIS occurrence: a repeating task's other dates stay to do.
        const flip = (it: any) => (it && it.id === item.id && (it.kind === "task" || it.type === "task") ? { ...it, completed: newCompleted, meta: { ...(it.meta || {}), status: newStatus } } : it);
        if (Array.isArray(old)) return old.map(flip);
        if (Array.isArray(old.items)) return { ...old, items: old.items.map(flip) };
        return old;
      });
      // Tasks list
      queryClient.setQueriesData<any[]>({ queryKey: ["/api/tasks"] }, (old) =>
        (old || []).map((t: any) => (t.id === item.sourceId ? { ...t, status: newStatus, completed: newCompleted } : t))
      );
      return { prevTimeline, prevTasks };
    },
    onSuccess: (_d, newCompleted) => {
      toast({ title: newCompleted ? `"${item.title}" completed` : `"${item.title}" reopened` });
    },
    onError: (err: Error, _v: any, ctx: any) => {
      if (ctx?.prevTimeline) { for (const [k, d] of ctx.prevTimeline) queryClient.setQueryData(k, d); }
      if (ctx?.prevTasks) { for (const [k, d] of ctx.prevTasks) queryClient.setQueryData(k, d); }
      toast({ title: `Failed to update "${item.title}"`, description: formatApiError(err), variant: "destructive" });
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/tasks"] });
      queryClient.invalidateQueries({ queryKey: ["/api/calendar/timeline"] });
      queryClient.invalidateQueries({ queryKey: ["/api/stats"] });
      queryClient.invalidateQueries({ queryKey: ["/api/dashboard-enhanced"] });
    },
  });

  return (
    <Dialog open={open} onOpenChange={o => { if (!o) onClose(); }}>
      <DialogContent className="max-w-sm" data-testid="dialog-event-detail">
        <DialogHeader>
          <div className="flex items-center gap-2">
            <div
              className="p-1.5 rounded-md shrink-0"
              style={{ backgroundColor: `${item.color}20` }}
            >
              <Icon className="h-4 w-4" style={{ color: item.color }} />
            </div>
            <div className="flex-1 min-w-0">
              <DialogTitle className="text-base">{item.title}</DialogTitle>
              <p className="text-xs text-muted-foreground mt-0.5" data-testid="calendar-detail-date">
                {isUndatedTask(item) ? `No due date · added ${fmtDateFull(item.date)}` : fmtDateFull(item.date)}
              </p>
            </div>
          </div>
        </DialogHeader>

        <div className="space-y-3 pt-2">
          {/* Type badge */}
          <div className="flex items-center gap-2 flex-wrap">
            <Badge
              variant="outline"
              className="text-xs h-5"
              style={{ borderColor: item.color, color: item.color }}
            >
              {itemLabel(item)}
            </Badge>
            {item.category && item.type === "event" && (
              <Badge
                className="text-xs h-5 text-white"
                style={{ backgroundColor: item.color }}
              >
                {CATEGORY_LABELS[item.category as EventCategory] || item.category}
              </Badge>
            )}
            {item.meta?.recurrence && item.meta.recurrence !== "none" && (
              <Badge variant="outline" className="text-xs h-5">
                <Repeat className="h-2.5 w-2.5 mr-0.5" />{item.meta.recurrence}
              </Badge>
            )}
          </div>

          {/* Time */}
          {item.time && (
            <div className="flex items-center gap-2 text-sm">
              <Clock className="h-3.5 w-3.5 text-muted-foreground" />
              <span>{fmt12(item.time)}{item.endTime ? ` – ${fmt12(item.endTime)}` : ""}</span>
            </div>
          )}

          {/* Location */}
          {item.location && (
            <div className="flex items-center gap-2 text-sm">
              <MapPin className="h-3.5 w-3.5 text-muted-foreground" />
              <span>{item.location}</span>
            </div>
          )}

          {/* Description */}
          {item.description && (
            <p className="text-sm text-foreground/80">{item.description}</p>
          )}

          {/* Task status */}
          {item.type === "task" && (
            <div className="flex items-center gap-2">
              <Checkbox
                checked={item.completed}
                onCheckedChange={() => toggleTaskMutation.mutate(!item.completed)}
                disabled={toggleTaskMutation.isPending}
              />
              <span className="text-sm">
                {item.completed ? "Completed" : "Mark as done"}
              </span>
              {item.meta?.priority && (
                <Badge
                  variant="outline"
                  className={`text-xs h-5 ml-auto ${
                    item.meta.priority === "high" ? "border-red-500 text-red-500" :
                    item.meta.priority === "medium" ? "border-amber-500 text-amber-500" :
                    "border-muted-foreground"
                  }`}
                >
                  {item.meta.priority}
                </Badge>
              )}
            </div>
          )}

          {/* Obligation info — Wave 16 shows status when occurrence is materialized */}
          {item.type === "obligation" && (
            <div className="flex items-center gap-2 text-sm flex-wrap">
              <CreditCard className="h-3.5 w-3.5 text-muted-foreground" />
              <span>${item.meta?.amount} \u2014 {item.meta?.frequency}</span>
              {item.meta?.autopay && (
                <Badge variant="outline" className="text-xs h-5 text-green-600 border-green-600">autopay</Badge>
              )}
              {item.meta?.kind && (
                <Badge variant="outline" className="text-xs h-5">{kindLabel(item.meta.kind)}</Badge>
              )}
              {item.meta?.status && item.meta.status !== "pending" && (
                <Badge
                  variant="outline"
                  className={`text-xs h-5 ${
                    item.meta.status === "done" ? "text-green-600 border-green-600"
                    : item.meta.status === "late" ? "text-red-600 border-red-600"
                    : item.meta.status === "skipped" ? "text-muted-foreground"
                    : ""
                  }`}
                >
                  {item.meta.status}
                </Badge>
              )}
            </div>
          )}

          {/* Linked profiles */}
          {linkedProfileNames.length > 0 && (
            <div className="flex items-center gap-2 flex-wrap">
              <Users className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
              {linkedProfileNames.map((name, i) => (
                <Badge key={i} variant="secondary" className="text-xs h-5">
                  {name}
                </Badge>
              ))}
            </div>
          )}
        </div>

        {/* Not <DialogFooter>: that primitive is `flex-col-reverse` below the
            `sm` breakpoint, which renders the LAST child first. On a narrow
            viewport that put destructive Delete in the slot where Edit appears,
            and a mis-aimed tap permanently destroyed the event. Explicit
            row order keeps Edit before Delete at every width. */}
        <div className="flex flex-row flex-wrap items-center justify-end gap-2">
          {/* Bill occurrence: pay / skip from the calendar, and jump to the
              liability's Schedule & Calendar page for reschedule / amount /
              notes / recurrence / history. Shown for any still-open occurrence
              (upcoming, due today, or overdue) — not paid or skipped. */}
          {item.type === "obligation" && (
            <Button
              variant="secondary"
              size="sm"
              onClick={(e) => { e.preventDefault(); e.stopPropagation(); setLocation(routeForEntity("liability", item.sourceId)); onClose(); }}
              data-testid="btn-occ-open-bill"
            >
              <CreditCard className="h-3.5 w-3.5 mr-1" />Open bill
            </Button>
          )}
          {item.type === "obligation" && item.meta?.occurrenceId && (item.meta?.status === "pending" || item.meta?.status === "late") && (
            <>
              <Button variant="outline" size="sm" onClick={() => billOccurrenceAction("done")} data-testid="btn-occ-done">
                <CheckCircle2 className="h-3.5 w-3.5 mr-1" />Mark paid
              </Button>
              <Button variant="ghost" size="sm" onClick={() => billOccurrenceAction("skipped")} data-testid="btn-occ-skip">Skip</Button>
            </>
          )}
          {(item.type === "event" || item.type === "task" || item.type === "obligation") && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              // BUG-CAL-003: explicit handler — previously the click sometimes
              // bubbled to the dialog overlay (interpreted as a close), making
              // the Edit button look unresponsive. stopPropagation + preventDefault
              // guarantees onEdit fires before any overlay close handler.
              onClick={(e) => { e.preventDefault(); e.stopPropagation(); onEdit(); }}
              data-testid="btn-edit-event-detail"
            >
              <Pencil className="h-3.5 w-3.5 mr-1" />Edit
            </Button>
          )}
          {(item.type === "event" || item.type === "task" || item.type === "obligation") && (
            <Button
              type="button"
              variant="destructive"
              size="sm"
              disabled={deleteMutation.isPending}
              onClick={(e) => { e.preventDefault(); e.stopPropagation(); setConfirmDelete(true); }}
              data-testid="btn-delete-event-detail"
            >
              <Trash2 className="h-3.5 w-3.5 mr-1" />
              {deleteMutation.isPending
                ? "Removing\u2026"
                : isOccurrence
                  ? "Remove this date"
                  : "Delete"}
            </Button>
          )}
        </div>
      </DialogContent>

      {/* Destructive actions are confirm-gated: a single mis-aimed tap used to
          permanently destroy an event with no way back. */}
      <AlertDialog open={confirmDelete} onOpenChange={setConfirmDelete}>
        <AlertDialogContent data-testid="dialog-confirm-delete-event">
          <AlertDialogHeader>
            <AlertDialogTitle>
              {isRecurringEvent
                ? `Delete "${item.title}"?`
                : isOccurrence ? "Remove this date?" : `Delete "${item.title}"?`}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {isRecurringEvent
                ? `This event repeats (${item.meta?.recurrence}). Choose what to delete — removing one date never touches the rest of the series.`
                : isOccurrence
                  ? "This skips this single occurrence. The rest of the series stays on your calendar."
                  : "This permanently removes it from your calendar and can't be undone."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          {isRecurringEvent ? (
            <div className="flex flex-col gap-2">
              <Button
                variant="outline"
                onClick={() => { setConfirmDelete(false); deleteMutation.mutate("one"); onClose(); }}
                data-testid="btn-delete-scope-one"
              >Just this date ({fmtDateFull(item.date)})</Button>
              <Button
                variant="outline"
                onClick={() => { setConfirmDelete(false); deleteMutation.mutate("future"); onClose(); }}
                data-testid="btn-delete-scope-future"
              >This and following dates</Button>
              <Button
                variant="destructive"
                onClick={() => { setConfirmDelete(false); deleteMutation.mutate("all"); onClose(); }}
                data-testid="btn-delete-scope-all"
              >The entire series</Button>
              <AlertDialogCancel className="mt-0" data-testid="btn-cancel-delete-event">Cancel</AlertDialogCancel>
            </div>
          ) : (
            <AlertDialogFooter>
              <AlertDialogCancel data-testid="btn-cancel-delete-event">Cancel</AlertDialogCancel>
              <AlertDialogAction
                className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
                onClick={() => {
                  setConfirmDelete(false);
                  // Close immediately for snappy UX — optimistic removal in onMutate.
                  deleteMutation.mutate("all");
                  onClose();
                }}
                data-testid="btn-confirm-delete-event"
              >
                {isOccurrence ? "Remove date" : "Delete"}
              </AlertDialogAction>
            </AlertDialogFooter>
          )}
        </AlertDialogContent>
      </AlertDialog>
    </Dialog>
  );
}

// ─── Day Agenda View ──────────────────────────────────────────────────────────

function DayAgenda({
  date,
  items,
  onItemClick,
}: {
  date: string;
  items: CalendarTimelineItem[];
  onItemClick: (item: CalendarTimelineItem) => void;
}) {
  // Normalize both sides to YYYY-MM-DD for comparison to avoid
  // mismatches from timestamp suffixes (e.g. "2026-04-14" vs "2026-04-14T00:00:00Z")
  const normalizedDate = date?.slice(0, 10);
  const dayItems = items.filter(i => i.date?.slice(0, 10) === normalizedDate);
  
  if (dayItems.length === 0) {
    return (
      <p className="text-xs text-muted-foreground text-center py-3">
        No items for this day
      </p>
    );
  }

  return (
    <div className="space-y-2">
      {dayItems.map(item => {
        const Icon = itemIcon(item);
        const timeText = item.time ? fmt12(item.time) : "";
        return (
          <button
            key={item.id}
            className={`cal-item w-full flex items-center gap-3 px-3 py-2.5 text-left ${item.completed ? "opacity-70" : ""}`}
            style={{ "--accent-hsl": itemAccent(item) } as CSSProperties}
            onClick={() => onItemClick(item)}
            data-testid={`agenda-item-${item.id}`}
            data-record-id={item.sourceId}
          >
            <span className="cal-item-icon" aria-hidden="true">
              <Icon className="h-5 w-5" />
            </span>
            <div className="flex-1 min-w-0">
              <p className={`text-[15px] font-semibold leading-snug truncate ${item.completed ? "line-through text-muted-foreground" : "text-foreground"}`}>
                {item.title}
              </p>
              <p className="text-xs text-muted-foreground truncate mt-0.5">
                {itemSubtitle(item)}
              </p>
            </div>
            {timeText ? (
              <span className="text-xs text-foreground/85 tabular-nums shrink-0">
                {timeText}{item.endTime ? ` – ${fmt12(item.endTime)}` : ""}
              </span>
            ) : isRecurring(item) ? (
              <span className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-xs font-medium shrink-0"
                style={{ background: "hsl(var(--accent-hsl) / 0.18)", color: "hsl(var(--accent-hsl))" }}>
                <Repeat className="h-3 w-3" aria-hidden="true" /> Recurring
              </span>
            ) : item.allDay ? (
              <span className="text-xs text-muted-foreground shrink-0">All day</span>
            ) : null}
            {/* Done / not done. A mark, not a control: the row opens the item,
                where Done, Skip and Pay live (a payment is never one stray tap). */}
            {isCompletable(item) && (
              item.completed
                ? <CheckCircle2 className="h-5 w-5 shrink-0" style={{ color: "hsl(var(--accent-hsl))" }} aria-label="Done" />
                : <Circle className="h-5 w-5 shrink-0 text-muted-foreground/70" aria-label="Not done" />
            )}
          </button>
        );
      })}
    </div>
  );
}

// ─── Main Calendar View ───────────────────────────────────────────────────────

interface CalendarViewProps {
  /** External filter IDs from parent (when provided, overrides internal filter) */
  externalFilterIds?: string[];
  /** External filter mode from parent */
  externalFilterMode?: "everyone" | "selected";
  /**
   * Rules 23/24: the event (timeline item id or source record id) a
   * `?highlight=event:<id>` link asked for. The view jumps to its month,
   * selects its day, opens its detail and flashes its agenda row.
   */
  highlightSourceId?: string | null;
  /** Which date of a repeating record to open (`&on=`); else its first in view. */
  highlightOn?: string | null;
}

/**
 * The day a `?date=YYYY-MM-DD` link asked the calendar to open on (in the hash
 * query the app routes with, or the page's own query), else null.
 */
export function readCalendarDateParam(): string | null {
  try {
    const hash = window.location.hash || "";
    const fromHash = hash.includes("?") ? new URLSearchParams(hash.slice(hash.indexOf("?") + 1)).get("date") : null;
    const v = fromHash || new URL(window.location.href).searchParams.get("date");
    return v && /^\d{4}-\d{2}-\d{2}$/.test(v) && bareDateOf(v) === v ? v : null;
  } catch { return null; }
}

export default function CalendarView({ externalFilterIds, externalFilterMode, highlightSourceId, highlightOn }: CalendarViewProps = {}) {
  const [, setLocation] = useLocation();
  const today = new Date();
  const todayStr = toLocalDateStr(today);
  // The calendar opens on the MONTH, on a phone too (owner's reference screen,
  // 2026-11-21: the month grid with the selected day's items listed under it).
  // It used to open on Agenda on a phone because month cells there hold only
  // dots; the day panel under the grid now carries the readable titles.
  const [viewMode, setViewMode] = useState<"month" | "week" | "day" | "agenda">("month");
  const [managerOpen, setManagerOpen] = useState(false);
  // `?date=YYYY-MM-DD` opens the calendar on that day (a document's "On your
  // calendar" link lands on its expiration). Read once; it only sets the view.
  const [linkedDay] = useState(() => readCalendarDateParam());
  const linkedDate = linkedDay ? new Date(Number(linkedDay.slice(0, 4)), Number(linkedDay.slice(5, 7)) - 1, Number(linkedDay.slice(8, 10))) : null;
  const [viewMonth, setViewMonth] = useState((linkedDate ?? today).getMonth());
  const [viewYear, setViewYear] = useState((linkedDate ?? today).getFullYear());
  const [viewDate, setViewDate] = useState(linkedDate ?? today); // for week/day navigation
  const [selectedDate, setSelectedDate] = useState(linkedDay ?? todayStr);
  // The month view's agenda panel, so "+N more" can scroll it into view.
  const agendaRef = useRef<HTMLElement>(null);
  const [addOpen, setAddOpen] = useState(false);
  // When a form over the grid last closed. The second click of a double click
  // on its Create/Save button lands on the day cell under it once the form is
  // gone; the cell's double-click then opened a NEW empty event form
  // (integrity run, ui-planning.event, 2026-11-28). A press that arrives
  // within a double-click's span of a close belongs to that button.
  const formClosedAt = useRef(0);
  // A dialog opened from the options menu opens once the menu has closed — a
  // precaution, so the menu's modal layer and the dialog's never overlap. The
  // trigger of the dead-tap state seen once in isolated CI (2026-12-01, phone:
  // "Add event", then Cancel; <body> kept pointer-events "none" with nothing
  // open) was NOT reproduced; the guarantee of recovery is the global guard,
  // lib/pointer-events-guard.ts.
  const openAfterMenu = (open: () => void) => { window.setTimeout(open, 0); };
  const pressFollowsClose = () => Date.now() - formClosedAt.current < GRID_PRESS_AFTER_CLOSE_MS;
  const [detailItem, setDetailItem] = useState<CalendarTimelineItem | null>(null);
  const [editEvent, setEditEvent] = useState<CalendarEvent | null>(null);
  // Recurring-event edit scope: editing one occurrence must never silently
  // rewrite the whole series (2026-07-29 tester report). The chooser offers
  // "just this date" (detach an editable one-off copy) or "all occurrences".
  const [editScopeItem, setEditScopeItem] = useState<CalendarTimelineItem | null>(null);
  const [oneOffDraft, setOneOffDraft] = useState<{ initial: Partial<EventFormData>; seriesId: string; date: string } | null>(null);
  const [filterType, setFilterType] = useState<string>("all");
  const [profileFilter, setProfileFilter] = useState<string>("all");
  const [syncing, setSyncing] = useState(false);
  const [lastSynced, setLastSynced] = useState<Date | null>(null);
  const [quickAddDate, setQuickAddDate] = useState<string | null>(null);
  const { toast } = useToast();

  // BUG-REC-003: Listen for edit requests from the Calendar Manager's Manage
  // tab. The panel dispatches a window event with the event id; we fetch and
  // pop the inline edit dialog.
  useEffect(() => {
    const handler = (e: Event) => {
      const id = (e as CustomEvent<{ id: string }>).detail?.id;
      if (!id) return;
      apiRequest("GET", `/api/events/${id}`)
        .then(r => r.json())
        .then((ev: CalendarEvent) => setEditEvent(ev))
        .catch((err) => console.error("[CalendarView] failed to load event for edit:", err));
    };
    window.addEventListener("portol:edit-event", handler as EventListener);
    return () => window.removeEventListener("portol:edit-event", handler as EventListener);
  }, []);

  // Fetch profiles for the person/pet filter
  const { data: filterProfiles = [] } = useQuery<Profile[]>({
    queryKey: ["/api/profiles"],
    queryFn: () => apiRequest("GET", "/api/profiles").then(r => r.json()),
  });
  const primaryProfiles = filterProfiles.filter(isOfferablePerson);
  const selfProfile = filterProfiles.find(p => p.type === "self");
  const resolvedProfileId = profileFilter === "me" ? selfProfile?.id : profileFilter === "all" ? null : profileFilter;

  // Sync is offered only to an account that HAS a Google connection (O4: an
  // action that does not apply is not on the screen). The button used to be
  // there for everyone and answered "Open Settings → Integrations to link your
  // Google account" — where there is no way to link one (inventory, 2026-11-30).
  const { data: gcalStatus } = useQuery<{ connected?: boolean }>({ queryKey: ["/api/calendar/sync-status"], staleTime: 5 * 60_000 });
  const gcalConnected = gcalStatus?.connected === true;

  const handleGcalSync = async () => {
    setSyncing(true);
    try {
      // BUG-CAL-006/SYNC-001: Probe sync-status first so we can show a real
      // "Connect Google Calendar" CTA instead of an opaque error. Settings
      // page hosts the actual OAuth setup flow.
      try {
        const statusRes = await apiRequest("GET", "/api/calendar/sync-status");
        const status = await statusRes.json();
        if (!status?.connected) {
          toast({
            title: "Google Calendar isn't connected",
            description: "Connecting a Google account isn't available yet, so there is nothing to sync.",
          });
          return;
        }
      } catch { /* fall through and attempt sync; the error path covers it */ }
      const res = await apiRequest("POST", "/api/calendar/sync");
      const data = await res.json();
      toast({ title: "Calendar Synced", description: data.message });
      queryClient.invalidateQueries({ queryKey: ["/api/calendar/timeline"] });
      queryClient.invalidateQueries({ queryKey: ["/api/events"] });
      queryClient.invalidateQueries({ queryKey: ["/api/stats"] });
      queryClient.invalidateQueries({ queryKey: ["/api/dashboard-enhanced"] });
      setLastSynced(new Date());
    } catch {
      toast({
        title: "Sync Failed",
        description: "Could not connect to Google Calendar. Visit Settings → Integrations to set it up.",
        variant: "destructive",
      });
    } finally {
      setSyncing(false);
    }
  };

  // Calculate date range for the visible month (with padding).
  // [PERF 2026-07-31] For the CURRENT month, use the canonical shared window
  // (shared/calendar-window.ts) instead of a bespoke month±padding range: the
  // canonical window is a superset of the padded month (monthStart−7 →
  // today+45 always covers monthEnd+14 while `today` is in the month) AND is
  // the exact key the dashboard bootstrap seeds + persists — so the grid
  // paints from cache on app open instead of cold-fetching every time.
  // Navigating to other months keeps the bespoke window (rare path).
  const isCurrentMonth = viewYear === today.getFullYear() && viewMonth === today.getMonth();
  const canonicalWindow = useMemo(() => canonicalTimelineWindow(todayStr), [todayStr]);
  const startDate = useMemo(() => {
    if (isCurrentMonth) return canonicalWindow.start;
    const d = new Date(viewYear, viewMonth, 1);
    d.setDate(d.getDate() - 7);
    return toLocalDateStr(d);
  }, [viewYear, viewMonth, isCurrentMonth, canonicalWindow]);

  const endDate = useMemo(() => {
    if (isCurrentMonth) return canonicalWindow.end;
    const d = new Date(viewYear, viewMonth + 1, 0);
    d.setDate(d.getDate() + 14);
    return toLocalDateStr(d);
  }, [viewYear, viewMonth, isCurrentMonth, canonicalWindow]);

  // Determine effective filter: external props take precedence over internal filter
  const effectiveFilterMode = externalFilterMode ?? (resolvedProfileId ? "selected" : "everyone");
  const effectiveFilterIds = externalFilterIds ?? (resolvedProfileId ? [resolvedProfileId] : []);
  const effectiveHasSelf = effectiveFilterMode === "everyone" ||
    effectiveFilterIds.includes(selfProfile?.id || "") ||
    (externalFilterMode === undefined && profileFilter === "me");

  const timelineUrl = (() => {
    let url = `/api/calendar/timeline?start=${startDate}&end=${endDate}`;
    if (effectiveFilterMode === "selected" && effectiveFilterIds.length > 0) {
      url += `&profileIds=${effectiveFilterIds.join(",")}`;
    }
    return url;
  })();
  const { data: timelineItems = [], isLoading: timelineLoading, refetch: refetchTimeline } = useQuery<CalendarTimelineItem[]>({
    queryKey: ["/api/calendar/timeline", startDate, endDate, effectiveFilterMode, ...effectiveFilterIds],
    queryFn: () =>
      apiRequest("GET", timelineUrl).then(r => r.json()),
    // BUG-CAL-001/002/PRF-002: Keep previous data visible while a new month
    // (or profile filter) is loading so the calendar doesn't flash a giant
    // skeleton for ~2s on every nav. staleTime suppresses redundant refetches
    // when nothing changed.
    placeholderData: keepPreviousData,
    staleTime: 60_000,
  });

  // Group items by date (with type + profile filtering)
  const itemsByDate = useMemo(() => {
    const map: Record<string, CalendarTimelineItem[]> = {};
    for (const item of timelineItems) {
      // Liability due dates (bills, loan/card payments) DO belong on the
      // calendar (user reversed the earlier "hide obligations" decision) — each
      // occurrence shows as a distinct chip and opens its pay/skip actions.
      if (filterType !== "all" && normalizeFilter(item.type) !== normalizeFilter(filterType)) continue;
      // PR AC — calendar isolation: when a profile filter is active, an item
      // must be EXPLICITLY linked to one of the selected profiles. Unlike
      // other surfaces (finance / dashboard) where orphans fall through to
      // Self, the calendar uses the strict "out_of_scope" orphan policy so
      // unowned items never leak into individual profile calendars. Matches
      // the server's getCalendarTimeline rule one-for-one.
      if (effectiveFilterMode === "selected" && effectiveFilterIds.length > 0) {
        // Owner chain (shared/scope): the car's insurance bill and a "Bill
        // due" task linked to a bill are the car owner's / bill owner's.
        if (!isInScope(
          withAncestorOwnerIds((item.linkedProfiles || []).filter((x: any): x is string => typeof x === "string" && !!x), filterProfiles as any),
          { selectedIds: effectiveFilterIds, selfIds: selfIdsFrom(filterProfiles) },
          "out_of_scope",
        )) continue;
      }
      // Normalize date key to YYYY-MM-DD to handle any timestamp suffixes
      const dateKey = item.date?.slice(0, 10);
      if (!dateKey) continue;
      if (!map[dateKey]) map[dateKey] = [];
      map[dateKey].push(item);
    }
    return map;
  }, [timelineItems, filterType, effectiveFilterMode, effectiveFilterIds, filterProfiles]);

  const days = useMemo(
    () => getMonthDays(viewYear, viewMonth),
    [viewYear, viewMonth]
  );

  // Land on the highlighted event once the timeline that contains it is in:
  // its month, its day selected, its detail open, its agenda row lit.
  const highlightedOnce = useRef<string | null>(null);
  useEffect(() => {
    const want = `${highlightSourceId}@${highlightOn ?? ""}`;
    if (!highlightSourceId || highlightedOnce.current === want) return;
    const same = (i: any) => i.sourceId === highlightSourceId || i.id === highlightSourceId;
    // A repeating record opens on the date the link named (owner, 2026-12-01:
    // "Gym Workout (Friday)" opened another week's occurrence).
    const hit = (highlightOn ? timelineItems.find(i => same(i) && String(i.date || "").slice(0, 10) === highlightOn) : undefined)
      ?? timelineItems.find(same);
    if (!hit) return;
    highlightedOnce.current = want;
    const day = String(hit.date || "").slice(0, 10);
    if (day) {
      const [y, m] = day.split("-").map(Number);
      if (y && m) { setViewYear(y); setViewMonth(m - 1); setViewDate(new Date(y, m - 1, Number(day.slice(8, 10)) || 1)); }
      setSelectedDate(day);
    }
    setDetailItem(hit);
    const t = setTimeout(() => {
      const el = document.querySelector<HTMLElement>(`[data-record-id="${hit.sourceId}"]`);
      if (el) flashRecordElement(el);
    }, 250);
    return () => clearTimeout(t);
  }, [highlightSourceId, highlightOn, timelineItems]);

  const goToday = () => {
    setViewMonth(today.getMonth());
    setViewYear(today.getFullYear());
    setSelectedDate(todayStr);
  };

  const prevMonth = () => {
    if (viewMode === "week") {
      const d = new Date(viewDate); d.setDate(d.getDate() - 7); setViewDate(d);
      setViewMonth(d.getMonth()); setViewYear(d.getFullYear());
    } else if (viewMode === "day") {
      const d = new Date(viewDate); d.setDate(d.getDate() - 1); setViewDate(d);
      setViewMonth(d.getMonth()); setViewYear(d.getFullYear());
    } else {
      if (viewMonth === 0) { setViewMonth(11); setViewYear(viewYear - 1); }
      else setViewMonth(viewMonth - 1);
    }
  };

  const nextMonth = () => {
    if (viewMode === "week") {
      const d = new Date(viewDate); d.setDate(d.getDate() + 7); setViewDate(d);
      setViewMonth(d.getMonth()); setViewYear(d.getFullYear());
    } else if (viewMode === "day") {
      const d = new Date(viewDate); d.setDate(d.getDate() + 1); setViewDate(d);
      setViewMonth(d.getMonth()); setViewYear(d.getFullYear());
    } else {
      if (viewMonth === 11) { setViewMonth(0); setViewYear(viewYear + 1); }
      else setViewMonth(viewMonth + 1);
    }
  };

  const handleEditFromDetail = () => {
    if (!detailItem) return;
    if (detailItem.type === "event") {
      // A recurring occurrence needs a scope choice BEFORE the form opens —
      // the form PATCHes the series record, so without asking, "fix this
      // week's title" rewrote every past and future occurrence.
      if (detailItem.meta?.recurrence && detailItem.meta.recurrence !== "none") {
        setEditScopeItem(detailItem);
        setDetailItem(null);
        return;
      }
      // Fetch the actual event to populate form (inline edit dialog)
      apiRequest("GET", `/api/events/${detailItem.sourceId}`)
        .then(r => r.json())
        .then((ev: CalendarEvent) => {
          setDetailItem(null);
          setEditEvent(ev);
        })
        .catch((err) => { console.error("[CalendarView] failed to load event for edit:", err); });
      return;
    }
    // Obligations and tasks don't have an inline edit dialog inside the calendar
    // (the full edit form lives on the dedicated page). Navigate there so the
    // user can edit instead of leaving them stranded with only a Delete button.
    if (detailItem.type === "obligation") {
      setDetailItem(null);
      setLocation("/dashboard/obligations");
      return;
    }
    if (detailItem.type === "task") {
      setDetailItem(null);
      setLocation("/dashboard/tasks");
      return;
    }
  };

  // The open detail follows the LIVE timeline row, not the snapshot taken at
  // the tap: after "Mark as done" the dialog must read Completed, the same as
  // the day panel behind it (owner report 2026-11-24).
  const liveDetailItem = liveTimelineItem(detailItem, timelineItems);

  // Filtered items for the selected date
  const selectedDateItems = itemsByDate[selectedDate] || [];
  const filteredAgenda = selectedDateItems;

  // Agenda panel for the selected day — everything scheduled that day
  // (liabilities/bills, tasks, reminders, events, recurring items). In month
  // mode this sits to the RIGHT of the grid; in week/agenda modes it stacks
  // below. Defined once so both placements stay in sync.
  const completedCount = filteredAgenda.filter(i => i.completed).length;
  const agendaPanel = (
    <div className="cal-surface lg:min-h-[320px] px-3 pb-3 pt-2" data-testid="section-day-agenda">
      <div className="mx-auto mb-2 h-1 w-10 rounded-full bg-muted-foreground/40" aria-hidden="true" />
      <div className="flex items-center justify-between gap-2 px-1 pb-3">
        <div className="flex items-center gap-3 min-w-0">
          <span className="cal-round h-10 w-10 !rounded-xl shrink-0" aria-hidden="true">
            <CalendarIcon className="h-5 w-5" />
          </span>
          <div className="min-w-0">
            <p className="text-lg font-bold leading-tight truncate">{fmtDateShort(selectedDate)}</p>
            <p className="text-xs text-muted-foreground mt-0.5">
              {filteredAgenda.length} item{filteredAgenda.length !== 1 ? "s" : ""} · {completedCount} completed
            </p>
          </div>
        </div>
        <button
          type="button"
          className="cal-cta inline-flex items-center gap-1.5 rounded-full h-10 px-4 text-sm font-bold shrink-0"
          onClick={() => { setQuickAddDate(selectedDate); setAddOpen(true); }}
          data-testid="btn-agenda-add"
        >
          <Plus className="h-4 w-4" /> Add
        </button>
      </div>
      {filteredAgenda.length === 0 ? (
        <div className="px-4 py-6 text-center" data-testid="section-day-agenda-empty">
          <CalendarCheck className="h-8 w-8 text-primary/60 mx-auto mb-2" />
          <p className="text-sm font-medium">Nothing scheduled</p>
          <p className="text-xs text-muted-foreground mt-1">
            Liabilities, tasks, reminders, events &amp; recurring items for this day show up here.
          </p>
        </div>
      ) : (
        <DayAgenda date={selectedDate} items={filteredAgenda} onItemClick={setDetailItem} />
      )}
    </div>
  );

  const selectedShort = new Date(selectedDate + "T12:00:00").toLocaleDateString("en-US", { month: "short", day: "numeric" });

  return (
    <div className="space-y-3" data-testid="calendar-view">
      {/* Header: month arrows + title on the left, the view switch on the right. */}
      <div className="flex items-center gap-1 min-[420px]:gap-1.5 flex-wrap">
        <button type="button" onClick={prevMonth} className="cal-round h-7 w-7 min-[420px]:h-8 min-[420px]:w-8 shrink-0" data-testid="btn-prev-month" aria-label="Previous month">
          <ChevronLeft className="h-4 w-4" />
        </button>
        <h2 className="text-sm min-[380px]:text-[15px] min-[420px]:text-base sm:text-lg font-bold text-center whitespace-nowrap" data-testid="text-month-year">
          {viewMode === "day"
            ? viewDate.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })
            : viewMode === "week"
              ? `Week of ${(() => { const s = new Date(viewDate); s.setDate(s.getDate() - s.getDay()); return s.toLocaleDateString("en-US", { month: "short", day: "numeric" }); })()}`
              : fmtMonthYear(viewYear, viewMonth)}
        </h2>
        <button type="button" onClick={nextMonth} className="cal-round h-7 w-7 min-[420px]:h-8 min-[420px]:w-8 shrink-0" data-testid="btn-next-month" aria-label="Next month">
          <ChevronRight className="h-4 w-4" />
        </button>
        {/* Wide screens have room for the direct buttons; a phone gets them in
            the options menu beside the filters. */}
        <Button variant="outline" size="sm" onClick={goToday} className="hidden sm:inline-flex h-8 rounded-full text-xs px-3" data-testid="btn-today">
          Today
        </Button>
        {/* View mode toggle */}
        <div className="cal-seg p-0.5 ml-auto" role="group" aria-label="Calendar view">
          {(["month", "week", "day", "agenda"] as const).map(mode => (
            <button key={mode} type="button" onClick={() => setViewMode(mode)}
              aria-pressed={viewMode === mode}
              data-testid={`btn-view-${mode}`}
              className="cal-seg-item px-1.5 min-[420px]:px-2.5 sm:px-3 h-7 text-[11px] min-[420px]:text-xs">
              {mode.charAt(0).toUpperCase() + mode.slice(1)}
            </button>
          ))}
        </div>
{gcalConnected && (
                <Button
          variant="outline"
          size="sm"
          className="hidden sm:inline-flex h-8 rounded-full text-xs px-3 gap-1.5"
          onClick={handleGcalSync}
          disabled={syncing}
          title="Sync Google Calendar"
          data-testid="btn-gcal-sync"
        >
          <RefreshCw className={`h-3 w-3 ${syncing ? "animate-spin" : ""}`} />
          {syncing ? "Syncing..." : "Sync"}
        </Button>
        )}
        <button
          type="button"
          onClick={() => setAddOpen(true)}
          className="cal-cta hidden sm:inline-flex items-center gap-1 h-8 rounded-full px-3 text-xs font-bold"
          data-testid="btn-add-event-cal"
        >
          <Plus className="h-3.5 w-3.5" /> Event
        </button>
      </div>

      {/* Type filter pills + the options button. The pills scroll sideways on
          a narrow phone rather than wrapping under the options button. */}
      <div className="flex items-center gap-2">
        <div className="flex flex-1 min-w-0 gap-1.5 overflow-x-auto no-scrollbar py-1 px-0.5 -mx-0.5">
          <button
            type="button"
            aria-pressed={filterType === "all"}
            className="cal-pill h-8 px-4 text-xs shrink-0"
            style={{ "--accent-hsl": "var(--primary)" } as CSSProperties}
            onClick={() => setFilterType("all")}
            data-testid="btn-filter-all"
          >
            All
          </button>
          {TYPE_FILTERS.map(f => (
            <button
              key={f.key}
              type="button"
              aria-pressed={filterType === f.key}
              className="cal-pill h-8 px-3 text-xs shrink-0"
              style={{ "--accent-hsl": f.accent } as CSSProperties}
              onClick={() => setFilterType(f.key)}
              data-testid={`btn-filter-${f.key}`}
            >
              <f.icon className="h-3.5 w-3.5" aria-hidden="true" />
              {f.label}
            </button>
          ))}
        </div>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button type="button" className="cal-round h-9 w-9 shrink-0" aria-label="Calendar options" title="Calendar options" data-testid="btn-calendar-options">
              <SlidersHorizontal className="h-4 w-4" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="min-w-[13rem]">
            <DropdownMenuItem onSelect={goToday} data-testid="menu-today">
              <CalendarCheck className="h-4 w-4 mr-2" /> Go to today
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => openAfterMenu(() => setAddOpen(true))} data-testid="menu-add-event">
              <Plus className="h-4 w-4 mr-2" /> Add event
            </DropdownMenuItem>
{gcalConnected && (
                        <DropdownMenuItem onSelect={() => { void handleGcalSync(); }} disabled={syncing} data-testid="menu-gcal-sync">
              <RefreshCw className={`h-4 w-4 mr-2 ${syncing ? "animate-spin" : ""}`} /> {syncing ? "Syncing…" : "Sync Google Calendar"}
            </DropdownMenuItem>
            )}
            {/* Calendar Manager: create and manage recurring events, bills, tasks and reminders. */}
            <DropdownMenuItem onSelect={() => openAfterMenu(() => setManagerOpen(true))} data-testid="btn-calendar-manager">
              <Settings2 className="h-4 w-4 mr-2" /> Calendar Manager
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      {/* Calendar Grid — conditional on viewMode */}
      {/* onRetry actually refetches THIS query — previously the Retry button
          only ran the generic wedged-query recovery, which cancels/invalidates
          but never re-fired the timeline fetch the user was staring at. */}
      {timelineLoading && timelineItems.length === 0 && (
        <StuckLoadingGuard active onRetry={() => { void refetchTimeline(); }}>
        <div className="cal-surface overflow-hidden" data-testid="calendar-loading">
          {/* Weekday header skeleton */}
          <div className="grid grid-cols-7 border-b border-border">
            {WEEKDAYS.map(d => (
              <div key={d} className="text-[11px] font-medium text-muted-foreground py-1.5 text-center">{d}</div>
            ))}
          </div>
          {/* 5 rows of 7 day cells */}
          {Array.from({ length: 5 }, (_, ri) => (
            <div key={ri} className="grid grid-cols-7 border-b border-border last:border-b-0">
              {Array.from({ length: 7 }, (_, ci) => (
                <div key={ci} className="min-h-[64px] p-1 border-r border-border last:border-r-0">
                  <Skeleton className="h-3 w-4 mb-1" />
                  {(ri + ci) % 3 === 0 && <Skeleton className="h-2 w-12" />}
                </div>
              ))}
            </div>
          ))}
        </div>
        </StuckLoadingGuard>
      )}
      {viewMode === "month" && (
      <div className="lg:grid lg:grid-cols-3 lg:gap-3 lg:items-start" data-testid="calendar-month-layout">
      {/* Left column: the month grid */}
      <div className="lg:col-span-2 min-w-0 space-y-2">
      {!(timelineLoading && timelineItems.length === 0) && <div className="cal-surface overflow-hidden">
          {/* Weekday header */}
          <div className="grid grid-cols-7 border-b border-border/70">
            {WEEKDAYS.map(d => (
              <div
                key={d}
                className="micro-label text-center text-muted-foreground py-2.5"
              >
                {d}
              </div>
            ))}
          </div>

          {/* Days grid */}
          <div className="grid grid-cols-7">
            {days.map((day, idx) => {
              const isToday = day.date === todayStr;
              const isSelected = day.date === selectedDate;
              const dayItems = itemsByDate[day.date] || [];
              const hasItems = dayItems.length > 0;

              // Get unique colors for dots (max 4)
              const dotColors = [...new Set(dayItems.map(i => i.color))].slice(0, 4);

              return (
                <button
                  key={idx}
                  className={`cal-cell relative min-h-[60px] md:min-h-[100px] px-2 py-2 md:p-1.5 transition-colors text-left flex flex-col items-start ${
                    day.isCurrentMonth ? "" : "opacity-40"
                  } ${isSelected ? "" : "hover:bg-muted/30"}`}
                  data-selected={isSelected ? "true" : undefined}
                  data-today={isToday ? "true" : undefined}
                  aria-pressed={isSelected}
                  onClick={() => {
                    if (pressFollowsClose()) return;
                    // If already selected, drill into day view; otherwise just select
                    if (selectedDate === day.date) {
                      setViewMode("day");
                      setViewDate(new Date(day.date + "T00:00:00"));
                    } else {
                      setSelectedDate(day.date);
                    }
                  }}
                  onDoubleClick={() => { if (pressFollowsClose()) return; setQuickAddDate(day.date); setAddOpen(true); }}
                  data-testid={`day-cell-${day.date}`}
                >
                  <span className="cal-daynum text-sm leading-none font-medium tabular-nums">
                    {day.dayNum}
                  </span>

                  {/* Event indicators */}
                  {hasItems && (
                    <div className="flex-1 w-full flex flex-col gap-0.5 mt-1.5 overflow-hidden">
                      {/* Show up to 2 items as mini labels on desktop */}
                      <div className="hidden sm:flex flex-col gap-0.5">
                        {dayItems.slice(0, 2).map(item => (
                          <button
                            key={item.id}
                            className={`w-full text-left text-xs-tight leading-tight truncate px-1 py-0.5 rounded hover:brightness-110 active:brightness-125 transition-all ${item.completed ? 'line-through opacity-50' : ''}`}
                            style={{
                              backgroundColor: `${item.color}18`,
                              color: item.color,
                            }}
                            title={item.title}
                            onClick={stopProp(() => setDetailItem(item))}
                            data-testid={`event-chip-${item.id}`}
                          >
                            {item.completed ? '✓ ' : ''}{item.time ? `${fmt12(item.time)} ` : ''}{item.title.length > 20 ? item.title.slice(0, 20) + '…' : item.title}
                          </button>
                        ))}
                        {dayItems.length > 2 && (
                          <button
                            className="w-full text-left text-xs font-medium text-primary hover:underline px-1 py-0.5"
                            // Select the day AND bring its agenda panel into
                            // view: below the lg breakpoint the panel sits
                            // under the whole grid, off screen (F-26).
                            onClick={stopProp(() => { setSelectedDate(day.date); revealAgendaPanel(agendaRef.current); })}
                            data-testid={`btn-more-${day.date}`}
                          >
                            +{dayItems.length - 2} more
                          </button>
                        )}
                      </div>

                      {/* Mobile: just dots */}
                      <div className="sm:hidden flex gap-[3px]">
                        {dotColors.map((color, i) => (
                          <div
                            key={i}
                            className="w-2 h-2 rounded-full"
                            style={{ backgroundColor: color }}
                          />
                        ))}
                      </div>

                      {/* Category type dots at bottom */}
                      {(() => {
                        const categoryDotColors: Record<string, string> = {
                          event: '#3b82f6',
                          task: '#8b5cf6',
                          obligation: '#f59e0b',
                          habit: '#10b981',
                        };
                        const typesSeen = new Set<string>();
                        return (
                          <div className="hidden sm:flex gap-0.5 justify-center mt-auto pt-0.5">
                            {dayItems.map((ev: any, i: number) => {
                              const type = ev.category === 'finance' ? 'obligation' : ev.type === 'task' ? 'task' : ev.type === 'habit' ? 'habit' : ev.type === 'obligation' ? 'obligation' : 'event';
                              if (typesSeen.has(type)) return null;
                              typesSeen.add(type);
                              return <div key={i} className="w-1 h-1 rounded-full" style={{ background: categoryDotColors[type] || '#6b7280' }} />;
                            })}
                          </div>
                        );
                      })()}
                    </div>
                  )}
                </button>
              );
            })}
          </div>

          {/* Legend — the month grid encodes item type by dot color only, which
              fails colorblind users and anyone who hasn't memorized the mapping.
              Spell it out. Mirrors the categoryDotColors used per day cell. */}
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 px-3 py-2.5 text-xs text-muted-foreground">
            {[
              { label: "Event", color: "#3b82f6" },
              { label: "Task", color: "#8b5cf6" },
              { label: "Bill", color: "#f59e0b" },
              { label: "Habit", color: "#10b981" },
            ].map((l) => (
              <span key={l.label} className="inline-flex items-center gap-1.5">
                <span className="w-2.5 h-2.5 rounded-full" style={{ background: l.color }} />
                {l.label}
              </span>
            ))}
            <span className="ml-auto tabular-nums" data-testid="calendar-selected-count">
              {selectedDateItems.length} item{selectedDateItems.length !== 1 ? "s" : ""} on {selectedShort}
            </span>
          </div>
      </div>}
      {!timelineLoading && Object.values(itemsByDate).every(arr => arr.length === 0) && (
        <div className="rounded-lg border border-dashed border-border/50 p-6 text-center mt-4">
          <CalendarIcon className="h-8 w-8 text-muted-foreground/30 mx-auto mb-2" />
          {/* Rule 4: when a filter is what emptied the month, say so and offer the way back. */}
          {filterType !== "all" || profileFilter !== "all" ? (
            <>
              <p className="text-sm text-muted-foreground mb-1">No events match the current filter this month</p>
              <button type="button" className="text-xs text-primary hover:underline" onClick={() => { setFilterType("all"); setProfileFilter("all"); }} data-testid="calendar-clear-filter">
                Clear filter
              </button>
            </>
          ) : (
            <>
              <p className="text-sm text-muted-foreground mb-1">No events this month</p>
              <p className="text-xs text-muted-foreground/70">Tell the AI: "Doctor appointment Friday at 2pm" or "Rex vet checkup next week"</p>
            </>
          )}
        </div>
      )}
      </div>{/* /left column */}
      {/* Right column: agenda for the selected day */}
      <aside ref={agendaRef} tabIndex={-1} className="mt-3 lg:mt-0 lg:col-span-1 lg:sticky lg:top-2 outline-none" data-testid="calendar-agenda-panel">
        {agendaPanel}
      </aside>
      </div>
      )}

      {/* Week View — Time-Blocked Layout */}
      {viewMode === "week" && !(timelineLoading && timelineItems.length === 0) && (() => {
        const weekStart = new Date(viewDate);
        weekStart.setDate(weekStart.getDate() - weekStart.getDay()); // Sunday
        const weekDays = Array.from({ length: 7 }, (_, i) => {
          const d = new Date(weekStart); d.setDate(d.getDate() + i);
          return { date: toLocalDateStr(d), day: d, label: WEEKDAYS[i], num: d.getDate() };
        });
        const HOURS = Array.from({ length: 15 }, (_, i) => i + 7); // 7am to 9pm
        const hourHeight = 40; // px per hour

        // Collect all-day items across the week
        const allDayByDate: Record<string, CalendarTimelineItem[]> = {};
        weekDays.forEach(wd => {
          allDayByDate[wd.date] = (itemsByDate[wd.date] || []).filter(i => !i.time || i.allDay);
        });
        const hasAnyAllDay = Object.values(allDayByDate).some(arr => arr.length > 0);

        return (
          <div className="cal-surface overflow-hidden">
            {/* Day headers */}
            <div className="grid border-b border-border" style={{ gridTemplateColumns: '40px repeat(7, 1fr)' }}>
              <div className="border-r border-border/40" />
              {weekDays.map(wd => {
                const isTodayCol = wd.date === todayStr;
                return (
                  <div key={wd.date} className={`text-center py-1.5 border-r border-border/40 ${isTodayCol ? 'bg-primary/5' : ''}`}>
                    <div className={`micro-label ${isTodayCol ? 'text-primary font-bold' : 'text-muted-foreground'}`}>{wd.label}</div>
                    <div className={`text-sm font-medium ${isTodayCol ? 'text-primary' : ''}`}>{wd.num}</div>
                  </div>
                );
              })}
            </div>

            {/* All-day row */}
            {hasAnyAllDay && (
              <div className="grid border-b border-border bg-muted/20" style={{ gridTemplateColumns: '40px repeat(7, 1fr)' }}>
                <div className="text-[11px] text-muted-foreground/50 text-right pr-1.5 py-1 border-r border-border/40">all day</div>
                {weekDays.map(wd => (
                  <div key={wd.date} className="px-0.5 py-0.5 border-r border-border/40 space-y-0.5">
                    {allDayByDate[wd.date]?.map(item => (
                      <button key={item.id} onClick={() => { setSelectedDate(wd.date); setDetailItem(item); }}
                        className="w-full text-left px-1 py-0.5 rounded text-[11px] truncate hover:opacity-80 transition-opacity text-white font-medium"
                        style={{ backgroundColor: TYPE_COLORS[item.type] || '#888' }}>
                        {item.title}
                      </button>
                    ))}
                  </div>
                ))}
              </div>
            )}

            {/* Time grid */}
            <div className="overflow-y-auto" style={{ maxHeight: '500px' }}>
              <div className="grid relative" style={{ gridTemplateColumns: '40px repeat(7, 1fr)' }}>
                {/* Hour rows */}
                {HOURS.map(h => (
                  <div key={h} className="contents">
                    <div className="text-[11px] text-muted-foreground/50 text-right pr-1.5 border-r border-border/40 -mt-1.5" style={{ height: `${hourHeight}px` }}>
                      {h === 0 ? '12am' : h === 12 ? '12pm' : h > 12 ? `${h - 12}pm` : `${h}am`}
                    </div>
                    {weekDays.map(wd => {
                      const isTodayCol = wd.date === todayStr;
                      return (
                        <div key={wd.date} className={`border-t border-r border-border/20 relative ${isTodayCol ? 'bg-primary/[0.02]' : ''}`} style={{ height: `${hourHeight}px` }} />
                      );
                    })}
                  </div>
                ))}

                {/* Event blocks overlaid on the grid */}
                {weekDays.map((wd, colIdx) => {
                  const timedItems = (itemsByDate[wd.date] || []).filter(i => i.time && !i.allDay);
                  return timedItems.map(item => {
                    const [hStr, mStr] = (item.time || '00:00').split(':');
                    const startHour = parseInt(hStr, 10) + parseInt(mStr, 10) / 60;
                    let endHour = startHour + 1; // default 1 hour
                    if (item.endTime) {
                      const [eH, eM] = item.endTime.split(':');
                      endHour = parseInt(eH, 10) + parseInt(eM, 10) / 60;
                    }
                    const top = (startHour - 7) * hourHeight;
                    const height = Math.max((endHour - startHour) * hourHeight, 18);
                    // Column position: skip the time-label column (40px), then position in the right day column
                    const leftPct = ((colIdx) / 7) * 100;
                    const widthPct = 100 / 7;
                    return (
                      <button
                        key={item.id}
                        onClick={() => { setSelectedDate(wd.date); setDetailItem(item); }}
                        className="absolute rounded px-1 py-0.5 text-[11px] leading-tight truncate text-left hover:opacity-90 transition-opacity overflow-hidden cursor-pointer border border-white/10"
                        style={{
                          top: `${top}px`,
                          height: `${height}px`,
                          left: `calc(40px + ${leftPct}% + 1px)`,
                          width: `calc(${widthPct}% - 3px)`,
                          backgroundColor: `${TYPE_COLORS[item.type] || '#888'}dd`,
                          color: '#fff',
                          zIndex: 5,
                        }}
                      >
                        <span className="font-medium">{item.title}</span>
                        {height >= 30 && <div className="text-[11px] opacity-80">{fmt12(item.time)}{item.endTime ? ` – ${fmt12(item.endTime)}` : ''}</div>}
                      </button>
                    );
                  });
                })}
              </div>
            </div>
          </div>
        );
      })()}

      {/* Day View */}
      {viewMode === "day" && !(timelineLoading && timelineItems.length === 0) && (() => {
        const dayStr = toLocalDateStr(viewDate);
        const dayItems = (itemsByDate[dayStr] || []).sort((a, b) => (a.time || "99:99").localeCompare(b.time || "99:99"));
        const timedItems = dayItems.filter(i => i.time);
        const allDayItems = dayItems.filter(i => !i.time);
        return (
          <div className="cal-surface overflow-hidden">
            <div className="p-3 border-b border-border bg-muted/30">
              <h3 className="text-sm font-semibold">
                {viewDate.toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric" })}
              </h3>
              <p className="text-xs text-muted-foreground">{dayItems.length} item{dayItems.length !== 1 ? "s" : ""}</p>
            </div>
            {allDayItems.length > 0 && (
              <div className="px-3 py-2 border-b border-border bg-muted/10">
                <p className="text-xs font-medium text-muted-foreground uppercase mb-1">All Day</p>
                {/* A task ticked off in the Task Manager must READ as done here
                    too (QA 2026-07-29 CRUD-T1-002: the occurrence stayed plain
                    black text, so the calendar quietly disagreed with the task
                    list). The month grid already struck completed items
                    through; the Day and Agenda views did not. */}
                {allDayItems.map(item => (
                  <button key={item.id} onClick={() => setDetailItem(item)}
                    className={`flex items-center gap-2 w-full text-left py-1.5 px-2 rounded hover:bg-muted/50 transition-colors ${item.completed ? "opacity-60" : ""}`}
                    style={{ borderLeft: `3px solid ${TYPE_COLORS[item.type] || "#888"}` }}>
                    <span className={`text-xs ${item.completed ? "line-through text-muted-foreground" : ""}`}>
                      {item.completed ? "✓ " : ""}{item.title}
                    </span>
                    <Badge variant="outline" className="text-xs-tight ml-auto">{item.type}</Badge>
                  </button>
                ))}
              </div>
            )}
            <div className="divide-y divide-border/50">
              {timedItems.length === 0 && allDayItems.length === 0 && (
                <div className="p-6 text-center text-xs text-muted-foreground">No items scheduled</div>
              )}
              {timedItems.map(item => (
                <button key={item.id} onClick={() => setDetailItem(item)}
                  className={`flex items-center gap-3 w-full text-left py-2.5 px-3 hover:bg-muted/50 transition-colors ${item.completed ? "opacity-60" : ""}`}>
                  <span className="text-xs text-muted-foreground w-14 shrink-0">{fmt12(item.time)}</span>
                  <div className="w-1 h-6 rounded-full shrink-0" style={{ backgroundColor: TYPE_COLORS[item.type] || "#888" }} />
                  <div className="flex-1 min-w-0">
                    <p className={`text-xs font-medium truncate ${item.completed ? "line-through text-muted-foreground" : ""}`}>
                      {item.completed ? "✓ " : ""}{item.title}
                    </p>
                    {item.description && <p className="text-xs text-muted-foreground truncate">{item.description}</p>}
                  </div>
                  <Badge variant="outline" className="text-xs-tight shrink-0">{item.type}</Badge>
                </button>
              ))}
            </div>
          </div>
        );
      })()}

      {/* Agenda View — scrollable chronological list */}
      {viewMode === "agenda" && (() => {
        const now = new Date();
        const allItems = Object.values(itemsByDate).flat();
        const agendaEvents = [...allItems]
          .filter(ev => new Date(ev.date || '') >= new Date(toLocalDateStr(now)))
          .sort((a, b) => new Date(a.date || '').getTime() - new Date(b.date || '').getTime() || (a.time || '').localeCompare(b.time || ''))
          .slice(0, 50);
        
        const grouped: Record<string, typeof agendaEvents> = {};
        for (const ev of agendaEvents) {
          const dateStr = new Date(ev.date + 'T12:00:00').toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' });
          if (!grouped[dateStr]) grouped[dateStr] = [];
          grouped[dateStr].push(ev);
        }
        
        if (Object.keys(grouped).length === 0) {
          return (
            <div className="text-center py-12">
              <CalendarDays className="h-12 w-12 text-muted-foreground/20 mx-auto mb-3" />
              <p className="text-sm text-muted-foreground">No upcoming events</p>
            </div>
          );
        }
        
        return (
          <div className="space-y-4 pb-8">
            {Object.entries(grouped).map(([dateStr, events]) => (
              <div key={dateStr}>
                <div className="sticky top-0 bg-background/80 backdrop-blur-sm rounded-lg py-1.5 px-2 z-10">
                  <span className="micro-label text-primary">{dateStr}</span>
                </div>
                <div className="space-y-1.5 mt-1">
                  {events.map((ev: any, i: number) => {
                    const typeColor = ev.type === 'task' ? '#8b5cf6' : ev.type === 'obligation' ? '#f59e0b' : ev.type === 'habit' ? '#10b981' : '#3b82f6';
                    return (
                      <div key={`${ev.id}-${i}`}
                        className={`cal-item flex items-start gap-3 p-3 cursor-pointer pressable ${ev.completed ? "opacity-60" : ""}`}
                        style={{ "--accent-hsl": itemAccent(ev) } as CSSProperties}
                        onClick={() => { setSelectedDate(ev.date); setDetailItem(ev); }}>
                        <div className="w-1 self-stretch rounded-full shrink-0 mt-0.5" style={{ background: ev.color || typeColor }} />
                        <div className="flex-1 min-w-0">
                          <p className={`text-sm font-medium truncate ${ev.completed ? "line-through text-muted-foreground" : "text-foreground"}`}>
                            {ev.completed ? "✓ " : ""}{ev.title}
                          </p>
                          <div className="flex items-center gap-2 mt-0.5">
                            {ev.time && <span className="text-xs text-muted-foreground">{fmt12(ev.time)}</span>}
                            {ev.type && <span className="text-xs text-muted-foreground capitalize">{ev.type}</span>}
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        );
      })()}

      {/* Selected-day agenda for week + agenda modes. In MONTH mode the agenda
          lives in the right-hand panel next to the grid (see above); in DAY mode
          the day view already lists everything, so we skip it to avoid double
          rendering (BUG-CAL-005). */}
      {(viewMode === "week" || viewMode === "agenda") && selectedDate && agendaPanel}

      {/* Add Event Dialog */}
      {addOpen && (
        <EventFormDialog
          open={addOpen}
          onClose={() => { formClosedAt.current = Date.now(); setAddOpen(false); setQuickAddDate(null); }}
          defaultDate={quickAddDate ?? selectedDate}
        />
      )}

      {/* Edit Event Dialog */}
      {editEvent && (
        <EventFormDialog
          open={!!editEvent}
          onClose={() => { formClosedAt.current = Date.now(); setEditEvent(null); }}
          eventId={editEvent.id}
          initial={{
            title: editEvent.title,
            date: editEvent.date,
            time: editEvent.time ?? "",
            endTime: editEvent.endTime ?? "",
            allDay: editEvent.allDay,
            description: editEvent.description ?? "",
            location: editEvent.location ?? "",
            category: editEvent.category,
            recurrence: editEvent.recurrence,
            recurrenceEnd: editEvent.recurrenceEnd ?? "",
            linkedProfiles: editEvent.linkedProfiles,
          }}
        />
      )}

      {/* Recurring-event edit scope chooser */}
      {editScopeItem && (
        <AlertDialog open onOpenChange={(o) => { if (!o) setEditScopeItem(null); }}>
          <AlertDialogContent data-testid="dialog-edit-scope">
            <AlertDialogHeader>
              <AlertDialogTitle>Edit "{editScopeItem.title}"</AlertDialogTitle>
              <AlertDialogDescription>
                This event repeats ({editScopeItem.meta?.recurrence}). What would you like to change?
              </AlertDialogDescription>
            </AlertDialogHeader>
            <div className="flex flex-col gap-2">
              <Button
                variant="outline"
                data-testid="btn-edit-scope-one"
                onClick={async () => {
                  const it = editScopeItem;
                  setEditScopeItem(null);
                  try {
                    const ev: CalendarEvent = await apiRequest("GET", `/api/events/${it.sourceId}`).then(r => r.json());
                    setOneOffDraft({
                      seriesId: ev.id,
                      date: String(it.date || "").slice(0, 10),
                      initial: {
                        title: ev.title,
                        date: String(it.date || "").slice(0, 10),
                        time: ev.time ?? "",
                        endTime: ev.endTime ?? "",
                        allDay: ev.allDay,
                        description: ev.description ?? "",
                        location: ev.location ?? "",
                        category: ev.category,
                        recurrence: "none",
                        linkedProfiles: ev.linkedProfiles,
                      },
                    });
                  } catch (err) { console.error("[CalendarView] failed to load event for one-off edit:", err); }
                }}
              >Just this date ({fmtDateFull(editScopeItem.date)})</Button>
              <Button
                variant="outline"
                data-testid="btn-edit-scope-all"
                onClick={async () => {
                  const it = editScopeItem;
                  setEditScopeItem(null);
                  try {
                    const ev: CalendarEvent = await apiRequest("GET", `/api/events/${it.sourceId}`).then(r => r.json());
                    setEditEvent(ev);
                  } catch (err) { console.error("[CalendarView] failed to load event for edit:", err); }
                }}
              >All occurrences</Button>
              <AlertDialogCancel className="mt-0">Cancel</AlertDialogCancel>
            </div>
          </AlertDialogContent>
        </AlertDialog>
      )}

      {/* "Just this date" edit — a detached one-off copy of the occurrence.
          Saving creates the standalone event AND skips the original slot in
          the series, so the calendar shows exactly one (edited) entry. */}
      {oneOffDraft && (
        <EventFormDialog
          open
          onClose={() => setOneOffDraft(null)}
          initial={oneOffDraft.initial}
          defaultDate={oneOffDraft.date}
          onSaved={() => {
            const { seriesId, date } = oneOffDraft;
            void (async () => {
              try {
                await setEventOccurrence(seriesId, date, "skip");
              } catch (err) {
                console.error("[CalendarView] failed to detach occurrence from series:", err);
              } finally {
                queryClient.invalidateQueries({ queryKey: ["/api/events"] });
                queryClient.invalidateQueries({ queryKey: ["/api/calendar/timeline"] });
              }
            })();
          }}
        />
      )}

      {/* Event Detail Dialog */}
      {/* The grid opens the SAME detail screen as the Recurring list
          (CalendarItemDetail); the dialog below is only the fallback for an
          item the occurrence stream does not carry. */}
      {liveDetailItem && (
        <GridDetailHost
          item={liveDetailItem}
          onClose={() => setDetailItem(null)}
          fallback={
            <EventDetailDialog
              open={!!liveDetailItem}
              onClose={() => setDetailItem(null)}
              item={liveDetailItem}
              onEdit={handleEditFromDetail}
            />
          }
        />
      )}

      {/* Calendar Manager — full management panel for every time-based item */}
      <CalendarManagerPanel open={managerOpen} onOpenChange={setManagerOpen} />
    </div>
  );
}
