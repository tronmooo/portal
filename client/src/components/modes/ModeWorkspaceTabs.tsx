// What a mode's tabs ARE, beyond its conversation (owner, 2026-11-29: "its
// own intelligent application, with meaningful interfaces, personalized
// information, and interactive features" — not "a collection of predefined
// prompts with an Analyze button").
//
//  - ModeDashboardSection: the Overview's dashboard — the person's own
//    figures for what this mode may read. It owns none of them (Rule 1,
//    CH1): they are the chat home's tiles, filtered by the mode's access
//    (shared/mode-glance.ts). Every tile goes somewhere (CH3).
//  - AnalysisTab: a page of findings that fills itself. The answer is kept
//    on the account; the tab opens on it at once. One over a day old is
//    still shown (the server marks it stale) while a new one is worked out
//    behind it, once; Refresh asks now. The mode's pages are asked for when
//    the mode opens (usePrepareAnalyses), so a page is ready by the time it
//    is tapped. Each finding can be taken into the conversation.
//
// A failed read is an error with a retry, never an empty page (Rule 7).
import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowRightCircle, Eye, Loader2, MessageCircle, RefreshCw, ShieldCheck, Sparkles, Trophy, type LucideIcon } from "lucide-react";
import { apiRequest } from "@/lib/queryClient";
import { aiErrorText } from "@/components/workspace/WorkspaceShell";
import { TabPage } from "@/components/workspace/WorkspaceApp";
import { HOME_ICONS, useChatHome } from "@/components/chat/ChatHome";
import type { HomeTarget } from "@shared/chat-home";
import { modeDashboard } from "@shared/mode-glance";
import { INSIGHT_KINDS, MODE_SOURCE_LABELS, groupInsights, type AiMode, type InsightKind, type ModeInsight, type ModeSource, type ModeTab } from "@shared/ai-modes";

