// shared/extraction-actions.ts — from meaning to a reviewable plan of writes.
// =============================================================================
//
// The second half of the document pipeline:
//
//   Document → Extract → Understand → Identify Entities → Identify
//   Relationships → Classify Facts → [Infer Actions → Resolve Existing Records
//   → Validate] → Present Review → Save
//                  └──────────── this file ────────────┘
//
// `shared/semantic-document.ts` carries a reasoner's answer about what a
// document MEANS. This module turns that answer into what will HAPPEN, and it
// is deliberately the deterministic half of the split:
//
//   A model reasons. Deterministic code holds the invariants.
//
// The invariants, each of which exists because the alternative is a specific
// kind of wrong record in the user's data:
//
//   • Every fact has a SUBJECT (never "whatever profile was selected").
//   • Resolution precedes creation — CREATE is the last option, not the first.
//   • One recurrence produces exactly ONE financial record. Its appearances
//     under the asset, in Finance, on the Calendar and on the Dashboard are
//     VIEWS over that record, reached by links, never copies.
//   • A date reaches the calendar only if the rule engine agrees it is
//     actionable. A model may not talk a signature date onto the calendar.
//   • A `stable` fact that disagrees with stored data is a CONFLICT to surface,
//     never a silent overwrite.
//   • A derived number is labelled as derived and never presented as printed.
//   • Confidence controls automation, not retention: a low-confidence value is
//     kept and ASKED about rather than routed by a guess.
//
// There is not one document type in this file. Insurance, receipts, leases,
// prescriptions and deeds are fixtures for this engine, not branches in it.
//
// Pure: no I/O, no clock beyond an injected `today`. Pinned by
// tests/extraction-actions.test.ts and the fixture suite that runs the same
// invariants over every document type.
// =============================================================================

import {
  type SemanticDocument,
  type SemanticEntity,
  type SemanticEntityKind,
  type SemanticFact,
  type SemanticRole,
  type RecurrencePattern,
  type SemanticRelationship,
  confidenceTier,
  entityByRef,
  recurrenceAmounts,
  CONFIDENCE_MEDIUM,
} from "./semantic-document";
import { type ExtractionDestination, type ExtractionItem, personFieldScope } from "./extraction-destinations";
import {
  classifyDateField, ruleTypeLabel, isAlertDateRule, isDocumentAttentionRule,
  dateRuleAlertWords, rulesFromDocuments, normalizeFieldKey, bareDateOf,
  CALENDAR_OPT_OUT_KEY, type DateRuleType,
} from "./date-rules";
import { normalizeDateString } from "./extraction-normalize";
import {
  classifyFinancialDocKind, inferFinancialStatus, isFinancialStatus,
  type FinancialStatus,
} from "./financial-status";
import { rankByName, sameEntityName } from "./entity-resolution";
import { trackerIdentityKey } from "./tracker-identity";
import { derivePeriodDeadlines } from "./period-deadlines";
import { detectTrackable } from "./trackable-values";
import {
  classifyDocumentPurpose, readTransaction, trackerVerdict, isTransactional, PURPOSE_CONFIDENT,
  type PurposeReading, type TransactionReading,
} from "./document-purpose";
import { isDateRow } from "./extraction-sections";
import {
  type ActionKind,
  ACTION_KIND_LABEL,
  DATE_RULE_WORD,
  classifyActionKind,
} from "./action-kinds";
import { findCompatibleTracker } from "./tracker-identity";
import {
  entityFamily, destinationsForFamily, canonicalFieldName, matchConcept,
  identifyingConcepts, identifiersAgree, FAMILY_LABEL, type EntityFamily,
} from "./entity-shape";

// ─── Operations ──────────────────────────────────────────────────────────────

/**
 * What happens to the target record. Creation is deliberately last in this
 * list and last in the resolver's preference order: a document that mentions a
 * house the app already knows about must UPDATE that house, not mint a second.
 */
export type ActionOperation =
  | "UPDATE" | "APPEND" | "LINK" | "MERGE" | "CREATE" | "RECORD" | "NO_ACTION";

export const OPERATION_LABEL: Record<ActionOperation, string> = {
  UPDATE: "Update",
  APPEND: "Add to",
  LINK: "Link",
  MERGE: "Merge into",
  CREATE: "Create",
  RECORD: "Record",
  NO_ACTION: "Keep on document",
};

// ─── Targets ─────────────────────────────────────────────────────────────────

export type TargetKind =
  | "profile" | "obligation" | "expense" | "income" | "event" | "task"
  | "tracker" | "note" | "document" | "relationship" | "liability_payment"
  // Neither is an entity: a journal entry is a dated record of something that
  // happened, a habit is a repeating practice. Both are ordinary records, so
  // neither is caught by ENTITY_TARGET_KINDS below.
  | "journal" | "habit"
  | "none";

/**
 * The record an action writes to.
 *
 * `id` present  → an existing record was resolved; the action updates it.
 * `id` absent   → either a genuinely new record (an obligation this document
 *                 establishes) or an entity we could not place, in which case
 *                 the action is degraded to `reference` and asks the user.
 */
export interface TargetRef {
  kind: TargetKind;
  id?: string | null;
  /** What the review row prints: "Property: 123 Evergreen Ln". */
  name: string;
  /** Profile type when kind is "profile" — property, person, liability… */
  profileType?: string;
  /** The registry's finer type key ("mortgage", "boat"), when the record has one. */
  typeKey?: string;
  /** Namespaced group within `profile.fields` ("insurance", "loan"). */
  group?: string;
  matchConfidence?: number;
  /** Why we think this is the record: "policyNumber exact", "name fuzzy 0.7". */
  matchReason?: string;
  /** The semantic entity this target came from. */
  entityRef?: string;
}

// ─── Warnings ────────────────────────────────────────────────────────────────

export type ActionWarningCode =
  | "stable_field_conflict"   // a value that should not change, changed
  | "value_conflict"          // a changeable value differs from what is stored
  | "date_incoherent"         // dates that cannot all be true at once
  | "amount_mismatch"         // a total that does not match its parts
  | "duplicate_record"        // a record like this already exists
  | "double_count"            // this would count one real-world fact twice
  | "unresolved_target"       // we could not find the record this is about
  | "low_confidence"          // we are not sure what this represents
  | "derived_value";          // this number was calculated, not printed

export interface ActionWarning {
  code: ActionWarningCode;
  message: string;
  /** true → the action starts UNTICKED and waits for a human. */
  blocking: boolean;
  /** For conflicts: what is stored now, and what the document says. */
  existing?: unknown;
  incoming?: unknown;
  field?: string;
}

// ─── Actions ─────────────────────────────────────────────────────────────────

/**
 * Why an inferred action cannot be saved.
 *
 * These are NOT errors and they are NOT reasons to hide the action. The user
 * asked for every valid consequence to be inferred and shown; a consequence
 * with nowhere to go is still worth seeing, and saying so plainly is more
 * useful than silently dropping it or — far worse — forcing it into a record
 * that means something else.
 */
export type UnsupportedReasonCode =
  | "would_create_entity"     // creating a profile/asset/liability is never allowed
  | "no_record_type"          // the app has no record that means this
  | "no_matching_record"      // it would update something we could not find
  | "not_a_ledger_event";     // a projection or quote, not a transaction

export interface ProposedAction {
  id: string;
  operation: ActionOperation;
  destination: ExtractionDestination;
  destinationOptions: ExtractionDestination[];
  target: TargetRef;
  roles: SemanticRole[];
  /** "Create recurring obligation — $1,672/yr". */
  title: string;
  /** "Frequency: yearly · next 06/01/2026". */
  detail?: string;
  /** The semantic facts behind this — the relationship, made visible. */
  factIds: string[];
  /** The raw extraction rows behind those facts — the evidence. */
  itemIds: string[];
  payload: Record<string, any>;
  /** Did the document SAY this, or does it merely justify it? */
  origin: "stated" | "implied" | "manual";
  selected: boolean;
  confidence: number;
  warnings: ActionWarning[];
  /** Write ordering: entities, then records, then links, then dates. */
  stage: 1 | 2 | 3 | 4;
  /** Idempotency. Two runs over one document produce the same key. */
  dedupeKey: string;

  /**
   * Can this actually be written?
   *
   * False means the engine understood the consequence and has nowhere
   * compatible to put it. The row still renders — with its reason, and with
   * Save disabled — because "I worked out that this is a refund and this app
   * has no refund record" is real information, and quietly inventing an
   * expense instead would be a lie the user only finds later.
   */
  savable: boolean;
  unsupportedCode?: UnsupportedReasonCode;
  /** Shown on the row: "No save destination — this app has no refund record." */
  unsupportedReason?: string;
  /**
   * Exactly what record this will create or change, in the app's own words —
   * "Expense · $84.19 · housing", "Liability payment against Cascade Auto Loan".
   * Shown BEFORE the user saves, so Save is never a surprise.
   */
  writesLabel?: string;

  /**
   * What KIND of action this is, in the app's own vocabulary — "Create
   * recurring calendar rule", "Append value to existing tracker". The
   * destination/operation pair is how the engine thinks; this is what the rail
   * prints, so the user can see at a glance which of the named actions they are
   * being offered. See shared/action-kinds.
   */
  kind: ActionKind;
  kindLabel: string;

  /**
   * Everything this ONE action will cause, downstream effects included, in the
   * order it happens: "Save Expiration Date: Apr 5, 2027 on Honda CR-V",
   * "Create expiration rule", "Show on Calendar", "Notify before it expires".
   *
   * User directive 2026-09-22: "Suggested Actions should answer one simple
   * question: exactly what will this document change in my app?" A date action
   * used to read as one line while a rule, a calendar entry, an Upcoming row and
   * a bell alert all followed from it unseen. Each effect listed here is one
   * the app really performs, worked out by the same predicates the surfaces use
   * (shared/date-rules), so the list cannot promise what never happens.
   */
  effects?: ActionEffect[];
}

export type ActionEffectKind =
  | "save_date" | "update_date" | "no_change" | "keep_on_document"
  | "date_rule" | "calendar" | "event" | "upcoming" | "notification";

export interface ActionEffect {
  kind: ActionEffectKind;
  label: string;
}

// ─── The partition: what a row's data owes to the action that cites it ───────

/** Destinations whose own write IS the storage of the rows they cite. */
const STORAGE_DESTINATIONS: ReadonlySet<ExtractionDestination> = new Set([
  "profile", "entity_field", "entity_record", "structured_append",
]);

/**
 * Does this action itself persist its rows' values?
 *
 * THE RULE THIS ENFORCES (user directive, 2026-08-26): "facts get saved;
 * actions get performed. The same fact may be both saved as structured data and
 * used by one or more actions." A row must be withheld from the data path ONLY
 * when a selected action already performs that exact write — otherwise the two
 * paths would write the same fact twice.
 *
 * It is false for tracker, expense, obligation, income, task and link actions:
 * those are CONSEQUENCES of a fact, not its storage. Ticking "append 185 lb to
 * the Weight tracker" used to delete `weight` from the profile, because the row
 * was withheld from the data path and the tracker executor writes no fields.
 * Deselecting an action can therefore never cost the user their data, and
 * selecting one can never move a fact out of its home.
 */
export function actionStoresItem(
  action: Pick<ProposedAction, "destination" | "operation" | "payload">,
  item?: Pick<ExtractionItem, "destination">,
): boolean {
  if (action.operation === "NO_ACTION") return false;
  if (STORAGE_DESTINATIONS.has(action.destination)) return true;
  // These two write fields only when the payload actually carries them — a
  // date derived ONTO a record, a balance that is both a field and a series.
  if (action.destination === "profile_tracker" || action.destination === "calendar") {
    return Boolean(action.payload?.fields && action.payload?.profileId);
  }
  // The loose path would otherwise create the same record this action creates:
  // a note action plus a row routed to "note" is two notes.
  return Boolean(item && item.destination === action.destination);
}

/**
 * Does the plan carry the document's transaction — the one expense or income
 * card built by shared/document-purpose? Then the upload's own
 * `pendingFinancial.expense` proposal is the same money again and must never
 * be sent (or written) beside it. One rule for the review page, the chat pane
 * and the confirm route.
 */
export function planOwnsTransaction(
  actions: readonly Pick<ProposedAction, "destination" | "payload">[] | undefined | null,
): boolean {
  return Array.isArray(actions) && actions.some((a) => a?.payload?.transaction === true
    && (a.destination === "expense" || a.destination === "income"));
}

/**
 * The rows a SELECTED action already stores — the one partition rule, shared by
 * the review page, the inline chat pane and the confirm route so all three
 * agree about what has already been written.
 */
export function itemsClaimedByActions(
  actions: readonly Pick<ProposedAction, "destination" | "operation" | "payload" | "selected" | "itemIds">[],
  items: readonly Pick<ExtractionItem, "id" | "destination">[],
): Set<string> {
  const byId = new Map(items.map((i) => [String(i.id), i]));
  const claimed = new Set<string>();
  for (const a of actions || []) {
    if (!a || a.selected === false) continue;
    for (const id of a.itemIds || []) {
      const key = String(id);
      if (actionStoresItem(a, byId.get(key))) claimed.add(key);
    }
  }
  return claimed;
}

/**
 * What an action builder returns. `destinationOptions`, `savable`,
 * `writesLabel` and the action's `kind`/`kindLabel` are filled in by the single
 * `push` gate, so no builder can accidentally declare itself savable, or name
 * itself something the vocabulary does not contain — both decisions are made in
 * one place.
 */
export type PushInput =
  Omit<ProposedAction, "destinationOptions" | "savable" | "writesLabel" | "kind" | "kindLabel">
  & {
    destinationOptions?: ExtractionDestination[];
    savable?: boolean;
    writesLabel?: string;
  };

export interface ActionGroup {
  destination: ExtractionDestination;
  label: string;
  actions: ProposedAction[];
}

export interface PlanWarning {
  code: string;
  message: string;
}

export interface DocumentUnderstanding {
  documentType: string;
  primarySubject?: TargetRef;
  relatedEntities: TargetRef[];
  summary: string;
  confidence: number;
  /** "Annual premium · yearly · next 06/01/2026" — the recurrences in one line. */
  recurrenceSummary?: string;
  /**
   * What the document is FOR and which modules it may feed
   * (shared/document-purpose). The review shows only these modules.
   */
  purpose?: PurposeReading;
}

export interface ActionPlan {
  understanding: DocumentUnderstanding;
  actions: ProposedAction[];
  groups: ActionGroup[];
  /** The raw rows, annotated with roles/subject/action links. */
  items: ExtractionItem[];
  warnings: PlanWarning[];
  /** Rows the engine could not interpret — asked about, never guessed at. */
  unresolvedItemIds: string[];
}

// ─── The index of what already exists ────────────────────────────────────────

export interface IndexedProfile {
  id: string;
  type: string;              // ProfileType
  typeKey?: string;
  name: string;
  fields?: Record<string, any>;
}

export interface IndexedObligation {
  id: string;
  name: string;
  category?: string;
  amount?: number;
  frequency?: string;
  linkedAssetId?: string | null;
  linkedLiabilityId?: string | null;
  linkedDocumentId?: string | null;
  linkedProfiles?: string[];
  fields?: Record<string, any>;
}

export interface IndexedExpense {
  id: string;
  description?: string;
  amount?: number;
  date?: string;
  linkedProfiles?: string[];
}

export interface IndexedTracker {
  id: string;
  name: string;
  unit?: string;
  category?: string;
  /** Which records this tracker belongs to. Used to scope identity by entity. */
  linkedProfiles?: string[];
}

export interface IndexedLink {
  from: string;
  to: string;
  type: string;
}

/**
 * A snapshot of the records an action could target. Built once on the server
 * and shipped with the extraction so the CLIENT can re-run the planner as the
 * user edits values and get the identical answer — the same trick
 * `extractionDateRows` already uses. Nothing here is written to; it is read
 * evidence for resolution.
 */
export interface EntityIndex {
  profiles: IndexedProfile[];
  obligations: IndexedObligation[];
  expenses: IndexedExpense[];
  trackers: IndexedTracker[];
  links: IndexedLink[];
}

export function emptyEntityIndex(): EntityIndex {
  return { profiles: [], obligations: [], expenses: [], trackers: [], links: [] };
}

// ─── Entity kind ↔ profile type ──────────────────────────────────────────────

/**
 * Which stored profile types can hold a given semantic entity.
 *
 * `organization` and `business` map to NOTHING on purpose: the carrier that
 * issued a policy and the clinic that ran a lab are real entities in the
 * document and are worth naming, but they are not records this app keeps. Their
 * facts attach to the subject they describe, as a namespaced group (below).
 */
const KIND_TO_PROFILE_TYPES: Record<SemanticEntityKind, string[]> = {
  person: ["self", "person"],
  property: ["property", "asset"],
  vehicle: ["vehicle", "asset"],
  pet: ["pet"],
  asset: ["asset", "property", "vehicle", "investment"],
  liability: ["liability", "loan"],
  account: ["account", "investment"],
  investment: ["investment", "account"],
  business: [],
  organization: [],
};

/**
 * The `profile.fields` group a third-party entity's facts land in, chosen from
 * the RELATIONSHIP rather than from the document type.
 *
 * This is an adapter between two universal vocabularies — the relationship
 * types in semantic-document.ts and the nested groups
 * `shared/profile-field-identity.ts` already promotes — not a per-document
 * rule. An insurer reached by `insured_by` writes `insurance.*` whether the
 * page was a homeowners declaration, a pet policy or a travel certificate.
 */
