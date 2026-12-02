// shared/exec-widgets.ts — cards the user builds for their own Executive tab.
//
// Owner request 2026-11-22: "develop AI and stuff for own customizations of
// what you wanna follow and keep track of — can do journal entries, etc.,
// anything." A custom widget is a small, typed description of WHAT to show
// (a source, a filter, how many rows); the dashboard renders it from the same
// records every other screen reads. Nothing is copied or stored per widget, so
// a widget can never disagree with the record it lists (Rule 1).
//
// A widget is made three ways, all producing the same shape:
//   - a Widget Idea (WIDGET_TEMPLATES): one tap;
//   - the AI Builder: a sentence, turned into a widget by the model
//     (server/exec-widget-builder.ts) and validated here (`sanitizeWidget`);
//   - with no model available, `inferWidgetFromText` — the same sentence read
//     by fixed rules, so the builder always answers.
//
// Pure and deterministic. Pinned by tests/exec-widgets.test.ts.

import { resolveAssetValue } from "./asset-value";
import { routeForEntity } from "./entity-routes";
import { nextBillDate } from "./bills-timeline";
import { isActiveObligation } from "./obligation-windows";
import { isWorkoutTracker } from "./wellness-readout";
import { caloriesForStoredEntry } from "./fitness-metrics";
import { localDayOf } from "./timezone";
import { classifyTask, isDoneTask } from "./task-day";

export const WIDGET_SOURCES = ["profiles", "trackers", "expenses", "bills", "events", "agenda", "journal", "notes", "tasks", "goals", "habits"] as const;
export type WidgetSource = (typeof WIDGET_SOURCES)[number];

export const WIDGET_ICONS = ["car", "dumbbell", "paw", "home", "chart", "book", "note", "check", "target", "flame", "star", "heart", "wallet", "users"] as const;
export type WidgetIcon = (typeof WIDGET_ICONS)[number];

export const WIDGET_SOURCE_LABELS: Record<WidgetSource, string> = {
  profiles: "People, pets, vehicles, property and other records",
  trackers: "Trackers and their latest readings",
  expenses: "Spending",
  bills: "Upcoming bills and subscriptions",
  events: "Upcoming events and appointments",
  agenda: "Everything due: open tasks, events and bills, by date",
  journal: "Journal entries",
  notes: "Notes",
  tasks: "Tasks",
  goals: "Goals",
  habits: "Habits",
};

/**
 * What a `trackers` card reads off its trackers. Absent: each tracker's latest
 * reading. `caloriesBurned`: the calories burned in WORKOUT trackers only —
 * today's total and each activity's total over `days` (default 7) — from the
 * one stored-entry calorie reader (`caloriesForStoredEntry`). A food or
 * nutrition tracker's calories are eaten, never burned (owner, 2026-12-01: a
 * "Calories Burned" card showed "Nutrition 0.3 g").
 */
export const WIDGET_TRACKER_METRICS = ["caloriesBurned"] as const;
export type WidgetTrackerMetric = (typeof WIDGET_TRACKER_METRICS)[number];

/** A request about calories BURNED (not eaten). */
export const CALORIES_BURNED_RE = /\b(?:(?:calories?|cals?|kcals?|energy)\s+(?:i\s+)?(?:burn(?:ed|t)?|expended|spent|out)|burn(?:ed|t|ing)?\s+(?:calories?|cals?|kcals?)|active\s+(?:calories|energy))\b/i;

