import { z } from "zod";
import type { OccurrenceKind } from "./calendar-occurrences";
import {
  type TrackerMetricDefinition,
  trackerMetricDefinitionSchema,
} from "./tracker-metric-definition";
export type { TrackerMetricDefinition } from "./tracker-metric-definition";
import type { ExtractionItem } from "./extraction-destinations";
import type { SemanticDocument } from "./semantic-document";
import type { ActionPlan } from "./extraction-actions";
export type { ExtractionItem, ExtractionDestination } from "./extraction-destinations";
export type { SemanticDocument } from "./semantic-document";
export type { ActionPlan, ProposedAction, ActionGroup } from "./extraction-actions";

// ============================================================
// SHARED CONSTANTS
// ============================================================

/** Unified mood scores used across storage backends. Scale: 1-8. */
export const MOOD_SCORES: Record<string, number> = {
  amazing: 8, great: 7, good: 6, okay: 5, neutral: 4, bad: 3, awful: 2, terrible: 1,
};

// ============================================================
// STRUCTURED AI ACTIONS — The universal action system
// ============================================================

export type AIActionType =
  | "CREATE_DOMAIN"
  | "ADD_ENTRY"
  | "CREATE_PROFILE"
  | "UPDATE_PROFILE"
  | "CREATE_TRACKER"
  | "LOG_ENTRY"
  | "CREATE_TASK"
  | "UPDATE_TASK"
  | "LOG_EXPENSE"
  | "CREATE_EVENT"
  | "CREATE_ARTIFACT"
  | "CHECKIN_HABIT"
  | "CREATE_HABIT"
  | "CREATE_OBLIGATION"
  | "PAY_OBLIGATION"
  | "JOURNAL_ENTRY"
  | "QUERY_DATA"
  | "GENERATE_REPORT"
  | "SAVE_MEMORY"
  | "RECALL_MEMORY"
  | "NAVIGATE"
  | "SHOW_TOAST"
  | "RESPOND"
  | "CLARIFY"
  | "ERROR";

export interface AIAction {
  type: AIActionType;
  category?: string;
  data: Record<string, any>;
  confirmed?: boolean;
}

// Legacy compat
export interface ParsedAction {
  type:
    // Creates / logs (undoable in the chat UI)
    | "create_profile" | "create_tracker" | "log_entry" | "create_task" | "log_expense"
    | "create_event" | "create_goal" | "create_habit" | "create_obligation"
    | "journal_entry" | "create_artifact" | "save_memory" | "create_liability"
    | "add_liability_payment" | "log_income" | "log_paycheck"
    // State changes
    | "complete_task" | "delete_task" | "complete_event" | "checkin_habit" | "uncomplete_habit"
    | "delete_habit" | "pay_obligation" | "update_profile" | "delete_tracker_entry"
    | "update_tracker_entry" | "recall_memory"
    // Generic write buckets (2026-07: cover the ~40 tools that used to fall
    // through to "retrieve" so every write surfaces as a typed action)
    | "update_entity" | "delete_entity" | "link_entities" | "set_budget"
    | "revalue_asset" | "manage_domain" | "manage_document"
    // A typed characteristic on any record (shared/record-details)
    | "set_record_detail"
    // Reads
    | "retrieve" | "unknown";
  category: string;
  data: Record<string, any>;
  confirmed?: boolean;
}

// ============================================================
// CHAT
// ============================================================

/**
 * One database change made by a chat turn, described so the client can show it
 * WITHOUT waiting for a refetch.
 *
 * Before this existed the AI reply said "Added it" and the client's only
 * response was to invalidate every /api/* query and wait — so navigating to the
 * page that lists the new row raced the refetch and, more often than not, the
 * row wasn't there until a manual refresh. The manifest closes that gap: the
 * row it carries is written straight into the matching cached lists, and the
 * domains it names drive the background reconcile.
 *
 * `entityType: null` with `domains: ["everything"]` is the deliberate fallback
 * for a write whose shape we can't name (bulk plans, link/unlink, undo) — the
 * client degrades to the old blanket invalidation rather than missing the write.
 */
export interface ChatMutation {
  op: "create" | "update" | "delete";
  /** Entity vocabulary from shared/entity-domains.ts; null when unmapped. */
  entityType: string | null;
  /** Cache domains this write ripples into (shared/entity-domains.ts Domain). */
  domains: string[];
  /** Primary key of the affected row, when the tool reported one. */
  id?: string;
  /** List endpoint whose cached rows can be patched in place; null if none. */
  endpoint?: string | null;
  /** The row as written, for create/update. Omitted for deletes (id suffices). */
  row?: Record<string, any>;
  /** Tool that produced this change — diagnostics only. */
  tool?: string;
}


export interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  timestamp: string;
  actions?: ParsedAction[];
  /** Per-operation outcome report for multi-action messages — one row per
   * requested write (success AND failure), so the UI can show exactly which
   * actions landed. Mirrors OperationOutcome in server/ai-bulk-log.ts. */
  operations?: Array<{
    index: number;
    raw: string;
    tool: string;
    status: "ok" | "failed" | "skipped" | "deduped";
    error?: string;
    entityId?: string;
    trackerName?: string;
    createdTracker?: { id: string; name: string };
    detail?: string;
    turnId?: string;
    sourceMessageId?: string;
  }>;
  /** Turn identity — set by the server on every assistant reply. Action cards
   *  and operation rows render only under the message whose turnId they carry,
   *  so historical actions never re-attach to a newer response. */
  turnId?: string;
  sourceMessageId?: string;
  /** Rule 22 — a user message whose run has not settled yet. The chat page
   *  restores it from GET /api/chat/runs/:id after a navigation or reload
   *  instead of re-sending it. */
  pending?: boolean;
  /** The send failed; the row shows "Not sent · Retry". */
  failed?: boolean;
  /** Sent with the composer's Journal / Note button on: saved as that, not
   *  interpreted. Kept on the message so a retry saves it the same way. */
  capture?: { kind: "journal" | "note"; profileId?: string };
  attachment?: {
    name: string;
    mimeType: string;
    data: string; // base64
    previewUrl?: string;
  };
  documentPreview?: {
    id: string;
    name: string;
    mimeType: string;
    data: string; // base64 for inline display
    extractedData?: Record<string, any>;
    type?: string;
  };
  documentPreviews?: Array<{
    id: string;
    name: string;
    mimeType: string;
    data: string;
    extractedData?: Record<string, any>;
    type?: string;
  }>;
  /** Item Enrichment Layer outcomes for the records this turn saved — a
   *  Nutrition entry's food lookup, or the identification of a medication,
   *  supplement, vehicle, device, subscription or account
   *  (client/src/lib/nutrition-enrichment). Attached AFTER the reply renders,
   *  one card per record; absent until the lookup settles. */
  enrichments?: Array<{
    target?: "trackerEntry" | "profile" | "obligation";
    /** The record's id (an entry id for tracker entries). */
    entryId: string;
    trackerId?: string;
    trackerName?: string;
    status: "pending" | "applied" | "proposed" | "skipped" | "failed";
    reason?: string;
    enrichment?: any;
  }>;
  /** Inline Smart Fill suggestion chip — click to open SmartFillDialog with this file. */
  smartFillSuggestion?: {
    fileName: string;
    mimeType: string;
    base64: string;
    label?: string;
  };
  pendingExtraction?: {
    extractionId: string;
    fileName: string;
    documentType: string;
    label: string;
    extractedFields: Array<{
      key: string;
      label: string;
      value: any;
      selected: boolean;
      isDate: boolean;
      category?: string;
      suggestedEvent?: string;
      /** What the date MEANS ("due", "expiration"). Set for actionable dates. */
      dateRuleType?: string;
      /** "Due Date", "Registration · Renewal Date" — the Calendar column label. */
      dateTypeLabel?: string;
      dateISO?: string;
      actionableDate?: boolean;
      /** True when the record itself puts this date on the calendar. */
      calendarDerived?: boolean;
    }>;
    targetProfile?: { name: string; id?: string; type?: string; isNew?: boolean };
    trackerEntries?: Array<{ trackerName: string; values: Record<string, any> }>;
    documentPreview?: {
      id: string;
      name: string;
      mimeType: string;
      data: string;
      /**
       * Extract-only upload: the file was read for extraction and never
       * stored, so there are no bytes to preview — anywhere.
       */
      imageDiscarded?: boolean;
    };
    pendingFinancial?: any;
    /**
     * The review list: ONE row per extracted fact, each carrying the destination
     * the extractor proposes and the destinations the user may re-route it to
     * (shared/extraction-destinations). `extractedFields` and `trackerEntries`
     * above are kept so a chat message rendered from history still displays;
     * `items` is what the review pane renders when present.
     */
    items?: ExtractionItem[];
    /** Date rows for the review UI's Calendar section (shared/extraction-calendar). */
    calendarDates?: Array<Record<string, any>>;
    /** The document these dates belong to. */
    documentName?: string;
    /**
     * What the document MEANS — entities, relationships, facts, recurrence
     * (shared/semantic-document). Absent when the understanding stage degraded.
     */
    semantic?: SemanticDocument;
    /**
     * What will HAPPEN — the reviewable plan of writes, grouped by destination
     * (shared/extraction-actions). The review pane renders this when present
     * and falls back to `items` when it is not.
     */
    actionPlan?: ActionPlan;
    /**
     * Set when the understanding stage could not interpret this document. The
     * review pane says so and routes per-field instead — an upload is never
     * blocked by the reasoning step failing.
     */
    semanticDegraded?: string;
  };
  results?: Array<Record<string, any>>;
  // Rich visual output — inline charts, tables, reports
  charts?: Array<{
    type: string;
    title: string;
    subtitle?: string;
    data: Array<Record<string, any>>;
    series: Array<{ dataKey: string; name: string; color?: string; type?: string; stackId?: string }>;
    xAxisKey: string;
    xAxisLabel?: string;
    yAxisLabel?: string;
    showLegend?: boolean;
    showGrid?: boolean;
    height?: number;
    nameKey?: string;
    valueKey?: string;
  }>;
  tables?: Array<{
    title: string;
    subtitle?: string;
    columns: Array<{ key: string; label: string; align?: string; format?: string }>;
    rows: Array<Record<string, any>>;
    summary?: Record<string, any>;
  }>;
  report?: {
    title: string;
    subtitle?: string;
    generatedAt: string;
    sections: Array<{
      heading: string;
      content?: string;
      metrics?: Array<{ label: string; value: string | number; change?: string; changeType?: string }>;
      chart?: any;
      table?: any;
    }>;
  };
}

