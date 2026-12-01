// The inside of a custom Executive card (shared/exec-widgets).
//
// A widget stores no data: it reads the same lists every other screen reads,
// under those endpoints' query keys, so the cache bus invalidates it with them
// (Rule 2) and it can never disagree with them (Rule 1).
// A failed read is an error with a retry, never "nothing here" (Rule 7).
import { useQueries } from "@tanstack/react-query";
import { useLocation } from "wouter";
import { apiRequest, BROWSER_TIMEZONE } from "@/lib/queryClient";
import type { LucideIcon } from "lucide-react";
import { ExecVisualSheet } from "@/components/dashboard/ExecVisualSheet";
import { widgetVisuals, type VisualSpec } from "@shared/exec-visuals";
import { buildWidgetView, describeWidget, widgetNeeds, type ExecWidget, type WidgetData } from "@shared/exec-widgets";
import type { ExecCardSize } from "@shared/exec-card-prefs";
import { canonicalTimelineWindow, timelineQueryKey, timelineUrl } from "@shared/calendar-window";

const ENDPOINT: Record<keyof WidgetData, string> = {
  profiles: "/api/profiles", trackers: "/api/trackers", expenses: "/api/expenses", journal: "/api/journal",
  notes: "/api/notes", tasks: "/api/tasks", goals: "/api/goals", habits: "/api/habits",
  bills: "/api/obligations",
  // Read through the calendar timeline (below), which lays recurring events
  // out at their dates; this entry is only the cache-bus key it lives under.
  events: "/api/calendar/timeline",
};

/**
 * The query for ONE list a card reads. The Customize dialog's "From your
 * records" offers use the same function, so an offer and the card it becomes
 * share one request and one cache slot.
 */
export function widgetListQuery(k: keyof WidgetData, mode: string, ids: string[], todayISO: string, enabled = true) {
  const param = mode === "selected" && ids.length > 0 ? `?profileIds=${ids.join(",")}` : "";
  if (k === "events") {
    return {
      enabled,
      // The same window and key the Executive tab's own Timeline card reads,
      // so the two share one request and can never disagree.
      queryKey: timelineQueryKey(canonicalTimelineWindow(todayISO), mode, ids),
      queryFn: async () => {
        const data = await apiRequest("GET", timelineUrl(canonicalTimelineWindow(todayISO), mode, ids)).then((r) => r.json());
        if (!Array.isArray(data)) throw new Error("Unexpected response");
        return data as any[];
      },
      staleTime: 60_000,
    };
  }
  return {
    enabled,
    // Its own cache slot (the trailing "widget"), still under the endpoint's
    // key so the cache bus invalidates it with the domain: another reader of
    // the same endpoint may keep a different shape in its slot.
    queryKey: [ENDPOINT[k], mode, ...ids, "widget"],
    queryFn: async () => {
      const data = await apiRequest("GET", `${ENDPOINT[k]}${param}`).then((r) => r.json());
      if (!Array.isArray(data)) throw new Error("Unexpected response");
      return data as any[];
    },
    staleTime: 60_000,
  };
}