/** "Everything due this week", "my agenda", "what's coming up". */
export const AGENDA_RE = /\b(?:agenda|everything (?:due|coming|on)|all (?:that'?s |i have )?due|what'?s (?:due|coming up|on my plate)|due (?:this|next) week|this week'?s (?:plan|schedule)|my week|my day|plan for (?:today|the week))\b/i;

/** Profile kinds a `profiles` widget can be narrowed to. */
export const WIDGET_PROFILE_TYPES = ["person", "pet", "vehicle", "property", "account", "investment", "asset", "medical", "subscription", "loan", "liability"] as const;

export interface ExecWidget {
  /** Stable id; the card's id on the dashboard is `w:<id>`. */
  id: string;
  title: string;
  icon: WidgetIcon;
  source: WidgetSource;
  /** `profiles` only: which kinds of record. Empty = every kind. */
  types?: string[];
  /** `trackers` only: what to read off them (see WIDGET_TRACKER_METRICS). */
  metric?: WidgetTrackerMetric;
  /** Keep rows whose name / title / category / text contains this (case-insensitive). */
  match?: string;
  /** `expenses`, `journal`, `notes`: how many days back (expenses default to
   *  this calendar month). `bills`, `events`, `agenda`: how many days ahead. */
  days?: number;
  /** Rows shown on the card (1–8). */
  limit: number;
}

const DEFAULT_LIMIT = 4;
/** How many cards of their own a person can keep (the stored row is cut to this). */
export const MAX_EXEC_WIDGETS = 20;
const clip = (s: unknown, n: number) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, n);

/** A widget as stored or as a model proposed it → a valid widget, or null. */
export function sanitizeWidget(raw: unknown, fallbackId?: string): ExecWidget | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const source = String(r.source ?? "") as WidgetSource;
  if (!(WIDGET_SOURCES as readonly string[]).includes(source)) return null;
  const title = clip(r.title, 40);
  if (title.length < 2) return null;
  const id = clip(r.id, 40).replace(/[^a-zA-Z0-9_-]/g, "") || fallbackId || "";
  if (!id) return null;
  const icon = (WIDGET_ICONS as readonly string[]).includes(String(r.icon)) ? (r.icon as WidgetIcon) : defaultIconFor(source);
  const types = source === "profiles" && Array.isArray(r.types)
    ? Array.from(new Set(r.types.map(String).filter((t) => (WIDGET_PROFILE_TYPES as readonly string[]).includes(t))))
    : [];
  let match = clip(r.match, 40);
  // A card that SAYS it is about calories burned reads calories burned,
  // whatever filter it was given — this also repairs a card the builder
  // saved before the metric existed (it matched the Nutrition tracker).
  const metric: WidgetTrackerMetric | undefined = source !== "trackers" ? undefined
    : (WIDGET_TRACKER_METRICS as readonly string[]).includes(String(r.metric)) ? (r.metric as WidgetTrackerMetric)
    : CALORIES_BURNED_RE.test(title) ? "caloriesBurned" : undefined;
  if (metric === "caloriesBurned" && /nutrition|food|meal|diet|calorie|eat/i.test(match)) match = "";
  const days = Number(r.days);
  const limit = Number(r.limit);
  return {
    id, title, icon, source,
    ...(types.length ? { types } : {}),
    ...(metric ? { metric } : {}),
    ...(match ? { match } : {}),
    ...(Number.isFinite(days) && days >= 1 ? { days: Math.min(366, Math.round(days)) } : {}),
    limit: Number.isFinite(limit) ? Math.min(8, Math.max(1, Math.round(limit))) : DEFAULT_LIMIT,
  };
}

function defaultIconFor(source: WidgetSource): WidgetIcon {
  return ({ profiles: "users", trackers: "chart", expenses: "wallet", bills: "wallet", events: "star", agenda: "check", journal: "book", notes: "note", tasks: "check", goals: "target", habits: "flame" } as const)[source];
}

/** A fresh id for a widget the user is adding. */
export function newWidgetId(existing: readonly ExecWidget[], seed: string): string {
  const base = clip(seed, 24).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "widget";
  let id = base;
  for (let n = 2; existing.some((w) => w.id === id); n++) id = `${base}-${n}`;
  return id;
}

// ── Widget Ideas ─────────────────────────────────────────────────────────────

export interface WidgetTemplate {
  key: string;
  /** Two-line chip label, as in the owner's design. */
  label: [string, string];
  widget: Omit<ExecWidget, "id">;
}

export const WIDGET_TEMPLATES: readonly WidgetTemplate[] = [
  { key: "vehicles", label: ["Vehicle", "Overview"], widget: { title: "Vehicle Overview", icon: "car", source: "profiles", types: ["vehicle"], limit: 4 } },
  { key: "fitness", label: ["Fitness", "Summary"], widget: { title: "Fitness Summary", icon: "dumbbell", source: "trackers", match: "fitness", limit: 4 } },
  { key: "pets", label: ["Pet Care", "Tracker"], widget: { title: "Pet Care Tracker", icon: "paw", source: "profiles", types: ["pet"], limit: 4 } },
  { key: "home", label: ["Home &", "Property"], widget: { title: "Home & Property", icon: "home", source: "profiles", types: ["property"], limit: 4 } },
  { key: "spending", label: ["Spending", "This Month"], widget: { title: "Spending This Month", icon: "chart", source: "expenses", limit: 5 } },
  { key: "journal", label: ["Recent", "Journal"], widget: { title: "Recent Journal", icon: "book", source: "journal", limit: 3 } },
];

