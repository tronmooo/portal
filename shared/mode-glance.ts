// shared/mode-glance.ts — a mode's Overview is a dashboard of the person's
// own figures (owner, 2026-11-29: "its own intelligent application, with
// meaningful interfaces, personalized information").
//
// It owns no figure (Rule 1, CH1): everything on it is the chat home's own
// tile, row or line (shared/chat-home.ts — the Wellness tab's summaries, the
// dashboard's finance snapshot, the task counts), kept only when the mode is
// ALLOWED to read the source behind it. A mode that may not read money shows
// no money; nothing here is computed a second time.
//
// Pure. Pinned by tests/mode-glance.test.ts.
import type { ChatHome, HomeGlance, HomeInsight, HomeKpi } from "./chat-home";
import type { ModeSource } from "./ai-modes";

/** The source a headline tile stands on: spending is money, net worth is what is owned, everything else is a health reading or one of the person's trackers. */
export function kpiSource(k: Pick<HomeKpi, "key">): ModeSource {
  if (k.key === "spending") return "finance";
  if (k.key === "networth") return "assets";
  return "health";
}
const GLANCE_SOURCE: Record<HomeGlance["key"], ModeSource> = { tasks: "tasks", events: "calendar", bills: "finance", workout: "health", hydration: "health" };
const INSIGHT_SOURCE: Record<HomeInsight["key"], ModeSource> = { wellness: "health", finance: "finance", mindset: "journal", assets: "assets" };

export interface ModeDashboard { kpis: HomeKpi[]; glance: HomeGlance[]; insights: HomeInsight[]; empty: boolean }

/** The part of the chat home this mode may show. Net worth also shows for a mode that reads money. */
export function modeDashboard(access: readonly ModeSource[], home: ChatHome): ModeDashboard {
  const may = (s: ModeSource) => access.includes(s);
  const kpis = home.kpis.filter((k) => may(kpiSource(k)) || (k.key === "networth" && may("finance")));
  const glance = home.glance.filter((g) => may(GLANCE_SOURCE[g.key]));
  // A line with nothing behind it is not shown here: the Overview is what there is.
  const insights = home.insights.filter((i) => may(INSIGHT_SOURCE[i.key]) && i.state !== "untracked");
  return { kpis, glance, insights, empty: kpis.length === 0 && glance.length === 0 && insights.length === 0 };
}