/**
 * Target kinds that ARE a stored entity — a profile, and therefore also an
 * asset, a liability or a recurring bill, since this app models all of them as
 * profiles discriminated by type. Creating any of these from a document is
 * forbidden; see the gate in `push`.
 */
const ENTITY_TARGET_KINDS: ReadonlySet<string> = new Set(["profile", "obligation"]);

/** Profile types that carry debt terms — a payment amount, a rate, a balance. */
const LIABILITY_PROFILE_TYPES: ReadonlySet<string> = new Set(["liability", "loan"]);

const RELATIONSHIP_TO_GROUP: Partial<Record<SemanticRelationship["type"], string>> = {
  insured_by: "insurance",
  insures: "insurance",
  covers: "insurance",
  financed_by: "loan",
  finances: "loan",
  owes: "loan",
  held_in: "finance",
  employed_by: "personal",
  treats: "health",
  prescribed: "health",
};

// ─── Small helpers ───────────────────────────────────────────────────────────

const alnum = (s: unknown) => String(s ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
const slug = (s: unknown) =>
  String(s ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "x";

/** A short, stable, order-independent digest. Same inputs → same key, always. */
function stableKey(parts: Array<string | number | undefined | null>): string {
  const s = parts.map((p) => String(p ?? "")).join("|");
  // FNV-1a: tiny, dependency-free, and deterministic across server and client —
  // which is what makes a dedupeKey computed in the browser match the one the
  // confirm route checks against.
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(36);
}

const money = (n: number): string =>
  `$${Math.round(n * 100) / 100 === Math.round(n) ? n.toLocaleString("en-US") : n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

const CADENCE_WORD: Record<string, string> = {
  daily: "daily", weekly: "weekly", biweekly: "every 2 weeks", monthly: "monthly",
  quarterly: "quarterly", semiannual: "twice a year", yearly: "yearly",
  per_installment: "per installment",
};

/**
 * Cadence → the `recur:` tag vocabulary a repeating TASK uses
 * (shared/recurrence). Only the frequencies tasks actually support appear;
 * anything else falls back to the nearest one a task can express, because a
 * task that repeats slightly wrong still beats no task at all.
 */
const CADENCE_TO_TASK_RECURRENCE: Record<string, string> = {
  daily: "daily", weekly: "weekly", biweekly: "weekly", monthly: "monthly",
  quarterly: "monthly", semiannual: "yearly", yearly: "yearly",
  per_installment: "monthly",
};

/**
 * How many days of warning a recurrence deserves.
 *
 * One number, not a list of intervals: the app escalates every date through a
 * single attention ladder (shared/attention — overdue, within 7 days,
 * upcoming), so the ladder already provides the "warn me as it approaches"
 * behaviour. This sets the one knob that is genuinely per-record — how far out
 * it starts mattering — and a yearly renewal deserves far more notice than a
 * monthly bill.
 */
function leadDaysFor(p: RecurrencePattern): number {
  switch (p.cadence) {
    case "yearly": return 30;
    case "semiannual": return 21;
    case "quarterly": return 14;
    case "monthly": return 5;
    default: return 3;
  }
}

/** Map our cadence vocabulary onto the Obligation frequency enum. */
const CADENCE_TO_FREQUENCY: Record<string, string> = {
  daily: "weekly",           // no daily bills in the schema; weekly is the floor
  weekly: "weekly", biweekly: "biweekly", monthly: "monthly",
  quarterly: "quarterly", semiannual: "quarterly", yearly: "yearly",
  per_installment: "monthly",
};

// ─── Resolution ──────────────────────────────────────────────────────────────

export interface ResolutionOutcome {
  target: TargetRef;
  /** Absent when nothing plausible was found. */
  matched: boolean;
}

/**
 * Find the existing record a semantic entity names.
 *
 * The ladder, strongest first:
 *   1. A shared IDENTIFIER — VIN, policy number, loan number, account last-4.
 *      Exact on alnum-stripped strings. This is the only rung that is not a
 *      guess, which is why it runs before names: "Pinnacle Home Loans" is fuzzy
 *      and a loan number is not.
 *   2. Exact normalized NAME within a compatible profile type.
 *   3. Fuzzy name, through the same `rankByName` ladder chat uses to resolve
 *      "my Honda", scored down so it lands in the medium tier and gets flagged.
 *
 * Nothing above 0.6 is treated as found. Below that the caller degrades the
 * action to `reference` and asks — a wrong record written is worse than a
 * question asked.
 */
export function resolveEntity(entity: SemanticEntity, index: EntityIndex): ResolutionOutcome {
  const allowed = KIND_TO_PROFILE_TYPES[entity.kind] ?? [];
  const base: TargetRef = {
    kind: "profile",
    name: entity.name,
    entityRef: entity.ref,
    profileType: allowed[0],
  };
  const withType = (p: IndexedProfile) => ({ profileType: p.type, typeKey: p.typeKey });

  if (allowed.length === 0) {
    // An issuer or a counterparty. Real, named, and not a record we keep.
    return { target: { ...base, kind: "none", id: null, matchConfidence: 0, matchReason: "not a stored record kind" }, matched: false };
  }

  const candidates = index.profiles.filter((p) => allowed.includes(p.type));

  // 1 ── identifiers
  const wanted = Object.entries(entity.identifiers || {})
    .map(([k, v]) => [alnum(k), alnum(v)] as const)
    .filter(([, v]) => v.length >= 4);           // "1", "A" are not identifiers
  if (wanted.length > 0) {
    for (const p of candidates) {
      const fields = p.fields || {};
      const haystack = new Map<string, string>();
      for (const [k, v] of Object.entries(fields)) {
        if (v === null || v === undefined || typeof v === "object") continue;
        haystack.set(alnum(k), alnum(v));
      }
      for (const [key, val] of wanted) {
        // Match the identifier's VALUE anywhere on the record, and prefer a
        // same-named field. A policy number stored under `policyNumber` or
        // `insurance.policyNumber` is the same evidence either way.
        for (const [hk, hv] of haystack) {
          if (hv !== val) continue;
          const strongKey = hk.includes(key) || key.includes(hk);
          return {
            matched: true,
            target: {
              ...base, kind: "profile", id: p.id, name: p.name, ...withType(p),
              matchConfidence: strongKey ? 0.98 : 0.9,
              matchReason: `${key} exact match`,
            },
          };
        }
      }
    }
  }

  // 2 ── exact name
  for (const p of candidates) {
    if (sameEntityName(p.name, entity.name)) {
      return {
        matched: true,
        target: { ...base, id: p.id, name: p.name, ...withType(p), matchConfidence: 0.92, matchReason: "name exact" },
      };
    }
  }

  // 3 ── fuzzy name
  const ranked = rankByName(candidates, entity.name, (p) => p.name);
  if (ranked.length > 0) {
    const best = ranked[0];
    // Ambiguity is not a match. Two plausible houses means ASK, not pick.
    const ambiguous = ranked.length > 1 && sameEntityName(ranked[1].name, ranked[0].name);
    const conf = ambiguous ? 0.5 : 0.7;
    return {
      matched: conf >= 0.6,
      target: {
        ...base, id: conf >= 0.6 ? best.id : null, name: conf >= 0.6 ? best.name : entity.name,
        ...withType(best), matchConfidence: conf,
        matchReason: ambiguous ? "several records match this name" : "name similar",
      },
    };
  }

  return { target: { ...base, id: null, matchConfidence: 0, matchReason: "no matching record" }, matched: false };
}

// ─── Conflict detection ──────────────────────────────────────────────────────

/**
 * Is this value a NUMBER, rather than prose that happens to contain digits?
 *
 * "2,450", "$1,428.00", "5.8%" and "180 lb" are numbers wearing decoration.
 * "123 Evergreen Lane" is an address. The difference decides whether comparing
 * them arithmetically means anything at all.
 */
function isNumericValue(s: string): boolean {
  const stripped = s.replace(/[\s,]/g, "");
  return /^[-+]?[$€£]?\d*\.?\d+\s*(%|[a-z°]{0,6})$/i.test(stripped);
}

const looseEq = (a: unknown, b: unknown): boolean => {
  if (a === b) return true;
  const sa = String(a ?? "").trim().toLowerCase();
  const sb = String(b ?? "").trim().toLowerCase();
  if (!sa || !sb) return true;                 // an empty side never conflicts
  if (sa === sb) return true;
  // Numeric comparison, but ONLY for values that ARE numbers.
  //
  // This used to strip every non-digit and compare whatever was left, which
  // turns "123 Evergreen Lane" into 123 and "123 Evergreen Lane, Springfield,
  // CO 80501" into 12380501 — a house number against a zip code — and reports
  // the same address as a contradiction. Any two pieces of prose containing
  // digits were being compared as arithmetic.
  if (isNumericValue(sa) && isNumericValue(sb)) {
    const na = Number(sa.replace(/[^0-9.-]/g, ""));
    const nb = Number(sb.replace(/[^0-9.-]/g, ""));
    if (isFinite(na) && isFinite(nb) && na !== 0) return Math.abs(na - nb) / Math.abs(na) < 0.005;
  }
  if (alnum(a) === alnum(b)) return true;
  // The same address written two ways is not a conflict. A stored
  // "123 Evergreen Ln" and a printed "123 Evergreen Lane, Springfield, CO
  // 80501" are one place, and treating them as a contradiction fires a
  // blocking warning on every correctly-filed document — which trains a
  // person to click past the warnings that matter.
  return identifiersAgree(a, b);
};

/** Read a field off a profile, looking in nested groups too. */
function readField(fields: Record<string, any> | undefined, key: string, group?: string): unknown {
  if (!fields) return undefined;
  const want = alnum(key);
  if (group && fields[group] && typeof fields[group] === "object") {
    for (const [k, v] of Object.entries(fields[group] as Record<string, any>)) {
      if (alnum(k) === want) return v;
    }
  }
  for (const [k, v] of Object.entries(fields)) {
    if (typeof v === "object") continue;
    if (alnum(k) === want) return v;
  }
  return undefined;
}

/**
 * What a NEW value for an existing field means, decided by whether the property
 * is expected to change.
 *
 * A weight of 300 lb over a stored 180 lb is a later measurement, not an error.
 * A blood type of AB- over a stored O+ is not a change — blood type does not
 * change — so it is surfaced, blocking, with both values shown. Getting this
 * backwards either buries real corrections behind a prompt or silently
 * destroys data the user typed.
 */
function conflictFor(fact: SemanticFact, existing: unknown, key: string): ActionWarning | null {
  if (existing === undefined || existing === null || String(existing).trim() === "") return null;
  if (looseEq(existing, fact.value)) return null;
  if (fact.volatility === "historical") return null;
  if (fact.volatility === "changeable") {
    return {
      code: "value_conflict", blocking: false, field: key,
      existing, incoming: fact.value,
      message: `Was ${String(existing)} — this document says ${String(fact.value)}.`,
    };
  }
  return {
    code: "stable_field_conflict", blocking: true, field: key,
    existing, incoming: fact.value,
    message: `${fact.label} is not expected to change. Stored: ${String(existing)}. This document says: ${String(fact.value)}. Pick one.`,
  };
}

// ─── The planner ─────────────────────────────────────────────────────────────

/**
 * The record this document was filed under, chosen by a person BEFORE the
 * upload. It already exists. It is the immovable context for everything the
 * document implies, and nothing in the document can replace it, duplicate it,
 * or cause a second one to be made.
 *
 * This is what makes rule 1 enforceable rather than merely true-by-accident: a
 * statement filed under "2025 Dodge Ram Auto Loan" has that liability as
 * context, and no amount of confident reasoning about the words "Dodge Ram Auto
 * Loan" on the page may produce a second liability beside it.
 */
export interface ExtractionContext {
  entityId: string;
  /** ProfileType — property, vehicle, liability, person, asset… */
  entityType: string;
  entityName: string;
  /** The person who owns it, when the context is an asset or a liability. */
  ownerId?: string;
}

export interface PlanInput {
  semantic: SemanticDocument;
  /** The raw extraction rows, so actions can cite their evidence. */
  items: ExtractionItem[];
  index: EntityIndex;
  /** The record this document was filed under. See ExtractionContext. */
  context?: ExtractionContext;
  /** The profile the upload already filed this document under. */
  primaryProfileId?: string;
  /** The person who owns that profile. */
  ownerProfileId?: string;
  /** The document being confirmed — every write records it as its source. */
  documentId: string;
  documentName?: string;
  today: string;
  /**
   * RULE 3: the payment state of the money on this document, when the upload
   * already worked it out (shared/financial-status). Absent, the planner
   * infers it from the rows. Only "paid" money may become an expense.
   */
  financialStatus?: FinancialStatus;
}

/**
 * Turn meaning into a reviewable plan.
 *
 * Reads as one pass per KIND of consequence, in write order, because the order
 * is the dependency graph: a record has to exist before something can link to
 * it, and a recurrence has to be claimed before a stray amount can be proposed
 * as a one-off expense (which is how one premium became both a bill and a
 * charge).
 */
export function planExtractionActions(input: PlanInput): ActionPlan {
  const { semantic, index, documentId, today } = input;
  const actions: ProposedAction[] = [];
  const warnings: PlanWarning[] = [];
  const items = input.items.map((i) => ({ ...i }));
  const itemById = new Map(items.map((i) => [i.id, i]));

  // ── Annotate every row with what the reasoner learned about it ────────────
  // The ExtractionItem interface declares roles/subjectRef/factId as filled in
  // here, after the reasoning stage — they are what lets the review group rows
  // by meaning and ownership (shared/extraction-sections) instead of showing
  // one flat list. A row no fact cites keeps them absent and behaves as it
  // always has.
  for (const fact of semantic.facts) {
    for (const iid of fact.itemIds) {
      const it = itemById.get(iid);
      if (!it) continue;
      it.factId = it.factId ?? fact.id;
      it.subjectRef = it.subjectRef ?? fact.subject.entityRef;
      it.roles = Array.from(new Set([...(it.roles ?? []), ...fact.roles]));
    }
  }
  // `factByItem` lets the tracker pass below read a row's declared unit and
  // financial kind without re-deriving them from the label.
  const factByItem = new Map<string, SemanticFact>();
  for (const fact of semantic.facts) {
    for (const iid of fact.itemIds) {
      if (!factByItem.has(iid)) factByItem.set(iid, fact);
    }
  }

  // ── RULE 3: was this money PAID? ─────────────────────────────────────────
  // A dollar amount on a quote, an estimate, an invoice or a statement is not
  // a transaction. The upload already decided this from the whole document
  // (and the user's message) when it could; otherwise the rows decide. Every
  // expense action below carries the answer, and only "paid" is savable.
  const docFinancialStatus: FinancialStatus = isFinancialStatus(input.financialStatus)
    ? input.financialStatus
    : (() => {
        const record: Record<string, any> = {};
        for (const it of items) if (it?.key && !(it.key in record)) record[it.key] = it.value;
        const docKind = classifyFinancialDocKind(semantic.documentType, record);
        return inferFinancialStatus({ docKind, extractedData: record }).status;
      })();

  // ── WHAT IS THIS DOCUMENT FOR? ──────────────────────────────────────────
  // Asked once, before any action exists, by the one module that answers it
  // for every document type (shared/document-purpose). Its answers gate the
  // passes below: a purchase is ONE expense whose parts are never records of
  // their own, and no number becomes a tracker because it is a number.
  const purposeRows = items.map((i) => ({
    id: i.id, key: i.key, label: i.label, value: i.value, date: i.date, roles: i.roles,
  }));
  const purpose = classifyDocumentPurpose({
    documentType: semantic.documentType || input.documentName,
    label: input.documentName,
    rows: purposeRows,
    financialStatus: docFinancialStatus,
  });
  const transaction = readTransaction(purposeRows, purpose.purpose, { documentType: semantic.documentType });

  // ── Resolve every entity once ──
  // ── RULE 1: the parent is the context, and it is never duplicated ────────
  //
  // A person chose this record before the upload. Any entity in the document
  // that plausibly IS that record resolves to it — not to a lookalike, not to a
  // "where does this go?" row, and never to something new.
  const contextProfile = input.context
    ? index.profiles.find((p) => p.id === input.context!.entityId)
    : input.primaryProfileId
      ? index.profiles.find((p) => p.id === input.primaryProfileId)
      : undefined;

  const contextTarget: TargetRef | undefined = contextProfile
    ? {
        kind: "profile", id: contextProfile.id, name: contextProfile.name,
        profileType: contextProfile.type, typeKey: contextProfile.typeKey, matchConfidence: 1,
        matchReason: "you filed this document here",
      }
    : undefined;

  /**
   * Is this entity the record we are already filed under?
   *
   * Deliberately generous, because the cost of the two answers is not
   * symmetric. Saying yes when the document merely names the parent again
   * costs nothing — the writes land where they were always going. Saying no
   * produces either a duplicate or an unnecessary question about a record the
   * user already picked.
   *
   * The one thing that overrides it is a stronger claim elsewhere: an entity
   * carrying an identifier that exactly matches a DIFFERENT record is that
   * other record, whatever its name looks like.
   */
  const isTheContext = (e: SemanticEntity, resolved: TargetRef): boolean => {
    if (!contextProfile || !contextTarget) return false;
    if (resolved.id === contextProfile.id) return true;
    // An identifier match on some other record wins — it is not a guess.
    if (resolved.id && resolved.id !== contextProfile.id
      && (resolved.matchConfidence ?? 0) >= 0.9) return false;
    const allowed = KIND_TO_PROFILE_TYPES[e.kind] ?? [];
    if (!allowed.includes(contextProfile.type)) return false;
    // Same kind as the context, and nothing stronger claimed it.
    return !resolved.id || (resolved.matchConfidence ?? 0) < 0.9;
  };

  const targets = new Map<string, TargetRef>();
  for (const e of semantic.entities) {
    const { target } = resolveEntity(e, index);
    if (isTheContext(e, target)) {
      targets.set(e.ref, { ...contextTarget!, entityRef: e.ref });
      continue;
    }
    targets.set(e.ref, target);
  }

  /** The nested field group a non-record entity's facts belong in. */
  const groupForEntity = (ref: string): string | undefined => {
    for (const r of semantic.relationships) {
      if (r.from === ref || r.to === ref) {
        const g = RELATIONSHIP_TO_GROUP[r.type];
        if (g) return g;
      }
    }
    return undefined;
  };

  /**
   * Where a fact about `ref` actually lands. When the subject is a record we
   * keep, that record. When it is an issuer or counterparty, the SUBJECT of the
   * document, under a namespaced group — which is how a carrier's policy number
   * becomes `insurance.policyNumber` on the house rather than a phantom profile.
   */
  const landingFor = (ref: string): { target: TargetRef; group?: string } => {
    const t = targets.get(ref);
    if (t && t.kind === "profile" && t.id) return { target: t };
    const group = groupForEntity(ref);
    const primary = semantic.primarySubject ? targets.get(semantic.primarySubject) : undefined;
    if (group && primary && primary.id) {
      return { target: { ...primary, group }, group };
    }
    return { target: t ?? { kind: "none", name: ref, id: null } };
  };

  // ── Is this document even ABOUT the record it was filed under? ───────────
  //
  // A person picks the destination before the upload, from a list, in a hurry.
  // Picking the wrong house is easy, and the consequence — a policy for 14 Oak
  // Street quietly rewriting the address, square footage and mortgage of 123
  // Evergreen Lane — is the kind of damage that is discovered months later and
  // cannot be untangled.
  //
  // So the identifiers the document prints are compared against the record it
  // is filed under BEFORE anything is proposed. A mismatch is a warning on
  // every write to that record, never a silent correction: the document might
  // be misfiled, or the record might simply be out of date, and only a person
  // can tell which.
  const contextFamily = entityFamily(contextProfile?.type, contextProfile?.typeKey);
  const identityConflicts: ActionWarning[] = [];
  if (contextProfile) {
    const identifying = new Set(identifyingConcepts(contextFamily).map((c) => c.toLowerCase()));
    for (const fact of semantic.facts) {
      const concept = matchConcept(contextFamily, fact.label, { insurance: false });
      if (!concept?.identifying && !identifying.has(String(concept?.canonical ?? "").toLowerCase())) continue;
      const stored = readField(contextProfile.fields, concept!.canonical, concept!.group);
      if (stored === undefined || stored === null || String(stored).trim() === "") continue;
      if (identifiersAgree(stored, fact.value)) continue;
      identityConflicts.push({
        code: "stable_field_conflict",
        blocking: true,
        field: concept!.canonical,
        existing: stored,
        incoming: fact.value,
        message:
          `This document's ${fact.label.toLowerCase()} is "${String(fact.value)}", but the ${FAMILY_LABEL[contextFamily]} it is filed under has "${String(stored)}". Check it is the right ${FAMILY_LABEL[contextFamily]} before saving.`,
      });
    }
    if (identityConflicts.length > 0) {
      warnings.push({
        code: "identity_mismatch",
        message:
          `This document may not be about ${contextProfile.name} — ${identityConflicts.length} identifier${identityConflicts.length === 1 ? "" : "s"} disagree.`,
      });
    }
  }

  // Facts already spoken for, so nothing is written twice.
  const claimedFacts = new Set<string>();
  const usedDedupeKeys = new Set<string>();

  const push = (a: PushInput) => {
    // INVARIANT: no two actions may share a dedupeKey. A collision means one
    // real-world fact is about to be written twice — the exact failure the
    // "never double-count" rule exists to prevent — so the second is dropped
    // and the plan says so out loud rather than quietly producing two bills.
    if (usedDedupeKeys.has(a.dedupeKey)) {
      warnings.push({
        code: "double_count_suppressed",
        message: `Suppressed a second action for "${a.title}" — it would have recorded the same thing twice.`,
      });
      return;
    }
    usedDedupeKeys.add(a.dedupeKey);

    // EXISTING DATA: a date the record already holds is not "added". The rail
    // must say whether this saves, changes or leaves the stored day alone, and
    // a different stored day is a conflict to show, not a silent overwrite.
    if (a.destination === "calendar" && a.payload?.fields && a.payload?.profileId
      && a.payload.existingValue === undefined && a.payload.key) {
      const stored = readField(
        index.profiles.find((pr) => pr.id === a.payload.profileId)?.fields,
        String(a.payload.key), a.payload.group,
      );
      if (stored !== undefined && stored !== null && String(stored).trim() !== "") {
        const differs = dayOf(stored) !== dayOf(a.payload.date);
        a = {
          ...a,
          payload: { ...a.payload, existingValue: stored },
          warnings: differs
            ? [...(a.warnings ?? []), {
                code: "value_conflict" as const,
                blocking: false,
                field: String(a.payload.key),
                existing: stored,
                incoming: a.payload.date,
                message: `${a.target?.name || "This record"} has ${prettyDay(stored)}; the document says ${prettyDay(a.payload.date)}. Saving updates it.`,
              }]
            : a.warnings,
        };
      }
    }

    // ── RULE 1, ENFORCED IN ONE PLACE ────────────────────────────────────
    // Every action passes through here, so this is the only gate that has to
    // hold. Creating a profile, asset or liability is never allowed — not at
    // high confidence, not for an unfamiliar document, not when the record
    // obviously "should" exist. The selected record already exists; the
    // engine's job is consequences, not entities.
    //
    // Note this catches more than it looks: in this app a recurring bill IS a
    // liability profile (supabase-storage.createObligation → createProfile
    // type:"liability"), so "create an obligation" is caught by the same rule
    // rather than needing its own.
    let savable = a.savable ?? true;
    let unsupportedCode = a.unsupportedCode;
    let unsupportedReason = a.unsupportedReason;
    if (a.operation === "CREATE" && ENTITY_TARGET_KINDS.has(a.target?.kind ?? "none")) {
      savable = false;
      unsupportedCode = "would_create_entity";
      unsupportedReason =
        `This would create a new ${a.target.profileType || "record"}. Document extraction never creates profiles, assets or liabilities — it only updates the ones you already have.`;
    }

    // A record whose identity is in question does not get written to on a
    // guess. Every action aimed at it carries the mismatch and starts unticked.
    const aimedAtContext = identityConflicts.length > 0
      && contextProfile
      && (a.target?.id === contextProfile.id || a.payload?.profileId === contextProfile.id);
    const mergedWarnings = aimedAtContext
      ? [...identityConflicts, ...(a.warnings ?? [])]
      : (a.warnings ?? []);

    const kind = classifyActionKind({
      destination: a.destination,
      operation: a.operation,
      targetKind: a.target?.kind,
      profileType: a.target?.profileType,
      ruleType: a.payload?.ruleType,
      recurrence: a.payload?.recurrence,
      periodKind: a.payload?.periodKind,
      documentExpiration: a.payload?.documentExpiration,
      fieldKeys: a.payload?.fields ? Object.keys(a.payload.fields) : undefined,
      savable,
    });

    const action: ProposedAction = {
      ...a,
      kind,
      kindLabel: ACTION_KIND_LABEL[kind],
      warnings: mergedWarnings,
      savable,
      unsupportedCode,
      unsupportedReason,
      writesLabel: a.writesLabel ?? describeWrite(a.destination, a.operation, a.payload, a.target),
      effects: a.effects ?? dateActionEffects(a),
      // Options follow the TARGET's family, not the document's: a policy filed
      // under a house offers what a house can hold.
      // Nothing that cannot be written is ever ticked. An unsavable row is
      // information, not an instruction.
      selected: savable && !aimedAtContext ? a.selected : false,
      destinationOptions: a.destinationOptions
        ?? defaultOptionsFor(a.destination, entityFamily(a.target?.profileType, a.target?.typeKey)),
    };
    actions.push(action);
    for (const fid of action.factIds) claimedFacts.add(fid);
    for (const iid of action.itemIds) {
      const it = itemById.get(iid);
      if (it) {
        it.actionIds = [...(it.actionIds || []), action.id];
        it.actionLabel ??= `${OPERATION_LABEL[action.operation]} ${targetLabel(action.target)}`;
      }
    }
  };

  // ═══ 1. Recurrences — FIRST, because they claim their facts ══════════════
  //
  // A premium is claimed here so the financial pass below cannot also propose
  // it as a one-off expense. One real-world commitment, one record.
  //
  // WHERE A RECURRENCE CAN GO, and why the obvious answer is wrong:
  //
  // "This recurs" reads like it should create a recurring bill. In this app a
  // recurring bill IS a liability profile — supabase-storage.createObligation
  // ends in createProfile({ type: "liability" }) — so creating one from a
  // document would be creating a liability from a document, which is exactly
  // what rule 1 forbids. The three honest homes are:
  //
  //   • an EXISTING bill or liability the recurrence describes → update it
  //   • a recurring DUTY with no money attached (renew, inspect, file,
  //     return, service) → a repeating task, which is not an entity
  //   • a new recurring PAYMENT with no record behind it → nowhere. Shown,
  //     explained, Save disabled.
  for (const p of semantic.recurrences) {
    const subject = p.subjectRef ? landingFor(p.subjectRef) : { target: primaryTarget(semantic, targets) };
    const amounts = recurrenceAmounts(p);
    const per = amounts.perOccurrence;
    const annual = amounts.annual;
    const cadence = CADENCE_WORD[p.cadence] || p.cadence;
    const nextDue = normalizeDateString(p.nextOccurrence) || undefined;
    const amount = per ?? annual ?? null;
    const isMoney = amount !== null && amount > 0;

    const w: ActionWarning[] = [];
    if (amounts.perOccurrenceDerived && per !== null) {
      w.push({
        code: "derived_value", blocking: false,
        message: `${money(per)} ${cadence} is calculated from the ${money(annual ?? 0)} annual figure — the document did not print it.`,
      });
    }

    const subjectId = subject.target.kind === "profile" ? subject.target.id ?? undefined : undefined;

    // Does a bill already exist for this? Then this is an UPDATE — the whole
    // point of "prefer updating over creating".
    const existing = index.obligations.find((o) => {
      const sameDoc = o.linkedDocumentId && o.linkedDocumentId === documentId;
      const sameSubject = subjectId && (o.id === subjectId || o.linkedAssetId === subjectId
        || (o.linkedProfiles || []).includes(subjectId));
      const sameAmount = amount != null && o.amount != null
        && Math.abs(o.amount - amount) <= Math.max(1, amount * 0.25);
      return Boolean(sameDoc || (sameSubject && (sameAmount || o.id === subjectId)));
    });

    // A cost already carried inside something else — a premium bundled into a
    // mortgage escrow — is genuinely owed once. Recording it again doubles it.
    const bundled = bundledCarrier(semantic, targets, index, p, subject.target);
    if (bundled) {
      w.push({
        code: "double_count", blocking: true,
        message: `${bundled} already includes this cost. Adding it again would count it twice.`,
      });
    }

    const dedupeKey = stableKey([documentId, "recurrence", subjectId ?? subject.target.name, p.id]);
    const commonPayload = {
      name: p.label,
      amount: amount ?? undefined,
      frequency: CADENCE_TO_FREQUENCY[p.cadence] || "monthly",
      nextDueDate: nextDue,
      recurrenceEnd: normalizeDateString(p.endsOn) || undefined,
      annualizedTotal: annual ?? undefined,
      linkedDocumentId: documentId,
      _source: { documentId, factIds: [...p.factIds] },
    };
    const detail = [
      `Frequency: ${cadence}`,
      nextDue ? `next ${nextDue}` : null,
      annual !== null && per !== null && annual !== per
        ? `${money(annual)}/year total${amounts.annualDerived ? " (calculated)" : ""}`
        : null,
      subject.target.id ? targetLabel(subject.target) : null,
    ].filter(Boolean).join(" · ");

    // ── (a) An existing bill or liability: update it ──
    if (existing) {
      w.push({
        code: "duplicate_record", blocking: false,
        message: `"${existing.name}" already tracks this — it will be updated, not duplicated.`,
      });
      push({
        id: `act-recurrence-${slug(p.id)}`,
        operation: "UPDATE",
        destination: "obligation",
        target: { kind: "obligation", id: existing.id, name: existing.name, entityRef: p.subjectRef },
        roles: ["recurring_obligation", "financial"],
        title: `Update recurring bill — ${isMoney ? money(amount!) : ""} ${cadence}`.replace(/\s+/g, " ").trim(),
        detail,
        factIds: [...p.factIds],
        itemIds: itemIdsForFacts(semantic, p.factIds),
        payload: { ...commonPayload, existingObligationId: existing.id, leadTimeDays: leadDaysFor(p) },
        origin: p.stated === "both" ? "stated" : "implied",
        selected: !w.some((x) => x.blocking) && confidenceTier(p.confidence) !== "low",
        confidence: p.confidence,
        warnings: w,
        stage: 2,
        dedupeKey,
      });
      continue;
    }

    // ── (a2) The subject IS an existing liability: update ITS terms ──
    // A loan statement filed under an auto loan describes that loan's payment,
    // not a new bill beside it. The payment amount, the frequency and the next
    // due date are fields on the liability we already have — updating them is
    // both the correct write and the one that cannot create anything.
    const subjectProfile = subjectId
      ? index.profiles.find((x) => x.id === subjectId)
      : undefined;
    if (isMoney && subjectProfile && LIABILITY_PROFILE_TYPES.has(subjectProfile.type)) {
      const fields: Record<string, any> = {
        monthlyPayment: amount,
        frequency: CADENCE_TO_FREQUENCY[p.cadence] || "monthly",
      };
      if (nextDue) { fields.nextDueDate = nextDue; fields.dueDate = nextDue; }
      if (commonPayload.recurrenceEnd) fields.maturityDate = commonPayload.recurrenceEnd;
      push({
        id: `act-recurrence-${slug(p.id)}`,
        operation: "UPDATE",
        destination: "entity_field",
        target: subject.target,
        roles: ["recurring_obligation", "financial"],
        title: `Update payment terms on ${subjectProfile.name} — ${money(amount!)} ${cadence}`,
        detail,
        factIds: [...p.factIds],
        itemIds: itemIdsForFacts(semantic, p.factIds),
        payload: {
          profileId: subjectProfile.id,
          fields,
          leadTimeDays: leadDaysFor(p),
          _source: { documentId, factIds: [...p.factIds] },
        },
        origin: p.stated === "both" ? "stated" : "implied",
        selected: !w.some((x) => x.blocking) && confidenceTier(p.confidence) !== "low",
        confidence: p.confidence,
        warnings: w,
        stage: 2,
        dedupeKey,
      });
      continue;
    }

    // ── (b) No money attached: a repeating duty is a repeating TASK ──
    // A task is not an entity, so this is always allowed — and it is the right
    // shape anyway for "renew the registration", "file the return", "service
    // it again in six months".
    if (!isMoney) {
      // The duty's own words decide what KIND of repeating thing it is —
      // "service every 6 months" is a maintenance schedule, "renew annually" a
      // renewal — using the same classifier every other date goes through, so
      // the rail names it the way the user named it rather than calling
      // everything "task".
      const dutyRule = classifyDateField(p.label, semantic.documentType).ruleType;
      const taskRecurrence = CADENCE_TO_TASK_RECURRENCE[p.cadence];
      push({
        id: `act-recurrence-${slug(p.id)}`,
        operation: "CREATE",
        destination: "task",
        target: { kind: "task", id: null, name: p.label },
        roles: ["recurring_obligation"],
        title: `Repeating task — ${p.label}`,
        detail,
        factIds: [...p.factIds],
        itemIds: itemIdsForFacts(semantic, p.factIds),
        payload: {
          title: p.label,
          dueDate: nextDue,
          recurrence: taskRecurrence,
          ruleType: dutyRule,
          recurrenceEnd: normalizeDateString(p.endsOn) || undefined,
          linkedProfileId: subjectId,
          _source: { documentId, factIds: [...p.factIds] },
        },
        origin: "implied",
        selected: confidenceTier(p.confidence) !== "low",
        confidence: p.confidence,
        warnings: w,
        stage: 2,
        dedupeKey,
      });

      // A DAILY OR WEEKLY practice is a habit, not a to-do list entry that
      // reappears forever. Offered as an ADDITIONAL use of the same rows — no
      // factIds, exactly like a tracker suggestion — so "one recurrence, one
      // action" still holds over facts, and unticked, because which of the two
      // shapes someone wants is theirs to choose.
      if (p.cadence === "daily" || p.cadence === "weekly") {
        push({
          id: `act-habit-${slug(p.id)}`,
          operation: "CREATE",
          destination: "habit",
          target: { kind: "habit", id: null, name: p.label },
          roles: ["recurring_obligation"],
          title: `Habit — ${p.label} (${CADENCE_WORD[p.cadence] || p.cadence})`,
          detail: `${detail} · a practice you keep, rather than a task that returns`,
          factIds: [],
          itemIds: itemIdsForFacts(semantic, p.factIds),
          payload: {
            name: p.label,
            frequency: p.cadence,
            startDate: nextDue,
            profileId: subjectId,
            _source: { documentId, factIds: [...p.factIds] },
          },
          origin: "implied",
          selected: false,
          confidence: p.confidence,
          warnings: w,
          stage: 2,
          dedupeKey: stableKey([documentId, "habit", p.id]),
        });
      }
      continue;
    }

    // ── (c) A recurring payment with no record behind it ──
    // Understood, and nowhere to put it. Shown with the reason rather than
    // dropped, and rather than being forced into a record that means something
    // else.
    //
    // A SUBSCRIPTION was considered as the home for this and rejected. The
    // user's rule permits creating anything that is not an asset or a liability
    // — but this branch fires for every recurring charge with no record behind
    // it, which is an insurance premium and a rent payment as often as it is a
    // streaming service, and in this app a subscription is a liability-family
    // record anyway (ObligationKind "subscription" → createObligation →
    // createProfile type:"liability"). Filing a homeowners premium as a
    // "subscription" would be a worse answer than saying plainly that there is
    // no compatible record and letting the user attach it to the bill they
    // already have.
    push({
      id: `act-recurrence-${slug(p.id)}`,
      operation: "CREATE",
      destination: "unsupported",
      target: { kind: "none", id: null, name: p.label },
      roles: ["recurring_obligation", "financial"],
      title: `Recurring payment — ${money(amount!)} ${cadence}`,
      detail,
      factIds: [...p.factIds],
      itemIds: itemIdsForFacts(semantic, p.factIds),
      payload: commonPayload,
      origin: "implied",
      selected: false,
      confidence: p.confidence,
      warnings: w,
      stage: 2,
      dedupeKey,
      savable: false,
      unsupportedCode: "would_create_entity",
      unsupportedReason:
        `A new recurring bill is stored as a liability, and document extraction never creates one. Attach this to an existing bill or liability and it will update that instead.`,
      writesLabel: "Nothing — no compatible record exists",
    });

    // ── AND the ledger row it can honestly become ──
    //
    // "Nowhere to put it" was only ever true of the BILL. The money itself has
    // a home that is not an entity: a recurring expense (or a recurring
    // receipt), which records the commitment without minting a liability. It
    // cites rows and NO facts — the same shape a tracker suggestion uses — so
    // "one recurrence, one action" still holds over facts, and it arrives
    // unticked because the bill remains the better answer whenever one exists.
    const isIncome = p.factIds.some(
      (fid) => semantic.facts.find((f) => f.id === fid)?.financialKind === "income",
    );
    const ledgerFrequency = CADENCE_TO_FREQUENCY[p.cadence] || "monthly";
    push({
      id: `act-recurrence-ledger-${slug(p.id)}`,
      operation: "CREATE",
      destination: isIncome ? "income" : "expense",
      target: { kind: isIncome ? "income" : "expense", id: null, name: p.label },
      roles: ["financial"],
      title: isIncome
        ? `Recurring income — ${p.label} · ${money(amount!)} ${cadence}`
        : `Recurring expense — ${p.label} · ${money(amount!)} ${cadence}`,
      detail: `${detail} · recorded in the ledger, not as a bill`,
      factIds: [],
      itemIds: itemIdsForFacts(semantic, p.factIds),
      payload: {
        name: p.label,
        description: p.label,
        amount,
        date: nextDue || today,
        frequency: ledgerFrequency,
        isRecurring: true,
        recurrence: CADENCE_TO_TASK_RECURRENCE[p.cadence],
        linkedProfileId: subjectId,
        _source: { documentId, factIds: [...p.factIds] },
      },
      origin: "implied",
      selected: false,
      confidence: p.confidence,
      warnings: w,
      stage: 2,
      dedupeKey: stableKey([documentId, "ledger", p.id]),
    });
  }
  // ═══ ONE TRANSACTION, ONE RECORD ════════════════════════════════════════
  //
  // Owner, 2026-12-01: "a receipt containing a merchant, subtotal, tax, total,
  // transaction date and individual purchases should generate one
  // consolidated expense action containing all relevant financial details …
  // Subtotals, taxes and individual item prices must not create duplicate
  // expenses." The receipt that prompted it produced five "Start tracking"
  // charts and no expense: the reasoner had tagged the total `financial`
  // without a kind, so the money pass never fired.
  //
  // The transaction is read from the ROWS (shared/document-purpose), so it
  // does not depend on what the reasoner happened to tag, and it runs before
  // the facts loop so it CLAIMS every fact about its rows — a subtotal is
  // never also its own expense, a total never also a field on a person.
  // A pay stub is the same shape in the other direction: one income record.
  let transactionActionId: string | null = null;
  if (transaction && transaction.amount !== null && transaction.amount > 0) {
    const memberSet = new Set(transaction.memberItemIds);
    if (transaction.amountItemId) memberSet.add(transaction.amountItemId);
    const memberFacts = semantic.facts.filter(
      (f) => !claimedFacts.has(f.id) && f.itemIds.some((iid) => memberSet.has(iid)),
    );
    // Rows a recurrence already turned into a bill, or money the reasoner
    // understood as something this record cannot honestly be (a payment
    // against a debt, a refund, a transfer, a quote), are left to the passes
    // that say so.
    const claimedByEarlier = Array.from(memberSet).some((iid) => (itemById.get(iid)?.actionIds ?? []).length > 0);
    const amountFact = transaction.amountItemId ? factByItem.get(transaction.amountItemId) : undefined;
    const otherKind = amountFact?.financialKind
      && !["charge", "fee", "payment", "income"].includes(amountFact.financialKind);
    const paysADebt = amountFact?.financialKind === "payment" && (() => {
      const t = landingFor(amountFact.subject.entityRef).target;
      return Boolean(t.kind === "profile" && t.id && t.profileType && LIABILITY_PROFILE_TYPES.has(t.profileType));
    })();
    if (!claimedByEarlier && !otherKind && !paysADebt) {
      const owner = contextTarget ?? primaryTarget(semantic, targets);
      const ownerId = owner?.kind === "profile" ? owner.id ?? undefined : undefined;
      const action = transactionAction({
        transaction, purpose, documentId, today, owner, ownerId,
        documentName: input.documentName,
        financialStatus: docFinancialStatus,
        factIds: memberFacts.map((f) => f.id),
        itemIds: Array.from(memberSet),
        index,
      });
      push(action);
      transactionActionId = action.id;
    }
  }

  // Which money facts are PARTS of a bigger one on the same document — worked
  // out before the facts loop, because a component can be read before the
  // total that subsumes it.
  const { componentFactIds, total: componentTotal } = componentAmountIds(semantic.facts, claimedFacts);

  // ═══ 2. Facts, grouped by where they land ════════════════════════════════
  const fieldBuckets = new Map<string, {
    target: TargetRef; group?: string; facts: SemanticFact[]; roles: Set<SemanticRole>;
  }>();

  for (const fact of semantic.facts) {
    if (claimedFacts.has(fact.id)) continue;
    const roles = fact.roles;

    // ── A date is the date engine's call, whatever role it was given ──
    //
    // User report 2026-09-22: an auto insurance card's "Expiration Date
    // 04/05/2027" was tagged document metadata about "Progressive Auto Policy
    // 907344659", an entity that matched no record. It became a "No record
    // found … Pick where this should go" card, the dates pass below treated the
    // row as handled, and the rail never offered the expiration, although
    // the document went on to derive an expiration rule from it anyway.
    // `classifyDateField` is the authority on what a date MEANS (see
    // dateActionFor), so a date it calls actionable is routed as a date here,
    // before role or subject can send it anywhere else. A date about a
    // subject we cannot place stays on the document. It is not a question.
    if (!roles.includes("reference_only") && fact.volatility !== "historical"
      && !roles.includes("financial") && !roles.includes("measurement")
      && !roles.includes("event_occurred") && !roles.includes("status_change")
      && !roles.includes("actionable_date")) {
      const dateKey = fieldKeyFor(fact, itemById);
      const iso = normalizeDateString(fact.value) || normalizeDateString(fact.date);
      if (iso && isDateValue(fact.value ?? fact.date)) {
        const landing = landingFor(fact.subject.entityRef);
        if (classifyDateField(dateKey, semantic.documentType).actionable) {
          push(dateActionFor(fact, landing, semantic, documentId, itemById));
          continue;
        }
        if (!landing.target.id) {
          push({
            ...referenceAction(fact, semantic, documentId, itemById),
            detail: "Kept on the document · nothing scheduled",
            payload: { key: dateKey, value: fact.value, date: iso, calendarOptOut: true },
          });
          continue;
        }
      }
    }

    // ── Reference-only and document metadata: kept, never acted on ──
    if (roles.includes("reference_only") || roles.includes("document_metadata")) {
      push(referenceAction(fact, semantic, documentId, itemById));
      continue;
    }

    // ── Narrative: a note against its subject ──
    if (roles.includes("narrative") && !roles.includes("measurement")) {
      const landing = landingFor(fact.subject.entityRef);
      push({
        id: `act-note-${slug(fact.id)}`,
        operation: "CREATE",
        destination: "note",
        target: { ...landing.target, kind: "note" },
        roles: ["narrative"],
        title: `Save note — ${fact.label}`,
        detail: targetLabel(landing.target),
        factIds: [fact.id],
        itemIds: [...fact.itemIds],
        payload: { title: fact.label, content: String(fact.value ?? ""), _source: { documentId, factIds: [fact.id] } },
        origin: "stated",
        selected: true,
        confidence: fact.confidence,
        warnings: [],
        stage: 2,
        dedupeKey: stableKey([documentId, "note", fact.label]),
      });
      continue;
    }

    // ── Money: what KIND decides everything ──
    // An amount alone routes nowhere. $612 on a loan statement is a payment
    // against the balance, on a repair invoice a charge, on a settlement letter
    // a refund — three different records, or in one case no record at all.
    if (roles.includes("financial") && fact.financialKind) {
      // A COMPONENT OF A TOTAL IS NOT ITS OWN EXPENSE.
      //
      // A receipt states $75.00 subtotal, $6.19 tax and $81.19 total, and the
      // reasoner honestly calls all three charges. Filing each one produced
      // three expenses for a single $81.19 purchase — the "never double-count"
      // rule broken three ways on the simplest document there is (user report
      // 2026-08-26). `componentAmountIds` works this out arithmetically, so it
      // holds for an invoice with six line items and a shipping charge just as
      // well as for a two-line receipt, without naming "subtotal" or "tax".
      if (componentFactIds.has(fact.id)) {
        push(componentAction(fact, componentTotal, documentId, itemById));
        continue;
      }
      const moneyAction = financialAction(fact, landingFor(fact.subject.entityRef), index, documentId, today, itemById, docFinancialStatus);
      if (moneyAction) { push(moneyAction); continue; }
      // `balance` and `rate` fall through deliberately: they are FIELDS on the
      // record, and a balance is additionally a point in a time series, both of
      // which the passes below already handle correctly.
    }

    // ── A status the document says a record is now in ──
    if (roles.includes("status_change") && fact.status) {
      push(statusAction(fact, landingFor(fact.subject.entityRef), documentId, itemById));
      continue;
    }

    // ── Proof that something already happened ──
    //
    // This used to say "no home" and stop. JournalEntry is a mood journal and a
    // service record has no mood — but the mood is the only thing missing, and
    // "neutral" is an honest answer for a dated record of something that
    // happened. So the entry is OFFERED, unticked: a past event is worth
    // keeping, and whether it belongs in the journal is the user's call rather
    // than a decision the engine makes for them by refusing.
    if (roles.includes("event_occurred") && !roles.includes("financial") && !roles.includes("measurement")) {
      const when = normalizeDateString(fact.date) || normalizeDateString(fact.value) || today;
      const landing = landingFor(fact.subject.entityRef);
      push({
        id: `act-happened-${slug(fact.id)}`,
        operation: "CREATE",
        destination: "journal",
        target: { kind: "journal", id: null, name: fact.label },
        roles: fact.roles,
        title: `Journal entry — ${fact.label}`,
        detail: `The document shows this already happened${fact.date ? ` on ${fact.date}` : ""}.`,
        factIds: [fact.id],
        itemIds: [...fact.itemIds],
        payload: {
          title: fact.label,
          content: String(fact.value ?? ""),
          date: when,
          mood: "neutral",
          profileId: landing.target.kind === "profile" ? landing.target.id ?? undefined : undefined,
          _source: { documentId, factIds: [fact.id] },
        },
        origin: "stated",
        // A diary entry is never made FOR someone.
        selected: false,
        confidence: fact.confidence,
        warnings: [],
        stage: 2,
        dedupeKey: stableKey([documentId, "happened", fact.id]),
      });
      continue;
    }

    // ── Measurements: a point in a time series ──
    if (roles.includes("measurement")) {
      const landing = landingFor(fact.subject.entityRef);
      const m = measurementAction(fact, landing.target, index, documentId, today);
      // ONE fact with TWO jobs. A loan balance is the number owed right now —
      // a field on the liability, which every payoff and net-worth figure reads
      // — AND a point in its history. Splitting it into two rows would make the
      // user tick the same fact twice; writing only one of them loses half of
      // what the statement said.
      if (fact.financialKind === "balance" && landing.target.kind === "profile" && landing.target.id) {
        m.destination = "profile_tracker";
        m.payload = {
          ...m.payload,
          profileId: landing.target.id,
          group: landing.group,
          fields: { [fieldKeyFor(fact, itemById)]: fact.value },
        };
        m.title = `${m.title} · and update the balance on ${landing.target.name}`;
      }
      push(m);
      continue;
    }

    // ── Actionable dates: only if the rule engine agrees ──
    //
    // A date is ONE write, not two. The calendar action for a date the record
    // carries IS the field write — its payload holds the key and the value —
    // which is exactly what makes the calendar entry a DERIVED rule instead of
    // a disconnected second copy. Falling through to the field bucket as well
    // would put the same date in two actions and, downstream, on two surfaces.
    if (roles.includes("actionable_date")) {
      push(dateActionFor(fact, landingFor(fact.subject.entityRef), semantic, documentId, itemById));
      continue;
    }

    // ── Everything else is a field on a record ──
    const landing = landingFor(fact.subject.entityRef);
    if (!landing.target.id) {
      // We do not know what this belongs to. Keep the value; ask.
      push(unresolvedAction(fact, landing.target, documentId, itemById));
      continue;
    }
    const bucketKey = `${landing.target.id}::${landing.group ?? ""}`;
    const bucket = fieldBuckets.get(bucketKey) ?? {
      target: landing.target, group: landing.group, facts: [], roles: new Set<SemanticRole>(),
    };
    bucket.facts.push(fact);
    for (const r of roles) bucket.roles.add(r);
    fieldBuckets.set(bucketKey, bucket);
  }

  // One action per (record, group) — "Update 6 property fields", never six rows.
  for (const [key, bucket] of fieldBuckets) {
    const profile = index.profiles.find((p) => p.id === bucket.target.id);
    const fields: Record<string, any> = {};
    const w: ActionWarning[] = [];
    for (const f of bucket.facts) {
      const fieldKey = fieldKeyFor(f, itemById, entityFamily(bucket.target.profileType, bucket.target.typeKey));
      fields[fieldKey] = f.value;
      const existing = readField(profile?.fields, fieldKey, bucket.group);
      const c = conflictFor(f, existing, fieldKey);
      if (c) w.push(c);
      if (confidenceTier(f.confidence) === "medium") {
        w.push({
          code: "low_confidence", blocking: false, field: fieldKey,
          message: `Not fully sure "${f.label}" belongs here — worth a look.`,
        });
      }
    }
    const isPerson = bucket.target.profileType === "person" || bucket.target.profileType === "self";
    const destination: ExtractionDestination = bucket.group
      ? "entity_record"
      : isPerson ? "profile" : "entity_field";
    const n = Object.keys(fields).length;
    const blocking = w.some((x) => x.blocking);
    push({
      id: `act-fields-${slug(key)}`,
      operation: "UPDATE",
      destination,
      target: bucket.target,
      roles: [...bucket.roles],
      title: `Update ${n} field${n === 1 ? "" : "s"} on ${bucket.target.name}`,
      detail: bucket.group ? `Stored under ${bucket.group}` : targetLabel(bucket.target),
      factIds: bucket.facts.map((f) => f.id),
      itemIds: bucket.facts.flatMap((f) => f.itemIds),
      payload: {
        profileId: bucket.target.id,
        group: bucket.group,
        fields,
        _source: { documentId, factIds: bucket.facts.map((f) => f.id) },
      },
      origin: "stated",
      selected: !blocking,
      confidence: avg(bucket.facts.map((f) => f.confidence)),
      warnings: w,
      stage: 2,
      dedupeKey: stableKey([documentId, "fields", bucket.target.id, bucket.group]),
    });
  }

  // ═══ 3. Relationships ════════════════════════════════════════════════════
  for (const rel of semantic.relationships) {
    const from = targets.get(rel.from);
    const to = targets.get(rel.to);
    if (!from?.id || !to?.id) continue;                     // nothing to link
    const already = index.links.some(
      (l) => l.type === rel.type && l.from === from.id && l.to === to.id,
    );
    if (already) continue;
    const fromName = entityByRef(semantic, rel.from)?.name ?? from.name;
    const toName = entityByRef(semantic, rel.to)?.name ?? to.name;
    push({
      id: `act-link-${slug(rel.from)}-${rel.type}-${slug(rel.to)}`,
      operation: "LINK",
      destination: "relationship_link",
      target: { kind: "relationship", id: null, name: `${fromName} → ${toName}` },
      roles: ["relationship"],
      title: `Link ${fromName} ${rel.type.replace(/_/g, " ")} ${toName}`,
      factIds: [],
      itemIds: [],
      payload: { fromId: from.id, toId: to.id, type: rel.type, _source: { documentId } },
      origin: "stated",
      selected: confidenceTier(rel.confidence) !== "low",
      confidence: rel.confidence,
      warnings: [],
      stage: 3,
      dedupeKey: stableKey([documentId, "link", from.id, rel.type, to.id]),
    });
  }

  // ═══ 4. File the document against every subject it is about ══════════════
  //
  // Including the record the user picked BY HAND. `targets` is built from the
  // reasoner's entities, so filing — the one action that needs no reasoning at
  // all — used to vanish along with the reasoning whenever the understanding
  // step degraded. The profile someone deliberately filed this under is the
  // most certain destination on the screen; it does not depend on a model
  // having named it.
  const attachTo = new Set<string>();
  if (contextTarget?.kind === "profile" && contextTarget.id) attachTo.add(contextTarget.id);
  for (const t of targets.values()) if (t.kind === "profile" && t.id) attachTo.add(t.id);
  for (const id of attachTo) {
    const p = index.profiles.find((x) => x.id === id);
    if (!p) continue;
    push({
      id: `act-attach-${slug(id)}`,
      operation: "LINK",
      destination: "document_attach",
      target: { kind: "document", id, name: p.name, profileType: p.type },
      roles: [],
      title: `File this document under ${p.name}`,
      factIds: [],
      itemIds: [],
      payload: { profileId: id, documentId },
      origin: "implied",
      selected: true,
      confidence: 1,
      warnings: [],
      stage: 3,
      dedupeKey: stableKey([documentId, "attach", id]),
    });
  }

  // ═══ A STATED PERIOD IS A DATE NOBODY PRINTED ═══════════════════════════
  //
  // "90-DAY RETURN POLICY" on a receipt bought on the 20th means the 18th of
  // August, and that computed day is the only thing about the policy anyone
  // ever acts on. The document states the window, never the deadline, so the
  // app computes it — for return windows, warranties, trials, grace periods
  // and notice periods alike (shared/period-deadlines is shape-based, not
  // receipt-specific).
  //
  // The FACT and the ACTION stay separate, exactly as they must: the row keeps
  // its own value (90), and the deadline it implies becomes its own calendar
  // action the user can take or leave.
  for (const derived of derivePeriodDeadlines(
    items.map((i) => ({ id: i.id, key: i.key, label: i.label, value: i.value, date: i.date })),
  )) {
    const row = itemById.get(derived.rowId);
    const subject = row?.subjectRef ? landingFor(row.subjectRef).target : primaryTarget(semantic, targets);
    const title = `${derived.label} — ${derived.date}`;
    // The row now carries the day it implies, so every date-aware surface —
    // the review's Dates & Deadlines section, the category chips, the calendar
    // column — sees it as the deadline it is rather than as a loose number.
    if (row) {
      row.date = derived.date;
      row.roles = Array.from(new Set([...(row.roles ?? []), "actionable_date"]));
    }
    push({
      id: `act-deadline-${slug(derived.rowId)}`,
      operation: "CREATE",
      destination: "calendar",
      target: { kind: "event", id: null, name: derived.label },
      roles: ["actionable_date"],
      title,
      detail: `${derived.detail}${subject?.name ? ` · ${subject.name}` : ""}`,
      factIds: [],
      itemIds: [derived.rowId],
      payload: {
        title: subject?.name ? `${derived.label} — ${subject.name}` : title,
        date: derived.date,
        category: "other",
        // A return window and a warranty are expirations — the user's own
        // filing ("that should be an expiration date as well"), and what makes
        // the rail name this a warranty/return deadline rather than a bare
        // calendar event.
        ruleType: "expiration",
        periodKind: derived.label,
        createEvent: true,
        _source: { documentId, derivedFrom: derived.rowKey, formula: derived.detail },
      },
      origin: "implied",
      selected: true,
      confidence: 0.9,
      warnings: [],
      stage: 4,
      dedupeKey: stableKey([documentId, "deadline", derived.label, derived.date]),
    });
  }

  // ═══ EVERY DATE ON THE PAGE IS A SUGGESTED ACTION ═══════════════════════
  //
  // The review's "Dates & Deadlines" heading is decided from the ROW's shape
  // (shared/extraction-sections.isDateRow) while date actions were decided from
  // the reasoner's FACTS — so a report could list "Birthday 1975-04-12",
  // "date Of Birth 1975-04-12" and "report Date 2026-06-23" under that heading
  // with a completely empty actions rail, and every document did that whenever
  // the understanding step degraded (ai-engine plans with an empty semantic
  // envelope, so there are no facts at all). This pass reads the same predicate
  // the heading uses, so the two panels can no longer disagree.
  //
  // `classifyDateField` stays the authority on what a date MEANS: an
  // informational date (a report date, a printed-on date) still produces a
  // reference row rather than a proposal to schedule anything.
  {
    const dateSettled = new Set<string>();
    const singletonDates = new Set<string>();
    for (const a of actions) {
      // A "pick where this should go" card has not decided anything about the
      // DATE on its row, so it does not settle it. Letting it do so is how an
      // expiration disappeared from the rail (user report 2026-09-22).
      if (a.warnings.some((w) => w.code === "unresolved_target")) continue;
      if (a.destination === "calendar" || a.destination === "reference") {
        for (const iid of a.itemIds) dateSettled.add(iid);
      }
    }
    // The transaction's own date is the date OF the expense: it is used, by
    // that record, and is not a separate thing to schedule or to list as kept.
    if (transactionActionId) {
      const txn = actions.find((a) => a.id === transactionActionId);
      for (const iid of txn?.itemIds ?? []) dateSettled.add(iid);
    }
    for (const item of items) {
      if (dateSettled.has(item.id)) continue;
      if (!isDateRow(item)) continue;
      const iso = normalizeDateString(item.date) || normalizeDateString(item.value);
      if (!iso) continue;

      const cls = classifyDateField(item.key, semantic.documentType);
      const ownerTarget = item.subjectRef ? landingFor(item.subjectRef).target : contextTarget;
      const onRecord = dateBelongsOnRecord(ownerTarget, item.key, iso);
      const ownerName = ownerTarget?.name;

      if (!cls.actionable) {
        // Kept, named, and explicitly not scheduled — see it, ignore it.
        push({
          id: `act-datemeta-${slug(item.id)}`,
          operation: "NO_ACTION",
          destination: "reference",
          target: { kind: "none", id: null, name: item.label },
          roles: (item.roles ?? []) as SemanticRole[],
          title: `${item.label} — ${iso}`,
          detail: "Kept on the document · nothing scheduled",
          factIds: [],
          itemIds: [item.id],
          payload: { key: item.key, date: iso, ruleType: cls.ruleType },
          origin: "implied",
          selected: false,
          confidence: 0.9,
          warnings: [],
          stage: 4,
          dedupeKey: stableKey([documentId, "datemeta", item.key, iso]),
        });
        continue;
      }

      // ONE birthday per record, whatever the document calls it. `dob`,
      // `birthday` and `dateOfBirth` are the same day under three spellings,
      // and two yearly events for one person is the duplication this whole
      // pass exists to remove. Mirrors the singleton collapse scanEntityDates
      // already does at the rule layer (shared/date-rules).
      if (SINGLETON_RULE_TYPES.has(cls.ruleType)) {
        const singleton = `${(ownerTarget as TargetRef | undefined)?.id ?? ""}:${cls.ruleType}`;
        if (singletonDates.has(singleton)) continue;
        singletonDates.add(singleton);
      }

      const word = DATE_RULE_WORD[cls.ruleType] ?? "Date";
      const recurring = cls.recurrence !== "none";
      // A BIRTHDAY does both, on purpose. The date belongs on the person's
      // record (that is where the app derives their yearly rule from), AND the
      // user asked for it to show up as a recurring calendar entry. Creating
      // both is safe only because seriesFromEvents (shared/calendar-adapters)
      // shadows an event whose kind is "birthday" and whose linkedProfiles[0]
      // already owns a birthday rule — which is why the event below must be
      // linked to that profile and titled so inferKindFromText recognises it.
      const alsoEvent = recurring || !onRecord;
      const eventTitle = cls.ruleType === "birthday"
        ? `🎂 ${ownerName ? `${ownerName}'s ` : ""}Birthday`
        : `${item.label}${ownerName ? ` — ${ownerName}` : ""}`;

      push({
        id: `act-daterow-${slug(item.id)}`,
        operation: onRecord ? "UPDATE" : "CREATE",
        destination: "calendar",
        target: onRecord
          ? { ...(ownerTarget as TargetRef), kind: "profile" }
          : { kind: "event", id: null, name: item.label },
        roles: (item.roles ?? []) as SemanticRole[],
        title: recurring
          ? `${word} — ${item.label} (every year)`
          : `${word} — ${item.label}`,
        detail: [
          iso,
          recurring ? `repeats ${cls.recurrence}` : null,
          onRecord ? `on ${ownerName}` : "standalone reminder",
        ].filter(Boolean).join(" · "),
        factIds: [],
        itemIds: [item.id],
        payload: {
          key: item.key,
          label: item.label,
          date: iso,
          ruleType: cls.ruleType,
          recurrence: cls.recurrence,
          // The DOCUMENT's own expiry (a passport, a permit, a certificate)
          // rather than a date about the person it names.
          documentExpiration: cls.ruleType === "expiration"
            && ((item.roles ?? []).includes("document_metadata") || /^(document|doc|policy|permit|licen[cs]e|certificate|passport)/i.test(item.key)),
          profileId: onRecord ? (ownerTarget as TargetRef).id ?? undefined : undefined,
          group: item.group,
          derived: onRecord,
          // Both halves in ONE action: the field write lands on the record, the
          // event gives the user the recurring entry they asked to see.
          fields: onRecord ? { [item.key]: iso } : undefined,
          createEvent: alsoEvent,
          title: eventTitle,
          _source: { documentId, itemIds: [item.id] },
        },
        origin: "implied",
        selected: true,
        confidence: 0.9,
        warnings: [],
        stage: 4,
        dedupeKey: stableKey([documentId, "date", onRecord ? (ownerTarget as TargetRef).id ?? "" : "", item.key, cls.ruleType]),
      });
    }
  }

  // ═══ EVERY EXTRACTED FACT, EXAMINED FOR A CHART ═════════════════════════
  //
  // "The Suggested Actions panel is the authority for what becomes tracked."
  // Until now a tracker action existed only when the reasoner happened to tag a
  // fact `measurement`, so an odometer reading, a property valuation and an
  // annual premium — all plainly values over time — produced nothing, and the
  // user had to route each field into a tracker by hand just to make the option
  // appear. This pass reads EVERY row and lets shape decide
  // (shared/trackable-values), independent of what the reasoner noticed.
  //
  // A candidate cites its row and NO fact. That is load-bearing: the invariants
  // "every fact reaches exactly one action" and "one recurrence, one action" are
  // asserted over factIds, and a tracker suggestion is an additional use of a
  // fact, never a competing home for it.
  {
    // Rows already spoken for: the measurement branch got there first, or the
    // reasoner said the row must cause nothing at all.
    const settled = new Set<string>();
    for (const a of actions) {
      if (a.destination === "tracker" || a.destination === "profile_tracker" || a.destination === "reference") {
        for (const iid of a.itemIds) settled.add(iid);
      }
    }
    for (const item of items) {
      if (settled.has(item.id)) continue;
      const fact = factByItem.get(item.id);
      const candidate = detectTrackable({
        key: item.key,
        label: item.label,
        value: item.value,
        date: item.date,
        roles: item.roles,
        unit: item.unit ?? fact?.unit,
        financialKind: fact?.financialKind,
        trackerName: item.trackerName,
      });
      if (!candidate) continue;

      // CONTEXT, NOT SHAPE (owner, 2026-12-01: "Only suggest trackers when the
      // extracted information represents a meaningful measurement … Do not
      // suggest trackers for identifiers, arbitrary financial fields,
      // transaction timestamps, reference numbers or other document
      // metadata."). A row of the transaction is the expense's detail; money on
      // a purchase is the expense; money elsewhere only joins a tracker the
      // person already keeps.
      const verdict = trackerVerdict({
        row: { id: item.id, key: item.key, label: item.label, value: item.value, date: item.date, roles: item.roles },
        purpose: purpose.purpose,
        transaction,
        basis: candidate.basis,
        unit: candidate.unit,
      });
      if (!verdict.eligible) continue;

      const ownerTarget = item.subjectRef ? landingFor(item.subjectRef).target : contextTarget;
      const ownerId = ownerTarget?.kind === "profile" ? ownerTarget.id ?? undefined : undefined;
      const existing = findCompatibleTracker(index.trackers, candidate.name, {
        unit: candidate.unit,
        ownerProfileId: ownerId,
      });
      if (!existing && verdict.appendOnly) continue;
      const when = normalizeDateString(item.date) || today;
      // A currency sits in FRONT of its number; every other unit follows it.
      const numbers = Object.values(candidate.values).join("/");
      const rendered = /^[$€£¥]$/.test(candidate.unit)
        ? `${candidate.unit}${numbers}`
        : numbers + (candidate.unit ? ` ${candidate.unit}` : "");

      push({
        id: `act-track-${slug(item.id)}`,
        operation: existing ? "APPEND" : "CREATE",
        destination: "tracker",
        target: { kind: "tracker", id: existing?.id ?? null, name: existing?.name ?? candidate.name },
        roles: (item.roles ?? []) as SemanticRole[],
        title: existing
          ? `Add to ${existing.name} — ${rendered}`
          : `Start tracking ${candidate.name} — ${rendered}`,
        detail: [ownerTarget?.name, when, existing ? undefined : verdict.reason].filter(Boolean).join(" · "),
        // No factIds — see the note above. This is an extra USE of the row.
        factIds: [],
        itemIds: [item.id],
        payload: {
          trackerId: existing?.id,
          trackerName: existing?.name ?? candidate.name,
          values: candidate.values,
          unit: candidate.unit,
          category: candidate.category,
          date: when,
          profileId: ownerId,
          profileName: ownerTarget?.name,
          source: documentId,
          _source: { documentId, itemIds: [item.id] },
        },
        origin: "implied",
        // Appending to a series the user already keeps is what they asked for,
        // so it arrives ticked. A NEW chart is always a proposal they opt into
        // (owner, 2026-12-01: "leave new tracker creation unselected by
        // default") — this replaces the 2026-08-26 rule that pre-ticked a
        // new chart for a recognised health metric.
        selected: Boolean(existing),
        confidence: fact?.confidence ?? 0.7,
        warnings: [],
        stage: 2,
        dedupeKey: stableKey([documentId, "tracker", existing?.id ?? candidate.identityKey, when]),
      });
    }
  }

  // ═══ THE MIDDLE TABLE IS DATA, NEVER A VERB ═════════════════════════════
  //
  // "Never use Tracker as the storage destination of an extracted fact."
  // A row an action already covers keeps its VALUE in the middle table but not
  // the verb: tracking, scheduling and spending are what the rail is for, and
  // leaving them as storage destinations is what made one row mean two things.
  // Rows no action cites are untouched, which is what keeps the degraded
  // (no-plan) path — where `profile_tracker` writes both halves itself —
  // working exactly as before.
  for (const item of items) {
    if (!item.actionIds?.length) continue;
    if (!ACTION_ONLY_DESTINATIONS.has(item.destination)) continue;
    const ownerTarget = item.subjectRef ? landingFor(item.subjectRef).target : contextTarget;
    const home = dataDestinationFor(item, ownerTarget);
    item.destination = home;
    item.destinationOptions = [home, ...item.destinationOptions.filter((d) => d !== home)];
  }

  // ═══ A PURCHASE SAYS NOTHING ABOUT THE PERSON WHO MADE IT ═══════════════
  //
  // Every value is kept with the document whatever happens (the document row
  // stores its extracted data). On a purchase, a bill or a pay stub the rows
  // that would otherwise land on the person's OWN profile — the total, the tax,
  // the cashier, the merchant's phone — are about the transaction, not about
  // them: writing `totalAmount: 19.16` onto "Robert" is how a receipt used to
  // corrupt a profile. Those rows default to "Saved with document"; the person
  // can still send any one of them to a profile from its row. A row a reasoner
  // placed on a specific record (an odometer on the vehicle) keeps its home.
  if (isTransactional(purpose.purpose)) {
    for (const item of items) {
      if (item.destination !== "profile") continue;
      const owner = item.subjectRef ? landingFor(item.subjectRef).target : contextTarget;
      const family = entityFamily(owner?.profileType, owner?.typeKey);
      if (owner && owner.id && family !== "person" && family !== "pet") continue;
      item.destination = "reference";
      item.destinationOptions = ["reference", ...item.destinationOptions.filter((d) => d !== "reference")];
    }
  }

  // ── Understanding header ──
  const primary = semantic.primarySubject ? targets.get(semantic.primarySubject) : undefined;
  const understanding: DocumentUnderstanding = {
    documentType: semantic.documentType,
    primarySubject: primary,
    relatedEntities: semantic.entities
      .filter((e) => e.ref !== semantic.primarySubject)
      .map((e) => targets.get(e.ref) ?? { kind: "none", name: e.name, id: null }),
    summary: semantic.summary,
    confidence: semantic.confidence,
    purpose,
    recurrenceSummary: semantic.recurrences.length
      ? semantic.recurrences.map((p) => {
          const a = recurrenceAmounts(p);
          const amt = a.perOccurrence ?? a.annual;
          return `${p.label}${amt !== null ? ` · ${money(amt)}` : ""} · ${CADENCE_WORD[p.cadence] || p.cadence}`;
        }).join(" · ")
      : undefined,
  };

  const unresolvedItemIds = actions
    .filter((a) => a.destination === "reference" && a.warnings.some((w) => w.code === "unresolved_target" || w.code === "low_confidence"))
    .flatMap((a) => a.itemIds);

  return {
    understanding,
    actions,
    groups: groupActions(actions),
    items,
    warnings,
    unresolvedItemIds,
  };
}

