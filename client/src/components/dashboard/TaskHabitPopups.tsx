// ── Tasks + Habits popups (extracted from pages/dashboard.tsx, 2026-07-08) ───
// Moved verbatim so the hub KPI strip (eagerly loaded) and any other surface
// can open the SAME popups the dashboard KPI tiles use, without importing the
// ~7k-line dashboard page chunk. Exported: HabitsPopup.
// Behavior is unchanged — only the module boundary moved.
import { useState, useEffect, useMemo, useRef } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { useLocation } from "wouter";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { invalidateDomain } from "@/lib/cache-bus";
import { habitDayProgress, habitsDayRollup, bestHabitStreak } from "@shared/habit-progress";
import { useToast } from "@/hooks/use-toast";
import { formatApiError } from "@/lib/formatError";
import { Skeleton } from "@/components/ui/skeleton";
import { BubbleModal } from "@/components/ui/bubble-modal";
import { EmptyState } from "@/components/ui/empty-state";
import { TimeRangeSelector } from "@/components/ui/time-range";
import { ActiveFilterNotice } from "@/components/ActiveFilterNotice";
import { habitAccent } from "@/lib/habit-visuals";
import { iconByName } from "@/lib/icon-map";
import { RingStack, tone } from "@/components/tracker-detail";

// Habits are an Executive-tab concept; they take its accent so opening
// this popup from anywhere still reads as the same part of the app.
const HABITS_ACCENT = "155 65% 45%";
// The same accents as "H S%" pairs, for tone()/RingStack (lightness follows
// the popup's light/dark --td-l).
const HABITS_HS = "155 65%";
const HABIT_PERIOD_OPTIONS = [
  { value: "today", label: "Today" }, { value: "week", label: "Week" },
  { value: "month", label: "Month" }, { value: "year", label: "Year" },
] as const;
import { AlertDialog } from "@/components/ui/alert-dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Calendar, Check, CheckCircle2, Clock, Flame, ListChecks, Plus, Sparkles, Target, Sun, Sunrise, Sunset, Moon, Brain, PenLine, Droplets, Dumbbell, Footprints, BookOpen, Apple, Pill, Music, StretchHorizontal, Star, Infinity as InfinityIcon, type LucideIcon } from "lucide-react";

// The Tasks popup that lived here was a second task manager beside the Tasks
// page; it was removed (owner, 2026-12-01: "there should only be one version").
// Every Tasks button opens the Tasks page (lib/open-tasks).

