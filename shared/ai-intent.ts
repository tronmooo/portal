// shared/ai-intent.ts — the PRE-EXECUTION INTENT OBJECT.
//
// Why this exists (production report 2026-08-09, four screenshots):
//
//   "Create an asset for my Dodge Ram 2025. It's white four-wheel-drive."
//        → the model called update_profile and the chat said
//          "Updated the Dodge Ram 2025 — color: white, drive type: 4WD."
//
//   "Create me a habit to walk the dog twice a day"
//        → the chat volunteered "habits are binary daily check-ins", a
//          limitation that stopped being true when habits gained
//          targetPerDay, and offered to create TWO habits instead of one.
//
// Both failures share a root cause: tool selection was driven by free-form
// model text with nothing structured to check it against. This module builds
// that structure — entity / operation / target / fields / confidence — from
// the CURRENT user message alone, using deterministic rules. It is pure and
// dependency-free so the server can gate tool calls with it and the tests can
// pin it without a database or an API key.
//
// It deliberately does NOT try to be a parser for everything. Its job is to be
// RIGHT when it is confident and SILENT (entity "unknown", confidence 0) when
// it is not — a low-confidence intent never blocks a tool call.

import { detectPossessiveOwner } from "./entity-naming";
import { countActionClauses } from "./action-split";

export type IntentEntity =
  | "habit"
  | "task"
  | "event"
  | "tracker"
  | "expense"
  | "income"
  | "obligation"
  | "liability"
  | "goal"
  | "asset"
  | "profile"
  | "document"
  | "journal"
  | "note"
  | "memory"
  | "artifact"
  | "unknown";

export type IntentOperation =
  | "create"
  | "update"
  | "delete"
  | "complete"
  | "read"
  | "unknown";

/**
 * The structured object tool selection is checked against. Mirrors the shape
 * in the remediation spec:
 *   { entity, operation, target, fields, confidence }
 */
export interface ParsedIntent {
  entity: IntentEntity;
  operation: IntentOperation;
  /** The existing record the user is pointing at, for update/delete. null for creates. */
  target: string | null;
  /** Field values stated in THIS message (name, color, driveType, dailyTarget, …). */
  fields: Record<string, any>;
  /** 0..1. Anything under CONFIDENCE_FLOOR is advisory only and never gates a tool. */
  confidence: number;
  /** The message the intent was parsed from — carried so logs are self-contained. */
  sourceMessage: string;
}

/** Below this, an intent is advisory: it is logged but never blocks a tool call. */
export const CONFIDENCE_FLOOR = 0.7;

const lc = (s: unknown): string => String(s ?? "").toLowerCase();

// ── Per-day targets ─────────────────────────────────────────────────────────
// "twice a day", "2x daily", "three times per day", "twice daily".
// Habits carry targetPerDay (shared/schema.ts) and count check-ins against it
// (shared/habit-schedule.ts), so this number has a real home — it is NOT a
// reason to create N habits.

const NUMBER_WORDS: Record<string, number> = {
  once: 1, one: 1, single: 1,
  twice: 2, two: 2, double: 2,
  thrice: 3, three: 3, triple: 3,
  four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
};

/**
 * How many times per day did the user ask for? Returns null when they didn't
 * say — a habit with no stated cadence is a plain daily habit (target 1).
 *
 * Deliberately conservative: it only fires on an explicit per-DAY phrase, so
 * "twice a week" and "three times this month" return null rather than being
 * mistaken for a daily target.
 */
export function parseDailyTarget(message: string): number | null {
  const m = lc(message);
  if (!m) return null;

  const perDay = String.raw`(?:a|per|each|every|the)\s+day|daily|(?:a|per|each|every)\s+(?:24\s*(?:hours|hrs)|morning\s+and\s+(?:night|evening))`;

  // "twice a day" / "twice daily" / "two times per day"
  const wordAlt = Object.keys(NUMBER_WORDS).join("|");
  const wordRe = new RegExp(
    String.raw`\b(${wordAlt})\b(?:\s+times?)?\s*(?:${perDay})\b`,
  );
  const wordHit = m.match(wordRe);
  if (wordHit) {
    const n = NUMBER_WORDS[wordHit[1]];
    if (n) return clampTarget(n);
  }

  // "2x a day" / "3 times daily" / "2 x per day"
  const numRe = new RegExp(
    String.raw`\b(\d{1,2})\s*(?:x|times?)?\s*(?:${perDay})\b`,
  );
  const numHit = m.match(numRe);
  if (numHit) {
    const n = Number(numHit[1]);
    if (Number.isFinite(n) && n > 0) return clampTarget(n);
  }

  // "morning and night" / "morning and evening" with no count — two slots.
  if (/\b(morning|am)\s+and\s+(night|evening|pm|bedtime)\b/.test(m)) return 2;

  return null;
}