/**
 * Destinations that are ACTIONS rather than storage. On the plan path the rail
 * owns every one of them, so an item may not also carry one as its home.
 */
/** Rule types a record may hold exactly one of, however many spellings of it
 *  the document prints. */
const SINGLETON_RULE_TYPES: ReadonlySet<string> = new Set(["birthday", "anniversary"]);

/**
 * QA 2026-09-18 BUG-19: may this DATE be written onto the target's record?
 *
 * A person is not a filing cabinet. A citation's `dueDate`, an invoice's
 * `paymentDue`, a policy's `expirationDate` describe the DOCUMENT, and writing
 * them onto the person put "DUE DATE 2026-09-25" on the user's own Info page.
 * The confirm route already keeps such keys on the document
 * (`personFieldScope`); the actions rail is the other door into the same
 * profile, and it now applies the same rule, so the date stays on the
 * document's extractedData (where shared/date-rules derives its calendar and
 * Upcoming entries) and the action becomes a standalone reminder instead.
 * Assets and other records keep every date — a car's registration expiry IS
 * a fact about the car.
 */
function dateBelongsOnRecord(target: TargetRef | undefined, key: string, iso: string): boolean {
  if (!target || target.kind !== "profile" || !target.id) return false;
  const family = entityFamily(target.profileType, target.typeKey);
  if (family !== "person" && family !== "pet") return true;
  return personFieldScope({ key, value: iso }) === "profile";
}