/** Widgets the dashboard templates draw on beyond the Widget Ideas. */
export const EXTRA_WIDGETS = {
  accounts: { title: "Accounts & Investments", icon: "wallet", source: "profiles", types: ["account", "investment"], limit: 5 },
  bills: { title: "Upcoming Bills", icon: "wallet", source: "bills", limit: 5 },
  health: { title: "Health Trackers", icon: "heart", source: "trackers", match: "health", limit: 5 },
  goals: { title: "My Goals", icon: "target", source: "goals", limit: 4 },
  family: { title: "Family", icon: "users", source: "profiles", types: ["person"], limit: 5 },
  events: { title: "Upcoming Events", icon: "star", source: "events", limit: 4 },
} as const satisfies Record<string, Omit<ExecWidget, "id">>;

// ── "From your records": cards offered from what the person actually has ─────

export interface WidgetSuggestion {
  key: string;
  widget: Omit<ExecWidget, "id">;
  /** One line under the title: how much there is to show, in the person's own records. */
  hint: string;
}

interface SuggestionRule {
  key: string;
  widget: Omit<ExecWidget, "id">;
  noun: [string, string];
  /** The lists it reads: one that has not loaded is unknown, never empty (Rule 7). */
  needs: Array<keyof WidgetData>;
  /** Overrides "N things · headline". */
  describe?: (view: WidgetView) => string;
}

const SUGGESTION_RULES: readonly SuggestionRule[] = [
  { key: "agenda", widget: { title: "Everything Due", icon: "check", source: "agenda", days: 7, limit: 6 }, noun: ["item", "items"], needs: ["tasks", "events", "bills"],
    describe: (v) => (v.headline ? `${v.headline.value} · ${v.headline.label.toLowerCase()}` : "") },
  { key: "bills", widget: { ...EXTRA_WIDGETS.bills }, noun: ["bill", "bills"], needs: ["bills"] },
  { key: "spending", widget: { title: "Spending This Month", icon: "chart", source: "expenses", limit: 5 }, noun: ["category", "categories"], needs: ["expenses"],
    describe: (v) => (v.headline ? `${v.headline.value} ${v.headline.label.toLowerCase()}` : "") },
  { key: "accounts", widget: { ...EXTRA_WIDGETS.accounts, types: [...EXTRA_WIDGETS.accounts.types] }, noun: ["account", "accounts"], needs: ["profiles"] },
  { key: "events", widget: { ...EXTRA_WIDGETS.events }, noun: ["event", "events"], needs: ["events"] },
  { key: "vehicles", widget: { title: "Vehicle Overview", icon: "car", source: "profiles", types: ["vehicle"], limit: 4 }, noun: ["vehicle", "vehicles"], needs: ["profiles"] },
  { key: "home", widget: { title: "Home & Property", icon: "home", source: "profiles", types: ["property"], limit: 4 }, noun: ["property", "properties"], needs: ["profiles"] },
  { key: "pets", widget: { title: "Pet Care Tracker", icon: "paw", source: "profiles", types: ["pet"], limit: 4 }, noun: ["pet", "pets"], needs: ["profiles"] },
  { key: "family", widget: { ...EXTRA_WIDGETS.family, types: [...EXTRA_WIDGETS.family.types] }, noun: ["person", "people"], needs: ["profiles"] },
  { key: "goals", widget: { ...EXTRA_WIDGETS.goals }, noun: ["goal", "goals"], needs: ["goals"] },
  { key: "calories", widget: { title: "Calories Burned", icon: "flame", source: "trackers", metric: "caloriesBurned", limit: 5 }, noun: ["workout", "workouts"], needs: ["trackers"],
    describe: (v) => `${v.total} ${v.total === 1 ? "workout" : "workouts"} in the last 7 days` },
  { key: "journal", widget: { title: "Recent Journal", icon: "book", source: "journal", limit: 3 }, noun: ["entry", "entries"], needs: ["journal"] },
  { key: "notes", widget: { title: "Recent Notes", icon: "note", source: "notes", limit: 4 }, noun: ["note", "notes"], needs: ["notes"] },
];

/**
 * Cards worth offering, each only when this person has records behind it, so
 * every offer shows real rows the moment it is added. A list that has not
 * loaded (absent from `data`) offers nothing: unknown is not empty (Rule 7).
 * A card the person already has (same title) is not offered again.
 */
export function suggestExecWidgets(data: WidgetData, todayISO: string, existing: readonly ExecWidget[]): WidgetSuggestion[] {
  const out: WidgetSuggestion[] = [];
  for (const r of SUGGESTION_RULES) {
    if (r.needs.some((k) => !Array.isArray(data[k]))) continue;
    if (existing.some((w) => w.title === r.widget.title)) continue;
    const view = buildWidgetView({ ...r.widget, id: r.key, limit: 8 }, data, todayISO);
    if (view.total === 0) continue;
    const hint = r.describe?.(view)
      || [`${view.total} ${view.total === 1 ? r.noun[0] : r.noun[1]}`, view.headline?.value].filter(Boolean).join(" · ");
    out.push({ key: r.key, widget: r.widget, hint });
  }
  return out;
}