// ============================================================
// CUSTOM DOMAINS
// ============================================================

export interface Domain {
  id: string;
  name: string;
  slug: string;
  icon?: string;
  color?: string;
  description?: string;
  fields: DomainField[];
  createdAt: string;
}

export interface DomainField {
  name: string;
  type: "text" | "number" | "boolean" | "date" | "select" | "url" | "currency";
  options?: string[];
  required?: boolean;
}

export interface DomainEntry {
  id: string;
  domainId: string;
  values: Record<string, any>;
  tags: string[];
  notes?: string;
  createdAt: string;
}

export const insertDomainSchema = z.object({
  name: z.string().min(1),
  icon: z.string().optional(),
  color: z.string().optional(),
  description: z.string().optional(),
  fields: z.array(z.object({
    name: z.string(),
    type: z.enum(["text", "number", "boolean", "date", "select", "url", "currency"]),
    options: z.array(z.string()).optional(),
    required: z.boolean().optional(),
  })).default([]),
});

export type InsertDomain = z.infer<typeof insertDomainSchema>;

// ============================================================
// PROFILES (expanded types)
// ============================================================

export type ProfileType = "person" | "pet" | "vehicle" | "account" | "property" | "subscription" | "medical" | "self" | "loan" | "investment" | "asset" | "liability";

// ============================================================
// LIABILITY SUBTYPES (type_key when type === 'liability')
// ============================================================
export type LiabilitySubtype =
  | "mortgage" | "auto_loan" | "credit_card" | "student_loan"
  | "medical_debt" | "business_loan" | "tax_debt" | "line_of_credit"
  | "bnpl" | "personal_loan" | "financing" | "utility_plan" | "custom";

export const LIABILITY_SUBTYPES: ReadonlyArray<{ key: LiabilitySubtype; label: string; icon?: string }> = [
  { key: "mortgage",       label: "Mortgage" },
  { key: "auto_loan",      label: "Auto Loan" },
  { key: "credit_card",    label: "Credit Card" },
  { key: "student_loan",   label: "Student Loan" },
  { key: "medical_debt",   label: "Medical Debt" },
  { key: "business_loan",  label: "Business Loan" },
  { key: "tax_debt",       label: "Tax Debt" },
  { key: "line_of_credit", label: "Line of Credit" },
  { key: "bnpl",           label: "BNPL / Installment" },
  { key: "personal_loan",  label: "Personal Loan" },
  { key: "financing",      label: "Financing Agreement" },
  { key: "utility_plan",   label: "Utility Payment Plan" },
  { key: "custom",         label: "Custom" },
];

export interface Profile {
  id: string;
  deletedAt?: string | null;
  type: ProfileType;
  type_key?: string; // Registry type key (e.g., 'vehicle', 'mortgage', 'streaming')
  name: string;
  avatar?: string;
  fields: Record<string, any>;
  tags: string[];
  notes: string;
  documents: string[];
  linkedTrackers: string[];
  linkedExpenses: string[];
  linkedTasks: string[];
  linkedEvents: string[];
  parentProfileId?: string;  // Nested profile: this profile belongs to another profile
  linkedObligationId?: string; // Links subscription/loan profile to its obligation record
  createdAt: string;
  updatedAt: string;
}

export const insertProfileSchema = z.object({
  type: z.enum(["person", "pet", "vehicle", "account", "property", "subscription", "medical", "self", "loan", "investment", "asset", "liability"]),
  type_key: z.string().optional(),
  name: z.string().min(1),
  fields: z.record(z.string(), z.any()).optional().default({}),
  tags: z.array(z.string()).optional().default([]),
  notes: z.string().optional().default(""),
  parentProfileId: z.string().optional(),
});

export type InsertProfile = z.infer<typeof insertProfileSchema>;

// ============================================================
// TRACKERS (unchanged from Phase 1)
// ============================================================

export interface Tracker {
  id: string;
  name: string;
  category: string;
  unit?: string;
  icon?: string;
  fields: TrackerField[];
  entries: TrackerEntry[];
  linkedProfiles: string[];
  createdAt: string;
  /**
   * PR H: Canonical metric metadata. Optional for backward compatibility —
   * existing trackers without metadata fall back to category defaults via
   * getDefaultMetricDefinition(category) at read time.
   */
  metricDefinition?: TrackerMetricDefinition;
  /**
   * PERF (2026-07-21): when a tracker is embedded in ProfileDetail its
   * `entries` list is capped to the most recent N. entriesTotal carries the
   * TRUE entry count so the UI can offer "Show all N" (full history loads
   * lazily via GET /api/trackers/:id). Absent (or === entries.length) when
   * nothing was capped. Additive — `entries` keeps its name and shape.
   */
  entriesTotal?: number;
  /**
   * The habit this tracker was auto-created to MIRROR (server/habit-completion
   * resolveTrackerForHabit stamps it). A tracker the user made themselves and
   * later linked from a habit has none. This is the RELATIONSHIP the rename
   * cascade and the "is it a mirror?" test read — never the name (Rules 19/20;
   * see FIELD_ORIGIN["tracker.name[mirror]"]).
   */
  linkedHabitId?: string | null;
}

export interface TrackerField {
  name: string;
  /** Display override. Omit to derive one from `name` via trackerFieldLabel(). */
  label?: string;
  type: "number" | "text" | "boolean" | "select" | "duration";
  options?: string[];
  unit?: string;
  isPrimary?: boolean;
}

export interface TrackerEntry {
  id: string;
  values: Record<string, any>;
  computed: ComputedData;
  notes?: string;
  mood?: MoodLevel;
  tags?: string[];
  forProfile?: string; // Legacy: profile context for entry display
  profileId?: string;  // Profile ID this entry belongs to (for ownership + cascade delete)
  timestamp: string;
}

export interface ComputedData {
  /** Energy expenditure for this entry, in kcal. Produced by exactly one
   *  helper — estimateCaloriesBurned() in shared/fitness-metrics — so the
   *  trackers page, the dashboard, Wellness, activity history, aggregates and
   *  the AI can never quote three different burns for the same workout. */
  caloriesBurned?: number;
  /** Where caloriesBurned came from. "logged" means the user (or a device)
   *  stated it and it must never be overwritten by an estimate. */
  caloriesBurnedSource?: "logged" | "estimated";
  /** Human-readable derivation ("MET 6.5 × Sarah's weight 82 kg × 30 min"),
   *  surfaced in tooltips and in AI explanations of the number. */
  caloriesBurnedMethod?: string;
  /** 0..1. Low-confidence estimates are dropped rather than published. */
  caloriesBurnedConfidence?: number;
  /** True when no owner body weight was on file and a population average was
   *  used — the signal a UI needs to say "add your weight for a better
   *  estimate" instead of implying personal precision. */
  caloriesUsedDefaultWeight?: boolean;
  caloriesConsumed?: number;
  macros?: { protein: number; carbs: number; fat: number; fiber?: number };
  pace?: string;
  paceSeconds?: number;
  heartRateZone?: "recovery" | "fat_burn" | "cardio" | "peak";
  avgHeartRate?: number;
  distanceMiles?: number;
  durationMinutes?: number;
  intensity?: "low" | "moderate" | "high" | "extreme";
  bmi?: number;
  bloodPressureCategory?: "normal" | "elevated" | "high_stage1" | "high_stage2" | "crisis";
  sleepQuality?: "poor" | "fair" | "good" | "excellent";
  validated?: boolean;
  /** Per-value provenance from the estimation engine (shared/estimation-engine
   * Enrichment): which fields were calculated vs estimated, confidence,
   * methods, and the assumptions registry. Lives here — never in values. */
  enrichment?: any;
}

export const insertTrackerSchema = z.object({
  name: z.string().min(1),
  category: z.string().default("custom"),
  unit: z.string().optional(),
  icon: z.string().optional(),
  fields: z.array(z.object({
    name: z.string(),
    type: z.enum(["number", "text", "boolean", "select", "duration"]),
    options: z.array(z.string()).optional(),
    unit: z.string().optional(),
    isPrimary: z.boolean().optional(),
  })).default([]),
  metricDefinition: trackerMetricDefinitionSchema.optional(),
  /** Reverse edge of habit.linkedTrackerId, set only when a tracker is created AS a habit's mirror. */
  linkedHabitId: z.string().nullable().optional(),
});

export type InsertTracker = z.infer<typeof insertTrackerSchema>;