const ACTION_ONLY_DESTINATIONS: ReadonlySet<ExtractionDestination> = new Set([
  "tracker", "profile_tracker", "calendar", "task", "expense", "income",
  "obligation", "liability_payment", "relationship_link", "document_attach",
  "journal", "habit",
]);

/** Where a row's DATA lives once its verb has moved to the actions rail. */
function dataDestinationFor(item: ExtractionItem, target?: TargetRef): ExtractionDestination {
  if (item.group) return "entity_record";
  const family = entityFamily(target?.profileType, target?.typeKey);
  return family === "person" || family === "pet" ? "profile" : "entity_field";
}

// ─── Action builders ─────────────────────────────────────────────────────────

function referenceAction(fact: SemanticFact, doc: SemanticDocument, documentId: string, rows?: Map<string, ExtractionItem>): PushInput {
  return {
    id: `act-ref-${slug(fact.id)}`,
    operation: "NO_ACTION",
    destination: "reference",
    target: { kind: "document", id: documentId, name: doc.documentType || "this document" },
    roles: fact.roles,
    title: fact.label,
    detail: "Reference only — no calendar event, no record created",
    factIds: [fact.id],
    itemIds: [...fact.itemIds],
    payload: { key: fieldKeyFor(fact, rows), value: fact.value, calendarOptOut: true },
    origin: "stated",
    selected: true,
    confidence: fact.confidence,
    warnings: [],
    stage: 4,
    dedupeKey: stableKey([documentId, "reference", fact.id]),
  };
}