// ── A sentence → a widget, by fixed rules ────────────────────────────────────

const RULES: Array<{ re: RegExp; widget: Omit<ExecWidget, "id" | "title" | "limit"> }> = [
  { re: CALORIES_BURNED_RE, widget: { icon: "flame", source: "trackers", metric: "caloriesBurned" } },
  { re: AGENDA_RE, widget: { icon: "check", source: "agenda" } },
  { re: /\bjournal|diary|mood|how i (?:felt|feel)\b/i, widget: { icon: "book", source: "journal" } },
  { re: /\bnotes?\b|memo/i, widget: { icon: "note", source: "notes" } },
  { re: /\b(?:bills?|subscriptions?|rent|utilities|payments? due|upcoming payments?)\b/i, widget: { icon: "wallet", source: "bills" } },
  { re: /\b(?:events?|appointments?|calendar|birthdays?|meetings?|schedule)\b/i, widget: { icon: "star", source: "events" } },
  { re: /\bspend|spent|expens|purchas|bought|groceries|grocery|dining|restaurant|budget\b/i, widget: { icon: "wallet", source: "expenses" } },
  { re: /\b(?:cars?|vehicles?|trucks?|motorcycles?)\b/i, widget: { icon: "car", source: "profiles", types: ["vehicle"] } },
  { re: /\b(?:pets?|dogs?|cats?|puppy|kitten)\b/i, widget: { icon: "paw", source: "profiles", types: ["pet"] } },
  { re: /\b(?:home|house|property|properties|apartment|condo|real estate)\b/i, widget: { icon: "home", source: "profiles", types: ["property"] } },
  { re: /\b(?:family|people|kids?|children|contacts?)\b/i, widget: { icon: "users", source: "profiles", types: ["person"] } },
  { re: /\b(?:accounts?|savings|checking|investments?|portfolio|stocks?)\b/i, widget: { icon: "wallet", source: "profiles", types: ["account", "investment"] } },
  { re: /\bgoals?|targets?\b/i, widget: { icon: "target", source: "goals" } },
  { re: /\bhabits?|streaks?|routine\b/i, widget: { icon: "flame", source: "habits" } },
  { re: /\b(?:tasks?|to-?dos?|chores?|errands?)\b/i, widget: { icon: "check", source: "tasks" } },
  { re: /\b(?:fitness|workouts?|exercise|running|runs?|gym|steps|lifting|cardio)\b/i, widget: { icon: "dumbbell", source: "trackers", match: "fitness" } },
  { re: /\b(?:sleep|weight|blood pressure|heart rate|glucose|health|medication|meds?|water|hydration|calories|trackers?|track|log)\b/i, widget: { icon: "heart", source: "trackers" } },
];

/** Words that say what kind of card it is, not what to look for. */
const FILLER = /\b(?:show|me|my|a|an|the|of|for|on|in|to|and|with|all|card|widget|dashboard|track|tracking|tracker|trackers|keep|follow|following|recent|latest|last|this|month|week|overview|summary|list|entries|entry|want|would|like|please|i|see|view|about|how|much|many|what|is|are|am|spent|spend|spending|expenses?|journal|notes?|tasks?|goals?|habits?|log|logs|logged|bills?|subscriptions?|payments?|due|upcoming|events?|appointments?|calendar|coming|up|next)\b/gi;

/**
 * Read a request ("my dog's vet visits", "spending on groceries", "journal
 * entries about work") into a widget. Deterministic: the AI builder's answer
 * when no model is reachable, and the shape the model's answer is held to.
 */
