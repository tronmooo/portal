// Customize Executive — the dialog behind the ⋮ menu's "Customize".
//
// Owner's design, 2026-12-01: "I want the Executive tab to look exactly like"
// Customize Wellness, "but have similar stuff that belongs to the executive
// tab". It is the Executive face of the SAME layout (WellnessCustomize.tsx):
// one scroll — a box to describe a card in your own words, the dashboards,
// Visible Sections (drag to reorder, a switch and a chevron per section),
// Available Sections (tap to add), Build Your Own (offers from your own
// records, Widget Ideas, a manual builder) and Display Options (Quiet Mode).
// (It replaced the 2026-11-22 four-tab dialog; every capability of that one
// is still here: dashboards, sizes, the AI Builder and its layout words,
// editing every part of a card you built.)
//
// Everything edits a DRAFT. Opening the dialog writes nothing (Rule 3); Save
// Changes writes the whole draft as one preference row (`exec_card_prefs`,
// shared/exec-card-prefs), on the account, and Cancel drops it.
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Bell, BookOpen, CalendarDays, Car, ChartColumn, CheckSquare, ChevronRight, Coins, Dumbbell,
  FileText, Flame, GripVertical, Heart, HeartPulse, History, Home, PawPrint,
  LayoutDashboard, Plus, RotateCcw, Settings, Sparkles, Star, StickyNote, Target, Trash2, Users, Wallet, type LucideIcon,
} from "lucide-react";
import { apiRequest, BROWSER_TIMEZONE } from "@/lib/queryClient";
import { BubbleModal } from "@/components/ui/bubble-modal";
import { useToast } from "@/hooks/use-toast";
import { ExecWidgetBody, widgetListQuery } from "@/components/dashboard/ExecWidgetBody";
import { getUserToday } from "@shared/timezone";
import { applyLayoutActions, parseLayoutCommands, sizeWordIn, type LayoutAction } from "@shared/exec-layout-commands";
import {
  EXEC_CARD_HINTS, EXEC_CARD_IDS, EXEC_CARD_SIZES, QUIET_MODE_CARDS, EXEC_CARD_TITLES,
  addExecWidget, execCardSize, execCardTitle, hiddenExecCards, isExecCardVisible, isWidgetCardId, orderedExecCards,
  placeExecCard, removeExecWidget, resetExecCardLayout, setExecCardSize, setExecCardVisible,
  widgetCardId,
  type BuiltInCardId, type ExecCardId, type ExecCardPrefs, type ExecCardSize,
} from "@shared/exec-card-prefs";
import {
  MAX_EXEC_WIDGETS, WIDGET_ICONS, WIDGET_PROFILE_TYPES, WIDGET_SOURCES, WIDGET_SOURCE_LABELS, WIDGET_TEMPLATES,
  describeWidget, newWidgetId, sanitizeWidget, suggestExecWidgets,
  type ExecWidget, type WidgetData, type WidgetIcon, type WidgetSource,
} from "@shared/exec-widgets";
import {
  DASHBOARD_TEMPLATES, MAX_DASHBOARDS, activeDashboard, activeExecPrefs, addDashboard, defaultExecDashboards,
  parseExecDashboards, removeDashboard, renameDashboard, serializeExecDashboards, setActiveDashboard, withActiveExecPrefs,
  type ExecDashboards,
} from "@shared/exec-dashboards";
import { dashboardOwnerFor, dashboardOwnerLabel, execPrefsKeyFor } from "@shared/exec-dashboard-owner";

export { EXEC_CARD_PREFS_KEY } from "@shared/exec-dashboard-owner";
const PURPLE = "265 85% 66%";

const prefsQueryKey = (key: string) => [`/api/preferences/${key}`];

/**
 * The Executive dashboards of whoever the profile scope shows (owner,
 * 2026-12-01: each profile has its own; `shared/exec-dashboard-owner.ts`).
 * Everyone or your own Self reads YOUR row; exactly one other profile reads
 * that profile's row, or the default layout when it has none — never yours.
 */
export function useExecCardPrefs(enabled = true, scope: { mode?: string; ids?: string[] } = {}) {
  const queryClient = useQueryClient();
  const mode = scope.mode ?? "everyone";
  const ids = scope.ids ?? [];
  const single = mode === "selected" && new Set(ids).size === 1;
  // Whether the one selected profile is Self: the slim list the scope itself
  // settles from at sign-in (lib/scope-ready.ts), so usually already cached.
  const lite = useQuery<any[]>({
    queryKey: ["/api/profiles", "lite"],
    enabled: enabled && single,
    queryFn: async () => {
      const d = await apiRequest("GET", "/api/profiles/lite").then((r) => r.json());
      if (!Array.isArray(d)) throw new Error("Unexpected response");
      return d;
    },
    staleTime: 5 * 60_000,
  });
  const selfId: string | null | undefined = !single ? null
    : lite.data ? (lite.data.find((p: any) => p?.type === "self")?.id ?? null)
    // A failed list cannot say who is Self; the selection is then treated as
    // another person's dashboard, which only ever READS that person's row.
    : lite.isError ? null : undefined;
  const owner = dashboardOwnerFor(mode, ids, selfId);
  const key = execPrefsKeyFor(owner);
  const ownerName = owner.kind === "self" ? null
    : (lite.data || []).find((p: any) => String(p?.id) === owner.profileId)?.name ?? null;
  const { data, isPending } = useQuery<ExecDashboards>({
    queryKey: prefsQueryKey(key ?? "exec_card_prefs:pending"),
    enabled: enabled && key != null,
    queryFn: () => apiRequest("GET", `/api/preferences/${encodeURIComponent(key!)}`)
      .then(r => r.json())
      .then(d => parseExecDashboards(d?.value)),
    staleTime: 5 * 60_000,
  });
  const save = useMutation({
    mutationFn: async ({ to, next }: { to: string; next: ExecDashboards }) => {
      await apiRequest("PUT", `/api/preferences/${encodeURIComponent(to)}`, { value: serializeExecDashboards(next) });
      return next;
    },
    onError: (_e, v) => { queryClient.invalidateQueries({ queryKey: prefsQueryKey(v.to) }); },
  });
  const boards = useMemo(() => data ?? defaultExecDashboards(), [data]);
  return {
    /** False while the owner or their stored choice is still on its way, so
     *  the caller never flashes one layout over another. A failed read
     *  settles too (the defaults apply) — the dashboard never waits forever. */
    loaded: !enabled || (key != null && !isPending),
    /** The preference row this dashboard lives in (null while unknown). */
    key,
    owner,
    /** "your dashboard" / "Jane's dashboard". */
    ownerLabel: dashboardOwnerLabel(owner, ownerName),
    /** Every dashboard this owner has, and which one is showing. */
    boards,
    /** The dashboard that is showing, as the layout the tab draws. */
    prefs: useMemo(() => activeExecPrefs(boards), [boards]),
    saving: save.isPending,
    /** The screen follows at once; the save follows behind it and resolves
     *  when the account has it. `to` pins the row: a dialog saves to the
     *  owner it was OPENED for, whatever the scope says by then. */
    setBoards: (next: ExecDashboards, to: string | null = key) => {
      if (!to) return Promise.reject(new Error("The dashboard's owner is not known yet"));
      queryClient.setQueryData(prefsQueryKey(to), next);
      return save.mutateAsync({ to, next });
    },
  };
}