export const insertTrackerEntrySchema = z.object({
  trackerId: z.string(),
  values: z.record(z.string(), z.any()),
  notes: z.string().optional(),
  // Bug #37: aligned with the master journal MoodLevel so AI-emitted moods
  // (amazing/neutral/awful) don't get rejected by Zod when logged to a
  // tracker entry. Both schemas now share the same 8-level vocabulary.
  mood: z.enum(["amazing", "great", "good", "okay", "neutral", "bad", "awful", "terrible"]).optional(),
  tags: z.array(z.string()).optional(),
  forProfile: z.string().optional(),
  profileId: z.string().optional(),
  timestamp: z.string().optional(),
  /**
   * Opt out of the 5-minute identical-values dedup in logEntry.
   *
   * The dedup exists to swallow an accidental double-fire (a retried HTTP
   * request). It must NOT swallow a SECOND REAL OCCURRENCE: a medication or
   * supplement can be taken several times a day (9 AM / 1 PM / 7 PM) and each
   * dose is its own event with its own id and timestamp. A surface that knows
   * the user deliberately asked for another occurrence — the med suite's
   * "Log dose" button — sets this, and every occurrence is stored.
   */
  allowDuplicate: z.boolean().optional(),
});

export type InsertTrackerEntry = z.infer<typeof insertTrackerEntrySchema>;

// ============================================================
// HABITS — with streaks and check-ins
// ============================================================

export type HabitFrequency = "daily" | "weekly" | "custom";

// When during the day a habit is meant to happen. "custom" pairs with
// scheduledTime (HH:MM); "anytime" means no particular slot. This drives the
// Morning/Afternoon/Evening/Night grouping on the Habits screen instead of
// inferring the slot from the last check-in timestamp.
export type HabitTimeOfDay = "morning" | "afternoon" | "evening" | "bedtime" | "anytime";

// ============================================================
// FIELD PROVENANCE (Rules 19/20)
// ============================================================
/**
 * Linked data propagates through RELATIONSHIPS, not copies. Every persisted
 * field is one of four kinds, and the code that reads or writes it has to
 * know which:
 *
 *  - "canonical": the one place the fact lives. Everything else resolves it
 *    by id, so an edit here is seen everywhere at once.
 *  - "derived": computed from canonical fields at read time (a streak, a
 *    total, a KPI, a calendar occurrence). Never hand-written, never stored
 *    as truth.
 *  - "copied": a duplicate of a canonical field kept on ANOTHER row for
 *    display or query convenience. A copy is only legitimate while a cascade
 *    keeps it in sync when the canonical field changes
 *    (server/habit-rename-cascade.ts, server/profile-rename-cascade.ts). A
 *    copy with no cascade is a stale-dependency bug.
 *  - "snapshot": a deliberate point-in-time record that must NOT follow later
 *    edits — a payment's amount as it was paid, an audit row. Rewriting one
 *    to match the present is falsifying history.
 */
export type FieldProvenance = "canonical" | "derived" | "copied" | "snapshot";

export interface FieldOrigin {
  kind: FieldProvenance;
  /** For copied/derived fields: the canonical field it comes from. */
  from?: string;
  /** For copied fields: the module that carries a change across. */
  syncedBy?: string;
  note?: string;
}

/** Which fields are canonical, derived, copied or snapshots — the map every
 *  cascade and every "why did this not update?" investigation starts from. */
export const FIELD_ORIGIN: Record<string, FieldOrigin> = {
  "habit.name": { kind: "canonical" },
  "habit.linkedTrackerId": { kind: "canonical", note: "the habit → tracker edge; tracker.linkedHabitId is the reverse edge stamped when the mirror is created" },
  "habit.currentStreak": { kind: "derived", from: "habit.checkins" },
  "tracker.name": { kind: "canonical", note: "a tracker the user made themselves" },
  "tracker.name[mirror]": {
    kind: "copied", from: "habit.name", syncedBy: "server/habit-rename-cascade.ts",
    note: "a tracker auto-created to mirror a habit (tracker.linkedHabitId === habit.id) is named after the habit and follows its renames; 'Read for 15 minutes' → 'Read for 12 minutes' renames the tracker too",
  },
  "tracker.linkedHabitId": { kind: "canonical" },
  "tracker_entries.entry_values._habitId": { kind: "copied", from: "habit.id", note: "provenance marker on a mirrored entry — an id, so it never goes stale" },
  "profile.name": { kind: "canonical" },
  "tracker.name[owner suffix]": { kind: "copied", from: "profile.name", syncedBy: "server/profile-rename-cascade.ts" },
  "event.title[birthday]": { kind: "copied", from: "profile.name", syncedBy: "server/profile-rename-cascade.ts" },
  "liability_payments.*": { kind: "snapshot", note: "amount / date / balance as they were when the payment was recorded; editing the liability later never rewrites them" },
  "ai_action_log.*": { kind: "snapshot", note: "what happened at the time" },
  "expense.amount": { kind: "canonical" },
  "stats.recentActivity": { kind: "derived", note: "rows carry the source entity's real id and are deduped on it (Rule 36)" },
  "calendar_timeline.item": { kind: "derived", note: "virtual; sourceType names the originating record kind (Rule 37)" },
};

export interface Habit {
  id: string;
  name: string;
  icon?: string;
  color?: string;
  frequency: HabitFrequency;
  targetDays?: number[]; // 0=Sun..6=Sat for custom frequency
  /**
   * Completions required on each scheduled DAY (default 1, e.g. 3 for "brush
   * teeth 3× daily"). Each one is its own check-in row with its own timestamp —
   * see shared/habit-progress.ts for the day-progress math.
   */
  targetPerDay: number;
  /**
   * The window the habit is scheduled in. Together with `targetPerDay` these
   * keep three different commitments from collapsing into one shape:
   *
   *   "2x per day"            targetPerDay 2, no endDate      → 2 a day, open-ended
   *   "daily for 2 days"      targetPerDay 1, endDate = +1d   → 1 a day, 2 days
   *   "2x per day for 7 days" targetPerDay 2, endDate = +6d   → 14 occurrences
   *
   * Both are YYYY-MM-DD, inclusive. `startDate` absent = scheduled from
   * creation; `endDate` absent = open-ended, which is the common case.
   */
  startDate?: string;
  endDate?: string;
  timeOfDay?: HabitTimeOfDay; // Scheduled slot; editable from the habit profile
  scheduledTime?: string; // "HH:MM" (24h) when timeOfDay is "custom" or a precise time is set
  /**
   * Optional link to the Tracker that MEASURES this habit. A habit records
   * consistency (was the day's target met); its tracker records the richer
   * data (ounces, miles, duration, intensity). Logging an entry to the linked
   * tracker advances the habit's progress for that day (see
   * server/habit-completion.ts). Absent for completion-only habits ("make my
   * bed") — those measure nothing beyond the check-in itself. A habit's
   * schedule lives entirely in the habit system: neither the habit nor its
   * tracker ever creates calendar events or recurring calendar rules.
   */
  linkedTrackerId?: string | null;
  currentStreak: number;
  longestStreak: number;
  checkins: HabitCheckin[];
  linkedProfiles?: string[];
  createdAt: string;
  /** Last write time (the row's updated_at); echo it back as expectedUpdatedAt to guard an edit. */
  updatedAt?: string;
}

/**
 * ONE completion of a habit. A habit needing three completions a day has three
 * of these on that date, each with its own timestamp — they are never collapsed
 * into a counter, so any single one can be undone without disturbing the rest.
 */
export interface HabitCheckin {
  id: string;
  date: string; // YYYY-MM-DD
  value?: number; // Optional numeric value (e.g., glasses of water)
  notes?: string;
  timestamp: string;
}