export function inferWidgetFromText(text: string, id = "widget"): ExecWidget {
  const said = clip(text, 200);
  const rule = RULES.find((r) => r.re.test(said));
  const base = rule?.widget ?? { icon: "star" as WidgetIcon, source: "profiles" as WidgetSource };
  // What is left after the words that only named the source is the filter:
  // "spending on groceries" → groceries; "journal entries about work" → work.
  let match = "";
  if (base.source !== "profiles" && base.source !== "agenda" && !base.metric) {
    const rest = said.replace(FILLER, " ").replace(/[^\p{L}\p{N}\s'-]/gu, " ").replace(/\s+/g, " ").trim();
    // A tracker request keeps its subject as the filter ("sleep"); a fitness
    // one already carries its own.
    match = base.match ?? (rest.split(" ").filter((w) => w.length > 2).slice(0, 2).join(" "));
    if (base.source === "trackers" && !base.match && !match) match = "";
  }
  const title = clip(said.replace(/^(?:show me|i want(?: to see)?|track|keep track of|follow)\s+/i, "").replace(/^(?:my|the|a|an)\s+/i, ""), 40)
    .replace(/^./, (c) => c.toUpperCase()) || "My widget";
  return sanitizeWidget({ ...base, id, title, ...(match ? { match } : {}), limit: DEFAULT_LIMIT }, id)!;
}

// ── Rows ─────────────────────────────────────────────────────────────────────

export interface WidgetData {
  profiles?: any[]; trackers?: any[]; expenses?: any[]; journal?: any[];
  notes?: any[]; tasks?: any[]; goals?: any[]; habits?: any[];
  bills?: any[]; events?: any[];
}

export interface WidgetRow {
  key: string;
  title: string;
  /** Second line: what kind of thing, when, where. */
  sub?: string;
  /** Right-aligned figure: a value, an amount, a date. */
  right?: string;
  /** Where the row's record lives (app route). */
  href?: string;
  /** A share drawn as a bar under the row (0–1): a goal's progress, a
   *  category's part of the total, an activity's part of the calories. */
  bar?: number;
  /** Drawn in the warning colour (an overdue task). */
  alert?: boolean;
}

export interface WidgetView {
  /** A headline figure ("$642 this month"), when the source has one. */
  headline?: { label: string; value: string };
  rows: WidgetRow[];
  /** How many rows matched before the limit. */
  total: number;
}

const money = (n: number) => `$${Math.round(n).toLocaleString("en-US")}`;
const DAY = /^\d{4}-\d{2}-\d{2}/;
const shortDay = (iso: unknown) => {
  const s = String(iso ?? "").slice(0, 10);
  if (!DAY.test(s)) return "";
  const [y, m, d] = s.split("-").map(Number);
  return new Date(y, m - 1, d).toLocaleDateString("en-US", { month: "short", day: "numeric" });
};
const addDays = (iso: string, n: number) => {
  const [y, m, d] = iso.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + n));
  return t.toISOString().slice(0, 10);
};
const has = (hay: unknown[], needle: string) => !needle || hay.some((h) => String(h ?? "").toLowerCase().includes(needle));

/** Which lists a widget reads — so the card fetches only those. */
export function widgetNeeds(w: ExecWidget): Array<keyof WidgetData> {
  if (w.source === "profiles") return ["profiles", "tasks"];
  if (w.source === "agenda") return ["tasks", "events", "bills"];
  return [w.source as Exclude<WidgetSource, "agenda">];
}

/**
 * What the card shows. `data` holds whatever lists have loaded; a list that is
 * absent yields no rows (the card shows its loading or error state for it —
 * this function never invents an empty account, Rule 7).
 */
