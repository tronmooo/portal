// shared/ai-tool-routing.ts — STRICT ENTITY INTENT ROUTING.
//
// The gate between "the model emitted a tool_use block" and "we wrote to the
// database". Every write tool call is checked against the pre-execution intent
// object (shared/ai-intent.ts) parsed from the CURRENT user message.
//
// Three classes of failure this catches, all observed in production:
//
//  1. CREATE silently became UPDATE. "Create an asset for my Dodge Ram 2025"
//     ran update_profile because a similarly-named profile existed, and the
//     chat reported "Updated the Dodge Ram 2025". A create is a create; if a
//     duplicate would be dangerous the model must ASK, not switch operations.
//
//  2. WRONG ENTITY. The same request also produced a create_habit call, i.e.
//     a habit tool on an asset request.
//
//  3. HISTORY REPLAY. Tool calls for an OLD user message ("walk the dog",
//     "mow the lawn") fired again while handling a new one, so unrelated
//     action cards piled up under every later answer.
//
// Pure and dependency-free: the server gates on it, the tests pin it.

import {
  type IntentEntity,
  type IntentOperation,
  type ParsedIntent,
  type TurnIntentPlan,
  hasBackReference,
  hasExplicitUpdateIntent,
  isActionable,
} from "./ai-intent";

/** Which entity a tool writes to, in INTENT terms (not storage terms). */
export const TOOL_INTENT_ENTITY: Record<string, IntentEntity> = {
  // Profiles / assets. `asset` and `profile` are the same table; the intent
  // distinction is what the user called it, and `areEntitiesCompatible`
  // treats them as interchangeable.
  create_profile: "asset", update_profile: "asset", delete_profile: "asset",
  revalue_asset: "asset", convert_expense_to_asset: "asset",
  repair_profile_types: "asset",
  link_asset_owner: "asset", split_ownership: "asset", merge_profiles: "asset",

  // Habits
  create_habit: "habit", update_habit: "habit", delete_habit: "habit",
  checkin_habit: "habit", uncomplete_habit: "habit", restore_habit: "habit",

  // Tasks
  create_task: "task", update_task: "task", delete_task: "task",
  complete_task: "task", restore_task: "task", bulk_complete_tasks: "task",

  // Events
  create_event: "event", update_event: "event", delete_event: "event",
  complete_event: "event",

  // (No reminders: retired 2026-08-09. "Remind me to X" is a task.)

  // Trackers + entries
  create_tracker: "tracker", update_tracker: "tracker", delete_tracker: "tracker",
  log_tracker_entry: "tracker", update_tracker_entry: "tracker",
  delete_tracker_entry: "tracker", log_medication_dose: "tracker",
  skip_medication_dose: "tracker",

  // Money
  create_expense: "expense", update_expense: "expense", delete_expense: "expense",
  refund_expense: "expense",
  log_income: "income", update_income: "income", delete_income: "income",
  log_expected_paycheck: "income", confirm_paycheck_received: "income", set_income_payment: "income",
  record_asset_purchase: "expense",
  delete_paycheck: "income",

  create_obligation: "obligation", update_obligation: "obligation",
  delete_obligation: "obligation", pay_obligation: "obligation",
  undo_last_payment: "obligation",
  // Per-occurrence money on a variable/usage-based bill. These edit ONE
  // billing period of an existing obligation — never the series, never a new
  // record — so they route to the obligation entity like the rest.
  add_liability_charge: "obligation", set_liability_amount: "obligation",

  create_liability: "liability", update_liability: "liability",
  add_liability_payment: "liability", update_liability_payment: "liability",
  delete_liability_payment: "liability", mark_loan_payment: "liability",
  link_liability_asset: "liability", link_liability_owner: "liability",
  link_asset_to_liability: "liability", unlink_asset_from_liability: "liability",
  move_liability_to_asset: "liability",

  // Financial accounts are `type: "account"` profiles.
  create_account: "profile", update_account_balance: "profile",

  // Goals / notes / journal / memory / artifacts / documents
  create_goal: "goal", update_goal: "goal", delete_goal: "goal",
  // NOTES. A note is an artifact row of type "note" at the storage layer, but
  // it is its OWN intent: the whole point of the 2026-08-20 fix is that asking
  // for a note can no longer be served by the journal tool.
  create_note: "note", update_note: "note", delete_note: "note",
  journal_entry: "journal", update_journal: "journal", delete_journal: "journal",
  append_journal_entry: "journal",
  save_memory: "memory", update_memory: "memory", delete_memory: "memory",
  create_artifact: "artifact", update_artifact: "artifact",
  delete_artifact: "artifact", duplicate_artifact: "artifact",
  toggle_artifact_item: "artifact",
  create_document: "document", upload_document: "document",
  manage_document: "document", link_document: "document",
};