// ── Looks ────────────────────────────────────────────────────────────────────

const CARD_ICON: Record<BuiltInCardId, { icon: LucideIcon; hsl: string }> = {
  attention: { icon: Bell, hsl: "340 85% 62%" },
  schedule: { icon: CalendarDays, hsl: "212 95% 62%" },
  money: { icon: Coins, hsl: "40 95% 55%" },
  tasks: { icon: CheckSquare, hsl: "280 85% 68%" },
  habits: { icon: HeartPulse, hsl: "172 80% 48%" },
  documents: { icon: FileText, hsl: "285 80% 68%" },
  wellness: { icon: Heart, hsl: "350 80% 62%" },
  activity: { icon: History, hsl: "160 60% 48%" },
};
export const WIDGET_ICON: Record<WidgetIcon, LucideIcon> = {
  car: Car, dumbbell: Dumbbell, paw: PawPrint, home: Home, chart: ChartColumn, book: BookOpen, note: StickyNote,
  check: CheckSquare, target: Target, flame: Flame, star: Star, heart: Heart, wallet: Wallet, users: Users,
};
const iconFor = (prefs: ExecCardPrefs, id: ExecCardId): { icon: LucideIcon; hsl: string } => {
  if (isWidgetCardId(id)) {
    const w = prefs.widgets.find((x) => widgetCardId(x.id) === id);
    return { icon: w ? WIDGET_ICON[w.icon] : Star, hsl: PURPLE };
  }
  return CARD_ICON[id];
};
const hintFor = (prefs: ExecCardPrefs, id: ExecCardId): string => {
  if (isWidgetCardId(id)) {
    const w = prefs.widgets.find((x) => widgetCardId(x.id) === id);
    return w ? describeWidget(w) : "";
  }
  return EXEC_CARD_HINTS[id];
};

function Switch({ on, onChange, label, testId }: { on: boolean; onChange: (v: boolean) => void; label: string; testId: string }) {
  return (
    <button type="button" role="switch" aria-checked={on} aria-label={label} onClick={() => onChange(!on)} data-testid={testId}
      className={`touch-hit relative shrink-0 h-6 w-11 rounded-full transition-colors ${on ? "bg-violet-500" : "bg-muted-foreground/30"}`}>
      <span className={`absolute top-0.5 h-5 w-5 rounded-full bg-white shadow transition-all ${on ? "left-[22px]" : "left-0.5"}`} />
    </button>
  );
}

const field = "h-8 rounded-lg border border-border bg-background/60 px-2 text-[13px]";
const chip = (on: boolean) => `rounded-full px-2.5 py-1 text-[12px] font-semibold ${on ? "text-foreground" : "border border-border text-muted-foreground hover:bg-muted"}`;
const chipStyle = (on: boolean) => (on ? { background: `hsl(${PURPLE} / 0.35)`, boxShadow: `inset 0 0 0 1px hsl(${PURPLE} / 0.7)` } : undefined);

// ── What offers are made from ────────────────────────────────────────────────

/** The lists a "From your records" offer reads: the same ones, under the same keys, the cards read. */
const OFFER_LISTS: Array<keyof WidgetData> = ["profiles", "trackers", "expenses", "journal", "notes", "goals", "bills", "events"];

/**
 * The person's own lists, read while the dialog is open (a read; nothing is
 * written). A list that failed or has not arrived is absent from `data`, so
 * it offers nothing — it never reads as "you have none" (Rule 7).
 */
function useOwnRecords(open: boolean, mode: string, ids: string[], todayISO: string) {
  const results = useQueries({ queries: OFFER_LISTS.map((k) => widgetListQuery(k, mode, ids, todayISO, open)) });
  const stamp = results.map((r) => r.dataUpdatedAt).join(",");
  const data = useMemo(() => {
    const d: WidgetData = {};
    OFFER_LISTS.forEach((k, i) => { const rows = results[i].data; if (Array.isArray(rows)) (d as Record<string, any[]>)[k] = rows; });
    return d;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stamp]);
  return {
    data,
    failed: results.some((r) => r.isError && r.data === undefined),
    loading: results.some((r) => r.data === undefined && !r.isError),
    retry: () => results.forEach((r) => { if (r.isError) r.refetch(); }),
  };
}

// ── The dialog ───────────────────────────────────────────────────────────────