export function HabitsPopup({ open, onClose, filterIds = [], filterMode = "everyone" }: { open: boolean; onClose: () => void; filterIds?: string[]; filterMode?: string }) {
  const { toast } = useToast();
  const today = new Date().toLocaleDateString('en-CA');
  const [, navigate] = useLocation();
  const [addingHabit, setAddingHabit] = useState(false);
  const [newHabitName, setNewHabitName] = useState('');
  const [period, setPeriod] = useState<'today' | 'week' | 'month' | 'year'>('today');
  const [timeFilter, setTimeFilter] = useState<'all' | 'morning' | 'afternoon' | 'evening' | 'night'>('all');
  // Force refetch when popup opens — prevents stale cache after AI chat mutations
  useEffect(() => { if (open) { queryClient.invalidateQueries({ queryKey: ["/api/habits"] }); } }, [open]);

  // BUG (user report: "Add Habit does nothing"): the habit was created WITHOUT
  // linkedProfiles, so under an active profile filter the new habit was
  // instantly filtered OUT of the list — created but invisible. Attribute it to
  // the single selected profile (else self), same rule as every quick-add.
  const [newHabitFrequency, setNewHabitFrequency] = useState<'daily' | 'weekly'>('daily');
  const [newHabitTimeOfDay, setNewHabitTimeOfDay] = useState<'anytime' | 'morning' | 'afternoon' | 'evening' | 'bedtime'>('anytime');
  const [newHabitProfileId, setNewHabitProfileId] = useState('');
  // Which habit row has its inline schedule editor open (the "habit profile" edit).
  const [editingScheduleId, setEditingScheduleId] = useState<string | null>(null);
  const { data: habitProfiles = [] } = useQuery<any[]>({ queryKey: ['/api/profiles'], enabled: open });
  const habitOwnerId = useMemo(() => {
    if (newHabitProfileId) return newHabitProfileId;
    if (filterMode === 'selected' && filterIds.length === 1) return filterIds[0];
    return (habitProfiles.find((p: any) => p.type === 'self')?.id) || '';
  }, [newHabitProfileId, filterMode, filterIds, habitProfiles]);
  const createHabitMutation = useMutation({
    mutationFn: (vars: { name: string; frequency: string; profileId?: string; timeOfDay?: string }) =>
      apiRequest('POST', '/api/habits', {
        name: vars.name,
        frequency: vars.frequency,
        ...(vars.timeOfDay ? { timeOfDay: vars.timeOfDay } : {}),
        ...(vars.profileId ? { linkedProfiles: [vars.profileId] } : {}),
      }),
    onSuccess: (_d, vars) => {
      setNewHabitName(''); setAddingHabit(false);
      // Cache bus: habits domain covers /api/habits + dashboard-enhanced +
      // stats (+ activity/insights) in one consolidated shot.
      invalidateDomain('habits');
      toast({ title: 'Habit created', description: vars.name });
    },
    onError: (err: any) => toast({ title: 'Failed to create habit', description: formatApiError(err), variant: 'destructive' }),
  });
  const submitNewHabit = () => {
    if (!newHabitName.trim() || createHabitMutation.isPending) return;
    createHabitMutation.mutate({
      name: newHabitName.trim(),
      frequency: newHabitFrequency,
      profileId: habitOwnerId || undefined,
      ...(newHabitTimeOfDay !== 'anytime' ? { timeOfDay: newHabitTimeOfDay } : {}),
    });
    setNewHabitTimeOfDay('anytime');
  };

  const habitsProfileParam = filterMode === "selected" && filterIds.length > 0 ? `?profileIds=${filterIds.join(",")}` : "";
  // PERF: isPending (not isLoading) so placeholderData keeps prior habits visible on filter switch.
  const { data: habitsRaw = [], isPending: habitsLoading } = useQuery<any[]>({
    queryKey: ["/api/habits", filterMode, ...filterIds],
    queryFn: () => apiRequest("GET", `/api/habits${habitsProfileParam}`).then(r => r.json()),
    enabled: open,
  });
  const isLoading = habitsLoading;
  const habits = habitsRaw;

  // Optimistically bump stats.habitCompletionRate so the dashboard
  // donut ring jumps to 100% the instant the user marks every habit
  // done, instead of waiting on the server roundtrip.
  const recomputeStatsHabitRate = (habitsList: any[]) => {
    if (!habitsList || habitsList.length === 0) return;
    const total = habitsList.filter((h: any) => !h.archivedAt).length;
    if (total === 0) return;
    const completed = habitsList.filter((h: any) =>
      !h.archivedAt && (h.checkins || []).some((c: any) => c.date === today)
    ).length;
    const pct = Math.round((completed / total) * 100);
    const statsKey = ["/api/stats", filterMode, ...filterIds];
    queryClient.setQueryData<any>(statsKey, (old: any) => {
      if (!old) return old;
      return { ...old, habitCompletionRate: pct, totalHabits: total };
    });
  };

  const checkinMutation = useMutation({
    mutationFn: ({ id }: { id: string }) => apiRequest("POST", `/api/habits/${id}/checkin`, { date: today }),
    onMutate: async ({ id }) => {
      await queryClient.cancelQueries({ queryKey: ["/api/habits"] });
      const prev = queryClient.getQueriesData<any[]>({ queryKey: ["/api/habits"] });
      const prevStats = queryClient.getQueryData<any>(["/api/stats", filterMode, ...filterIds]);
      // Optimistically add today's check-in to the habit AND bump its streak so
      // the flame/streak chip paints instantly; the server-computed streak
      // reconciles on the onSettled invalidation.
      queryClient.setQueriesData<any[]>({ queryKey: ["/api/habits"] }, (old) =>
        (old || []).map((h: any) => h.id === id
          ? {
              ...h,
              checkins: [...(h.checkins || []), { date: today, id: 'tmp-' + Date.now() }],
              currentStreak: (h.checkins || []).some((c: any) => c.date === today)
                ? h.currentStreak
                : Number(h.currentStreak || 0) + 1,
            }
          : h)
      );
      // Recompute completion% from the (now-updated) cache.
      const updated = queryClient.getQueryData<any[]>(["/api/habits", filterMode, ...filterIds]);
      if (updated) recomputeStatsHabitRate(updated);
      return { prev, prevStats };
    },
    onError: (_e: any, _v: any, ctx: any) => {
      if (ctx?.prev) for (const [key, data] of ctx.prev) queryClient.setQueryData(key, data);
      if (ctx?.prevStats !== undefined) queryClient.setQueryData(["/api/stats", filterMode, ...filterIds], ctx.prevStats);
      toast({ title: "Failed to check in habit", variant: "destructive" });
    },
    onSettled: () => {
      invalidateDomain("habits");
    },
  });

  // Un-check (toggle off) today's completion. The design's check button toggles,
  // so tapping a completed habit must remove today's check-in.
  const deleteCheckinMutation = useMutation({
    mutationFn: async ({ id, checkinId }: { id: string; checkinId: string }) => {
      // Idempotent un-check: 404 = already gone (stale render / double tap);
      // the desired state holds, so don't surface a red error for it.
      try {
        await apiRequest("DELETE", `/api/habits/${id}/checkin/${checkinId}`);
      } catch (e: any) {
        if (!String(e?.message || "").startsWith("404")) throw e;
      }
    },
    onMutate: async ({ id }) => {
      await queryClient.cancelQueries({ queryKey: ["/api/habits"] });
      const prev = queryClient.getQueriesData<any[]>({ queryKey: ["/api/habits"] });
      const prevStats = queryClient.getQueryData<any>(["/api/stats", filterMode, ...filterIds]);
      // Mirror of the check-in path: drop today's check-in and walk the streak
      // back optimistically; server confirms via the onSettled invalidation.
      queryClient.setQueriesData<any[]>({ queryKey: ["/api/habits"] }, (old) =>
        (old || []).map((h: any) => h.id === id
          ? {
              ...h,
              checkins: (h.checkins || []).filter((c: any) => c.date !== today),
              currentStreak: (h.checkins || []).some((c: any) => c.date === today)
                ? Math.max(0, Number(h.currentStreak || 0) - 1)
                : h.currentStreak,
            }
          : h)
      );
      const updated = queryClient.getQueryData<any[]>(["/api/habits", filterMode, ...filterIds]);
      if (updated) recomputeStatsHabitRate(updated);
      return { prev, prevStats };
    },
    onError: (_e: any, _v: any, ctx: any) => {
      if (ctx?.prev) for (const [key, data] of ctx.prev) queryClient.setQueryData(key, data);
      if (ctx?.prevStats !== undefined) queryClient.setQueryData(["/api/stats", filterMode, ...filterIds], ctx.prevStats);
      toast({ title: "Failed to update habit", variant: "destructive" });
    },
    onSettled: () => { invalidateDomain("habits"); },
  });

  // Edit a habit's schedule (time-of-day / precise time) from its profile row.
  const updateHabitMutation = useMutation({
    mutationFn: ({ id, changes }: { id: string; changes: Record<string, any> }) =>
      apiRequest('PATCH', `/api/habits/${id}`, changes),
    onMutate: async ({ id, changes }) => {
      await queryClient.cancelQueries({ queryKey: ['/api/habits'] });
      const prev = queryClient.getQueriesData<any[]>({ queryKey: ['/api/habits'] });
      queryClient.setQueriesData<any[]>({ queryKey: ['/api/habits'] }, (old) =>
        (old || []).map((h: any) => h.id === id ? { ...h, ...changes } : h));
      return { prev };
    },
    onError: (_e: any, _v: any, ctx: any) => {
      if (ctx?.prev) for (const [key, data] of ctx.prev) queryClient.setQueryData(key, data);
      toast({ title: 'Failed to update schedule', variant: 'destructive' });
    },
    onSettled: () => { invalidateDomain('habits'); },
  });
  const setHabitSchedule = (h: any, timeOfDay: string, scheduledTime?: string | null) => {
    updateHabitMutation.mutate({
      id: h.id,
      changes: {
        timeOfDay,
        // Clear a precise time when switching to a named slot; keep/replace it
        // for custom. Send null to unset so the server column is cleared.
        scheduledTime: scheduledTime === undefined ? (h.scheduledTime || null) : scheduledTime,
      },
    });
  };

  const active = useMemo(() => habits.filter((h: any) => !h.archivedAt), [habits]);

  // ── Derived view state for the redesigned Habits screen ──────────────────
  const dateKey = (d: Date) => d.toLocaleDateString('en-CA');
  const periodDays = period === 'today' ? 1 : period === 'week' ? 7 : period === 'month' ? 30 : 365;
  const last7 = useMemo(() => {
    const arr: string[] = []; const t = new Date();
    for (let i = 6; i >= 0; i--) { const d = new Date(t); d.setDate(t.getDate() - i); arr.push(dateKey(d)); }
    return arr;
  }, []);
  const windowDates = useMemo(() => {
    const arr: string[] = []; const t = new Date();
    for (let i = periodDays - 1; i >= 0; i--) { const d = new Date(t); d.setDate(t.getDate() - i); arr.push(dateKey(d)); }
    return arr;
  }, [periodDays]);
  // A habit can require several completions a day, each its own check-in row.
  // "Done" is the DAY's target being met — not "there is at least one row" —
  // and everything below reads it through the one shared module so this popup,
  // the habits page and the server can't disagree (shared/habit-progress.ts).
  const isDone = (h: any, dk: string) => habitDayProgress(h, dk).isComplete;
  const progressOn = (h: any, dk: string) => habitDayProgress(h, dk);
  const togglePending = checkinMutation.isPending || deleteCheckinMutation.isPending;
  /**
   * The main button records or removes ONE occurrence.
   *
   * On a 2× daily habit: tap → 1 of 2 (50%), tap → 2 of 2 (100%), tap → back to
   * 1 of 2. It used to check in once and then delete that check-in, so a
   * twice-daily habit could never reach its own target from this screen.
   */
  const toggleToday = (h: any) => {
    const p = progressOn(h, today);
    if (p.isComplete) {
      const last = p.occurrences[p.occurrences.length - 1]?.checkin;
      if (last?.id) deleteCheckinMutation.mutate({ id: h.id, checkinId: last.id });
      return;
    }
    checkinMutation.mutate({ id: h.id });
  };
  /** Tap occurrence N directly: fill the next one, or undo that exact one. */
  const toggleOccurrence = (h: any, occ: any) => {
    if (occ.done && occ.checkin?.id && !String(occ.checkin.id).startsWith('tmp-')) {
      deleteCheckinMutation.mutate({ id: h.id, checkinId: occ.checkin.id });
    } else if (!occ.done) {
      checkinMutation.mutate({ id: h.id });
    }
  };
  // Time-of-day bucket. Prefer the habit's EXPLICIT schedule (editable from the
  // habit profile); fall back to inferring the slot from the most recent
  // check-in timestamp only when no schedule is set.
  const TOD_TO_BUCKET: Record<string, string | null> = {
    morning: 'morning', afternoon: 'afternoon', evening: 'evening',
    bedtime: 'night', anytime: null,
  };
  const bucketOf = (h: any): string | null => {
    if (h.timeOfDay) return TOD_TO_BUCKET[h.timeOfDay] ?? null;
    const cs = h.checkins || []; if (!cs.length) return null;
    const last = cs[cs.length - 1];
    const hr = new Date(last.timestamp || `${last.date}T12:00:00`).getHours();
    if (hr >= 5 && hr < 12) return 'morning';
    if (hr >= 12 && hr < 17) return 'afternoon';
    if (hr >= 17 && hr < 21) return 'evening';
    return 'night';
  };
  // Human label for a habit's scheduled slot, shown on each row.
  const TOD_LABEL: Record<string, string> = {
    morning: 'Morning', afternoon: 'Afternoon', evening: 'Evening',
    bedtime: 'Bedtime', anytime: 'Anytime',
  };
  // One glyph per slot, shared by the filter strip, the add form and the
  // schedule editor (lucide, not emoji — emoji render differently per OS).
  const SLOT_ICON: Record<string, LucideIcon> = {
    morning: Sunrise, afternoon: Sun, evening: Sunset, night: Moon, bedtime: Moon, anytime: InfinityIcon,
  };
  const fmtTime = (t?: string) => {
    if (!t || !/^\d{2}:\d{2}$/.test(t)) return '';
    const [hStr, m] = t.split(':'); let h = parseInt(hStr, 10);
    const ampm = h >= 12 ? 'PM' : 'AM'; h = h % 12 || 12;
    return `${h}:${m} ${ampm}`;
  };
  const schedLabel = (h: any): string | null => {
    if (h.scheduledTime && /^\d{2}:\d{2}$/.test(h.scheduledTime)) return fmtTime(h.scheduledTime);
    if (h.timeOfDay) return TOD_LABEL[h.timeOfDay] || null;
    return null;
  };
  // A habit's glyph: its stored icon when that names a known lucide icon
  // (the Habits page stores names like "Droplets"), else a guess from the
  // name, else the habits concept icon. Same keyword table the emoji used.
  const guessHabitIcon = (name: string): LucideIcon => {
    const n = (name || '').toLowerCase();
    if (n.includes('meditat') || n.includes('mindful')) return Brain;
    if (n.includes('journal') || n.includes('write') || n.includes('diary')) return PenLine;
    if (n.includes('water') || n.includes('hydrat')) return Droplets;
    if (n.includes('run') || n.includes('jog')) return Footprints;
    if (n.includes('exercise') || n.includes('workout') || n.includes('gym') || n.includes('lift')) return Dumbbell;
    if (n.includes('walk') || n.includes('step')) return Footprints;
    if (n.includes('read') || n.includes('book')) return BookOpen;
    if (n.includes('sleep') || n.includes('bed')) return Moon;
    if (n.includes('eat') || n.includes('food') || n.includes('meal') || n.includes('sugar')) return Apple;
    if (n.includes('vitamin') || n.includes('pill') || n.includes('medication') || n.includes('medicine')) return Pill;
    if (n.includes('teeth') || n.includes('brush') || n.includes('dental')) return Sparkles;
    if (n.includes('guitar') || n.includes('music') || n.includes('piano') || n.includes('practic')) return Music;
    if (n.includes('wake') || n.includes('morning')) return Sunrise;
    if (n.includes('stretch') || n.includes('yoga')) return StretchHorizontal;
    return Star;
  };
  const habitIconOf = (h: any): LucideIcon => iconByName(h.icon, guessHabitIcon(h.name));
  // Row order is FROZEN for the life of the open popup (2026-07-29 tester
  // report: sorting by live streak re-ordered the list mid-tap, so rapid
  // toggles landed on the wrong habit — same failure mode as the bills PAY
  // race). Each habit gets its position the first time it appears (streak
  // order at that moment) and keeps it until the popup closes.
  const habitOrderRef = useRef<Map<string, number>>(new Map());
  useEffect(() => { if (!open) habitOrderRef.current = new Map(); }, [open]);
  const visible = useMemo(() => {
    const list = active.filter((h: any) => timeFilter === 'all' || bucketOf(h) === timeFilter);
    const order = habitOrderRef.current;
    const newcomers = list.filter((h: any) => !order.has(h.id))
      .sort((a: any, b: any) => (b.currentStreak || 0) - (a.currentStreak || 0) || (a.name || '').localeCompare(b.name || ''));
    for (const h of newcomers) order.set(h.id, order.size);
    return [...list].sort((a: any, b: any) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
  }, [active, timeFilter, open]);

  // Summary metrics, counted in OCCURRENCES rather than habits.
  //
  // The ring used to divide "habits with any check-in" by "habits × days", so a
  // day needing four doses across two habits read 100% after two taps. It also
  // credited days a habit was never scheduled for. Both are fixed by asking
  // habitsDayRollup per day: unscheduled days contribute nothing to either side.
  const totalActive = active.length;
  const windowRollups = windowDates.map((dk) => habitsDayRollup(active, dk));
  const completedInWindow = windowRollups.reduce((s, r) => s + r.completed, 0);
  const possible = windowRollups.reduce((s, r) => s + r.required, 0);
  const overallPct = possible > 0 ? Math.round((completedInWindow / possible) * 100) : 0;
  const todayRollup = habitsDayRollup(active, today);
  const completedToday = todayRollup.completed;
  const bestStreak = bestHabitStreak(active);
  // Check-ins IN THE SELECTED PERIOD. This chip sits in a row the period
  // tabs scope, but it used to sum every check-in row the API returned (the
  // last 400 days) — "25 check-ins" under the Today tab on a day with 6.
  const windowSet = new Set(windowDates);
  const checkinsInWindow = active.reduce((s: number, h: any) =>
    s + (h.checkins || []).filter((c: any) => windowSet.has(String(c?.date || '').slice(0, 10))).length, 0);
  const completedStat = period === 'today' ? completedToday : completedInWindow;

  // Today's chip counts HABITS complete over habits scheduled — the same
  // ratio the dashboard Habits card shows ("2 / 7"), from the same rollup. It
  // used to count occurrences ("0/11" for the same day), so the two never
  // matched (QA 2026-09-18 F-42). The ring above still fills by occurrence.
  const STAT_CHIPS = [
    { Icon: CheckCircle2, color: '155 60% 48%', value: period === 'today' ? `${todayRollup.habitsComplete}/${todayRollup.habitsScheduled}` : completedStat, label: 'Completed' },
    { Icon: Flame, color: '28 90% 55%', value: bestStreak, label: 'Day Streak' },
    { Icon: Target, color: '262 70% 62%', value: totalActive, label: 'Habits' },
    { Icon: ListChecks, color: '205 90% 58%', value: checkinsInWindow, label: period === 'today' ? 'Check-ins today' : 'Check-ins' },
  ];
  const TIME_FILTERS = [
    { key: 'all', label: 'All' }, { key: 'morning', label: 'Morning' },
    { key: 'afternoon', label: 'Afternoon' }, { key: 'evening', label: 'Evening' }, { key: 'night', label: 'Night' },
  ] as const;

  return (
    // A SIXTH header design lived here: a centre-aligned title flanked by a
    // spacer and two 36px circles. BubbleModal now owns the frame; the add
    // control moves to headerRight, where every other popup puts its action.
    <BubbleModal
      open={open}
      onClose={() => { onClose(); setAddingHabit(false); setNewHabitName(''); }}
      title="Habits" icon={Flame} accent={HABITS_ACCENT} count={active.length}
      testId="popup-habits"
      headerRight={
        <button
          onClick={() => setAddingHabit(v => !v)}
          aria-label="Add habit"
          data-testid="button-add-habit"
          className={`pressable w-8 h-8 flex items-center justify-center rounded-full transition-colors ${addingHabit ? 'bg-primary text-primary-foreground' : 'bg-primary/15 text-primary hover:bg-primary/25'}`}
        >
          <Plus className="h-4 w-4" />
        </button>
      }
    >
        {/* Period tabs */}
        <TimeRangeSelector value={period} options={HABIT_PERIOD_OPTIONS} onChange={setPeriod}
          label="Habits period" testId="habits-popup-period" />

        {/* Inline add habit form — name + frequency + profile, saves on Enter/Add */}
        {addingHabit && (
          <div className="pt-2.5 space-y-2">
            <div className="flex gap-2">
              <input
                autoFocus
                className="flex-1 text-sm bg-muted/40 border border-border rounded-xl px-3 py-2.5 focus:outline-none focus:ring-2 focus:ring-primary placeholder:text-muted-foreground/50"
                placeholder="New habit name (e.g. Drink water)..."
                value={newHabitName}
                onChange={e => setNewHabitName(e.target.value)}
                onKeyDown={e => {
                  if (e.key === 'Enter') submitNewHabit();
                  if (e.key === 'Escape') { setAddingHabit(false); setNewHabitName(''); }
                }}
                data-testid="input-new-habit-name"
              />
              <button
                onClick={submitNewHabit}
                disabled={!newHabitName.trim() || createHabitMutation.isPending}
                className="px-4 py-2 bg-primary text-primary-foreground rounded-xl text-sm font-semibold disabled:opacity-40 shrink-0"
                data-testid="btn-new-habit-add"
              >
                {createHabitMutation.isPending ? '...' : 'Add'}
              </button>
            </div>
            <div className="flex gap-2">
              <Select value={newHabitFrequency} onValueChange={(v) => setNewHabitFrequency(v as 'daily' | 'weekly')}>
                <SelectTrigger className="h-9 text-xs flex-1" data-testid="select-new-habit-frequency"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="daily">Daily</SelectItem>
                  <SelectItem value="weekly">Weekly</SelectItem>
                </SelectContent>
              </Select>
              <Select value={habitOwnerId} onValueChange={setNewHabitProfileId}>
                <SelectTrigger className="h-9 text-xs flex-1" data-testid="select-new-habit-profile"><SelectValue placeholder="Profile" /></SelectTrigger>
                <SelectContent>
                  {habitProfiles
                    .filter((p: any) => ['self', 'person', 'pet'].includes(p.type))
                    .sort((a: any, b: any) => (a.type === 'self' ? -1 : b.type === 'self' ? 1 : (a.name || '').localeCompare(b.name || '')))
                    .map((p: any) => <SelectItem key={p.id} value={p.id}>{p.type === 'self' ? 'Me' : p.name}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
            {/* When during the day this habit should occur */}
            <div>
              <p className="micro-label text-muted-foreground/70 mb-1 flex items-center gap-1">
                <Clock className="h-3 w-3" /> When?
              </p>
              <div className="td-seg flex flex-wrap max-w-full" style={{ borderRadius: '1.1rem' }}>
                {(['anytime', 'morning', 'afternoon', 'evening', 'bedtime'] as const).map((slot) => {
                  const SlotIcon = SLOT_ICON[slot];
                  return (
                    <button key={slot} type="button" onClick={() => setNewHabitTimeOfDay(slot)}
                      aria-pressed={newHabitTimeOfDay === slot}
                      data-testid={`new-habit-tod-${slot}`}
                      className="td-seg-item capitalize">
                      <SlotIcon className="h-3.5 w-3.5" aria-hidden="true" />
                      {slot === 'bedtime' ? 'Bedtime' : slot}
                    </button>
                  );
                })}
              </div>
            </div>
          </div>
        )}

        {/* Summary: overall ring + stat chips */}
        <div className="pt-3">
          <div className="bubble flex items-center gap-3 p-3">
            {/* The tracker popups' ring, in the habits accent — the same
                green the Habits page summary uses. */}
            <RingStack size={68} stroke={7}
              rings={[{ pct: overallPct, hs: HABITS_HS, label: 'Overall' }]}
              center={<>
                <span className="text-sm font-bold tabular-nums leading-none">{overallPct}%</span>
                <span className="micro-label text-muted-foreground mt-0.5">Overall</span>
              </>} />
            <div className="grid flex-1 grid-cols-2 gap-x-2 gap-y-2.5">
              {STAT_CHIPS.map(({ Icon, color, value, label }) => (
                <div key={label} className="flex items-center gap-1.5">
                  <Icon className="h-4 w-4 shrink-0" style={{ color: `hsl(${color})` }} />
                  <div className="leading-none min-w-0">
                    <div className="text-sm font-bold tabular-nums">{value}</div>
                    <div className="text-[11px] text-muted-foreground truncate">{label}</div>
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>

        {/* Time-of-day filter chips */}
        <div className="pt-2.5 pb-1">
          <div className="td-seg flex flex-wrap max-w-full" role="group" aria-label="Filter habits by time of day" style={{ borderRadius: '1.1rem' }}>
            {TIME_FILTERS.map((f) => {
              const SlotIcon = f.key === 'all' ? null : SLOT_ICON[f.key];
              return (
                <button key={f.key} type="button" onClick={() => setTimeFilter(f.key)}
                  aria-pressed={timeFilter === f.key}
                  data-testid={`habits-time-filter-${f.key}`}
                  className="td-seg-item">
                  {SlotIcon && <SlotIcon className="h-3.5 w-3.5" aria-hidden="true" />}
                  {f.label}
                </button>
              );
            })}
          </div>
        </div>

        {/* Habit list — native scroll (ScrollArea is broken on iOS Safari in dialogs) */}
        <div className="pb-2">
          {isLoading ? (
            <div className="space-y-2 py-2">{[1, 2, 3, 4].map(i => <Skeleton key={i} className="h-16 rounded-2xl" />)}</div>
          ) : active.length === 0 ? (
            <EmptyState scope="global" icon={Flame} accent={HABITS_ACCENT} label="No habits tracked yet"
              ctaLabel="Add your first habit" onCta={() => setAddingHabit(true)} />
          ) : visible.length === 0 ? (
            // A filter hid them — say so, and offer the way back.
            <EmptyState scope="global" icon={Clock} accent={HABITS_ACCENT} label="No habits in this time block"
              hint={`${active.length} habit${active.length === 1 ? '' : 's'} hidden by the time filter.`}
              ctaLabel="Show all" onCta={() => setTimeFilter('all')} />
          ) : (
            <div className="space-y-2 pt-1">
              {/* Some habits hidden by the time filter — say so, never let a
                  short list pass for the whole account. */}
              {timeFilter !== 'all' && (
                <ActiveFilterNotice shown={visible.length} total={active.length}
                  noun={{ one: 'habit', many: 'habits' }}
                  labels={[TIME_FILTERS.find((f) => f.key === timeFilter)?.label || timeFilter]}
                  onClear={() => setTimeFilter('all')} testId="habits-time-filter-notice" />
              )}
              {visible.map((h: any) => {
                // The habit's own hue (or its palette slot) — habitAccent is the
                // one resolver the Habits page uses, so a habit keeps its colour.
                const hs = habitAccent(h).hs;
                // tone() takes lightness from the popup's --td-l, so the habit's
                // colour reads on both themes (the Habits page does the same).
                const color = tone(hs);
                const HabitIcon = habitIconOf(h);
                const dayProgress = progressOn(h, today);
                const done = dayProgress.isComplete;
                const multi = dayProgress.required > 1;
                const streak = h.currentStreak || 0;
                const freqLabel = (h.targetPerDay || 1) > 1 ? `${h.targetPerDay}× daily` : (h.frequency === 'weekly' ? 'Weekly' : 'Daily');
                const sLabel = schedLabel(h);
                const editing = editingScheduleId === h.id;
                return (
                  <div key={h.id} className="bubble">
                    <div className="flex items-center gap-3 px-3 py-2.5">
                      <span className="medallion" aria-hidden="true"
                        style={{ width: 40, height: 40, ["--accent-hsl" as any]: `${hs} 50%` }}>
                        <HabitIcon className="h-[18px] w-[18px]" style={{ color }} />
                      </span>
                      <div className="min-w-0 flex-1">
                        <p className="text-sm font-semibold truncate">{h.name}</p>
                        <p className="text-[11px] text-muted-foreground truncate">
                          {freqLabel}{sLabel ? ` · ${sLabel}` : ''}
                          {h.endDate ? ` · through ${h.endDate}` : ''}
                        </p>
                        {/* TODAY'S OCCURRENCES — one tappable dot each.
                            A multi-completion habit shows how far through the
                            day it is; tapping a filled dot undoes THAT
                            completion and leaves the others alone. */}
                        {multi && dayProgress.isScheduled && (
                          <div className="mt-1.5 flex items-center gap-1.5">
                            <div className="flex gap-1" data-testid={`habit-occurrences-${h.id}`}>
                              {dayProgress.occurrences.map((occ) => (
                                <button
                                  key={occ.index}
                                  type="button"
                                  disabled={togglePending}
                                  onClick={(e) => { e.stopPropagation(); toggleOccurrence(h, occ); }}
                                  aria-label={occ.done ? `Undo completion ${occ.position}` : `Record completion ${occ.position}`}
                                  title={occ.done ? `Completion ${occ.position} — tap to undo` : `Completion ${occ.position} of ${dayProgress.required}`}
                                  data-testid={`habit-occ-${h.id}-${occ.position}`}
                                  className="touch-manipulation active:scale-90 transition-transform"
                                  style={{ minWidth: 22, minHeight: 22, padding: 3 }}
                                >
                                  <span className="block h-3.5 w-3.5 rounded-full border-2 transition-colors"
                                    style={{
                                      background: occ.done ? color : 'transparent',
                                      borderColor: occ.done ? color : 'hsl(var(--muted-foreground) / 0.45)',
                                    }} />
                                </button>
                              ))}
                            </div>
                            <span className="text-[11px] tabular-nums text-muted-foreground" data-testid={`habit-progress-label-${h.id}`}>
                              {dayProgress.label} · {dayProgress.percent}%
                            </span>
                          </div>
                        )}
                        {/* The last 7 days: filled only when the whole day's
                            target was met, half-lit when it was started. */}
                        {/* Drawn as heatmap cells in the habit's own colour:
                            full when done, a lighter tint when started, a faint
                            wash when scheduled but missed, plain otherwise. */}
                        <div className="mt-1.5 flex gap-[3px]" aria-label="Last 7 days">
                          {last7.map((dk) => {
                            const p = progressOn(h, dk);
                            return (
                              <span key={dk} className="td-heat-cell block h-2.5 w-2.5" title={`${dk} — ${p.isScheduled ? p.label : 'not scheduled'}`}
                                style={{
                                  background: p.isComplete ? color
                                    // A started-but-unfinished day is neither a
                                    // success nor a blank — show it as partial.
                                    : p.isPartial ? tone(hs, 0.45)
                                    : p.isScheduled ? tone(hs, 0.12)
                                    : 'hsl(var(--muted) / 0.6)',
                                }} />
                            );
                          })}
                        </div>
                      </div>
                      <div className="flex flex-col items-end gap-1 shrink-0">
                        <button onClick={() => setEditingScheduleId(editing ? null : h.id)}
                          aria-label="Edit schedule" data-testid={`habit-edit-schedule-${h.id}`}
                          className={`flex h-6 w-6 items-center justify-center rounded-full transition-colors ${editing ? 'bg-primary/20 text-primary' : 'text-muted-foreground/60 hover:text-foreground hover:bg-muted'}`}>
                          <Clock className="h-3.5 w-3.5" />
                        </button>
                        <span className="flex items-center gap-0.5 text-[11px] font-semibold tabular-nums leading-none"
                          style={{ color: streak > 0 ? color : 'hsl(var(--muted-foreground))' }}>
                          {streak}
                          {streak > 0 && <Flame className="h-3 w-3" aria-hidden="true" />}
                        </span>
                        <span className="micro-label text-muted-foreground/70 leading-none">day streak</span>
                        <button onClick={() => toggleToday(h)} disabled={togglePending}
                          aria-label={done ? 'Mark not done today' : 'Mark done today'}
                          className="touch-manipulation active:scale-90 transition-transform mt-0.5"
                          style={{ minWidth: 40, minHeight: 40 }}>
                          <div className="flex h-7 w-7 items-center justify-center rounded-full border-2 transition-all"
                            style={{
                              background: done ? color : 'transparent',
                              borderColor: done || dayProgress.isPartial ? color : 'hsl(var(--muted-foreground) / 0.5)',
                            }}>
                            {done
                              ? <Check className="h-4 w-4 text-white" strokeWidth={3} />
                              /* Partial: say how far in, rather than showing an
                                 empty circle that reads as "not started". */
                              : dayProgress.isPartial
                                ? (
                                  /* "1/2" at the type scale's floor. A 10× habit
                                     would overflow the 28px circle, so past 9 the
                                     count alone carries it — the dots above have
                                     the full picture either way. */
                                  <span className="text-[11px] font-bold tabular-nums leading-none" style={{ color }}>
                                    {dayProgress.required >= 10 ? dayProgress.completed : `${dayProgress.completed}/${dayProgress.required}`}
                                  </span>
                                )
                                : null}
                          </div>
                        </button>
                      </div>
                    </div>
                    {/* Inline schedule editor — the editable "habit profile" schedule */}
                    {editing && (
                      <div className="border-t border-border/50 px-3 py-2.5 space-y-2">
                        <div className="flex items-center justify-between">
                          <p className="micro-label text-muted-foreground/70">Scheduled for</p>
                          <button type="button" onClick={() => setEditingScheduleId(null)}
                            data-testid={`habit-schedule-done-${h.id}`}
                            className="flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-semibold text-primary hover:bg-primary/10 transition-colors">
                            <Check className="h-3 w-3" /> Done
                          </button>
                        </div>
                        <div className="td-seg flex flex-wrap max-w-full" style={{ borderRadius: '1.1rem' }}>
                          {(['anytime', 'morning', 'afternoon', 'evening', 'bedtime'] as const).map((slot) => {
                            const activeSlot = (h.timeOfDay || 'anytime') === slot && !h.scheduledTime;
                            const SlotIcon = SLOT_ICON[slot];
                            return (
                              <button key={slot} type="button"
                                // Apply the slot and collapse the editor — picking a
                                // named slot is a complete edit, so close right away.
                                onClick={() => { setHabitSchedule(h, slot, null); setEditingScheduleId(null); }}
                                disabled={updateHabitMutation.isPending}
                                aria-pressed={activeSlot}
                                data-testid={`habit-tod-${slot}-${h.id}`}
                                className="td-seg-item capitalize disabled:opacity-50">
                                <SlotIcon className="h-3.5 w-3.5" aria-hidden="true" />
                                {slot === 'bedtime' ? 'Bedtime' : slot}
                              </button>
                            );
                          })}
                        </div>
                        <div className="flex items-center gap-2 pt-0.5">
                          <span className="text-[11px] text-muted-foreground flex items-center gap-1"><Clock className="h-3 w-3" /> Custom time</span>
                          <input type="time" value={h.scheduledTime || ''}
                            data-testid={`habit-custom-time-${h.id}`}
                            onChange={(e) => {
                              const v = e.target.value;
                              // Derive the slot from the chosen hour so the row still
                              // groups sensibly, and store the precise time.
                              const hr = v ? parseInt(v.split(':')[0], 10) : NaN;
                              const slot = isNaN(hr) ? 'anytime' : hr < 12 ? 'morning' : hr < 17 ? 'afternoon' : hr < 21 ? 'evening' : 'bedtime';
                              setHabitSchedule(h, slot, v || null);
                            }}
                            className="text-xs bg-muted/40 border border-border rounded-lg px-2 py-1 focus:outline-none focus:ring-2 focus:ring-primary" />
                          {h.scheduledTime && (
                            <button onClick={() => setHabitSchedule(h, h.timeOfDay || 'anytime', null)}
                              className="text-[11px] text-muted-foreground hover:text-foreground underline">Clear</button>
                          )}
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Motivational footer */}
        <div className="pt-1">
          {/* Shaped like the tracker popups' InsightCard: bubble + small
              medallion + micro-label, in the habits accent. */}
          <div className="bubble flex items-start gap-3 p-3.5" style={{ ["--accent-hsl" as any]: HABITS_ACCENT }} data-testid="habits-popup-insight">
            <span className="medallion medallion-sm" aria-hidden="true">
              <Sparkles className="h-4 w-4" />
            </span>
            <div className="min-w-0">
              <p className="micro-label" style={{ color: tone(HABITS_HS) }}>Momentum</p>
              <p className="text-sm font-semibold leading-snug mt-0.5">Small habits, big changes.</p>
              <p className="text-xs text-muted-foreground mt-1 leading-relaxed">
                {active.length === 0 ? 'Add your first habit to begin.'
                  : overallPct >= 80 ? "You're doing great!"
                  : overallPct > 0 ? 'Keep it up!'
                  : 'Tap a habit to start your streak.'}
              </p>
            </div>
          </div>
        </div>
    </BubbleModal>
  );
}