/** What a tool DOES, in intent terms. */
export function toolOperation(toolName: string): IntentOperation {
  if (/^(delete_|remove_|unlink_)/.test(toolName)) return "delete";
  if (/^(create_|log_|add_|journal_entry$|save_memory$|upload_|duplicate_)/.test(toolName)) return "create";
  if (/^(complete_|checkin_|uncomplete_|toggle_|pay_|mark_)/.test(toolName)) return "complete";
  if (/^(get_|search|query_|recall_|find_|validate_|explain_|preview_)/.test(toolName)) return "read";
  return "update";
}

/**
 * Entities that mean the same thing at the storage layer, so a tool on one is
 * never a routing error for the other.
 *
 * - asset/profile: assets, vehicles and properties ARE profile rows.
 * - task/event: the two dated-item shapes. The app routes between them by what
 *   the thing IS — something you do vs something that happens — not by whether
 *   a clock time was given, since a task carries one. That routing is the
 *   system prompt's job, not this gate's.
 * - expense/income and obligation/liability: adjacent money shapes with
 *   documented cross-routing rules in the prompt.
 */
const COMPATIBLE: Array<Set<IntentEntity>> = [
  new Set<IntentEntity>(["asset", "profile"]),
  new Set<IntentEntity>(["task", "event"]),
  new Set<IntentEntity>(["expense", "income"]),
  new Set<IntentEntity>(["obligation", "liability", "expense"]),
  new Set<IntentEntity>(["tracker", "journal"]),
  // A note and a stored memory are both "reference information the user wants
  // back later" — routing between them is a judgement call the prompt makes,
  // not a mistake this gate should refuse. NOTE AND JOURNAL ARE NOT LISTED
  // TOGETHER ON PURPOSE: that confusion is the bug this system exists to fix,
  // so a journal tool on an explicit note request is a hard block.
  new Set<IntentEntity>(["note", "memory"]),
  new Set<IntentEntity>(["note", "artifact"]),
  new Set<IntentEntity>(["goal", "habit", "tracker"]),
];

export function areEntitiesCompatible(a: IntentEntity, b: IntentEntity): boolean {
  if (a === b) return true;
  if (a === "unknown" || b === "unknown") return true;
  return COMPATIBLE.some((set) => set.has(a) && set.has(b));
}

export type RoutingMismatch =
  | "create_downgraded_to_update"
  | "update_upgraded_to_create"
  | "entity_mismatch"
  | "stale_turn_replay"
  | "duplicate_create_in_turn"
  /** Rule 1: a write tool was called on a turn classified READ. */
  | "read_only_turn"
  /** The sentence said it did NOT happen, or that it happened to someone else. */
  | "not_reported"
  /** A statement of something new tried to re-date a record that exists. */
  | "new_statement_moved_existing"
  /** The record was filed under someone the message does not attribute it to (shared/profile-attribution.ts). */
  | "attribution";

export interface RoutingViolation {
  mismatchType: RoutingMismatch;
  tool: string;
  expectedEntity: IntentEntity;
  actualEntity: IntentEntity;
  expectedOperation: IntentOperation;
  actualOperation: IntentOperation;
  /** Directive handed BACK TO THE MODEL as a tool error. Never user-facing. */
  modelDirective: string;
  /** What the user is told if this ends the turn. Always safe to render. */
  userMessage: string;
}

/** The update tool a correction should have used for each entity. */
const UPDATE_TOOL_FOR: Partial<Record<IntentEntity, string>> = {
  asset: "update_profile",
  profile: "update_profile",
  habit: "update_habit",
  task: "update_task",
  event: "update_event",
  expense: "update_expense",
  income: "update_income",
  obligation: "update_obligation",
  goal: "update_goal",
};