function unresolvedAction(fact: SemanticFact, target: TargetRef, documentId: string, rows?: Map<string, ExtractionItem>): PushInput {
  return {
    id: `act-ask-${slug(fact.id)}`,
    operation: "NO_ACTION",
    destination: "reference",
    target,
    roles: fact.roles,
    title: fact.label,
    detail: `Found this, but not sure where it belongs${target.name ? ` — it seems to be about ${target.name}` : ""}.`,
    factIds: [fact.id],
    itemIds: [...fact.itemIds],
    payload: { key: fieldKeyFor(fact, rows), value: fact.value },
    origin: "stated",
    selected: false,
    confidence: fact.confidence,
    warnings: [{
      code: "unresolved_target", blocking: true,
      message: target.name
        ? `No record found for "${target.name}". Pick where this should go.`
        : "Pick where this should go.",
    }],
    stage: 4,
    dedupeKey: stableKey([documentId, "ask", fact.id]),
  };
}

/**
 * Route a money fact by WHAT KIND of money it is.
 *
 * Returns null for the kinds that are genuinely fields on a record — a balance,
 * a rate — so the caller's field pass handles them, and a balance additionally
 * reaches the tracker pass as a point in time.
 *
 * The three kinds with no home are the reason this function exists at all. A
 * refund is not income, a credit is not income, and a transfer between the
 * user's own records is neither income nor an expense. Filing any of them as
 * one would inflate a number the user relies on, and they would only find out
 * by wondering why a month looked wrong.
 */
