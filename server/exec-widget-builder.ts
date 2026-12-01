// The AI Builder behind "Create Your Own Widget" (owner request 2026-11-22;
// reworked 2026-12-01: "it's not doing a good enough job").
//
// A sentence — "my dog's vet visits", "how much I spend on groceries",
// "everything due this week and my workouts" — becomes up to MAX_BUILD_CARDS
// widget descriptions (shared/exec-widgets), each with a size, plus the
// built-in cards the request is really about (net worth → Money). The model
// only CHOOSES among the sources and filters the dashboard can render;
// whatever it answers is held to `sanitizeWidget` and then GROUNDED
// (`groundWidget`): a filter that names nothing the person said is dropped,
// so "Calories burned" can never become the "Smoke Weight" tracker
// (production, 2026-12-01).
//
// The builder always answers: no key, a slow model or a malformed reply falls
// back to the fixed rules (`inferWidgetFromText`). It writes nothing — cards
// are saved only when the user presses Save in the Customize dialog.
import { getAnthropicClient } from "./anthropic-client";
import {
  AGENDA_RE, CALORIES_BURNED_RE, WIDGET_ICONS, WIDGET_PROFILE_TYPES, WIDGET_SOURCES, WIDGET_SOURCE_LABELS,
  inferWidgetFromText, sanitizeWidget, type ExecWidget,
} from "@shared/exec-widgets";
import { EXEC_CARD_IDS, EXEC_CARD_TITLES, EXEC_CARD_HINTS, type BuiltInCardId, type ExecCardSize } from "@shared/exec-card-prefs";
import { isCardSize } from "@shared/dashboard-engine";
import { builtinCardsMentioned, sizeWordIn } from "@shared/exec-layout-commands";

const BUDGET_MS = 12_000;
export const MAX_BUILD_CARDS = 3;

export interface WidgetBuildContext {
  /** The user's trackers (name, category), so a filter can name a real one. */
  trackerNames?: string[];
  trackers?: Array<{ name: string; category?: string }>;
  /** Expense categories in use. */
  expenseCategories?: string[];
  /** Kinds of record the user has (pet, vehicle, …). */
  profileTypes?: string[];
}

export interface WidgetBuildCard { widget: ExecWidget; size?: ExecCardSize }

export interface WidgetsBuildResult {
  cards: WidgetBuildCard[];
  /** Built-in cards the request is about (shown, not rebuilt). */
  builtins: BuiltInCardId[];
  /** Who read the sentence: the model, or the fixed rules. */
  by: "ai" | "rules";
}

export interface WidgetBuildResult {
  widget: ExecWidget;
  by: "ai" | "rules";
}

/** The first {...} in a model reply, parsed; null when there is none. */
export function extractJsonObject(text: unknown): Record<string, unknown> | null {
  const s = String(text ?? "");
  const start = s.indexOf("{");
  const end = s.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const v = JSON.parse(s.slice(start, end + 1));
    return v && typeof v === "object" && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

/** Words that name a kind of record, never one record. */
const GENERIC_KIND_WORDS = /^(?:my\s+)?(?:cars?|vehicles?|trucks?|autos?|motorcycles?|bikes?|pets?|dogs?|cats?|animals?|homes?|houses?|property|properties|apartments?|condos?|people|persons?|family|kids?|children|accounts?|investments?|assets?|loans?|debts?|subscriptions?)$/i;

const stems = (s: string) => String(s ?? "").toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 3).map((w) => w.slice(0, 4));

/** Does the person's sentence mention (a word of) this filter? */
function said(prompt: string, filter: string): boolean {
  const mine = new Set(stems(prompt));
  return stems(filter).some((w) => mine.has(w));
}

/**
 * Hold a proposed card to what the person asked and what they have:
 *   - a calories-burned request is the calories-burned card (workouts only);
 *   - "everything due" is the agenda;
 *   - a filter must be a word the person said (or name a tracker they named) —
 *     otherwise it is dropped, never kept as a guess.
 */