/** insertHabitSchema caps targetPerDay at 10 — clamp here so the intent can
 *  never describe a habit the storage layer would reject. */
function clampTarget(n: number): number {
  return Math.max(1, Math.min(10, Math.round(n)));
}

// ── Operation ───────────────────────────────────────────────────────────────

/**
 * Explicit UPDATE language. This is the ONLY thing that turns a "create" into
 * an "update" — a same-named record already existing never does (see
 * shared/ai-tool-routing.ts).
 */
const UPDATE_VERBS =
  /\b(update|updating|change|changing|edit|editing|modify|modifying|rename|renaming|set|correct|correcting|fix|fixing|adjust|adjusting|revise|revising|amend)\b/;

/** "my existing X", "the X I already have", "the X I just made". */
const EXISTING_REFERENCE =
  /\b(existing|already\s+(?:have|added|created|got)|i\s+(?:just|already)\s+(?:made|created|added)|that\s+i\s+(?:have|own|added|created))\b/;

const CREATE_VERBS =
  /\b(create|creating|add|adding|make|making|new|start|starting|set\s+up|setting\s+up|register|log|logging|track|record|open)\b/;

/** Question shapes. A question is a READ even when it contains a write verb. */
const QUESTION_LEAD =
  /^\s*(what|whats|when|where|which|who|whose|why|how|do\s+i|did\s+i|does|is|are|was|were|can\s+you\s+(?:show|tell|list)|show|list|tell\s+me|give\s+me)\b/;

const DELETE_VERBS =
  /\b(delete|deleting|remove|removing|drop|get\s+rid\s+of|erase|cancel\s+the)\b/;

const COMPLETE_VERBS =
  /\b(complete|completed|finish|finished|mark\s+(?:off|as\s+)?(?:done|complete)|check\s*(?:-|\s)?(?:in|off)|done\s+with)\b/;

const READ_VERBS =
  /\b(what|when|where|which|who|how\s+(?:much|many|long)|show|list|tell\s+me|do\s+i\s+have|did\s+i|summar|report on)\b/;

/**
 * True when the user used explicit update/edit language, or pointed at a record
 * they say already exists. "Create an asset for my Dodge Ram" is false even
 * though a Dodge Ram profile may exist.
 */
/**
 * A CORRECTION of something just logged — "wait that gas was actually 72.50",
 * "oops, I meant Friday", "no, it cost $45 not $38". The record was named in
 * the previous turn; this turn only fixes one of its values. It is an UPDATE
 * even though no update verb appears, and it must never create a second
 * record (QA 2026-09-18 F-20: two Gas rows after a price correction).
 */
const CORRECTION =
  /\b(?:actually|instead|oops|whoops|my\s+(?:bad|mistake)|correction|i\s+meant|meant\s+to\s+say|should\s+(?:have\s+been|be)|not\s+\$?\d)\b|\b(?:it|that|this)\s+(?:was|is)\s+(?:actually\s+)?\$?\d/;

export function isCorrection(message: string): boolean {
  const m = lc(message);
  return !!m && CORRECTION.test(m);
}

export function hasExplicitUpdateIntent(message: string): boolean {
  const m = lc(message);
  if (!m) return false;
  return UPDATE_VERBS.test(m) || EXISTING_REFERENCE.test(m) || CORRECTION.test(m);
}