function financialAction(
  fact: SemanticFact,
  landing: { target: TargetRef; group?: string },
  index: EntityIndex,
  documentId: string,
  today: string,
  rows: Map<string, ExtractionItem>,
  docFinancialStatus: FinancialStatus = "pending",
): PushInput | null {
  const amount = Number(fact.value);
  const when = normalizeDateString(fact.date) || today;
  const target = landing.target;
  const targetIsLiability = target.kind === "profile" && target.profileType
    && LIABILITY_PROFILE_TYPES.has(target.profileType);
  const base = {
    id: `act-money-${slug(fact.id)}`,
    roles: fact.roles,
    factIds: [fact.id],
    itemIds: [...fact.itemIds],
    origin: "stated" as const,
    confidence: fact.confidence,
    warnings: [] as ActionWarning[],
    stage: 2 as const,
  };

  const unsupported = (reason: string, code: UnsupportedReasonCode): PushInput => ({
    ...base,
    operation: "NO_ACTION",
    destination: "unsupported",
    target: { kind: "none", id: null, name: fact.label },
    title: `${fact.label} — ${money(amount)}`,
    detail: `Understood as a ${fact.financialKind}.`,
    payload: { key: fieldKeyFor(fact, rows), value: fact.value, amount, date: when },
    selected: false,
    savable: false,
    unsupportedCode: code,
    unsupportedReason: reason,
    writesLabel: "Nothing — no compatible record exists",
    dedupeKey: stableKey([documentId, "money", fact.id]),
  });

  switch (fact.financialKind) {
    case "payment":
      // Against a debt, this is a payment — it moves a balance and belongs in
      // the payment ledger. Filing it as an expense as well would double the
      // month's outgoings.
      if (targetIsLiability && target.id) {
        return {
          ...base,
          operation: "RECORD",
          destination: "liability_payment",
          target: { kind: "liability_payment", id: target.id, name: target.name },
          title: `Record payment — ${money(amount)}`,
          detail: [targetLabel(target), when].filter(Boolean).join(" · "),
          payload: {
            liabilityId: target.id, amount, date: when,
            paymentType: fact.label.toLowerCase().includes("partial") ? "partial" : undefined,
            _source: { documentId, factIds: [fact.id] },
          },
          selected: confidenceTier(fact.confidence) !== "low",
          dedupeKey: stableKey([documentId, "payment", target.id, fact.id]),
        };
      }
      // Paid to someone who is not a debt of ours — that is a charge. A
      // "payment" fact is money that MOVED, so it is paid whatever the
      // document as a whole is.
      return expenseAction(base, fact, target, amount, when, documentId, "payment", "paid");

    case "charge":
    case "fee":
      // A charge is a cost INCURRED. Whether it was paid is a property of
      // the document — an invoice's charges are owed, a receipt's are paid.
      return expenseAction(base, fact, target, amount, when, documentId, fact.financialKind, docFinancialStatus);

    case "income":
      return {
        ...base,
        operation: "CREATE",
        destination: "income",
        target: { kind: "income", id: null, name: fact.label },
        title: `Record income — ${money(amount)}`,
        detail: [targetLabel(target), when].filter(Boolean).join(" · "),
        payload: {
          name: fact.label, amount, date: when,
          linkedProfileId: target.kind === "profile" ? target.id : undefined,
          _source: { documentId, factIds: [fact.id] },
        },
        selected: confidenceTier(fact.confidence) !== "low",
        dedupeKey: stableKey([documentId, "income", fact.id]),
      };

    case "refund":
      return unsupported(
        "A refund is not income and not an expense, and this app has no refund record. Filing it as either would move a number you rely on in the wrong direction.",
        "no_record_type");
    case "credit":
      return unsupported(
        "An account credit is not income, and this app has no credit record. It stays on the document.",
        "no_record_type");
    case "transfer":
      return unsupported(
        "A transfer between your own records is neither income nor an expense, and this app has no transfer record. Counting it as either would invent money.",
        "no_record_type");
    case "estimate":
      return unsupported(
        "This is a quote or a projection, not a transaction that happened. It stays on the document rather than entering the ledger.",
        "not_a_ledger_event");

    // A balance and a rate are FIELDS. Returning null sends them to the field
    // pass — and a balance also reaches the tracker pass, which is what makes
    // "append the balance to the Loan Balance tracker" work.
    case "balance":
    case "rate":
    default:
      return null;
  }
}

function expenseAction(
  base: any,
  fact: SemanticFact,
  target: TargetRef,
  amount: number,
  when: string,
  documentId: string,
  kind: string,
  financialStatus: FinancialStatus,
): PushInput {
  // RULE 3: only money that was PAID enters the ledger. An unpaid invoice,
  // a quote or an estimate is shown — the user should see the engine
  // understood it — but it cannot be saved as an expense until the payment
  // is recorded. The executor refuses it again at the write (server/
  // action-executor), so an edited request body gets no further.
  const paid = financialStatus === "paid";
  const unpaidReason = UNPAID_EXPENSE_REASON[financialStatus] ?? UNPAID_EXPENSE_REASON.pending;
  return {
    ...base,
    operation: "CREATE",
    destination: "expense",
    target: { kind: "expense", id: null, name: fact.label },
    title: `${kind === "fee" ? "Record fee" : "Record expense"} — ${money(amount)}`,
    detail: [targetLabel(target), when, paid ? undefined : financialStatus].filter(Boolean).join(" · "),
    payload: {
      description: fact.label, amount, date: when,
      category: "general",
      financialStatus,
      linkedProfileId: target.kind === "profile" ? target.id : undefined,
      _source: { documentId, factIds: [fact.id] },
    },
    selected: paid && confidenceTier(fact.confidence) !== "low",
    ...(paid ? {} : {
      savable: false,
      unsupportedCode: "not_a_ledger_event" as const,
      unsupportedReason: unpaidReason,
      writesLabel: "Nothing — no payment has been recorded",
    }),
    dedupeKey: stableKey([documentId, "expense", fact.id]),
  };
}

/**
 * The one record a transactional document makes: an expense for a purchase or
 * a bill, an income entry for a pay stub. Every figure on it is grouped here —
 * merchant, total, subtotal, tax, tip, line items, date, time, order details —
 * so the review shows ONE card the person can edit, not a row per number.
 *
 * Searches before it creates: an expense already in Finance for the same
 * amount on the same day is offered as a LINK to that record (the document
 * is attached to it), never a second expense.
 */
function transactionAction(input: {
  transaction: TransactionReading;
  purpose: PurposeReading;
  documentId: string;
  documentName?: string;
  today: string;
  owner?: TargetRef;
  ownerId?: string;
  financialStatus: FinancialStatus;
  factIds: string[];
  itemIds: string[];
  index: EntityIndex;
}): PushInput {
  const { transaction: t, purpose, documentId, today, owner, ownerId } = input;
  const amount = t.amount ?? 0;
  const date = t.date?.iso || today;
  const who = t.counterparty?.name;
  const confident = purpose.confidence >= PURPOSE_CONFIDENT;
  const details = {
    subtotal: t.subtotal?.value,
    tax: t.tax?.value,
    taxRate: t.taxRate?.value,
    tip: t.tip?.value,
    discount: t.discount?.value,
    fees: t.fees.map((f) => f.value),
    time: t.time?.value,
    lineItems: t.lineItems.map((l) => ({ name: l.name, amount: l.amount, quantity: l.quantity })),
    references: t.references.map((r) => ({ label: r.label, value: r.value })),
    amountBasis: t.amountBasis,
  };
  const warnings: ActionWarning[] = [];
  if (t.amountBasis === "summed") {
    warnings.push({
      code: "derived_value", blocking: false,
      message: `${money(amount)} is added up from the parts on the page — no total was printed.`,
    });
  }
  if (!confident) {
    warnings.push({
      code: "low_confidence", blocking: false,
      message: `Not fully sure what this document is for — check the ${t.direction === "in" ? "income" : "expense"} before saving.`,
    });
  }

  if (t.direction === "in") {
    const name = who || input.documentName || "Paycheck";
    return {
      id: "act-transaction",
      operation: "CREATE",
      destination: "income",
      target: { kind: "income", id: null, name },
      roles: ["financial"],
      title: `Record income — ${money(amount)}${who ? ` · ${who}` : ""}`,
      detail: [date, t.gross ? `gross ${money(t.gross.value)}` : null, owner?.name].filter(Boolean).join(" · "),
      factIds: input.factIds,
      itemIds: input.itemIds,
      payload: {
        transaction: true,
        name, amount, date,
        gross: t.gross?.value,
        deductions: t.deductions.map((d) => d.value),
        periodStart: t.period?.start,
        periodEnd: t.period?.end,
        profileId: ownerId,
        profileName: owner?.name,
        ...details,
        _source: { documentId, itemIds: input.itemIds },
      },
      origin: "stated",
      selected: confident,
      confidence: purpose.confidence,
      warnings,
      stage: 2,
      dedupeKey: stableKey([documentId, "transaction"]),
    };
  }

  const paid = input.financialStatus === "paid" || input.purpose.purpose === "purchase";
  const financialStatus: FinancialStatus = paid ? "paid" : input.financialStatus;
  const description = who || input.documentName || "Purchase";
  // Search before suggesting: the same money on the same day already in
  // Finance is THIS purchase, recorded by hand or by an earlier upload.
  const existing = input.index.expenses.find((e) =>
    typeof e.amount === "number" && Math.abs(e.amount - amount) < 0.005
    && String(e.date ?? "").slice(0, 10) === date);
  const payload = {
    transaction: true,
    description,
    vendor: who,
    amount, date,
    category: t.category || "general",
    financialStatus,
    linkedProfileId: ownerId,
    profileName: owner?.name,
    includeItems: t.lineItems.length > 0,
    existingExpenseId: existing?.id,
    ...details,
    _source: { documentId, itemIds: input.itemIds },
  };
  if (existing) {
    return {
      id: "act-transaction",
      operation: "LINK",
      destination: "expense",
      target: { kind: "expense", id: existing.id, name: existing.description || description },
      roles: ["financial"],
      title: `Already in Finance — ${money(amount)}${who ? ` · ${who}` : ""}`,
      detail: [date, owner?.name].filter(Boolean).join(" · "),
      factIds: input.factIds,
      itemIds: input.itemIds,
      payload,
      origin: "stated",
      selected: true,
      confidence: purpose.confidence,
      warnings: [...warnings, {
        code: "duplicate_record", blocking: false,
        message: `"${existing.description || "An expense"}" for ${money(amount)} on ${prettyDay(date)} is already recorded — this document will be attached to it instead of adding a second expense.`,
      }],
      stage: 2,
      dedupeKey: stableKey([documentId, "transaction"]),
      writesLabel: `Attaches this document to the existing ${money(amount)} expense — nothing new is created`,
    };
  }
  return {
    id: "act-transaction",
    operation: "CREATE",
    destination: "expense",
    target: { kind: "expense", id: null, name: description },
    roles: ["financial"],
    title: `Add expense — ${money(amount)}${who ? ` · ${who}` : ""}`,
    detail: [date, owner?.name, paid ? undefined : financialStatus].filter(Boolean).join(" · "),
    factIds: input.factIds,
    itemIds: input.itemIds,
    payload,
    origin: "stated",
    selected: paid && confident,
    confidence: purpose.confidence,
    warnings,
    ...(paid ? {} : {
      savable: false,
      unsupportedCode: "not_a_ledger_event" as const,
      unsupportedReason: UNPAID_EXPENSE_REASON[financialStatus] ?? UNPAID_EXPENSE_REASON.pending,
      writesLabel: "Nothing — no payment has been recorded",
    }),
    stage: 2,
    dedupeKey: stableKey([documentId, "transaction"]),
  };
}