export function buildWidgetView(w: ExecWidget, data: WidgetData, todayISO: string): WidgetView {
  const today = String(todayISO).slice(0, 10);
  const needle = String(w.match ?? "").toLowerCase();
  let rows: WidgetRow[] = [];
  let headline: WidgetView["headline"];

  if (w.source === "profiles") {
    const types = new Set(w.types ?? []);
    const openTasks = (data.tasks || []).filter((t) => t && !isDoneTask(t));
    rows = (data.profiles || [])
      .filter((p) => p && p.type !== "self" && (types.size === 0 || types.has(String(p.type))) && has([p.name, p.type_key ?? p.typeKey], needle))
      .map((p) => {
        const value = ["vehicle", "property", "asset", "investment", "account"].includes(String(p.type)) ? resolveAssetValue(p) : 0;
        // The next thing to do for this record, if there is one — what makes a
        // "Pet Care" or "Vehicle" card more than a list of names.
        const next = openTasks
          .filter((t) => Array.isArray(t.linkedProfiles) && t.linkedProfiles.includes(p.id))
          .sort((a, b) => String(a.dueDate || "9999").localeCompare(String(b.dueDate || "9999")))[0];
        const kind = String(p.type_key ?? p.typeKey ?? p.type ?? "").replace(/_/g, " ");
        return {
          key: `profile:${p.id}`, title: String(p.name || "Untitled"),
          sub: next ? `Next: ${next.title}${next.dueDate ? ` · ${shortDay(next.dueDate)}` : ""}` : kind,
          right: value > 0 ? money(value) : undefined,
          href: routeForEntity("profile", p.id),
        };
      })
      .sort((a, b) => a.title.localeCompare(b.title));
    const total = (data.profiles || []).reduce((s, p) => (rows.some((r) => r.key === `profile:${p?.id}`) && ["vehicle", "property", "asset", "investment", "account"].includes(String(p.type)) ? s + resolveAssetValue(p) : s), 0);
    if (total > 0) headline = { label: "Total value", value: money(total) };
  } else if (w.source === "trackers" && w.metric === "caloriesBurned") {
    // Calories burned: workout trackers only, each entry's figure from the
    // one stored-entry reader. Days are the person's calendar days.
    const span = w.days ?? 7;
    const from = addDays(today, -(span - 1));
    let todayTotal = 0, spanTotal = 0;
    const workouts = (data.trackers || []).filter((t) => t && isWorkoutTracker(t) && has([t.name, t.category], needle));
    rows = workouts
      .map((t) => {
        let kcal = 0, sessions = 0, lastDay = "";
        for (const e of Array.isArray(t.entries) ? t.entries : []) {
          const day = localDayOf(e?.timestamp ?? null) ?? "";
          if (!day || day < from || day > today) continue;
          const c = caloriesForStoredEntry(t, e)?.value;
          if (!(typeof c === "number" && Number.isFinite(c) && c > 0)) continue;
          kcal += c; spanTotal += c; sessions++;
          if (day > lastDay) lastDay = day;
          if (day === today) todayTotal += c;
        }
        return { t, kcal, sessions, lastDay };
      })
      .filter((x) => x.sessions > 0)
      .sort((a, b) => b.kcal - a.kcal)
      .map(({ t, kcal, sessions, lastDay }, _i, all) => ({
        key: `tracker:${t.id}`, title: String(t.name || "Workout"),
        bar: all[0].kcal > 0 ? kcal / all[0].kcal : 0,
        sub: `${sessions} ${sessions === 1 ? "session" : "sessions"} · last ${shortDay(lastDay)}`,
        right: `${Math.round(kcal).toLocaleString("en-US")} cal`,
        href: routeForEntity("tracker", t.id),
      }));
    if (workouts.length > 0) {
      headline = { label: "Today", value: `${Math.round(todayTotal).toLocaleString("en-US")} cal${span > 1 ? ` · ${Math.round(spanTotal).toLocaleString("en-US")} in ${span} days` : ""}` };
    }
  } else if (w.source === "trackers") {
    rows = (data.trackers || [])
      .filter((t) => t && has([t.name, t.category], needle))
      .map((t) => {
        const entries = Array.isArray(t.entries) ? t.entries.slice().sort((a: any, b: any) => String(b.timestamp).localeCompare(String(a.timestamp))) : [];
        const last = entries[0];
        const vals = last?.values && typeof last.values === "object" ? last.values : {};
        const firstNum = Object.entries(vals).find(([, v]) => Number.isFinite(Number(v)) && v !== "" && v !== null);
        const unit = (t.fields || []).find((f: any) => f?.name === firstNum?.[0])?.unit || t.unit || "";
        return {
          key: `tracker:${t.id}`, title: String(t.name || "Tracker"),
          sub: last ? `Last logged ${shortDay(last.timestamp)}` : "Nothing logged yet",
          right: firstNum ? `${Number(firstNum[1]).toLocaleString("en-US")}${unit ? ` ${unit}` : ""}` : undefined,
          href: routeForEntity("tracker", t.id),
          _at: last ? String(last.timestamp) : "",
        } as WidgetRow & { _at: string };
      })
      .sort((a: any, b: any) => String(b._at).localeCompare(String(a._at)))
      .map(({ _at, ...r }: any) => r);
  } else if (w.source === "expenses") {
    const from = w.days ? addDays(today, -w.days) : `${today.slice(0, 7)}-01`;
    const inWindow = (data.expenses || []).filter((e) => e && !e.deletedAt && String(e.date).slice(0, 10) >= from && String(e.date).slice(0, 10) <= today
      && has([e.category, e.description, e.vendor], needle));
    const sum = inWindow.reduce((s, e) => s + (Number(e.amount) || 0), 0);
    headline = { label: w.days ? `Last ${w.days} days` : "This month", value: money(sum) };
    if (needle) {
      rows = inWindow.slice().sort((a, b) => String(b.date).localeCompare(String(a.date)))
        .map((e) => ({ key: `expense:${e.id}`, title: String(e.description || e.vendor || e.category || "Expense"), sub: shortDay(e.date), right: money(Number(e.amount) || 0), href: routeForEntity("expense", e.id) }));
    } else {
      const byCat = new Map<string, number>();
      for (const e of inWindow) byCat.set(String(e.category || "other"), (byCat.get(String(e.category || "other")) || 0) + (Number(e.amount) || 0));
      rows = Array.from(byCat.entries()).sort((a, b) => b[1] - a[1])
        .map(([cat, amt]) => ({ key: `cat:${cat}`, title: cat.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase()), sub: sum > 0 ? `${Math.round((amt / sum) * 100)}% of spending` : undefined, right: money(amt), ...(sum > 0 ? { bar: amt / sum } : {}), href: routeForEntity("expense") }));
    }
  } else if (w.source === "bills") {
    // Each bill at its NEXT date — the rule every bill list follows (A7).
    const within = addDays(today, w.days ?? 30);
    const upcoming = (data.bills || [])
      .filter((b) => b && isActiveObligation(b) && has([b.name, b.category], needle))
      .map((b) => ({ b, next: nextBillDate(b, today) }))
      .filter((x): x is { b: any; next: string } => !!x.next && x.next <= within)
      .sort((a, b) => a.next.localeCompare(b.next));
    headline = { label: `Next ${w.days ?? 30} days`, value: money(upcoming.reduce((s, x) => s + (Number(x.b.amount) || 0), 0)) };
    rows = upcoming.map(({ b, next }) => ({ key: `bill:${b.id}`, title: String(b.name || "Bill"), sub: `Due ${shortDay(next)}`, right: money(Number(b.amount) || 0), href: routeForEntity("profile", b.linkedLiabilityId || b.id) }));
  } else if (w.source === "events") {
    const within = addDays(today, w.days ?? 60);
    rows = (data.events || [])
      // Rows come from the calendar timeline, which also carries bills and
      // tasks: an "events" card lists events (recurring ones at their dates).
      .filter((e) => e && (!e.type || e.type === "event") && String(e.date).slice(0, 10) >= today && String(e.date).slice(0, 10) <= within && has([e.title, e.category, e.location], needle))
      .sort((a, b) => `${a.date} ${a.time || ""}`.localeCompare(`${b.date} ${b.time || ""}`))
      .map((e) => ({ key: `event:${e.id}`, title: String(e.title || "Event"), sub: [shortDay(e.date), e.time ? String(e.time).slice(0, 5) : "", e.location || ""].filter(Boolean).join(" · "), href: routeForEntity("event", e.id) }));
  } else if (w.source === "agenda") {
    // Everything due: open tasks (overdue ones first), events, and each bill
    // at its NEXT date (A7). A task with no due date is not on it (it is
    // Unscheduled, as on the Calendar).
    const within = addDays(today, w.days ?? 7);
    const items: Array<WidgetRow & { _at: string }> = [];
    for (const t of data.tasks || []) {
      if (!t) continue;
      const bucket = classifyTask(t, today);
      if (bucket !== "overdue" && bucket !== "today" && bucket !== "upcoming") continue;
      const due = String(t.dueDate).slice(0, 10);
      if (due > within || !has([t.title, t.description], needle)) continue;
      const late = bucket === "overdue";
      items.push({ key: `task:${t.id}`, title: String(t.title || "Task"), sub: late ? `Overdue · ${shortDay(due)}` : `Task · ${due === today ? "Today" : shortDay(due)}`, alert: late, href: routeForEntity("task", t.id), _at: due });
    }
    for (const e of data.events || []) {
      const day = String(e?.date ?? "").slice(0, 10);
      if (!e || (e.type && e.type !== "event") || day < today || day > within || !has([e.title, e.category, e.location], needle)) continue;
      items.push({ key: `event:${e.id}:${day}`, title: String(e.title || "Event"), sub: [day === today ? "Today" : shortDay(day), e.time ? String(e.time).slice(0, 5) : ""].filter(Boolean).join(" · "), href: routeForEntity("event", e.id), _at: `${day} ${e.time || ""}` });
    }
    for (const b of data.bills || []) {
      if (!b || !isActiveObligation(b) || !has([b.name, b.category], needle)) continue;
      const next = nextBillDate(b, today);
      if (!next || next > within) continue;
      items.push({ key: `bill:${b.id}`, title: String(b.name || "Bill"), sub: `Bill · ${next === today ? "Today" : shortDay(next)}`, right: money(Number(b.amount) || 0), href: routeForEntity("profile", b.linkedLiabilityId || b.id), _at: next });
    }
    rows = items.sort((a, b) => a._at.localeCompare(b._at)).map(({ _at, ...r }) => r);
    const late = rows.filter((r) => r.alert).length;
    headline = { label: `Next ${w.days ?? 7} days`, value: `${rows.length} ${rows.length === 1 ? "item" : "items"}${late ? ` · ${late} overdue` : ""}` };
  } else if (w.source === "journal") {
    const from = w.days ? addDays(today, -w.days) : "";
    rows = (data.journal || [])
      .filter((j) => j && (!from || String(j.date).slice(0, 10) >= from) && has([j.title, j.content, ...(Array.isArray(j.tags) ? j.tags : [])], needle))
      .sort((a, b) => String(b.updatedAt || b.createdAt || b.date).localeCompare(String(a.updatedAt || a.createdAt || a.date)))
      .map((j) => ({ key: `journal:${j.id}`, title: clip(j.title || j.content, 60) || "Journal entry", sub: [shortDay(j.date), j.mood ? String(j.mood).replace(/_/g, " ") : ""].filter(Boolean).join(" · "), href: routeForEntity("journal", j.id) }));
  } else if (w.source === "notes") {
    const from = w.days ? addDays(today, -w.days) : "";
    rows = (data.notes || [])
      .filter((n) => n && (!from || String(n.updatedAt || n.createdAt || "").slice(0, 10) >= from) && has([n.title, n.content], needle))
      .sort((a, b) => String(b.updatedAt || b.createdAt).localeCompare(String(a.updatedAt || a.createdAt)))
      .map((n) => ({ key: `note:${n.id}`, title: clip(n.title || n.content, 60) || "Note", sub: shortDay(n.updatedAt || n.createdAt), href: routeForEntity("note", n.id) }));
  } else if (w.source === "tasks") {
    rows = (data.tasks || [])
      .filter((t) => t && !isDoneTask(t) && has([t.title, t.description, ...(Array.isArray(t.tags) ? t.tags : [])], needle))
      .sort((a, b) => String(a.dueDate || "9999").localeCompare(String(b.dueDate || "9999")))
      .map((t) => ({ key: `task:${t.id}`, title: String(t.title || "Task"), sub: t.dueDate ? `Due ${shortDay(t.dueDate)}` : "No due date", href: routeForEntity("task", t.id) }));
  } else if (w.source === "goals") {
    rows = (data.goals || [])
      .filter((g) => g && g.status !== "abandoned" && g.status !== "completed" && has([g.title, g.category, g.type], needle))
      .map((g) => {
        const target = Number(g.target), current = Number(g.current);
        const pct = Number.isFinite(target) && target !== 0 && Number.isFinite(current) ? Math.max(0, Math.min(100, Math.round((current / target) * 100))) : null;
        return { key: `goal:${g.id}`, title: String(g.title || "Goal"), sub: g.deadline ? `By ${shortDay(g.deadline)}` : undefined, right: pct != null ? `${pct}%` : undefined, ...(pct != null ? { bar: pct / 100 } : {}), href: routeForEntity("goal", g.id) };
      });
  } else if (w.source === "habits") {
    rows = (data.habits || [])
      .filter((h) => h && has([h.name], needle))
      .map((h) => {
        const doneToday = (Array.isArray(h.checkins) ? h.checkins : []).some((c: any) => String(c?.date).slice(0, 10) === today);
        return { key: `habit:${h.id}`, title: String(h.name || "Habit"), sub: doneToday ? "Done today" : "Not done today", href: routeForEntity("habit", h.id) };
      });
  }

  return { headline, rows: rows.slice(0, w.limit), total: rows.length };
}