export function groundWidget(w: ExecWidget, prompt: string, ctx: WidgetBuildContext = {}): ExecWidget {
  let out: ExecWidget = { ...w };
  if (CALORIES_BURNED_RE.test(prompt) && !(out.source === "trackers" && out.metric === "caloriesBurned")
    && (out.source === "trackers" || /calor|burn/i.test(out.title))) {
    out = { ...out, source: "trackers", metric: "caloriesBurned", icon: "flame" };
    delete out.match;
  }
  // "my car" on a vehicles card names the KIND, not a record: kept, it would
  // hide every vehicle not called "…car…" (production, 2026-12-01).
  if (out.source === "profiles" && out.types?.length && out.match && GENERIC_KIND_WORDS.test(out.match.trim())) {
    const { match: _drop, ...rest } = out;
    out = rest as ExecWidget;
  }
  if (out.match && !said(prompt, out.match)) {
    const { match: _drop, ...rest } = out;
    out = rest as ExecWidget;
  }
  if (out.source === "trackers" && out.match && !out.metric) {
    const names = (ctx.trackers ?? []).map((t) => `${t.name} ${t.category ?? ""}`.toLowerCase());
    if (names.length && !names.some((n) => n.includes(out.match!.toLowerCase()) || said(n, out.match!))) {
      const { match: _drop, ...rest } = out;
      out = rest as ExecWidget;
    }
  }
  return sanitizeWidget(out, out.id) ?? w;
}

function byRules(prompt: string, id: string): WidgetsBuildResult {
  const builtins = builtinCardsMentioned(prompt);
  // A request that is only about a built-in card ("my net worth") shows it.
  const onlyBuiltin = builtins.length > 0 && !AGENDA_RE.test(prompt) && !CALORIES_BURNED_RE.test(prompt)
    && stems(prompt.replace(/\b(?:net ?worth|cash ?flow|assets?|debts?|liabilities|needs? attention|expir\w*|alerts?|show|my|card|large|small|medium|big)\b/gi, " ")).length === 0;
  const size = sizeWordIn(prompt) ?? undefined;
  return {
    cards: onlyBuiltin ? [] : [{ widget: inferWidgetFromText(prompt, id), ...(size ? { size } : {}) }],
    builtins, by: "rules",
  };
}

