// shared/ai-modes.ts — AI Modes the person builds for themselves.
//
// Owner request 2026-11-27: "expand AI Modes into a personalized AI workspace,
// where users aren't limited to the modes we develop. They can describe what
// they want their AI to do, and the AI builds a customized mode with its own
// interface, tabs, instructions, tools and access to relevant personal data …
// The AI should generate validated configuration schemas using approved
// interactive components rather than executing unrestricted generated code."
//
// A mode is a DESCRIPTION, never code and never data:
//   - who the AI is (name, icon, color, personality, instructions);
//   - what it may read (`access`: a fixed list of sources, enforced on the
//     server where the prompt is built — the client's copy is never trusted);
//   - its tabs, each one of four approved kinds:
//       overview  — what the mode is for, suggested conversations, cards;
//       widgets   — cards over the person's own records (shared/exec-widgets:
//                   the same lists every screen reads; nothing is copied);
//       insights  — an analysis asked for on a tap (it writes nothing);
//       chat      — the conversation (exactly one per mode).
// Every mode, whether the model proposed it, a template made it, the fixed
// rules inferred it or a file was imported, passes `sanitizeAiMode` before it
// is shown or stored. A figure the AI does not know is not a field here.
//
// Journal text is private by default (WA2): no builder ever turns `journal`
// on. A mode that would use it says so (`suggestJournal`) and the person
// switches it on themselves.
//
// Pure and deterministic. Pinned by tests/ai-modes.test.ts.

import { inferWidgetFromText, sanitizeWidget, newWidgetId, type ExecWidget } from "./exec-widgets";
import { groundWellnessWidget, sanitizeWellnessWidget, type WellnessWidget } from "./wellness-widgets";
import { isWellnessRange, type WellnessRange } from "./wellness-period";

// ── The approved parts ───────────────────────────────────────────────────────

export const AI_MODES_PREF = "ai_modes";

export const MODE_SOURCES = ["profile", "tasks", "calendar", "finance", "health", "goals", "assets", "documents", "notes", "journal"] as const;
export type ModeSource = (typeof MODE_SOURCES)[number];

export const MODE_SOURCE_LABELS: Record<ModeSource, { label: string; detail: string }> = {
  profile: { label: "Your profile", detail: "Your name and the details on your own profile. Never passwords, ID or card numbers." },
  tasks: { label: "Tasks", detail: "Open tasks with their due dates, and what you finished lately." },
  calendar: { label: "Calendar", detail: "Events from the last two weeks and the next two months." },
  finance: { label: "Money", detail: "Spending from the last 90 days and your bills and subscriptions." },
  health: { label: "Health & trackers", detail: "Your own tracker readings by day, as numbers (no tracker notes)." },
  goals: { label: "Goals & habits", detail: "Your goals with their progress, and your habits." },
  assets: { label: "Assets & debts", detail: "What you own and owe, by name, type and value." },
  documents: { label: "Saved documents", detail: "The names and kinds of your documents." },
  notes: { label: "Notes", detail: "Your notes, newest first." },
  journal: { label: "Journal", detail: "Your own journal entries. Off unless you turn it on here." },
};

export const MODE_TAB_KINDS = ["overview", "widgets", "charts", "log", "insights", "chat"] as const;
export type ModeTabKind = (typeof MODE_TAB_KINDS)[number];
export const MODE_TAB_KIND_LABELS: Record<ModeTabKind, string> = {
  overview: "Overview — what it's for, suggested conversations, cards",
  widgets: "Cards — lists drawn from your records",
  charts: "Graphs — your trackers and health readings over time",
  log: "Log — a form that saves to a tracker",
  insights: "Analysis — the AI looks at your data when you tap",
  chat: "Chat — talk to this mode",
};

export const MODE_ICONS = [
  "sparkles", "heart", "dumbbell", "apple", "wallet", "briefcase", "car", "graduation", "plane", "search",
  "brain", "target", "book", "home", "paw", "leaf", "moon", "chart", "calendar", "compass",
  "flame", "trophy", "zap", "star", "sun", "music", "palette", "camera", "code", "pen",
  "lightbulb", "rocket", "shield", "smile", "users", "baby", "stethoscope", "pill", "bike", "mountain",
  "utensils", "coffee", "cart", "piggy", "trending", "clock", "check", "globe", "gamepad", "hammer",
  "flower", "tree", "bed", "droplet", "activity", "scale", "mic", "film", "gift", "sprout",
] as const;
export type ModeIcon = (typeof MODE_ICONS)[number];

/** Color name → HSL triplet (the app's `hsl(var)` form). */
export const MODE_COLORS = {
  violet: "262 83% 66%",
  blue: "217 91% 60%",
  cyan: "189 94% 50%",
  teal: "172 66% 45%",
  green: "142 70% 45%",
  amber: "38 92% 55%",
  orange: "24 95% 58%",
  rose: "350 89% 62%",
  pink: "322 81% 65%",
  slate: "215 20% 60%",
  indigo: "239 84% 67%",
  purple: "280 80% 65%",
  fuchsia: "292 84% 61%",
  red: "0 84% 60%",
  lime: "84 75% 48%",
  sky: "199 89% 55%",
  gold: "45 93% 52%",
} as const;
export type ModeColor = keyof typeof MODE_COLORS;
export const MODE_COLOR_NAMES = Object.keys(MODE_COLORS) as ModeColor[];

// ── How a mode looks (owner, 2026-11-29: "more pop out and more visually
// appealing and more customization") ─────────────────────────────────────────
//
// A look is a DESCRIPTION too (AM1): a background scene from a fixed set, drawn
// by the app in the mode's two colors; how much it moves; whether its icon
// glows. No picture, URL or markup is ever stored — whatever chose the look (the
// model, a template, the person, a shared file), an unknown part is dropped
// and the default for the mode's color stands in.

export const MODE_SCENES = ["aurora", "sunset", "starfield", "grid", "mist", "peaks", "waves", "orbs", "dawn", "ember", "prism", "plain"] as const;
export type ModeScene = (typeof MODE_SCENES)[number];
export const MODE_SCENE_LABELS: Record<ModeScene, { label: string; mood: string }> = {
  aurora: { label: "Aurora", mood: "soft drifting light; general, friendly" },
  sunset: { label: "Sunset", mood: "calm water at dusk; reflection, wellbeing" },
  starfield: { label: "Starfield", mood: "night sky; big-picture thinking, learning" },
  grid: { label: "Neon grid", mood: "futuristic, technical, focused" },
  mist: { label: "Forest mist", mood: "nature, patience, slow growth" },
  peaks: { label: "Peaks", mood: "mountains; goals, discipline, fitness" },
  waves: { label: "Waves", mood: "flow; money moving, travel, calm energy" },
  orbs: { label: "Orbs", mood: "playful floating light; creative, food, family" },
  dawn: { label: "Dawn", mood: "rising sun; fresh start, habits, mornings" },
  ember: { label: "Ember", mood: "heat and sparks; intensity, strict coaching" },
  prism: { label: "Prism", mood: "sharp facets; business, analysis, research" },
  plain: { label: "Plain", mood: "just the gradient; minimal" },
};
export const MODE_MOTIONS = ["calm", "lively", "still"] as const;
export type ModeMotion = (typeof MODE_MOTIONS)[number];
export const MODE_MOTION_LABELS: Record<ModeMotion, string> = { calm: "Calm", lively: "Lively", still: "Still" };

export interface ModeTheme {
  /** The background drawn behind the mode's header. */
  scene: ModeScene;
  /** The second color of its gradient (the first is the mode's `color`). */
  accent2: ModeColor;
  motion: ModeMotion;
  /** A glowing ring around its icon. */
  glow: boolean;
}

/** The color that sits well beside each color in a gradient. */
const COLOR_PAIR: Record<ModeColor, ModeColor> = {
  violet: "blue", blue: "cyan", cyan: "violet", teal: "sky", green: "teal", amber: "orange", orange: "rose", rose: "purple", pink: "violet",
  slate: "blue", indigo: "fuchsia", purple: "pink", fuchsia: "indigo", red: "orange", lime: "teal", sky: "indigo", gold: "orange",
};
export const isModeColor = (v: unknown): v is ModeColor => typeof v === "string" && Object.prototype.hasOwnProperty.call(MODE_COLORS, v);
export const defaultModeTheme = (color: ModeColor): ModeTheme => ({ scene: "aurora", accent2: COLOR_PAIR[color] ?? "blue", motion: "calm", glow: true });

/** A stored or proposed look → a valid one. Each unknown part falls back to the default for the mode's color. */
export function sanitizeModeTheme(raw: unknown, color: ModeColor): ModeTheme {
  const base = defaultModeTheme(color);
  if (!raw || typeof raw !== "object") return base;
  const r = raw as Record<string, unknown>;
  return {
    scene: (MODE_SCENES as readonly string[]).includes(String(r.scene)) ? (r.scene as ModeScene) : base.scene,
    accent2: isModeColor(r.accent2) ? r.accent2 : base.accent2,
    motion: (MODE_MOTIONS as readonly string[]).includes(String(r.motion)) ? (r.motion as ModeMotion) : base.motion,
    glow: typeof r.glow === "boolean" ? r.glow : base.glow,
  };
}

/**
 * What plain words say about a look ("more futuristic", "calmer, like a
 * sunset", "make it green", "no animation") → the parts they name, by fixed
 * rules. Empty when the words say nothing about how it looks.
 */