/** One plain sentence saying what a widget shows — the dialog's description line. */
export function describeWidget(w: ExecWidget): string {
  const about = w.match ? ` matching “${w.match}”` : "";
  const n = `up to ${w.limit}`;
  switch (w.source) {
    case "profiles": {
      const kinds = (w.types && w.types.length ? w.types : ["record"]).map((t) => `${t.replace(/_/g, " ")}s`).join(" and ");
      return `Your ${kinds}${about}, with value and the next task for each (${n}).`;
    }
    case "trackers": return w.metric === "caloriesBurned"
      ? `Calories burned in your workouts${about}: today, and each activity over the last ${w.days ?? 7} days (${n}). Food and nutrition trackers are not counted.`
      : `Trackers${about} with their latest reading (${n}).`;
    case "bills": return `Bills and subscriptions${about} due in the next ${w.days ?? 30} days, each at its next date, with the total.`;
    case "events": return `Upcoming events${about} in the next ${w.days ?? 60} days (${n}).`;
    case "expenses": return w.match
      ? `What you spent${about} ${w.days ? `in the last ${w.days} days` : "this month"}, with the total.`
      : `Spending by category ${w.days ? `over the last ${w.days} days` : "this month"}, with the total.`;
    case "agenda": return `Everything due in the next ${w.days ?? 7} days${about} — open tasks (overdue first), events and bills — by date (${n}).`;
    case "journal": return `Your latest journal entries${about}${w.days ? ` from the last ${w.days} days` : ""} (${n}).`;
    case "notes": return `Your latest notes${about}${w.days ? ` from the last ${w.days} days` : ""} (${n}).`;
    case "tasks": return `Open tasks${about}, soonest first (${n}).`;
    case "goals": return `Active goals${about} and how far along each is (${n}).`;
    case "habits": return `Habits${about} and whether each is done today (${n}).`;
  }
}