/** The create tool that should have been used for each entity. */
const CREATE_TOOL_FOR: Partial<Record<IntentEntity, string>> = {
  asset: "create_profile",
  profile: "create_profile",
  habit: "create_habit",
  task: "create_task",
  event: "create_event",
  tracker: "create_tracker",
  expense: "create_expense",
  income: "log_income",
  obligation: "create_obligation",
  liability: "create_liability",
  goal: "create_goal",
  journal: "journal_entry",
  note: "create_note",
  memory: "save_memory",
  artifact: "create_artifact",
  document: "create_document",
};

/**
 * CREATE VS UPDATE SAFETY + ENTITY ROUTING.
 *
 * Checked against EVERY actionable intent in the message, because one message
 * can carry several requests ("add a task to call the dentist and log $20 for
 * lunch"). A tool is allowed if it serves any of them; it is blocked only when
 * it serves none.
 *
 * Returns null when the call is allowed. Violations are raised only against
 * ACTIONABLE intents (confident entity + write operation), so an ambiguous
 * message can never block a legitimate tool call.
 */
export function checkToolAgainstIntent(
  toolName: string,
  plan: TurnIntentPlan | ParsedIntent | ParsedIntent[],
): RoutingViolation | null {
  const actualEntity = TOOL_INTENT_ENTITY[toolName];
  // Unmapped tool (reads, system/dashboard tools, chart builders) — not gated.
  if (!actualEntity) return null;

  const normalized: TurnIntentPlan =
    Array.isArray(plan)
      ? { message: plan[0]?.sourceMessage ?? "", intents: plan, exhaustive: plan.length > 0 && plan.every(isActionable) }
      : "intents" in plan
        ? plan
        : { message: plan.sourceMessage, intents: [plan], exhaustive: isActionable(plan) };

  const all = normalized.intents.filter(isActionable);
  if (all.length === 0) return null;

  const actualOperation = toolOperation(toolName);
  if (actualOperation === "read") return null;

  // ── 1. Wrong entity ───────────────────────────────────────────────────────
  // Only when NO request in the message is about a compatible entity — AND we
  // parsed the whole message. A message with a clause we could not classify
  // may be asking for exactly what this tool does.
  const sameEntity = all.filter((i) => areEntitiesCompatible(i.entity, actualEntity));
  if (sameEntity.length === 0 && normalized.exhaustive) {
    const intent = all[0];
    const want = CREATE_TOOL_FOR[intent.entity];
    return {
      mismatchType: "entity_mismatch",
      tool: toolName,
      expectedEntity: intent.entity,
      actualEntity,
      expectedOperation: intent.operation,
      actualOperation,
      modelDirective:
        `Blocked: this message asks to ${all.map((i) => `${i.operation} a ${i.entity}`).join(" and ")}, ` +
        `but ${toolName} writes a ${actualEntity}. Do not call ${toolName} for this message.` +
        (want && intent.operation === "create" ? ` Use ${want} instead.` : ""),
      userMessage: `I couldn't complete that — the action didn't match what you asked for. Could you try rephrasing it?`,
    };
  }

  // ── 2. Create silently downgraded to update ───────────────────────────────
  // The user said CREATE. A same-named record existing is NOT permission to
  // update it instead: that is how "create an asset for my Dodge Ram" became
  // "Updated the Dodge Ram 2025". If ANY request for this entity did ask for
  // an update, the call is legitimate and passes.
  // Anywhere in the message asking for an edit ("...and change its mileage")
  // makes an update tool legitimate even if that clause didn't parse.
  if (
    actualOperation === "update" &&
    sameEntity.length > 0 &&
    sameEntity.every((i) => i.operation === "create") &&
    !hasExplicitUpdateIntent(normalized.message)
  ) {
    const intent = sameEntity[0];
    const want = CREATE_TOOL_FOR[intent.entity];
    return {
      mismatchType: "create_downgraded_to_update",
      tool: toolName,
      expectedEntity: intent.entity,
      actualEntity,
      expectedOperation: "create",
      actualOperation,
      modelDirective:
        `Blocked: the user asked to CREATE a new ${intent.entity}` +
        (intent.fields?.name ? ` ("${intent.fields.name}")` : "") +
        `, not to update an existing record. ` +
        (want ? `Call ${want} instead. ` : "") +
        `If a record with that name already exists and creating a duplicate would be wrong, ASK the user which they want — do not update on your own.`,
      userMessage: `You asked me to create that, but a similar record already exists. Do you want a new one, or should I update the existing record?`,
    };
  }

  // ── 3. Correction silently upgraded to create ─────────────────────────────
  // The user corrected a value ("wait that gas was actually $72.50") or
  // asked for an edit, and nothing in the message asks for a new record. A
  // create tool here writes a SECOND row next to the one being corrected
  // (QA 2026-09-18 F-20). The update tool is the only legitimate call.
  if (
    actualOperation === "create" &&
    sameEntity.length > 0 &&
    sameEntity.every((i) => i.operation === "update") &&
    hasExplicitUpdateIntent(normalized.message)
  ) {
    const intent = sameEntity[0];
    const want = UPDATE_TOOL_FOR[intent.entity];
    return {
      mismatchType: "update_upgraded_to_create",
      tool: toolName,
      expectedEntity: intent.entity,
      actualEntity,
      expectedOperation: "update",
      actualOperation,
      modelDirective:
        `Blocked: the user is correcting or updating an existing ${intent.entity}, not adding a new one. ` +
        (want ? `Call ${want} on the record from the previous turn instead. ` : "") +
        `Never create a second record for a correction.`,
      userMessage: `I read that as a correction to the existing ${intent.entity}, so I didn't add a new one. Tell me which record to change if I got that wrong.`,
    };
  }

  return null;
}