/** Why a non-paid amount stays on the document, in the words the row shows. */
const UNPAID_EXPENSE_REASON: Record<FinancialStatus, string> = {
  estimated: "This is an estimate — a projection, not a charge. It stays on the document until you record the payment.",
  quoted: "This is a quote — a price offered, not money spent. It stays on the document until you record the payment.",
  invoiced: "This is an unpaid invoice — it stays on the document until you record the payment.",
  unpaid: "Nothing has been paid yet — it stays on the document until you record the payment.",
  scheduled: "This payment is scheduled, not made — it stays on the document until it goes through.",
  pending: "No evidence this was paid — it stays on the document until you record the payment.",
  paid: "",
  refunded: "This money was refunded — a refund is not an expense.",
};

/**
 * The money facts that are PARTS of another money fact on the same document.
 *
 * Purely arithmetic, and therefore document-agnostic: within one subject and
 * one day, if some subset of the charges sums to another charge, that other one
 * is the total and the subset are its components. A $75 subtotal plus $6.19 tax
 * makes the $81.19 total; six line items plus shipping make an invoice total;
 * neither case needs the words "subtotal" or "tax" to appear anywhere.
 *
 * Only ever suppresses when a genuine total is found, and never suppresses the
 * total itself — the safe failure is three expenses, which is what the user
 * already had, not zero.
 */
export function componentAmountIds(
  facts: readonly SemanticFact[],
  claimed: ReadonlySet<string> = new Set(),
): { componentFactIds: Set<string>; total: number | null } {
  const spendable = new Set(["charge", "fee", "payment"]);
  const money = facts.filter((f) =>
    !claimed.has(f.id)
    && f.roles.includes("financial")
    && f.financialKind && spendable.has(f.financialKind)
    && isFinite(Number(f.value)) && Number(f.value) > 0);
  const componentFactIds = new Set<string>();
  if (money.length < 3) return { componentFactIds, total: null };

  // Group by what the money is ABOUT and WHEN — two purchases on one statement
  // are two totals, and merging them would suppress a real expense. A fact
  // with no date of its own (a receipt's line items usually carry none; only
  // the total is dated) joins every dated group of its subject: keying it
  // under "" put the components in one group and the total in another, so a
  // $8.99 + $5.49 = $14.48 receipt was filed as three expenses.
  const bySubject = new Map<string, SemanticFact[]>();
  for (const f of money) {
    const arr = bySubject.get(f.subject.entityRef);
    if (arr) arr.push(f); else bySubject.set(f.subject.entityRef, [f]);
  }
  const groups = new Map<string, SemanticFact[]>();
  for (const [ref, facts] of bySubject) {
    const dated = facts.filter((f) => normalizeDateString(f.date));
    const undated = facts.filter((f) => !normalizeDateString(f.date));
    const dates = Array.from(new Set(dated.map((f) => normalizeDateString(f.date))));
    if (dates.length <= 1) { groups.set(`${ref}:${dates[0] || ""}`, facts); continue; }
    for (const d of dates) groups.set(`${ref}:${d}`, [...dated.filter((f) => normalizeDateString(f.date) === d), ...undated]);
  }

  let total: number | null = null;
  for (const group of groups.values()) {
    if (group.length < 3) continue;
    // Largest first: the total is the one the others add up to.
    const sorted = [...group].sort((a, b) => Number(b.value) - Number(a.value));
    for (const candidate of sorted) {
      const others = group.filter((f) => f.id !== candidate.id);
      const sum = others.reduce((n, f) => n + Number(f.value), 0);
      const target = Number(candidate.value);
      // A cent of tolerance, or a hundredth of a percent on large figures.
      if (Math.abs(sum - target) <= Math.max(0.011, target * 0.0001)) {
        for (const f of others) componentFactIds.add(f.id);
        total = total === null ? target : total;
        break;
      }
    }
  }
  return { componentFactIds, total };
}

/**
 * A component amount, kept and explained rather than filed as its own expense.
 *
 * NO_ACTION keeps it out of the Suggested Actions list — it is not something to
 * do — while the row still carries what happened to it, so "why is the tax not
 * an expense?" has a visible answer instead of looking like a dropped field.
 */
function componentAction(
  fact: SemanticFact,
  total: number | null,
  documentId: string,
  rows: Map<string, ExtractionItem>,
): PushInput {
  const amount = Number(fact.value);
  return {
    id: `act-part-${slug(fact.id)}`,
    operation: "NO_ACTION",
    destination: "reference",
    target: { kind: "none", id: null, name: fact.label },
    roles: fact.roles,
    title: `${fact.label} — ${money(amount)}`,
    detail: total !== null
      ? `Part of the ${money(total)} total — recorded once, on the total.`
      : "Part of a larger total — recorded once, on the total.",
    factIds: [fact.id],
    itemIds: [...fact.itemIds],
    payload: { key: fieldKeyFor(fact, rows), value: fact.value, amount },
    origin: "stated",
    selected: false,
    confidence: fact.confidence,
    warnings: [],
    stage: 2,
    savable: false,
    writesLabel: "Nothing — counted once, on the total",
    dedupeKey: stableKey([documentId, "part", fact.id]),
  };
}

/**
 * The document says an existing record's state is now X.
 *
 * Only ever an UPDATE on something that already exists — a status is a fact
 * about a record, and a record we cannot find has no status to change.
 */
function statusAction(
  fact: SemanticFact,
  landing: { target: TargetRef; group?: string },
  documentId: string,
  rows: Map<string, ExtractionItem>,
): PushInput {
  const target = landing.target;
  const base = {
    id: `act-status-${slug(fact.id)}`,
    roles: fact.roles,
    factIds: [fact.id],
    itemIds: [...fact.itemIds],
    origin: "stated" as const,
    confidence: fact.confidence,
    warnings: [] as ActionWarning[],
    stage: 2 as const,
    dedupeKey: stableKey([documentId, "status", target.id ?? "", fact.id]),
  };
  if (!target.id || target.kind !== "profile") {
    return {
      ...base,
      operation: "NO_ACTION",
      destination: "unsupported",
      target: { kind: "none", id: null, name: fact.label },
      title: `Marked ${fact.status}`,
      detail: fact.label,
      payload: { status: fact.status },
      selected: false,
      savable: false,
      unsupportedCode: "no_matching_record",
      unsupportedReason: `No record found to mark ${fact.status}.`,
      writesLabel: "Nothing — no matching record",
    };
  }
  return {
    ...base,
    operation: "UPDATE",
    destination: "entity_field",
    target,
    title: `Mark ${target.name} ${fact.status}`,
    detail: fact.label,
    payload: {
      profileId: target.id,
      group: landing.group,
      fields: { status: fact.status },
      _source: { documentId, factIds: [fact.id] },
    },
    selected: confidenceTier(fact.confidence) !== "low",
  };
}

/**
 * A measurement becomes a point on a tracker.
 *
 * Tracker IDENTITY is resolved through the same key the rest of the app uses,
 * so "Body Weight", "Weight" and "Weight [lbs]" all find one tracker instead of
 * minting a third. Appending to an existing tracker is an APPEND; a genuinely
 * new concept is a CREATE the user can see and decline.
 */
function measurementAction(
  fact: SemanticFact,
  target: TargetRef,
  index: EntityIndex,
  documentId: string,
  today: string,
): PushInput {
  // RULE 2 — append to the tracker that already represents this metric rather
  // than minting another beside it.
  //
  // Name identity alone is not enough. A loan statement says "Current Balance"
  // and the tracker is called "Loan Balance": the same metric under two names,
  // and matching on the name would create a second balance chart for the same
  // loan. So the search is scoped by ENTITY first — a tracker already attached
  // to this record, measuring the same KIND of thing — and falls back to name
  // identity for everything else.
  const wanted = trackerIdentityKey(fact.label);
  const ownedByTarget = target.kind === "profile" && target.id
    ? index.trackers.filter((t) => (t.linkedProfiles || []).includes(target.id!))
    : [];
  const existing =
    // Exact metric name, on a tracker this record owns.
    ownedByTarget.find((t) => trackerIdentityKey(t.name) === wanted)
    // A balance is THE balance of the thing it belongs to; one per record.
    ?? (fact.financialKind === "balance"
      ? ownedByTarget.find((t) => /balance/i.test(t.name))
      : undefined)
    // Otherwise, name identity anywhere.
    ?? index.trackers.find((t) => trackerIdentityKey(t.name) === wanted);
  const num = Number(fact.value);
  const value = isFinite(num) ? num : fact.value;
  const when = normalizeDateString(fact.date) || today;
  return {
    id: `act-measure-${slug(fact.id)}`,
    operation: existing ? "APPEND" : "CREATE",
    destination: "tracker",
    target: existing
      ? { kind: "tracker", id: existing.id, name: existing.name }
      : { kind: "tracker", id: null, name: fact.label },
    roles: fact.roles,
    title: existing
      ? `Add to ${existing.name} — ${String(value)}${fact.unit ? ` ${fact.unit}` : ""}`
      : `Start tracking ${fact.label} — ${String(value)}${fact.unit ? ` ${fact.unit}` : ""}`,
    detail: [targetLabel(target), when].filter(Boolean).join(" · "),
    factIds: [fact.id],
    itemIds: [...fact.itemIds],
    payload: {
      trackerId: existing?.id,
      trackerName: existing?.name ?? fact.label,
      values: { value },
      unit: fact.unit || existing?.unit || "",
      date: when,
      profileId: target.kind === "profile" ? target.id : undefined,
      source: documentId,
      _source: { documentId, factIds: [fact.id] },
    },
    origin: "stated",
    // A new chart is opt-in (owner, 2026-12-01); adding to one already kept is not.
    selected: Boolean(existing) && confidenceTier(fact.confidence) !== "low",
    confidence: fact.confidence,
    warnings: confidenceTier(fact.confidence) === "low"
      ? [{ code: "low_confidence", blocking: true, message: `Not sure what "${fact.label}" measures. Confirm before tracking it.` }]
      : [],
    stage: 2,
    dedupeKey: stableKey([documentId, "tracker", existing?.id ?? wanted, when]),
  };
}

/**
 * A date the reasoner called actionable, checked against the rule engine that
 * actually owns dates.
 *
 * The engine gets the last word in BOTH directions. If it says the field is
 * informational, the date is downgraded to reference no matter how confident
 * the reasoner was — this is what stops a signature date becoming an annual
 * May 20th event. If it says the field is actionable, the date reaches the
 * calendar by being ON the record (a derived rule), so no standalone event is
 * proposed and there is nothing to duplicate.
 */
function dateActionFor(
  fact: SemanticFact,
  landing: { target: TargetRef; group?: string },
  doc: SemanticDocument,
  documentId: string,
  rows?: Map<string, ExtractionItem>,
): PushInput {
  const key = fieldKeyFor(fact, rows);
  const iso = normalizeDateString(fact.value) || normalizeDateString(fact.date);
  const cls = classifyDateField(key, doc.documentType);

  if (!iso || !cls.actionable || fact.volatility === "historical") {
    return {
      ...referenceAction(fact, doc, documentId, rows),
      detail: iso
        ? `${fact.label} is a historical date — kept on the document, no calendar entry.`
        : "Reference only — no calendar event, no record created",
    };
  }

  const onRecord = dateBelongsOnRecord(landing.target, key, iso);
  const recurring = cls.recurrence !== "none";
  const word = DATE_RULE_WORD[cls.ruleType] ?? "Date";
  // A recurring date needs an EVENT as well as the field, or it is not on the
  // calendar as a repeating thing at all — a birthday written only to the
  // profile shows up as one day, once. Everything else keeps the derived-only
  // behaviour, which is what stops a renewal from existing in two places.
  const alsoEvent = recurring || !onRecord;
  const eventTitle = cls.ruleType === "birthday"
    ? `🎂 ${landing.target.name ? `${landing.target.name}'s ` : ""}Birthday`
    : `${fact.label} — ${doc.documentType || "document"}`;
  return {
    id: `act-date-${slug(fact.id)}`,
    operation: onRecord ? "UPDATE" : "CREATE",
    destination: "calendar",
    target: onRecord
      ? { ...landing.target, kind: "profile" }
      : { kind: "event", id: null, name: fact.label },
    roles: fact.roles,
    title: recurring ? `${word} — ${fact.label} (every year)` : `${word} — ${fact.label}`,
    detail: [
      iso,
      recurring ? `repeats ${cls.recurrence}` : null,
      onRecord ? `on ${landing.target.name}` : "standalone reminder",
    ].filter(Boolean).join(" · "),
    factIds: [fact.id],
    itemIds: [...fact.itemIds],
    payload: {
      key, label: fact.label, date: iso, ruleType: cls.ruleType,
      recurrence: cls.recurrence,
      documentExpiration: cls.ruleType === "expiration"
        && (fact.roles.includes("document_metadata")
          || /^(document|doc|policy|permit|licen[cs]e|certificate|passport)/i.test(key)),
      profileId: onRecord ? landing.target.id : undefined,
      group: landing.group,
      derived: onRecord,
      // The field write this rule is derived FROM. Writing it is what puts the
      // date on the calendar; for a one-off there is no separate event to
      // create, and so nothing that can fall out of step with the record.
      fields: onRecord ? { [key]: iso } : undefined,
      createEvent: alsoEvent,
      title: eventTitle,
      _source: { documentId, factIds: [fact.id] },
    },
    origin: "implied",
    selected: true,
    confidence: fact.confidence,
    warnings: [],
    stage: 4,
    dedupeKey: stableKey([documentId, "date", landing.target.id ?? "", key, cls.ruleType]),
  };
}

// ─── Bundled-cost detection ──────────────────────────────────────────────────

/**
 * Is this recurring cost already carried inside something else the user pays?
 *
 * Stated universally: a liability related to the same subject that already
 * records a bundled figure is paying this cost on the user's behalf. A
 * homeowners premium inside a mortgage escrow is the case that motivated it,
 * but the shape — "a related obligation already includes this" — is the same
 * for an HOA fee inside a lease, or a service plan inside a lease payment.
 */
function bundledCarrier(
  doc: SemanticDocument,
  targets: Map<string, TargetRef>,
  index: EntityIndex,
  pattern: RecurrencePattern,
  subject: TargetRef,
): string | null {
  if (!subject.id) return null;
  const BUNDLE_FIELDS = ["escrowmonthly", "escrowincludesinsurance", "homeownersinsurance", "bundledcosts"];
  for (const p of index.profiles) {
    if (p.type !== "liability" && p.type !== "loan") continue;
    const fields = p.fields || {};
    const relatesToSubject =
      alnum(fields.propertyAddress) === alnum(subject.name) ||
      (index.links || []).some(
        (l) => (l.from === p.id && l.to === subject.id) || (l.to === p.id && l.from === subject.id),
      );
    if (!relatesToSubject) continue;
    for (const [k, v] of Object.entries(fields)) {
      if (!BUNDLE_FIELDS.includes(alnum(k))) continue;
      if (v === true) return p.name;
      const n = Number(v);
      if (isFinite(n) && n > 0) return p.name;
    }
  }
  return null;
}

// ─── Presentation ────────────────────────────────────────────────────────────

/**
 * Exactly what record this action will create or change, in the app's own
 * vocabulary. Shown on the row BEFORE the user saves, so pressing Save is never
 * a surprise about which part of the app just changed.
 */
function describeWrite(
  destination: ExtractionDestination,
  operation: ActionOperation,
  payload: Record<string, any> | undefined,
  target: TargetRef | undefined,
): string {
  const p = payload || {};
  const on = target?.name ? ` on ${target.name}` : "";
  switch (destination) {
    case "profile":
    case "entity_field":
      return `Updates ${Object.keys(p.fields || {}).length} field(s)${on}`;
    case "entity_record":
      return `Updates ${Object.keys(p.fields || {}).length} field(s) under "${p.group}"${on}`;
    case "structured_append":
      return `Adds ${(p.rows || []).length} row(s) to ${p.arrayKey}${on}`;
    case "obligation":
      return operation === "UPDATE"
        ? `Updates the recurring bill${on}`
        : "Would create a recurring bill";
    case "liability_payment":
      return `Records a payment of ${money(Number(p.amount) || 0)}${on}, and updates the balance`;
    case "expense":
      return p.isRecurring || (p.frequency && p.frequency !== "once")
        ? `Creates a recurring expense · ${money(Number(p.amount) || 0)} · ${p.frequency || "monthly"}`
        : `Creates an expense · ${money(Number(p.amount) || 0)} · ${p.category || "general"}`;
    case "income":
      return p.frequency && p.frequency !== "once"
        ? `Creates recurring income · ${money(Number(p.amount) || 0)} · ${p.frequency}`
        : `Creates an income entry · ${money(Number(p.amount) || 0)}`;
    case "tracker":
      return operation === "APPEND"
        ? `Adds an entry to the ${target?.name} tracker`
        : `Creates a ${target?.name} tracker and its first entry`;
    case "profile_tracker":
      return `Updates ${Object.keys(p.fields || {}).length} field(s) and adds an entry to the ${target?.name} tracker`;
    case "calendar": {
      const repeats = p.recurrence && p.recurrence !== "none" ? ` repeating ${p.recurrence}` : "";
      if (p.derived && p.createEvent) {
        return `Sets ${p.key}${on} and adds a calendar entry on ${p.date}${repeats}`;
      }
      if (p.derived) {
        return `Sets ${p.key} — the reminder follows from the record, no separate event`;
      }
      return `Creates a calendar event on ${p.date}${repeats}`;
    }
    case "task":
      return p.recurrence
        ? `Creates a repeating task (${p.recurrence})${p.dueDate ? ` from ${p.dueDate}` : ""}`
        : `Creates a task${p.dueDate ? ` due ${p.dueDate}` : ""}`;
    case "note":
      return `Saves a note${on}`;
    case "journal":
      return `Saves a journal entry dated ${p.date || "today"}${on}`;
    case "habit":
      return `Starts a habit "${p.name || target?.name || ""}" (${p.frequency || "daily"})`;
    case "relationship_link":
      return `Links two records (${p.type})`;
    case "document_attach":
      return `Files this document under ${target?.name}`;
    case "reference":
      return "Kept on the document only — nothing else changes";
    default:
      return "";
  }
}