export function lookFromWords(text: string): Partial<ModeTheme> & { color?: ModeColor } {
  const said = String(text || "").toLowerCase();
  const out: Partial<ModeTheme> & { color?: ModeColor } = {};
  const scenes: Array<[RegExp, ModeScene, ModeColor?, ModeColor?]> = [
    [/\b(futuristic|sci-?fi|cyber|neon|tech|digital|matrix|synth)/, "grid", "cyan", "violet"],
    [/\b(sunset|dusk|zen|serene|peaceful|tranquil|calm(?:er|ing)?|relax)/, "sunset"],
    [/\b(space|stars?|starry|cosmic|galaxy|night sky|universe)/, "starfield"],
    [/\b(forest|nature|natural|woods|mist|fog|earthy)/, "mist", "green", "teal"],
    [/\b(mountains?|peaks?|summit|alpine)/, "peaks"],
    [/\b(ocean|sea|water|waves?|beach|flow(?:ing)?)/, "waves", "sky", "teal"],
    [/\b(fire|fiery|ember|flames?|intense|fierce|aggressive)/, "ember", "orange", "red"],
    [/\b(sunrise|dawn|morning|fresh|bright(?:er)?)/, "dawn"],
    [/\b(playful|fun|bubbl|bokeh|dreamy|whimsical)/, "orbs"],
    [/\b(crystal|prism|geometric|sharp|professional|corporate|sleek)/, "prism"],
    [/\b(minimal|minimalist|plain|simple|clean|no background)/, "plain"],
    [/\b(aurora|northern lights)/, "aurora"],
  ];
  for (const [re, scene, c1, c2] of scenes) {
    if (!re.test(said)) continue;
    out.scene = scene;
    if (c1) out.color = c1;
    if (c2) out.accent2 = c2;
    break;
  }
  // A color the words name wins over the one a scene suggests.
  const named = MODE_COLOR_NAMES.filter((c) => new RegExp(`\\b${c}\\b`).test(said));
  if (named[0]) { out.color = named[0]; out.accent2 = named[1] ?? COLOR_PAIR[named[0]]; }
  if (/\b(no|without|stop|less|turn off)\s+(the\s+)?(animation|motion|movement|moving)|\b(still|static)\b/.test(said)) out.motion = "still";
  else if (/\b(more|extra)\s+(animation|motion|movement)|\b(lively|animated|energetic|dynamic)\b/.test(said)) out.motion = "lively";
  if (/\b(no|without|remove|turn off)\s+(the\s+)?glow/.test(said)) out.glow = false;
  else if (/\bglow(?:ing|y)?\b/.test(said)) out.glow = true;
  return out;
}

export const MAX_MODES = 40;
/** How many modes sit in the main AI row; the rest are under More (owner, 2026-11-29: "five user-selected modes"). */
export const MAX_PINNED_MODES = 5;
export const MAX_GREETING = 240;
export const MAX_MODE_TABS = 8;
export const DEFAULT_MODE_TABS = 5;
export const MAX_TAB_WIDGETS = 6;
export const MAX_MODE_PROMPTS = 6;
export const MAX_INSTRUCTIONS = 2000;
export const MAX_TAB_GRAPHS = 4;
export const MAX_LOG_FIELDS = 6;
export const MAX_MODE_REMINDERS = 4;
export const MAX_MODE_CHECKINS = 2;

/** A tracker a Log tab writes to. Created only when the person taps "Create" (Rule 11: one per name). */
export interface ModeTrackerSpec {
  name: string;
  unit?: string;
  fields: Array<{ key: string; label: string; type: "number" | "text"; unit?: string }>;
}

export const REMINDER_FREQS = ["daily", "weekly", "monthly"] as const;
export type ReminderFreq = (typeof REMINDER_FREQS)[number];
/**
 * A reminder the mode offers. Turned on, it is a real recurring TASK (the
 * app's reminders and notifications already handle those), tagged
 * `reminderTaskTag(mode, reminder)`; whether it is on is read from the task
 * list, never stored (Rule 5).
 */
export interface ModeReminder { id: string; title: string; freq: ReminderFreq; time?: string }

/**
 * A check-in the mode runs on its own: one of its Analysis tabs, asked on a
 * schedule by the server's cron (server/ai-modes.ts `runModeCheckins`). The
 * answer is kept in the mode's digest row and announced as a notification. It
 * writes no record the person owns.
 */
export interface ModeCheckin { id: string; tabId: string; freq: "daily" | "weekly"; enabled: boolean }

export const reminderTaskTag = (modeId: string, reminderId: string) => `ai-mode:${modeId}:${reminderId}`;
export const modeDigestKey = (modeId: string) => `ai_mode_digest:${modeId}`;

export interface ModeTab {
  id: string;
  title: string;
  kind: ModeTabKind;
  /** overview / widgets: cards over the person's records. */
  widgets?: ExecWidget[];
  /** insights: what to look at when asked ("Compare sleep with workout performance"). */
  focus?: string;
  /** charts: graphs over the person's trackers and readings (shared/wellness-widgets — one system). */
  graphs?: WellnessWidget[];
  /** charts: the time range shown. */
  range?: WellnessRange;
  /** log: the tracker its form writes to. */
  tracker?: ModeTrackerSpec;
}

export interface AiMode {
  id: string;
  name: string;
  icon: ModeIcon;
  color: ModeColor;
  /** Its background scene, second color, motion and glow. */
  theme: ModeTheme;
  /** One line under the name. */
  tagline: string;
  /** The first thing it says when its conversation opens, in its own voice. */
  greeting: string;
  /** How it talks ("warm and direct"). */
  personality: string;
  /** What it does and how — the system prompt's own part. */
  instructions: string;
  access: ModeSource[];
  /** Keep the conversation and what was learned between sittings (shared/ai-memory). */
  remember: boolean;
  tabs: ModeTab[];
  /** Suggested conversations. */
  prompts: string[];
  reminders: ModeReminder[];
  checkins: ModeCheckin[];
  /** Shown in the AI Modes row on the Chat page. */
  pinned: boolean;
  /** The template it started from, if any. */
  template?: string;
  createdAt: string;
  updatedAt: string;
}

/** What a builder returns before the person saves it. */
export interface ModeProposal {
  mode: AiMode;
  /** The mode would use the journal; the person decides (WA2). */
  suggestJournal: boolean;
  /** Who wrote it: the model, the fixed rules (no model, or no usable answer), or someone's published mode. */
  by: "ai" | "rules" | "library";
}

// ── Cleaning ─────────────────────────────────────────────────────────────────

const clip = (s: unknown, n: number) => (typeof s === "string" ? s.replace(/\s+/g, " ").trim().slice(0, n) : "");
/** Multi-line text: line breaks kept, runs of blank lines folded. */
const clipText = (s: unknown, n: number) => (typeof s === "string" ? s.replace(/\r\n?/g, "\n").replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim().slice(0, n) : "");
const slug = (s: string, n = 32) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, n);
const isIso = (v: unknown): v is string => typeof v === "string" && Number.isFinite(Date.parse(v));
export const isModeId = (v: unknown): v is string => typeof v === "string" && /^[a-z0-9][a-z0-9-]{0,39}$/.test(v);

export function isModeSource(v: unknown): v is ModeSource { return (MODE_SOURCES as readonly string[]).includes(v as string); }

function sanitizeTab(raw: unknown, taken: Set<string>): ModeTab | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const kind = String(r.kind ?? "") as ModeTabKind;
  if (!(MODE_TAB_KINDS as readonly string[]).includes(kind)) return null;
  const title = clip(r.title, 24);
  if (title.length < 2) return null;
  let id = slug(clip(r.id, 32)) || slug(title) || kind;
  for (let n = 2; taken.has(id); n++) id = `${slug(clip(r.id, 28)) || slug(title, 28) || kind}-${n}`;
  taken.add(id);
  const tab: ModeTab = { id, title, kind };
  if (kind === "overview" || kind === "widgets") {
    const widgets: ExecWidget[] = [];
    for (const w of Array.isArray(r.widgets) ? r.widgets : []) {
      const clean = sanitizeWidget(w, newWidgetId(widgets, clip((w as any)?.title, 24) || "card"));
      if (!clean) continue;
      if (widgets.some((x) => x.id === clean.id)) clean.id = newWidgetId(widgets, clean.id);
      widgets.push(clean);
      if (widgets.length >= MAX_TAB_WIDGETS) break;
    }
    tab.widgets = widgets;
  }
  if (kind === "charts") {
    const graphs: WellnessWidget[] = [];
    for (const g of Array.isArray(r.graphs) ? r.graphs : []) {
      const clean = sanitizeWellnessWidget({ display: "line", ...(g as object) }, `g${graphs.length + 1}`);
      if (!clean || graphs.some((x) => x.id === clean.id)) continue;
      graphs.push(clean);
      if (graphs.length >= MAX_TAB_GRAPHS) break;
    }
    tab.graphs = graphs;
    tab.range = isWellnessRange(r.range) ? r.range : "30d";
  }
  if (kind === "log") {
    const tracker = sanitizeTrackerSpec(r.tracker, title);
    if (!tracker) return null;
    tab.tracker = tracker;
  }
  if (kind === "insights") {
    const focus = clip(r.focus, 300);
    tab.focus = focus || `Look at my records for ${title.toLowerCase()} and tell me what stands out.`;
  }
  return tab;
}

function sanitizeTrackerSpec(raw: unknown, fallbackName: string): ModeTrackerSpec | null {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const name = clip(r.name, 40) || clip(fallbackName, 40);
  if (name.length < 2) return null;
  const fields: ModeTrackerSpec["fields"] = [];
  for (const f of Array.isArray(r.fields) ? r.fields : []) {
    const label = clip((f as any)?.label ?? (f as any)?.key, 30);
    const key = slug(clip((f as any)?.key, 30) || label, 30).replace(/-/g, "_");
    if (!label || !key || fields.some((x) => x.key === key)) continue;
    const unit = clip((f as any)?.unit, 12);
    fields.push({ key, label, type: (f as any)?.type === "text" ? "text" : "number", ...(unit ? { unit } : {}) });
    if (fields.length >= MAX_LOG_FIELDS) break;
  }
  if (fields.length === 0) fields.push({ key: "value", label: "Value", type: "number" });
  const unit = clip(r.unit, 12);
  return { name, ...(unit ? { unit } : {}), fields };
}

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
function sanitizeReminders(raw: unknown): ModeReminder[] {
  const out: ModeReminder[] = [];
  for (const r of Array.isArray(raw) ? raw : []) {
    const title = clip((r as any)?.title, 80);
    if (title.length < 3) continue;
    const freq = (REMINDER_FREQS as readonly string[]).includes((r as any)?.freq) ? (r as any).freq as ReminderFreq : "weekly";
    let id = slug(clip((r as any)?.id, 30) || title, 30) || "reminder";
    for (let n = 2; out.some((x) => x.id === id); n++) id = `${slug(title, 26) || "reminder"}-${n}`;
    const time = typeof (r as any)?.time === "string" && TIME_RE.test((r as any).time) ? (r as any).time : undefined;
    out.push({ id, title, freq, ...(time ? { time } : {}) });
    if (out.length >= MAX_MODE_REMINDERS) break;
  }
  return out;
}