// ── 7. Turn scoping: don't re-execute old requests ──────────────────────────

/** Words too common to identify a record. */
const STOPWORDS = new Set([
  "the", "a", "an", "my", "our", "your", "his", "her", "their", "for", "to", "of",
  "and", "or", "with", "at", "on", "in", "it", "is", "was", "me", "i", "new",
  "create", "add", "make", "set", "log", "day", "daily", "week", "weekly",
]);

function tokenize(text: unknown): string[] {
  return String(text ?? "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .split(/\s+/)
    .filter((t) => t.length >= 3 && !STOPWORDS.has(t));
}

/** The name/title a tool call is about, from whichever field carries it. */
export function toolTargetLabel(input: Record<string, any> | undefined | null): string {
  if (!input || typeof input !== "object") return "";
  for (const key of ["name", "title", "trackerName", "description", "key", "query"]) {
    const v = (input as any)[key];
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return "";
}

/**
 * Is this tool call a REPLAY of an earlier user message rather than work for
 * the current one?
 *
 * True only when ALL of these hold, which makes false positives very hard:
 *   - the call names a target at all;
 *   - none of that target's distinctive words appear in the current message;
 *   - they DO appear in an earlier user message in this conversation;
 *   - the current message contains no back-reference ("do it again", "delete
 *     that one") that would legitimately point at older context.
 *
 * "Create a habit to walk the dog" followed later by "Create an asset for my
 * Dodge Ram" → a create_habit("Walk the Dog") call on the second turn is
 * replay. A create_profile("Dodge Ram 2025") call is not.
 */
export function isStaleTurnReplay(
  toolInput: Record<string, any> | undefined | null,
  currentMessage: string,
  priorUserMessages: string[],
): boolean {
  const label = toolTargetLabel(toolInput);
  if (!label) return false;
  if (hasBackReference(currentMessage)) return false;

  const labelTokens = tokenize(label);
  if (labelTokens.length === 0) return false;

  const currentTokens = new Set(tokenize(currentMessage));
  // Any overlap with the current message means this call is about THIS turn.
  if (labelTokens.some((t) => currentTokens.has(t))) return false;

  // Every distinctive word of the target must be traceable to an older turn —
  // otherwise the model invented a name and that is a different problem.
  const priorTokens = new Set(priorUserMessages.flatMap(tokenize));
  return labelTokens.every((t) => priorTokens.has(t));
}

/**
 * Should the turn-scope gate refuse this call as a replay of an earlier
 * message?
 *
 * NEVER for an entry log. Regression (2026-11-09): "Weight 182.4, slept 7.5
 * hours, ran 3.2 miles in 28 minutes, and played basketball for an hour"
 * logged weight and basketball but REFUSED sleep and running as "previously
 * handled" — the tracker names ("Sleep", "Running") are not the words the
 * user typed ("slept", "ran"), and both words were in an earlier message. A
 * log is a new data point every time: the user logs sleep every day, may
 * have deleted yesterday's entry and be entering it again, and refusing it
 * loses their data. Exact re-sends seconds apart are still caught by the
 * log tool's own moments-ago dedup, which keeps one entry and says so.
 *
 * Never for an update either: a correction names a record from an earlier
 * message by definition ("oops, it was actually $45").
 */
export function isStaleReplayCall(
  toolName: string,
  toolInput: Record<string, any> | undefined | null,
  currentMessage: string,
  priorUserMessages: string[],
): boolean {
  if (toolName === "log_tracker_entry") return isStaleTrackerLogReplay(toolInput, currentMessage, priorUserMessages);
  if (isEntryAppendTool(toolName)) return false;
  if (toolOperation(toolName) === "update") return false;
  return isStaleTurnReplay(toolInput, currentMessage, priorUserMessages);
}

// Past tenses a tracker's name does not share four letters with.
const IRREGULAR_ROOTS: Record<string, string> = {
  ran: "run", swam: "swim", slept: "sleep", ate: "eat", drank: "drink",
  rode: "ride", went: "go", took: "take", had: "have", smoked: "smok",
  peed: "pee", lifted: "lift", biked: "bike", hiked: "hike", meditated: "medi",
};

/** A word's root for matching: its first four letters, singular. */
function root(word: string): string {
  const w = IRREGULAR_ROOTS[word] ?? word;
  return w.replace(/s$/, "").slice(0, 4);
}

function numbersIn(text: string): Set<number> {
  const out = new Set<number>();
  for (const m of String(text ?? "").matchAll(/\d+(?:\.\d+)?/g)) out.add(Number(m[0]));
  return out;
}

/**
 * Is this tracker LOG a replay of an earlier message?
 *
 * Regression (2026-12-01, production): "Log bathroom visit", then four
 * minutes later "Spent $50 on Apple repair" — the second turn logged the
 * expense AND a second bathroom visit (the model re-ran the earlier request).
 *
 * A log is a new data point every time, so this is much narrower than the
 * create rule (see the 2026-11-09 regression above: "slept 7.5 hours, ran
 * 3.2 miles" must log Sleep and Running). It refuses only when ALL hold:
 *   - the log carries at least one number, and NONE of its numbers is in the
 *     current message;
 *   - no word of the tracker's name shares a root with the current message
 *     ("slept" ~ Sleep, "ran" ~ Running, "visit" ~ Visits);
 *   - every word of the tracker's name has a root in an earlier user message;
 *   - the current message has no back-reference ("do that again", "log it").
 */
export function isStaleTrackerLogReplay(
  toolInput: Record<string, any> | undefined | null,
  currentMessage: string,
  priorUserMessages: string[],
): boolean {
  const label = toolTargetLabel(toolInput);
  if (!label) return false;
  if (hasBackReference(currentMessage)) return false;
  const values = (toolInput as any)?.values;
  const nums = values && typeof values === "object"
    ? Object.values(values).filter((v): v is number => typeof v === "number" && Number.isFinite(v))
    : [];
  if (nums.length === 0) return false;
  const current = numbersIn(currentMessage);
  if (nums.some((n) => current.has(n))) return false;
  const labelRoots = tokenize(label).map(root);
  if (labelRoots.length === 0) return false;
  const matches = (r: string, roots: string[]) => roots.some((x) => x.startsWith(r) || r.startsWith(x));
  const currentRoots = tokenize(currentMessage).map(root);
  if (labelRoots.some((r) => matches(r, currentRoots))) return false;
  const priorRoots = priorUserMessages.flatMap(tokenize).map(root);
  return labelRoots.every((r) => matches(r, priorRoots));
}

// ── One request, one record ─────────────────────────────────────────────────

/** A create this turn already performed. */
export interface TurnCreate {
  tool: string;
  entity: IntentEntity;
  /** Determiner-free, punctuation-free, lowercased name. */
  key: string;
  /** Owner scope key ("" = the user's own record). Bob's and Robert's
   *  same-named records are different records. */
  owner: string;
}

/**
 * Name key for same-turn duplicate detection. Drops the determiners and
 * punctuation that let one request produce two records: "my MacBook Pro m4"
 * and "MacBook Pro M4" are the same laptop.
 */
export function createNameKey(label: string): string {
  return String(label ?? "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .replace(/\b(?:my|our|the|a|an)\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * WHOSE record this call is about. Two people can own records with the same
 * name — Bob has a Running tracker, Robert has a Running tracker, and neither
 * is a duplicate of the other. The owner scope is part of the identity, so a
 * second create under a DIFFERENT owner is never fan-out.
 *
 * Empty string = the user's own (unscoped) record.
 */
export function ownerScopeKey(input: Record<string, any> | undefined | null): string {
  if (!input || typeof input !== "object") return "";
  for (const key of ["forProfile", "profileName", "ownerName", "owner", "forPerson"]) {
    const v = (input as any)[key];
    if (typeof v === "string" && v.trim()) return createNameKey(v);
  }
  return "";
}

/**
 * Tools whose name matches /^(log_|add_|journal_entry|...)/ — so `toolOperation`
 * calls them creates — but which APPEND AN ENTRY to an existing parent record
 * rather than creating a record of their own.
 *
 * These are exempt from the one-record-per-turn guard. Two entries on one
 * tracker in a single turn is the normal case, not fan-out: "Bob and I both
 * went running" is two runs on the Running tracker, and "124/78, then 130/80
 * an hour later" is two blood-pressure readings. Refusing the second one loses
 * the user's data and there is nothing wrong to protect them from.
 */
const ENTRY_APPEND_TOOLS = new Set([
  "log_tracker_entry",
  "log_medication_dose",
  "skip_medication_dose",
  "log_income",
  "log_expected_paycheck",
  "add_liability_payment",
  "add_liability_charge",
  "journal_entry",
  "append_journal_entry",
]);

/** Does this tool append an entry (a log, a dose, a payment) rather than create a record? */
export function isEntryAppendTool(toolName: string): boolean {
  return ENTRY_APPEND_TOOLS.has(toolName);
}

/**
 * Has this turn already created this exact thing?
 *
 * Regression (2026-08-09): "Create a profile for my MacBook Pro m4" ran
 * create_profile TWICE — once as an asset named "MacBook Pro M4", once as a
 * person named "my MacBook Pro m4" — and the user got two records from one
 * request. A create request produces ONE record.
 *
 * Matched on the NAME, not on the entity alone, so "add my cat Luna and my dog
 * Rex" (two creates, two names) is untouched. Only a second create of the
 * SAME name on a compatible entity is refused.
 */
export function findDuplicateCreateInTurn(
  toolName: string,
  input: Record<string, any> | undefined | null,
  priorCreates: TurnCreate[],
  /**
   * How many records of this name the user's message itself asks for. One by
   * default; "Two coffees, $5 each" allows two "Coffee" expenses
   * (shared/expense-each.ts expenseRepeatAllowance) and the third is refused
   * like any other fan-out — the model's own double call stays caught.
   */
  opts: { allowedSameName?: number } = {},
): TurnCreate | null {
  if (toolOperation(toolName) !== "create") return null;
  if (ENTRY_APPEND_TOOLS.has(toolName)) return null;
  const entity = TOOL_INTENT_ENTITY[toolName];
  if (!entity) return null;
  const key = createNameKey(toolTargetLabel(input));
  if (!key) return null;
  const owner = ownerScopeKey(input);
  const same = priorCreates.filter(
    (c) => c.key === key && c.owner === owner && areEntitiesCompatible(c.entity, entity),
  );
  const allowed = Math.max(1, Math.floor(opts.allowedSameName ?? 1));
  return same.length >= allowed ? same[0] : null;
}

export function recordTurnCreate(toolName: string, input: Record<string, any> | undefined | null): TurnCreate | null {
  if (toolOperation(toolName) !== "create") return null;
  if (ENTRY_APPEND_TOOLS.has(toolName)) return null;
  const entity = TOOL_INTENT_ENTITY[toolName];
  const key = createNameKey(toolTargetLabel(input));
  if (!entity || !key) return null;
  return { tool: toolName, entity, key, owner: ownerScopeKey(input) };
}

export function duplicateCreateViolation(toolName: string, label: string, prior: TurnCreate): RoutingViolation {
  const entity = TOOL_INTENT_ENTITY[toolName] ?? "unknown";
  return {
    mismatchType: "duplicate_create_in_turn",
    tool: toolName,
    expectedEntity: prior.entity,
    actualEntity: entity,
    expectedOperation: "create",
    actualOperation: "create",
    modelDirective:
      `Blocked: you already created "${label}" in this turn with ${prior.tool}, for the same owner. ` +
      `One request creates ONE record — do not create it a second time under a different type or spelling. ` +
      `If you need to add details to it, call the matching update tool instead. ` +
      `(This is scoped to one owner: the same name for a DIFFERENT person is a different record and is allowed, ` +
      `so set forProfile and call again rather than telling the user to resend.)`,
    // Silent: the first create's card already tells the user it exists.
    userMessage: "",
  };
}

/**
 * The sentence did not report this (shared/not-reported.ts): the user said it
 * did NOT happen, or it happened to someone else. Nothing is written; the
 * model is told why and answers the user in its own words.
 */
/**
 * The write names an owner the message does not give it — the open dashboard,
 * the wrong half of "she played golf, I ran", or a "she" that could be two
 * people. The directive is shared/profile-attribution's own words.
 */
export function attributionViolation(toolName: string, directive: string): RoutingViolation {
  const entity = TOOL_INTENT_ENTITY[toolName] ?? "unknown";
  return {
    mismatchType: "attribution",
    tool: toolName,
    expectedEntity: entity,
    actualEntity: entity,
    expectedOperation: toolOperation(toolName),
    actualOperation: toolOperation(toolName),
    modelDirective: directive,
    userMessage: "",
  };
}

export function notReportedViolation(toolName: string, reason: "denied" | "someone_else"): RoutingViolation {
  const entity = TOOL_INTENT_ENTITY[toolName] ?? "unknown";
  return {
    mismatchType: "not_reported",
    tool: toolName,
    expectedEntity: entity,
    actualEntity: entity,
    expectedOperation: "read",
    actualOperation: toolOperation(toolName),
    modelDirective: reason === "denied"
      ? "Not recorded: the user's message says this did NOT happen (\"I didn't …\"). Do not log it and do not create a tracker, habit or expense for it. Acknowledge briefly in one sentence; do not ask a follow-up question."
      : "Not recorded: this message is about SOMEONE ELSE, not the user, and that person has no profile here. Do not file it under the user. Say in one sentence that it was not recorded because it is theirs, and that you can track it for them if the user asks you to create a profile for that person.",
    userMessage: "",
  };
}

export function staleReplayViolation(toolName: string, label: string): RoutingViolation {
  const entity = TOOL_INTENT_ENTITY[toolName] ?? "unknown";
  return {
    mismatchType: "stale_turn_replay",
    tool: toolName,
    expectedEntity: entity,
    actualEntity: entity,
    expectedOperation: toolOperation(toolName),
    actualOperation: toolOperation(toolName),
    modelDirective:
      `Blocked: "${label}" belongs to an EARLIER message in this conversation and was already handled. ` +
      `Respond only to the user's current message — do not re-run past requests.`,
    userMessage: "",
  };
}

/**
 * A message that states something NEW ("lunch with Sam tomorrow at noon") must
 * not re-date an event or task that already exists; the model reaches for
 * update because a same-titled record is in its context.
 */
export function movedExistingViolation(toolName: string, label: string): RoutingViolation {
  const entity = TOOL_INTENT_ENTITY[toolName] ?? "unknown";
  return {
    mismatchType: "new_statement_moved_existing",
    tool: toolName,
    expectedEntity: entity,
    actualEntity: entity,
    expectedOperation: "create",
    actualOperation: "update",
    modelDirective:
      `Blocked: the user did not ask to move or change the existing "${label}" — their message states a NEW one. ` +
      `Leave the existing record exactly as it is and CREATE the new one (create_event / create_task) with the date and time in this message; ` +
      `a same-titled record on another day is a different record. If you truly cannot tell whether they mean a new one or a change, ask one short question and call nothing.`,
    userMessage: "",
  };
}