export function ExecCustomizeDialog({ open, onClose, mode = "everyone", ids = [] }: {
  open: boolean; onClose: () => void;
  /** The active profile scope, so a widget preview reads what its card will. */
  mode?: string; ids?: string[];
}) {
  const { boards, setBoards, saving, key: ownerKey, ownerLabel, loaded: prefsLoaded } = useExecCardPrefs(open, { mode, ids });
  // The owner this dialog was opened for: Save writes THEIR row only, so
  // customizing one profile can never overwrite another's (owner, 2026-12-01).
  const openedFor = useRef<string | null>(null);
  useEffect(() => { if (open && openedFor.current == null && ownerKey) openedFor.current = ownerKey; if (!open) openedFor.current = null; }, [open, ownerKey]);
  const { toast } = useToast();
  // The draft holds EVERY dashboard; `draft` below is the one being edited.
  const [draftBoards, setDraftBoards] = useState<ExecDashboards>(boards);
  const draft = useMemo(() => activeExecPrefs(draftBoards), [draftBoards]);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [armedRemove, setArmedRemove] = useState<string | null>(null);
  const [newBoardOpen, setNewBoardOpen] = useState(false);
  const [manualOpen, setManualOpen] = useState(false);
  const touched = useRef(false);
  const wasOpen = useRef(false);
  useEffect(() => {
    if (open && !wasOpen.current) {
      touched.current = false;
      setDraftBoards(boards);
      setExpanded(null); setArmedRemove(null); setNewBoardOpen(false); setManualOpen(false);
    }
    wasOpen.current = open;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);
  // The stored choice can land after the dialog is already open (first open of
  // a session): adopt it if the user has not touched anything yet.
  useEffect(() => {
    if (open && !touched.current) setDraftBoards(boards);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [boards]);
  const editBoards = (next: ExecDashboards) => { touched.current = true; setDraftBoards(next); };
  /** Change the dashboard being edited. */
  const edit = (next: ExecCardPrefs) => editBoards(withActiveExecPrefs(draftBoards, next));
  /** Switch which dashboard is being edited (and shown once saved). */
  const switchBoard = (next: ExecDashboards) => { editBoards(next); setExpanded(null); };
  const board = activeDashboard(draftBoards);

  const order = orderedExecCards(draft);
  const visible = order.filter((id) => isExecCardVisible(draft, id));
  const hidden = hiddenExecCards(draft);
  const dirty = serializeExecDashboards(draftBoards) !== serializeExecDashboards(boards);
  const todayISO = getUserToday(BROWSER_TIMEZONE);
  const arm = (key: string, run: () => void) => {
    if (armedRemove !== key) { setArmedRemove(key); setTimeout(() => setArmedRemove((k) => (k === key ? null : k)), 4000); return; }
    setArmedRemove(null); run();
  };

  // From the person's own records: an offer only where there is something to show.
  const records = useOwnRecords(open, mode, ids, todayISO);
  const offers = useMemo(() => suggestExecWidgets(records.data, todayISO, draft.widgets), [records.data, todayISO, draft.widgets]);

  // ── Reorder: drag the handle (pointer or touch), or arrow keys on it ───────
  const rowRefs = useRef(new Map<string, HTMLElement>());
  const [dragId, setDragId] = useState<string | null>(null);
  const moveWithin = (id: ExecCardId, dir: -1 | 1) => {
    const neighbour = visible[visible.indexOf(id) + dir];
    if (neighbour) edit(placeExecCard(draft, id, order.indexOf(neighbour)));
  };
  const dragOver = (id: ExecCardId, clientY: number) => {
    const me = order.indexOf(id);
    for (const other of visible) {
      if (other === id) continue;
      const r = rowRefs.current.get(other)?.getBoundingClientRect();
      if (!r) continue;
      const mid = r.top + r.height / 2;
      const at = order.indexOf(other);
      if ((me < at && clientY > mid) || (me > at && clientY < mid)) { edit(placeExecCard(draft, id, at)); return; }
    }
  };

  /** Add cards the user built — several at once (the AI Builder's "Add all")
   *  in ONE edit, each at the size it was proposed with. Answers whether any landed. */
  const addWidgets = (list: Array<{ widget: Omit<ExecWidget, "id">; size?: ExecCardSize }>): boolean => {
    let next = draft;
    const added: string[] = [];
    for (const { widget: base, size } of list) {
      if (next.widgets.length >= MAX_EXEC_WIDGETS) break;
      const id = newWidgetId(next.widgets, base.title);
      const widget = sanitizeWidget({ ...base, id }, id);
      if (!widget) continue;
      next = addExecWidget(next, widget);
      if (size) next = setExecCardSize(next, widgetCardId(id), size);
      added.push(widget.title);
    }
    if (!added.length) {
      if (draft.widgets.length >= MAX_EXEC_WIDGETS) toast({ title: `You can keep ${MAX_EXEC_WIDGETS} custom cards`, variant: "destructive" });
      return false;
    }
    edit(next);
    toast({ title: `${added.join(", ")} added`, description: "Press Save Changes to put it on your Executive tab." });
    return true;
  };
  const addWidget = (base: Omit<ExecWidget, "id">) => addWidgets([{ widget: base }]);
  /** Layout said in words ("make Money large"): applied to the draft. */
  const applyLayout = (actions: LayoutAction[]): string[] => {
    const { prefs: next, done } = applyLayoutActions(draft, actions);
    if (done.length) edit(next);
    return done;
  };

  const save = async () => {
    try {
      await setBoards(draftBoards, openedFor.current ?? ownerKey);
      toast({ title: "Executive tab updated" });
      onClose();
    } catch {
      toast({ title: "Couldn't save your changes", description: "Nothing was changed. Try again.", variant: "destructive" });
    }
  };

  const row = (id: ExecCardId, on: boolean) => {
    const title = execCardTitle(draft, id);
    const { icon: Icon, hsl } = iconFor(draft, id);
    const isOpen = expanded === id;
    const widget = isWidgetCardId(id) ? draft.widgets.find((w) => widgetCardId(w.id) === id) : undefined;
    const size = execCardSize(draft, id);
    return (
      <li key={id} ref={(el) => { if (el) rowRefs.current.set(id, el); else rowRefs.current.delete(id); }}
        className={`rounded-xl border border-border/70 bg-background/40 ${dragId === id ? "ring-1 ring-primary/60" : ""}`} data-testid={`exec-customize-row-${id}`}>
        <div className="flex items-center gap-2 px-2 py-2 min-w-0">
          {on ? (
            <button type="button" aria-label={`Reorder ${title}. Drag, or use the arrow keys.`} data-testid={`exec-customize-drag-${id}`} data-swipe-ignore
              className={`touch-hit shrink-0 rounded-md p-1 text-muted-foreground hover:text-foreground cursor-grab active:cursor-grabbing ${dragId === id ? "text-foreground" : ""}`}
              style={{ touchAction: "none" }}
              onPointerDown={(e) => { e.preventDefault(); try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* jsdom */ } setDragId(id); }}
              onPointerMove={(e) => { if (dragId === id) dragOver(id, e.clientY); }}
              onPointerUp={() => setDragId(null)} onPointerCancel={() => setDragId(null)}
              onKeyDown={(e) => {
                if (e.key === "ArrowUp") { e.preventDefault(); moveWithin(id, -1); }
                if (e.key === "ArrowDown") { e.preventDefault(); moveWithin(id, 1); }
              }}>
              <GripVertical className="h-4 w-4" aria-hidden="true" />
            </button>
          ) : <GripVertical className="h-4 w-4 shrink-0 text-muted-foreground/40 mx-1" aria-hidden="true" />}
          <Icon className="h-5 w-5 shrink-0" style={{ color: `hsl(${hsl})` }} aria-hidden="true" />
          <div className="flex-1 min-w-0">
            <p className={`text-[14px] font-semibold leading-tight truncate ${on ? "" : "text-muted-foreground"}`}>{title}</p>
            {(!on || widget) && <p className="text-[11px] text-muted-foreground leading-tight line-clamp-2 mt-0.5">{hintFor(draft, id)}</p>}
          </div>
          <Switch on={on} onChange={(v) => edit(setExecCardVisible(draft, id, v))} label={`Show ${title}`} testId={`exec-customize-show-${id}`} />
          {on ? (
            <button type="button" onClick={() => setExpanded(isOpen ? null : id)} aria-expanded={isOpen} aria-label={`Details of ${title}`}
              className="touch-hit shrink-0 rounded-md p-1 text-muted-foreground hover:text-foreground" data-testid={`exec-customize-more-${id}`}>
              <ChevronRight className={`h-4 w-4 transition-transform ${isOpen ? "rotate-90" : ""}`} aria-hidden="true" />
            </button>
          ) : (
            <button type="button" onClick={() => edit(setExecCardVisible(draft, id, true))} aria-label={`Add ${title}`}
              className="touch-hit shrink-0 rounded-full border border-border p-1 text-muted-foreground hover:text-foreground" data-testid={`exec-customize-add-${id}`}>
              <Plus className="h-4 w-4" aria-hidden="true" />
            </button>
          )}
        </div>
        {on && isOpen && (
          <div className="px-3 pb-3 pt-2 border-t border-border/50 space-y-2.5" data-testid={`exec-customize-details-${id}`}>
            {!widget && <p className="text-[12px] text-muted-foreground">{hintFor(draft, id)}</p>}
            <div className="flex items-center gap-2">
              <label className="text-[12px] text-muted-foreground" htmlFor={`exec-size-${id}`}>Size</label>
              <select id={`exec-size-${id}`} value={size} onChange={(e) => edit(setExecCardSize(draft, id, e.target.value as ExecCardSize))}
                className={`${field} w-[150px]`} data-testid={`exec-customize-size-${id}`}>
                <option value="large">Large</option>
                <option value="medium">Medium</option>
                <option value="small">Small</option>
              </select>
            </div>
            <p className="text-[11px] text-muted-foreground">
              {size === "large" ? "Large: takes the full row." : size === "small" ? "Small: a compact tile — its headline and first rows — beside another card." : "Medium: shares a row with another card."}
              {!isWidgetCardId(id) && QUIET_MODE_CARDS.includes(id) ? " One of the four Quiet Mode essentials." : ""}
            </p>
            {widget && (
              <>
                <WidgetEditor value={widget}
                  onChange={(next) => edit({ ...draft, widgets: draft.widgets.map((x) => (x.id === widget.id ? next : x)) })} />
                <p className="micro-label text-muted-foreground">Preview, from your records</p>
                <div className="rounded-lg border border-border/60 p-2">
                  <ExecWidgetBody widget={widget} mode={mode} ids={ids} todayISO={todayISO} accent={PURPLE} size={size} preview />
                </div>
                <button type="button" onClick={() => arm(`w:${widget.id}`, () => { edit(removeExecWidget(draft, widget.id)); setExpanded(null); })}
                  title="Removes this card from every dashboard. Your records are not touched."
                  className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-[12px] font-semibold ${armedRemove === `w:${widget.id}` ? "border-red-500/50 bg-red-500/15 text-red-500" : "border-border text-muted-foreground hover:bg-muted"}`}
                  data-testid={`exec-customize-remove-${widget.id}`}>
                  <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                  {armedRemove === `w:${widget.id}` ? "Tap again to remove" : "Remove this card"}
                </button>
              </>
            )}
          </div>
        )}
      </li>
    );
  };

  const panel = (title: string, aside: ReactNode, children: ReactNode, testId: string) => (
    <div className="rounded-xl border border-border/70 px-3 py-2.5" data-testid={testId}>
      <div className="flex items-baseline justify-between gap-2 mb-2">
        <p className="text-[15px] font-bold leading-tight">{title}</p>
        <span className="text-[11px] text-muted-foreground">{aside}</span>
      </div>
      {children}
    </div>
  );

  return (
    <BubbleModal open={open} onClose={onClose} testId="exec-customize" width="lg" tall
      title="Customize Executive" subtitle={`Changes apply to ${ownerLabel} only. Choose what to show, reorder sections, and build your own.`}
      icon={Settings} accent={PURPLE}
      footer={
        <div className="flex items-center gap-2">
          <button type="button" onClick={() => edit(resetExecCardLayout(draft))}
            title="Back to the built-in layout and Quiet Mode. Cards you built are kept."
            className="inline-flex items-center gap-1.5 rounded-xl border border-border px-3 py-2 text-[13px] font-semibold text-muted-foreground hover:bg-muted"
            data-testid="exec-customize-reset">
            <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" /> Reset to Default
          </button>
          <span className="flex-1" />
          <button type="button" onClick={onClose}
            className="rounded-xl border border-border px-3.5 py-2 text-[13px] font-semibold hover:bg-muted" data-testid="exec-customize-cancel">
            Cancel
          </button>
          <button type="button" onClick={save} disabled={!dirty || saving}
            className="rounded-xl px-3.5 py-2 text-[13px] font-bold text-white disabled:opacity-50"
            style={{ background: `hsl(${PURPLE})` }} data-testid="exec-customize-save">
            {saving ? "Saving…" : "Save Changes"}
          </button>
        </div>
      }>
      {/* In your own words: always in view, first thing in the dialog. */}
      <AiBuilder mode={mode} ids={ids} todayISO={todayISO} existing={draft.widgets} draft={draft}
        onAdd={(list) => addWidgets(list)} onLayout={applyLayout} />

      {/* Dashboards: each is its own layout over the same cards. */}
      <div className="rounded-xl border border-border/70 px-3 py-2.5 space-y-2" data-testid="exec-customize-boards">
        <div className="flex items-center gap-2">
          <LayoutDashboard className="h-5 w-5 shrink-0 text-muted-foreground" aria-hidden="true" />
          <div className="flex-1 min-w-0">
            <p className="text-[14px] font-bold leading-tight">My Executive dashboards</p>
            <p className="text-[12px] text-muted-foreground leading-tight">Each has its own sections, order and sizes. You are editing the highlighted one.</p>
          </div>
        </div>
        <div className="flex flex-wrap gap-1.5">
          {draftBoards.dashboards.map((d) => (
            <button key={d.id} type="button" aria-pressed={d.id === board.id}
              onClick={() => switchBoard(setActiveDashboard(draftBoards, d.id))}
              data-testid={`exec-customize-board-${d.id}`} className={chip(d.id === board.id)} style={chipStyle(d.id === board.id)}>
              {d.name}
            </button>
          ))}
          {draftBoards.dashboards.length < MAX_DASHBOARDS && (
            <button type="button" onClick={() => setNewBoardOpen((o) => !o)} aria-expanded={newBoardOpen}
              className="inline-flex items-center gap-1 rounded-full border border-dashed border-border px-3 py-1 text-[12px] font-semibold text-muted-foreground hover:bg-muted"
              data-testid="exec-customize-board-new">
              <Plus className="h-3.5 w-3.5" aria-hidden="true" /> New
            </button>
          )}
        </div>
        {newBoardOpen ? (
          <NewDashboard
            onCreate={(name, key) => { switchBoard(addDashboard(draftBoards, name, key)); setNewBoardOpen(false); }}
            onCancel={() => setNewBoardOpen(false)} />
        ) : (
          <div className="flex items-center gap-2">
            <label className="text-[11px] text-muted-foreground shrink-0" htmlFor="exec-board-name">Name</label>
            <input id="exec-board-name" key={board.id} defaultValue={board.name} maxLength={24}
              onChange={(e) => { if (e.target.value.trim()) editBoards(renameDashboard(draftBoards, board.id, e.target.value)); }}
              className={`${field} flex-1 min-w-0 font-semibold`} data-testid="exec-customize-board-name" />
            {draftBoards.dashboards.length > 1 && (
              <button type="button"
                onClick={() => arm(`board:${board.id}`, () => switchBoard(removeDashboard(draftBoards, board.id)))}
                className={`shrink-0 inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-[12px] font-semibold ${armedRemove === `board:${board.id}` ? "border-red-500/50 bg-red-500/15 text-red-500" : "border-border text-muted-foreground hover:bg-muted"}`}
                title="Deletes this dashboard's layout. The cards themselves are kept."
                data-testid="exec-customize-board-delete">
                <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                {armedRemove === `board:${board.id}` ? "Tap again to delete" : "Delete"}
              </button>
            )}
          </div>
        )}
      </div>

      {panel("Visible Sections", "drag to reorder", (
        <>
          {visible.length === 0 && <p className="text-[12px] text-muted-foreground" data-testid="exec-customize-none-visible">Nothing is switched on. Add a section below.</p>}
          <ul className="space-y-1.5" data-testid="exec-customize-list">{visible.map((id) => row(id, true))}</ul>
        </>
      ), "exec-customize-visible-panel")}

      {hidden.length > 0 && panel("Available Sections", "tap to add",
        <ul className="space-y-1.5" data-testid="exec-customize-available">{hidden.map((id) => row(id, false))}</ul>, "exec-customize-available-panel")}

      {panel("Build Your Own", `${draft.widgets.length} of ${MAX_EXEC_WIDGETS}`, (
        <div className="space-y-2.5">
          <div data-testid="exec-customize-from-records">
            <p className="text-[12px] text-muted-foreground mb-1.5">From your records — each one already has data to show.</p>
            {offers.length > 0 ? (
              <div className="grid grid-cols-2 gap-1.5">
                {offers.map((sg) => (
                  <button key={sg.key} type="button" onClick={() => addWidget(sg.widget)}
                    className="rounded-lg border border-border/70 px-2.5 py-1.5 text-left hover:bg-muted min-w-0" data-testid={`exec-customize-suggest-${sg.key}`}>
                    <span className="flex items-center gap-1 text-[12px] font-semibold"><Plus className="h-3.5 w-3.5 shrink-0" aria-hidden="true" /><span className="truncate">{sg.widget.title}</span></span>
                    <span className="block text-[11px] text-muted-foreground leading-tight truncate">{sg.hint}</span>
                  </button>
                ))}
              </div>
            ) : records.failed ? (
              <p className="text-[12px] text-destructive flex items-center justify-between gap-2" data-testid="exec-customize-records-error">
                <span>Couldn't read some of your records.</span>
                <button type="button" className="underline font-medium" onClick={records.retry}>Retry</button>
              </p>
            ) : records.loading ? (
              <p className="text-[12px] text-muted-foreground" data-testid="exec-customize-records-loading">Looking through your records…</p>
            ) : (
              <p className="text-[12px] text-muted-foreground" data-testid="exec-customize-records-none">Nothing to build from yet — pick an idea below, or describe a card above.</p>
            )}
            {offers.length > 0 && records.failed && (
              <p className="text-[11px] text-muted-foreground mt-1.5" data-testid="exec-customize-records-partial">
                Some of your records couldn't be read, so their offers are missing.{" "}
                <button type="button" className="underline font-medium" onClick={records.retry}>Retry</button>
              </p>
            )}
          </div>
          <div>
            <p className="text-[12px] text-muted-foreground mb-1.5">Widget ideas — one tap, then change anything about them.</p>
            <div className="flex flex-wrap gap-1.5" data-testid="exec-customize-ideas">
              {WIDGET_TEMPLATES.map((t) => {
                const have = draft.widgets.some((w) => w.title === t.widget.title);
                return (
                  <button key={t.key} type="button" disabled={have} title={have ? "Already one of your cards" : describeWidget({ ...t.widget, id: t.key })}
                    onClick={() => addWidget(t.widget)}
                    className="inline-flex items-center gap-1 rounded-full border border-border px-2.5 py-1 text-[12px] font-semibold hover:bg-muted disabled:opacity-50"
                    data-testid={`exec-customize-idea-${t.key}`}>
                    {!have && <Plus className="h-3.5 w-3.5" aria-hidden="true" />} {t.widget.title}{have ? " · added" : ""}
                  </button>
                );
              })}
            </div>
          </div>
          <div className="flex flex-wrap gap-1.5">
            <button type="button" aria-expanded={manualOpen} onClick={() => setManualOpen((o) => !o)}
              className={chip(manualOpen)} style={chipStyle(manualOpen)} data-testid="exec-customize-builder-toggle">Build one yourself</button>
          </div>
          {manualOpen && (
            <ManualBuilder mode={mode} ids={ids} todayISO={todayISO} existing={draft.widgets}
              onAdd={(w) => { if (addWidget(w)) setManualOpen(false); }} />
          )}
        </div>
      ), "exec-customize-build-panel")}

      {panel("Display Options", "", (
        <div className="flex items-center justify-between gap-3 py-1">
          <div className="min-w-0">
            <p className="text-[14px]">Quiet Mode</p>
            <p className="text-[12px] text-muted-foreground leading-tight mt-0.5">
              Show only your essentials ({QUIET_MODE_CARDS.map((id) => EXEC_CARD_TITLES[id]).join(", ")}).
            </p>
          </div>
          <Switch on={draft.quiet} onChange={(v) => edit({ ...draft, quiet: v })} label="Quiet Mode" testId="exec-customize-quiet" />
        </div>
      ), "exec-customize-options-panel")}
    </BubbleModal>
  );
}

/**
 * Build a card by hand: what it reads, its filter, rows, icon and a name, with
 * a preview from the person's own records before anything is added.
 */
function ManualBuilder({ onAdd, mode, ids, todayISO, existing }: {
  onAdd: (w: Omit<ExecWidget, "id">) => void; mode: string; ids: string[]; todayISO: string; existing: ExecWidget[];
}) {
  const [w, setW] = useState<ExecWidget>({ id: "preview", title: "My card", icon: "star", source: "journal", limit: 4 });
  const title = w.title.trim();
  const taken = existing.some((x) => x.title === title);
  const atMax = existing.length >= MAX_EXEC_WIDGETS;
  const ok = title.length >= 2 && !taken && !atMax;
  return (
    <div className="rounded-lg border border-border/60 p-2.5 space-y-2.5" data-testid="exec-customize-builder">
      <div>
        <label className="block text-[11px] text-muted-foreground" htmlFor="exec-builder-title">Widget name</label>
        <input id="exec-builder-title" value={w.title} onChange={(e) => setW({ ...w, title: e.target.value })} maxLength={40}
          className={`${field} w-full font-semibold`} data-testid="exec-customize-builder-title" />
      </div>
      <WidgetEditor value={w} hideTitle onChange={setW} />
      <p className="text-[12px] text-muted-foreground" data-testid="exec-customize-builder-description">{describeWidget(w)}</p>
      <p className="micro-label text-muted-foreground">Preview, from your records</p>
      <div className="rounded-lg border border-border/60 p-2" data-testid="exec-customize-builder-preview">
        <ExecWidgetBody widget={w} mode={mode} ids={ids} todayISO={todayISO} accent={PURPLE} preview />
      </div>
      <button type="button" disabled={!ok}
        onClick={() => { const { id: _id, ...rest } = w; onAdd({ ...rest, title }); }}
        className="rounded-xl px-3.5 py-2 text-[13px] font-bold text-white disabled:opacity-50" style={{ background: `hsl(${PURPLE})` }}
        data-testid="exec-customize-builder-add">
        {taken ? "You already have a card with this name" : atMax ? `You can keep ${MAX_EXEC_WIDGETS} custom cards` : "Add this widget"}
      </button>
    </div>
  );
}

/** Start a dashboard: a name and a starting point. */
function NewDashboard({ onCreate, onCancel }: { onCreate: (name: string, templateKey: string) => void; onCancel: () => void }) {
  const [name, setName] = useState("");
  const [key, setKey] = useState("standard");
  const t = DASHBOARD_TEMPLATES.find((x) => x.key === key)!;
  return (
    <div className="rounded-lg border border-border/60 p-2.5 space-y-2" data-testid="exec-customize-board-form">
      <input value={name} onChange={(e) => setName(e.target.value)} maxLength={24} placeholder={`Name (e.g. ${t.name})`} aria-label="Dashboard name"
        className="w-full h-8 rounded-lg border border-border bg-background/60 px-2 text-[13px] font-semibold"
        data-testid="exec-customize-board-form-name" />
      <p className="micro-label text-muted-foreground">Start from</p>
      <div className="grid grid-cols-2 sm:grid-cols-3 gap-1.5">
        {DASHBOARD_TEMPLATES.map((x) => (
          <button key={x.key} type="button" aria-pressed={x.key === key} onClick={() => setKey(x.key)}
            data-testid={`exec-customize-board-template-${x.key}`}
            className={`rounded-lg border px-2 py-1.5 text-left ${x.key === key ? "border-primary/60 bg-primary/10" : "border-border/70 hover:bg-muted"}`}>
            <span className="block text-[12px] font-semibold leading-tight">{x.name}</span>
            <span className="block text-[11px] text-muted-foreground leading-tight mt-0.5">{x.hint}</span>
          </button>
        ))}
      </div>
      <div className="flex items-center gap-2">
        <button type="button" onClick={() => onCreate(name, key)}
          className="rounded-xl px-3 py-1.5 text-[12px] font-bold text-white" style={{ background: `hsl(${PURPLE})` }}
          data-testid="exec-customize-board-form-create">Create dashboard</button>
        <button type="button" onClick={onCancel} className="rounded-xl border border-border px-3 py-1.5 text-[12px] font-semibold hover:bg-muted">Cancel</button>
      </div>
    </div>
  );
}

const DAY_CHOICES: Array<{ label: string; days: number | null }> = [
  { label: "Default", days: null }, { label: "7 days", days: 7 }, { label: "30 days", days: 30 }, { label: "90 days", days: 90 }, { label: "1 year", days: 365 },
];
const SOURCES_WITH_DAYS: WidgetSource[] = ["expenses", "bills", "events", "journal", "notes"];

/**
 * Every part of a custom card, editable: what it reads, which kinds, a text
 * filter, how far back or ahead, how many rows, its icon and title. Each
 * change is held to `sanitizeWidget`, so the card stays one the app can draw.
 */
function WidgetEditor({ value, onChange, hideTitle = false }: { value: ExecWidget; onChange: (w: ExecWidget) => void; hideTitle?: boolean }) {
  const set = (patch: Record<string, unknown>) => {
    const merged = { ...value, ...patch } as ExecWidget;
    // With the title edited elsewhere (hideTitle) a half-typed one must not
    // swallow a change to another part: it is held aside and put back.
    const short = hideTitle && String(merged.title ?? "").trim().length < 2;
    const next = sanitizeWidget(short ? { ...merged, title: "Card" } : merged, value.id);
    if (next) onChange(short ? { ...next, title: merged.title } : next);
  };
  const t = value.id;
  return (
    <div className="rounded-lg border border-border/60 p-2.5 space-y-2" data-testid={`widget-editor-${t}`}>
      {!hideTitle && (
        <label className="block">
          <span className="micro-label text-muted-foreground">Title</span>
          {/* Uncontrolled: a half-typed title (one letter) is not a title yet. */}
          <input key={`${t}:title`} defaultValue={value.title} maxLength={40}
            onChange={(e) => { if (e.target.value.trim().length >= 2) set({ title: e.target.value }); }}
            className="mt-0.5 w-full h-8 rounded-lg border border-border bg-background/60 px-2 text-[13px] font-semibold"
            data-testid={`widget-editor-title-${t}`} />
        </label>
      )}
      <label className="block">
        <span className="micro-label text-muted-foreground">Shows</span>
        <select value={value.source} onChange={(e) => set({ source: e.target.value, types: [], days: undefined })}
          className="mt-0.5 w-full h-8 rounded-lg border border-border bg-background/60 px-2 text-[12px]"
          data-testid={`widget-editor-source-${t}`}>
          {WIDGET_SOURCES.map((src) => <option key={src} value={src}>{WIDGET_SOURCE_LABELS[src]}</option>)}
        </select>
      </label>
      {value.source === "profiles" && (
        <div>
          <span className="micro-label text-muted-foreground">Which kinds (none selected = all)</span>
          <div className="mt-0.5 flex flex-wrap gap-1">
            {WIDGET_PROFILE_TYPES.map((k) => {
              const on = (value.types ?? []).includes(k);
              return (
                <button key={k} type="button" aria-pressed={on}
                  onClick={() => set({ types: on ? (value.types ?? []).filter((x) => x !== k) : [...(value.types ?? []), k] })}
                  data-testid={`widget-editor-type-${t}-${k}`}
                  className={`rounded-full border px-2 py-0.5 text-[11px] font-medium ${on ? "border-primary/50 bg-primary/10 text-primary" : "border-border text-muted-foreground hover:bg-muted"}`}>
                  {k}
                </button>
              );
            })}
          </div>
        </div>
      )}
      <label className="block">
        <span className="micro-label text-muted-foreground">Only items containing (optional)</span>
        <input key={`${t}:match:${value.source}`} defaultValue={value.match ?? ""} maxLength={40} placeholder="a word, a category, a name"
          onChange={(e) => set({ match: e.target.value })}
          className="mt-0.5 w-full h-8 rounded-lg border border-border bg-background/60 px-2 text-[12px]"
          data-testid={`widget-editor-match-${t}`} />
      </label>
      <div className="grid grid-cols-2 gap-2">
        {SOURCES_WITH_DAYS.includes(value.source) && (
          <label className="block">
            <span className="micro-label text-muted-foreground">Time span</span>
            <select value={value.days ?? ""} onChange={(e) => set({ days: e.target.value ? Number(e.target.value) : undefined })}
              className="mt-0.5 w-full h-8 rounded-lg border border-border bg-background/60 px-2 text-[12px]"
              data-testid={`widget-editor-days-${t}`}>
              {DAY_CHOICES.map((c) => <option key={c.label} value={c.days ?? ""}>{c.label}</option>)}
            </select>
          </label>
        )}
        <label className="block">
          <span className="micro-label text-muted-foreground">Rows</span>
          <select value={value.limit} onChange={(e) => set({ limit: Number(e.target.value) })}
            className="mt-0.5 w-full h-8 rounded-lg border border-border bg-background/60 px-2 text-[12px]"
            data-testid={`widget-editor-limit-${t}`}>
            {[1, 2, 3, 4, 5, 6, 7, 8].map((n) => <option key={n} value={n}>{n}</option>)}
          </select>
        </label>
      </div>
      <div>
        <span className="micro-label text-muted-foreground">Icon</span>
        <div className="mt-0.5 flex flex-wrap gap-1">
          {WIDGET_ICONS.map((k) => {
            const Icon = WIDGET_ICON[k];
            return (
              <button key={k} type="button" aria-pressed={value.icon === k} aria-label={`Icon: ${k}`} onClick={() => set({ icon: k })}
                data-testid={`widget-editor-icon-${t}-${k}`}
                className={`rounded-lg border p-1.5 ${value.icon === k ? "border-primary/60 bg-primary/10 text-primary" : "border-border text-muted-foreground hover:bg-muted"}`}>
                <Icon className="h-4 w-4" aria-hidden="true" />
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}

const AI_EXAMPLES = [
  "Everything due this week, large",
  "Calories burned and my workouts",
  "How much I spend on groceries, small",
  "My dog's vet visits and care tasks",
  "Make Money large and move Tasks to the top",
];

type Proposal = { widget: ExecWidget; size?: ExecCardSize };

function AiBuilder({ onAdd, onLayout, mode, ids, todayISO, existing, draft }: {
  onAdd: (list: Array<{ widget: Omit<ExecWidget, "id">; size?: ExecCardSize }>) => boolean;
  /** Applies layout actions to the draft; answers what it did, in words. */
  onLayout: (actions: LayoutAction[]) => string[];
  mode: string; ids: string[]; todayISO: string; existing: ExecWidget[]; draft: ExecCardPrefs;
}) {
  const [text, setText] = useState("");
  const [proposals, setProposals] = useState<Proposal[]>([]);
  const [by, setBy] = useState<"ai" | "rules">("ai");
  const [done, setDone] = useState<string[]>([]);
  const build = useMutation({
    // A read: the server answers with card descriptions and stores nothing.
    mutationFn: async ({ prompt, size }: { prompt: string; size: ExecCardSize | null }) => {
      const d = await apiRequest("GET", `/api/exec-widgets/suggest?prompt=${encodeURIComponent(prompt)}`).then((r) => r.json());
      const raw: any[] = Array.isArray(d?.cards) ? d.cards : d?.widget ? [{ widget: d.widget }] : [];
      const cards: Proposal[] = [];
      raw.forEach((c, i) => {
        const pid = i === 0 ? "preview" : `preview-${i}`;
        const widget = sanitizeWidget(c?.widget, pid);
        if (!widget) return;
        // The size the server proposed; a size word in the request only
        // fills in for a lone card that came back without one.
        const sz: ExecCardSize | undefined = (EXEC_CARD_SIZES as readonly string[]).includes(c?.size) ? c.size
          : raw.length === 1 && size ? size : undefined;
        cards.push({ widget: { ...widget, id: pid }, ...(sz ? { size: sz } : {}) });
      });
      const builtins: BuiltInCardId[] = Array.isArray(d?.builtins) ? d.builtins.filter((b: unknown) => (EXEC_CARD_IDS as readonly unknown[]).includes(b)) : [];
      if (!cards.length && !builtins.length) throw new Error("Unexpected response");
      return { cards, builtins, by: d?.by === "ai" ? "ai" as const : "rules" as const };
    },
    onSuccess: (p) => {
      setProposals(p.cards); setBy(p.by);
      if (p.builtins.length) {
        const said = onLayout(p.builtins.map((card) => ({ kind: "show" as const, card })));
        if (said.length) setDone((prev) => [...prev, ...p.builtins.map((c) => `${EXEC_CARD_TITLES[c]} already shows this — ${EXEC_CARD_HINTS[c].toLowerCase()} — so it is on your tab`)]);
      }
    },
  });
  const ask = (prompt: string) => {
    const p = prompt.trim(); if (p.length < 3) return;
    setProposals([]); setDone([]);
    // Words about the cards already there ("make Money large", "move Tasks to
    // the top") are carried out by fixed rules; the rest builds new cards.
    const { actions, rest } = parseLayoutCommands(p, draft);
    if (actions.length) setDone(onLayout(actions));
    const left = rest.trim();
    if (left.replace(/[^\p{L}\p{N}]/gu, "").length >= 3) build.mutate({ prompt: left, size: sizeWordIn(left) });
    else build.reset();
  };
  const setOne = (i: number, next: Proposal | null) =>
    setProposals((ps) => (next ? ps.map((p, j) => (j === i ? next : p)) : ps.filter((_, j) => j !== i)));
  const addable = proposals.filter((p) => p.widget.title.trim().length >= 2 && !existing.some((x) => x.title === p.widget.title.trim()));
  const strip = ({ widget, size }: Proposal) => { const { id: _id, ...rest } = widget; return { widget: { ...rest, title: rest.title.trim() }, size }; };
  return (
    <div className="rounded-xl border px-3 py-2.5 space-y-2" style={{ borderColor: `hsl(${PURPLE} / 0.6)`, background: `hsl(${PURPLE} / 0.08)` }} data-testid="exec-customize-panel-ai">
      <p className="text-[15px] font-bold leading-tight flex items-center gap-1.5">
        <Sparkles className="h-4 w-4" style={{ color: `hsl(${PURPLE})` }} aria-hidden="true" /> Create a widget in your own words
      </p>
      <label className="block text-[12px] text-muted-foreground" htmlFor="exec-ai-prompt">
        Type what you want to see — one card, or several, and how big ("large", "medium", "small"). You can also arrange what is there:
        "make Money large", "move Tasks to the top", "hide Habits". Portol shows each card to you before anything is added.
      </label>
      <textarea id="exec-ai-prompt" value={text} onChange={(e) => setText(e.target.value)} rows={3} maxLength={300}
        placeholder="e.g. Everything due this week, large — and a small card of my grocery spending"
        className="w-full rounded-lg border border-border bg-background/60 px-2 py-1.5 text-[13px]"
        data-testid="exec-customize-ai-input" />
      <button type="button" onClick={() => ask(text)} disabled={build.isPending || text.trim().length < 3}
        className="rounded-xl px-3.5 py-2 text-[13px] font-bold text-white disabled:opacity-50"
        style={{ background: `hsl(${PURPLE})` }} data-testid="exec-customize-ai-build">
        {build.isPending ? "Building…" : "Create widget"}
      </button>
      {done.length > 0 && (
        <ul className="rounded-xl border border-emerald-500/40 bg-emerald-500/10 px-3 py-2 text-[12px] space-y-0.5" data-testid="exec-customize-ai-done">
          {done.map((d, i) => <li key={i}>✓ {d}.</li>)}
          <li className="text-muted-foreground">Press Save Changes to keep it.</li>
        </ul>
      )}
      {build.isError && (
        <p className="text-[12px] text-destructive" data-testid="exec-customize-ai-error">Couldn't build that card. Try again, pick a Widget Idea, or build it yourself.</p>
      )}
      {proposals.length > 1 && (
        <button type="button" disabled={addable.length === 0} onClick={() => { if (onAdd(addable.map(strip))) { setProposals([]); setText(""); } }}
          className="inline-flex items-center gap-1.5 rounded-xl px-3.5 py-2 text-[13px] font-bold text-white disabled:opacity-50"
          style={{ background: `hsl(${PURPLE})` }} data-testid="exec-customize-ai-add-all">
          <Plus className="h-3.5 w-3.5" aria-hidden="true" /> Add all {addable.length} cards
        </button>
      )}
      {proposals.length === 0 && !build.isPending && (
        <div className="flex flex-wrap gap-1.5" data-testid="exec-customize-ai-examples">
          {AI_EXAMPLES.map((ex) => (
            <button key={ex} type="button" onClick={() => { setText(ex); ask(ex); }}
              className="rounded-full border border-border px-2.5 py-1 text-[11px] text-muted-foreground hover:bg-muted text-left">{ex}</button>
          ))}
        </div>
      )}
      {proposals.map((proposal, i) => {
        const Icon = WIDGET_ICON[proposal.widget.icon];
        const titleTaken = existing.some((w) => w.title === proposal.widget.title.trim());
        const size = proposal.size ?? "medium";
        return (
          <div key={proposal.widget.id} className="rounded-xl border border-border/70 p-3 space-y-2" data-testid={i === 0 ? "exec-customize-ai-proposal" : `exec-customize-ai-proposal-${i}`}>
            <div className="flex items-center gap-2">
              <Icon className="h-5 w-5 shrink-0" style={{ color: `hsl(${PURPLE})` }} aria-hidden="true" />
              <input value={proposal.widget.title} maxLength={40} aria-label="Card title"
                onChange={(e) => setOne(i, { ...proposal, widget: { ...proposal.widget, title: e.target.value } })}
                className="flex-1 min-w-0 rounded-lg border border-border bg-background/60 px-2 py-1 text-[14px] font-bold"
                data-testid={i === 0 ? "exec-customize-ai-title" : `exec-customize-ai-title-${i}`} />
            </div>
            <p className="text-[12px] text-muted-foreground" data-testid={i === 0 ? "exec-customize-ai-description" : undefined}>{describeWidget(proposal.widget)}</p>
            <div className="flex items-center gap-1.5" role="group" aria-label="Card size">
              <span className="micro-label text-muted-foreground mr-1">Size</span>
              {EXEC_CARD_SIZES.map((sz) => (
                <button key={sz} type="button" aria-pressed={size === sz} onClick={() => setOne(i, { ...proposal, size: sz })}
                  data-testid={`exec-customize-ai-size-${i}-${sz}`}
                  className={`rounded-full border px-2.5 py-0.5 text-[12px] font-semibold capitalize ${size === sz ? "border-primary/60 bg-primary/10 text-primary" : "border-border text-muted-foreground hover:bg-muted"}`}>
                  {sz}
                </button>
              ))}
            </div>
            {/* Every part of the card can be changed before it is added. */}
            <WidgetEditor value={proposal.widget} hideTitle onChange={(next) => setOne(i, { ...proposal, widget: next })} />
            <p className="micro-label text-muted-foreground">Preview, from your records</p>
            <div className="rounded-lg border border-border/60 p-2">
              <ExecWidgetBody widget={proposal.widget} mode={mode} ids={ids} todayISO={todayISO} accent={PURPLE} size={size} preview />
            </div>
            {by === "rules" && (
              <p className="text-[11px] text-muted-foreground">Built from your words by fixed rules (the AI model didn't answer).</p>
            )}
            <div className="flex flex-wrap gap-2">
              <button type="button" disabled={proposal.widget.title.trim().length < 2 || titleTaken}
                onClick={() => { if (onAdd([strip(proposal)])) { setOne(i, null); if (proposals.length === 1) setText(""); } }}
                className="inline-flex items-center gap-1.5 rounded-xl px-3.5 py-2 text-[13px] font-bold text-white disabled:opacity-50"
                style={{ background: `hsl(${PURPLE})` }} data-testid={i === 0 ? "exec-customize-ai-add" : `exec-customize-ai-add-${i}`}>
                <Plus className="h-3.5 w-3.5" aria-hidden="true" /> {titleTaken ? "You already have a card with this name" : "Add to my cards"}
              </button>
              <button type="button" onClick={() => setOne(i, null)}
                className="rounded-xl border border-border px-3 py-2 text-[13px] font-semibold text-muted-foreground hover:bg-muted"
                data-testid={`exec-customize-ai-discard-${i}`}>Discard</button>
            </div>
          </div>
        );
      })}
    </div>
  );
}

export default ExecCustomizeDialog;