function sanitizeCheckins(raw: unknown, tabs: ModeTab[]): ModeCheckin[] {
  const out: ModeCheckin[] = [];
  for (const c of Array.isArray(raw) ? raw : []) {
    const tab = tabs.find((t) => t.kind === "insights" && t.id === (c as any)?.tabId);
    if (!tab || out.some((x) => x.tabId === tab.id)) continue;
    out.push({ id: `checkin-${tab.id}`, tabId: tab.id, freq: (c as any)?.freq === "daily" ? "daily" : "weekly", enabled: (c as any)?.enabled !== false });
    if (out.length >= MAX_MODE_CHECKINS) break;
  }
  return out;
}

/**
 * A mode as stored, proposed by a model, inferred or imported → a valid mode,
 * or null. Anything outside the approved parts is dropped, never coerced into
 * something plausible. There is always exactly one Chat tab.
 */
export function sanitizeAiMode(raw: unknown, opts: { id?: string; now?: Date; keepJournal?: boolean } = {}): AiMode | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const name = clip(r.name, 40);
  if (name.length < 2) return null;
  const id = opts.id ?? (isModeId(r.id) ? r.id : "");
  if (!isModeId(id)) return null;
  const nowIso = (opts.now ?? new Date()).toISOString();
  const icon = (MODE_ICONS as readonly string[]).includes(String(r.icon)) ? (r.icon as ModeIcon) : "sparkles";
  const color = (MODE_COLOR_NAMES as string[]).includes(String(r.color)) ? (r.color as ModeColor) : "violet";
  const access = Array.from(new Set((Array.isArray(r.access) ? r.access : []).filter(isModeSource)))
    .filter((s) => s !== "journal" || opts.keepJournal !== false)
    .sort((a, b) => MODE_SOURCES.indexOf(a) - MODE_SOURCES.indexOf(b));

  const taken = new Set<string>();
  const tabs: ModeTab[] = [];
  let chat: ModeTab | null = null;
  for (const t of Array.isArray(r.tabs) ? r.tabs : []) {
    const clean = sanitizeTab(t, taken);
    if (!clean) continue;
    if (clean.kind === "chat") { if (!chat) chat = clean; continue; }
    if (tabs.length < MAX_MODE_TABS - 1) tabs.push(clean);
  }
  if (!chat) { const cid = taken.has("chat") ? "chat-2" : "chat"; taken.add(cid); chat = { id: cid, title: "Chat", kind: "chat" }; }
  tabs.push(chat);

  const prompts = Array.from(new Set((Array.isArray(r.prompts) ? r.prompts : []).map((p) => clip(p, 140)).filter((p) => p.length >= 4))).slice(0, MAX_MODE_PROMPTS);
  const template = clip(r.template, 40);
  return {
    id, name, icon, color,
    theme: sanitizeModeTheme(r.theme, color),
    tagline: clip(r.tagline, 120),
    greeting: clip(r.greeting, MAX_GREETING),
    personality: clip(r.personality, 200),
    instructions: clipText(r.instructions, MAX_INSTRUCTIONS),
    access,
    remember: r.remember !== false,
    tabs,
    prompts,
    reminders: sanitizeReminders(r.reminders),
    checkins: sanitizeCheckins(r.checkins, tabs),
    pinned: r.pinned === true,
    ...(template ? { template } : {}),
    createdAt: isIso(r.createdAt) ? r.createdAt : nowIso,
    updatedAt: isIso(r.updatedAt) ? r.updatedAt : nowIso,
  };
}

/** The mode a spoken name points at ("my fitness coach" → Fitness Coach), or null. */
export function matchModeByName<T extends Pick<AiMode, "id" | "name">>(modes: readonly T[], said: string): T | null {
  const norm = (x: string) => x.toLowerCase().replace(/\b(my|the|mode|ai|app|workspace)\b/g, " ").replace(/[^a-z0-9]+/g, " ").trim();
  const want = norm(said);
  if (!want) return null;
  return modes.find((m) => norm(m.name) === want)
    ?? modes.find((m) => norm(m.name).includes(want) || want.includes(norm(m.name)))
    ?? modes.find((m) => want.split(" ").filter((w) => w.length > 2).every((w) => norm(m.name).includes(w)))
    ?? null;
}

/** A fresh id for a new mode, from its name, unique among `existing`. */
export function newModeId(existing: ReadonlyArray<Pick<AiMode, "id">>, name: string): string {
  const base = slug(name, 28) || "mode";
  let id = base;
  for (let n = 2; existing.some((m) => m.id === id); n++) id = `${base}-${n}`;
  return id;
}

// ── The stored row ───────────────────────────────────────────────────────────

/** The `ai_modes` preferences row → its modes (an unreadable row is no modes). */
export function parseAiModes(raw: unknown): AiMode[] {
  let v: unknown = raw;
  if (typeof raw === "string") { try { v = JSON.parse(raw); } catch { return []; } }
  const list = Array.isArray(v) ? v : (v && typeof v === "object" && Array.isArray((v as any).modes) ? (v as any).modes : []);
  const out: AiMode[] = [];
  for (const m of list) {
    // A stored mode keeps the journal switch the person set.
    const clean = sanitizeAiMode(m, { keepJournal: true });
    if (clean && !out.some((x) => x.id === clean.id)) out.push(clean);
    if (out.length >= MAX_MODES) break;
  }
  return out;
}
export const serializeAiModes = (modes: readonly AiMode[]): string => JSON.stringify({ version: 1, modes });

// ── Changing the list (each applied on the server to the STORED row, Rule 6) ─

export function reorderModes(modes: readonly AiMode[], ids: readonly string[]): AiMode[] {
  const byId = new Map(modes.map((m) => [m.id, m]));
  const out: AiMode[] = [];
  for (const id of ids) { const m = byId.get(id); if (m && !out.includes(m)) out.push(m); }
  for (const m of modes) if (!out.includes(m)) out.push(m);
  return out;
}

export function duplicateMode(modes: readonly AiMode[], id: string, now: Date): AiMode | null {
  const src = modes.find((m) => m.id === id);
  if (!src) return null;
  const name = clip(`${src.name} (copy)`, 40);
  const iso = now.toISOString();
  return sanitizeAiMode({ ...src, name, pinned: false, createdAt: iso, updatedAt: iso }, { id: newModeId(modes, name), now, keepJournal: true });
}

/** Fields a PATCH may change. `id`, `createdAt` never change. */
export const MODE_PATCH_KEYS = ["name", "icon", "color", "theme", "tagline", "greeting", "personality", "instructions", "access", "remember", "tabs", "prompts", "reminders", "checkins", "pinned"] as const;

export function applyModePatch(mode: AiMode, patch: unknown, now: Date): AiMode | null {
  if (!patch || typeof patch !== "object") return null;
  const p = patch as Record<string, unknown>;
  const next: Record<string, unknown> = { ...mode };
  for (const k of MODE_PATCH_KEYS) if (k in p) next[k] = p[k];
  next.updatedAt = now.toISOString();
  return sanitizeAiMode(next, { id: mode.id, now, keepJournal: true });
}

// ── Templates (sharing a mode shares no private data) ───────────────────────

export const MODE_TEMPLATE_FORMAT = "portol-ai-mode";

/** What a shared template carries: the description only — no ids, dates, conversation or memories. */
export function exportModeTemplate(mode: AiMode): Record<string, unknown> {
  const { id: _id, createdAt: _c, updatedAt: _u, pinned: _p, ...rest } = mode;
  return { format: MODE_TEMPLATE_FORMAT, version: 1, mode: { ...rest, access: rest.access.filter((s) => s !== "journal") } };
}

/** A shared template file → a proposal to review (journal never on). */
export function importModeTemplate(raw: unknown, existing: readonly AiMode[], now: Date): AiMode | null {
  let v: unknown = raw;
  if (typeof raw === "string") { try { v = JSON.parse(raw); } catch { return null; } }
  if (!v || typeof v !== "object") return null;
  const body = (v as any).format === MODE_TEMPLATE_FORMAT ? (v as any).mode : v;
  const name = clip((body as any)?.name, 40);
  if (name.length < 2) return null;
  return sanitizeAiMode({ ...body, pinned: false, createdAt: undefined, updatedAt: undefined }, { id: newModeId(existing, name), now, keepJournal: false });
}

// ── Built-in templates, and a sentence → a mode by fixed rules ──────────────

type W = Omit<ExecWidget, "id">;
const w = (title: string, source: ExecWidget["source"], extra: Partial<W> = {}): W => ({ title, source, icon: extra.icon ?? "star", limit: 4, ...extra } as W);
const T = (title: string, kind: ModeTabKind, extra: { widgets?: W[]; focus?: string; graphs?: Array<Omit<WellnessWidget, "id">>; range?: WellnessRange; tracker?: ModeTrackerSpec } = {}) => ({ title, kind, ...extra });

export interface ModeTemplate {
  key: string;
  /** Words that point at this template. */
  re: RegExp;
  suggestJournal?: boolean;
  mode: Omit<AiMode, "id" | "pinned" | "createdAt" | "updatedAt" | "remember" | "template" | "tabs" | "reminders" | "checkins" | "theme" | "greeting"> & {
    theme?: ModeTheme;
    greeting?: string;
    tabs: Array<{ title: string; kind: ModeTabKind; widgets?: W[]; focus?: string; graphs?: Array<Omit<WellnessWidget, "id">>; range?: WellnessRange; tracker?: ModeTrackerSpec }>;
    reminders?: Array<Omit<ModeReminder, "id">>;
    checkins?: Array<Omit<ModeCheckin, "id" | "enabled">>;
  };
}