export const insertHabitSchema = z.object({
  name: z.string().min(1),
  icon: z.string().optional(),
  color: z.string().optional(),
  frequency: z.enum(["daily", "weekly", "custom"]).default("daily"),
  targetDays: z.array(z.number().min(0).max(6)).optional(),
  targetPerDay: z.number().min(1).max(10).default(1),
  // Nullable so a PATCH can clear the window ("make it open-ended") rather than
  // only ever narrowing it.
  startDate: z.string().refine((v) => v === "" || isCalendarDay(v), "Use YYYY-MM-DD").nullable().optional(),
  endDate: z.string().refine((v) => v === "" || isCalendarDay(v), "Use YYYY-MM-DD").nullable().optional(),
  // Nullable so a PATCH can explicitly clear a habit's schedule (send null),
  // not just leave it unset (undefined).
  timeOfDay: z.enum(["morning", "afternoon", "evening", "bedtime", "anytime"]).nullable().optional(),
  // "" clears the slot, the same way a task's dueTime does; storage stores null.
  scheduledTime: z.union([z.literal(""), z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Time must be HH:MM (24h)")]).nullable().optional(),
  // Nullable so a PATCH can unlink a habit from its tracker (send null).
  linkedTrackerId: z.string().nullable().optional(),
});

export type InsertHabit = z.input<typeof insertHabitSchema>;

// ============================================================
// OBLIGATIONS — recurring bills, subscriptions, dues
// ============================================================

export type ObligationFrequency = "weekly" | "biweekly" | "monthly" | "quarterly" | "yearly" | "once";

export type ObligationStatus = "active" | "paused" | "cancelled";

// Wave 16: kind classifies the *real-life shape* of the commitment so the UI,
// icons, side-effects, and dashboard cards can specialize per type. Backward
// compatible — defaults to 'bill' for any legacy row that doesn't have it.
export type ObligationKind =
  | "bill"
  | "subscription"
  | "loan_payment"
  | "medication"
  | "maintenance"
  | "appointment"
  | "habit"
  | "doc_expiration"
  | "task";

export const OBLIGATION_KIND_META: Record<ObligationKind, { label: string; icon: string; color: string; defaultLeadDays: number; }> = {
  bill:            { label: "Bill",            icon: "Receipt",     color: "#BB653B", defaultLeadDays: 3 },
  subscription:    { label: "Subscription",    icon: "Repeat",      color: "#5591C7", defaultLeadDays: 2 },
  loan_payment:    { label: "Loan payment",    icon: "CreditCard",  color: "#A13544", defaultLeadDays: 5 },
  medication:      { label: "Medication",      icon: "Pill",        color: "#6DAA45", defaultLeadDays: 0 },
  maintenance:     { label: "Maintenance",     icon: "Wrench",      color: "#797876", defaultLeadDays: 7 },
  appointment:     { label: "Appointment",     icon: "CalendarClock", color: "#A86FDF", defaultLeadDays: 1 },
  habit:           { label: "Habit",           icon: "Activity",    color: "#20808D", defaultLeadDays: 0 },
  doc_expiration:  { label: "Document expires",icon: "FileWarning", color: "#D19900", defaultLeadDays: 30 },
  task:            { label: "Task",            icon: "CheckSquare", color: "#4F98A3", defaultLeadDays: 0 },
};

export type OccurrenceStatus = "pending" | "done" | "skipped" | "late" | "rescheduled";

export interface ObligationOccurrence {
  id: string;
  obligationId: string;
  dueAt: string;            // YYYY-MM-DD (current, may be rescheduled)
  originalDueAt: string;    // YYYY-MM-DD (the canonical slot it represents)
  status: OccurrenceStatus;
  completedAt?: string;
  actualAmount?: number;
  notes?: string;
  paymentId?: string;
  createdAt: string;
  updatedAt?: string;
}

export interface Obligation {
  id: string;
  name: string;
  amount: number;
  frequency: ObligationFrequency;
  category: string; // rent, utilities, insurance, subscription, loan, etc.
  kind: ObligationKind;          // Wave 16 — life-shape classifier
  nextDueDate: string;
  autopay: boolean;
  /** Auto Pay is on but the user still wants due-date reminders. */
  autopayReminders?: boolean;
  status: ObligationStatus;
  leadTimeDays: number;          // Wave 16 — how many days in advance to remind
  autoLogExpense: boolean;       // Wave 16 — when done, also create an expense row
  linkedProfiles: string[];
  linkedAssetId?: string;
  linkedLiabilityId?: string;
  /** Occurrence days already paid, skipped or marked missed (read-only; from the bill's own stamps). */
  settledDates?: string[];
  linkedDocumentId?: string;
  recurrenceEnd?: string;        // YYYY-MM-DD — stop generating occurrences after this date
  currency: string;
  icon?: string;
  payments: ObligationPayment[];
  notes?: string;
  fields?: Record<string, any>;
  /**
   * How the amount behaves each cycle — see shared/liability-billing.
   * "fixed" (the default) means `amount` IS the amount. For "variable" and
   * "usage_based", `amount` is the CURRENT total of the next due billing
   * period (base + that period's charges, or its posted actual), while
   * `baseAmount` is the definition's figure. Every consumer — upcoming bills,
   * cash flow, the calendar — reads `amount` and is therefore right for both.
   */
  billingModel?: string;
  /** The definition's per-period amount, before this period's charges. */
  baseAmount?: number;
  /** True when `amount` is still a forecast rather than a posted charge. */
  amountIsEstimate?: boolean;
  createdAt: string;
  updatedAt?: string;
}

export interface ObligationPayment {
  id: string;
  amount: number;
  date: string;
  method?: string;
  confirmationNumber?: string;
  createdAt?: string;
}

// Sane hard ceiling for money fields — beyond any real transaction, but blocks
// absurd/overflow values (e.g. a $1e15 expense the API previously accepted).
export const MAX_MONEY = 1_000_000_000_000; // $1 trillion

// Ceiling for a SINGLE ledger transaction (one expense, one income line, one
// bill instalment). MAX_MONEY is the right bound for a balance-sheet position
// (a portfolio, a mortgage) but far too loose for a transaction: QA report
// 2026-07-29 EDGE-001 entered `1e10` in the Add Expense amount field, the API
// accepted it, and Cash Flow rendered -$9,999,972,024 — a number that then had
// to be hunted down and deleted by hand. The field's own `valuemax` was already
// $1B; this makes that the enforced contract on BOTH sides of the wire.
export const MAX_TRANSACTION_AMOUNT = 1_000_000_000; // $1 billion
export const SUB_CENT_AMOUNT_MESSAGE = "Amount must be in whole cents (at most two decimals)";
/** Money is cents: a third decimal is refused; float noise (0.1 + 0.2) passes (D286). */
export function isWholeCents(amount: number): boolean {
  if (!Number.isFinite(amount)) return false;
  return Math.abs(amount * 100 - Math.round(amount * 100)) < 1e-6;
}
/** The cents an accepted amount is stored as: 0.1 + 0.2 lands as 0.3, 555.555 (if ever let through) as 555.56. */
export function toCents(amount: number): number {
  if (!Number.isFinite(amount)) return amount;
  return Number(`${Math.round(Number(`${amount}e2`))}e-2`);
}

/** Amount above which a UI should ask "did you really mean this?" before saving. */
export const LARGE_TRANSACTION_AMOUNT = 1_000_000; // $1 million

/** The one message every surface shows when a transaction blows the ceiling. */
export const TRANSACTION_TOO_LARGE_MESSAGE =
  `Amount must be less than $${MAX_TRANSACTION_AMOUNT.toLocaleString("en-US")}. Check for a typo or a stray zero.`;

/** HH:MM, 24-hour. Rejects "9am", "25:00" and other things that aren't a time. */
export const CLOCK_TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
/** YYYY-MM-DD with a real month and day. Rejects "not-a-date" and "2026-13-45"
 *  before they reach a date column and come back as a 500. */
export const ISO_DAY_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
/**
 * True for a YYYY-MM-DD that exists on the calendar. The regex alone lets
 * "2026-09-31" and "2026-02-30" through, and a date column rejects those
 * with "date/time field value out of range" — a 500 for a typo.
 */
export function isCalendarDay(s: string): boolean {
  if (!ISO_DAY_RE.test(s)) return false;
  const [y, m, d] = s.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
}
/**
 * What follows the "T" of an ISO timestamp, when it is a real time: HH:MM,
 * optional :SS and fraction, optional Z or ±HH:MM offset. Hours 00–23,
 * minutes and seconds 00–59 ("24:00" and leap seconds are not accepted).
 */
export function isTimestampTail(tail: string): boolean {
  return /^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d(\.\d{1,9})?)?(Z|[+-]([01]\d|2[0-3]):?[0-5]\d)?$/.test(tail);
}
/** A calendar day, or "" to clear the field. */
const isoDayOrEmpty = z.string().refine((v) => v === "" || isCalendarDay(v), "Use YYYY-MM-DD");
/**
 * A calendar day for a `date` column. A client that round-trips a row may
 * send the day as a full timestamp ("2026-09-10T00:00:00.000Z"); the day part
 * is kept, the way the date column itself would cast it. Anything else that
 * is not a real YYYY-MM-DD ("next week", "2026-13-45") is a validation error
 * here rather than a 500 from Postgres (expenses.date) or a bill whose
 * schedule can never be derived (liability fields.dueDate is free text).
 * Blank means "not given" so a form's empty date input reads as absent.
 */
function toCalendarDay(s: string, ctx: z.RefinementCtx): string {
  let day = s;
  if (/^\d{4}-\d{2}-\d{2}T/.test(s)) {
    // The day is kept only when what follows it is a real time: "T25:99:00Z"
    // was stored as its day (integrity run, 2026-11-27) — junk is refused.
    if (!isTimestampTail(s.slice(11))) {
      ctx.addIssue({ code: "custom", message: `"${s.slice(11, 40)}" is not a real time of day. Use YYYY-MM-DD (or a full timestamp such as 2026-11-27T14:30:00Z)` });
      return z.NEVER;
    }
    day = s.slice(0, 10);
  }
  if (!isCalendarDay(day)) {
    ctx.addIssue({ code: "custom", message: "Use YYYY-MM-DD" });
    return z.NEVER;
  }
  return day;
}
const calendarDay = z.string().trim().transform(toCalendarDay);
/** An optional calendar day; "" (an empty date input) means "not given". */
const calendarDayOrBlank = z.string().transform((raw, ctx): string | undefined => (raw === "" ? undefined : toCalendarDay(raw.trim(), ctx)));
/** A clock time, or "" to clear the field. */
const clockTimeOrEmpty = z.string().refine((v) => v === "" || CLOCK_TIME_RE.test(v), "Use HH:MM (24-hour)");

export const insertObligationSchema = z.object({
  name: z.string().min(1),
  amount: z.number().nonnegative("Amount must be 0 or positive").max(MAX_TRANSACTION_AMOUNT, TRANSACTION_TOO_LARGE_MESSAGE).refine(isWholeCents, SUB_CENT_AMOUNT_MESSAGE).transform(toCents),
  frequency: z.enum(["weekly", "biweekly", "monthly", "quarterly", "yearly", "once"]).default("monthly"),
  category: z.string().default("general"),
  kind: z.enum(["bill","subscription","loan_payment","medication","maintenance","appointment","habit","doc_expiration","task"]).default("bill"),
  nextDueDate: calendarDay,
  autopay: z.boolean().default(false),
  status: z.enum(["active", "paused", "cancelled", "ended"]).optional(),
  notes: z.string().optional(),
  leadTimeDays: z.number().int().min(0).max(365).optional(),
  autoLogExpense: z.boolean().optional(),
  linkedProfiles: z.array(z.string()).optional().default([]),
  linkedAssetId: z.string().uuid().optional().nullable(),
  linkedLiabilityId: z.string().uuid().optional().nullable(),
  linkedDocumentId: z.string().uuid().optional().nullable(),
  recurrenceEnd: calendarDayOrBlank.optional(),
  currency: z.string().optional(),
  icon: z.string().optional(),
  /**
   * How this bill's amount behaves each cycle — see shared/liability-billing.
   * "fixed" is the same amount every period; "variable" recurs but the amount
   * changes; "usage_based" is a base price plus charges accrued in the period.
   * Defaults to "fixed" so existing bills keep their exact behaviour.
   */
  billingModel: z.enum(["fixed", "variable", "usage_based", "one_time", "installment"]).optional(),
});

export type InsertObligation = z.input<typeof insertObligationSchema>;

// ============================================================
// ARTIFACTS — checklists and notes
// ============================================================

export type ArtifactType = 
  | "checklist" | "note"
  | "markdown" | "code" | "html" | "react" | "svg" | "mermaid" | "chart"
  | "doc" | "sheet"; // doc = rich-text Word-style; sheet = Excel-style grid

export interface SheetCell {
  v?: string | number | null; // raw value
  f?: string;                 // formula (starts with "="); v is the cached eval
}

/** Wave 14: per-cell display format (Google Sheets-style number formatting / styling). */
export interface SheetCellFormat {
  /** Number format: "plain" (default), "currency" ($), "percent" (%), "number" (with decimals), "date". */
  numberFormat?: "plain" | "currency" | "percent" | "number" | "date";
  /** Decimal places when numberFormat is "currency", "percent", or "number". Default 2. */
  decimals?: number;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  /** Tailwind text-align value. */
  align?: "left" | "center" | "right";
  /** Background color (any CSS color). */
  bg?: string;
  /** Foreground/text color (any CSS color). */
  fg?: string;
}

export interface SheetData {
  rows: number;                       // grid height
  cols: number;                       // grid width
  cells: Record<string, SheetCell>;   // sparse map keyed by "r,c" (e.g. "0,0")
  colWidths?: Record<number, number>; // optional column width overrides
  rowHeights?: Record<number, number>;
  /** Wave 14: optional per-cell display formats keyed by "r,c". */
  formats?: Record<string, SheetCellFormat>;
  /** Wave 14: optional sheet name (shown in the bottom tab bar). */
  sheetName?: string;
}

export interface Artifact {
  id: string;
  type: ArtifactType;
  title: string;
  content: string; // For notes: body text. For code: the code. For chart: JSON. For doc: HTML.
  items: ChecklistItem[]; // For checklists
  tags: string[];
  linkedProfiles: string[];
  pinned: boolean;
  language?: string;        // For code artifacts: "python" | "javascript" | "sql" | "typescript" etc.
  dataBindings?: {          // For chart/dynamic artifacts
    tool: string;           // e.g. "spending_analytics"  
    params: Record<string, any>;  // e.g. { period: "month", profileId: "abc" }
  };
  chartData?: any[];        // Pre-computed chart data (fallback if dataBindings query fails)
  chartType?: "bar" | "line" | "area" | "pie";  // For "chart" type — picks Recharts component. Defaults to "bar".
  sheetData?: SheetData;    // For "sheet" type only
  source?: "chat" | "manual" | "ai"; // where the artifact was created from
  shareToken?: string;     // Optional public share token. When set, /share/:token shows a read-only view.
  createdAt: string;
  updatedAt: string;
}

export interface ChecklistItem {
  id: string;
  text: string;
  checked: boolean;
  order: number;
}

export const insertArtifactSchema = z.object({
  type: z.enum(["checklist", "note", "markdown", "code", "html", "react", "svg", "mermaid", "chart", "doc", "sheet"]),
  title: z.string().min(1),
  // Cap at ~2 MB of HTML/markdown/code to prevent runaway docs from filling the
  // artifacts table. Most legitimate docs are well under 200 KB.
  content: z.string().max(2_000_000).default(""),
  items: z.array(z.object({
    text: z.string(),
    checked: z.boolean().default(false),
  })).default([]),
  tags: z.array(z.string()).optional().default([]),
  pinned: z.boolean().default(false),
  linkedProfiles: z.array(z.string()).optional().default([]),
  language: z.string().optional(),
  dataBindings: z.object({
    tool: z.string(),
    params: z.record(z.string(), z.any()).default({}),
  }).optional(),
  chartData: z.array(z.any()).optional(),
  chartType: z.enum(["bar", "line", "area", "pie"]).optional(),
  // Sheet payload — only used when type === "sheet". Hard caps protect the DB.
  sheetData: z.object({
    rows: z.number().int().min(1).max(10000),
    cols: z.number().int().min(1).max(200),
    cells: z.record(z.string(), z.object({
      v: z.union([z.string(), z.number(), z.null()]).optional(),
      f: z.string().max(2000).optional(),
    })),
    colWidths: z.record(z.string(), z.number()).optional(),
    rowHeights: z.record(z.string(), z.number()).optional(),
  }).optional(),
  source: z.enum(["chat", "manual", "ai"]).optional(),
});

export type InsertArtifact = z.infer<typeof insertArtifactSchema>;

// ============================================================
// JOURNAL / MOOD
// ============================================================

export type MoodLevel = "amazing" | "great" | "good" | "okay" | "neutral" | "bad" | "awful" | "terrible";

export interface JournalEntry {
  id: string;
  date: string; // YYYY-MM-DD
  mood: MoodLevel;
  /** Short headline, AI-written from the text; absent on older entries. */
  title?: string | null;
  content: string;
  tags: string[];
  energy?: number; // 1-5
  gratitude?: string[];
  highlights?: string[];
  linkedProfiles?: string[];
  createdAt: string;
  /** Last write (an append or an edit); equals createdAt for an untouched entry. */
  updatedAt?: string;
}

export const insertJournalEntrySchema = z.object({
  // The entry's day; a real calendar day or blank = today. A day can hold
  // several entries (and entries for several people).
  date: calendarDayOrBlank.optional(),
  title: z.string().max(120).optional(),
  mood: z.enum(["amazing", "great", "good", "okay", "neutral", "bad", "awful", "terrible"]),
  content: z.string().default(""),
  tags: z.array(z.string()).optional().default([]),
  energy: z.number().min(1).max(5).optional(),
  gratitude: z.array(z.string()).optional(),
  highlights: z.array(z.string()).optional(),
});

export type InsertJournalEntry = z.infer<typeof insertJournalEntrySchema>;

// ============================================================
// MEMORY — AI memory system
// ============================================================

export interface MemoryItem {
  id: string;
  key: string; // Short key (e.g., "favorite_food", "birthday")
  value: string;
  category: string; // preferences, facts, health, goals
  createdAt: string;
  updatedAt: string;
}

export const insertMemorySchema = z.object({
  key: z.string().min(1),
  value: z.string().min(1),
  category: z.string().default("general"),
});

export type InsertMemory = z.infer<typeof insertMemorySchema>;

// ============================================================
// TASKS (unchanged)
// ============================================================

/**
 * A to-do. Portol models scheduled life with exactly two entities — EVENTS
 * (things that happen) and TASKS (things you do) — so a task carries a clock
 * time of its own rather than delegating timed intent to a third "reminder"
 * kind. `dueTime` is the wall-clock time on `dueDate` in the user's zone; it
 * puts the task on the calendar at that hour and is when its notification
 * fires. Repetition lives in `tags` (shared/recurrence: recur:/runtil:/rcount:).
 */
export interface Task {
  id: string;
  deletedAt?: string | null;
  title: string;
  description?: string;
  status: "todo" | "in_progress" | "done";
  priority: "low" | "medium" | "high";
  dueDate?: string;
  /** HH:MM, 24-hour, in the user's timezone. Absent = an all-day to-do. */
  dueTime?: string;
  linkedProfiles: string[];
  tags: string[];
  createdAt: string;
  /** Last write time — for a done task this is when it was completed. */
  updatedAt?: string;
}

export const insertTaskSchema = z.object({
  title: z.string().min(1),
  description: z.string().optional(),
  status: z.enum(["todo", "in_progress", "done"]).optional(),
  priority: z.enum(["low", "medium", "high"]).default("medium"),
  dueDate: isoDayOrEmpty.optional(),
  dueTime: clockTimeOrEmpty.optional(),
  tags: z.array(z.string()).optional().default([]),
  linkedProfiles: z.array(z.string()).optional().default([]),
});

export type InsertTask = z.input<typeof insertTaskSchema>;

// ============================================================
// FINANCE (unchanged)
// ============================================================

export interface Expense {
  id: string;
  deletedAt?: string | null;
  amount: number;
  category: string;
  description: string;
  vendor?: string;
  isRecurring?: boolean;
  linkedProfiles: string[];
  tags: string[];
  date: string;
  createdAt: string;
  /** Last write time (the row's updated_at); echo it back as expectedUpdatedAt to guard an edit. */
  updatedAt?: string;
}

export const insertExpenseSchema = z.object({
  amount: z.number().positive("Amount must be a positive number").max(MAX_TRANSACTION_AMOUNT, TRANSACTION_TOO_LARGE_MESSAGE).refine(isWholeCents, SUB_CENT_AMOUNT_MESSAGE).transform(toCents),
  category: z.string().default("general"),
  description: z.string().min(1, "Description must be non-empty"),
  vendor: z.string().optional(),
  isRecurring: z.boolean().optional(),
  date: calendarDayOrBlank.optional(),
  tags: z.array(z.string()).optional().default([]),
  linkedProfiles: z.array(z.string()).optional().default([]),
});

export type InsertExpense = z.input<typeof insertExpenseSchema>;

// ============================================================
// CALENDAR EVENTS (expanded with recurrence, categories, linking)
// ============================================================

/**
 * A named cadence, or `weekly:<days>` for a specific set of weekdays
 * (0 = Sunday), e.g. "weekly:1,3,5" for Mon/Wed/Fri. The parametrized form is
 * expanded by `weekdaySetFor` in shared/recurring-dates, which every consumer
 * routes through — including `weekdays` (Mon–Fri) and `weekends` (Sat/Sun),
 * which are just fixed day sets under the same rule.
 */
export type RecurrencePattern =
  | "none" | "daily" | "weekdays" | "weekends" | "weekly" | "biweekly" | "monthly" | "yearly"
  | `weekly:${string}`;

export const NAMED_RECURRENCE_PATTERNS = [
  "none", "daily", "weekdays", "weekends", "weekly", "biweekly", "monthly", "yearly",
] as const;

const WEEKDAY_SET_TOKEN_RE = /^weekly:[0-6](,[0-6])*$/;

export function isRecurrencePattern(v: unknown): v is RecurrencePattern {
  return typeof v === "string"
    && ((NAMED_RECURRENCE_PATTERNS as readonly string[]).includes(v) || WEEKDAY_SET_TOKEN_RE.test(v));
}

/**
 * Accepts a named pattern OR the `weekly:<days>` form.
 *
 * `z.custom` rather than a `z.union`: InsertEvent is derived from `z.input`,
 * and a union with a `z.string()` branch widens its input type to plain
 * `string` — which would quietly un-type every CalendarEvent.recurrence.
 */
export const recurrencePatternSchema = z.custom<RecurrencePattern>(
  isRecurrencePattern,
  { message: "Use a named cadence or weekly:<days>, e.g. weekly:1,3,5 for Mon/Wed/Fri" },
);

export type EventCategory = "personal" | "work" | "health" | "finance" | "family" | "social" | "travel" | "education" | "other";
// ============================================================
// INCOME
// ============================================================

export interface Income {
  id: string;
  description: string;
  amount: number;
  category: string;
  frequency: string;
  date?: string;
  linkedProfiles: string[];
  tags: string[];
  deletedAt?: string | null;
  createdAt: string;
  /** Last write time (the row's updated_at); echo it back as expectedUpdatedAt to guard an edit. */
  updatedAt?: string;
}

export const insertIncomeSchema = z.object({
  description: z.string().min(1),
  amount: z.number().positive().max(MAX_TRANSACTION_AMOUNT, TRANSACTION_TOO_LARGE_MESSAGE).refine(isWholeCents, SUB_CENT_AMOUNT_MESSAGE).transform(toCents),
  category: z.string().default("salary"),
  frequency: z.string().default("monthly"),
  // The first pay day (a real calendar day) or blank; free text used to be stored.
  date: calendarDayOrBlank.optional(),
  linkedProfiles: z.array(z.string()).optional().default([]),
  tags: z.array(z.string()).optional().default([]),
});

export type InsertIncome = z.input<typeof insertIncomeSchema>;

// Keep in sync with EXPENSE_CATEGORIES in shared/category-canon.ts.
// "automotive" was removed: it is an alias of "vehicle", and carrying both let
// one concept be stored under two names.
export type ExpenseCategory = "general" | "food" | "transport" | "health" | "pet" | "vehicle" | "entertainment" | "shopping" | "utilities" | "housing" | "insurance" | "subscription" | "education" | "personal" | "travel" | "debt";
export type ObligationCategory = "housing" | "utilities" | "insurance" | "subscription" | "loan" | "medical" | "education" | "transportation" | "communication" | "general";

export const EVENT_CATEGORY_COLORS: Record<EventCategory, string> = {
  personal: "#4F98A3",
  work: "#6B7280",
  health: "#6DAA45",
  finance: "#BB653B",
  family: "#A86FDF",
  social: "#5591C7",
  travel: "#20808D",
  education: "#D19900",
  other: "#797876",
};

export interface CalendarEvent {
  id: string;
  title: string;
  date: string;
  time?: string;
  endTime?: string;
  endDate?: string;
  allDay: boolean;
  description?: string;
  location?: string;
  category: EventCategory;
  color?: string;
  recurrence: RecurrencePattern;
  recurrenceEnd?: string;
  linkedProfiles: string[];
  linkedDocuments: string[];
  tags: string[];
  source: "manual" | "chat" | "ai" | "external";
  createdAt: string;
  /** Last write time (the row's updated_at); echo it back as expectedUpdatedAt to guard an edit. */
  updatedAt?: string;
}

export const insertEventSchema = z.object({
  title: z.string().min(1),
  date: z.string().refine(isCalendarDay, "Use YYYY-MM-DD"),
  time: clockTimeOrEmpty.optional(),
  endTime: clockTimeOrEmpty.optional(),
  endDate: isoDayOrEmpty.optional(),
  allDay: z.boolean().default(false),
  description: z.string().optional(),
  location: z.string().optional(),
  category: z.enum(["personal", "work", "health", "finance", "family", "social", "travel", "education", "other"]).default("personal"),
  color: z.string().optional(),
  recurrence: recurrencePatternSchema.default("none"),
  recurrenceEnd: isoDayOrEmpty.optional(),
  linkedProfiles: z.array(z.string()).optional().default([]),
  linkedDocuments: z.array(z.string()).optional().default([]),
  tags: z.array(z.string()).optional().default([]),
  source: z.enum(["manual", "chat", "ai", "external"]).default("manual"),
});

export type InsertEvent = z.input<typeof insertEventSchema>;

// ============================================================
// UNIFIED CALENDAR TIMELINE ITEM (virtual, not stored)
// ============================================================

export type CalendarItemType = "event" | "task" | "habit" | "obligation";

/**
 * Rule 37: what KIND of record a calendar item came from. `type` is the
 * coarse rendering/action family (a paycheck and a birthday both behave like
 * events on the grid); `sourceType` is the honest label — "income",
 * "birthday", "document" (expiration), "bill", "reminder"… — so the calendar
 * never shows a paycheck as "Event". Vocabulary: shared/calendar-occurrences
 * OccurrenceKind (+ the four coarse types for plain records).
 */
export type CalendarSourceType = OccurrenceKind | CalendarItemType | "reminder";

export interface CalendarTimelineItem {
  id: string;
  type: CalendarItemType;
  /** Rule 37 — set by every timeline builder; readers fall back to `type`. */
  sourceType?: CalendarSourceType;
  title: string;
  date: string;
  time?: string;
  endTime?: string;
  allDay: boolean;
  color: string;
  category?: string;
  description?: string;
  location?: string;
  completed?: boolean;
  linkedProfiles: string[];
  sourceId: string; // ID of the original entity
  meta?: Record<string, any>;
}

// ============================================================
// DOCUMENTS — uploaded files with AI extraction
// ============================================================

export interface Document {
  id: string;
  deletedAt?: string | null;
  /** Row version (updated_at); a client echoes it back as expectedUpdatedAt so a stale-tab edit is refused. */
  updatedAt?: string;
  name: string;
  title?: string; // Display title (extracted or user-provided)
  type: string; // "drivers_license", "medical_report", "receipt", "insurance", "passport", "other"
  mimeType: string; // "image/jpeg", "application/pdf", etc.
  fileData: string; // base64 encoded file data (legacy — new docs use storagePath)
  storagePath?: string; // Supabase Storage path (new docs)
  storage_path?: string; // DB column alias (snake_case)
  extractedData: Record<string, any>;
  fields?: Record<string, any>; // Additional structured fields from extraction
  expirationDate?: string; // Document expiration date
  linkedProfiles: string[];
  tags: string[];
  createdAt: string;
}

export interface ProfileDocument {
  id: string;
  documentId: string;
  profileId: string;
  label: string; // "Driver's License", "Medical Report", etc.
  addedAt: string;
}

export const insertDocumentSchema = z.object({
  name: z.string().min(1),
  type: z.string().default("other"),
  mimeType: z.string().default("image/jpeg"),
  fileData: z.string(), // base64
  extractedData: z.record(z.string(), z.any()).optional().default({}),
  linkedProfiles: z.array(z.string()).optional().default([]),
  tags: z.array(z.string()).optional().default([]),
});

export type InsertDocument = z.input<typeof insertDocumentSchema>;

// ============================================================
// GOALS — measurable goals with progress tracking
// ============================================================

export interface Goal {
  id: string;
  title: string;
  type: "weight_loss" | "weight_gain" | "savings" | "habit_streak" | "spending_limit" | "fitness_distance" | "fitness_frequency" | "tracker_target" | "custom";
  target: number;
  current: number;
  unit: string;
  startValue?: number;
  deadline?: string;
  trackerId?: string;
  habitId?: string;
  category?: string;
  status: "active" | "completed" | "abandoned";
  milestones: Array<{ value: number; label: string; reached: boolean; reachedAt?: string }>;
  linkedProfiles: string[];
  createdAt: string;
  updatedAt: string;
}

export interface InsertGoal {
  title: string;
  type: Goal["type"];
  target: number;
  unit: string;
  startValue?: number;
  deadline?: string;
  trackerId?: string;
  habitId?: string;
  category?: string;
  milestones?: Array<{ value: number; label: string }>;
}

export const insertGoalSchema = z.object({
  title: z.string().min(1),
  type: z.enum(["weight_loss", "weight_gain", "savings", "habit_streak", "spending_limit", "fitness_distance", "fitness_frequency", "tracker_target", "custom"]),
  target: z.number(),
  unit: z.string(),
  startValue: z.number().optional(),
  // A real calendar day or blank (no deadline); "next month" used to be stored
  // and every goal card then showed "Invalid Date" for its countdown.
  deadline: calendarDayOrBlank.optional(),
  trackerId: z.string().optional(),
  habitId: z.string().optional(),
  category: z.string().optional(),
  milestones: z.array(z.object({ value: z.number(), label: z.string() })).optional(),
});

// ============================================================
// ENTITY LINKS — cross-entity relationship engine
// ============================================================

export interface EntityLink {
  id: string;
  sourceType: string;  // "profile" | "document" | "expense" | "task" | "tracker" | "event" | "habit" | "obligation"
  sourceId: string;
  targetType: string;
  targetId: string;
  relationship: string; // "belongs_to", "paid_for", "tracks", "document_for", "related_to"
  confidence: number;   // 0-1, 1 = explicit/manual, 0.5-0.9 = AI-inferred
  createdAt: string;
}

export interface InsertEntityLink {
  sourceType: string;
  sourceId: string;
  targetType: string;
  targetId: string;
  relationship: string;
  confidence?: number;
}

export const insertEntityLinkSchema = z.object({
  sourceType: z.string().min(1),
  sourceId: z.string().min(1),
  targetType: z.string().min(1),
  targetId: z.string().min(1),
  relationship: z.string().min(1),
  confidence: z.number().min(0).max(1).optional().default(1),
});

// ============================================================
// AI INSIGHTS (expanded)
// ============================================================

export interface Insight {
  id: string;
  type: "health_correlation" | "spending_trend" | "reminder" | "streak" | "anomaly" | "suggestion" | "habit_streak" | "obligation_due" | "mood_trend";
  title: string;
  description: string;
  severity: "info" | "warning" | "positive" | "negative";
  relatedEntityType?: string;
  relatedEntityId?: string;
  data?: Record<string, any>;
  createdAt: string;
}

// ============================================================
// PROFILE DETAIL (aggregated — expanded)
// ============================================================

export interface ProfileDetail extends Profile {
  relatedTrackers: Tracker[];
  relatedExpenses: Expense[];
  relatedTasks: Task[];
  relatedEvents: CalendarEvent[];
  relatedDocuments: Document[];
  relatedObligations: Obligation[];
  relatedHabits: Habit[];
  childProfiles: Profile[];  // Nested profiles (assets, subscriptions, loans, etc.)
  timeline: TimelineEntry[];
  // Cost of ownership: expenses that belong to the assets this person owns,
  // derived (not duplicated) so the owner sees the full cost. Each entry is the
  // original Expense row plus `_viaAsset` (source asset) and `_ownershipPercentage`.
  // Only present on person-like profiles; empty otherwise.
  ownedAssetExpenses?: (Expense & { _viaAsset?: { id: string; name: string; type?: string }; _ownershipPercentage?: number })[];
  // Journal entries linked to this profile (capped — see totals below).
  relatedJournal?: JournalEntry[];
  // PERF (2026-07-21, large-profile first paint): the related* lists above are
  // CAPPED to the most recent N per section so a data-heavy profile doesn't
  // ship megabytes on first paint. These sibling fields are ADDITIVE — every
  // existing field keeps its name and shape — and carry the TRUE totals so the
  // client can render "Show all N" affordances and exact headline counts/sums.
  // When a list is not capped, total === list.length.
  relatedExpensesTotal?: number;      // true count of all related expenses
  relatedExpensesSum?: number;        // sum of ALL related expense amounts (not just the capped page)
  relatedExpensesOwnedSum?: number;   // sum over expenses whose linkedProfiles[0] === this profile (the Finance tab's strict-ownership rule)
  relatedExpensesOwnedCount?: number; // count under the same strict-ownership rule
  relatedEventsTotal?: number;        // true count of all related events
  relatedJournalTotal?: number;       // true count of all related journal entries
  relatedDocumentsTotal?: number;     // true count of all related documents
  timelineTotal?: number;             // timeline length before capping
  trackerEntriesTotal?: number;       // true count of tracker entries across relatedTrackers
}

export interface TimelineEntry {
  id: string;
  type: "tracker" | "expense" | "task" | "event" | "document" | "note" | "habit" | "obligation" | "journal";
  title: string;
  description?: string;
  data?: Record<string, any>;
  timestamp: string;
}

// ============================================================
// DASHBOARD STATS (expanded)
// ============================================================

export interface DashboardStats {
  totalProfiles: number;
  totalTrackers: number;
  totalTasks: number;
  activeTasks: number;
  totalExpenses: number;
  totalEvents: number;
  monthlySpend: number;
  weeklyEntries: number;
  streaks: { name: string; days: number }[];
  // entityType/entityId (Rule 24): the record the row is about, so the feed
  // opens it through shared/entity-routes instead of a list page.
  /** Rule 36: `id` is the SOURCE entity's id (expense / task / payment /
   *  entry), never a generated string — the feed dedupes on `${type}|${id}`. */
  recentActivity: { id: string; type: string; description: string; timestamp: string; entityType?: string; entityId?: string }[];
  // Phase 2 additions
  totalHabits: number;
  habitCompletionRate: number; // 0-100%
  totalObligations: number;
  upcomingObligations: number; // Due within 7 days
  monthlyObligationTotal: number;
  journalStreak: number; // Days in a row with journal entries
  currentMood?: MoodLevel;
  totalArtifacts: number;
  totalMemories: number;
}

// ============================================================
// LIABILITIES — links + payments (Phase 1 of Liability module)
// ============================================================

export type LiabilityPartyRole = "owner" | "co_signer" | "guarantor" | "responsible_party" | "authorized_user";

export interface LiabilityAssetLink {
  id: string;
  liabilityProfileId: string;
  assetProfileId: string;
  ownershipPercentage: number;    // 0..100
  allocationAmount?: number | null; // optional hard $ allocation
  role: string;                    // "collateral" | "improvement" | "shared" | custom
  notes?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface LiabilityProfileLink {
  id: string;
  liabilityProfileId: string;
  partyProfileId: string;
  ownershipPercentage: number;
  role: LiabilityPartyRole;
  notes?: string | null;
  createdAt: string;
  updatedAt: string;
}

export type LiabilityPaymentType =
  | "standard" | "minimum" | "custom" | "extra_principal"
  | "interest_only" | "partial" | "payoff" | "reversal"
  | "deferred" | "skipped";

export interface LiabilityPayment {
  id: string;
  liabilityProfileId: string;
  paymentDate: string;      // YYYY-MM-DD
  amount: number;
  principalPortion: number;
  interestPortion: number;
  fees: number;
  remainingBalanceAfter?: number | null;
  paymentType: LiabilityPaymentType;
  sourceAccount?: string | null;
  documentId?: string | null;
  notes?: string | null;
  createdAt: string;
  updatedAt: string;
}

export const insertLiabilityAssetLinkSchema = z.object({
  liabilityProfileId: z.string().uuid(),
  assetProfileId: z.string().uuid(),
  ownershipPercentage: z.number().min(0).max(100).default(100),
  allocationAmount: z.number().nonnegative().nullable().optional(),
  role: z.string().default("collateral"),
  notes: z.string().nullable().optional(),
});
export type InsertLiabilityAssetLink = z.input<typeof insertLiabilityAssetLinkSchema>;

export const insertLiabilityProfileLinkSchema = z.object({
  liabilityProfileId: z.string().uuid(),
  partyProfileId: z.string().uuid(),
  ownershipPercentage: z.number().min(0).max(100).default(100),
  role: z.enum(["owner", "co_signer", "guarantor", "responsible_party", "authorized_user"]).default("owner"),
  notes: z.string().nullable().optional(),
});
export type InsertLiabilityProfileLink = z.input<typeof insertLiabilityProfileLinkSchema>;

// ============================================================
// RELATIONSHIPS — asset_party_links + ownership_history
// ============================================================

export type AssetPartyRole = "owner" | "co_owner" | "beneficiary" | "trustee" | "custodian" | "authorized_user";

export interface AssetPartyLink {
  id: string;
  assetProfileId: string;
  partyProfileId: string;
  ownershipPercentage: number;
  role: AssetPartyRole;
  effectiveFrom?: string | null;
  effectiveTo?: string | null;
  notes?: string | null;
  createdAt: string;
  updatedAt: string;
}

export const insertAssetPartyLinkSchema = z.object({
  assetProfileId: z.string().uuid(),
  partyProfileId: z.string().uuid(),
  ownershipPercentage: z.number().min(0).max(100).default(100),
  role: z.enum(["owner", "co_owner", "beneficiary", "trustee", "custodian", "authorized_user"]).default("owner"),
  effectiveFrom: z.string().nullable().optional(),
  effectiveTo: z.string().nullable().optional(),
  notes: z.string().nullable().optional(),
});
export type InsertAssetPartyLink = z.input<typeof insertAssetPartyLinkSchema>;

export type OwnershipLinkKind = "asset_party" | "liability_party" | "liability_asset";
export type OwnershipAction = "create" | "update" | "delete" | "move";

export interface OwnershipHistoryEntry {
  id: string;
  linkKind: OwnershipLinkKind;
  linkId?: string | null;
  subjectId?: string | null;
  counterpartyId?: string | null;
  action: OwnershipAction;
  fieldChanged?: string | null;
  oldValue?: string | null;
  newValue?: string | null;
  changedBy: string;        // 'user' | 'ai'
  note?: string | null;
  changedAt: string;
}

export const insertLiabilityPaymentSchema = z.object({
  liabilityProfileId: z.string().uuid(),
  paymentDate: calendarDay,
  amount: z.number().nonnegative().max(MAX_TRANSACTION_AMOUNT, TRANSACTION_TOO_LARGE_MESSAGE).refine(isWholeCents, SUB_CENT_AMOUNT_MESSAGE).transform(toCents),
  principalPortion: z.number().nonnegative().refine(isWholeCents, SUB_CENT_AMOUNT_MESSAGE).transform(toCents).default(0),
  interestPortion: z.number().nonnegative().refine(isWholeCents, SUB_CENT_AMOUNT_MESSAGE).transform(toCents).default(0),
  fees: z.number().nonnegative().refine(isWholeCents, SUB_CENT_AMOUNT_MESSAGE).transform(toCents).default(0),
  remainingBalanceAfter: z.number().nullable().optional(),
  paymentType: z.enum([
    "standard", "minimum", "custom", "extra_principal",
    "interest_only", "partial", "payoff", "reversal",
    "deferred", "skipped",
  ]).default("standard"),
  sourceAccount: z.string().nullable().optional(),
  documentId: z.string().uuid().nullable().optional(),
  notes: z.string().nullable().optional(),
});
export type InsertLiabilityPayment = z.input<typeof insertLiabilityPaymentSchema>;

/**
 * Phase 1 liability migration: legacy profiles may still carry type='loan'
 * until a user-initiated re-save. Treat both 'loan' and 'liability' as the
 * same logical kind throughout the app.
 */
export function isLiabilityType(t: string | null | undefined): boolean {
  return t === "liability" || t === "loan";
}

// =============================================================================
// Universal Capture Layer (PR Y)
// =============================================================================
// A Capture is the universal envelope for ANY piece of information the user
// gives the app — a text message, a document, a spoken note, a sensor reading.
// Every chat input lands as a Capture first; downstream handlers (expense
// creator, tracker logger, etc.) read from it and produce "projections" —
// concrete rows in the existing typed tables (expenses, trackers, etc.).
//
// This lets the app accept data even when its type is unknown, low-confidence,
// or doesn't fit any existing schema. The raw input is never lost.
// =============================================================================

export type CaptureType =
  | "expense" | "income" | "obligation"
  | "tracker_entry" | "tracker_create"
  | "task" | "event" | "reminder" | "habit"
  | "profile_fact" | "profile_create"
  | "asset" | "liability"
  | "document" | "medical_record"
  | "note" | "unknown";

export type CaptureStatus =
  | "pending"           // saved, waiting on user confirmation (low confidence)
  | "projected"         // successfully routed to a typed row
  | "dismissed"         // user discarded
  | "failed";           // routing attempted and errored

export interface CaptureProjection {
  /** Which typed table the capture became (e.g. "expense", "tracker_entry"). */
  kind: string;
  /** The id of the row that was created. */
  id: string;
  /** When the projection was made. */
  at: string;
}

export interface Capture {
  id: string;
  /** Best guess at the entity type. "unknown" until classified. */
  type: CaptureType;
  /** Profile this capture belongs to. Defaults to self when unclear. */
  ownerProfileId: string | null;
  /** Short human-readable label. */
  title: string;
  /** The raw input as received — NEVER mutated. */
  rawInput: string;
  /** Best-effort extraction into named fields. May contain anything. */
  structuredData: Record<string, unknown>;
  /** Anything that doesn't fit structuredData (units, hints, source-specific). */
  metadata: Record<string, unknown>;
  /** Other entity ids this capture relates to (assets, vehicles, people, etc.). */
  relationships: Array<{ kind: string; id: string; label?: string }>;
  /** Where it came from: "chat" | "document" | "api" | "voice" | etc. */
  source: string;
  /** Classifier confidence 0–1. */
  confidence: number;
  /** State of this capture. */
  status: CaptureStatus;
  /** Typed rows produced from this capture (one capture can produce many). */
  projections: CaptureProjection[];
  /** Optional follow-up question the AI wants to ask the user. */
  clarifyingQuestion?: string | null;
  createdAt: string;
  updatedAt: string;
}

export const insertCaptureSchema = z.object({
  type: z.string().default("unknown"),
  ownerProfileId: z.string().uuid().nullable().optional(),
  title: z.string().default(""),
  rawInput: z.string(),
  structuredData: z.record(z.string(), z.unknown()).default({}),
  metadata: z.record(z.string(), z.unknown()).default({}),
  relationships: z.array(z.object({
    kind: z.string(),
    id: z.string(),
    label: z.string().optional(),
  })).default([]),
  source: z.string().default("chat"),
  confidence: z.number().min(0).max(1).default(0.5),
  status: z.enum(["pending", "projected", "dismissed", "failed"]).default("pending"),
  projections: z.array(z.object({
    kind: z.string(),
    id: z.string(),
    at: z.string(),
  })).default([]),
  clarifyingQuestion: z.string().nullable().optional(),
});
export type InsertCapture = z.input<typeof insertCaptureSchema>;


// ============================================================
// AI ACTION LEDGER (undo + audit for chat mutations)
// ============================================================
// One row per successful AI-chat write, with enough context to reverse it.
// Powers undo_last_action / get_entity_history and the /api/activity feed.

export interface AiActionLog {
  id: string;
  tool: string;
  actionType: string;
  entityType?: string | null;
  entityId?: string | null;
  entityName?: string | null;
  input?: Record<string, unknown> | null;
  before?: Record<string, unknown> | null;
  after?: Record<string, unknown> | null;
  reversible: boolean;
  /** {op:'delete'|'restore'|'reapply_before'|'recreate'|'restore_set', ...} */
  reversePlan?: Record<string, unknown> | null;
  source: "chat" | "bulk" | "undo" | string;
  createdAt: string;
  undoneAt?: string | null;
  undoneByLogId?: string | null;
  /** Rule 2: which turn / client request / operation produced this write. */
  turnId?: string | null;
  requestId?: string | null;
  operationId?: string | null;
}

export interface InsertAiActionLog {
  tool: string;
  actionType: string;
  entityType?: string;
  entityId?: string;
  entityName?: string;
  input?: Record<string, unknown>;
  before?: Record<string, unknown>;
  after?: Record<string, unknown>;
  reversible?: boolean;
  reversePlan?: Record<string, unknown>;
  source?: string;
  turnId?: string;
  requestId?: string;
  operationId?: string;
}

// ============================================================
// AI CHAT RUNS (Rule 22: background AI jobs survive navigation)
// ============================================================
// One row per client request to /api/chat, keyed by the client's request id.
// The row is the execution state the UI subscribes to: leaving the page and
// coming back restores status, reply and action results from here instead of
// re-running the request. It is also the durable half of Rule 2: a retry of a
// completed request returns the stored result.

export type AiChatRunStatus = "queued" | "running" | "completed" | "failed" | "cancelled";

export interface AiChatRun {
  id: string;
  requestId: string;
  status: AiChatRunStatus;
  turnId?: string | null;
  /** The user's message, clipped — for the restore UI and for debugging. */
  message?: string | null;
  /** The exact body the buffered /api/chat response carried. */
  result?: Record<string, unknown> | null;
  error?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface UpsertAiChatRun {
  requestId: string;
  status: AiChatRunStatus;
  turnId?: string;
  message?: string;
  result?: Record<string, unknown> | null;
  error?: string | null;
}


// ============================================================
// PATCH bodies
// ============================================================

/**
 * Validate a PATCH body: the insert schema with every field optional, keeping
 * ONLY the fields the request sent.
 *
 * `schema.partial().safeParse(body)` is not enough on zod 4: a field with a
 * `.default()` is filled in when it is absent, so a rename
 * (`{ name: "New" }`) would also carry `tags: []`, `fields: {}`,
 * `extractedData: {}`, `linkedProfiles: []` … and overwrite the stored values
 * with them. A PATCH changes what was sent and nothing else (Rule 6).
 *
 * Every PATCH route goes through this. Guard: tests/patch-keeps-unsent-fields.test.ts.
 */
export function parsePatch<T extends z.ZodObject<any>>(schema: T, body: unknown):
  | { success: true; data: Partial<z.infer<T>> }
  | { success: false; error: z.ZodError } {
  const parsed = schema.partial().safeParse(body);
  if (!parsed.success) return { success: false, error: parsed.error as z.ZodError };
  const sent = body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
  const data = Object.fromEntries(
    Object.entries(parsed.data as Record<string, unknown>).filter(([k]) => Object.prototype.hasOwnProperty.call(sent, k) && sent[k] !== undefined),
  ) as Partial<z.infer<T>>;
  return { success: true, data };
}