const whenLong = (iso: string) => new Date(iso).toLocaleString(undefined, { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

// ── The Overview's dashboard ────────────────────────────────────────────────

export function ModeDashboardSection({ mode, onTarget }: { mode: AiMode; /** A tile was tapped: a route to open, or words for Portol's main chat. */ onTarget: (t: HomeTarget) => void }) {
  const { home, retry } = useChatHome(true);
  const d = modeDashboard(mode.access, home);
  if (d.empty) return null;
  return (
    <section data-testid="mode-dashboard">
      {d.kpis.length > 0 && (
        <div className={`grid gap-2 ${d.kpis.length === 1 ? "grid-cols-1" : d.kpis.length === 2 || d.kpis.length === 4 ? "grid-cols-2" : "grid-cols-3"}`} data-testid="mode-dashboard-kpis">
          {d.kpis.map((k) => {
            const Icon = HOME_ICONS[k.icon];
            return (
              <button key={k.key} type="button" onClick={() => (k.state === "error" ? retry() : onTarget(k))}
                className="mode-prompt-tile pressable rounded-2xl px-2 py-2.5 min-w-0 flex flex-col items-center text-center" data-testid={`mode-kpi-${k.key}`} data-state={k.state}>
                <Icon className="h-5 w-5 mb-1 text-primary" aria-hidden="true" />
                <span className="max-w-full truncate text-[11px] font-medium text-muted-foreground leading-tight">{k.label}</span>
                <span className="text-[17px] font-bold leading-tight tabular-nums mt-0.5 whitespace-nowrap">
                  {k.state === "loading" ? "…" : k.state === "error" ? "—" : k.value ?? "—"}
                  {k.state === "ready" && k.unit ? <span className="text-[11px] font-medium text-muted-foreground ml-0.5">{k.unit}</span> : null}
                </span>
                <span className="text-[10.5px] text-muted-foreground leading-tight mt-0.5 max-w-full truncate">
                  {k.state === "error" ? "Couldn't load · retry" : k.delta ? k.delta.text : k.note ?? " "}
                </span>
              </button>
            );
          })}
        </div>
      )}
      {d.glance.length > 0 && (
        <ul className="mt-3 space-y-1.5" data-testid="mode-dashboard-glance">
          {d.glance.map((g) => {
            const Icon = HOME_ICONS[g.icon];
            return (
              <li key={g.key}>
                <button type="button" onClick={() => (g.state === "error" ? retry() : onTarget(g))} className="bubble pressable w-full p-2.5 flex items-center gap-2.5 text-left" data-testid={`mode-glance-${g.key}`} data-state={g.state}>
                  <Icon className="h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
                  <span className="flex-1 min-w-0">
                    <span className="block text-[13px] font-semibold leading-tight">{g.label}</span>
                    <span className="block text-[12px] text-muted-foreground truncate">{g.state === "loading" ? "Loading…" : g.state === "error" ? "Couldn't load · tap to retry" : g.detail}</span>
                    {g.state === "ready" && typeof g.progress === "number" && (
                      <span className="block h-1 rounded-full bg-muted mt-1 overflow-hidden"><span className="block h-full bg-primary" style={{ width: `${Math.max(0, Math.min(1, g.progress)) * 100}%` }} /></span>
                    )}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
      {d.insights.length > 0 && (
        <ul className="mt-3 space-y-1.5" data-testid="mode-dashboard-lines">
          {d.insights.map((i) => {
            const Icon = HOME_ICONS[i.icon];
            return (
              <li key={i.key}>
                <button type="button" onClick={() => (i.state === "error" ? retry() : onTarget(i))} className="bubble pressable w-full p-2.5 flex items-start gap-2.5 text-left" data-testid={`mode-line-${i.key}`} data-state={i.state}>
                  <Icon className="h-4 w-4 shrink-0 text-primary mt-0.5" aria-hidden="true" />
                  <span className="flex-1 min-w-0">
                    <span className="block text-[13px] font-semibold leading-tight">{i.title}</span>
                    <span className="block text-[12px] text-muted-foreground">{i.state === "loading" ? "Loading…" : i.state === "error" ? "Couldn't load · tap to retry" : i.text}</span>
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

// ── An analysis tab ─────────────────────────────────────────────────────────

interface Run { items: ModeInsight[]; read: ModeSource[]; at: string; /** Over a day old: shown while a new one is worked out. */ stale: boolean }
const ANALYSIS_STALE_MS = 5 * 60_000;
const KIND_ICON: Record<InsightKind, LucideIcon> = { pattern: Sparkles, win: Trophy, watch: Eye, next: ArrowRightCircle };

export const analysisKey = (modeId: string, tab: Pick<ModeTab, "id" | "focus">) => ["/api/workspace/modes/insights", modeId, tab.id, tab.focus ?? ""];

async function askAnalysis(modeId: string, tabId: string, force: boolean): Promise<Run> {
  const r = await apiRequest("POST", "/api/workspace/modes/insights", { modeId, tabId, ...(force ? { force: true } : {}) });
  const j = await r.json();
  if (!j || !Array.isArray(j.items)) throw new Error("The AI did not return a usable answer.");
  // An answer from before findings had kinds (or a kind this screen does not know) is still shown, as a pattern.
  const items = (j.items as any[]).filter((it) => it && typeof it.title === "string" && typeof it.detail === "string")
    .map((it) => ({ title: it.title, detail: it.detail, sources: Array.isArray(it.sources) ? it.sources : [], kind: (INSIGHT_KINDS as readonly string[]).includes(it.kind) ? it.kind : "pattern" })) as ModeInsight[];
  return { items, read: Array.isArray(j.read) ? j.read : [], at: typeof j.at === "string" ? j.at : new Date().toISOString(), stale: j.stale === true };
}

/**
 * Ask for each analysis page of a mode as the mode opens, so the page is
 * there when its tab is tapped instead of starting to load then. The same
 * query the tab reads (one request per page, shared with the tab); the server
 * answers from the kept run when it has one. Once per page per opening.
 */
export function usePrepareAnalyses(mode: AiMode | null): void {
  const qc = useQueryClient();
  const pages = (mode?.tabs ?? []).filter((t) => t.kind === "insights").map((t) => `${t.id}\u0000${t.focus ?? ""}`).join("\u0001");
  useEffect(() => {
    if (!mode) return;
    for (const tab of mode.tabs) {
      if (tab.kind !== "insights") continue;
      void qc.prefetchQuery({ queryKey: analysisKey(mode.id, tab), queryFn: () => askAnalysis(mode.id, tab.id, false), staleTime: ANALYSIS_STALE_MS, retry: false });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [qc, mode?.id, pages]);
}

export function AnalysisTab({ mode, tab, reads, checkinNote, onDiscuss }: {
  mode: AiMode; tab: ModeTab;
  /** "Reads: Tasks, Health" — what this mode may read. */
  reads: string;
  checkinNote?: string;
  /** Take one finding into the mode's conversation. */
  onDiscuss: (text: string) => void;
}) {
  const qc = useQueryClient();
  const key = analysisKey(mode.id, tab);
  // Opening the tab asks for its findings. The server answers from the kept
  // run unless it is a day old or the question changed, so this is not a
  // model call per visit.
  const q = useQuery<Run>({ queryKey: key, queryFn: () => askAnalysis(mode.id, tab.id, false), staleTime: ANALYSIS_STALE_MS, retry: false });
  const [refreshing, setRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const refresh = async () => {
    if (refreshing) return;
    setRefreshing(true); setRefreshError(null);
    try { qc.setQueryData(key, await askAnalysis(mode.id, tab.id, true)); }
    catch (err) { setRefreshError(aiErrorText(err)); }
    finally { setRefreshing(false); }
  };
  const run = q.data;
  // A kept answer over a day old is on screen already; a new one is asked for
  // behind it, once for that answer (the server also bounds how often it runs).
  const renewed = useRef<string | null>(null);
  useEffect(() => {
    if (!run?.stale || renewed.current === run.at) return;
    renewed.current = run.at;
    void refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [run?.stale, run?.at]);
  const groups = run ? groupInsights(run.items) : [];
  return (
    <TabPage testId={`mode-insights-${tab.id}`}>
      {/* The findings lead; what the page looks at and reads is said under them. */}
      {run && (
        <div className="flex items-center gap-2">
          <p className="flex-1 min-w-0 text-[11.5px] text-muted-foreground" data-testid={`mode-insights-when-${tab.id}`}>Updated {whenLong(run.at)}</p>
          <button type="button" onClick={() => void refresh()} disabled={refreshing} aria-label="Refresh this analysis"
            className="h-8 px-3 rounded-full border border-border text-xs flex items-center gap-1.5 shrink-0 disabled:opacity-60" data-testid={`mode-insights-run-${tab.id}`}>
            {refreshing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />} {refreshing ? "Updating…" : "Refresh"}
          </button>
        </div>
      )}
      {refreshError && <div role="alert" className="text-xs rounded-lg border border-destructive/40 bg-destructive/10 px-2.5 py-2 mt-3" data-testid={`mode-insights-refresh-error-${tab.id}`}>Couldn't update: {refreshError} What is shown is from {run ? whenLong(run.at) : "before"}.</div>}

      {q.isLoading && (
        <div className="mt-4 space-y-2" data-testid={`mode-insights-loading-${tab.id}`}>
          <p className="text-sm text-muted-foreground flex items-center gap-2"><Loader2 className="h-4 w-4 animate-spin" /> Reading your records… a few seconds.</p>
          {[0, 1, 2].map((i) => <div key={i} className="bubble p-3 h-16 animate-pulse opacity-60" />)}
        </div>
      )}
      {q.isError && !run && (
        <div role="alert" className="text-sm rounded-xl border border-destructive/40 bg-destructive/10 px-3 py-2.5 mt-4" data-testid={`mode-insights-error-${tab.id}`}>
          {aiErrorText(q.error)} <button type="button" className="underline ml-1" onClick={() => void q.refetch()}>Try again</button>
        </div>
      )}
      {run && run.items.length === 0 && (
        <p className="text-sm text-muted-foreground mt-4" data-testid={`mode-insights-empty-${tab.id}`}>Your records don't say enough about this yet. As you add more, this page fills in.</p>
      )}
      {groups.map((g) => {
        const Icon = KIND_ICON[g.kind];
        return (
          <section key={g.kind} className="mt-4" data-testid={`mode-insights-group-${tab.id}-${g.kind}`}>
            <p className="text-sm font-bold flex items-center gap-1.5 mb-2"><Icon className="h-4 w-4 text-primary" aria-hidden="true" /> {g.label}</p>
            <ul className="space-y-2" data-testid={g.kind === groups[0].kind ? `mode-insights-items-${tab.id}` : undefined}>
              {g.items.map((it, i) => (
                <li key={`${g.kind}-${i}`} className="bubble p-3">
                  <p className="text-sm font-semibold">{it.title}</p>
                  <p className="text-[13px] mt-1 whitespace-pre-wrap">{it.detail}</p>
                  <div className="flex items-center gap-2 mt-2 flex-wrap">
                    <button type="button" onClick={() => onDiscuss(`Let's talk about this: ${it.title}. ${it.detail}`)}
                      className="h-7 px-2.5 rounded-full border border-border text-[11.5px] flex items-center gap-1" data-testid="mode-insight-discuss">
                      <MessageCircle className="h-3.5 w-3.5" /> Talk about this
                    </button>
                    <span className="text-[11px] text-muted-foreground">From: {it.sources.map((s) => MODE_SOURCE_LABELS[s]?.label ?? s).join(", ")}</span>
                  </div>
                </li>
              ))}
            </ul>
          </section>
        );
      })}
      <div className="mt-5 text-[11px] text-muted-foreground space-y-1" data-testid={`mode-insights-about-${tab.id}`}>
        <p data-testid={`mode-insights-focus-${tab.id}`}><span className="font-semibold">What this page looks at:</span> {tab.focus}</p>
        <p className="flex items-start gap-1"><ShieldCheck className="h-3.5 w-3.5 shrink-0 mt-px" /> <span>{reads}</span></p>
        {checkinNote && <p data-testid={`mode-checkin-note-${tab.id}`}>{checkinNote}</p>}
        <p>Read from your records; it changes nothing. General information, not professional advice.</p>
      </div>
    </TabPage>
  );
}