function targetLabel(t: TargetRef | undefined): string {
  if (!t || !t.name) return "";
  const kind = t.profileType
    ? t.profileType.charAt(0).toUpperCase() + t.profileType.slice(1)
    : t.kind === "profile" ? "Profile" : "";
  return kind ? `${kind}: ${t.name}` : t.name;
}

/**
 * Is this value written as a calendar day, rather than a number that merely
 * parses as one? "2018" (a year built) and "12345" (an NAIC code) must never
 * reach the date engine because of what their field happens to be called.
 */
function isDateValue(v: unknown): boolean {
  if (v instanceof Date) return !isNaN(v.getTime());
  const s = String(v ?? "").trim();
  return /\d{1,4}[-/.]\d{1,2}[-/.]\d{1,4}/.test(s)
    || /\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+\d{1,2}/i.test(s)
    || /\b\d{1,2}\s+(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+\d{4}/i.test(s);
}

/** One calendar day, whichever way it was written, or "" when it is not one. */
function dayOf(value: unknown): string {
  return normalizeDateString(value) || bareDateOf(value) || "";
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "2027-04-05" → "Apr 5, 2027". No clock and no timezone: a calendar day. */
export function prettyDay(value: unknown): string {
  const iso = dayOf(value);
  const m = iso ? /^(\d{4})-(\d{2})-(\d{2})/.exec(iso) : null;
  if (!m) return String(value ?? "");
  return `${MONTHS[Number(m[2]) - 1]} ${Number(m[3])}, ${m[1]}`;
}

/**
 * The downstream effects of one date action, derived from what the app
 * actually does with a date (see ProposedAction.effects).
 *
 *   • the write:   on the record, or kept on the document, or no change
 *   • the rule:    a Date Rule is derived from that stored field
 *                  (shared/date-rules), so no copy is created
 *   • Calendar:    the rule's occurrence, or a standalone event when no
 *                  stored field can carry the date
 *   • Upcoming:    every rule feeds Upcoming, and expirations also feed the
 *                  Executive dashboard's "expiring & due" list
 *   • alerts:      only for the rule types the notification bell raises
 */
export function dateActionEffects(a: {
  destination: ExtractionDestination;
  target?: TargetRef;
  payload: Record<string, any>;
}): ActionEffect[] {
  if (a.destination !== "calendar") return [];
  const p = a.payload || {};
  const day = prettyDay(p.date);
  const ruleType = String(p.ruleType || "") as DateRuleType;
  const label = p.label || (p.key ? humanKey(String(p.key)) : "Date");
  const onRecord = Boolean(p.fields && p.profileId);
  const recurrence = String(p.recurrence || "none");
  const repeats = recurrence !== "none" ? `, repeating ${recurrence}` : "";
  const out: ActionEffect[] = [];

  // 1. Where the date is stored, and whether that changes anything.
  if (onRecord) {
    const where = a.target?.name ? ` on ${a.target.name}` : "";
    if (p.existingValue !== undefined && dayOf(p.existingValue) === dayOf(p.date)) {
      out.push({ kind: "no_change", label: `${label} already ${day}${where} — no change` });
    } else if (p.existingValue !== undefined && p.existingValue !== null && String(p.existingValue).trim() !== "") {
      out.push({ kind: "update_date", label: `Update ${label}${where} from ${prettyDay(p.existingValue)} → ${day}` });
    } else {
      out.push({ kind: "save_date", label: `Save ${label}: ${day}${where}` });
    }
  } else if (p.key && !p.periodKind) {
    out.push({ kind: "save_date", label: `Save ${label}: ${day} on this document` });
  }

  // 2. The rule, which exists only when a STORED field carries the date. A
  //    computed deadline (a warranty's end) has no field; its event is its home.
  const derivesRule = Boolean(p.key) && !p.periodKind && Boolean(ruleType);
  if (derivesRule) {
    const word = ruleTypeLabel(ruleType).toLowerCase();
    out.push({ kind: "date_rule", label: `Create ${word} rule for ${day}${repeats}` });
  }

  // 3. The calendar. A standalone event beside a rule on the same document and
  //    day is shadowed (shared/calendar-adapters), so it is still ONE entry.
  if (p.createEvent) {
    out.push({ kind: "event", label: `Add "${p.title || a.target?.name || label}" to Calendar on ${day}${repeats}` });
  } else if (derivesRule) {
    out.push({ kind: "calendar", label: `Show on Calendar on ${day}` });
  }

  // 4. Upcoming / Executive, and 5. alerts — the same predicates those
  //    surfaces filter with, so the list cannot overpromise.
  if (derivesRule || p.createEvent) {
    const source = onRecord ? "profile" : "document";
    const rule = { ruleType, sourceEntityType: source } as const;
    out.push({
      kind: "upcoming",
      label: isDocumentAttentionRule(rule as any)
        ? "Show in Upcoming and the Executive dashboard's expiring & due list"
        : "Show in Upcoming dates",
    });
    if (ruleType && isAlertDateRule(rule as any)) {
      const verb = dateRuleAlertWords(ruleType)[3];
      out.push({ kind: "notification", label: `Notify before it ${verb}` });
    }
  }
  return out;
}

function humanKey(key: string): string {
  const leaf = key.split(".").pop() || key;
  return leaf
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .replace(/\b\w/g, (c) => c.toUpperCase())
    .trim();
}

/**
 * Which of a document's own dates it may derive rules from, given the
 * reviewed plan.
 *
 * A document derives a Date Rule from every actionable date in its
 * extractedData (shared/date-rules.rulesFromDocuments), so a date the rail did
 * not show, or one the user unticked, still became an expiration on the
 * calendar, in Upcoming and on the bell. That write went round the rail. This
 * is the gate: a date the document holds reaches those surfaces only while a
 * SELECTED calendar action in the plan names it. Every other date is recorded
 * as a calendar opt-out, the mechanism the rule engine already honours. A date
 * re-ticked on a later confirmation is cleared from the list again.
 *
 * Pure: the caller reads and writes the document.
 */
export function documentDateOptOuts(
  extractedData: Record<string, any> | null | undefined,
  actions: readonly Pick<ProposedAction, "destination" | "operation" | "selected" | "savable" | "payload">[],
  opts: { documentId: string; contextKey?: string; name?: string },
): { optOut: string[]; changed: boolean } {
  const data = extractedData && typeof extractedData === "object" ? extractedData : {};
  const prior: string[] = Array.isArray((data as any)[CALENDAR_OPT_OUT_KEY])
    ? (data as any)[CALENDAR_OPT_OUT_KEY].map((v: any) => String(v)) : [];
  const norm = (v: string) => String(v ?? "").split(".").map(normalizeFieldKey).filter(Boolean).join(".");
  const leaf = (v: string) => normalizeFieldKey(String(v ?? "").split(".").pop() || "");

  const shown = new Set<string>();
  for (const a of actions) {
    if (a.destination !== "calendar" || a.operation === "NO_ACTION") continue;
    if (!a.selected || a.savable === false) continue;
    if (a.payload?.key) { shown.add(norm(a.payload.key)); shown.add(leaf(a.payload.key)); }
  }

  // Every rule the document would derive with nothing opted out.
  const { [CALENDAR_OPT_OUT_KEY]: _ignored, ...bare } = data as Record<string, any>;
  const rules = rulesFromDocuments([{
    id: opts.documentId, name: opts.name || "Document", type: opts.contextKey || "", extractedData: bare,
  }]);
  const isShown = (field: string, path: string) =>
    shown.has(norm(path)) || shown.has(norm(field)) || shown.has(leaf(path));

  const next = new Set<string>();
  for (const k of prior) {
    // A prior opt-out stands unless the user just chose that date again.
    if (!shown.has(norm(k)) && !shown.has(leaf(k))) next.add(k);
  }
  for (const r of rules) {
    if (!isShown(r.sourceField, r.sourcePath)) next.add(r.sourcePath || r.sourceField);
  }
  const optOut = Array.from(next);
  const changed = optOut.length !== prior.length || optOut.some((k) => !prior.includes(k));
  return { optOut, changed };
}

// ─── Rail grouping ───────────────────────────────────────────────────────────

export type RailGroup = "conflicts" | "records" | "dates" | "trackers" | "money" | "links" | "notes";

export const RAIL_GROUP_LABEL: Record<RailGroup, string> = {
  conflicts: "Needs review",
  records: "Profile & records",
  dates: "Dates, calendar & reminders",
  trackers: "Trackers",
  money: "Money",
  links: "Links & filing",
  notes: "Notes, tasks & journal",
};

export const RAIL_GROUP_ORDER: readonly RailGroup[] =
  ["conflicts", "records", "dates", "trackers", "money", "links", "notes"];

/** Which heading one suggested action sits under in the rail. Grouping only:
 *  every action is still its own row. */
export function railGroupOf(a: Pick<ProposedAction, "destination" | "warnings">): RailGroup {
  if (a.warnings?.some((w) => w.blocking)) return "conflicts";
  switch (a.destination) {
    case "calendar": return "dates";
    case "tracker": case "profile_tracker": return "trackers";
    case "expense": case "income": case "obligation": case "liability_payment": return "money";
    case "relationship_link": case "document_attach": return "links";
    case "note": case "task": case "journal": case "habit": return "notes";
    default: return "records";
  }
}

function primaryTarget(doc: SemanticDocument, targets: Map<string, TargetRef>): TargetRef {
  return (doc.primarySubject && targets.get(doc.primarySubject)) || { kind: "none", name: "", id: null };
}

function itemIdsForFacts(doc: SemanticDocument, factIds: string[]): string[] {
  const want = new Set(factIds);
  const out: string[] = [];
  for (const f of doc.facts) {
    if (!want.has(f.id)) continue;
    for (const i of f.itemIds) if (!out.includes(i)) out.push(i);
  }
  return out;
}

/**
 * The `profile.fields` key a fact writes to.
 *
 * Taken from the extracted ROW, never from the row's id. An item id is
 * `field-${slug(key)}` and slugging lowercases — so deriving the key from the
 * id turned `yearBuilt` into `yearbuilt` and wrote a second, differently-spelled
 * copy of a field the profile already had. The row carries the real key; use it.
 *
 * Only a fact with no row behind it (a derived total) falls back to camel-casing
 * its label.
 */
function fieldKeyFor(
  fact: SemanticFact,
  rows?: Map<string, ExtractionItem>,
  family?: EntityFamily,
): string {
  for (const id of fact.itemIds) {
    const key = rows?.get(id)?.key;
    // Canonicalise the concept: "Square Feet", "Living Area" and "Building
    // Size" across three documents are ONE field on the house, not three
    // nearly-identical ones. A concept we have no name for keeps its own key.
    if (key) return family ? canonicalFieldName(family, String(key), { insurance: true }) : String(key);
  }
  return String(fact.label || fact.id)
    .replace(/[^a-zA-Z0-9 ]/g, " ")
    .trim()
    .split(/\s+/)
    .map((w, i) => (i === 0 ? w.toLowerCase() : w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()))
    .join("") || fact.id;
}

function avg(ns: number[]): number {
  if (ns.length === 0) return 0;
  return ns.reduce((a, b) => a + b, 0) / ns.length;
}

/**
 * Where a row may be re-routed.
 *
 * Constrained by what the target ENTITY is: a house is never offered
 * Allergies, Medications or Medical history. Notes, reference and ignore are
 * the universal escape hatches, and whatever was suggested always stays on the
 * list — dropping the recommended option would leave a row with no way back to
 * where it started.
 */
function defaultOptionsFor(d: ExtractionDestination, family?: EntityFamily): ExtractionDestination[] {
  const base: ExtractionDestination[] = ["note", "reference", "ignore"];
  const byDestination: Partial<Record<ExtractionDestination, ExtractionDestination[]>> = {
    obligation: ["obligation", "expense", "income", "calendar", "task"],
    expense: ["expense", "obligation", "income"],
    income: ["income", "expense", "obligation"],
    tracker: ["tracker", "profile_tracker", "profile", "entity_field"],
    profile: ["profile", "profile_tracker", "entity_field", "tracker"],
    entity_field: ["entity_field", "entity_record", "profile", "tracker"],
    entity_record: ["entity_record", "entity_field", "profile"],
    calendar: ["calendar", "task", "reference"],
    relationship_link: ["relationship_link"],
    document_attach: ["document_attach"],
    structured_append: ["structured_append", "entity_record", "note"],
    reference: ["reference", "profile", "entity_field", "calendar", "task", "expense"],
  };
  const primary = byDestination[d] ?? [d];
  const candidate: ExtractionDestination[] = [];
  for (const x of [...primary, ...base]) if (!candidate.includes(x)) candidate.push(x);
  if (!family) return candidate;
  const allowed = new Set(destinationsForFamily(family));
  const out = candidate.filter((x) => allowed.has(x) || x === d);
  return out.length > 0 ? out : candidate;
}

const GROUP_ORDER: ExtractionDestination[] = [
  "entity_record", "entity_field", "profile", "profile_tracker", "tracker",
  "structured_append", "obligation", "liability_payment", "expense", "income",
  "calendar", "task", "allergy", "medication", "medical_history", "note",
  "relationship_link", "document_attach", "reference", "unsupported", "ignore",
];

function groupActions(actions: ProposedAction[]): ActionGroup[] {
  const byDest = new Map<ExtractionDestination, ProposedAction[]>();
  for (const a of actions) {
    const list = byDest.get(a.destination) ?? [];
    list.push(a);
    byDest.set(a.destination, list);
  }
  const seen = new Set<ExtractionDestination>();
  const out: ActionGroup[] = [];
  for (const d of [...GROUP_ORDER, ...byDest.keys()]) {
    if (seen.has(d) || !byDest.has(d)) continue;
    seen.add(d);
    out.push({ destination: d, label: GROUP_LABEL[d] ?? d, actions: byDest.get(d)! });
  }
  return out;
}

const GROUP_LABEL: Partial<Record<ExtractionDestination, string>> = {
  entity_record: "Entity records",
  entity_field: "Entity data",
  profile: "Profile updates",
  profile_tracker: "Profile + tracker",
  tracker: "Tracker updates",
  structured_append: "Structured lists",
  obligation: "Recurring obligations",
  expense: "Expenses",
  income: "Income",
  calendar: "Calendar rules",
  task: "Tasks",
  note: "Notes",
  relationship_link: "Relationships",
  document_attach: "Document filing",
  liability_payment: "Payments",
  reference: "Reference only",
  unsupported: "Understood, but nowhere to save it",
};

/**
 * The one-line count sentence at the top of the review pane.
 *
 * Pure and exported so the exact wording is pinned by a unit test rather than
 * assembled in JSX where nothing can assert on it.
 */
export function summarizeActions(actions: ProposedAction[]): string {
  const live = actions.filter((a) => a.selected && a.operation !== "NO_ACTION");
  const counts = new Map<string, number>();
  const bump = (label: string, n = 1) => counts.set(label, (counts.get(label) ?? 0) + n);

  for (const a of live) {
    switch (a.destination) {
      case "profile":
        bump("Profile update", countFields(a)); break;
      case "entity_field":
      case "entity_record":
        bump("Entity field update", countFields(a)); break;
      case "tracker":
      case "profile_tracker":
        bump("Tracker update"); break;
      case "obligation": bump("Recurring bill update"); break;
      case "liability_payment": bump("Payment"); break;
      case "expense": bump("Expense"); break;
      case "income": bump("Income entry"); break;
      case "calendar": bump("Calendar rule"); break;
      case "task": bump("Task"); break;
      case "note": bump("Note"); break;
      case "relationship_link": bump("Relationship link"); break;
      case "document_attach": bump("Document filing"); break;
      case "structured_append": bump("List entry"); break;
      default: bump("Update"); break;
    }
  }
  const referenced = actions.filter((a) => a.destination === "reference").length;
  // Named separately and never counted as something that will happen: the
  // whole point of an unsavable row is that it will NOT be written.
  const unsavable = actions.filter((a) => !a.savable).length;

  const parts = [...counts.entries()].map(([label, n]) => `${n} ${label}${n === 1 ? "" : "s"}`);
  if (referenced > 0) parts.push(`${referenced} kept as reference only`);
  if (unsavable > 0) parts.push(`${unsavable} understood but not savable`);
  return parts.length > 0 ? parts.join(" · ") : "Nothing to save";
}

function countFields(a: ProposedAction): number {
  const f = a.payload?.fields;
  return f && typeof f === "object" ? Object.keys(f).length : 1;
}

/** Actions the user left on, in write order. What the confirm route executes. */
export function selectedActions(plan: ActionPlan): ProposedAction[] {
  return plan.actions
    .filter((a) => a.selected && a.operation !== "NO_ACTION")
    .sort((a, b) => a.stage - b.stage);
}