export function ExecWidgetBody({ widget, mode = "everyone", ids = [], todayISO, accent, preview = false, size = "medium", onHeadlinePress }: {
  widget: ExecWidget;
  /** Pressing the headline figure opens the card's chart (ExecWidgetVisualSheet). */
  onHeadlinePress?: () => void;
  /** The card's size: a small card is its headline and first two rows; a
   *  large one lays its rows out in two columns from a tablet up. */
  size?: ExecCardSize;
  /** The profile scope, exactly as the Executive tab passes it to its own lists. */
  mode?: string; ids?: string[];
  todayISO: string;
  accent: string;
  /** In the Customize dialog: rows are not links. */
  preview?: boolean;
}) {
  const [, navigate] = useLocation();
  const needs = widgetNeeds(widget);
  const results = useQueries({ queries: needs.map((k) => widgetListQuery(k, mode, ids, todayISO)) });
  const failed = results.some((r) => r.isError && r.data === undefined);
  const loading = !failed && results.some((r) => r.data === undefined);
  if (failed) {
    return (
      <p className="text-[12px] text-destructive flex items-center justify-between gap-2" data-testid={`exec-widget-error-${widget.id}`}>
        <span>Couldn't load this card.</span>
        <button type="button" className="underline font-medium" onClick={() => results.forEach((r) => r.isError && r.refetch())}>Retry</button>
      </p>
    );
  }
  if (loading) return <p className="text-[12px] text-muted-foreground" data-testid={`exec-widget-loading-${widget.id}`}>Loading…</p>;

  const data: WidgetData = {};
  needs.forEach((k, i) => { data[k] = results[i].data as any[]; });
  const view = buildWidgetView(widget, data, todayISO);
  const shown = size === "small" ? view.rows.slice(0, 2) : view.rows;
  const more = view.total - shown.length;
  return (
    <div data-testid={`exec-widget-body-${widget.id}`} data-size={size}>
      {view.headline && (
        // The card's figure, drawn as its headline (what makes a card more
        // than a list): big number first, its label under it.
        <div role={onHeadlinePress && !preview ? "button" : undefined} tabIndex={onHeadlinePress && !preview ? 0 : undefined}
          onClick={onHeadlinePress && !preview ? onHeadlinePress : undefined}
          onKeyDown={onHeadlinePress && !preview ? (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onHeadlinePress(); } } : undefined}
          className={`mb-2 rounded-xl px-3 py-2 ${onHeadlinePress && !preview ? "cursor-pointer hover:opacity-90" : ""}`} style={{ background: `hsl(${accent} / 0.12)`, boxShadow: `inset 0 0 0 1px hsl(${accent} / 0.25)` }}
          data-testid={`exec-widget-headline-${widget.id}`}>
          <p className={`${size === "small" ? "text-[18px]" : "text-[22px]"} font-extrabold leading-none tabular-nums`} style={{ color: `hsl(${accent})` }}>{view.headline.value}</p>
          <p className="micro-label text-muted-foreground mt-1">{view.headline.label}</p>
        </div>
      )}
      {shown.length === 0 ? (
        <p className="text-[12px] text-muted-foreground" data-testid={`exec-widget-empty-${widget.id}`}>
          Nothing to show for this card yet{mode === "selected" && ids.length > 0 ? " — a profile filter is on, so other people's items are hidden, not deleted" : ""}.
        </p>
      ) : (
        <div className={`grid gap-1 ${size === "large" ? "md:grid-cols-2" : ""}`}>
          {shown.map((r) => (
            <div key={r.key}
              role={preview ? undefined : "button"} tabIndex={preview ? undefined : 0}
              onClick={preview || !r.href ? undefined : () => navigate(r.href!)}
              onKeyDown={preview || !r.href ? undefined : (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); navigate(r.href!); } }}
              className={`bubble-row px-2 py-1.5 min-w-0 ${preview ? "" : "cursor-pointer"}`}
              style={{ ["--accent-hsl" as any]: r.alert ? "0 80% 60%" : accent }}
              data-testid={`exec-widget-row-${r.key}`}>
              <div className="flex items-center gap-2 min-w-0">
                <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: `hsl(${r.alert ? "0 80% 60%" : accent})` }} aria-hidden="true" />
                <div className="flex-1 min-w-0">
                  <p className="text-[13px] font-semibold leading-tight truncate">{r.title}</p>
                  {r.sub && <p className={`text-[11px] leading-tight truncate mt-0.5 ${r.alert ? "text-red-500" : "text-muted-foreground"}`}>{r.sub}</p>}
                </div>
                {r.right && <span className="shrink-0 text-[13px] font-bold tabular-nums">{r.right}</span>}
              </div>
              {r.bar != null && (
                <div className="mt-1 h-1.5 rounded-full bg-muted overflow-hidden" aria-hidden="true">
                  <div className="h-full rounded-full" style={{ width: `${Math.round(Math.max(0, Math.min(1, r.bar)) * 100)}%`, background: `hsl(${accent})` }} />
                </div>
              )}
            </div>
          ))}
          {more > 0 && (
            <p className="text-[11px] text-muted-foreground px-1">+{more} more</p>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * A custom card's chart (shared/exec-visuals `widgetVisuals`), over the SAME
 * queries the card reads (`widgetListQuery`: one request, one cache slot).
 * Loading is "Loading…", a failed list an error (Rule 7); it writes nothing.
 */
export function ExecWidgetVisualSheet({ widget, mode = "everyone", ids = [], todayISO, accent, icon, onClose }: {
  widget: ExecWidget; mode?: string; ids?: string[]; todayISO: string; accent: string; icon: LucideIcon; onClose: () => void;
}) {
  const needs = widgetNeeds(widget);
  const results = useQueries({ queries: needs.map((k) => widgetListQuery(k, mode, ids, todayISO)) });
  const failed = results.some((r) => r.isError && r.data === undefined);
  const loading = !failed && results.some((r) => r.data === undefined);
  let specs: VisualSpec[] | null = null;
  if (failed) specs = [{ type: "empty", title: widget.title, reason: "Couldn't load this card's records. Close and try again." }];
  else if (!loading) {
    const data: WidgetData = {};
    needs.forEach((k, i) => { data[k] = results[i].data as any[]; });
    specs = widgetVisuals(widget, data, todayISO, BROWSER_TIMEZONE);
  }
  return <ExecVisualSheet open onClose={onClose} title={widget.title} subtitle={describeWidget(widget)} icon={icon} accent={accent} specs={specs} />;
}