export async function buildWidgetsFromPrompt(prompt: string, ctx: WidgetBuildContext = {}, id = "widget"): Promise<WidgetsBuildResult> {
  const text = String(prompt ?? "").replace(/\s+/g, " ").trim().slice(0, 300);
  if (text.length < 3 || !process.env.ANTHROPIC_API_KEY) return byRules(text, id);
  const trackers: Array<{ name: string; category?: string }> = ctx.trackers ?? (ctx.trackerNames ?? []).map((name) => ({ name }));
  try {
    const list = (xs: string[] | undefined) => (xs && xs.length ? xs.slice(0, 40).join(", ") : "(none)");
    const call = getAnthropicClient("standard").messages.create({
      model: process.env.ANTHROPIC_TITLE_MODEL || "claude-haiku-4-5-20251001",
      max_tokens: 900,
      messages: [{
        role: "user",
        content:
          `A user is designing cards for their personal dashboard. Read their request and reply with ONE JSON object only:\n` +
          `{"cards":[...], "builtins":[...]}\n\n` +
          `"cards": 1 to ${MAX_BUILD_CARDS} cards. Make several only when the request asks for several different things ("my workouts and my spending" = 2 cards). Each card:\n` +
          `- "title": 2-4 words, Title Case, saying what the card shows.\n` +
          `- "source": one of ${WIDGET_SOURCES.map((s) => `"${s}" (${WIDGET_SOURCE_LABELS[s]})`).join("; ")}.\n` +
          `- "types": only for "profiles": any of ${WIDGET_PROFILE_TYPES.join(", ")}.\n` +
          `- "metric": only for "trackers": "caloriesBurned" for calories burned / active energy (totals workout trackers; food trackers are never used).\n` +
          `- "match": text every row must contain. ONLY when the request names that thing (a tracker, a category, a word). Never pick a tracker the request does not mention. Omit otherwise.\n` +
          `- "days": days back (expenses, journal, notes, calories burned) or ahead (bills, events, agenda). Omit for the default.\n` +
          `- "limit": rows, 1-8.\n` +
          `- "icon": one of ${WIDGET_ICONS.join(", ")}.\n` +
          `- "size": "large" (full row), "medium" (half row) or "small" (compact tile). Use the size the user said; else "large" for a long list, "small" for a single figure, otherwise "medium".\n\n` +
          `"builtins": ids of cards the dashboard already has that answer part of the request, instead of building them: ` +
          `${EXEC_CARD_IDS.map((c) => `"${c}" (${EXEC_CARD_TITLES[c]}: ${EXEC_CARD_HINTS[c]})`).join("; ")}. Net worth, cash flow, assets and debt are ONLY on "money".\n\n` +
          `What this user has — trackers: ${list(trackers.map((t) => (t.category ? `${t.name} (${t.category})` : t.name)))}. Expense categories: ${list(ctx.expenseCategories)}. Record kinds: ${list(ctx.profileTypes)}.\n\n` +
          `Request: ${text}`,
      }],
    });
    const response: any = await Promise.race([
      call,
      new Promise((_, reject) => setTimeout(() => reject(new Error("widget build timeout")), BUDGET_MS)),
    ]);
    const block = response?.content?.find?.((b: any) => b?.type === "text");
    const parsed = extractJsonObject(block?.text) || {};
    const rawCards = Array.isArray(parsed.cards) ? parsed.cards : parsed.source ? [parsed] : [];
    const statedSize = sizeWordIn(text);
    const cards: WidgetBuildCard[] = [];
    for (const [i, raw] of rawCards.slice(0, MAX_BUILD_CARDS).entries()) {
      const cid = i === 0 ? id : `${id}-${i + 1}`;
      const w = sanitizeWidget({ ...(raw && typeof raw === "object" ? raw : {}), id: cid }, cid);
      if (!w) continue;
      const g = groundWidget(w, text, { ...ctx, trackers });
      if (cards.some((c) => c.widget.source === g.source && c.widget.match === g.match && c.widget.metric === g.metric)) continue;
      const size = statedSize && rawCards.length === 1 ? statedSize : isCardSize((raw as any)?.size) ? (raw as any).size : undefined;
      cards.push({ widget: g, ...(size ? { size } : {}) });
    }
    const builtins = Array.from(new Set([
      ...(Array.isArray(parsed.builtins) ? parsed.builtins.filter((b: unknown): b is BuiltInCardId => (EXEC_CARD_IDS as readonly unknown[]).includes(b)) : []),
      ...builtinCardsMentioned(text),
    ]));
    // "Everything due" is the agenda card, even when the model only pointed
    // at the built-in cards (production, 2026-12-01).
    const modelAnswered = rawCards.length > 0 || (Array.isArray(parsed.builtins) && parsed.builtins.length > 0);
    if (modelAnswered && AGENDA_RE.test(text) && !cards.some((c) => c.widget.source === "agenda") && cards.length < MAX_BUILD_CARDS) {
      const cid = cards.length === 0 ? id : `${id}-${cards.length + 1}`;
      cards.unshift({ widget: inferWidgetFromText(text, cid), ...(statedSize ? { size: statedSize } : {}) });
      return { cards, builtins: builtinCardsMentioned(text), by: "ai" };
    }
    if (cards.length === 0 && builtins.length === 0) return byRules(text, id);
    return { cards, builtins, by: "ai" };
  } catch {
    return byRules(text, id);
  }
}

/** One card (the first) — kept for callers that take a single widget. */
export async function buildWidgetFromPrompt(prompt: string, ctx: WidgetBuildContext = {}, id = "widget"): Promise<WidgetBuildResult> {
  const r = await buildWidgetsFromPrompt(prompt, ctx, id);
  const first = r.cards[0]?.widget ?? inferWidgetFromText(String(prompt ?? ""), id);
  return { widget: first, by: r.by };
}