export const MODE_TEMPLATES: readonly ModeTemplate[] = [
  {
    key: "life-coach", re: /\b(life coach|coach me|motivat|personal growth|self[- ]improve|purpose|accountab)/i, suggestJournal: true,
    mode: {
      name: "Life Coach", icon: "compass", color: "violet", tagline: "Patterns, goals and growth — at your pace",
      personality: "Warm, direct and encouraging; asks one good question at a time",
      instructions: "Help me understand my habits, motivation and energy, set goals that fit my life, and take one small step at a time. Notice patterns in what I do and point them out kindly. You are a coach, not a therapist: you don't diagnose or treat anything.",
      access: ["profile", "tasks", "calendar", "goals", "health"],
      tabs: [
        T("Overview", "overview", { widgets: [w("My Goals", "goals", { icon: "target" }), w("Habits", "habits", { icon: "flame" })] }),
        T("Patterns", "insights", { focus: "What patterns do you see in my habits, energy and activity? What tends to come before a good week and a hard one?" }),
        T("Goals", "widgets", { widgets: [w("Goals", "goals", { icon: "target", limit: 6 }), w("Open tasks", "tasks", { icon: "check" })] }),
        T("Growth", "insights", { focus: "Where have I made progress lately, what keeps getting in the way, and what is one small next step?" }),
        T("Chat", "chat"),
      ],
      prompts: ["Why do I keep repeating the same habits?", "Help me set one goal for this month", "What should I focus on this week?"],
      reminders: [{ title: "Weekly reflection with my coach", freq: "weekly", time: "18:00" }],
      checkins: [{ tabId: "patterns", freq: "weekly" }],
    },
  },
  {
    key: "reflection", re: /\b(reflect|emotion|feelings?|understand myself|mood|self[- ]awareness|mental)/i, suggestJournal: true,
    mode: {
      name: "Personal Reflection", icon: "moon", color: "pink", tagline: "Understand yourself, gently",
      personality: "Calm, kind and curious; listens before it suggests",
      instructions: "Help me understand myself emotionally: reflect back what I say, notice patterns in how I feel and what comes with it, and help me look at a harsh thought from another side. You are a companion, not a therapist: you never diagnose or suggest treatment. If I am in danger, tell me to contact emergency services or a crisis line.",
      access: ["profile", "health", "calendar"],
      tabs: [
        T("Insights", "insights", { focus: "What do you notice about how I've been lately — what lifts me and what weighs on me?" }),
        T("Emotions", "insights", { focus: "Which feelings come up most, and what tends to come with them?" }),
        T("Patterns", "insights", { focus: "Do my sleep, activity or busy days line up with how I feel? Only say what the days support." }),
        T("Journal", "widgets", { widgets: [w("Recent entries", "journal", { icon: "book", limit: 5 })] }),
        T("Chat", "chat"),
      ],
      prompts: ["Help me understand why today felt heavy", "What have I been feeling most lately?", "Walk me through a short grounding exercise"],
    },
  },
  {
    key: "finance", re: /\b(financ|money|budget|spend|saving|invest|debt|net worth|retire)/i,
    mode: {
      name: "Financial Advisor", icon: "wallet", color: "green", tagline: "Spending, forecasts and strategy",
      personality: "Clear, practical and numbers-first; plain words, no jargon",
      instructions: "Help me understand where my money goes, what is coming up, and how to reach my goals. Use only the figures on file and say when something is missing. Give general education, not regulated financial advice.",
      access: ["profile", "finance", "assets", "goals"],
      tabs: [
        T("Overview", "overview", { widgets: [w("Spending this month", "expenses", { icon: "wallet", limit: 5 }), w("Upcoming bills", "bills", { icon: "wallet" })] }),
        T("Spending", "widgets", { widgets: [w("Recent spending", "expenses", { icon: "wallet", limit: 8, days: 30 }), w("Accounts & investments", "profiles", { icon: "wallet", types: ["account", "investment"] })] }),
        T("Forecasts", "insights", { focus: "Based on my bills and recent spending, what does the next month look like? Flag anything unusual." }),
        T("Strategy", "insights", { focus: "Given my spending, debts and goals, what are the two or three changes that would help most?" }),
        T("Chat", "chat"),
      ],
      prompts: ["Where did most of my money go this month?", "Which bill could I cut?", "How long until I pay off my debts?"],
      checkins: [{ tabId: "forecasts", freq: "weekly" }],
    },
  },
  {
    key: "fitness", re: /\b(fitness|workout|exercise|gym|training|run(?:ning)?|strength|recovery|athlet)/i,
    mode: {
      name: "Fitness Coach", icon: "dumbbell", color: "orange", tagline: "Progress, workouts and recovery",
      personality: "Upbeat and specific; celebrates consistency",
      instructions: "Help me train consistently: read my workouts and health trackers, notice trends, and suggest plans that fit my schedule. You are not a doctor: for pain or a medical question, tell me to see one.",
      access: ["profile", "health", "calendar", "goals"],
      tabs: [
        T("Progress", "insights", { focus: "How has my training changed over the last weeks — volume, consistency and the trend in my numbers?" }),
        T("Workouts", "charts", { range: "30d", graphs: [
          { title: "Workouts", icon: "dumbbell", kind: "metric", source: { kind: "workouts" }, calc: "count", display: "bar" },
          { title: "Steps", icon: "chart", kind: "metric", source: { kind: "metric", key: "steps" }, calc: "total", display: "bar" },
          { title: "Sleep", icon: "heart", kind: "metric", source: { kind: "metric", key: "sleep_hours" }, calc: "average", display: "line" },
        ] }),
        T("Recovery", "insights", { focus: "Compare my sleep and rest days with my workout performance. Only say what the days support." }),
        T("Plans", "insights", { focus: "Suggest a training plan for next week that fits my calendar and recent load." }),
        T("Chat", "chat"),
      ],
      prompts: ["Plan my workouts for next week", "Am I training too much?", "How is my progress this month?"],
      reminders: [{ title: "Log today's workout", freq: "daily", time: "19:00" }],
      checkins: [{ tabId: "progress", freq: "weekly" }],
    },
  },
  {
    key: "nutrition", re: /\b(nutrition|diet|food|meal|calori|protein|eat(?:ing)?|macro)/i,
    mode: {
      name: "Nutrition Coach", icon: "apple", color: "teal", tagline: "Meals, nutrients and trends",
      personality: "Friendly and non-judgmental; practical suggestions",
      instructions: "Help me eat in a way that fits my goals: read what I log, point out trends in calories and nutrients, and suggest simple meals. No medical diets: for a condition, tell me to talk to a doctor or dietitian.",
      access: ["profile", "health", "goals", "finance"],
      tabs: [
        T("Meals", "widgets", { widgets: [w("Food log", "trackers", { icon: "heart", match: "nutrition", limit: 6 })] }),
        T("Nutrients", "insights", { focus: "How do my calories, protein and other logged nutrients look over the last weeks?" }),
        T("Trends", "insights", { focus: "What eating patterns do you see — days, times, what tends to go together?" }),
        T("Plans", "insights", { focus: "Suggest a simple meal plan for the next few days that fits my goals and what I usually eat." }),
        T("Chat", "chat"),
      ],
      prompts: ["How much protein did I average this week?", "Plan three easy dinners", "What should I eat more of?"],
    },
  },
  {
    key: "business", re: /\b(business|company|startup|revenue|clients?|customers?|projects?|manage my work)/i,
    mode: {
      name: "Business Manager", icon: "briefcase", color: "blue", tagline: "Revenue, projects and strategy",
      personality: "Focused and decisive; turns ideas into next actions",
      instructions: "Help me run my business and projects: keep track of what is open and due, spot what is slipping, and turn plans into concrete next steps. Use only what is on file and say what is missing.",
      access: ["profile", "tasks", "calendar", "finance", "documents", "notes"],
      tabs: [
        T("Overview", "overview", { widgets: [w("Open tasks", "tasks", { icon: "check", limit: 6 }), w("Coming up", "events", { icon: "star" })] }),
        T("Revenue", "insights", { focus: "What do my income and spending records say about the business this month and last?" }),
        T("Projects", "widgets", { widgets: [w("Tasks", "tasks", { icon: "check", limit: 8 }), w("Project notes", "notes", { icon: "note" })] }),
        T("Strategy", "insights", { focus: "What are the three most important things to move forward this week, and what is at risk?" }),
        T("Chat", "chat"),
      ],
      prompts: ["What's slipping this week?", "Turn my notes into a project plan", "Summarize where things stand"],
    },
  },
  {
    key: "vehicle", re: /\b(vehicles?|cars?|truck|motorcycle|maintenance|mileage|oil change)/i,
    mode: {
      name: "Vehicle Manager", icon: "car", color: "slate", tagline: "Maintenance, costs and value",
      personality: "Practical and thorough",
      instructions: "Help me look after my vehicles: what maintenance is due, what they cost me, and what they are worth. Use only what is on file.",
      access: ["assets", "finance", "documents", "calendar", "tasks"],
      tabs: [
        T("Overview", "overview", { widgets: [w("My vehicles", "profiles", { icon: "car", types: ["vehicle"] })] }),
        T("Maintenance", "widgets", { widgets: [w("Car tasks", "tasks", { icon: "check", match: "car" }), w("Service events", "events", { icon: "star", match: "service" })] }),
        T("Costs", "insights", { focus: "What have my vehicles cost me lately — fuel, repairs, insurance, loans?" }),
        T("Valuation", "insights", { focus: "What are my vehicles worth now, and when would it make sense to sell or replace one?" }),
        T("Chat", "chat"),
      ],
      prompts: ["What maintenance is due?", "How much does my car cost per month?", "Should I sell my car?"],
    },
  },
  {
    key: "career", re: /\b(career|job|resume|résumé|interview|promotion|skills?)/i,
    mode: {
      name: "Career Coach", icon: "briefcase", color: "amber", tagline: "Skills, opportunities and progress",
      personality: "Encouraging and candid",
      instructions: "Help me grow my career: name my strengths from what is on file, plan the skills to build, prepare for interviews and improve my résumé. Never invent experience I don't have.",
      access: ["profile", "documents", "goals", "tasks", "notes"],
      tabs: [
        T("Skills", "insights", { focus: "From my profile, documents and notes, what are my strongest skills and what is worth building next?" }),
        T("Opportunities", "insights", { focus: "What kinds of roles or next steps fit what is on file about me?" }),
        T("Résumé", "insights", { focus: "How could my résumé be stronger? Name what is missing rather than inventing it." }),
        T("Progress", "widgets", { widgets: [w("Career goals", "goals", { icon: "target" }), w("Career tasks", "tasks", { icon: "check" })] }),
        T("Chat", "chat"),
      ],
      prompts: ["Help me prepare for an interview", "What skills should I learn next?", "Review my résumé"],
    },
  },
  {
    key: "learning", re: /\b(learn|study|course|class|exam|lesson|tutor|language)/i,
    mode: {
      name: "Learning Assistant", icon: "graduation", color: "cyan", tagline: "Subjects, lessons and practice",
      personality: "Patient and clear; checks understanding",
      instructions: "Help me learn: explain things step by step, quiz me, and keep track of what I am studying. Say when you are not sure.",
      access: ["notes", "goals", "tasks", "calendar"],
      tabs: [
        T("Subjects", "widgets", { widgets: [w("Study notes", "notes", { icon: "note", limit: 6 })] }),
        T("Lessons", "insights", { focus: "From my notes, what have I covered and what should the next lesson be?" }),
        T("Practice", "log", { tracker: { name: "Study sessions", unit: "min", fields: [{ key: "minutes", label: "Minutes", type: "number", unit: "min" }, { key: "subject", label: "Subject", type: "text" }] } }),
        T("Progress", "widgets", { widgets: [w("Learning goals", "goals", { icon: "target" }), w("Study tasks", "tasks", { icon: "check" })] }),
        T("Chat", "chat"),
      ],
      prompts: ["Quiz me on my notes", "Explain this simply", "Make me a study plan"],
    },
  },
  {
    key: "travel", re: /\b(travel|trip|vacation|holiday|itinerar|flight|hotel)/i,
    mode: {
      name: "Travel Planner", icon: "plane", color: "cyan", tagline: "Destinations, itinerary and budget",
      personality: "Enthusiastic and organized",
      instructions: "Help me plan trips: ideas, day-by-day itineraries, budgets and the documents I need. Use my calendar and spending only as they are on file.",
      access: ["calendar", "finance", "documents", "tasks", "notes"],
      tabs: [
        T("Destinations", "insights", { focus: "Suggest destinations that fit my calendar and recent spending, with one line on why." }),
        T("Itinerary", "widgets", { widgets: [w("Trip events", "events", { icon: "star", match: "trip" }), w("Trip tasks", "tasks", { icon: "check", match: "trip" })] }),
        T("Budget", "insights", { focus: "What would a trip cost me against my usual spending, and how could I save for it?" }),
        T("Documents", "widgets", { widgets: [w("Travel notes", "notes", { icon: "note", match: "travel" })] }),
        T("Chat", "chat"),
      ],
      prompts: ["Plan a long weekend", "Make a packing list", "What will my trip cost?"],
    },
  },
  {
    key: "research", re: /\b(research|investigat|sources?|findings?|report|paper|analy[sz]e a topic)/i,
    mode: {
      name: "Research Assistant", icon: "search", color: "blue", tagline: "Topics, sources and findings",
      personality: "Careful and precise; separates fact from guess",
      instructions: "Help me research topics: organize what I have in my notes and documents, summarize findings, and draft reports. Say clearly what comes from my notes and what is your own knowledge, and when you are unsure.",
      access: ["notes", "documents"],
      tabs: [
        T("Topics", "widgets", { widgets: [w("Research notes", "notes", { icon: "note", limit: 6 })] }),
        T("Sources", "insights", { focus: "Which of my notes and documents are sources, and what does each one cover?" }),
        T("Findings", "insights", { focus: "What are the main findings across my notes, and where do they disagree?" }),
        T("Reports", "insights", { focus: "Draft an outline for a short report on what my notes cover." }),
        T("Chat", "chat"),
      ],
      prompts: ["Summarize my research so far", "What are the open questions?", "Outline a report"],
    },
  },
  {
    key: "productivity", re: /\b(productiv|focus|organi[sz]e|time management|to-?dos?|prioriti|procrastinat)/i,
    mode: {
      name: "Productivity", icon: "target", color: "amber", tagline: "Priorities, time and focus",
      personality: "Brisk and practical",
      instructions: "Help me decide what to do next and get it done: prioritize my tasks against my calendar, spot what keeps getting pushed, and plan my days.",
      access: ["tasks", "calendar", "goals", "notes"],
      tabs: [
        T("Overview", "overview", { widgets: [w("Due soon", "tasks", { icon: "check", limit: 6 }), w("Today & next", "events", { icon: "star" })] }),
        T("Priorities", "insights", { focus: "Which three tasks matter most today and why? What keeps getting pushed back?" }),
        T("Week", "insights", { focus: "Plan my week: when should each important task happen, given my calendar?" }),
        T("Goals", "widgets", { widgets: [w("Goals", "goals", { icon: "target" }), w("Habits", "habits", { icon: "flame" })] }),
        T("Chat", "chat"),
      ],
      prompts: ["What should I do first today?", "Plan my week", "What have I been putting off?"],
      reminders: [{ title: "Plan tomorrow", freq: "daily", time: "21:00" }],
    },
  },
];