export function detectOperation(message: string): IntentOperation {
  const m = lc(message).trim();
  if (!m) return "unknown";
  // Questions are reads even when they contain a write verb ("how much did I
  // log this week?"). Reads are never gated, so misreading one costs nothing;
  // misreading a question as a write would gate a tool on a guess.
  if (QUESTION_LEAD.test(m) || m.endsWith("?")) return "read";
  if (DELETE_VERBS.test(m)) return "delete";
  if (COMPLETE_VERBS.test(m)) return "complete";
  // Create wins over update when BOTH appear ("create an asset and set its
  // color") — the head verb of the sentence is what the user asked for.
  const createAt = m.search(CREATE_VERBS);
  const updateAt = m.search(UPDATE_VERBS);
  if (createAt !== -1 && (updateAt === -1 || createAt < updateAt)) return "create";
  if (updateAt !== -1) return "update";
  if (EXISTING_REFERENCE.test(m)) return "update";
  if (CORRECTION.test(m)) return "update";
  if (READ_VERBS.test(m)) return "read";
  return "unknown";
}

// ── Entity ──────────────────────────────────────────────────────────────────
// Ordered: the FIRST matching rule wins, so more specific nouns are listed
// before the generic ones they'd otherwise be swallowed by.

const ENTITY_RULES: Array<{ entity: IntentEntity; re: RegExp; weight: number }> = [
  { entity: "habit", re: /\bhabits?\b|\broutines?\b|\bstreaks?\b/, weight: 0.98 },
  { entity: "liability", re: /\bliabilit(?:y|ies)\b|\bdebts?\b|\bloans?\b|\bmortgages?\b|\bcredit\s+cards?\b/, weight: 0.9 },
  { entity: "obligation", re: /\b(?:recurring\s+)?bills?\b|\bsubscriptions?\b|\bobligations?\b/, weight: 0.9 },
  { entity: "asset", re: /\bassets?\b/, weight: 0.98 },
  { entity: "event", re: /\bevents?\b|\bappointments?\b|\bmeetings?\b|\bon\s+my\s+calendar\b/, weight: 0.95 },
  // "Remind me to X" is a TASK. Reminders were retired 2026-08-09 — Portol has
  // events (things that happen) and tasks (things you do), and a task carries
  // its own clock time, so the word no longer names an entity of its own.
  { entity: "task", re: /\bremind(?:er|ers)?\b|\bremind\s+me\b/, weight: 0.9 },
  { entity: "task", re: /\btasks?\b|\bto-?dos?\b|\bchores?\b/, weight: 0.95 },
  { entity: "goal", re: /\bgoals?\b|\bprojects?\b|\btargets?\b/, weight: 0.9 },
  { entity: "tracker", re: /\btrackers?\b/, weight: 0.95 },
  // A money ACCOUNT is a profile (create_account / update_account_balance) —
  // but only when the account itself is the object of the verb. Without this,
  // "Create a savings account … with a balance of $2,500" read as an expense
  // by its "$" and telemetry flagged the correct create_account call
  // (production, 2026-11-27/28). A bare "my checking account … $35 fee, log
  // it" stays an expense: the parse also steers the prompt and the reply check
  // (review of PR 122), so a loose rule would mislabel ordinary spending.
  { entity: "profile", re: /\b(?:create|open|add|set\s+up|start)\s+(?:a|an|my|new|another)?\s*(?:new\s+)?(?:[\w"'.&-]+\s+){0,3}?(?:checking|savings|bank|brokerage|retirement|investment|money[-\s]market|hsa|401\(?k\)?|ira|roth)\s+accounts?\b|\b(?:update|set|change|correct)\s+(?:the\s+)?(?:balance\s+of\s+my\b|my\s+(?:[\w"'.&-]+\s+){0,4}?(?:account\s+)?balance\b)/, weight: 0.9 },
  { entity: "expense", re: /\bexpenses?\b|\bspent\b|\bpurchases?\b|\$\s?\d/, weight: 0.85 },
  { entity: "income", re: /\bincomes?\b|\bpaychecks?\b|\bgot\s+paid\b/, weight: 0.85 },
  { entity: "document", re: /\bdocuments?\b|\bfiles?\b|\breceipts?\b/, weight: 0.85 },
  { entity: "journal", re: /\bjournals?\b|\bdiary\b/, weight: 0.9 },
  // NOTES ARE THEIR OWN ENTITY (user report 2026-08-20). "jane doe note: …"
  // used to reach no note rule at all, so the router fell through to journal
  // and the chat answered "Journal entry saved for Jane Doe" to a message that
  // said the word NOTE. See shared/content-routing for the full semantics.
  { entity: "note", re: /\bnotes?\b|\bjot\s+(?:this|that|it)?\s*down\b/, weight: 0.92 },
  { entity: "memory", re: /\bremember\s+that\b|\bmemor(?:y|ies)\b/, weight: 0.85 },
  { entity: "artifact", re: /\bartifacts?\b|\bchecklists?\b/, weight: 0.85 },
  { entity: "profile", re: /\bprofiles?\b/, weight: 0.9 },
];

/**
 * Physical things that ARE assets in this app even when the user never says
 * the word "asset" — a vehicle/property/valuable is stored as a profile row,
 * so `asset` and `profile` are the same table with different intent.
 */
const ASSET_NOUNS =
  /\b(car|truck|suv|vehicle|motorcycle|boat|trailer|rv|house|home|condo|apartment|property|land|laptop|computer|phone|tv|television|watch|jewelry|bike|bicycle|tractor|mower)\b/;

export function detectEntity(message: string): { entity: IntentEntity; confidence: number } {
  const m = lc(message);
  if (!m) return { entity: "unknown", confidence: 0 };

  let best: { entity: IntentEntity; confidence: number; at: number } | null = null;
  for (const rule of ENTITY_RULES) {
    const at = m.search(rule.re);
    if (at === -1) continue;
    // Earliest explicit noun wins; ties break toward the higher-weight rule.
    if (!best || at < best.at || (at === best.at && rule.weight > best.confidence)) {
      best = { entity: rule.entity, confidence: rule.weight, at };
    }
  }
  if (best) return { entity: best.entity, confidence: best.confidence };

  // No entity NOUN — fall back to a physical-object read, at lower confidence.
  if (ASSET_NOUNS.test(m)) return { entity: "asset", confidence: 0.6 };
  return { entity: "unknown", confidence: 0 };
}

// ── Field extraction ────────────────────────────────────────────────────────

const COLORS =
  /\b(white|black|red|blue|silver|gray|grey|green|brown|beige|gold|yellow|orange|purple|tan|maroon|navy|charcoal)\b/;

const DRIVE_TYPES: Array<[RegExp, string]> = [
  [/\bfour[-\s]?wheel[-\s]?drive\b|\b4wd\b|\b4x4\b/, "4WD"],
  [/\ball[-\s]?wheel[-\s]?drive\b|\bawd\b/, "AWD"],
  [/\brear[-\s]?wheel[-\s]?drive\b|\brwd\b/, "RWD"],
  [/\bfront[-\s]?wheel[-\s]?drive\b|\bfwd\b/, "FWD"],
  [/\btwo[-\s]?wheel[-\s]?drive\b|\b2wd\b/, "2WD"],
];

/**
 * The entity NAME the user gave, for asset/profile-shaped requests.
 *
 * "Create an asset for my Dodge Ram 2025. It's white four-wheel-drive."
 *   → "Dodge Ram 2025"
 *
 * Stops at the first sentence/clause boundary so trailing attributes
 * ("it's white …") never end up inside the name. Returns null when nothing
 * name-shaped follows the verb — a wrong name is worse than no name.
 */
export function extractEntityName(message: string): string | null {
  const raw = String(message ?? "").trim();
  if (!raw) return null;

  const re = new RegExp(
    String.raw`\b(?:create|add|make|new|register|set\s+up|start)\b` +
      String.raw`\s+(?:an?|the|some)?\s*` +
      String.raw`(?:new\s+)?` +
      // optional entity noun, optionally followed by a connector
      String.raw`(?:asset|profile|vehicle|car|truck|habit|task|event|tracker|goal|obligation|liability|document|artifact)?` +
      String.raw`\s*(?:for|called|named|titled|to\s+track|entry\s+for)?\s*` +
      // The determiner is optional AND so is the space after it. Requiring the
      // space meant "Add Robert's truck" — no determiner — matched nothing at
      // all, so an owned asset arrived with no name to attribute.
      String.raw`(?:(?:my|our|the|a|an)\s+)?` +
      String.raw`(.+)`,
    "i",
  );
  const hit = raw.match(re);
  if (!hit) return null;

  let name = hit[1];
  // Cut at the first clause boundary — sentence end, "it's/that's/which/with".
  name = name.split(/(?:[.;!?\n]|,\s*(?:it|that|which|and\s+it)\b|\bit'?s\b|\bthat'?s\b|\bwhich\b|\bwith\s+a\b)/i)[0];
  name = name.replace(/\s+/g, " ").trim().replace(/^["'`]|["'`]$/g, "").replace(/[,\s]+$/, "");

  if (!name || name.length < 2 || name.length > 120) return null;
  // A bare entity noun is not a name ("create an asset" alone).
  if (/^(asset|profile|vehicle|habit|task|event|tracker|goal|one|it|this|that)$/i.test(name)) return null;
  return name;
}

/** Attribute values stated in this message, keyed the way profile fields are. */
export function extractFields(message: string, entity: IntentEntity): Record<string, any> {
  const m = lc(message);
  const fields: Record<string, any> = {};

  const name = extractEntityName(message);
  if (name) fields.name = name;

  // WHOSE is it? "this is Bob's MacBook" → owner Bob, name MacBook. Ownership
  // decides which balance sheet the asset lands on, so it is a first-class
  // field, not a detail to be cleaned out of the name and forgotten.
  if (name) {
    const possessive = detectPossessiveOwner(name);
    if (possessive) {
      fields.owner = possessive.owner;
      fields.name = possessive.name;
    }
  }

  if (entity === "habit") {
    const target = parseDailyTarget(message);
    if (target != null) fields.dailyTarget = target;
  }

  if (entity === "asset" || entity === "profile" || entity === "unknown") {
    const color = m.match(COLORS);
    if (color) fields.color = color[1] === "grey" ? "gray" : color[1];
    for (const [re, value] of DRIVE_TYPES) {
      if (re.test(m)) { fields.driveType = value; break; }
    }
    const year = message.match(/\b(19\d{2}|20\d{2})\b/);
    if (year) fields.year = Number(year[1]);
  }

  return fields;
}

// ── The intent object ───────────────────────────────────────────────────────

/**
 * Build the pre-execution intent for a single user message.
 *
 * Confidence is the product of how sure we are about the entity and about the
 * operation. Both must be clear for the result to reach CONFIDENCE_FLOOR and
 * therefore be allowed to gate a tool call.
 */
export function parseTurnIntent(message: string): ParsedIntent {
  const source = String(message ?? "");
  const { entity, confidence: entityConfidence } = detectEntity(source);
  const operation = detectOperation(source);

  const operationConfidence =
    operation === "unknown" ? 0
      : operation === "read" ? 0.8
      : 0.95;

  const fields = extractFields(source, entity);

  // For update/delete the "target" is the record being pointed at; for a
  // create there is no target by definition — that distinction is the whole
  // point of the create-vs-update safety rule.
  const target =
    operation === "update" || operation === "delete" || operation === "complete"
      ? (fields.name ?? extractEntityName(source) ?? null)
      : null;

  return {
    entity,
    operation,
    target,
    fields,
    confidence: Number((entityConfidence * operationConfidence).toFixed(2)),
    sourceMessage: source.slice(0, 500),
  };
}

/**
 * Split a message into independently-actionable clauses.
 *
 * "Add a task to call the dentist and log $20 for lunch" is TWO requests, and
 * gating both against a single intent would block the second one. Splitting is
 * deliberately conservative — a connective only separates clauses when a write
 * verb follows it, so "mac and cheese" and "Dodge Ram and trailer" stay whole.
 */
export function splitIntentClauses(message: string): string[] {
  const raw = String(message ?? "").trim();
  if (!raw) return [];
  const WRITE_VERB = String.raw`create|add|make|new|register|set\s+up|schedule|update|change|edit|modify|rename|delete|remove|log|track|remind\s+me|check\s+(?:in|off)|mark`;
  // A second statement also starts at "note that …" and at "<his|her|their|its>
  // <field> is …": "Remind me to call John tomorrow, note that he hates
  // cilantro, and his birthday is April 7" is three requests, and read as one
  // the note and the birthday were judged against "a TASK was asked for"
  // (PR 59 review, 2026-11-30). Only after a comma or a connective, so "make a
  // note that …" is not cut in two.
  const NEXT = String.raw`(?:${WRITE_VERB})\b|note\s+that\b|(?:his|her|their|its)\s+[a-z]+(?:\s+[a-z]+)?\s+is\b`;
  const connective = new RegExp(
    String.raw`(?:[.;!?\n]+|,\s*(?:and\s+|then\s+|also\s+)?(?=${NEXT})|\s+(?:and|then|also|plus)\s+(?=${NEXT}))`,
    "i",
  );
  // A PERIOD IS NOT ALWAYS A SENTENCE END.
  //
  // "Robert's email is robert@example.com" split into "…robert@example" and
  // "com", so the email pattern never matched and a plain profile field was
  // classified as something else entirely. The same bite applies to "$2,400.50"
  // and to "Dr. Kim". Mask the periods that belong to a token, split, then put
  // them back — the splitter's own rules are unchanged, it just stops seeing
  // punctuation that was never a boundary.
  const DOT = "\u0000DOT\u0000";
  const masked = raw
    // emails and domains: any dot flanked by word characters with no space
    .replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, (m) => m.replace(/\./g, DOT))
    // decimals: 2,400.50 / 3.5
    .replace(/\d\.\d/g, (m) => m.replace(".", DOT))
    // common titles and abbreviations that end in a period
    .replace(/\b(?:mr|mrs|ms|dr|prof|sr|jr|st|ave|apt|no|vs|etc|approx|dept)\./gi, (m) => m.replace(".", DOT));

  return masked
    .split(connective)
    .map((s) => s.split(DOT).join(".").trim())
    .filter((s) => s.length > 0);
}

/**
 * Everything the router needs to know about one user message.
 *
 * `exhaustive` is the safety valve. It is true only when EVERY write-shaped
 * clause in the message produced a confident intent — i.e. we believe we
 * understand the whole request. When it is false the message contains a
 * request we could not classify, so a tool that matches none of the intents we
 * DID find might still be serving that unparsed clause, and blocking it would
 * be a false positive.
 */
export interface TurnIntentPlan {
  message: string;
  intents: ParsedIntent[];
  exhaustive: boolean;
}

/** Clause shapes that look like a request rather than commentary. */
const WRITE_SHAPED =
  /\b(create|creating|add|adding|make|making|new|register|set\s+up|schedule|update|change|edit|modify|rename|delete|remove|log|track|remind|check\s+(?:in|off)|mark)\b/i;

/**
 * One intent per actionable clause, message order preserved.
 *
 * Clauses that carry no entity of their own inherit the message-level read —
 * "It's white four-wheel-drive" belongs to the asset named in the sentence
 * before it, not to a second, entity-less request.
 */
export function parseTurnPlan(message: string): TurnIntentPlan {
  const raw = String(message ?? "");
  const whole = parseTurnIntent(raw);
  const clauses = splitIntentClauses(raw);

  if (clauses.length <= 1) {
    return { message: raw, intents: [whole], exhaustive: isActionable(whole) };
  }

  const writeClauses = clauses.filter((c) => WRITE_SHAPED.test(c));
  const perClause = writeClauses.map((c) => parseTurnIntent(c));
  const actionable = perClause.filter(isActionable);
  // An activity REPORT ("I ran 2 miles", "Sarah ate grilled chicken") carries
  // no request verb, so it is not write-shaped — but it is still a request:
  // the assistant logs it. A message that mixes such reports with one named
  // command ("…and create a task to buy chicken") was read as exhaustively
  // task-only, and every tracker log for the reports was refused as "not what
  // you asked for" (2026-09-01 report: 7 blocked entries, 1 task). Reports
  // are unparsed requests, so their presence makes the plan non-exhaustive.
  const unparsedReports = clauses.filter((c) => !WRITE_SHAPED.test(c) && countActionClauses(c) > 0);
  const exhaustive = writeClauses.length > 0 && actionable.length === writeClauses.length && unparsedReports.length === 0;

  if (actionable.length === 0) {
    return { message: raw, intents: [whole], exhaustive: isActionable(whole) && writeClauses.length <= 1 && unparsedReports.length === 0 };
  }
  // Keep the whole-message read alongside the clause reads: it is the one that
  // sees attributes spread across sentences.
  const intents =
    isActionable(whole) && !actionable.some((i) => i.entity === whole.entity)
      ? [whole, ...actionable]
      : actionable;
  return { message: raw, intents, exhaustive };
}

/** Convenience wrapper for callers that only want the intent list. */
export function parseTurnIntents(message: string): ParsedIntent[] {
  return parseTurnPlan(message).intents;
}

/** True when this intent is trustworthy enough to gate tool selection. */
export function isActionable(intent: ParsedIntent): boolean {
  return (
    intent.confidence >= CONFIDENCE_FLOOR &&
    intent.entity !== "unknown" &&
    intent.operation !== "unknown" &&
    intent.operation !== "read"
  );
}

// ── Back-references ─────────────────────────────────────────────────────────

/**
 * "do it again", "change that", "delete the one I just made" — the message
 * legitimately depends on a previous turn, so turn-scope enforcement must not
 * treat a tool call about an older entity as replay.
 *
 * Deliberately NOT a bare-pronoun test. "Create an asset for my Dodge Ram
 * 2025, it's white four-wheel-drive" contains "it", but the "it" points at the
 * truck in the same sentence, not at an earlier turn — treating that as a
 * back-reference switched off replay detection on the exact message that
 * needed it most. A back-reference is a pronoun ATTACHED TO A VERB, or an
 * explicit pointer at previous work.
 */
const ANAPHORA: RegExp[] = [
  /\b(?:again|undo|redo|revert)\b/,
  // "do it", "make that", "add the same", "log those"
  /\b(?:do|make|create|add|log|run|repeat|try)\s+(?:it|that|those|them|the\s+same)\b/,
  // "delete that", "change it", "rename those"
  /\b(?:delete|remove|change|update|edit|rename|fix|move|cancel|finish|complete)\s+(?:it|that|those|them|the\s+(?:last|previous|first|one))\b/,
  // "mark that done", "mark it as done", "check that off", "cross it off",
  // "I finished it", "pay it", "skip that", "push it back a week", "set it to
  // 5pm": the thing was named in the turn before, and the user is now saying
  // what to do with it. Only complete / finish (present tense) were listed,
  // so the three most natural ways to finish a task just added were refused
  // as a replay of the earlier message ("I'm being blocked from completing
  // the task due to a system restriction", chat variations, 2026-11-24).
  /\b(?:mark|check|cross|tick|pay|paid|skip|pause|resume|archive|restore|reschedule|postpone|push|bump|snooze|set|put|finished|completed|did|done\s+with|close|reopen|uncheck|unmark)\s+(?:it|that|this|those|these|them)\b/,
  // "that's done", "it is finished", "those are paid"
  /\b(?:it|that|this|those|these|they)(?:'s|'re|\s+is|\s+are|\s+was|\s+were)\s+(?:all\s+)?(?:done|finished|complete|completed|paid|handled|taken\s+care\s+of)\b/,
  /\b(?:that|the)\s+one\b/,
  /\b(?:i\s+)?just\s+(?:made|created|added|did|logged)\b/,
  /\b(?:previous|earlier|last\s+one|same\s+(?:one|thing|as))\b/,
  /\byou\s+(?:just\s+)?(?:made|created|added|logged|said)\b/,
  // A CORRECTION of the previous turn: "oops, it was actually $45 not $38",
  // "I meant Friday", "make it 3 miles", "should be 182". The record it
  // points at was named in the earlier message, never in this one — which
  // is exactly the shape the stale-replay gate treats as replay, so it
  // refused every correction of an amount, a date or a name.
  /\b(?:actually|instead|oops|whoops|my\s+(?:bad|mistake)|correction|i\s+meant|meant\s+to\s+say)\b/,
  /\b(?:it|that|this)\s+(?:was|is|should\s+(?:be|have\s+been)|costs?|cost)\b/,
  /\bnot\s+\$?\d/,
];

/**
 * A bare AGREEMENT — "confirm", "yes", "yes please", "go ahead", "do it",
 * "sounds good", "correct". The whole message is an answer to the question the
 * assistant just asked, so everything it refers to lives in the PREVIOUS turn
 * by definition; there is nothing else it could possibly mean.
 *
 * User report 2026-08-25: "Change bob's name to Bob Robertson" → the assistant
 * asked to confirm → "confirm" → the rename was blocked as a stale replay,
 * because the name being written appeared only in the earlier message. Asking
 * a question and then refusing the answer is not a safety property; it is a
 * dead end the user can only escape by retyping their request.
 *
 * Deliberately whole-message: "yes, and also add a task" carries new work and
 * is not a bare confirmation, so replay detection still applies to it.
 */
const AGREEMENT_PHRASE =
  "(?:ok(?:ay)?|yes|yea|yeah|yep|yup|ya|sure|confirm(?:ed|ing)?|confirm\\s+it|i\\s+confirm|correct|right|affirmative|approved?|accept(?:ed)?|go\\s+ahead|proceed|continue|do\\s+it|make\\s+it\\s+so|sounds?\\s+good|looks?\\s+good|that'?s?\\s+(?:right|correct|it|fine)|perfect|exactly|please\\s+do|please|do\\s+that|go\\s+for\\s+it|i'?\\s*a?m\\s+sure|absolutely|definitely|of\\s+course)";

// One agreement, or several strung together — "yes, go ahead", "ok do it",
// "yes, that's correct — go ahead", "yep, I'm sure". People rarely answer a
// confirmation question with exactly one word, and until 2026-11-09 only the
// one-phrase answers counted: "Should I delete it?" → "Yes, go ahead" was
// refused as a replay of the earlier request. Every part must be an
// agreement, so "yes, and also add a task" still carries new work.
const BARE_CONFIRMATION = new RegExp(
  `^${AGREEMENT_PHRASE}(?:[\\s,;:.!\u2014\u2013-]+(?:and\\s+)?${AGREEMENT_PHRASE})*$`,
);

export function isBareConfirmation(message: string): boolean {
  const m = lc(message).replace(/[!.…?,\s]+$/g, "").replace(/^[\s"'`]+/, "").trim();
  if (!m) return false;
  return BARE_CONFIRMATION.test(m);
}

export function hasBackReference(message: string): boolean {
  const m = lc(message);
  return isBareConfirmation(message) || ANAPHORA.some((re) => re.test(m));
}

// ── How long does the habit run? ────────────────────────────────────────────
//
// "2× per day" and "2× per day for 7 days" are different commitments — the
// second is fourteen occurrences with an end, the first is endless. Without a
// duration they collapsed into the same row and the bounded one nagged forever.
// See shared/habit-schedule.ts (isHabitDueOn honours the window).

const DURATION_UNIT_DAYS: Record<string, number> = {
  day: 1, days: 1,
  week: 7, weeks: 7,
  month: 30, months: 30,
  year: 365, years: 365,
};

/**
 * How many DAYS the user asked the habit to run for, or null when they didn't
 * bound it — which is the common case and must stay open-ended.
 *
 * Only fires on an explicit duration ("for 7 days", "for the next two weeks",
 * "for a month"). Deliberately does NOT read "3 times a day" as a duration:
 * that is the per-day target, and confusing the two would end a habit after
 * three days.
 */
export function parseDurationDays(message: string): number | null {
  const m = lc(message);
  if (!m) return null;

  const unitAlt = Object.keys(DURATION_UNIT_DAYS).join("|");
  const wordAlt = Object.keys(NUMBER_WORDS).join("|");

  // "for 7 days", "for the next 2 weeks", "over the next three months"
  const re = new RegExp(
    String.raw`\b(?:for|over|during)\s+(?:the\s+)?(?:next\s+)?(\d{1,3}|${wordAlt})\s+(${unitAlt})\b`,
  );
  const hit = m.match(re);
  if (hit) {
    const n = NUMBER_WORDS[hit[1]] ?? Number(hit[1]);
    const unit = DURATION_UNIT_DAYS[hit[2]];
    if (Number.isFinite(n) && n > 0 && unit) return clampDuration(n * unit);
  }

  // "for a week", "for a month", "for the next year"
  const singular = m.match(new RegExp(String.raw`\b(?:for|over)\s+(?:a|an|the\s+next)\s+(${unitAlt})\b`));
  if (singular) {
    const unit = DURATION_UNIT_DAYS[singular[1]];
    if (unit) return clampDuration(unit);
  }

  return null;
}

/** A decade is already past useful; anything longer is a typo, not a plan. */
function clampDuration(days: number): number {
  return Math.max(1, Math.min(3650, Math.round(days)));
}