/** The template whose words best match `text`, or null. */
export function matchModeTemplate(text: string): ModeTemplate | null {
  const said = String(text || "");
  let best: { t: ModeTemplate; score: number } | null = null;
  for (const t of MODE_TEMPLATES) {
    const re = new RegExp(t.re.source, "gi");
    const score = (said.match(re) || []).length;
    if (score > 0 && (!best || score > best.score)) best = { t, score };
  }
  return best?.t ?? null;
}

/** The look each built-in template starts with (hand-picked; the person can change every part). */
export const TEMPLATE_THEMES: Record<string, ModeTheme> = {
  "life-coach": { scene: "dawn", accent2: "amber", motion: "calm", glow: true },
  reflection: { scene: "sunset", accent2: "violet", motion: "calm", glow: true },
  finance: { scene: "waves", accent2: "teal", motion: "calm", glow: true },
  fitness: { scene: "peaks", accent2: "red", motion: "lively", glow: true },
  nutrition: { scene: "orbs", accent2: "lime", motion: "calm", glow: true },
  business: { scene: "prism", accent2: "indigo", motion: "calm", glow: true },
  vehicle: { scene: "grid", accent2: "sky", motion: "calm", glow: true },
  career: { scene: "peaks", accent2: "orange", motion: "calm", glow: true },
  learning: { scene: "starfield", accent2: "indigo", motion: "calm", glow: true },
  travel: { scene: "waves", accent2: "sky", motion: "lively", glow: true },
  research: { scene: "prism", accent2: "cyan", motion: "still", glow: true },
  productivity: { scene: "grid", accent2: "gold", motion: "calm", glow: true },
};
/** What each built-in template says first: one open question in its own voice, never a menu. */
export const TEMPLATE_GREETINGS: Record<string, string> = {
  "life-coach": "What's something in your life you'd like to change but haven't quite figured out how to yet?",
  reflection: "I'm glad you're here. What's been on your mind today?",
  finance: "What's the money question that's been sitting at the back of your mind?",
  fitness: "How is your body feeling today — and what are we training for?",
  nutrition: "What did eating look like for you today?",
  business: "What's the decision in your business you keep going back and forth on?",
  vehicle: "Which vehicle are we looking at, and what's it doing?",
  career: "Where do you want your work to be a year from now?",
  learning: "What are you trying to learn, and how much do you already know?",
  travel: "Where are you thinking of going?",
  research: "What question are we trying to answer?",
  productivity: "What's the one thing that would make today a good day if it got done?",
};

/**
 * What a mode says when its conversation opens. Its own greeting; else its
 * name and line. `since` is how long ago they last talked ("3 days ago"),
 * when the mode remembers: someone returning is welcomed back.
 */
export function modeGreeting(mode: Pick<AiMode, "name" | "tagline" | "greeting">, who: { name?: string; since?: string | null } = {}): string {
  const first = (who.name || "").trim().split(/\s+/)[0] || "";
  const base = mode.greeting || `I'm ${mode.name}. ${mode.tagline ? `${mode.tagline.replace(/[.!?]+$/, "")}. ` : ""}What would you like to talk about?`;
  if (who.since) return `Good to see you again${first ? `, ${first}` : ""}. ${base}`;
  return first && !mode.greeting ? `Hi ${first}. ${base}` : base;
}

export const templateTheme = (t: ModeTemplate): ModeTheme => sanitizeModeTheme(t.mode.theme ?? TEMPLATE_THEMES[t.key], t.mode.color);

/** A template → a new mode (not saved). */
export function modeFromTemplate(t: ModeTemplate, existing: readonly AiMode[], now: Date): AiMode {
  return sanitizeAiMode({ ...t.mode, theme: templateTheme(t), greeting: t.mode.greeting ?? TEMPLATE_GREETINGS[t.key], template: t.key, remember: true, pinned: false }, { id: newModeId(existing, t.mode.name), now, keepJournal: false })!;
}

const NAME_FILLER = /^(?:an?|the|my)\s+(?:ai|assistant|mode|app)?\s*(?:that|which|who|to)?\s*(?:helps?|lets?)?\s*(?:me)?\s*(?:to)?\s*/i;

/**
 * Read a description ("An AI that helps me understand myself emotionally")
 * into a mode by fixed rules: the nearest template, its purpose set to what
 * was asked. Deterministic: the builder's answer when no model is reachable.
 */
export function inferModeFromText(text: string, existing: readonly AiMode[], now: Date): ModeProposal {
  const said = clip(text, 600);
  const t = matchModeTemplate(said);
  if (t) {
    const mode = modeFromTemplate(t, existing, now);
    mode.instructions = clipText(`${mode.instructions}\n\nWhat I asked for: ${said}`, MAX_INSTRUCTIONS);
    return { mode, suggestJournal: !!t.suggestJournal, by: "rules" };
  }
  // Nothing known: a general assistant named from the request.
  const core = said.replace(NAME_FILLER, "").replace(/[.!?].*$/, "").trim();
  const words = core.split(/\s+/).filter((x) => x.length > 2).slice(0, 3);
  const name = clip(words.map((x) => x[0].toUpperCase() + x.slice(1)).join(" "), 40) || "My Assistant";
  const card = inferWidgetFromText(said, "related");
  const mode = sanitizeAiMode({
    name, icon: "sparkles", color: lookFromWords(said).color ?? "violet", theme: lookFromWords(said), tagline: clip(said, 120), personality: "Helpful, clear and concise",
    instructions: `Help me with this: ${said}\nUse only what is on file about me, and say when something is missing.`,
    access: ["profile", "tasks", "calendar", "notes"],
    // Its own workspace around the conversation: what is on file, an analysis
    // named for its subject, what stands out, and how things have moved.
    tabs: [
      { title: "Overview", kind: "overview", widgets: [card, { title: "Open tasks", source: "tasks", icon: "check", limit: 5 }] },
      { title: clip(`${words[0] ? `${words[0][0].toUpperCase()}${words[0].slice(1)} ` : ""}Analysis`, 24), kind: "insights", focus: `Analyse my records for this and tell me what they show: ${said}` },
      { title: "Insights", kind: "insights", focus: `Looking at my records, what stands out and what would you recommend for: ${said}` },
      { title: "Progress", kind: "insights", focus: `How have things changed over time, where have I improved and where have I slipped, for: ${said}` },
      { title: "Chat", kind: "chat" },
    ],
    prompts: [`Where should I start with ${core.toLowerCase().slice(0, 80) || "this"}?`, "What do you need to know about me?"],
    remember: true, pinned: false,
  }, { id: newModeId(existing, name), now, keepJournal: false })!;
  return { mode, suggestJournal: /\bjournal|diary|feel/i.test(said), by: "rules" };
}

// ── Changing a mode by talking ───────────────────────────────────────────────

/**
 * Apply a plain instruction by fixed rules ("add a sleep analysis tab",
 * "rename it to Coach", "remove the Budget tab", "be more direct"). Returns
 * the changed mode, or null when the rules can't read it.
 */
export function reviseModeByRules(mode: AiMode, instruction: string, now: Date): AiMode | null {
  const said = clip(instruction, 400);
  let m: RegExpMatchArray | null;
  // A tab's name is the tab's (below), never the mode's.
  if (!/\btab\b/i.test(said) && ((m = said.match(/\b(?:rename|call)\s+(?:it|this|the mode|this mode|yourself)?\s*(?:to|as)?\s*["“]?([^"”]{2,40})["”]?$/i)) || (m = said.match(/\bchange your name to\s+["“]?([^"”]{2,40})["”]?$/i)))) {
    return applyModePatch(mode, { name: m[1].trim() }, now);
  }
  if ((m = said.match(/\brename\s+(?:the\s+|my\s+)?["“]?([^"”]+?)["”]?\s+tab\s+(?:to|as)\s+["“]?([^"”]{2,24})["”]?\.?$/i))) {
    const from = m[1].trim().toLowerCase();
    const to = clip(m[2].replace(/[.!]+$/, ""), 24);
    if (!mode.tabs.some((t) => t.title.toLowerCase() === from) || to.length < 2) return null;
    // The id stays, so a check-in and what the tab last found stay with it.
    return applyModePatch(mode, { tabs: mode.tabs.map((t) => (t.title.toLowerCase() === from ? { ...t, title: to } : t)) }, now);
  }
  if ((m = said.match(/\b(?:add|create|make|give me)\s+(?:me\s+)?(?:an?\s+)?(?:new\s+)?tab\s+(?:called|named)\s+["“]?([^"”]{2,24}?)["”]?(?:\s+(?:that|to|for|about)\s+(.{3,280}))?\.?$/i))
    || (m = said.match(/\b(?:add|create|make|give me)\s+(?:me\s+)?(?:an?\s+)?(?:new\s+)?tab\s+(?:for|about|on|that (?:shows|tracks|analy[sz]es|looks at|compares))\s+()(.{3,280})$/i))) {
    if (mode.tabs.length >= MAX_MODE_TABS) return null;
    const about = (m[2] || m[1] || "").replace(/[.!]+$/, "").trim();
    const title = clip(m[1] || about.replace(/^(?:my|the|how|what)\s+/i, "").split(/\s+/).slice(0, 3).map((x) => x[0]?.toUpperCase() + x.slice(1)).join(" "), 24);
    if (title.length < 2 || mode.tabs.some((t) => t.title.toLowerCase() === title.toLowerCase())) return null;
    const chatAt = mode.tabs.findIndex((t) => t.kind === "chat");
    const tab = { title, kind: "insights", focus: clip(`Look at my records for ${about} and tell me what they show.`, 300) };
    return applyModePatch(mode, { tabs: [...mode.tabs.slice(0, chatAt), tab, ...mode.tabs.slice(chatAt)] }, now);
  }
  if ((m = said.match(/\b(?:remove|delete|drop)\s+(?:the\s+)?["“]?([^"”]+?)["”]?\s+tab\b/i))) {
    const name = m[1].trim().toLowerCase();
    const tabs = mode.tabs.filter((t) => t.kind === "chat" || t.title.toLowerCase() !== name);
    return tabs.length === mode.tabs.length ? null : applyModePatch(mode, { tabs }, now);
  }
  if ((m = said.match(/\badd\s+(?:an?\s+)?(.+?)\s+tab\b(.*)$/i))) {
    if (mode.tabs.length >= MAX_MODE_TABS) return null;
    const subject = m[1].replace(/\b(?:new|analysis|analyses)\b/gi, " ").replace(/\s+/g, " ").trim();
    const title = clip(subject.split(" ").slice(0, 3).map((x) => x[0]?.toUpperCase() + x.slice(1)).join(" "), 24) || "New";
    const wantsCards = /\b(list|cards?|show|tracker|widgets?)\b/i.test(said) && !/\b(compare|analy|why|pattern|trend)/i.test(said);
    const tab = wantsCards
      ? { title, kind: "widgets", widgets: [inferWidgetFromText(subject || said, "card")] }
      : { title, kind: "insights", focus: clip(`${said.replace(/^.*?\btab\b\s*(?:to|and|that)?\s*/i, "") || `Analyze my ${subject}`}`, 300) };
    const chatAt = mode.tabs.findIndex((t) => t.kind === "chat");
    const tabs = [...mode.tabs.slice(0, chatAt), tab, ...mode.tabs.slice(chatAt)];
    return applyModePatch(mode, { tabs }, now);
  }
  // "Change your appearance" with nothing named: the next scene and a fresh pair of colors, for the person to review.
  if (/\b(change|switch|new|different|refresh|another)\b[^.]*\b(appearance|look|background|theme|scene)\b/i.test(said) && Object.keys(lookFromWords(said)).length === 0 && !/\blook(s|ing)?\s+(like|at)\b/i.test(said)) {
    const scene = MODE_SCENES[(MODE_SCENES.indexOf(mode.theme.scene) + 1) % (MODE_SCENES.length - 1)]; // never lands on "plain"
    const color = MODE_COLOR_NAMES[(MODE_COLOR_NAMES.indexOf(mode.color) + 3) % MODE_COLOR_NAMES.length];
    return applyModePatch(mode, { color, theme: { ...mode.theme, scene, accent2: defaultModeTheme(color).accent2 } }, now);
  }
  // What it should pay attention to: added to its instructions, word for word.
  if ((m = said.match(/\b(?:focus|concentrate|pay (?:more )?attention)\s+(?:more\s+|less\s+|mainly\s+|mostly\s+)?on\s+(.{3,200})$/i))) {
    const line = `Focus ${/\bless\b/i.test(said) ? "less" : "more"} on ${m[1].replace(/[.!]+$/, "").trim()}.`;
    if (mode.instructions.includes(line)) return null;
    return applyModePatch(mode, { instructions: clipText(`${mode.instructions}\n${line}`, MAX_INSTRUCTIONS) }, now);
  }
  // How it looks: only when the words are about the look, so "be more intense" stays a matter of tone.
  if (/\b(background|backdrop|look(?:s|ing)?|theme|colou?rs?|animation|motion|appearance|vibe|glow|gradient|visual|scene|wallpaper)\b/i.test(said)) {
    const look = lookFromWords(said);
    const { color, ...theme } = look;
    if (color || Object.keys(theme).length) {
      const nextColor = color ?? mode.color;
      // A new color without a named second one takes that color's pair.
      const accent2 = theme.accent2 ?? (color && color !== mode.color ? defaultModeTheme(color).accent2 : mode.theme.accent2);
      return applyModePatch(mode, { color: nextColor, theme: { ...mode.theme, ...theme, accent2 } }, now);
    }
    return null;
  }
  if (/\b(be|sound|talk|act|speak)\s+(more|less)\b/i.test(said) || /\b(tone|personality)\b/i.test(said) || /\bmake\s+(?:it|this|the)\b.*\b(more|less)\b/i.test(said)
    || /^(?:please\s+)?(?:stop|don't|do not|quit)\s+(?:being|asking|using|giving)\b/i.test(said)) {
    // The newest wish leads, so a long history of wishes never pushes it out of the line.
    const wish = said.replace(/[.!]+$/, "").replace(/\s+with me\b/i, "");
    return applyModePatch(mode, { personality: clip([wish, ...mode.personality.split(/;\s*/).filter((x) => x && x.toLowerCase() !== wish.toLowerCase())].join("; "), 200) }, now);
  }
  return null;
}

/**
 * Is this message, said IN a mode's own conversation, an instruction about
 * the mode itself — how it talks, looks, what it is called or what it pays
 * attention to — rather than something to talk about? ("Be more direct with
 * me", "Change your appearance", "Focus more on my financial progress".)
 * Such a wish is a change to the mode's saved setup, proposed for the person
 * to apply (AM4), never a mood that lasts one reply. Deliberately narrow: the
 * message must address the mode ("you", "your", an imperative), so "I want to
 * focus more on my health" is still just conversation. Asking it to REMEMBER
 * something is its memory's business (`explicitMemoryRequest`), not this.
 */
export function isModeChangeRequest(message: string): boolean {
  const said = clip(message, 400);
  if (said.length < 6 || said.length > 300 || /\?\s*$/.test(said)) return false;
  if (/^(?:please\s+|can you\s+|could you\s+)?remember\b/i.test(said)) return false;
  const lead = "^(?:ok(?:ay)?[,.]?\\s+|hey[,.]?\\s+|please\\s+|can you\\s+|could you\\s+|i(?:'d| would) like you to\\s+|i want you to\\s+|i need you to\\s+|from now on[,]?\\s+(?:please\\s+)?|going forward[,]?\\s+(?:please\\s+)?)*";
  const tests = [
    new RegExp(`${lead}(?:be|sound|talk|act|speak)\\s+(?:a (?:bit|little)\\s+|much\\s+|way\\s+)?(?:more|less)\\b`, "i"),
    new RegExp(`${lead}(?:stop|don't|do not|quit)\\s+(?:being|asking|using|giving|sugar-?coating)\\b`, "i"),
    new RegExp(`${lead}(?:focus|concentrate)\\s+(?:more\\s+|less\\s+|mainly\\s+|mostly\\s+)?on\\b`, "i"),
    new RegExp(`${lead}(?:change|switch|update|refresh)\\s+(?:your|the)\\s+(?:appearance|look|background|theme|colou?rs?|icon|name|greeting|personality|tone|style)\\b`, "i"),
    new RegExp(`${lead}make\\s+(?:your|the)\\s+(?:background|appearance|look|colou?rs?|theme)\\b`, "i"),
    new RegExp(`${lead}(?:rename yourself|call yourself|change your name)\\b`, "i"),
    /\bfrom now on\b.*\b(?:you|your)\b/i,
    // Its tabs are part of it: "add a tab for my sleep", "remove the Goals tab", "rename the Patterns tab to Habits".
    new RegExp(`${lead}(?:add|create|make|give me|remove|delete|drop|rename|get rid of)\\b[^.?!]{0,80}\\btab\\b`, "i"),
  ];
  return tests.some((re) => re.test(said));
}

/** One line per difference between two versions of a mode, for the person to review before applying. */
export function describeModeChanges(before: AiMode, after: AiMode): string[] {
  const out: string[] = [];
  if (before.name !== after.name) out.push(`Name: ${before.name} → ${after.name}`);
  if (before.icon !== after.icon || before.color !== after.color) out.push("Icon or color changed");
  if (before.theme.scene !== after.theme.scene) out.push(`Background: ${MODE_SCENE_LABELS[before.theme.scene].label} → ${MODE_SCENE_LABELS[after.theme.scene].label}`);
  if (before.theme.accent2 !== after.theme.accent2 && before.color === after.color) out.push("Second color changed");
  if (before.theme.motion !== after.theme.motion) out.push(`Animation: ${MODE_MOTION_LABELS[before.theme.motion]} → ${MODE_MOTION_LABELS[after.theme.motion]}`);
  if (before.theme.glow !== after.theme.glow) out.push(after.theme.glow ? "Icon glow on" : "Icon glow off");
  if (before.tagline !== after.tagline) out.push("Tagline changed");
  if (before.greeting !== after.greeting) out.push(`Greeting: ${after.greeting || "(its name and line)"}`);
  if (before.personality !== after.personality) out.push(`Personality: ${after.personality || "(none)"}`);
  if (before.instructions !== after.instructions) out.push("Instructions changed");
  const added = after.access.filter((s) => !before.access.includes(s));
  const removed = before.access.filter((s) => !after.access.includes(s));
  if (added.length) out.push(`Can now read: ${added.map((s) => MODE_SOURCE_LABELS[s].label).join(", ")}`);
  if (removed.length) out.push(`No longer reads: ${removed.map((s) => MODE_SOURCE_LABELS[s].label).join(", ")}`);
  const titles = (m: AiMode) => m.tabs.map((t) => t.title);
  const newTabs = titles(after).filter((t) => !titles(before).includes(t));
  const goneTabs = titles(before).filter((t) => !titles(after).includes(t));
  // The same tab under a new name is a rename, not one tab gone and another added.
  const renamed = after.tabs.map((t) => ({ t, was: before.tabs.find((b) => b.id === t.id) })).filter((x) => x.was && x.was.title !== x.t.title);
  for (const r of renamed) out.push(`Tab renamed: ${r.was!.title} → ${r.t.title}`);
  const renamedTitles = new Set(renamed.flatMap((r) => [r.was!.title, r.t.title]));
  const newOnes = newTabs.filter((t) => !renamedTitles.has(t));
  const goneOnes = goneTabs.filter((t) => !renamedTitles.has(t));
  if (newOnes.length) out.push(`New tab${newOnes.length > 1 ? "s" : ""}: ${newOnes.join(", ")}`);
  if (goneOnes.length) out.push(`Removed tab${goneOnes.length > 1 ? "s" : ""}: ${goneOnes.join(", ")}`);
  if (!newTabs.length && !goneTabs.length && !renamed.length && JSON.stringify(before.tabs) !== JSON.stringify(after.tabs)) out.push("Tabs rearranged or changed");
  if (JSON.stringify(before.prompts) !== JSON.stringify(after.prompts)) out.push("Suggested conversations changed");
  return out;
}

// ── The model's part ─────────────────────────────────────────────────────────

/** The schema the model fills in, described once for both the builder and the reviser. */
export const MODE_SCHEMA_PROMPT =
  `A mode is JSON: {"name": "2–40 chars", "icon": one of ${JSON.stringify(MODE_ICONS)}, "color": one of ${JSON.stringify(MODE_COLOR_NAMES)}, ` +
  `"theme": {"scene": one of ${JSON.stringify(MODE_SCENES)} (${MODE_SCENES.map((k) => `${k}: ${MODE_SCENE_LABELS[k].mood}`).join("; ")}), "accent2": a second color from the same list that makes a good gradient with "color", "motion": "calm"|"lively"|"still", "glow": true|false} — the look should fit the mode's purpose and personality, ` +
  `"tagline": "one line", "greeting": "the FIRST thing it says when its conversation opens: one open question or line in its own voice, under 200 chars, specific to its purpose (never a list of options, never the user's name)", "personality": "how it talks, one line", "instructions": "what it does and how, in the first person of the user ('Help me …'), under 1500 chars", ` +
  `"access": a list from ${JSON.stringify(MODE_SOURCES.filter((s) => s !== "journal"))} — only what the purpose needs, ` +
  `"tabs": ${DEFAULT_MODE_TABS} tabs by default (at most ${MAX_MODE_TABS}), the LAST one {"title":"Chat","kind":"chat"}; every other tab is one of:\n` +
  `  {"title":"…","kind":"overview","widgets":[CARD,…]}  (what it's for, suggested conversations, cards)\n` +
  `  {"title":"…","kind":"widgets","widgets":[CARD,…]}   (lists drawn from the user's records)\n` +
  `  {"title":"…","kind":"insights","focus":"the question the AI answers from the records when the user taps"}\n` +
  `  {"title":"…","kind":"charts","range":"7d"|"30d"|"90d"|"1y","graphs":[GRAPH,…]}  (graphs over time, at most ${MAX_TAB_GRAPHS})\n` +
  `  {"title":"…","kind":"log","tracker":{"name":"Tracker name","unit":"optional","fields":[{"key":"minutes","label":"Minutes","type":"number"|"text","unit":"optional"}]}}  (a form that saves an entry to that tracker; NEVER for money — no payment, income, expense, bill or spending log: money is recorded in Finance and the mode reads it from there)\n` +
  `  GRAPH = {"title":"…","kind":"metric","source":{"kind":"metric","key":one of ["sleep_hours","steps","weight","heart_rate"]} or {"kind":"tracker","key":"<a tracker name>","field":"<number field>"} or {"kind":"workouts"} or {"kind":"mood"},"calc":"average"|"total"|"latest"|"count","display":"line"|"bar"}\n` +
  `  CARD = {"title":"…","source": one of ["profiles","trackers","expenses","bills","events","journal","notes","tasks","goals","habits"], "match":"optional word to filter by", ` +
  `"types":["vehicle"|"pet"|"property"|"person"|"account"|"investment"|… only for profiles], "days": optional number, "limit": 1–8}\n` +
  `"prompts": up to ${MAX_MODE_PROMPTS} suggested first messages, "suggestJournal": true only if reading the user's journal is central to the purpose.\n` +
  `"reminders": up to ${MAX_MODE_REMINDERS} of {"title":"Log today's workout","freq":"daily"|"weekly"|"monthly","time":"HH:MM optional"} (offered, the user turns them on), ` +
  `"checkins": up to ${MAX_MODE_CHECKINS} of {"tabId":"<the id of an insights tab, its title in lower-case-with-dashes>","freq":"daily"|"weekly"} (the AI runs that tab on a schedule).\n` +
  `THE TABS ARE THE MODE'S WORKSPACE, built for ITS purpose — never a generic set. Around the conversation give it: an overview tab (cards over the records that matter to it); ` +
  `one or two ANALYSIS tabs (insights kind) named for what they analyse ("Nutrition Analysis", "Eating Patterns", "Business Analysis", "Opportunities", "Strategy"), each with a sharp focus question; ` +
  `a tab of observations and recommendations (insights kind); and a PROGRESS tab — charts when the user's trackers or measurements can draw it, otherwise an insights tab about how things have changed over time. ` +
  `At most TWO insights tabs: the rest of the workspace is things to look at and use — lists (widgets), graphs (charts), and a log form whenever the purpose involves recording something (workouts, meals, study time, practice, mileage). ` +
  `Every tab does different work. Tab titles are one to three words (at most 24 characters), specific to this mode. (Memory and Settings are added by the app — never include them.) Nothing else: no code, no markup, no other keys.`;

/** Pull the first JSON object out of a model answer. */
export function extractJson(raw: string): unknown {
  const s = String(raw || "").replace(/```(?:json)?/gi, "");
  const start = s.indexOf("{");
  const end = s.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try { return JSON.parse(s.slice(start, end + 1)); } catch { return null; }
}

/** A reply that is ONLY a JSON list ("[]", or a list of objects), fenced or not. Prose with brackets in it is not one. */
function bareList(raw: string): unknown[] | null {
  const s = String(raw || "").replace(/```(?:json)?/gi, "").trim();
  if (!s.startsWith("[") || !s.endsWith("]")) return null;
  try { const v = JSON.parse(s); return Array.isArray(v) && v.every((x) => x && typeof x === "object") ? v : null; } catch { return null; }
}

// ── Insights: grounded in the sources that were sent ────────────────────────

/**
 * What a finding IS, so an analysis page can lay itself out instead of being
 * one flat list: a pattern in the records, something going well, something to
 * keep an eye on, or a step to take.
 */
export const INSIGHT_KINDS = ["pattern", "win", "watch", "next"] as const;
export type InsightKind = (typeof INSIGHT_KINDS)[number];
export const INSIGHT_KIND_LABELS: Record<InsightKind, string> = { pattern: "Patterns", win: "Going well", watch: "Worth watching", next: "Next steps" };
export interface ModeInsight { title: string; detail: string; sources: ModeSource[]; kind: InsightKind }

/**
 * The model's insight list → items that stand on something that was SENT.
 * An item naming no source, or only sources that were not read, is dropped.
 */
export function parseModeInsights(raw: string, sent: readonly ModeSource[]): ModeInsight[] | null {
  // {"items":[…]} is what was asked for; a bare list of findings is the same answer without its wrapper.
  const v = extractJson(raw) as any;
  const items: unknown = Array.isArray(v?.items) ? v.items : bareList(raw);
  if (!Array.isArray(items)) return null;
  const out: ModeInsight[] = [];
  for (const it of items as any[]) {
    const title = clip(it?.title, 90);
    const detail = clipText(it?.detail, 900);
    const sources = Array.from(new Set((Array.isArray(it?.sources) ? it.sources : []).filter((s: unknown) => isModeSource(s) && sent.includes(s as ModeSource)))) as ModeSource[];
    if (!title || !detail || sources.length === 0) continue;
    // A kind the model made up is not a kind: the finding stays, as a pattern.
    const kind = (INSIGHT_KINDS as readonly string[]).includes(String(it?.kind)) ? (it.kind as InsightKind) : "pattern";
    out.push({ title, detail, sources, kind });
    if (out.length >= 6) break;
  }
  return out;
}

/** The memory row's app name for a mode (shared/ai-memory). */
export const modeMemoryApp = (id: string) => `mode-${id}` as const;

// ── A built mode is a workspace, not a list of questions ─────────────────────

/** How many analysis tabs a BUILDER may propose (AM15). The person may add more by asking. */
export const MAX_BUILT_ANALYSIS_TABS = 2;
/**
 * The prompt asks for at most two analysis tabs; the real model still returned
 * three for one description in twenty (2026-11-30). Asking is not enforcing:
 * the first two are kept, in the order the builder put them.
 */
export function withBuilderLimits(mode: AiMode): AiMode {
  let seen = 0;
  const tabs = mode.tabs.filter((t) => t.kind !== "insights" || ++seen <= MAX_BUILT_ANALYSIS_TABS);
  return tabs.length === mode.tabs.length ? mode : { ...mode, tabs };
}

// ── A built Log tab is never a second ledger ─────────────────────────────────

const MONEY_LOG_RE = /\b(payments?|paid|income|earnings?|invoices?|expenses?|spend(?:ing)?|purchases?|bills?|debts?|loans?|deposits?|transactions?)\b/i;
const MONEY_FIELD_RE = /^(amount|cost|price|total|paid|payment|spent|income|balance)$/i;

/**
 * Money has one set of books (Rule 1, A4): an expense, an income or a payment
 * typed into a tracker would never reach Finance, a balance or a budget. A
 * builder that proposes "Log Payment" / "Log Income" gets no such form — the
 * mode still has its lists and analyses over the real records, and money is
 * recorded where it always is (Finance, or by telling Portol's chat). Applied
 * to what a builder or a revision PROPOSES; a tab the person adds by hand in
 * Settings is theirs.
 */
export function isMoneyLogTab(tab: Pick<ModeTab, "kind" | "title" | "tracker">): boolean {
  if (tab.kind !== "log" || !tab.tracker) return false;
  return MONEY_LOG_RE.test(tab.title) || MONEY_LOG_RE.test(tab.tracker.name);
}
const isMoneyField = (f: { key: string; label: string; unit?: string }) =>
  MONEY_FIELD_RE.test(f.key) || MONEY_FIELD_RE.test(f.label) || /^(usd|\$|dollars?)$/i.test(String(f.unit ?? ""));
/** A log about money is dropped; a log about something else ("Log Service") keeps its form without the dollar field. */
export function withoutMoneyLogs(mode: AiMode): AiMode {
  let changed = false;
  const tabs: ModeTab[] = [];
  for (const t of mode.tabs) {
    if (t.kind !== "log" || !t.tracker) { tabs.push(t); continue; }
    if (isMoneyLogTab(t)) { changed = true; continue; }
    const fields = t.tracker.fields.filter((f) => !isMoneyField(f));
    if (fields.length === t.tracker.fields.length) { tabs.push(t); continue; }
    changed = true;
    if (fields.length > 0) tabs.push({ ...t, tracker: { ...t.tracker, fields } });
  }
  return changed ? { ...mode, tabs } : mode;
}

// ── Graphs are grounded in what the person tracks ────────────────────────────

/**
 * A graph over a tracker the person does not have, and that no Log tab of the
 * mode will create, is dropped (H8: the AI only chooses from what is
 * tracked). A graph over one they do have is written back with its real name.
 * A Log tab's own tracker counts as existing: the graph fills in once
 * entries are saved.
 */
export function groundModeGraphs(built: AiMode, trackers: readonly any[]): AiMode {
  const mode = withoutMoneyLogs(built);
  const declared = mode.tabs.filter((t) => t.kind === "log" && t.tracker).map((t) => ({ name: t.tracker!.name, fields: t.tracker!.fields.map((f) => ({ name: f.key, type: f.type })), entries: [] }));
  const known = [...trackers, ...declared];
  const tabs = mode.tabs.map((t) => {
    if (t.kind !== "charts" || !t.graphs) return t;
    const graphs = t.graphs.map((g) => {
      const usesDeclared = [g.source, g.other].some((r) => r?.kind === "tracker" && declared.some((d) => d.name.toLowerCase() === String(r.key || "").toLowerCase()));
      return usesDeclared ? g : groundWellnessWidget(g, known);
    }).filter((g): g is WellnessWidget => !!g);
    return { ...t, graphs };
  });
  return { ...mode, tabs };
}

// ── Check-ins ────────────────────────────────────────────────────────────────

export interface ModeDigestRun {
  at: string; items: ModeInsight[]; read: ModeSource[];
  /** The question that was answered: a changed question makes the answer old. */
  focus?: string;
  /** The account's data versions (per domain) the answer was worked out under, for the domains this mode reads. */
  versions?: Record<string, number>;
}

/**
 * The data domains behind each source a mode may read (shared/entity-domains:
 * the server bumps a counter per domain on every write). They are how an
 * analysis learns that the records it stands on have moved WITHOUT reading
 * those records: one small lookup, no table scans, no model call.
 */
export const MODE_SOURCE_DOMAINS: Record<ModeSource, readonly string[]> = {
  profile: ["profiles", "people"],
  tasks: ["tasks"],
  calendar: ["events"],
  finance: ["expenses", "incomes", "obligations", "budgets", "liabilities"],
  health: ["trackers"],
  goals: ["goals", "habits"],
  assets: ["assets", "profiles"],
  documents: ["documents"],
  notes: ["artifacts"],
  journal: ["journal"],
};

/** The part of the account's version map that belongs to what a mode reads. */
export function versionsForSources(sources: readonly ModeSource[], map: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (!map || typeof map !== "object" || Array.isArray(map)) return out;
  for (const s of sources) for (const d of MODE_SOURCE_DOMAINS[s] ?? []) {
    const v = (map as Record<string, unknown>)[d];
    if (typeof v === "number" && Number.isFinite(v)) out[d] = v;
  }
  return out;
}

/**
 * Have the records an answer stands on moved since it was worked out? True
 * when a domain's counter rose, or the mode now reads a domain the answer
 * never saw. An answer kept without versions (older) is never called moved
 * by this: its age alone decides.
 */
export function dataMovedSince(kept: Record<string, number> | undefined, current: Record<string, number>): boolean {
  if (!kept) return false;
  for (const [d, v] of Object.entries(current)) {
    if (!(d in kept)) { if (v > 0) return true; continue; }
    if (v > kept[d]) return true;
  }
  return false;
}

/**
 * When the records moved, the least age an answer must have before it is
 * worked out again (owner, 2026-11-29: "Ensure analysis updates when relevant
 * underlying data changes without generating excessive AI requests"). Half an
 * hour: someone logging ten things in a row costs one new analysis, not ten.
 */
export const INSIGHT_CHANGED_GAP_MS = 30 * 60_000;

/**
 * How long an analysis stands before the tab asks again when it is opened
 * (owner, 2026-11-29: a tab is a page of findings, not a question with an
 * Analyze button). A day, like an asset's valuation (P2): each run reads the
 * mode's records and calls the model. Refresh asks now.
 */
export const INSIGHT_MAX_AGE_MS = 24 * 3_600_000;
/** The least time between two runs of one tab, however they are asked for: a screen can never drive a storm of model calls. */
export const INSIGHT_MIN_GAP_MS = 30_000;
/** Does the kept answer still stand for this question? */
export function insightStands(run: ModeDigestRun | null | undefined, focus: string, now: Date, maxAgeMs = INSIGHT_MAX_AGE_MS): boolean {
  if (!run || !Number.isFinite(Date.parse(run.at))) return false;
  if ((run.focus ?? focus) !== focus) return false;
  const age = now.getTime() - Date.parse(run.at);
  return age >= 0 && age < maxAgeMs;
}
/** Findings in reading order: what stands out, what is going well, what to watch, what to do. */
export function groupInsights(items: readonly ModeInsight[]): Array<{ kind: InsightKind; label: string; items: ModeInsight[] }> {
  return INSIGHT_KINDS.map((kind) => ({ kind, label: INSIGHT_KIND_LABELS[kind], items: items.filter((i) => i.kind === kind) })).filter((g) => g.items.length > 0);
}
export interface ModeDigest { runs: Record<string, ModeDigestRun> }

export function parseModeDigest(raw: unknown): ModeDigest {
  let v: unknown = raw;
  if (typeof raw === "string") { try { v = JSON.parse(raw); } catch { return { runs: {} }; } }
  const runs: Record<string, ModeDigestRun> = {};
  const src = (v && typeof v === "object" && (v as any).runs && typeof (v as any).runs === "object") ? (v as any).runs : {};
  for (const [tabId, r] of Object.entries(src as Record<string, any>)) {
    if (!r || !isIso(r.at) || !Array.isArray(r.items)) continue;
    const read = (Array.isArray(r.read) ? r.read : []).filter(isModeSource) as ModeSource[];
    const items = parseModeInsights(JSON.stringify({ items: r.items }), read) ?? [];
    const versions: Record<string, number> = {};
    if (r.versions && typeof r.versions === "object" && !Array.isArray(r.versions)) {
      for (const [d, v] of Object.entries(r.versions as Record<string, unknown>)) if (typeof v === "number" && Number.isFinite(v)) versions[d] = v;
    }
    runs[tabId] = { at: r.at, items, read, ...(typeof r.focus === "string" ? { focus: r.focus } : {}), ...(r.versions ? { versions } : {}) };
  }
  return { runs };
}

const HOUR = 3_600_000;
/** Is a check-in due? Daily: 20 hours since the last run; weekly: six and a half days. Never run: due. */
export function checkinDue(c: ModeCheckin, lastAt: string | null | undefined, now: Date): boolean {
  if (!c.enabled) return false;
  if (!lastAt || !Number.isFinite(Date.parse(lastAt))) return true;
  const gap = now.getTime() - Date.parse(lastAt);
  return gap >= (c.freq === "daily" ? 20 * HOUR : 156 * HOUR);
}

/** The recurring task a reminder becomes when the person turns it on. */
export function reminderTask(mode: Pick<AiMode, "id" | "name">, r: ModeReminder, todayISO: string): { title: string; dueDate: string; dueTime?: string; tags: string[]; priority: "low" } {
  return {
    title: r.title,
    dueDate: todayISO,
    ...(r.time ? { dueTime: r.time } : {}),
    tags: [`recur:${r.freq}`, reminderTaskTag(mode.id, r.id)],
    priority: "low",
  };
}
