import { logger } from "./logger";
import { isTrackerCategoryVisible } from "@shared/hidden-tracker-categories";
import { DETAIL_DEFS_PREF, RECORD_DETAILS_PREFIX, parseDefinitions, parseRecordDetails, parseRecordDetailsKey, recordDetailsKey } from "@shared/record-details";
import { dedupeActivityRows } from "@shared/activity-description";
import { AsyncLocalStorage } from "node:async_hooks";
import { getUserToday, addDays as tzAddDays, toLocalDateStr, parseLocalDate, localDayOf, DEFAULT_TIMEZONE } from "@shared/timezone";
import { classifyTask } from "@shared/task-day";
import { toMonthlyAmount, monthlyObligationsTotal, sumBillsDueThroughMonth } from "@shared/obligation-windows";
import { monthIncome } from "@shared/income-ledger";
import { searchCorpus } from "@shared/search-match";
import { autoCheckinLinkedHabits, mirrorHabitIds, HABIT_MIRROR_KEY, HABIT_MIRROR_IDS_KEY } from "./habit-completion";
import { sanitizeTrackerEntryValues } from "./tracker-entry-guard";
import { normalizeTrackerEntry } from "./tracker-normalize";
import { rederiveEditedEntry, deriveNewEntry } from "@shared/entry-rederive";
import { fillEntryDefaults, rescaleDefaultsOnEdit } from "@shared/entry-defaults";
import { derivePersonalMetrics, parseHeightToCm } from "@shared/estimation-engine";
import { analyzeFitnessEntry, calorieContextForOwner, caloriesForStoredEntry, type CalorieContext } from "@shared/fitness-metrics";
import { addMonthsClamped, addYearsClamped } from "@shared/date-math";
import { formatMoneyMajor } from "@shared/money";
import { budgetMonthOrThrow, budgetCategoryKey, upsertBudget, applyBudgetUpdate, mergeBudgetsForCopy } from "@shared/budget-ledger";
import { assertEventSpan, carryEventSpan } from "@shared/event-span";
import { canonicalExpenseCategory, canonicalObligationCategory } from "@shared/category-canon";
import { canonicalIncomeFrequency } from "@shared/obligation-windows";
import { buildBillsTimeline, rollBillsForward, upcomingBillDate } from "@shared/bills-timeline";
import { cashFlowForPeriod, cashFlowSummary } from "@shared/cash-flow-period";
import { debtPaymentRows, isCalendarDebtProfile, mergeBillsTimelines } from "../shared/debt-payments-timeline";
import { stripTrackerOwnerSuffix, stripOwnerPossessivePrefix } from "@shared/entity-naming";
import { parseRecurringMeta } from "@shared/recurring-dates";
import { rulesFromAll, seriesFromDateRules, daysBetweenISO, normalizeEntityDateFields, EXPIRY_RULE_TYPES, isDocumentAttentionRule } from "@shared/date-rules";
import { prepareProfileFields } from "../shared/registry-fields";
import { mergeFieldWrite } from "../shared/profile-field-identity";
import { deleteProfileFields } from "@shared/profile-field-identity";
import { seriesFromEvents, seriesFromIncomes } from "@shared/calendar-adapters";
import { generateSeriesOccurrences } from "@shared/calendar-occurrences";
import { taskOccurrenceDates, taskOccurrenceLabel, taskRepeats } from "@shared/task-occurrences";
import { rollForwardRecurringTask, nextRecurringTaskSpawn } from "@shared/recurrence";
import { isLegacyReminderTask } from "@shared/legacy-reminder-tasks";
import { passesProfileFilter } from "@shared/profile-filter";
import { profileAndOwnerIds } from "@shared/scope";
import { isHabitDueOn, habitCheckinCount } from "@shared/habit-schedule";
import { formatLoggedValues } from "@shared/tracker-units";
import { bloodPressureCategory } from "@shared/blood-pressure";
import { generateSchedule } from "@shared/liability-schedule";
import { withEffectiveCategories, debtPaymentLiabilityIds } from "@shared/expense-effective-category";
import { addCharge, removeCharge } from "@shared/liability-billing";
import { applyBalanceAdjustment, isAccountProfile } from "@shared/finance-accounts";

// Per-request storage context — eliminates the global userId race condition (C-1)
// Auth middleware runs storage within this context so all downstream code
// automatically gets the request-scoped storage instance.
export const requestStorageContext = new AsyncLocalStorage<IStorage>();
import { journalStorageCall, isJournaledStorageMethod } from "./write-journal";
import { resolveOwnerForNewRecord, isOwnerQuestion, OwnerRequiredError } from "@shared/owner-resolution";
import { findPossibleDuplicates, takeDuplicateControls, DEFAULT_RECENT_WINDOW_MS } from "@shared/duplicate-guard";
import { idempotentId } from "./idempotent-id";
import { assertWriteCandidate } from "@shared/write-validation";
import { getActiveProfileIds } from "./active-scope-context";
import { guardStorageMethod } from "./mcp-access";
import { assertMutationAllowed } from "./mutation-scope";
import {
  valuationKey, valuationHistoryKey, readValuationRecord, readValuationHistory,
  appendValuationHistory, VALUATION_HISTORY_LIMIT, understandingKey, readUnderstanding,
} from "./valuation/storage-codec";
import {
  type Profile, type InsertProfile,
  type Tracker, type InsertTracker, type TrackerEntry, type InsertTrackerEntry,
  type Task, type InsertTask,
  type Expense, type InsertExpense,
  type CalendarEvent, type InsertEvent, type CalendarTimelineItem,
  type EventCategory, EVENT_CATEGORY_COLORS,
  type Document, type InsertDocument, type DashboardStats,
  type ProfileDetail, type TimelineEntry, type Insight,
  type ComputedData,
  type Habit, type InsertHabit, type HabitCheckin,
  type Obligation, type InsertObligation, type ObligationPayment,
  type Artifact, type InsertArtifact, type ChecklistItem,
  type JournalEntry, type InsertJournalEntry,
  type MemoryItem, type InsertMemory,
  type Domain, type InsertDomain, type DomainEntry,
  type MoodLevel,
  type Goal, type InsertGoal,
  type EntityLink, type InsertEntityLink,
  type Income, type InsertIncome,
  MOOD_SCORES,
} from "@shared/schema";
import { randomUUID } from "crypto";
import { checkRoutineCompletion, RoutineJustCompletedError, routinesToReopen } from "../shared/routine-completion";

// NOTE: the `Reminder` entity was retired on 2026-08-09. Portol models
// scheduled life with EVENTS (things that happen) and TASKS (things you do),
// and a task carries its own clock time — so a "remind me at 9am" is a task
// with `dueTime`, visible on the calendar and checkable, rather than a
// notification-only row that was none of those things.

export interface IStorage {
  // Profiles
  getProfiles(): Promise<Profile[]>;
  getProfilesLite?(): Promise<Profile[]>;
  getProfile(id: string): Promise<Profile | undefined>;
  getProfileDetail(id: string): Promise<ProfileDetail | undefined>;
  createProfile(data: InsertProfile): Promise<Profile>;
  updateProfile(id: string, data: Partial<Profile>): Promise<Profile | undefined>;
  /** Optional compare-and-set claim of a bill occurrence (see SupabaseStorage). */
  claimBillOccurrence?(liabilityId: string, occurrenceDate: string, stamp: Record<string, any>, extraFields: Record<string, any>): Promise<{ status: "claimed" | "already-paid"; occurrences: Record<string, any> }>;
  /** Optional read-modify-write whose patch is recomputed from the fresh row on every retry (see SupabaseStorage). */
  mutateProfileFields?(id: string, fn: (fresh: Profile) => Partial<Profile> | null): Promise<Profile | undefined>;
  deleteProfile(id: string): Promise<boolean>;
  linkProfileTo(profileId: string, entityType: string, entityId: string): Promise<void>;
  unlinkProfileFrom(profileId: string, entityType: string, entityId: string): Promise<void>;
  propagateDocumentToAncestors(documentId: string, profileId: string): Promise<string[]>;
  propagateEntityToAncestors(entityType: string, entityId: string, profileId: string): Promise<string[]>;
  getSelfProfile(): Promise<Profile | undefined>;
  wouldCreateCycle(userId: string, profileId: string, newParentId: string | null): Promise<boolean>;

  // Trackers
  getTrackers(daysBack?: number, profileIds?: string[]): Promise<Tracker[]>;
  getTracker(id: string): Promise<Tracker | undefined>;
  createTracker(data: InsertTracker): Promise<Tracker>;
  updateTracker(id: string, data: Partial<Tracker>): Promise<Tracker | undefined>;
  logEntry(data: InsertTrackerEntry): Promise<TrackerEntry | undefined>;
  /** Authoritative by-id read-back for a logged entry (chat write verification). */
  getTrackerEntry(entryId: string): Promise<TrackerEntry | undefined>;
  /** `computed` merges extra provenance (enrichment / nutrition) into the entry's computed column; existing provenance survives a recompute. */
  updateTrackerEntry(trackerId: string, entryId: string, patch: { values?: Record<string, any>; valuesToDelete?: string[]; notes?: string; mood?: any; tags?: string[]; timestamp?: string; computed?: Record<string, any> }): Promise<TrackerEntry | undefined>;
  deleteTrackerEntry(trackerId: string, entryId: string): Promise<boolean>;
  deleteTracker(id: string): Promise<boolean>;
  migrateUnlinkedTrackersToSelf(): Promise<number>;

  // Tasks
  getTasks(profileIds?: string[]): Promise<Task[]>;
  getTask(id: string): Promise<Task | undefined>;
  createTask(data: InsertTask): Promise<Task>;
  updateTask(id: string, data: Partial<Task>): Promise<Task | undefined>;
  deleteTask(id: string): Promise<boolean>;
  /**
   * Carry every open recurring task whose due date is behind `todayISO`
   * forward to its latest occurrence on or before today, and retire the
   * open occurrence of a series that has already ended (shared/recurrence
   * rollForwardRecurringTask). Returns how many rows moved and how many
   * were retired.
   */
  repairRecurringTasks(todayISO: string): Promise<{ advanced: number; ended: number }>;
  /**
   * Reopen every repeating task that is finished with nothing open: its next
   * occurrence is made as a completion would make it
   * (shared/routine-completion `routinesToReopen`). Returns how many.
   */
  reopenFinishedRoutines(todayISO: string): Promise<number>;
  /**
   * Trash the undated `Reminder: …` tasks the retired reminder cron left
   * behind (source "reminder", tag "reminder", no due date). Returns how many
   * went.
   */
  removeLegacyReminderTasks(): Promise<number>;

  // Expenses
  getExpenses(profileIds?: string[]): Promise<Expense[]>;
  getExpense(id: string): Promise<Expense | undefined>;
  createExpense(data: InsertExpense): Promise<Expense>;
  updateExpense(id: string, data: Partial<Expense>): Promise<Expense | undefined>;
  deleteExpense(id: string): Promise<boolean>;

  // Events
  getEvents(profileIds?: string[]): Promise<CalendarEvent[]>;
  getEvent(id: string): Promise<CalendarEvent | undefined>;
  createEvent(data: InsertEvent): Promise<CalendarEvent>;
  updateEvent(id: string, data: Partial<CalendarEvent>): Promise<CalendarEvent | undefined>;
  deleteEvent(id: string): Promise<boolean>;

  // Unified calendar timeline
  getCalendarTimeline(startDate: string, endDate: string, profileIds?: string[]): Promise<CalendarTimelineItem[]>;

  // Documents
  getDocuments(profileIds?: string[]): Promise<Document[]>;
  // Server-side paginated documents: pushes projection/scope/order/range + an
  // exact total count into the store in one round-trip. profileIds must only be
  // passed for a selection with NO self-type profile (orphan inclusion stays on
  // the getDocuments path — see SupabaseStorage.getDocumentsPage).
  getDocumentsPage(opts?: { profileIds?: string[]; limit?: number; offset?: number }): Promise<{ rows: Document[]; total: number }>;
  getDocument(id: string): Promise<Document | undefined>;
  // PERF: metadata-only read for the document detail route. getDocument() has
  // to materialize the binary (a Supabase Storage download + base64 encode) even
  // though the JSON response strips it — that made simply OPENING a document
  // pay for a full file transfer before the preview could even start. This
  // returns the same row WITHOUT fileData plus a cheap `hasFile` flag.
  getDocumentMeta(id: string): Promise<(Omit<Document, "fileData"> & { hasFile: boolean }) | undefined>;
  // PERF: raw bytes for /api/documents/:id/file. Skips the base64 round-trip
  // (Storage blob → base64 string → Buffer) that getDocument() forces.
  getDocumentFile(id: string): Promise<{ buffer: Buffer; mimeType: string; name: string; version: string; userId?: string } | undefined>;
  // PERF: how /api/documents/:id/file should deliver the bytes. For
  // Storage-backed documents the Supabase backend returns a short-lived signed
  // URL ("redirect") so the device downloads straight from Supabase's edge —
  // previously every open piped the whole file through the API function
  // (Storage → serverless Buffer → device), doubling the transfer and holding
  // the first pixel until the LAST byte had crossed both hops. Legacy
  // base64-in-DB rows (and non-Supabase backends) fall back to "buffer".
  // `opts.preview` requests the phone-sized image preview variant (generated
  // on demand, ~10x smaller); non-images and generation failures serve the
  // original transparently.
  getDocumentDelivery(id: string, opts?: { preview?: boolean }): Promise<
    | { mode: "redirect"; url: string; mimeType: string; name: string; version: string; userId?: string }
    | { mode: "buffer"; buffer: Buffer; mimeType: string; name: string; version: string; userId?: string }
    | undefined>;
  createDocument(data: Partial<InsertDocument> & { name: string; type: string } & Record<string, unknown>): Promise<Document>;
  updateDocument(id: string, data: Partial<Document>): Promise<Document | undefined>;
  /** SOFT delete: row keeps its bytes and owners; recoverable via restoreDocument. */
  deleteDocument(id: string): Promise<boolean>;
  /** Destroys the Storage blob and the row, permanently. The only byte-destroyer. */
  purgeDocument(id: string): Promise<boolean>;
  restoreDocument(id: string): Promise<boolean>;
  getDocumentsForProfile(profileId: string): Promise<Document[]>;

  // Habits
  getHabits(profileIds?: string[]): Promise<Habit[]>;
  getHabit(id: string): Promise<Habit | undefined>;
  createHabit(data: InsertHabit): Promise<Habit>;
  checkinHabit(habitId: string, date?: string, value?: number, notes?: string, known?: Habit): Promise<HabitCheckin | undefined>;
  updateHabit(id: string, data: Partial<Habit>): Promise<Habit | undefined>;
  deleteHabit(id: string): Promise<boolean>;

  // Obligations
  getObligations(profileIds?: string[]): Promise<Obligation[]>;
  getObligation(id: string): Promise<Obligation | undefined>;
  createObligation(data: InsertObligation): Promise<Obligation>;
  updateObligation(id: string, data: Partial<Obligation>): Promise<Obligation | undefined>;
  deleteObligation(id: string): Promise<boolean>;
  // NOTE: payObligation was retired — paying anything goes through
  // payBillOccurrence (server/liability-payments.ts), the one operation every
  // entry point shares. It had its own advance policy (unconditional, anchored
  // on today) and no occurrence stamp, which is why a bill paid from the
  // dashboard and the same bill paid from its schedule card disagreed.

  // Recurring-liability schedule + per-occurrence state. Promoted onto the
  // interface (they were SupabaseStorage-only, reachable via `(storage as any)`)
  // so typing, the write journal, and the noun coverage test all see them.
  getLiabilitySchedule(id: string, months?: number): Promise<any | null>;
  updateOccurrenceOverride(id: string, date: string, patch: Record<string, any>): Promise<any>;
  skipOccurrence(id: string, date: string): Promise<any>;
  rescheduleOccurrence(id: string, date: string, newDate: string): Promise<any>;
  setOccurrenceFields(id: string, date: string, patch: { amount?: number; notes?: string }): Promise<any>;
  setOccurrenceEstimate(id: string, date: string, amount: number | null): Promise<any>;
  setOccurrenceActual(id: string, date: string, amount: number | null): Promise<any>;
  addOccurrenceCharge(id: string, date: string, charge: { amount: number; kind?: string; label?: string; date?: string; notes?: string; source?: any }): Promise<any>;
  removeOccurrenceCharge(id: string, date: string, chargeId: string): Promise<any>;
  pauseLiability(id: string, until?: string): Promise<any>;
  resumeLiability(id: string): Promise<any>;
  adjustAccountBalance(id: string, input: {
    newBalance?: number | null; delta?: number | null; date?: string | null;
    reason?: string | null; source?: any; linkedRecordId?: string | null;
  }): Promise<any | undefined>;

  // Artifacts
  getArtifacts(profileIds?: string[]): Promise<Artifact[]>;
  getArtifact(id: string): Promise<Artifact | undefined>;
  createArtifact(data: InsertArtifact): Promise<Artifact>;
  updateArtifact(id: string, data: Partial<Artifact>): Promise<Artifact | undefined>;
  toggleChecklistItem(artifactId: string, itemId: string): Promise<Artifact | undefined>;
  deleteArtifact(id: string): Promise<boolean>;
  // Optional public-share helpers (only implemented by SupabaseStorage; in-memory falls back to updateArtifact).
  getArtifactByShareToken?(token: string): Promise<Artifact | undefined>;
  setArtifactShareToken?(id: string, token: string | null): Promise<Artifact | undefined>;

  // Journal
  getJournalEntries(profileIds?: string[]): Promise<JournalEntry[]>;
  createJournalEntry(data: InsertJournalEntry): Promise<JournalEntry>;
  updateJournalEntry(id: string, data: Partial<JournalEntry>): Promise<JournalEntry | undefined>;
  deleteJournalEntry(id: string): Promise<boolean>;

  // Memory
  getMemories(): Promise<MemoryItem[]>;
  saveMemory(data: InsertMemory): Promise<MemoryItem>;
  recallMemory(query: string): Promise<MemoryItem[]>;
  deleteMemory(id: string): Promise<boolean>;
  updateMemory(id: string, data: Partial<MemoryItem>): Promise<MemoryItem | undefined>;

  // Goals
  getGoals(profileIds?: string[]): Promise<Goal[]>;
  getGoal(id: string): Promise<Goal | undefined>;
  createGoal(data: InsertGoal): Promise<Goal>;
  updateGoal(id: string, data: Partial<Goal>): Promise<Goal | undefined>;
  deleteGoal(id: string): Promise<boolean>;
  restoreGoal(id: string): Promise<boolean>;

  // Domains
  getDomains(): Promise<Domain[]>;
  createDomain(data: InsertDomain): Promise<Domain>;
  updateDomain(id: string, data: Partial<Domain>): Promise<Domain | undefined>;
  deleteDomain(id: string): Promise<boolean>;
  getDomainEntries(domainId: string): Promise<DomainEntry[]>;
  addDomainEntry(domainId: string, values: Record<string, any>, tags?: string[], notes?: string): Promise<DomainEntry | undefined>;

  // Entity Links
  getEntityLinks(entityType: string, entityId: string): Promise<EntityLink[]>;
  createEntityLink(data: InsertEntityLink): Promise<EntityLink>;
  deleteEntityLink(id: string): Promise<boolean>;
  getRelatedEntities(entityType: string, entityId: string): Promise<any[]>;

  // Dashboard
  // opts.sharedFetches (PERF 2026-07-31): when true, skip the per-scope SQL
  // pushdown and fetch the tables UNFILTERED so the request-memo shares one
  // fetch per table with sibling reads in the same request (the dashboard
  // bootstrap's seed reads + buildNotifications all read unfiltered). The
  // JS passesProfileFilter pass — always the correctness authority — still
  // runs, so results are identical; only the number of round trips changes.
  getStats(filterProfileId?: string, filterProfileIds?: string[], opts?: { sharedFetches?: boolean }): Promise<DashboardStats>;
  getDashboardEnhanced(filterProfileId?: string, filterProfileIds?: string[], opts?: { sharedFetches?: boolean }): Promise<Record<string, unknown>>;

  // Net-worth snapshots (W4-5)
  takeNetWorthSnapshot(profileIds?: string[]): Promise<Array<{ profileId: string | null; assetsTotal: number; liabilitiesTotal: number; netWorth: number; snapshotDate: string }>>;
  getNetWorthHistory(profileIds?: string | string[], lookbackDays?: number): Promise<Array<{ snapshotDate: string; assetsTotal: number; liabilitiesTotal: number; netWorth: number }>>;

  // Insights
  getInsights(): Promise<Insight[]>;

  // Search
  search(query: string): Promise<any[]>;

  // Preferences
  getPreference(key: string): Promise<string | null>;
  setPreference(key: string, value: string): Promise<void>;
  /** Remove the row outright (a list that became empty leaves nothing behind). Throws when the delete fails. */
  deletePreference(key: string): Promise<void>;

  // Asset valuations (server/valuation): the latest estimate per profile and a
  // bounded history. Stored per user, so one account's estimate can never be
  // read through another's storage instance.
  getAssetValuation(profileId: string): Promise<import("@shared/valuation/types").ValuationRecord | null>;
  /** Persist a NEW estimate (journaled as an asset write) and append it to the history. */
  saveAssetValuation(profileId: string, record: import("@shared/valuation/types").ValuationRecord): Promise<void>;
  /** Bookkeeping-only rewrite (checkedAt / retry backoff): not journaled, nothing to invalidate. */
  touchAssetValuation(profileId: string, record: import("@shared/valuation/types").ValuationRecord): Promise<void>;
  getAssetValuationHistory(profileId: string, limit?: number): Promise<import("@shared/valuation/types").ValuationHistoryEntry[]>;
  /** Every stored latest record for this user, keyed by profile id (one read for the Assets-tab sweep). */
  listAssetValuations(): Promise<Record<string, import("@shared/valuation/types").ValuationRecord>>;
  /** Every stored valuation history for this user, keyed by profile id (one read for the net-worth baseline rebuild). */
  listAssetValuationHistories(): Promise<Record<string, import("@shared/valuation/types").ValuationHistoryEntry[]>>;
  /** The cached semantic understanding of an asset's shape (server/valuation/understanding). Not journaled: it is a cache, not user data. */
  getValuationUnderstanding(profileId: string): Promise<import("@shared/valuation/types").AssetUnderstanding | null>;
  cacheValuationUnderstanding(profileId: string, understanding: import("@shared/valuation/types").AssetUnderstanding): Promise<void>;
  /**
   * Per-account mutual exclusion for long multi-row operations (a backup
   * restore). True when this call now holds the lock; false while another
   * holder has it and its ttl has not passed. Release with releaseUserLock.
   */
  acquireUserLock(name: string, ttlMs: number): Promise<boolean>;
  releaseUserLock(name: string): Promise<void>;
  /** getPreference that throws when the read fails (never "no row" for a failed read). */
  getPreferenceStrict(key: string): Promise<string | null>;

  /**
   * The append-only activity table (`audit_log`). The MCP activity log
   * (server/mcp-activity.ts) writes one row per call an outside app makes.
   * Not a write to the person's records: never journaled.
   */
  insertAuditLog(row: import("@shared/mcp-activity").AuditLogInsert): Promise<void>;
  listAuditLog(opts: { source: string; limit: number; before?: string | null; detailsEq?: Record<string, string> }): Promise<import("@shared/mcp-activity").AuditLogRow[]>;

  // Record details (shared/record-details): the user's catalog of
  // characteristics and each record's values. Preferences-backed, like
  // valuations — no table, no migration. Journaled under the "details" domain.
  getDetailDefinitions(): Promise<import("@shared/record-details").DetailDefinition[]>;
  saveDetailDefinitions(defs: import("@shared/record-details").DetailDefinition[]): Promise<void>;
  getRecordDetails(entityType: string, entityId: string): Promise<import("@shared/record-details").RecordDetails>;
  /** An empty record (no values) removes the row. */
  saveRecordDetails(entityType: string, entityId: string, details: import("@shared/record-details").RecordDetails): Promise<void>;
  /** Every record with at least one value, for reports and flags. */
  listRecordDetails(): Promise<Array<{ entityType: import("@shared/record-details").DetailEntityType; entityId: string; details: import("@shared/record-details").RecordDetails }>>;

  // Income
  getIncomes(profileIds?: string[]): Promise<Income[]>;
  createIncome(data: InsertIncome): Promise<Income>;
  updateIncome(id: string, data: Partial<Income>): Promise<Income | undefined>;
  deleteIncome(id: string): Promise<boolean>;

  // Soft-delete restore & misc
  restoreTask(id: string): Promise<boolean>;
  restoreHabit(id: string): Promise<boolean>;
  getDeletedTasks(limit?: number): Promise<Task[]>;
  getDeletedHabits(limit?: number): Promise<Habit[]>;
  /** Generic soft-delete restore for entity types without a dedicated method. */
  restoreEntity(entityType: string, id: string): Promise<boolean>;

  // AI action ledger (undo + audit for chat mutations)
  createAiActionLog(entry: import("@shared/schema").InsertAiActionLog): Promise<import("@shared/schema").AiActionLog | undefined>;
  listAiActionLog(opts?: { limit?: number; entityType?: string; entityId?: string; includeUndone?: boolean }): Promise<import("@shared/schema").AiActionLog[]>;
  markActionUndone(id: string, undoneByLogId?: string): Promise<void>;
  /** Rule 2: the ledger row a completed operation left, if any. */
  findAiActionByOperationId(operationId: string): Promise<import("@shared/schema").AiActionLog | undefined>;
  /** Rule 22: server-side execution state of one chat request. */
  getAiChatRun(requestId: string): Promise<import("@shared/schema").AiChatRun | undefined>;
  upsertAiChatRun(run: import("@shared/schema").UpsertAiChatRun): Promise<import("@shared/schema").AiChatRun | undefined>;

  // AI bulk plans (preview → confirm → execute)
  createAiBulkPlan(plan: { operation: string; criteria: any; planHash: string; preview: any; expiresAt: string }): Promise<{ id: string; operation: string; criteria: any; planHash: string; preview: any; status: string; expiresAt: string }>;
  getAiBulkPlan(planId: string): Promise<{ id: string; operation: string; criteria: any; planHash: string; preview: any; status: string; expiresAt: string } | undefined>;
  getLatestPendingAiBulkPlan(): Promise<{ id: string; operation: string; criteria: any; planHash: string; preview: any; status: string; expiresAt: string } | undefined>;
  setAiBulkPlanStatus(planId: string, status: string, patch?: { affected?: any; executedAt?: string }): Promise<void>;

  // User-created notifications (custom rows merged into the computed bell list)
  createUserNotification(n: { title: string; message?: string; severity?: string; entityType?: string; entityId?: string }): Promise<{ id: string; title: string; message: string; severity: string; createdAt: string }>;
  listUserNotifications(opts?: { includeDismissed?: boolean; limit?: number }): Promise<Array<{ id: string; title: string; message: string; severity: string; entityType?: string | null; entityId?: string | null; createdAt: string; readAt?: string | null; dismissedAt?: string | null }>>;
  markUserNotifications(field: "read" | "dismissed", ids?: string[]): Promise<number>;
  deleteHabitCheckin(habitId: string, checkinId: string): Promise<boolean>;
  migrateDocumentsToStorage(): Promise<{ migrated: number; errors: string[] }>;

  // Budgets
  getBudgets(month: string, profileIds?: string[]): Promise<Array<{id: string; category: string; amount: number; notes?: string; profileId?: string}>>;
  /** Every month's budgets, keyed by "YYYY-MM" — the backup export needs all of them. */
  getAllBudgets(): Promise<Record<string, Array<{id: string; category: string; amount: number; notes?: string; profileId?: string}>>>;
  setBudgets(month: string, budgets: Array<{id: string; category: string; amount: number; notes?: string; profileId?: string}>): Promise<void>;
  addBudget(month: string, category: string, amount: number, notes?: string, profileId?: string): Promise<{id: string; category: string; amount: number; notes?: string; profileId?: string}>;
  updateBudget(month: string, budgetId: string, updates: {amount?: number; category?: string; notes?: string | null; profileId?: string}): Promise<boolean>;
  deleteBudget(month: string, budgetId: string): Promise<boolean>;
  copyBudgetsToMonth(fromMonth: string, toMonth: string): Promise<number>;

  // Paychecks
  getPaychecks(): Promise<any[]>;
  createPaycheck(paycheck: { source: string; amount: number; expected_date: string; notes?: string }): Promise<any>;
  confirmPaycheck(id: string, actual_amount?: number, received_date?: string): Promise<any>;
  deletePaycheck(id: string): Promise<boolean>;

  // Loan Amortization
  getLoanSchedule(loanId: string): Promise<any[]>;
  getAllLoanSchedules(): Promise<any[]>;
  createLoanSchedule(entries: Array<{ loan_id: string; loan_name: string; payment_number: number; payment_date: string; principal_amount: number; interest_amount: number; total_payment: number; remaining_balance: number }>): Promise<any[]>;
  markLoanPayment(id: string): Promise<any>;
  /** Clear the paid flag on the amortization row(s) a retracted payment had marked. Returns how many rows were cleared. */
  unmarkLoanPayment(loanId: string, match: { paymentNumber?: number | null; paymentDate?: string | null }): Promise<number>;

  // Cashflow Projections
  getCashflow(month?: string): Promise<any[]>;
  upsertCashflow(entry: { month: string; week: number; projected_income?: number; projected_expenses?: number; actual_income?: number; actual_expenses?: number }): Promise<any>;

  // Bulk delete all user data (preserves profiles)
  deleteAllUserData(): Promise<{ deleted: Record<string, number>; errors: Record<string, string> }>;

  // Finance imports ("Import from ChatGPT") — batch history + undo.
  createFinanceImport(rec: import("./finance-import").FinanceImportRecordInput): Promise<import("./finance-import").FinanceImportRecord>;
  listFinanceImports(limit?: number): Promise<import("./finance-import").FinanceImportRecord[]>;
  getFinanceImport(id: string): Promise<import("./finance-import").FinanceImportRecord | null>;
  setFinanceImportStatus(id: string, status: "committed" | "undone"): Promise<void>;

  // Liabilities (Phase 1)
  getLiabilityAssetLinks(liabilityProfileId?: string): Promise<import("@shared/schema").LiabilityAssetLink[]>;
  getLiabilityAssetLinksForAsset(assetProfileId: string): Promise<import("@shared/schema").LiabilityAssetLink[]>;
  createLiabilityAssetLink(data: import("@shared/schema").InsertLiabilityAssetLink): Promise<import("@shared/schema").LiabilityAssetLink>;
  updateLiabilityAssetLink(id: string, patch: Partial<import("@shared/schema").InsertLiabilityAssetLink>): Promise<import("@shared/schema").LiabilityAssetLink | undefined>;
  deleteLiabilityAssetLink(id: string): Promise<boolean>;

  getLiabilityProfileLinks(liabilityProfileId?: string): Promise<import("@shared/schema").LiabilityProfileLink[]>;
  getLiabilityProfileLinksForParty(partyProfileId: string): Promise<import("@shared/schema").LiabilityProfileLink[]>;
  createLiabilityProfileLink(data: import("@shared/schema").InsertLiabilityProfileLink): Promise<import("@shared/schema").LiabilityProfileLink>;
  updateLiabilityProfileLink(id: string, patch: Partial<import("@shared/schema").InsertLiabilityProfileLink>): Promise<import("@shared/schema").LiabilityProfileLink | undefined>;
  deleteLiabilityProfileLink(id: string): Promise<boolean>;
  ensureLiabilityOwnerLink(id: string): Promise<void>;

  getLiabilityPayments(liabilityProfileId: string): Promise<import("@shared/schema").LiabilityPayment[]>;
  getLiabilityPayment(id: string): Promise<import("@shared/schema").LiabilityPayment | undefined>;
  createLiabilityPayment(data: import("@shared/schema").InsertLiabilityPayment): Promise<import("@shared/schema").LiabilityPayment>;
  updateLiabilityPayment(id: string, data: Partial<import("@shared/schema").InsertLiabilityPayment>): Promise<import("@shared/schema").LiabilityPayment | undefined>;
  deleteLiabilityPayment(id: string): Promise<boolean>;

  // Asset ↔ party links (Phase 1 of relationships module)
  getAssetPartyLinks(assetProfileId?: string): Promise<import("@shared/schema").AssetPartyLink[]>;
  getAssetPartyLinksForParty(partyProfileId: string): Promise<import("@shared/schema").AssetPartyLink[]>;
  getProfileAssetValue(profileId: string): Promise<{ assetValue: number; liabilityValue: number; netValue: number; assets: Array<{ id: string; name: string; type: string; grossValue: number; share: number; value: number }>; liabilities: Array<{ id: string; name: string; type: string; grossValue: number; share: number; value: number }> }>;
  createAssetPartyLink(data: import("@shared/schema").InsertAssetPartyLink): Promise<import("@shared/schema").AssetPartyLink>;
  updateAssetPartyLink(id: string, patch: Partial<import("@shared/schema").InsertAssetPartyLink>): Promise<import("@shared/schema").AssetPartyLink | undefined>;
  deleteAssetPartyLink(id: string): Promise<boolean>;
  /** Atomically replace the OWNER set of an asset (single source of truth write).
   *  Validates the full set totals 100% (or is empty), then applies the minimal
   *  safe diff. Pass [] to clear ownership (asset reverts to Self-100%). */
  setAssetOwners(assetProfileId: string, owners: Array<{ partyProfileId: string; ownershipPercentage: number }>): Promise<import("@shared/schema").AssetPartyLink[]>;
  setLiabilityOwners(liabilityProfileId: string, owners: Array<{ partyProfileId: string; ownershipPercentage: number }>): Promise<import("@shared/schema").LiabilityProfileLink[]>;

  // Ownership history (audit log)
  getOwnershipHistory(opts?: { subjectId?: string; counterpartyId?: string; limit?: number }): Promise<import("@shared/schema").OwnershipHistoryEntry[]>;
  recordOwnershipHistory(entry: Omit<import("@shared/schema").OwnershipHistoryEntry, "id" | "changedAt">): Promise<import("@shared/schema").OwnershipHistoryEntry>;
  deleteOwnershipHistoryEntry(id: string): Promise<boolean>;

  // Ownership-consolidation invariant probe (Stage 6 guardrail).
  getOwnershipConsistency?(): Promise<{
    disagreementCount: number;
    jsonbOnlyCount: number;
    /** Stage 5: assets/liabilities where fields.ownerProfileId disagrees with relational link table. */
    financeDisagreementCount: number;
    perType: Record<string, { disagree: number; jsonbOnly: number; agree: number; total: number }>;
  }>;

  /** [P0.5] Repair counterpart to getOwnershipConsistency: strips
   *  linked_profiles entries pointing at non-existent profiles, routing every
   *  fix through the single ownership writer (setOwners). `details` is capped
   *  at 50 entries. Optional for the same reason getOwnershipConsistency is —
   *  only the Supabase backend implements the invariant probes. */
  /** Cross-instance cache coherence (migration 010). Optional: MemStorage has no instances. */
  getDataVersion?(): Promise<number>;
  getRecentLiabilityPayments?(limit?: number): Promise<any[]>;
  /** Every liability_payments row of the account (the net-worth history ledger). Throws on a failed read. */
  getAllLiabilityPayments(): Promise<import("@shared/schema").LiabilityPayment[]>;
  bumpDataVersion?(): Promise<number>;
  getDataVersions?(): Promise<Record<string, number>>;
  bumpDataVersions?(domains?: string[]): Promise<Record<string, number>>;
  repairOwnershipConsistency?(): Promise<{ scanned: number; repaired: number; details: string[] }>;

  // Universal Captures (PR Y) ---------------------------------------------
  getCaptures?(opts?: { status?: string; ownerProfileId?: string; limit?: number }): Promise<import("@shared/schema").Capture[]>;
  getCapture?(id: string): Promise<import("@shared/schema").Capture | undefined>;
  createCapture?(data: import("@shared/schema").InsertCapture): Promise<import("@shared/schema").Capture>;
  updateCapture?(id: string, patch: Partial<import("@shared/schema").Capture>): Promise<import("@shared/schema").Capture | undefined>;
  deleteCapture?(id: string): Promise<boolean>;
}

// ---- Human-readable tracker value formatting ----

export function formatTrackerValues(trackerName: string, values: Record<string, any>, unit?: string): string {
  const lower = trackerName.toLowerCase();
  const parts: string[] = [];
  
  // Sleep: show as "7.5 hours" not "hours: 7.5"
  if (lower.includes('sleep')) {
    if (values.hours != null) parts.push(`${values.hours} hours`);
    if (values.quality) parts.push(`${values.quality} quality`);
    if (values.bedtime) parts.push(`bedtime ${values.bedtime}`);
    if (values.wakeTime) parts.push(`woke ${values.wakeTime}`);
    return parts.join(', ') || Object.values(values).join(', ');
  }
  
  // Weight: show as "183 lbs" not "weight: 183"
  if (lower.includes('weight')) {
    const w = values.weight ?? values.value;
    if (w != null) return `${w} ${unit || 'lbs'}`;
  }
  
  // Blood pressure: show as "120/80" not "systolic: 120, diastolic: 80"
  if (lower.includes('blood pressure') || lower.includes('bp')) {
    const sys = values.systolic ?? values.sbp;
    const dia = values.diastolic ?? values.dbp;
    if (sys != null && dia != null) {
      const pulse = values.pulse ?? values.heartRate;
      return `${sys}/${dia}${pulse ? ` pulse ${pulse}` : ''}`;
    }
  }
  
  // Calories/nutrition: show as "500 kcal" not "calories: 500"
  if (lower.includes('calori') || lower.includes('nutrition') || lower.includes('meal')) {
    if (values.calories != null) parts.push(`${values.calories} kcal`);
    if (values.name || values.meal) parts.push(values.name || values.meal);
    if (values.protein) parts.push(`${values.protein}g protein`);
    return parts.join(', ') || Object.values(values).join(', ');
  }
  
  // Running/exercise: show as "3 mi in 25:00" not "distance: 3, duration: 25:00"
  if (lower.includes('run') || lower.includes('exercise') || lower.includes('workout')) {
    if (values.distance != null) parts.push(`${values.distance} mi`);
    if (values.duration) parts.push(`in ${values.duration}`);
    if (values.calories) parts.push(`${values.calories} cal`);
    return parts.join(' ') || Object.values(values).join(', ');
  }
  
  // Generic: show primary value with unit, then other fields
  const primaryValue = values.value ?? Object.values(values).find(v => typeof v === 'number');
  if (primaryValue != null && Object.keys(values).length === 1) {
    return `${primaryValue}${unit ? ` ${unit}` : ''}`;
  }
  
  // Fallback: key-value pairs but cleaner
  return Object.entries(values)
    .filter(([k, v]) => v != null && v !== '' && k !== '_notes' && k !== 'notes')
    .map(([k, v]) => `${k}: ${v}`)
    .join(', ');
}

// ---- Secondary data computation ----

export function computeSecondaryData(
  trackerName: string,
  category: string,
  values: Record<string, any>,
  /** The OWNER's body weight / age / sex — resolved by the caller from the
   *  entry's profile, never from the signed-in user. Omitted is safe: the
   *  estimator falls back to a labelled population average. */
  ownerCtx: CalorieContext = {},
  /** The tracker's declared fields, so units (kg, sec, km) are read from the
   *  schema rather than guessed from the numbers. */
  fields?: Array<{ name: string; unit?: string | null; type?: string }> | null,
  /** Estimation-engine provenance, so a mirrored estimate in `values` is not
   *  mistaken for a calorie count the user stated. */
  enrichment?: { estimated?: Record<string, { value: number } | undefined> } | null,
): ComputedData {
  const computed: ComputedData = {};
  const name = trackerName.toLowerCase();

  // Running / Cardio
  if (name.includes("run") || name.includes("jog") || (category === "fitness" && values.distance)) {
    const distance = parseFloat(values.distance) || 0;
    const duration = parseDuration(values.duration);
    if (distance > 0) {
      computed.distanceMiles = distance;
      computed.intensity = distance > 6 ? "extreme" : distance > 4 ? "high" : distance > 2 ? "moderate" : "low";
    }
    if (duration > 0 && distance > 0) {
      computed.durationMinutes = duration;
      const paceSecondsPerMile = (duration * 60) / distance;
      computed.paceSeconds = Math.round(paceSecondsPerMile);
      const paceMin = Math.floor(paceSecondsPerMile / 60);
      const paceSec = Math.round(paceSecondsPerMile % 60);
      computed.pace = `${paceMin}:${String(paceSec).padStart(2, "0")}/mi`;
    }
    if (computed.paceSeconds) {
      if (computed.paceSeconds < 420) computed.heartRateZone = "peak";
      else if (computed.paceSeconds < 510) computed.heartRateZone = "cardio";
      else if (computed.paceSeconds < 600) computed.heartRateZone = "fat_burn";
      else computed.heartRateZone = "recovery";
    }
  }

  // Walking
  if (name.includes("walk") || name.includes("hike")) {
    const distance = parseFloat(values.distance) || parseFloat(values.steps) / 2000 || 0;
    if (distance > 0) {
      computed.distanceMiles = distance;
      computed.intensity = "low";
      computed.heartRateZone = "fat_burn";
    }
  }

  // Cycling
  if (name.includes("cycl") || name.includes("bike") || name.includes("ride")) {
    const distance = parseFloat(values.distance) || 0;
    if (distance > 0) {
      computed.distanceMiles = distance;
      computed.intensity = distance > 20 ? "high" : distance > 10 ? "moderate" : "low";
    }
  }

  // Weight / Gym
  if (name.includes("weight") && category === "fitness") {
    const duration = parseDuration(values.duration);
    if (duration > 0) computed.durationMinutes = duration;
    computed.intensity = "moderate";
  }

  // Yoga / Stretching
  if (name.includes("yoga") || name.includes("stretch") || name.includes("pilates")) {
    const duration = parseDuration(values.duration);
    if (duration > 0) computed.durationMinutes = duration;
    computed.intensity = "low";
    computed.heartRateZone = "recovery";
  }

  // Swimming
  if (name.includes("swim")) {
    const duration = parseDuration(values.duration);
    if (duration > 0) computed.durationMinutes = duration;
    computed.intensity = "high";
    computed.heartRateZone = "cardio";
  }

  // Blood pressure
  if (name.includes("blood pressure") || name.includes("bp")) {
    const sys = parseFloat(values.systolic) || 0;
    const dia = parseFloat(values.diastolic) || 0;
    if (sys > 0 && dia > 0) {
      // ONE rule for the pair (shared/blood-pressure.ts) — the same one the
      // tracker card and the Wellness tab render. "low" is not a stored
      // category; it reads as normal here as it always did.
      const cat = bloodPressureCategory(sys, dia);
      computed.bloodPressureCategory = cat === "low" ? "normal" : cat;
    }
  }

  // BMI computation removed — height is not known at log time (was hardcoded at 70 inches)

  // Sleep
  if (name.includes("sleep")) {
    const hours = parseFloat(values.hours) || parseFloat(values.duration) || parseFloat(values.value) || 0;
    if (hours > 0) {
      computed.durationMinutes = Math.round(hours * 60);
      if (hours >= 8) computed.sleepQuality = "excellent";
      else if (hours >= 7) computed.sleepQuality = "good";
      else if (hours >= 6) computed.sleepQuality = "fair";
      else computed.sleepQuality = "poor";
    }
  }

  // Food / Nutrition
  if (name.includes("food") || name.includes("meal") || name.includes("nutrition") || name.includes("eat") || category === "nutrition") {
    const calories = parseFloat(values.calories) || 0;
    if (calories > 0) computed.caloriesConsumed = calories;
    const protein = parseFloat(values.protein) || 0;
    const carbs = parseFloat(values.carbs) || 0;
    const fat = parseFloat(values.fat) || 0;
    if (protein > 0 || carbs > 0 || fat > 0) {
      computed.macros = { protein, carbs, fat, fiber: parseFloat(values.fiber) || 0 };
      if (!computed.caloriesConsumed && (protein || carbs || fat)) {
        computed.caloriesConsumed = Math.round(protein * 4 + carbs * 4 + fat * 9);
      }
    }
  }

  // ── Energy expenditure: ONE estimator, one number ───────────────────────
  // This block replaced six per-activity formulas (distance × 100, duration ×
  // 7, …) that ignored who was exercising, disagreed with each other, and
  // covered neither strength work nor most sports. shared/fitness-metrics now
  // owns the math for every surface; storing it here just means the dashboard
  // and aggregates don't have to redo it. Explicitly logged calories are
  // returned verbatim and flagged `logged` so no estimate can overwrite them.
  try {
    const fit = analyzeFitnessEntry(
      { trackerName, category, fields, values, enrichment },
      ownerCtx,
    );
    if (fit.calories) {
      computed.caloriesBurned = fit.calories.value;
      computed.caloriesBurnedSource = fit.calories.estimated ? "estimated" : "logged";
      computed.caloriesBurnedMethod = fit.calories.method;
      computed.caloriesBurnedConfidence = fit.calories.confidence;
      computed.caloriesUsedDefaultWeight = fit.calories.usedDefaultWeight;
    }
  } catch { /* an estimate is never worth failing a write over */ }

  return computed;
}

function parseDuration(val: any): number {
  if (!val) return 0;
  if (typeof val === "number") return val;
  const str = String(val);
  const parts = str.split(":");
  if (parts.length === 2) return parseInt(parts[0]) + parseInt(parts[1]) / 60;
  if (parts.length === 3) return parseInt(parts[0]) * 60 + parseInt(parts[1]) + parseInt(parts[2]) / 60;
  return parseFloat(str) || 0;
}

// ---- Streak calculator for habits (supports targetPerDay) ----
function calculateStreak(checkins: { date: string }[], targetPerDay: number = 1, timezone: string = DEFAULT_TIMEZONE): { current: number; longest: number } {
  if (checkins.length === 0) return { current: 0, longest: 0 };

  // Count check-ins per date
  const countByDate = new Map<string, number>();
  for (const c of checkins) {
    countByDate.set(c.date, (countByDate.get(c.date) || 0) + 1);
  }
  // A day is "complete" if check-in count >= targetPerDay
  const completeDates = [...countByDate.entries()]
    .filter(([, count]) => count >= targetPerDay)
    .map(([date]) => date)
    .sort()
    .reverse();
  if (completeDates.length === 0) return { current: 0, longest: 0 };

  const todayStr = getUserToday(timezone);
  const yesterdayStr = tzAddDays(todayStr, -1);

  let current = 0;

  // Check if the most recent complete day is today or yesterday (allow 1-day gap for "current")
  if (completeDates[0] === todayStr || completeDates[0] === yesterdayStr) {
    let expectedDate = completeDates[0];
    for (let i = 0; i < completeDates.length; i++) {
      if (completeDates[i] === expectedDate) {
        current++;
        expectedDate = tzAddDays(expectedDate, -1);
      } else if (completeDates[i] < expectedDate) {
        break;
      }
    }
  }

  // Calculate longest streak from all complete dates
  const allDates = [...completeDates].sort();
  let tempStreak = 1;
  let longest = 1;
  for (let i = 1; i < allDates.length; i++) {
    if (allDates[i] === tzAddDays(allDates[i - 1], 1)) {
      tempStreak++;
      longest = Math.max(longest, tempStreak);
    } else {
      tempStreak = 1;
    }
  }

  return { current: Math.max(current, 0), longest: Math.max(longest, current) };
}

// ---- Insight generation (expanded) ----

function generateInsights(
  profiles: Profile[],
  trackers: Tracker[],
  tasks: Task[],
  expenses: Expense[],
  habits: Habit[],
  obligations: Obligation[],
  journal: JournalEntry[],
): Insight[] {
  const insights: Insight[] = [];
  const now = new Date();

  // 1. Weight trend
  const weightTracker = trackers.find(t => t.name.toLowerCase().includes("weight") && t.category === "health");
  if (weightTracker && weightTracker.entries.length >= 3) {
    const recent = weightTracker.entries.slice(-5);
    const firstVal = parseFloat(recent[0].values.weight || recent[0].values.value || "0");
    const lastVal = parseFloat(recent[recent.length - 1].values.weight || recent[recent.length - 1].values.value || "0");
    const diff = lastVal - firstVal;
    if (Math.abs(diff) > 0.5) {
      insights.push({
        id: randomUUID(), type: "health_correlation",
        title: diff < 0 ? "Weight trending down" : "Weight trending up",
        description: `Your weight has ${diff < 0 ? "decreased" : "increased"} by ${Math.abs(diff).toFixed(1)} lbs over the last ${recent.length} entries. ${diff < 0 ? "Great progress — keep it up." : "Consider reviewing your nutrition and activity levels."}`,
        severity: diff < 0 ? "positive" : "info",
        relatedEntityType: "tracker", relatedEntityId: weightTracker.id,
        data: { change: diff, entries: recent.length }, createdAt: now.toISOString(),
      });
    }
  }

  // 2. Exercise streak
  const fitnessTrackers = trackers.filter(t => t.category === "fitness");
  if (fitnessTrackers.length > 0) {
    const allFitnessEntries = fitnessTrackers.flatMap(t => t.entries).sort((a, b) =>
      new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime()
    );
    let streak = 0;
    const todayFitness = getUserToday();
    for (let i = 0; i < 30; i++) {
      const dayStr = tzAddDays(todayFitness, -i);
      const hasEntry = allFitnessEntries.some(e => e.timestamp.slice(0, 10) === dayStr);
      if (hasEntry) streak++; else if (i > 0) break;
    }
    if (streak >= 2) {
      insights.push({
        id: randomUUID(), type: "streak",
        title: `${streak}-day fitness streak`,
        description: `You've worked out ${streak} days in a row. ${streak >= 7 ? "Incredible consistency!" : streak >= 3 ? "Building great momentum." : "Keep it going!"}`,
        severity: "positive", data: { streak }, createdAt: now.toISOString(),
      });
    }
  }

  // 3. Blood pressure alert
  const bpTracker = trackers.find(t => t.name.toLowerCase().includes("blood pressure") || t.name.toLowerCase().includes("bp"));
  if (bpTracker && bpTracker.entries.length > 0) {
    const latest = bpTracker.entries[bpTracker.entries.length - 1];
    const sys = parseFloat(latest.values.systolic);
    const dia = parseFloat(latest.values.diastolic);
    if (sys >= 140 || dia >= 90) {
      insights.push({
        id: randomUUID(), type: "anomaly",
        title: "Elevated blood pressure detected",
        description: `Your latest reading (${sys}/${dia}) is above the recommended range.`,
        severity: "warning", relatedEntityType: "tracker", relatedEntityId: bpTracker.id,
        data: { systolic: sys, diastolic: dia }, createdAt: now.toISOString(),
      });
    }
  }

  // 4. Spending trend
  const thisMonth = now.getMonth();
  const thisYear = now.getFullYear();
  const monthlyExpenses = expenses.filter(e => {
    const d = new Date(e.date); return d.getMonth() === thisMonth && d.getFullYear() === thisYear;
  });
  const monthTotal = monthlyExpenses.reduce((s, e) => s + e.amount, 0);
  if (monthTotal > 0) {
    const topCategory = Object.entries(
      monthlyExpenses.reduce((acc: Record<string, number>, e) => { acc[e.category] = (acc[e.category] || 0) + e.amount; return acc; }, {})
    ).sort((a, b) => b[1] - a[1])[0];
    if (topCategory) {
      insights.push({
        id: randomUUID(), type: "spending_trend",
        title: `$${monthTotal.toFixed(0)} spent this month`,
        description: `Top category: ${topCategory[0]} ($${topCategory[1].toFixed(0)}).`,
        severity: monthTotal > 1000 ? "warning" : "info",
        data: { total: monthTotal, topCategory: topCategory[0] }, createdAt: now.toISOString(),
      });
    }
  }

  // 5. Overdue tasks
  const overdueTasks = tasks.filter(t => classifyTask(t, getUserToday()) === "overdue");
  if (overdueTasks.length > 0) {
    insights.push({
      id: randomUUID(), type: "reminder",
      title: `${overdueTasks.length} overdue task${overdueTasks.length > 1 ? "s" : ""}`,
      description: overdueTasks.map(t => t.title).join(", "),
      severity: "negative", data: { taskIds: overdueTasks.map(t => t.id) }, createdAt: now.toISOString(),
    });
  }

  // 6. Habit streaks
  for (const habit of habits) {
    if (habit.currentStreak >= 3) {
      insights.push({
        id: randomUUID(), type: "habit_streak",
        title: `${habit.currentStreak}-day ${habit.name} streak`,
        description: `${habit.currentStreak >= 7 ? "Amazing consistency!" : "Keep building the habit!"}${habit.longestStreak > habit.currentStreak ? ` Your record is ${habit.longestStreak} days.` : " This is your personal best!"}`,
        severity: "positive", relatedEntityType: "habit", relatedEntityId: habit.id,
        data: { current: habit.currentStreak, longest: habit.longestStreak }, createdAt: now.toISOString(),
      });
    }
  }

  // 7. Upcoming obligations
  const sevenDaysOut = new Date(now.getTime() + 7 * 86400000);
  const upcomingObs = obligations.filter(o => {
    const due = new Date(o.nextDueDate);
    return due >= now && due <= sevenDaysOut;
  });
  if (upcomingObs.length > 0) {
    const totalDue = upcomingObs.reduce((s, o) => s + o.amount, 0);
    insights.push({
      id: randomUUID(), type: "obligation_due",
      title: `$${totalDue.toFixed(0)} due this week`,
      description: upcomingObs.map(o => `${o.name}: $${o.amount}`).join(", "),
      severity: "warning", data: { obligations: upcomingObs.map(o => o.id), total: totalDue }, createdAt: now.toISOString(),
    });
  }

  // 8. Mood trend
  const recentJournal = journal.filter(j => {
    const d = new Date(j.createdAt); return (now.getTime() - d.getTime()) < 7 * 86400000;
  });
  if (recentJournal.length >= 3) {
    const avg = recentJournal.reduce((s, j) => s + (MOOD_SCORES[j.mood] || 4), 0) / recentJournal.length;
    if (avg <= 3.0) {
      insights.push({
        id: randomUUID(), type: "mood_trend",
        title: "Mood has been low this week",
        description: "Your journal entries suggest a tough stretch. Consider reaching out to someone or doing something you enjoy.",
        severity: "warning", data: { avgMood: avg }, createdAt: now.toISOString(),
      });
    } else if (avg >= 6) {
      insights.push({
        id: randomUUID(), type: "mood_trend",
        title: "Great mood this week",
        description: "You've been feeling positive. Keep doing what's working!",
        severity: "positive", data: { avgMood: avg }, createdAt: now.toISOString(),
      });
    }
  }

  // 9. Calorie summary
  const todayStr = getUserToday();
  let totalCalsBurned = 0;
  for (const t of trackers) {
    for (const e of t.entries) {
      if (e.timestamp.slice(0, 10) !== todayStr) continue;
      const ownerId = (e as any).profileId || (t.linkedProfiles || [])[0];
      const cal = caloriesForStoredEntry(
        t as any, e as any,
        calorieContextForOwner(ownerId ? profiles.find(p => p.id === ownerId) : undefined),
      );
      if (cal) totalCalsBurned += cal.value;
    }
  }
  if (totalCalsBurned > 0) {
    insights.push({
      id: randomUUID(), type: "health_correlation",
      title: `${totalCalsBurned} calories burned today`,
      description: `Based on your logged activities. ${totalCalsBurned > 500 ? "Great active day!" : "Every bit counts."}`,
      severity: "positive", data: { caloriesBurned: totalCalsBurned }, createdAt: now.toISOString(),
    });
  }

  // 10. Stale trackers suggestion
  if (trackers.length > 0) {
    const noRecentEntries = trackers.filter(t => {
      if (t.entries.length === 0) return true;
      const last = new Date(t.entries[t.entries.length - 1].timestamp);
      return (now.getTime() - last.getTime()) > 3 * 86400000;
    });
    if (noRecentEntries.length > 0) {
      insights.push({
        id: randomUUID(), type: "suggestion",
        title: "Trackers need attention",
        description: `${noRecentEntries.map(t => t.name).join(", ")} haven't been updated in 3+ days.`,
        severity: "info", data: { trackerIds: noRecentEntries.map(t => t.id) }, createdAt: now.toISOString(),
      });
    }
  }

  return insights;
}

// ============================================================
// STORAGE IMPLEMENTATION
// ============================================================

/**
 * @deprecated MemStorage is NOT used in production or tests. The runtime
 * storage is SupabaseStorage (see getStorage() at the bottom of this file),
 * which is hard-required by an env-var assertion. This class is kept only
 * as a reference implementation of the IStorage interface — do NOT add
 * production logic to it. Bugs #34/#35/#36 against MemStorage parity are
 * therefore unreachable; if you ever wire MemStorage back in, audit the
 * full IStorage surface against SupabaseStorage first.
 */
export class MemStorage implements IStorage {
  private profiles: Map<string, Profile> = new Map();
  private trackers: Map<string, Tracker> = new Map();
  private tasks: Map<string, Task> = new Map();
  private expenses: Map<string, Expense> = new Map();
  private events: Map<string, CalendarEvent> = new Map();
  private documents: Map<string, Document> = new Map();
  private habits: Map<string, Habit> = new Map();
  private obligations: Map<string, Obligation> = new Map();
  private artifacts: Map<string, Artifact> = new Map();
  private journal: Map<string, JournalEntry> = new Map();
  private memories: Map<string, MemoryItem> = new Map();
  private goals: Map<string, Goal> = new Map();
  private domains: Map<string, Domain> = new Map();
  private domainEntries: Map<string, DomainEntry> = new Map();
  private entityLinks: Map<string, EntityLink> = new Map();
  private activity: { type: string; description: string; timestamp: string }[] = [];

  constructor() {
    // No seed data in production
  }

  private seedData() {
    return;
  }

  private logActivity(type: string, description: string) {
    this.activity.unshift({ type, description, timestamp: new Date().toISOString() });
    if (this.activity.length > 50) this.activity.pop();
  }

  // ── Rules 6 / 34 / 35 — parity with SupabaseStorage.resolveOwnersAndValidate ──
  // The owner of a new record: explicit → the single ACTIVE profile (from
  // server/active-scope-context) → self. An ambiguous scope or an unknown
  // owner throws OwnerRequiredError; a store with no profiles yet skips the
  // existence checks (legacy tests seed rows before people).
  private resolveOwnersAndValidate(entityType: string, data: Record<string, any>): string[] {
    const profiles = Array.from(this.profiles.values());
    const valid = profiles.length > 0 ? new Set(profiles.map(p => p.id)) : null;
    const self = profiles.find(p => p.type === "self");
    const raw = data?.linkedProfiles;
    const explicit = Array.isArray(raw) ? raw : (typeof raw === "string" && raw ? [raw] : []);
    const resolution = resolveOwnerForNewRecord({
      explicitOwnerIds: explicit,
      activeProfileIds: getActiveProfileIds(),
      selfProfileId: self?.id ?? null,
      ownerRequired: false,
      validProfileIds: valid,
    });
    if (isOwnerQuestion(resolution)) throw new OwnerRequiredError(resolution.reason);
    assertWriteCandidate(entityType, { ...data, linkedProfiles: resolution.ownerIds }, { validProfileIds: valid });
    return resolution.ownerIds;
  }

  /** Rule 35 at the write path: a repeat of a row written moments ago (or the
   * same request stamp) is that row. See SupabaseStorage.reuseRecentDuplicate. */
  private reuseRecentDuplicate(
    entityType: string,
    candidate: Record<string, any>,
    rows: ReadonlyArray<Record<string, any>>,
    ctl: { requestId: string | null; operationId: string | null },
  ): any | null {
    const now = new Date();
    const verdict = findPossibleDuplicates({
      entityType,
      ownerIds: candidate.linkedProfiles || [],
      date: candidate.date ?? candidate.dueDate ?? null,
      amount: candidate.amount ?? null,
      name: candidate.title ?? candidate.name ?? null,
      description: candidate.description ?? null,
      time: candidate.time ?? null,
      requestId: ctl.requestId,
      operationId: ctl.operationId,
    }, rows, { now });
    if (verdict.tier !== "high") return null;
    const top = verdict.matches[0];
    const hit = rows.find(r => r.id === top.id);
    if (!hit) return null;
    const createdAt = new Date(hit.createdAt || 0).getTime();
    const recent = Number.isFinite(createdAt) && now.getTime() - createdAt <= DEFAULT_RECENT_WINDOW_MS;
    return top.reasons.includes("same_request") || recent ? hit : null;
  }

  // ---- Profiles ----
  async getProfiles() {
    const all = Array.from(this.profiles.values());
    return all.map(p => this.healProfileName(p, all));
  }
  async getProfile(id: string) {
    const p = this.profiles.get(id);
    return p ? this.healProfileName(p, Array.from(this.profiles.values())) : p;
  }
  // Parity with SupabaseStorage: strip a legacy possessive owner prefix from
  // child/asset profile names ("Craig's Ford F250" → "Ford F250").
  private healProfileName(p: Profile, all: Profile[]): Profile {
    const CHILD_TYPES = new Set(["vehicle", "asset", "subscription", "loan", "investment", "account", "property"]);
    if (!CHILD_TYPES.has(p.type as string)) return p;
    const parentName = p.parentProfileId ? all.find(x => x.id === p.parentProfileId)?.name : undefined;
    const personNames = all.filter(x => x.type === "person" || x.type === "self").map(x => x.name);
    const cleaned = stripOwnerPossessivePrefix(p.name, [parentName, ...personNames]);
    return cleaned === p.name ? p : { ...p, name: cleaned };
  }

  async getProfileDetail(id: string): Promise<ProfileDetail | undefined> {
    const profile = this.profiles.get(id);
    if (!profile) return undefined;

    const allTrackers = Array.from(this.trackers.values());
    const allExpenses = Array.from(this.expenses.values());
    const allTasks = Array.from(this.tasks.values());
    const allEvents = Array.from(this.events.values());
    const allDocs = Array.from(this.documents.values());
    const allObs = Array.from(this.obligations.values());

    const relatedTrackers = allTrackers.filter(t => t.linkedProfiles.includes(id));
    const relatedExpenses = allExpenses.filter(e => e.linkedProfiles.includes(id) || profile.linkedExpenses.includes(e.id));
    const relatedTasks = allTasks.filter(t => t.linkedProfiles.includes(id) || profile.linkedTasks.includes(t.id));
    const relatedEvents = allEvents.filter(e => e.linkedProfiles.includes(id) || profile.linkedEvents.includes(e.id));
    // PERF 2026-07-21: metadata only — never embed base64 file blobs in the
    // aggregation (SupabaseStorage already does this; MemStorage was shipping
    // full fileData per doc, which dominated the dev-path payload).
    const relatedDocuments = allDocs
      .filter(d => d.linkedProfiles.includes(id) || profile.documents.includes(d.id))
      .map(d => (d.fileData ? { ...d, fileData: "" } : d));
    const relatedObligations = allObs.filter(o => o.linkedProfiles.includes(id));
    // Parity with SupabaseStorage: journal entries linked to this profile.
    const relatedJournal = Array.from(this.journal.values()).filter(j => (j.linkedProfiles || []).includes(id));

    const timeline: TimelineEntry[] = [];
    for (const t of relatedTrackers) {
      for (const e of t.entries) {
        timeline.push({ id: e.id, type: "tracker", title: `${t.name} logged`, description: formatTrackerValues(t.name, e.values, t.unit), data: { ...e.values, computed: e.computed, trackerId: t.id }, timestamp: e.timestamp });
      }
    }
    for (const e of relatedExpenses) { timeline.push({ id: e.id, type: "expense", title: e.description, description: `$${e.amount} - ${e.category}`, timestamp: e.date }); }
    for (const t of relatedTasks) { timeline.push({ id: t.id, type: "task", title: t.title, description: `${t.status} - ${t.priority}`, timestamp: t.createdAt }); }
    for (const e of relatedEvents) { timeline.push({ id: e.id, type: "event", title: e.title, description: e.description, timestamp: e.date }); }
    for (const d of relatedDocuments) { timeline.push({ id: d.id, type: "document", title: d.name, description: d.type, timestamp: d.createdAt }); }
    for (const o of relatedObligations) { timeline.push({ id: o.id, type: "obligation", title: o.name, description: `$${o.amount}/${o.frequency}`, timestamp: o.createdAt }); }
    for (const j of relatedJournal) { timeline.push({ id: j.id, type: "journal", title: j.content?.slice(0, 80) || "Journal entry", description: j.mood ? `Mood: ${j.mood}` : undefined, timestamp: j.date || j.createdAt }); }
    timeline.sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());

    // Find child profiles (assets, subscriptions, loans nested under this profile)
    const allProfiles = await this.getProfiles();
    const childProfiles = allProfiles.filter(p => p.parentProfileId === profile.id);

    const relatedHabits = Array.from(this.habits.values()).filter(h => (h.linkedProfiles || []).includes(id));

    // PERF 2026-07-21: same additive caps as SupabaseStorage.getProfileDetail —
    // newest N per section + true *Total/*Sum sibling fields (see
    // capProfileDetailLists in supabase-storage.ts).
    const capped = capProfileDetailLists({
      relatedTrackers, relatedExpenses, relatedEvents, relatedDocuments, relatedJournal, timeline,
      profileId: id,
    });
    return { ...profile, ...capped, relatedTasks, relatedObligations, relatedHabits, childProfiles };
  }

  async createProfile(data: InsertProfile): Promise<Profile> {
    const now = new Date().toISOString();
    // Same guard as SupabaseStorage: a date reaches the row in one form
    // because the storage layer will not take another. See shared/date-rules.
    if (data.fields && typeof data.fields === "object") {
      data = { ...data, fields: prepareProfileFields(normalizeEntityDateFields(data.fields as Record<string, any>, { contextKey: String(data.type ?? "") }).fields, { typeKey: (data as any).type_key ?? (data as any).typeKey, todayISO: getUserToday((this as any)._timezone) }) };
    }
    // Parity with SupabaseStorage: a child-type profile with no parent nests
    // under the single active profile, else self (Rule 6) — and a named parent
    // must exist (Rule 34).
    const childTypes = new Set(["vehicle", "asset", "subscription", "loan", "liability", "investment", "account", "property"]);
    let parentProfileId = data.parentProfileId;
    if (!parentProfileId && childTypes.has(String(data.type))) {
      parentProfileId = this.resolveOwnersAndValidate("profile", { linkedProfiles: [] })[0];
    } else if (parentProfileId) {
      const known = Array.from(this.profiles.values());
      assertWriteCandidate("profile", { parentProfileId }, { validProfileIds: known.length > 0 ? new Set(known.map(p => p.id)) : null });
    }
    const profile: Profile = { id: randomUUID(), ...data, ...(parentProfileId ? { parentProfileId } : {}), fields: data.fields || {}, tags: data.tags || [], notes: data.notes || "", documents: [], linkedTrackers: [], linkedExpenses: [], linkedTasks: [], linkedEvents: [], createdAt: now, updatedAt: now };
    this.profiles.set(profile.id, profile);
    this.logActivity("profile", `Created profile: ${profile.name}`);
    return profile;
  }

  async updateProfile(id: string, data: Partial<Profile>) {
    const p = this.profiles.get(id);
    if (!p) return undefined;
    // Same guard as SupabaseStorage: a date reaches the row in one form
    // because the storage layer will not take another. See shared/date-rules.
    if (data.fields && typeof data.fields === "object") {
      data = { ...data, fields: prepareProfileFields(normalizeEntityDateFields(data.fields as Record<string, any>, { contextKey: String(data.type ?? p.type ?? "") }).fields, { typeKey: (data as any).type_key ?? (p as any).type_key ?? (p as any).typeKey, todayISO: getUserToday((this as any)._timezone) }) };
    }
    // Honour the delete hints, as SupabaseStorage does. Without this the
    // calendar's "remove this date" was a no-op here AND the hint arrays were
    // spread onto the stored profile as if they were data — parity this
    // storage exists to provide.
    const { fieldsToDelete, fieldPathsToDelete, ...rest } = data as any;
    data = rest;
    // A null/undefined VALUE inside `fields` is a deletion intent, not data —
    // the protocol SupabaseStorage speaks (see its updateProfile) and the one
    // the document-delete cascade uses to take back a field a deleted document
    // contributed. Without this, that cascade left a literal `null` sitting
    // where the value had been: the field still rendered, now empty, and the
    // profile still carried a key whose source no longer existed.
    const deletionIntents: string[] = [];
    if (data.fields && typeof data.fields === "object") {
      const kept: Record<string, any> = {};
      for (const [k, v] of Object.entries(data.fields as Record<string, any>)) {
        if (v === null || v === undefined) deletionIntents.push(k);
        else kept[k] = v;
      }
      if (deletionIntents.length > 0) data = { ...data, fields: kept };
    }
    // `fields` MERGES over the stored map, as SupabaseStorage's
    // mergeFieldWrite does: a patch naming one field leaves the others in
    // place. This storage used to replace the whole map, so the two storages
    // disagreed about what a partial edit (and an undo of one) leaves behind.
    // …and, like SupabaseStorage, a write of one spelling of a fact sweeps
    // the row's stale twins (balance vs currentBalance…) so one spelling is
    // stored (D269 parity: this storage kept both).
    let mergedFields: Record<string, any> | undefined = p.fields;
    if (data.fields && typeof data.fields === "object") {
      const write = mergeFieldWrite(p.fields || {}, data.fields as Record<string, any>);
      mergedFields = { ...write.fields };
      for (const k of Object.keys(mergedFields)) if (mergedFields[k] === null) delete mergedFields[k];
    }
    const updated = { ...p, ...data, fields: mergedFields, updatedAt: new Date().toISOString() };
    if (deletionIntents.length > 0) {
      // A null VALUE removes exactly that key — system keys such as
      // `_docFields` included — the way SupabaseStorage's mergeAndApplyDeletes
      // does; deleteProfileFields (the hint-array path) protects them.
      const next = { ...(updated.fields || {}) } as Record<string, any>;
      for (const k of deletionIntents) delete next[k];
      updated.fields = next;
    }
    if ((fieldsToDelete?.length || 0) + (fieldPathsToDelete?.length || 0) > 0) {
      updated.fields = deleteProfileFields(
        updated.fields || {},
        fieldsToDelete,
        fieldPathsToDelete,
      ).fields;
    }
    this.profiles.set(id, updated);
    return updated;
  }

  async deleteProfile(id: string): Promise<boolean> {
    const profile = this.profiles.get(id);
    if (!profile) return false;
    // Parity with SupabaseStorage: a deleted person's per-person budgets go too.
    for (const [month, arr] of this.budgetStore.entries()) {
      if (arr.some((b) => b.profileId === id)) this.budgetStore.set(month, arr.filter((b) => b.profileId !== id));
    }
    // …and its characteristic values (a preferences row no cascade reaches).
    this.preferences.delete(recordDetailsKey("profile", id));

    // Cascade delete: for each entity type, if sole owner → delete; if shared → remove profile ID from linkedProfiles

    // 1. Trackers (and their entries)
    for (const [tid, tracker] of this.trackers) {
      if (tracker.linkedProfiles.includes(id)) {
        if (tracker.linkedProfiles.length <= 1) {
          this.trackers.delete(tid);
        } else {
          tracker.linkedProfiles = tracker.linkedProfiles.filter(pid => pid !== id);
        }
      }
    }

    // 2. Expenses
    for (const [eid, expense] of this.expenses) {
      if (expense.linkedProfiles.includes(id)) {
        if (expense.linkedProfiles.length <= 1) {
          this.expenses.delete(eid);
        } else {
          expense.linkedProfiles = expense.linkedProfiles.filter(pid => pid !== id);
        }
      }
    }

    // 3. Tasks
    for (const [tid, task] of this.tasks) {
      if (task.linkedProfiles.includes(id)) {
        if (task.linkedProfiles.length <= 1) {
          this.tasks.delete(tid);
        } else {
          task.linkedProfiles = task.linkedProfiles.filter(pid => pid !== id);
        }
      }
    }

    // 4. Habits (and their check-ins are embedded)
    for (const [hid, habit] of this.habits) {
      if ((habit.linkedProfiles || []).includes(id)) {
        if ((habit.linkedProfiles || []).length <= 1) {
          this.habits.delete(hid);
        } else {
          habit.linkedProfiles = (habit.linkedProfiles || []).filter(pid => pid !== id);
        }
      }
    }

    // 5. Obligations
    for (const [oid, ob] of this.obligations) {
      if (ob.linkedProfiles.includes(id)) {
        if (ob.linkedProfiles.length <= 1) {
          this.obligations.delete(oid);
        } else {
          ob.linkedProfiles = ob.linkedProfiles.filter(pid => pid !== id);
        }
      }
    }

    // 6. Events
    for (const [eid, ev] of this.events) {
      if (ev.linkedProfiles.includes(id)) {
        if (ev.linkedProfiles.length <= 1) {
          this.events.delete(eid);
        } else {
          ev.linkedProfiles = ev.linkedProfiles.filter(pid => pid !== id);
        }
      }
    }

    // 7. Documents
    for (const [did, doc] of this.documents) {
      if ((doc.linkedProfiles || []).includes(id)) {
        if ((doc.linkedProfiles || []).length <= 1) {
          this.documents.delete(did);
        } else {
          doc.linkedProfiles = (doc.linkedProfiles || []).filter(pid => pid !== id);
        }
      }
    }

    // 8. Artifacts
    for (const [aid, art] of this.artifacts) {
      if ((art.linkedProfiles || []).includes(id)) {
        if ((art.linkedProfiles || []).length <= 1) {
          this.artifacts.delete(aid);
        } else {
          art.linkedProfiles = (art.linkedProfiles || []).filter(pid => pid !== id);
        }
      }
    }

    // 9. Goals
    for (const [gid, goal] of this.goals) {
      if ((goal.linkedProfiles || []).includes(id)) {
        if ((goal.linkedProfiles || []).length <= 1) {
          this.goals.delete(gid);
        } else {
          goal.linkedProfiles = (goal.linkedProfiles || []).filter(pid => pid !== id);
        }
      }
    }

    // 10. Journal entries
    for (const [jid, entry] of this.journal) {
      if ((entry.linkedProfiles || []).includes(id)) {
        if ((entry.linkedProfiles || []).length <= 1) {
          this.journal.delete(jid);
        } else {
          entry.linkedProfiles = (entry.linkedProfiles || []).filter(pid => pid !== id);
        }
      }
    }

    // 11. Entity links
    for (const [elid, link] of this.entityLinks) {
      if ((link.sourceType === "profile" && link.sourceId === id) ||
          (link.targetType === "profile" && link.targetId === id)) {
        this.entityLinks.delete(elid);
      }
    }

    return this.profiles.delete(id);
  }

  async linkProfileTo(profileId: string, entityType: string, entityId: string) {
    const p = this.profiles.get(profileId);
    if (!p) return;
    switch (entityType) {
      case "tracker": if (!p.linkedTrackers.includes(entityId)) p.linkedTrackers.push(entityId); break;
      case "expense": if (!p.linkedExpenses.includes(entityId)) p.linkedExpenses.push(entityId); break;
      case "task": if (!p.linkedTasks.includes(entityId)) p.linkedTasks.push(entityId); break;
      case "event": if (!p.linkedEvents.includes(entityId)) p.linkedEvents.push(entityId); break;
      case "document": if (!p.documents.includes(entityId)) p.documents.push(entityId); break;
    }
  }

  async unlinkProfileFrom(profileId: string, entityType: string, entityId: string) {
    const p = this.profiles.get(profileId);
    if (!p) return;
    switch (entityType) {
      case "tracker": p.linkedTrackers = p.linkedTrackers.filter(id => id !== entityId); break;
      case "expense": p.linkedExpenses = p.linkedExpenses.filter(id => id !== entityId); break;
      case "task": p.linkedTasks = p.linkedTasks.filter(id => id !== entityId); break;
      case "event": p.linkedEvents = p.linkedEvents.filter(id => id !== entityId); break;
      case "document": p.documents = p.documents.filter(id => id !== entityId); break;
    }
  }

  async propagateDocumentToAncestors(_documentId: string, _profileId: string): Promise<string[]> {
    return []; // stub — propagation handled in Supabase storage
  }

  async propagateEntityToAncestors(_entityType: string, _entityId: string, _profileId: string): Promise<string[]> {
    return []; // stub — propagation handled in Supabase storage
  }

  async getSelfProfile(): Promise<Profile | undefined> {
    return Array.from(this.profiles.values()).find(p => p.type === "self");
  }

  async wouldCreateCycle(_userId: string, profileId: string, newParentId: string | null): Promise<boolean> {
    // MemStorage is dev-only. The walk-up parent-chain check below matches the
    // production SupabaseStorage implementation behavior-for-behavior (both
    // guard against pre-existing cycles via a visited set), so no further
    // work is needed here.
    if (!newParentId) return false;
    if (newParentId === profileId) return true;
    let current: Profile | undefined = this.profiles.get(newParentId);
    const visited = new Set<string>();
    while (current) {
      if (visited.has(current.id)) break; // guard against existing cycles
      visited.add(current.id);
      const parentId = current.parentProfileId;
      if (!parentId) break;
      if (parentId === profileId) return true;
      current = this.profiles.get(parentId);
    }
    return false;
  }

  // ---- Trackers ----
  async getTrackers() { return Array.from(this.trackers.values()).map(t => this.healTrackerName(t)); }
  async getTracker(id: string) { const t = this.trackers.get(id); return t ? this.healTrackerName(t) : t; }
  // Parity with SupabaseStorage: strip a legacy "<Name> - <Owner>" suffix using
  // the tracker's own linked profiles' names (display-only in MemStorage).
  private healTrackerName(t: Tracker): Tracker {
    const ownerNames = (t.linkedProfiles || [])
      .map(id => this.profiles.get(id)?.name)
      .filter(Boolean) as string[];
    if (!ownerNames.length) return t;
    const cleaned = stripTrackerOwnerSuffix(t.name, ownerNames);
    return cleaned === t.name ? t : { ...t, name: cleaned };
  }
  async createTracker(data: InsertTracker): Promise<Tracker> {
    // Parity with SupabaseStorage: the owners the caller names are kept (a
    // shared tracker is one with two owners — see the D250 cascade rule).
    const tracker: Tracker = { id: randomUUID(), ...data, fields: data.fields || [], entries: [], linkedProfiles: this.resolveOwnersAndValidate("tracker", data as any), createdAt: new Date().toISOString() };
    this.trackers.set(tracker.id, tracker);
    this.logActivity("tracker", `Created tracker: ${tracker.name}`);
    return tracker;
  }
  async logEntry(data: InsertTrackerEntry): Promise<TrackerEntry | undefined> {
    const tracker = this.trackers.get(data.trackerId);
    if (!tracker) return undefined;
    // Mirror supabase-storage: provenance metadata moves from values into computed.
    const { _enrichment: enrichmentMeta, ...rawInput } = { ...data.values } as Record<string, any>;
    // Same unit + value gates as SupabaseStorage.logEntry — every write path, one rule.
    const rawValues = normalizeTrackerEntry(tracker as any, rawInput).values;
    const guard = sanitizeTrackerEntryValues(tracker.fields, rawValues, { name: tracker.name, category: tracker.category, unit: (tracker as any).unit });
    if (guard.error) throw new Error(guard.error);
    let values = guard.values;
    // Owner context (body weight / age / sex) for the calorie estimate — the
    // entry's own profile, else the tracker's owner. Never the current user.
    const ownerId = (data as any).profileId || (tracker.linkedProfiles || [])[0];
    const owner: any = ownerId ? this.profiles.get(ownerId) : undefined;
    const ownerCtx = calorieContextForOwner(owner);
    // Parity with SupabaseStorage: a door with no provenance of its own (the
    // Add Entry form) derives pace / speed / steps like the chat does.
    let derivedEnrichment: any = enrichmentMeta;
    if (!enrichmentMeta && (data as any).__skipDedupe !== true) {
      const pf = owner?.fields || {};
      const derived = deriveNewEntry({
        trackerName: tracker.name,
        trackerUnit: (tracker as any).unit,
        values,
        ctx: {
          heightCm: parseHeightToCm(pf.height ?? pf.heightCm ?? pf.height_cm ?? pf.heightInches),
          weightKg: ownerCtx.bodyWeightKg ?? null,
          ageYears: ownerCtx.ageYears ?? null,
          sex: ownerCtx.sex ?? null,
          ownerLabel: ownerCtx.ownerLabel ?? null,
          personal: derivePersonalMetrics((tracker.entries || []).filter((e: any) => !e.profileId || !ownerId || e.profileId === ownerId).slice(-60)),
          category: tracker.category,
          fields: tracker.fields as any,
        },
      });
      if (derived) { values = derived.values; derivedEnrichment = derived.enrichment; }
    }
    // Parity with SupabaseStorage: the details left blank come from the
    // owner's last entry (shared/entry-defaults).
    let entryDefaults: any = null;
    if ((data as any).__skipDedupe !== true) {
      const filled = fillEntryDefaults({ tracker: tracker as any, values, history: (tracker.entries || []) as any, ownerId: ownerId || null });
      values = filled.values;
      entryDefaults = filled.defaults;
    }
    const computed = { ...computeSecondaryData(tracker.name, tracker.category, values, ownerCtx, tracker.fields, derivedEnrichment as any), ...(derivedEnrichment ? { enrichment: derivedEnrichment } : {}), ...(entryDefaults ? { defaults: entryDefaults } : {}) } as any;
    const entry: TrackerEntry = { id: randomUUID(), values, computed, notes: data.notes, mood: data.mood as any, tags: data.tags, timestamp: data.timestamp || new Date().toISOString() };
    tracker.entries.push(entry);
    let desc = `Logged ${tracker.name}: ${JSON.stringify(data.values)}`;
    if (computed.caloriesBurned) desc += ` (~${computed.caloriesBurned} cal burned)`;
    if (computed.pace) desc += ` (${computed.pace} pace)`;
    if (computed.caloriesConsumed) desc += ` (${computed.caloriesConsumed} cal)`;
    if (computed.bloodPressureCategory) desc += ` (${computed.bloodPressureCategory})`;
    if (computed.sleepQuality) desc += ` (${computed.sleepQuality} quality)`;
    this.logActivity("tracker", desc);
    // Read-back verification, mirroring SupabaseStorage.logEntry: return the
    // entry as it is actually stored rather than the object we just built, so
    // a write that did not land can never be reported as a success
    // (production audit 2026-07-29, blocker #2).
    const stored = tracker.entries.find(e => e.id === entry.id);
    if (!stored) {
      throw new Error(
        `Tracker entry write could not be confirmed: entry ${entry.id} is not present on ` +
        `tracker "${tracker.name}" (${data.trackerId}) after logging.`
      );
    }
    // Habit ↔ tracker link: one activity record updates both. Advances any
    // habit linked to this tracker by one completion for the entry's day
    // (best-effort — see server/habit-completion.ts). Skipped when this write
    // IS the mirror of a habit check-in, which would otherwise loop.
    if (!(data as any).__skipHabitSync) {
      await autoCheckinLinkedHabits(this, data.trackerId, { timestamp: stored.timestamp, values: stored.values, entryId: stored.id });
    }
    return stored;
  }
  async getTrackerEntry(entryId: string): Promise<TrackerEntry | undefined> {
    for (const tracker of this.trackers.values()) {
      const found = tracker.entries.find(e => e.id === entryId);
      if (found) return found;
    }
    return undefined;
  }
  async updateTracker(id: string, data: Partial<Tracker>): Promise<Tracker | undefined> {
    const tracker = this.trackers.get(id);
    if (!tracker) return undefined;
    const updated = { ...tracker, ...data };
    this.trackers.set(id, updated);
    this.logActivity("tracker", `Updated tracker: ${updated.name}`);
    return updated;
  }
  async updateTrackerEntry(trackerId: string, entryId: string, patch: { values?: Record<string, any>; valuesToDelete?: string[]; notes?: string; mood?: any; tags?: string[]; timestamp?: string; computed?: Record<string, any> }): Promise<TrackerEntry | undefined> {
    const tracker = this.trackers.get(trackerId);
    if (!tracker) return undefined;
    const idx = tracker.entries.findIndex(e => e.id === entryId);
    if (idx === -1) return undefined;
    const existing = tracker.entries[idx];
    // Parity with SupabaseStorage: a derived figure the user did not touch is
    // derived again from the edited entry (shared/entry-rederive).
    const rederived = (patch as any)?.computed?.nutrition ? null : rederiveEditedEntry({
      trackerName: tracker.name,
      storedValues: existing.values,
      enrichment: (existing.computed as any)?.enrichment,
      patchValues: patch.values,
      valuesToDelete: (patch as any).valuesToDelete,
      ctx: { category: tracker.category, fields: tracker.fields as any },
    });
    const mergedBase = (() => {
      if (rederived) return rederived.values;
      const merged = patch.values ? { ...existing.values, ...patch.values } : { ...existing.values };
      // Parity with SupabaseStorage: `valuesToDelete` names keys to drop.
      for (const k of ((patch as any).valuesToDelete || [])) delete (merged as any)[k];
      return merged;
    })();
    const rescaled = rescaleDefaultsOnEdit({
      storedValues: existing.values || {},
      mergedValues: mergedBase,
      patchValues: patch.values,
      valuesToDelete: (patch as any).valuesToDelete,
      defaults: (existing.computed as any)?.defaults,
    });
    const updated: TrackerEntry = {
      ...existing,
      // Parity with SupabaseStorage: provenance written by the enrichment
      // layers merges into computed and survives the edit.
      computed: { ...(existing.computed || {}), ...(rederived ? { enrichment: rederived.enrichment } : {}), ...(rescaled ? { defaults: rescaled.defaults } : {}), ...(patch.computed || {}) } as any,
      values: rescaled ? rescaled.values : mergedBase,
      notes: patch.notes !== undefined ? patch.notes : existing.notes,
      mood: patch.mood !== undefined ? patch.mood : existing.mood,
      tags: patch.tags !== undefined ? patch.tags : existing.tags,
      timestamp: patch.timestamp || existing.timestamp,
    };
    tracker.entries[idx] = updated;
    this.logActivity("tracker", `Updated entry on tracker: ${tracker.name}`);
    return updated;
  }
  async deleteTrackerEntry(trackerId: string, entryId: string): Promise<boolean> {
    const tracker = this.trackers.get(trackerId);
    if (!tracker) return false;
    const idx = tracker.entries.findIndex(e => e.id === entryId);
    if (idx === -1) return false;
    tracker.entries.splice(idx, 1);
    this.logActivity("tracker", `Deleted entry from tracker: ${tracker.name}`);
    return true;
  }
  async deleteTracker(id: string) {
    const gone = this.trackers.delete(id);
    // Parity with SupabaseStorage: a habit must not keep a dangling link.
    if (gone) for (const h of this.habits.values()) if ((h as any).linkedTrackerId === id) (h as any).linkedTrackerId = undefined;
    return gone;
  }
  async migrateUnlinkedTrackersToSelf(): Promise<number> {
    const self = await this.getSelfProfile();
    if (!self) return 0;
    let count = 0;
    for (const tracker of this.trackers.values()) {
      if (tracker.linkedProfiles.length === 0) {
        tracker.linkedProfiles.push(self.id);
        if (!self.linkedTrackers.includes(tracker.id)) self.linkedTrackers.push(tracker.id);
        count++;
      }
    }
    return count;
  }

  // ---- Tasks ----
  async getTasks() { return Array.from(this.tasks.values()); }
  async getTask(id: string) { return this.tasks.get(id); }
  async createTask(data: InsertTask): Promise<Task> {
    const dupCtl = takeDuplicateControls(data as any); data = dupCtl.data;
    const linkedProfiles = this.resolveOwnersAndValidate("task", data as any);
    if (!dupCtl.allowDuplicate) {
      const twin = this.reuseRecentDuplicate("task", { ...data, linkedProfiles }, Array.from(this.tasks.values()).filter(t => t.status !== "done"), dupCtl);
      if (twin) return twin as Task;
    }
    const task: Task = { id: randomUUID(), ...data, status: "todo", priority: data.priority || "medium", linkedProfiles, tags: data.tags || [], createdAt: new Date().toISOString() };
    this.tasks.set(task.id, task);
    this.logActivity("task", `Created task: ${task.title}`);
    return task;
  }
  async updateTask(id: string, data: Partial<Task>) {
    const t = this.tasks.get(id);
    if (!t) return undefined;
    if (data.status === "done" && t.status !== "done") {
      const check = checkRoutineCompletion(t, getUserToday(DEFAULT_TIMEZONE));
      if (!check.ok) throw new RoutineJustCompletedError(check.message);
    }
    const updated = { ...t, ...data, updatedAt: new Date().toISOString() };
    this.tasks.set(id, updated);
    if (data.status === "done") this.logActivity("task", `Completed: ${taskOccurrenceLabel(t)}`);
    return updated;
  }
  async deleteTask(id: string) { return this.tasks.delete(id); }
  async repairRecurringTasks(todayISO: string) {
    let advanced = 0, ended = 0;
    for (const t of Array.from(this.tasks.values())) {
      const roll = rollForwardRecurringTask(t, todayISO);
      if (!roll) continue;
      if ("ended" in roll) { this.tasks.delete(t.id); ended++; continue; }
      this.tasks.set(t.id, { ...t, dueDate: roll.dueDate, tags: roll.tags, updatedAt: new Date().toISOString() });
      advanced++;
    }
    return { advanced, ended };
  }
  async reopenFinishedRoutines(todayISO: string) {
    let n = 0;
    const live = Array.from(this.tasks.values());
    for (const last of routinesToReopen(live as any[], [], todayISO)) {
      const next = nextRecurringTaskSpawn({ dueDate: last.dueDate, tags: last.tags }, todayISO);
      if (!next) continue;
      const id = randomUUID();
      this.tasks.set(id, { ...last, id, status: "todo", dueDate: next.dueDate, tags: next.tags, completedAt: null, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() } as any);
      n++;
    }
    return n;
  }
  async removeLegacyReminderTasks() {
    let n = 0;
    for (const t of Array.from(this.tasks.values())) {
      if (!isLegacyReminderTask(t)) continue;
      this.tasks.delete(t.id);
      n++;
    }
    return n;
  }

  // ---- Expenses ----
  async getExpenses() { return Array.from(this.expenses.values()); }
  async getExpense(id: string) { return this.expenses.get(id); }
  async createExpense(data: InsertExpense): Promise<Expense> {
    const dupCtl = takeDuplicateControls(data as any); data = dupCtl.data;
    const linkedProfiles = this.resolveOwnersAndValidate("expense", data as any);
    const date = data.date || new Date().toISOString();
    // Identical expenses are legitimate; only the same request twice is a
    // duplicate (owner, 2026-11-27) — see createExpense in supabase-storage.
    const requestKey = dupCtl.requestId || dupCtl.operationId;
    const keyedId = requestKey ? idempotentId("memory", "expense", requestKey) : null;
    if (keyedId && this.expenses.has(keyedId)) return Object.assign(this.expenses.get(keyedId)!, { __replayed: true });
    const expense: Expense = { id: keyedId ?? randomUUID(), ...data, category: canonicalExpenseCategory(data.category), linkedProfiles, tags: data.tags || [], date, createdAt: new Date().toISOString() };
    this.expenses.set(expense.id, expense);
    this.logActivity("expense", `${data.description} - $${data.amount}${data.vendor ? ` at ${data.vendor}` : ""}`);
    return expense;
  }
  async updateExpense(id: string, data: Partial<Expense>): Promise<Expense | undefined> {
    const expense = this.expenses.get(id);
    if (!expense) return undefined;
    const updated = { ...expense, ...data, ...(data.category !== undefined ? { category: canonicalExpenseCategory(data.category) } : {}) };
    this.expenses.set(id, updated);
    this.logActivity("expense", `Updated expense: ${updated.description}`);
    return updated;
  }
  async deleteExpense(id: string): Promise<boolean> { return this.expenses.delete(id); }

  // ---- Events ----
  async getEvents() { return Array.from(this.events.values()); }
  async getEvent(id: string) { return this.events.get(id); }
  async createEvent(data: InsertEvent): Promise<CalendarEvent> {
    assertEventSpan(data as any);
    const dupCtl = takeDuplicateControls(data as any); data = dupCtl.data;
    const eventOwners = this.resolveOwnersAndValidate("event", data as any);
    if (!dupCtl.allowDuplicate) {
      const twin = this.reuseRecentDuplicate("event", { ...data, linkedProfiles: eventOwners }, Array.from(this.events.values()), dupCtl);
      if (twin) return twin as CalendarEvent;
    }
    const event: CalendarEvent = {
      id: randomUUID(),
      title: data.title,
      date: data.date,
      time: data.time,
      endTime: data.endTime,
      endDate: data.endDate,
      allDay: data.allDay ?? false,
      description: data.description,
      location: data.location,
      category: data.category || "personal",
      color: data.color,
      recurrence: data.recurrence || "none",
      recurrenceEnd: data.recurrenceEnd,
      linkedProfiles: eventOwners,
      linkedDocuments: data.linkedDocuments || [],
      tags: data.tags || [],
      source: data.source || "manual",
      createdAt: new Date().toISOString(),
    };
    this.events.set(event.id, event);
    // Link to profiles
    for (const pId of event.linkedProfiles) {
      const p = this.profiles.get(pId);
      if (p && !p.linkedEvents.includes(event.id)) p.linkedEvents.push(event.id);
    }
    this.logActivity("event", `Created event: ${event.title} on ${event.date}${event.recurrence !== "none" ? ` (${event.recurrence})` : ""}`);
    return event;
  }
  async updateEvent(id: string, data: Partial<CalendarEvent>): Promise<CalendarEvent | undefined> {
    const event = this.events.get(id);
    if (!event) return undefined;
    const updated = { ...event, ...carryEventSpan(event as any, data as any) };
    assertEventSpan(updated as any);
    this.events.set(id, updated);
    this.logActivity("event", `Updated event: ${updated.title}`);
    return updated;
  }
  async deleteEvent(id: string): Promise<boolean> { return this.events.delete(id); }

  // ---- Unified Calendar Timeline ----
  async getCalendarTimeline(startDate: string, endDate: string, _profileIds?: string[]): Promise<CalendarTimelineItem[]> {
    const items: CalendarTimelineItem[] = [];

    // 1. Calendar events (expand recurrence). Recurring Dates per-occurrence
    // state (rd:done/rd:skip/rd:paused/rd:archived tags — see
    // shared/recurring-dates) applies here exactly like the Supabase timeline.
    const rdTodayISO = new Date().toLocaleDateString("en-CA");
    // Legacy standalone events an older extraction wrote beside a document's
    // own date are SHADOWS of it — the same suppression SupabaseStorage
    // applies. Without it this storage renders one real date twice, and a test
    // here would pass while production showed a duplicate (or the reverse).
    const rulesForShadowing = rulesFromAll({
      profiles: Array.from(this.profiles.values()),
      documents: Array.from(this.documents.values()),
    });
    const shadowEventIds = new Set(
      seriesFromEvents(Array.from(this.events.values()) as any[], {
        // Birthdays and anniversaries too, not just document copies: a typed-in
        // "Jane's Birthday" event is a shadow of the profile field the rule is
        // derived from, and without these two sets this storage rendered both.
        knownBirthdayProfiles: new Set(
          rulesForShadowing.filter(r => r.ruleType === "birthday").map(r => r.profileId!).filter(Boolean),
        ),
        knownAnniversaryProfiles: new Set(
          rulesForShadowing.filter(r => r.ruleType === "anniversary").map(r => r.profileId!).filter(Boolean),
        ),
        ruledDocumentDates: new Set(
          rulesForShadowing.filter(r => r.sourceEntityType === "document")
            .map(r => `${r.sourceEntityId}@${r.date}`),
        ),
        ruledProfileDates: new Set(
          rulesForShadowing.filter(r => r.sourceEntityType === "profile")
            .map(r => `${r.sourceEntityId}@${r.date}`),
        ),
      }).filter(x => x.shadow).map(x => x.source.id),
    );
    for (const ev of this.events.values()) {
      if (shadowEventIds.has(ev.id)) continue;
      const color = ev.color || EVENT_CATEGORY_COLORS[ev.category] || "#4F98A3";
      const rdMeta = parseRecurringMeta(ev.tags);
      if (rdMeta.archived) continue;
      const rdShow = (dateISO: string) =>
        !rdMeta.skippedDates.includes(dateISO) && !(rdMeta.paused && dateISO >= rdTodayISO && !rdMeta.completedDates.includes(dateISO));
      // Add base event
      const baseDate = ev.date.slice(0, 10);
      if (baseDate >= startDate && baseDate <= endDate && rdShow(baseDate)) {
        items.push({
          id: `event-${ev.id}-${baseDate}`,
          type: "event",
          sourceType: "event",
          title: ev.title,
          date: baseDate,
          time: ev.time,
          endTime: ev.endTime,
          allDay: ev.allDay,
          color,
          category: ev.category,
          description: ev.description,
          location: ev.location,
          linkedProfiles: ev.linkedProfiles,
          sourceId: ev.id,
          completed: rdMeta.completedDates.includes(baseDate),
          meta: { recurrence: ev.recurrence, tags: ev.tags, source: ev.source },
        });
      }
      // Expand recurring
      if (ev.recurrence !== "none") {
        const base = parseLocalDate(ev.date);
        for (let i = 1; i <= 90; i++) {
          const next = new Date(base);
          switch (ev.recurrence) {
            case "daily":    next.setDate(next.getDate() + i); break;
            case "weekly":   next.setDate(next.getDate() + i * 7); break;
            case "biweekly": next.setDate(next.getDate() + i * 14); break;
            // Clamped + base-anchored — see shared/date-math.
            case "monthly":  next.setTime(addMonthsClamped(base, i).getTime()); break;
            case "yearly":   next.setTime(addYearsClamped(base, i).getTime()); break;
          }
          const nextStr = next.toLocaleDateString('en-CA');
          if (nextStr > endDate) break;
          if (ev.recurrenceEnd && nextStr > ev.recurrenceEnd) break;
          if (nextStr >= startDate && rdShow(nextStr)) {
            items.push({
              id: `event-${ev.id}-${nextStr}`,
              type: "event",
              sourceType: "event",
              title: ev.title,
              date: nextStr,
              time: ev.time,
              endTime: ev.endTime,
              allDay: ev.allDay,
              color,
              category: ev.category,
              description: ev.description,
              location: ev.location,
              linkedProfiles: ev.linkedProfiles,
              sourceId: ev.id,
              completed: rdMeta.completedDates.includes(nextStr),
              meta: { recurrence: ev.recurrence, tags: ev.tags, source: ev.source },
            });
          }
        }
      }
    }

    // 2. Tasks with due dates. A task carries its own clock time, and a
    // repeating task is projected across the window (shared/task-occurrences)
    // rather than appearing once on its stored due date — same rule as the
    // Supabase timeline, so the two can't disagree about a recurring chore.
    for (const task of this.tasks.values()) {
      if (!task.dueDate) continue;
      const isSeries = taskRepeats(task as any);
      for (const d of taskOccurrenceDates(task as any, startDate, endDate, { todayISO: rdTodayISO })) {
        items.push({
          id: isSeries ? `task-${task.id}-${d}` : `task-${task.id}`,
          type: "task",
          sourceType: "task",
          title: task.title,
          date: d,
          time: task.dueTime || undefined,
          allDay: !task.dueTime,
          color: task.priority === "high" ? "#A13544" : task.priority === "medium" ? "#BB653B" : "#797876",
          category: "task",
          description: task.description,
          completed: task.status === "done" && d === String(task.dueDate || "").slice(0, 10),
          linkedProfiles: task.linkedProfiles,
          sourceId: task.id,
          meta: { priority: task.priority, status: task.status, tags: task.tags, recurring: isSeries },
        });
      }
    }

    // 3. Obligations by nextDueDate
    for (const ob of this.obligations.values()) {
      const d = ob.nextDueDate.slice(0, 10);
      if (d >= startDate && d <= endDate) {
        items.push({
          id: `obligation-${ob.id}`,
          type: "obligation",
          sourceType: "bill",
          title: `${ob.name} — $${ob.amount}`,
          date: d,
          allDay: true,
          color: "#BB653B",
          category: ob.category,
          description: ob.autopay ? "Autopay enabled" : undefined,
          linkedProfiles: ob.linkedProfiles,
          sourceId: ob.id,
          meta: { amount: ob.amount, frequency: ob.frequency, autopay: ob.autopay },
        });
      }
    }

    // 4. Habits — show on each applicable day in the range (daily, weekly, custom)
    for (const habit of this.habits.values()) {
      const start = parseLocalDate(startDate);
      const end = parseLocalDate(endDate);
      for (let d = new Date(start); d <= end; d.setDate(d.getDate() + 1)) {
        const dateStr = d.toLocaleDateString('en-CA');
        // The frequency→day rule now lives in shared/habit-schedule so the
        // dashboard applies the same one. It used to exist ONLY here, and
        // SupabaseStorage's timeline excludes habits — so in production nothing
        // applied it and every surface treated every habit as due every day.
        if (isHabitDueOn(habit, dateStr)) {
          const checkedToday = habitCheckinCount(habit, dateStr);
          const target = habit.targetPerDay || 1;
          const isDone = checkedToday >= target;
          items.push({
            id: `habit-${habit.id}-${dateStr}`,
            type: "habit",
            sourceType: "habit",
            title: habit.name + (target > 1 ? ` (${checkedToday}/${target})` : ""),
            date: dateStr,
            allDay: true,
            color: isDone ? "#10B981" : (habit.color || "#8B5CF6"),
            completed: isDone,
            linkedProfiles: habit.linkedProfiles || [],
            sourceId: habit.id,
            meta: { streak: habit.currentStreak, icon: habit.icon, frequency: habit.frequency },
          });
        }
      }
    }

    // 5. Profile- and document-carried dates, from the ONE Date Rule engine
    // (shared/date-rules) — the same call SupabaseStorage.getCalendarTimeline
    // makes. This storage had NO derivation at all, so a birthday or a licence
    // expiration existed on the profile and on no calendar; parity between the
    // two storages is the only way a test here means anything in production.
    {
      // Recurring income, same as the Supabase timeline — a paycheck belongs on
      // the Calendar tab and not only on the Recurring screen.
      for (const ser of seriesFromIncomes(Array.from(this.incomes.values()))) {
        for (const occ of generateSeriesOccurrences(ser, {
          todayISO: rdTodayISO,
          horizonDays: Math.max(366, daysBetweenISO(rdTodayISO, endDate) + 1),
          lookbackDays: Math.max(0, daysBetweenISO(startDate, rdTodayISO) + 1),
          cap: 400,
        })) {
          if (occ.date < startDate || occ.date > endDate) continue;
          items.push({
            id: `${ser.id}-${occ.date}`, type: "event", sourceType: "income", title: ser.title, date: occ.date,
            allDay: true, color: "#4FA37A", category: "finance",
            linkedProfiles: ser.source.ownerIds || [], sourceId: ser.source.id,
            meta: { kind: "income", amount: occ.amount, recurrence: ser.recurrence, href: ser.source.href },
          } as any);
        }
      }

      const ruleSeries = seriesFromDateRules(rulesFromAll({
        profiles: Array.from(this.profiles.values()),
        documents: Array.from(this.documents.values()),
      }));
      for (const ser of ruleSeries) {
        for (const occ of generateSeriesOccurrences(ser, {
          // The window the CALLER asked for, not "from today forward".
          // Generating from `todayISO` with no lookback meant any date before
          // today produced nothing: a lease that ended in January, a licence
          // that expired last year, and every birthday earlier in the current
          // year simply left the grid, where the per-type pass this replaced
          // rendered anything inside the requested range.
          todayISO: rdTodayISO,
          horizonDays: Math.max(366 * 12, daysBetweenISO(rdTodayISO, endDate) + 1),
          lookbackDays: Math.max(0, daysBetweenISO(startDate, rdTodayISO) + 1),
          cap: 400,
        })) {
          if (occ.date < startDate || occ.date > endDate) continue;
          items.push({
            id: `${ser.id}-${occ.date}`,
            type: "event",
            sourceType: ser.kind, // Rule 37
            title: ser.title,
            date: occ.date,
            allDay: true,
            color: ser.kind === "birthday" ? "#A78BFA" : ser.kind === "anniversary" ? "#F472B6" : "#E0803C",
            category: ser.kind === "birthday" || ser.kind === "anniversary" ? "family" : "other",
            linkedProfiles: ser.source.ownerIds?.length
              ? ser.source.ownerIds
              : (ser.source.profileId ? [ser.source.profileId] : []),
            sourceId: ser.source.id,
            meta: {
              recurrence: ser.recurrence, source: ser.source.system,
              kind: ser.kind, href: ser.source.href, ruleId: ser.id.replace(/^rule:/, ""),
            },
          } as any);
        }
      }
    }

    // Sort by date then time
    items.sort((a, b) => {
      const cmp = a.date.localeCompare(b.date);
      if (cmp !== 0) return cmp;
      if (a.allDay && !b.allDay) return -1;
      if (!a.allDay && b.allDay) return 1;
      return (a.time || "").localeCompare(b.time || "");
    });

    return items;
  }

  // ---- Documents ----
  async getDocuments() { return Array.from(this.documents.values()); }
  async getDocumentsPage(opts?: { profileIds?: string[]; limit?: number; offset?: number }): Promise<{ rows: Document[]; total: number }> {
    // Parity with SupabaseStorage.getDocumentsPage: metadata-only (no fileData),
    // created_at desc, non-orphan profile containment, exact total, then range.
    let all = Array.from(this.documents.values());
    const ids = (opts?.profileIds || []).filter(Boolean);
    if (ids.length > 0) {
      // Pure containment (NON-orphan half) via the canonical rule. Passing an
      // empty allProfiles means no self is in selection, so orphan docs are
      // excluded — exactly mirroring the DB pushdown (callers only pass
      // profileIds for a self-free selection; orphan inclusion is on getDocuments).
      all = all.filter((d: any) => passesProfileFilter(d.linkedProfiles, { selectedIds: ids, allProfiles: [] }));
    }
    all = all.slice().sort((a: any, b: any) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")));
    const total = all.length;
    const offset = Math.max(opts?.offset ?? 0, 0);
    const windowed = opts?.limit != null ? all.slice(offset, offset + Math.max(opts.limit, 1)) : all.slice(offset);
    const rows = windowed.map((d: any) => (d && d.fileData ? { ...d, fileData: "" } : d));
    return { rows, total };
  }
  async getDocument(id: string) { return this.documents.get(id); }
  async getDocumentMeta(id: string) {
    const doc = this.documents.get(id) as any;
    if (!doc) return undefined;
    const { fileData, ...meta } = doc;
    return { ...meta, hasFile: !!fileData && String(fileData).length > 0 };
  }
  async getDocumentFile(id: string) {
    const doc = this.documents.get(id) as any;
    if (!doc || !doc.fileData) return undefined;
    const buffer = Buffer.from(String(doc.fileData), "base64");
    return {
      buffer,
      mimeType: doc.mimeType || "application/octet-stream",
      name: doc.name || "document",
      version: `${doc.updatedAt || doc.createdAt || ""}-${buffer.length}`,
      userId: doc.userId,
    };
  }
  async getDocumentDelivery(id: string, _opts?: { preview?: boolean }) {
    // In-memory backend has no CDN to redirect to (and no image pipeline) —
    // always serve the original buffer.
    const file = await this.getDocumentFile(id);
    return file ? { mode: "buffer" as const, ...file } : undefined;
  }
  async createDocument(data: any): Promise<Document> {
    const document: Document = {
      id: randomUUID(),
      name: data.name,
      type: data.type || "other",
      mimeType: data.mimeType || "image/jpeg",
      fileData: data.fileData || "",
      extractedData: data.extractedData && typeof data.extractedData === "object"
        ? normalizeEntityDateFields(data.extractedData as Record<string, any>, { contextKey: `${data.type ?? ""} ${data.name ?? ""}` }).fields
        : {},
      linkedProfiles: this.resolveOwnersAndValidate("document", data as any),
      tags: data.tags || [],
      createdAt: new Date().toISOString(),
    };
    this.documents.set(document.id, document);
    // Link to profiles
    for (const pid of document.linkedProfiles) {
      const profile = this.profiles.get(pid);
      if (profile && !profile.documents.includes(document.id)) {
        profile.documents.push(document.id);
      }
    }
    this.logActivity("document", `Stored document: ${document.name}`);
    return document;
  }
  async updateDocument(id: string, data: Partial<Document>): Promise<Document | undefined> {
    const doc = this.documents.get(id);
    if (!doc) return undefined;
    // Same guard as SupabaseStorage: a date reaches the row in one form
    // because the storage layer will not take another. See shared/date-rules.
    if (data.extractedData && typeof data.extractedData === "object") {
      data = { ...data, extractedData: normalizeEntityDateFields(data.extractedData as Record<string, any>, { contextKey: `${data.type ?? doc.type ?? ""} ${data.name ?? doc.name ?? ""}` }).fields };
    }
    // If linkedProfiles is being updated, sync profile.documents arrays
    if (data.linkedProfiles) {
      // Remove from profiles no longer linked
      for (const pid of doc.linkedProfiles) {
        if (!data.linkedProfiles.includes(pid)) {
          const profile = this.profiles.get(pid);
          if (profile) profile.documents = profile.documents.filter(did => did !== id);
        }
      }
      // Add to newly linked profiles
      for (const pid of data.linkedProfiles) {
        if (!doc.linkedProfiles.includes(pid)) {
          const profile = this.profiles.get(pid);
          if (profile && !profile.documents.includes(id)) profile.documents.push(id);
        }
      }
    }
    const updated = { ...doc, ...data };
    this.documents.set(id, updated);
    this.logActivity("document", `Updated document: ${updated.name}`);
    return updated;
  }
  async deleteDocument(id: string): Promise<boolean> {
    const doc = this.documents.get(id);
    if (!doc) return false;
    // Remove from linked profiles
    for (const pid of doc.linkedProfiles) {
      const profile = this.profiles.get(pid);
      if (profile) profile.documents = profile.documents.filter(did => did !== id);
    }
    this.logActivity("document", `Deleted document: ${doc.name}`);
    return this.documents.delete(id);
  }
  async getDocumentsForProfile(profileId: string): Promise<Document[]> {
    return Array.from(this.documents.values()).filter(d => d.linkedProfiles.includes(profileId));
  }

  // ---- Habits ----
  async getHabits() {
    // Refresh streaks on read — the stored value is a snapshot from the last
    // check-in write and goes stale as days pass (see supabase rowToHabit).
    const list = Array.from(this.habits.values());
    for (const h of list) {
      const { current, longest } = calculateStreak(h.checkins || [], h.targetPerDay || 1);
      h.currentStreak = current;
      h.longestStreak = Math.max(longest, h.longestStreak || 0);
    }
    return list;
  }
  async getHabit(id: string) { return this.habits.get(id); }
  async createHabit(data: InsertHabit): Promise<Habit> {
    const habit: Habit = { id: randomUUID(), ...data, linkedProfiles: this.resolveOwnersAndValidate("habit", data as any), frequency: data.frequency || "daily", targetPerDay: data.targetPerDay || 1, startDate: data.startDate ?? undefined, endDate: data.endDate ?? undefined, timeOfDay: data.timeOfDay ?? undefined, scheduledTime: data.scheduledTime ?? undefined, currentStreak: 0, longestStreak: 0, checkins: [], createdAt: new Date().toISOString() };
    this.habits.set(habit.id, habit);
    this.logActivity("habit", `Created habit: ${habit.name}`);
    return habit;
  }
  async checkinHabit(habitId: string, date?: string, value?: number, notes?: string): Promise<HabitCheckin | undefined> {
    const habit = this.habits.get(habitId);
    if (!habit) return undefined;
    const checkinDate = date || getUserToday();
    // Allow multiple check-ins per day up to targetPerDay (matches Supabase implementation)
    const todayCheckins = habit.checkins.filter(c => c.date === checkinDate);
    const maxPerDay = habit.targetPerDay || 1;
    if (todayCheckins.length >= maxPerDay) {
      return todayCheckins[todayCheckins.length - 1];
    }
    const checkin: HabitCheckin = { id: randomUUID(), date: checkinDate, value, notes, timestamp: new Date().toISOString() };
    habit.checkins.push(checkin);
    // Recalculate streaks (with targetPerDay support)
    const { current, longest } = calculateStreak(habit.checkins, habit.targetPerDay || 1);
    habit.currentStreak = current;
    habit.longestStreak = Math.max(longest, habit.longestStreak);
    this.logActivity("habit", `Checked in: ${habit.name}${value ? ` (${value})` : ""}`);
    return checkin;
  }
  /**
   * Remove ONE completion. Each check-in is its own row, so undoing one leaves
   * the day's other completions exactly where they were — the property the
   * whole per-occurrence model rests on.
   */
  async deleteHabitCheckin(habitId: string, checkinId: string): Promise<boolean> {
    const habit = this.habits.get(habitId);
    if (!habit) return false;
    const before = habit.checkins.length;
    habit.checkins = habit.checkins.filter((c) => c.id !== checkinId);
    if (habit.checkins.length === before) return false;
    const { current, longest } = calculateStreak(habit.checkins, habit.targetPerDay || 1);
    habit.currentStreak = current;
    habit.longestStreak = Math.max(longest, habit.longestStreak);
    return true;
  }
  async updateHabit(id: string, data: Partial<Habit>): Promise<Habit | undefined> {
    const habit = this.habits.get(id);
    if (!habit) return undefined;
    const updated = { ...habit, ...data };
    this.habits.set(id, updated);
    return updated;
  }
  async deleteHabit(id: string) {
    // Parity with SupabaseStorage (D228): the habit's own mirror entries on
    // its linked tracker go with it; shared entries are unpaired.
    const habit = this.habits.get(id);
    const trackerId = (habit as any)?.linkedTrackerId as string | undefined;
    const tracker = trackerId ? this.trackers.get(trackerId) : undefined;
    if (tracker) {
      const keep: any[] = [];
      for (const e of (tracker.entries || []) as any[]) {
        const ids = mirrorHabitIds(e.values);
        if (!ids.includes(id)) { keep.push(e); continue; }
        const others = ids.filter((x) => x !== id);
        if (others.length === 0) continue;
        const values: Record<string, any> = { ...(e.values || {}) };
        delete values[HABIT_MIRROR_IDS_KEY]; values[HABIT_MIRROR_KEY] = others[0];
        if (others.length > 1) values[HABIT_MIRROR_IDS_KEY] = others;
        keep.push({ ...e, values });
      }
      (tracker as any).entries = keep;
    }
    return this.habits.delete(id);
  }

  // ---- Obligations ----
  async getObligations() { return Array.from(this.obligations.values()); }
  async getObligation(id: string) { return this.obligations.get(id); }
  async createObligation(data: InsertObligation): Promise<Obligation> {
    const d: any = data;
    const obligation: Obligation = {
      id: randomUUID(),
      name: d.name, amount: d.amount, nextDueDate: d.nextDueDate,
      notes: d.notes,
      category: canonicalObligationCategory(d.category),
      frequency: (() => { const f = canonicalIncomeFrequency(d.frequency); return f && (["weekly", "biweekly", "monthly", "quarterly", "yearly", "once"] as string[]).includes(f) ? f : (d.frequency || "monthly"); })(),
      autopay: d.autopay ?? false,
      status: "active",
      kind: d.kind || "bill",
      leadTimeDays: d.leadTimeDays ?? 3,
      autoLogExpense: d.autoLogExpense ?? false,
      currency: d.currency || "USD",
      linkedProfiles: this.resolveOwnersAndValidate("obligation", d),
      linkedAssetId: d.linkedAssetId || undefined,
      linkedLiabilityId: d.linkedLiabilityId || undefined,
      linkedDocumentId: d.linkedDocumentId || undefined,
      recurrenceEnd: d.recurrenceEnd || undefined,
      icon: d.icon || undefined,
      payments: [],
      createdAt: new Date().toISOString(),
    };
    this.obligations.set(obligation.id, obligation);
    this.logActivity("obligation", `Created obligation: ${obligation.name} ($${obligation.amount}/${obligation.frequency})`);
    return obligation;
  }
  async updateObligation(id: string, data: Partial<Obligation>): Promise<Obligation | undefined> {
    const ob = this.obligations.get(id);
    if (!ob) return undefined;
    const updated = { ...ob, ...data };
    this.obligations.set(id, updated);
    this.logActivity("obligation", `Updated obligation: ${updated.name}`);
    return updated;
  }
  async deleteObligation(id: string) { return this.obligations.delete(id); }

  // ---- Recurring-liability occurrence state (parity surface) ----
  // Same stored shape as SupabaseStorage (profile.fields.occurrences) so the
  // canonical pay/unpay operation behaves identically against both backends.
  private _memPatchOccurrence(id: string, date: string, patch: Record<string, any>): any {
    const p: any = this.profiles.get(id);
    if (!p || (p.type !== "liability" && p.type !== "loan")) return null;
    const f: any = p.fields || {};
    const occDate = String(date).slice(0, 10);
    const occ: Record<string, any> = (f.occurrences && typeof f.occurrences === "object") ? { ...f.occurrences } : {};
    const merged = { ...(occ[occDate] || {}), ...patch };
    for (const k of Object.keys(merged)) if (merged[k] === null) delete merged[k];
    occ[occDate] = merged;
    p.fields = { ...f, occurrences: occ };
    this.profiles.set(id, p);
    return this.getLiabilitySchedule(id);
  }
  async getLiabilitySchedule(id: string, _months = 12): Promise<any | null> {
    const p: any = this.profiles.get(id);
    if (!p || (p.type !== "liability" && p.type !== "loan")) return null;
    // Minimal parity shape: the occurrence window. The Supabase view adds
    // payment history and settings this in-memory backend has no rows for.
    const today = getUserToday(DEFAULT_TIMEZONE);
    return {
      id: p.id, name: p.name,
      occurrences: generateSchedule({ id: p.id, fields: p.fields || {} }, [], { todayISO: today }),
      payments: [],
    };
  }
  async updateOccurrenceOverride(id: string, date: string, patch: Record<string, any>): Promise<any> {
    return this._memPatchOccurrence(id, date, patch);
  }
  async skipOccurrence(id: string, date: string): Promise<any> {
    return this._memPatchOccurrence(id, date, { status: "skipped", paymentId: null });
  }
  async rescheduleOccurrence(id: string, date: string, newDate: string): Promise<any> {
    return this._memPatchOccurrence(id, date, { movedTo: String(newDate).slice(0, 10) });
  }
  async setOccurrenceFields(id: string, date: string, patch: { amount?: number; notes?: string }): Promise<any> {
    const clean: Record<string, any> = {};
    if (patch.amount != null) clean.amount = Number(patch.amount);
    if (patch.notes !== undefined) clean.notes = patch.notes || null;
    return this._memPatchOccurrence(id, date, clean);
  }
  async setOccurrenceEstimate(id: string, date: string, amount: number | null): Promise<any> {
    return this._memPatchOccurrence(id, date, { estimatedAmount: amount ?? null });
  }
  async setOccurrenceActual(id: string, date: string, amount: number | null): Promise<any> {
    return this._memPatchOccurrence(id, date, {
      actualAmount: amount ?? null,
      postedAt: amount != null ? new Date().toISOString() : null,
    });
  }
  async addOccurrenceCharge(id: string, date: string, charge: { amount: number; kind?: string; label?: string; date?: string; notes?: string; source?: any }): Promise<any> {
    const p: any = this.profiles.get(id);
    if (!p || (p.type !== "liability" && p.type !== "loan")) return null;
    const occDate = String(date).slice(0, 10);
    const existing = ((p.fields || {}).occurrences || {})[occDate] || null;
    const next = addCharge(existing, charge as any);
    return this._memPatchOccurrence(id, occDate, { charges: next.charges });
  }
  async removeOccurrenceCharge(id: string, date: string, chargeId: string): Promise<any> {
    const p: any = this.profiles.get(id);
    if (!p || (p.type !== "liability" && p.type !== "loan")) return null;
    const occDate = String(date).slice(0, 10);
    const existing = ((p.fields || {}).occurrences || {})[occDate] || null;
    const next = removeCharge(existing, chargeId);
    return this._memPatchOccurrence(id, occDate, { charges: next.charges });
  }
  async pauseLiability(id: string, until?: string): Promise<any> {
    const p: any = this.profiles.get(id);
    if (!p) return null;
    p.fields = { ...(p.fields || {}), paused: true, pausedUntil: until ? String(until).slice(0, 10) : undefined, status: "paused" };
    this.profiles.set(id, p);
    return this.getLiabilitySchedule(id);
  }
  async resumeLiability(id: string): Promise<any> {
    const p: any = this.profiles.get(id);
    if (!p) return null;
    p.fields = { ...(p.fields || {}), paused: false, pausedUntil: undefined, status: "upcoming" };
    this.profiles.set(id, p);
    return this.getLiabilitySchedule(id);
  }
  async mutateProfileFields(id: string, fn: (fresh: Profile) => Partial<Profile> | null): Promise<Profile | undefined> {
    const fresh = await this.getProfile(id);
    if (!fresh) return undefined;
    const patch = fn(fresh);
    return patch ? this.updateProfile(id, patch) : fresh;
  }

  async adjustAccountBalance(id: string, input: {
    newBalance?: number | null; delta?: number | null; date?: string | null;
    reason?: string | null; source?: any; linkedRecordId?: string | null;
  }): Promise<any | undefined> {
    const p: any = this.profiles.get(id);
    if (!p || !isAccountProfile(p)) return undefined;
    const today = getUserToday(DEFAULT_TIMEZONE);
    const { fields } = applyBalanceAdjustment(p, input, today);
    p.fields = { ...(p.fields || {}), ...fields };
    this.profiles.set(id, p);
    return p;
  }

  // ---- Artifacts ----
  async getArtifacts() { return Array.from(this.artifacts.values()); }
  async getArtifact(id: string) { return this.artifacts.get(id); }
  async createArtifact(data: InsertArtifact): Promise<Artifact> {
    const now = new Date().toISOString();
    const items: ChecklistItem[] = (data.items || []).map((item, i) => ({
      id: randomUUID(), text: item.text, checked: item.checked ?? false, order: i,
    }));
    const artifact: Artifact = {
      id: randomUUID(), ...data, items,
      tags: data.tags || [], linkedProfiles: this.resolveOwnersAndValidate("artifact", data as any),
      pinned: data.pinned ?? false,
      language: (data as any).language,
      dataBindings: (data as any).dataBindings,
      chartData: (data as any).chartData,
      createdAt: now, updatedAt: now,
    };
    this.artifacts.set(artifact.id, artifact);
    this.logActivity("artifact", `Created ${artifact.type}: ${artifact.title}`);
    return artifact;
  }
  async updateArtifact(id: string, data: Partial<Artifact>) {
    const a = this.artifacts.get(id);
    if (!a) return undefined;
    const updated = { ...a, ...data, updatedAt: new Date().toISOString() };
    this.artifacts.set(id, updated);
    return updated;
  }
  async toggleChecklistItem(artifactId: string, itemId: string) {
    const a = this.artifacts.get(artifactId);
    if (!a) return undefined;
    const item = a.items.find(i => i.id === itemId);
    if (item) item.checked = !item.checked;
    a.updatedAt = new Date().toISOString();
    return a;
  }
  async deleteArtifact(id: string) { return this.artifacts.delete(id); }

  // ---- Journal ----
  async getJournalEntries() { return Array.from(this.journal.values()).sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()); }
  async createJournalEntry(data: InsertJournalEntry): Promise<JournalEntry> {
    const entry: JournalEntry = {
      id: randomUUID(), date: data.date || getUserToday(),
      mood: data.mood, content: data.content || "", tags: data.tags || [],
      energy: data.energy, gratitude: data.gratitude, highlights: data.highlights,
      linkedProfiles: this.resolveOwnersAndValidate("journal", data as any),
      createdAt: new Date().toISOString(),
    };
    this.journal.set(entry.id, entry);
    this.logActivity("journal", `Journal entry — mood: ${entry.mood}`);
    return entry;
  }
  async updateJournalEntry(id: string, data: Partial<JournalEntry>): Promise<JournalEntry | undefined> {
    const entry = this.journal.get(id);
    if (!entry) return undefined;
    const updated = { ...entry, ...data };
    this.journal.set(id, updated);
    this.logActivity("journal", `Updated journal entry — mood: ${updated.mood}`);
    return updated;
  }
  async deleteJournalEntry(id: string) { return this.journal.delete(id); }

  // ---- Memory ----
  async getMemories() { return Array.from(this.memories.values()); }
  async saveMemory(data: InsertMemory): Promise<MemoryItem> {
    // Check if key exists — update
    const existing = Array.from(this.memories.values()).find(m => m.key === data.key);
    if (existing) {
      existing.value = data.value;
      existing.category = data.category || existing.category;
      existing.updatedAt = new Date().toISOString();
      return existing;
    }
    const memory: MemoryItem = { id: randomUUID(), ...data, category: data.category || "general", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
    this.memories.set(memory.id, memory);
    return memory;
  }
  async recallMemory(query: string): Promise<MemoryItem[]> {
    const q = query.toLowerCase();
    return Array.from(this.memories.values()).filter(m =>
      m.key.toLowerCase().includes(q) || m.value.toLowerCase().includes(q) || m.category.toLowerCase().includes(q)
    );
  }
  async deleteMemory(id: string) { return this.memories.delete(id); }
  async updateMemory(id: string, data: Partial<MemoryItem>): Promise<MemoryItem | undefined> {
    const memory = this.memories.get(id);
    if (!memory) return undefined;
    const updated = { ...memory, ...data, updatedAt: new Date().toISOString() };
    this.memories.set(id, updated);
    return updated;
  }

  // ---- Goals ----
  async getGoals(): Promise<Goal[]> { return Array.from(this.goals.values()); }
  async getGoal(id: string): Promise<Goal | undefined> { return this.goals.get(id); }
  async createGoal(data: InsertGoal): Promise<Goal> {
    const now = new Date().toISOString();
    const goal: Goal = {
      id: randomUUID(), ...data, current: 0, status: "active",
      milestones: (data.milestones || []).map(m => ({ ...m, reached: false })),
      linkedProfiles: this.resolveOwnersAndValidate("goal", data as any),
      createdAt: now, updatedAt: now,
    };
    this.goals.set(goal.id, goal);
    return goal;
  }
  async updateGoal(id: string, data: Partial<Goal>): Promise<Goal | undefined> {
    const goal = this.goals.get(id);
    if (!goal) return undefined;
    const updated = { ...goal, ...data, updatedAt: new Date().toISOString() };
    this.goals.set(id, updated);
    return updated;
  }
  async deleteGoal(id: string): Promise<boolean> { return this.goals.delete(id); }
  async restoreGoal(_id: string): Promise<boolean> { return false; }

  // ---- Domains ----
  async getDomains() { return Array.from(this.domains.values()); }
  async createDomain(data: InsertDomain): Promise<Domain> {
    const domain: Domain = { id: randomUUID(), ...data, slug: data.name.toLowerCase().replace(/\s+/g, "-"), fields: data.fields || [], createdAt: new Date().toISOString() };
    this.domains.set(domain.id, domain);
    this.logActivity("domain", `Created domain: ${domain.name}`);
    return domain;
  }
  async updateDomain(id: string, data: Partial<Domain>): Promise<Domain | undefined> {
    const domain = this.domains.get(id);
    if (!domain) return undefined;
    const updated = { ...domain, ...data };
    this.domains.set(id, updated);
    return updated;
  }
  async deleteDomain(id: string): Promise<boolean> {
    // Delete domain entries first
    for (const [entryId, entry] of this.domainEntries) {
      if (entry.domainId === id) this.domainEntries.delete(entryId);
    }
    return this.domains.delete(id);
  }
  async getDomainEntries(domainId: string): Promise<DomainEntry[]> {
    return Array.from(this.domainEntries.values()).filter(e => e.domainId === domainId);
  }
  async addDomainEntry(domainId: string, values: Record<string, any>, tags?: string[], notes?: string): Promise<DomainEntry | undefined> {
    const domain = this.domains.get(domainId);
    if (!domain) return undefined;
    const entry: DomainEntry = { id: randomUUID(), domainId, values, tags: tags || [], notes, createdAt: new Date().toISOString() };
    this.domainEntries.set(entry.id, entry);
    this.logActivity("domain", `Added entry to ${domain.name}`);
    return entry;
  }

  // ---- Dashboard ----
  async getStats(filterProfileId?: string, filterProfileIds?: string[], _opts?: { sharedFetches?: boolean }): Promise<DashboardStats> {
    // Build the active filter ID list. Single id collapses to [id]; empty/none = no filter.
    const ids: string[] = filterProfileIds && filterProfileIds.length > 0
      ? filterProfileIds
      : (filterProfileId ? [filterProfileId] : []);
    const filterActive = ids.length > 0;
    // Resolve self-profile membership: if any selected ID is a 'self' profile, items with
    // an empty linkedProfiles list (legacy/owner-only items) should match — they belong to self.
    const allProfilesArr = Array.from(this.profiles.values());
    const selfMatch = filterActive && ids.some(id => allProfilesArr.find(p => p.id === id)?.type === 'self');
    const matchesFilter = (linked: string[] | undefined | null): boolean => {
      if (!filterActive) return true;
      const arr = Array.isArray(linked) ? linked : [];
      if (arr.length === 0) return selfMatch;
      return arr.some(id => ids.includes(id));
    };
    const allTasks = Array.from(this.tasks.values());
    const allExpenses = Array.from(this.expenses.values());
    const allTrackers = Array.from(this.trackers.values());
    const allHabits = Array.from(this.habits.values());
    const allObligations = Array.from(this.obligations.values());
    const allJournal = Array.from(this.journal.values());
    // Rule 27: test rows are excluded by the list reads (`is_test`,
    // shared/test-data.ts), never re-filtered by a total.
    const tasks = allTasks.filter(t => matchesFilter((t as any).linkedProfiles));
    const expenses = allExpenses.filter(e => matchesFilter((e as any).linkedProfiles));
    const trackers = allTrackers.filter(t => matchesFilter((t as any).linkedProfiles));
    const habits = allHabits.filter(h => matchesFilter((h as any).linkedProfiles));
    const obligations = allObligations.filter(o => matchesFilter((o as any).linkedProfiles));
    const journalEntries = allJournal.filter(j => matchesFilter((j as any).linkedProfiles));
    const now = new Date();
    const thisMonth = now.getMonth();
    const thisYear = now.getFullYear();

    // ACTUAL spend: this month and not after today (shared/domain/financial-period).
    const todayStats = getUserToday();
    const monthlyExpenses = expenses.filter(e => { const dd = new Date(e.date); return dd.getMonth() === thisMonth && dd.getFullYear() === thisYear && String(e.date || "").slice(0, 10) <= todayStats; });
    const weekAgo = new Date(now.getTime() - 7 * 86400000);
    let weeklyEntries = 0;
    for (const t of trackers) { weeklyEntries += t.entries.filter(e => new Date(e.timestamp) > weekAgo).length; }

    const streaks: { name: string; days: number }[] = [];
    const todayStrStreaks = getUserToday();
    for (const t of trackers) {
      if (t.entries.length < 2) continue;
      let streak = 0;
      for (let i = 0; i < 30; i++) {
        const dayStr = tzAddDays(todayStrStreaks, -i);
        if (t.entries.some(e => e.timestamp.slice(0, 10) === dayStr)) streak++; else if (i > 0) break;
      }
      if (streak >= 2) streaks.push({ name: t.name, days: streak });
    }
    // Habit streaks feed the header STREAK chip too (it opens the Habits
    // popup, so the two must agree). Recompute live — the stored
    // currentStreak is only refreshed on check-in writes and goes stale.
    for (const h of habits) {
      const { current } = calculateStreak(h.checkins || [], h.targetPerDay || 1);
      if (current >= 1) streaks.push({ name: h.name, days: current });
    }

    // Habit completion rate (last 7 days)
    const totalDailyHabits = habits.filter(h => h.frequency === "daily").length;
    let completedCheckins = 0;
    if (totalDailyHabits > 0) {
      for (let i = 0; i < 7; i++) {
        const dayStr = tzAddDays(todayStrStreaks, -i);
        for (const h of habits) {
          if (h.checkins.some(c => c.date === dayStr)) completedCheckins++;
        }
      }
    }
    const habitCompletionRate = totalDailyHabits > 0 ? Math.round((completedCheckins / (totalDailyHabits * 7)) * 100) : 0;

    // Upcoming obligations (within 7 days)
    const sevenDaysOut = new Date(now.getTime() + 7 * 86400000);
    const upcomingObs = obligations.filter(o => { const due = new Date(o.nextDueDate); return due >= now && due <= sevenDaysOut; });

    const monthlyObTotal = monthlyObligationsTotal(obligations);

    // Journal streak
    let journalStreak = 0;
    for (let i = 0; i < 30; i++) {
      const dayStr = tzAddDays(todayStrStreaks, -i);
      if (journalEntries.some(j => j.date === dayStr)) journalStreak++; else if (i > 0) break;
    }

    const recentJournal = journalEntries.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
    const currentMood = recentJournal.length > 0 ? recentJournal[0].mood as MoodLevel : undefined;

    return {
      totalProfiles: filterActive ? ids.length : this.profiles.size,
      // The count is what the tracker list shows (Rule 1): a legacy
      // finance-category tracker is hidden from /api/trackers, so it is not
      // counted either (2026-11-27: "9 trackers" beside a list of 1).
      totalTrackers: trackers.filter((t: any) => isTrackerCategoryVisible(t.category)).length,
      totalTasks: tasks.length,
      activeTasks: tasks.filter(t => (t.status || "").trim().toLowerCase() !== "done").length,
      totalExpenses: expenses.reduce((sum, e) => sum + e.amount, 0),
      totalEvents: filterActive
        ? Array.from(this.events.values()).filter(e => matchesFilter((e as any).linkedProfiles)).length
        : this.events.size,
      monthlySpend: monthlyExpenses.reduce((sum, e) => sum + e.amount, 0),
      weeklyEntries,
      streaks,
      // QA 2026-09-18: a 2×/day habit mirrors two identical rows at one moment
      // — the feed shows the line once (shared/activity-description).
      recentActivity: dedupeActivityRows([
        ...trackers.flatMap(t => t.entries.slice(-2).map(e => ({
          id: String(e.id), // Rule 36: the entry's own id
          type: 'tracker_entry',
          // Rule 24: the row names its record so the feed can open it.
          entityType: 'tracker', entityId: t.id,
          description: (() => {
            // Values speak with their UNIT ("Weight: 181.2 lbs"), never the
            // field name in its place ("181.2 weight") — shared/tracker-units.
            const nums = Object.entries(e.values).filter(([,v]) => typeof v === 'number') as [string, number][];
            const strs = Object.entries(e.values).filter(([,v]) => typeof v === 'string' && v) as [string, string][];
            if (nums.length === 0 && strs.length === 0) return `Logged ${t.name}`;
            // QA 2026-09-18 BUG-16 / F-41: real units ("181.2 lbs", "140 mg/dL"),
            // never the field name or "value" in the unit slot.
            const parts = formatLoggedValues(Object.fromEntries(nums.slice(0, 2)), t as any, { max: 2 });
            if (parts.length === 0) return `Logged ${t.name}`;
            return `${t.name}: ${parts.join(', ')}${nums.length > 2 ? ` (+${nums.length - 2} more)` : ''}`;
          })(),
          timestamp: e.timestamp,
        }))),
        // Newest completions first, stamped with COMPLETION time (updatedAt) —
        // mirrors the SupabaseStorage fix so dev-mode matches production.
        ...tasks.filter(t => t.status === 'done')
          .sort((a, b) => new Date(b.updatedAt || b.createdAt).getTime() - new Date(a.updatedAt || a.createdAt).getTime())
          .slice(0, 3).map(t => ({
            id: String(t.id), // Rule 36
            type: 'task_completed',
            entityType: 'task', entityId: t.id,
            description: `Completed: ${taskOccurrenceLabel(t)}`,
            timestamp: t.updatedAt || t.createdAt,
          })),
        ...expenses.slice(-3).map(e => ({
          id: String(e.id), // Rule 36
          type: 'expense',
          entityType: 'expense', entityId: e.id,
          description: `${formatMoneyMajor(e.amount)} — ${e.description}`,
          // QA 2026-09-18 BUG-15: the feed is about WHEN it was logged; the
          // expense's calendar date read "14h ago" seconds after it was added.
          timestamp: e.createdAt || e.date,
        })),
      ].sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime())).slice(0, 10),
      totalHabits: habits.length,
      habitCompletionRate,
      totalObligations: obligations.length,
      upcomingObligations: upcomingObs.length,
      monthlyObligationTotal: monthlyObTotal,
      journalStreak,
      currentMood,
      totalArtifacts: this.artifacts.size,
      totalMemories: this.memories.size,
    };
  }

  // ---- Enhanced Dashboard Data ----
  async getDashboardEnhanced(filterProfileId?: string, filterProfileIds?: string[], _opts?: { sharedFetches?: boolean }): Promise<any> {
    const now = new Date();
    const today = getUserToday();
    const thisMonth = now.getMonth();
    const thisYear = now.getFullYear();

    // Build active filter, supporting multi-profile selection (was previously ignored).
    const ids: string[] = filterProfileIds && filterProfileIds.length > 0
      ? filterProfileIds
      : (filterProfileId ? [filterProfileId] : []);
    const filterActive = ids.length > 0;
    const allProfilesArr = Array.from(this.profiles.values());
    const selfMatch = filterActive && ids.some(id => allProfilesArr.find(p => p.id === id)?.type === 'self');
    const matchesFilter = (linked: string[] | undefined | null): boolean => {
      if (!filterActive) return true;
      const arr = Array.isArray(linked) ? linked : [];
      if (arr.length === 0) return selfMatch;
      return arr.some(id => ids.includes(id));
    };

    // Document expiration alerts — scan extractedData for date fields
    const documents = Array.from(this.documents.values()).filter(d => matchesFilter((d as any).linkedProfiles));
    // Expirations, from the ONE Date Rule engine (shared/date-rules).
    //
    // This block used to carry its own list of twelve expiry key spellings and
    // `new Date(val)` parsing — a sixth vocabulary, and one that read DOCUMENTS
    // only. A passport expiration typed onto a person was therefore absent from
    // the Executive tab while showing up in Upcoming. The rule engine reads both
    // sources, every spelling, and non-ISO values, so this section now sees
    // exactly what the calendar and the Important Dates screen see.
    const expiringDocs: any[] = [];
    {
      // Profile AND parent, as the calendar block scopes — see the twin in
      // supabase-storage.
      const profilesForExp = Array.from(this.profiles.values()).filter(p =>
        matchesFilter(profileAndOwnerIds(p as any)));
      for (const rule of rulesFromAll({ profiles: profilesForExp, documents })) {
        // Things that EXPIRE anywhere, plus what a DOCUMENT says is DUE.
        //
        // Expiry alone was too narrow (user report 2026-08-25): a parking
        // citation due in 31 days is exactly the "act before this date" record
        // this tile exists for, and it does not "expire". The source test is
        // what keeps the old bug fixed — a `premiumDueDate` typed onto an
        // insurance PROFILE is a bill and still belongs on the bills surface,
        // so only document-carried due dates join the expiries here.
        if (!isDocumentAttentionRule(rule)) continue;
        const daysUntil = daysBetweenISO(now.toLocaleDateString("en-CA"), rule.date);
        expiringDocs.push({
          documentId: rule.sourceEntityId,
          documentName: rule.label,
          documentType: rule.ruleSubtype || rule.sourceEntityType,
          fieldName: rule.sourceField,
          // The PATH, because the date may live in a nested group. "Renewed — set
          // new date" writes this key back: given only the leaf it added a new
          // top-level one and left the stale nested date in place, so the record
          // then carried two expirations.
          fieldPath: rule.sourcePath,
          expirationDate: rule.date,
          daysUntil,
          ruleId: rule.id,
          // What KIND of date this is, so every surface can say "Due in 31
          // days" where it means due and "Expires" where it means expires,
          // instead of labelling everything an expiration.
          ruleType: rule.ruleType,
          ruleSubtype: rule.ruleSubtype,
          sourceEntityType: rule.sourceEntityType,
          href: rule.href,
          relatedProfileId: rule.profileId,
          status: daysUntil < 0 ? 'expired' : daysUntil <= 30 ? 'expiring_soon' : daysUntil <= 90 ? 'upcoming' : 'ok',
        });
      }
    }
    expiringDocs.sort((a, b) => a.daysUntil - b.daysUntil);

    // Health snapshot — aggregate recent tracker data from health-related trackers
    const trackers = Array.from(this.trackers.values()).filter(t => matchesFilter((t as any).linkedProfiles));
    const healthCategories = ['health', 'fitness', 'weight', 'sleep', 'blood_pressure', 'running', 'exercise', 'nutrition', 'wellness'];
    const healthTrackers = trackers.filter(t => healthCategories.some(c => t.category.toLowerCase().includes(c) || t.name.toLowerCase().includes(c)));
    const healthSnapshot: any[] = [];
    for (const t of healthTrackers) {
      const recent = t.entries.slice(-7); // last 7 entries
      const primaryField = t.fields.find(f => f.isPrimary) || t.fields[0];
      if (!primaryField || recent.length === 0) continue;
      const values = recent.map(e => Number(e.values[primaryField.name])).filter(v => !isNaN(v));
      if (values.length === 0) continue;
      const latest = values[values.length - 1];
      const avg = values.reduce((s, v) => s + v, 0) / values.length;
      const trend = values.length >= 2 ? (values[values.length - 1] - values[0]) : 0;
      healthSnapshot.push({
        trackerId: t.id,
        name: t.name,
        category: t.category,
        unit: primaryField.unit || t.unit || '',
        latestValue: latest,
        average: Math.round(avg * 10) / 10,
        trend: trend > 0 ? 'up' : trend < 0 ? 'down' : 'flat',
        trendValue: Math.round(Math.abs(trend) * 10) / 10,
        entryCount: recent.length,
        lastEntry: recent[recent.length - 1]?.timestamp,
      });
    }

    // Finance snapshot — spending by category this month + upcoming bills
    const expenses = Array.from(this.expenses.values()).filter(e => matchesFilter((e as any).linkedProfiles));
    const monthlyExpenses = expenses.filter(e => {
      const d = new Date(e.date);
      return d.getMonth() === thisMonth && d.getFullYear() === thisYear;
    });
    const spendByCategory: Record<string, number> = {};
    // Same rule as production: a payment against a debt (or its payment bill)
    // counts as "debt" whatever category the row was stored with (F-17).
    const debtIdsForSpend = debtPaymentLiabilityIds(Array.from(this.profiles.values()) as any[]);
    for (const e of withEffectiveCategories(monthlyExpenses, debtIdsForSpend)) {
      spendByCategory[e.category] = (spendByCategory[e.category] || 0) + e.amount;
    }
    const totalMonthlySpend = monthlyExpenses.reduce((s, e) => s + e.amount, 0);

    // Last month comparison
    const lastMonthDate = new Date(thisYear, thisMonth - 1, 1);
    const lastMonthExpenses = expenses.filter(e => {
      const d = new Date(e.date);
      return d.getMonth() === lastMonthDate.getMonth() && d.getFullYear() === lastMonthDate.getFullYear();
    });
    const lastMonthTotal = lastMonthExpenses.reduce((s, e) => s + e.amount, 0);

    const obligations = Array.from(this.obligations.values()).filter(o => matchesFilter((o as any).linkedProfiles));
    const rolledObligations = rollBillsForward(obligations as any[], today) as typeof obligations;
    const upcomingBills = rolledObligations
      .filter(o => upcomingBillDate(o as any, today) != null)
      .sort((a, b) => new Date(a.nextDueDate).getTime() - new Date(b.nextDueDate).getTime())
      .map(o => ({
        id: o.id,
        name: o.name,
        amount: o.amount,
        dueDate: o.nextDueDate,
        // Whole calendar days from the user's today, as SupabaseStorage counts.
        daysUntil: Math.round((Date.parse(`${String(o.nextDueDate).slice(0, 10)}T12:00:00Z`) - Date.parse(`${today}T12:00:00Z`)) / 86400000),
        autopay: o.autopay,
        category: o.category,
      }));

    const userYearMonth = `${thisYear}-${String(thisMonth + 1).padStart(2, '0')}`;
    const incomesForMonth = Array.from(this.incomes.values()).filter(i => matchesFilter((i as any).linkedProfiles));
    // QA 2026-09-18 BUG-05 / F-13: received to date, not the month's
    // projection — the same rule production's getDashboardEnhanced applies.
    const incomeMonth = monthIncome(incomesForMonth as any[], await this.getPaychecks(), userYearMonth, today);
    const recurringIncome = incomeMonth.totals.received;
    const projectedIncome = incomeMonth.totals.expected;
    const receivedPaycheckIncome = 0; // the in-memory storage keeps no paycheck table

    // Exact 52/12 and 26/12 multipliers (shared/obligation-windows.ts), the
    // same ones production uses — the truncated 4.33/2.17 drifted from it.
    const monthlyObligationTotal = monthlyObligationsTotal(obligations);

    // Overdue tasks
    const tasks = Array.from(this.tasks.values()).filter(t => matchesFilter((t as any).linkedProfiles));
    const overdueTasks = tasks.filter(t => classifyTask(t, today) === "overdue").map(t => ({ id: t.id, title: t.title, dueDate: t.dueDate!, priority: t.priority }));

    // Tasks due today
    const tasksDueToday = tasks.filter(t => classifyTask(t, today) === "today").map(t => ({ id: t.id, title: t.title, dueDate: t.dueDate!, priority: t.priority }));

    // Today's events
    const events = Array.from(this.events.values()).filter(e => matchesFilter((e as any).linkedProfiles));
    const todaysEvents = events.filter(e => e.date === today)
      .map(e => ({ id: e.id, title: e.title, time: e.time, endTime: e.endTime, category: e.category, location: e.location }));

    return {
      expiringDocuments: expiringDocs.filter(d => d.status !== 'ok'),
      healthSnapshot,
      financeSnapshot: {
        totalMonthlySpend,
        lastMonthTotal,
        spendTrend: lastMonthTotal > 0 ? Math.round(((totalMonthlySpend - lastMonthTotal) / lastMonthTotal) * 100) : 0,
        spendByCategory,
        upcomingBills,
        // Loans and cards too (shared/debt-payments-timeline), as SupabaseStorage.
        // This storage keeps no liability payments: every debt's next
        // instalment is still to pay.
        billsTimeline: mergeBillsTimelines(
          buildBillsTimeline(obligations as any[], today),
          debtPaymentRows(
            allProfilesArr.filter(p => isCalendarDebtProfile(p as any) && matchesFilter(profileAndOwnerIds(p as any))) as any[],
            allProfilesArr as any[], new Map(), today,
          ),
        ),
        monthlyObligationTotal: Math.round(monthlyObligationTotal),
        // Mirrors SupabaseStorage: cash OUT is spend + the bill money still
        // owed this month, never the monthly-equivalent of every bill (which
        // double-counted every bill already paid and every expense it wrote).
        unpaidBillsThisMonth: Math.round(sumBillsDueThroughMonth(rolledObligations as any[], userYearMonth)),
        monthlyIncome: Math.round(recurringIncome + receivedPaycheckIncome),
        recurringIncome: Math.round(recurringIncome),
        receivedPaycheckIncome: Math.round(receivedPaycheckIncome),
        projectedIncome: Math.round(projectedIncome + receivedPaycheckIncome),
        // THE month's cash flow, as SupabaseStorage (shared/cash-flow-period).
        cashFlow: cashFlowSummary(cashFlowForPeriod("month", {
          incomes: incomesForMonth as any[], paychecks: await this.getPaychecks(),
          expenses: expenses as any[], obligations: obligations as any[], today,
        })),
      },
      overdueTasks,
      tasksDueToday,
      todaysEvents,
      totalDocuments: documents.length,
    };
  }

  // ---- Net-worth snapshots (W4-5) ----
  // In-memory backend is dev-only and has no snapshot store; the real
  // persistence lives in SupabaseStorage. Stubs keep IStorage satisfied.
  async takeNetWorthSnapshot(_profileIds?: string[]): Promise<Array<{ profileId: string | null; assetsTotal: number; liabilitiesTotal: number; netWorth: number; snapshotDate: string }>> {
    return [];
  }
  async getNetWorthHistory(_profileId?: string, _lookbackDays?: number): Promise<Array<{ snapshotDate: string; assetsTotal: number; liabilitiesTotal: number; netWorth: number }>> {
    return [];
  }

  // ---- Insights ----
  async getInsights(): Promise<Insight[]> {
    return generateInsights(
      Array.from(this.profiles.values()),
      Array.from(this.trackers.values()),
      Array.from(this.tasks.values()),
      Array.from(this.expenses.values()),
      Array.from(this.habits.values()),
      Array.from(this.obligations.values()),
      Array.from(this.journal.values()),
    );
  }

  // ---- Entity Links ----
  async getEntityLinks(entityType: string, entityId: string): Promise<EntityLink[]> {
    return Array.from(this.entityLinks.values()).filter(
      l => (l.sourceType === entityType && l.sourceId === entityId) ||
           (l.targetType === entityType && l.targetId === entityId)
    );
  }

  async createEntityLink(data: InsertEntityLink): Promise<EntityLink> {
    // Check for duplicate
    const existing = Array.from(this.entityLinks.values()).find(
      l => l.sourceType === data.sourceType && l.sourceId === data.sourceId &&
           l.targetType === data.targetType && l.targetId === data.targetId
    );
    if (existing) return existing;
    const link: EntityLink = {
      id: randomUUID(),
      sourceType: data.sourceType,
      sourceId: data.sourceId,
      targetType: data.targetType,
      targetId: data.targetId,
      relationship: data.relationship,
      confidence: data.confidence ?? 1,
      createdAt: new Date().toISOString(),
    };
    this.entityLinks.set(link.id, link);
    return link;
  }

  async deleteEntityLink(id: string): Promise<boolean> {
    return this.entityLinks.delete(id);
  }

  async getRelatedEntities(entityType: string, entityId: string): Promise<any[]> {
    const links = await this.getEntityLinks(entityType, entityId);
    const related: any[] = [];
    for (const link of links) {
      const otherType = (link.sourceType === entityType && link.sourceId === entityId) ? link.targetType : link.sourceType;
      const otherId = (link.sourceType === entityType && link.sourceId === entityId) ? link.targetId : link.sourceId;
      let entity: any = null;
      switch (otherType) {
        case "profile": entity = this.profiles.get(otherId); break;
        case "tracker": entity = this.trackers.get(otherId); break;
        case "task": entity = this.tasks.get(otherId); break;
        case "expense": entity = this.expenses.get(otherId); break;
        case "event": entity = this.events.get(otherId); break;
        case "habit": entity = this.habits.get(otherId); break;
        case "obligation": entity = this.obligations.get(otherId); break;
        case "document": {
          const doc = this.documents.get(otherId);
          if (doc) { const { fileData, ...rest } = doc; entity = rest; }
          break;
        }
      }
      if (entity) {
        related.push({ ...entity, _type: otherType, _linkId: link.id, _relationship: link.relationship, _confidence: link.confidence });
      }
    }
    return related;
  }

  // ---- Search ----
  async search(query: string): Promise<any[]> {
    // Same matcher as production storage — see shared/search-match.
    return searchCorpus({
      profiles: Array.from(this.profiles.values()),
      trackers: Array.from(this.trackers.values()),
      tasks: Array.from(this.tasks.values()),
      expenses: Array.from(this.expenses.values()),
      habits: Array.from(this.habits.values()),
      obligations: Array.from(this.obligations.values()),
      artifacts: Array.from(this.artifacts.values()),
      journal: Array.from(this.journal.values()),
      memories: Array.from(this.memories.values()),
      events: Array.from(this.events.values()),
      documents: Array.from(this.documents.values()),
      // Rule 23: incomes and goals were not searchable at all.
      incomes: Array.from(this.incomes.values()),
      goals: Array.from(this.goals.values()),
    }, query);
  }

  // ---- Preferences ----
  private preferences: Map<string, string> = new Map();

  async getPreference(key: string): Promise<string | null> {
    return this.preferences.get(key) ?? null;
  }

  private userLocks = new Map<string, number>();
  async acquireUserLock(name: string, ttlMs: number): Promise<boolean> {
    const held = this.userLocks.get(name);
    if (held !== undefined && held > Date.now() - ttlMs) return false;
    this.userLocks.set(name, Date.now());
    return true;
  }
  async releaseUserLock(name: string): Promise<void> { this.userLocks.delete(name); }
  async getPreferenceStrict(key: string): Promise<string | null> { return this.getPreference(key); }
  private auditRows: import("@shared/mcp-activity").AuditLogRow[] = [];
  async insertAuditLog(row: import("@shared/mcp-activity").AuditLogInsert): Promise<void> {
    this.auditRows.push({ ...row, id: randomUUID(), createdAt: new Date().toISOString() });
  }
  async listAuditLog(opts: { source: string; limit: number; before?: string | null; detailsEq?: Record<string, string> }): Promise<import("@shared/mcp-activity").AuditLogRow[]> {
    return this.auditRows
      .filter((r) => r.source === opts.source && (!opts.before || r.createdAt < opts.before)
        && Object.entries(opts.detailsEq || {}).every(([k, v]) => String((r.details as any)?.[k] ?? "") === v))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, opts.limit);
  }
  async setPreference(key: string, value: string): Promise<void> {
    this.preferences.set(key, value);
  }
  async deletePreference(key: string): Promise<void> {
    this.preferences.delete(key);
  }

  // ---- Record details (preferences-backed, same keys as SupabaseStorage) ----
  async getDetailDefinitions() {
    return parseDefinitions(await this.getPreference(DETAIL_DEFS_PREF));
  }
  async saveDetailDefinitions(defs: import("@shared/record-details").DetailDefinition[]): Promise<void> {
    await this.setPreference(DETAIL_DEFS_PREF, JSON.stringify(defs));
  }
  async getRecordDetails(entityType: string, entityId: string) {
    return parseRecordDetails(await this.getPreference(recordDetailsKey(entityType, entityId)));
  }
  async saveRecordDetails(entityType: string, entityId: string, details: import("@shared/record-details").RecordDetails): Promise<void> {
    const key = recordDetailsKey(entityType, entityId);
    if (Object.keys(details.values).length === 0) { this.preferences.delete(key); return; }
    await this.setPreference(key, JSON.stringify(details));
  }
  async listRecordDetails() {
    const out: Array<{ entityType: import("@shared/record-details").DetailEntityType; entityId: string; details: import("@shared/record-details").RecordDetails }> = [];
    for (const [key, value] of this.preferences) {
      const parsed = parseRecordDetailsKey(key);
      if (!parsed) continue;
      const details = parseRecordDetails(value);
      if (Object.keys(details.values).length > 0) out.push({ ...parsed, details });
    }
    return out;
  }

  // ---- Asset valuations (preferences-backed, same keys as SupabaseStorage) ----
  async getAssetValuation(profileId: string) {
    return readValuationRecord(await this.getPreference(valuationKey(profileId)));
  }
  async saveAssetValuation(profileId: string, record: import("@shared/valuation/types").ValuationRecord): Promise<void> {
    await this.setPreference(valuationKey(profileId), JSON.stringify(record));
    const history = appendValuationHistory(await this.getAssetValuationHistory(profileId), record);
    await this.setPreference(valuationHistoryKey(profileId), JSON.stringify(history));
  }
  async touchAssetValuation(profileId: string, record: import("@shared/valuation/types").ValuationRecord): Promise<void> {
    await this.setPreference(valuationKey(profileId), JSON.stringify(record));
  }
  async getAssetValuationHistory(profileId: string, limit = VALUATION_HISTORY_LIMIT) {
    return readValuationHistory(await this.getPreference(valuationHistoryKey(profileId))).slice(-limit);
  }
  async getValuationUnderstanding(profileId: string) {
    return readUnderstanding(await this.getPreference(understandingKey(profileId)));
  }
  async cacheValuationUnderstanding(profileId: string, understanding: import("@shared/valuation/types").AssetUnderstanding): Promise<void> {
    await this.setPreference(understandingKey(profileId), JSON.stringify(understanding));
  }
  async listAssetValuations() {
    const out: Record<string, import("@shared/valuation/types").ValuationRecord> = {};
    const prefix = valuationKey("");
    for (const [k, v] of this.preferences) {
      if (!k.startsWith(prefix)) continue;
      const rec = readValuationRecord(v);
      if (rec) out[k.slice(prefix.length)] = rec;
    }
    return out;
  }
  async listAssetValuationHistories() {
    const out: Record<string, import("@shared/valuation/types").ValuationHistoryEntry[]> = {};
    const prefix = valuationHistoryKey("");
    for (const [k, v] of this.preferences) {
      if (!k.startsWith(prefix)) continue;
      const rows = readValuationHistory(v);
      if (rows.length > 0) out[k.slice(prefix.length)] = rows;
    }
    return out;
  }

  // Income stubs (in-memory)
  private incomes = new Map<string, Income>();
  async getIncomes(): Promise<Income[]> { return Array.from(this.incomes.values()); }
  async createIncome(data: InsertIncome): Promise<Income> {
    const dupCtl = takeDuplicateControls(data as any); data = dupCtl.data;
    const linkedProfiles = this.resolveOwnersAndValidate("income", data as any);
    const requestKey = dupCtl.requestId || dupCtl.operationId;
    const keyedId = requestKey ? idempotentId("memory", "income", requestKey) : null;
    if (keyedId && this.incomes.has(keyedId)) return Object.assign(this.incomes.get(keyedId)!, { __replayed: true });
    const income: Income = { ...data, linkedProfiles, frequency: canonicalIncomeFrequency((data as any).frequency) ?? ((data as any).frequency || "monthly"), id: keyedId ?? randomUUID(), createdAt: new Date().toISOString() } as Income;
    this.incomes.set(income.id, income);
    return income;
  }
  async updateIncome(id: string, data: Partial<Income>): Promise<Income | undefined> {
    const existing = this.incomes.get(id);
    if (!existing) return undefined;
    const updated = { ...existing, ...data, ...(data.frequency !== undefined ? { frequency: canonicalIncomeFrequency(data.frequency) ?? data.frequency } : {}) };
    this.incomes.set(id, updated);
    return updated;
  }
  async deleteIncome(id: string): Promise<boolean> { return this.incomes.delete(id); }

  // Soft-delete restore stubs
  async restoreTask(_id: string): Promise<boolean> { return false; }
  async restoreHabit(_id: string): Promise<boolean> { return false; }
  async getDeletedTasks(_limit?: number): Promise<Task[]> { return []; }
  async getDeletedHabits(_limit?: number): Promise<Habit[]> { return []; }
  async restoreEntity(_entityType: string, _id: string): Promise<boolean> { return false; }
  async purgeDocument(id: string): Promise<boolean> { return this.documents.delete(id); }
  async restoreDocument(_id: string): Promise<boolean> { return false; }

  // AI action ledger stubs (in-memory, bounded)
  private aiActionLogStore: import("@shared/schema").AiActionLog[] = [];
  async createAiActionLog(entry: import("@shared/schema").InsertAiActionLog): Promise<import("@shared/schema").AiActionLog | undefined> {
    const row: import("@shared/schema").AiActionLog = {
      id: crypto.randomUUID(), tool: entry.tool, actionType: entry.actionType,
      entityType: entry.entityType ?? null, entityId: entry.entityId ?? null, entityName: entry.entityName ?? null,
      input: entry.input ?? null, before: entry.before ?? null, after: entry.after ?? null,
      reversible: entry.reversible ?? false, reversePlan: entry.reversePlan ?? null,
      source: entry.source || "chat", createdAt: new Date().toISOString(),
      undoneAt: null, undoneByLogId: null,
      turnId: entry.turnId ?? null, requestId: entry.requestId ?? null, operationId: entry.operationId ?? null,
    };
    // Rule 2: one row per operation id — a replay returns the first row.
    if (row.operationId) {
      const existing = this.aiActionLogStore.find((x) => x.operationId === row.operationId);
      if (existing) return existing;
    }
    this.aiActionLogStore.unshift(row);
    if (this.aiActionLogStore.length > 200) this.aiActionLogStore.pop();
    return row;
  }
  async findAiActionByOperationId(operationId: string): Promise<import("@shared/schema").AiActionLog | undefined> {
    if (!operationId) return undefined;
    return this.aiActionLogStore.find((x) => x.operationId === operationId);
  }
  // Rule 22: chat run state (in-memory twin of ai_chat_runs)
  private aiChatRunStore = new Map<string, import("@shared/schema").AiChatRun>();
  async getAiChatRun(requestId: string): Promise<import("@shared/schema").AiChatRun | undefined> {
    return requestId ? this.aiChatRunStore.get(requestId) : undefined;
  }
  async upsertAiChatRun(run: import("@shared/schema").UpsertAiChatRun): Promise<import("@shared/schema").AiChatRun | undefined> {
    const now = new Date().toISOString();
    const prev = this.aiChatRunStore.get(run.requestId);
    const row: import("@shared/schema").AiChatRun = {
      id: prev?.id ?? crypto.randomUUID(),
      requestId: run.requestId,
      status: run.status,
      turnId: run.turnId ?? prev?.turnId ?? null,
      message: run.message !== undefined ? String(run.message).slice(0, 2000) : prev?.message ?? null,
      result: run.result !== undefined ? run.result : prev?.result ?? null,
      error: run.error !== undefined ? run.error : prev?.error ?? null,
      createdAt: prev?.createdAt ?? now,
      updatedAt: now,
    };
    this.aiChatRunStore.set(run.requestId, row);
    return row;
  }
  async listAiActionLog(opts: { limit?: number; entityType?: string; entityId?: string; includeUndone?: boolean } = {}): Promise<import("@shared/schema").AiActionLog[]> {
    return this.aiActionLogStore
      .filter(r => (!opts.entityType || r.entityType === opts.entityType)
        && (!opts.entityId || r.entityId === opts.entityId)
        && (opts.includeUndone || !r.undoneAt))
      .slice(0, Math.min(opts.limit || 20, 100));
  }
  async markActionUndone(id: string, undoneByLogId?: string): Promise<void> {
    const r = this.aiActionLogStore.find(x => x.id === id);
    if (r) { r.undoneAt = new Date().toISOString(); r.undoneByLogId = undoneByLogId ?? null; }
  }
  // AI bulk plan stubs (in-memory, bounded)
  private aiBulkPlanStore = new Map<string, { id: string; operation: string; criteria: any; planHash: string; preview: any; status: string; affected?: any; expiresAt: string; executedAt?: string }>();
  async createAiBulkPlan(plan: { operation: string; criteria: any; planHash: string; preview: any; expiresAt: string }) {
    const row = { id: crypto.randomUUID(), status: "pending", ...plan };
    this.aiBulkPlanStore.set(row.id, row);
    if (this.aiBulkPlanStore.size > 50) {
      const oldest = this.aiBulkPlanStore.keys().next().value;
      if (oldest) this.aiBulkPlanStore.delete(oldest);
    }
    return row;
  }
  async getAiBulkPlan(planId: string) { return this.aiBulkPlanStore.get(planId); }
  async getLatestPendingAiBulkPlan() {
    return [...this.aiBulkPlanStore.values()].reverse().find(p => p.status === "pending");
  }
  async setAiBulkPlanStatus(planId: string, status: string, patch?: { affected?: any; executedAt?: string }): Promise<void> {
    const row = this.aiBulkPlanStore.get(planId);
    if (row) Object.assign(row, { status }, patch?.affected !== undefined ? { affected: patch.affected } : {}, patch?.executedAt ? { executedAt: patch.executedAt } : {});
  }

  // User notification stubs (in-memory, bounded)
  private userNotificationStore: Array<{ id: string; title: string; message: string; severity: string; entityType?: string | null; entityId?: string | null; createdAt: string; readAt?: string | null; dismissedAt?: string | null }> = [];
  async createUserNotification(n: { title: string; message?: string; severity?: string; entityType?: string; entityId?: string }) {
    const row = {
      id: crypto.randomUUID(), title: n.title, message: n.message || "",
      severity: ["critical", "warning", "info"].includes(String(n.severity)) ? String(n.severity) : "info",
      entityType: n.entityType ?? null, entityId: n.entityId ?? null,
      createdAt: new Date().toISOString(), readAt: null as string | null, dismissedAt: null as string | null,
    };
    this.userNotificationStore.unshift(row);
    if (this.userNotificationStore.length > 200) this.userNotificationStore.pop();
    return row;
  }
  async listUserNotifications(opts: { includeDismissed?: boolean; limit?: number } = {}) {
    return this.userNotificationStore
      .filter(r => opts.includeDismissed || !r.dismissedAt)
      .slice(0, Math.min(opts.limit || 50, 200));
  }
  async markUserNotifications(field: "read" | "dismissed", ids?: string[]): Promise<number> {
    const col = field === "read" ? "readAt" : "dismissedAt";
    let n = 0;
    for (const r of this.userNotificationStore) {
      if ((r as any)[col]) continue;
      if (ids && ids.length > 0 && !ids.includes(r.id)) continue;
      (r as any)[col] = new Date().toISOString();
      n++;
    }
    return n;
  }
  // (deleteHabitCheckin lives with the other habit methods above. It was a
  // `return false` stub here until 2026-08-09 — undoing a check-in against this
  // backend silently did nothing and reported failure, so nothing that used it
  // could be tested.)
  async migrateDocumentsToStorage(): Promise<{ migrated: number; errors: string[] }> { return { migrated: 0, errors: ["Not supported in MemStorage"] }; }

  // Budget stubs
  private budgetStore = new Map<string, Array<{id: string; category: string; amount: number; notes?: string; profileId?: string}>>();
  async getBudgets(month: string, profileIds?: string[]) {
    const all = this.budgetStore.get(budgetMonthOrThrow(month)) || [];
    for (const b of all) b.category = budgetCategoryKey(b.category) || String(b.category || "");
    if (!profileIds) return all;
    const wanted = new Set(profileIds);
    return all.filter(b => !b.profileId || wanted.has(b.profileId));
  }
  async getAllBudgets() { return Object.fromEntries(this.budgetStore.entries()); }
  async setBudgets(month: string, budgets: Array<{id: string; category: string; amount: number; notes?: string; profileId?: string}>) { this.budgetStore.set(budgetMonthOrThrow(month), budgets); }
  async addBudget(month: string, category: string, amount: number, notes?: string, profileId?: string) {
    const list = await this.getBudgets(month);
    const entry = upsertBudget(list, { category, amount, notes, profileId }, () => crypto.randomUUID(), { selfProfileId: (await this.getSelfProfile())?.id ?? null });
    await this.setBudgets(month, list);
    return entry;
  }
  async updateBudget(month: string, budgetId: string, updates: {amount?: number; category?: string; notes?: string | null; profileId?: string}) {
    const list = await this.getBudgets(month);
    const entry = applyBudgetUpdate(list, budgetId, updates, { selfProfileId: (await this.getSelfProfile())?.id ?? null });
    if (!entry) return false;
    await this.setBudgets(month, list);
    return true;
  }
  async deleteBudget(month: string, budgetId: string) {
    const list = await this.getBudgets(month);
    const idx = list.findIndex(b => b.id === budgetId);
    if (idx === -1) return false;
    list.splice(idx, 1);
    await this.setBudgets(month, list);
    return true;
  }
  async copyBudgetsToMonth(fromMonth: string, toMonth: string) {
    const source = await this.getBudgets(fromMonth);
    if (source.length === 0) return 0;
    const { list, added } = mergeBudgetsForCopy(await this.getBudgets(toMonth), source, () => crypto.randomUUID(), { selfProfileId: (await this.getSelfProfile())?.id ?? null });
    if (added > 0) await this.setBudgets(toMonth, list);
    return added;
  }

  // Finance imports (in-memory; MemStorage is dev-only).
  private financeImports = new Map<string, any>();
  async createFinanceImport(rec: any) {
    const row = { ...rec, createdAt: new Date().toISOString(), undoneAt: null };
    this.financeImports.set(rec.id, row);
    return row;
  }
  async listFinanceImports(limit = 50) {
    return Array.from(this.financeImports.values())
      .sort((a, b) => (b.createdAt || "").localeCompare(a.createdAt || ""))
      .slice(0, limit);
  }
  async getFinanceImport(id: string) { return this.financeImports.get(id) || null; }
  async setFinanceImportStatus(id: string, status: "committed" | "undone") {
    const row = this.financeImports.get(id);
    if (row) { row.status = status; if (status === "undone") row.undoneAt = new Date().toISOString(); }
  }

  // Paycheck stubs
  // Kept in memory so income sources' "received" payments can be tested
  // against the real routes (shared/income-sources).
  private paychecks = new Map<string, any>();
  async getPaychecks() { return Array.from(this.paychecks.values()); }
  async createPaycheck(p: any) { const row = { id: crypto.randomUUID(), confirmed: false, ...p }; this.paychecks.set(row.id, row); return row; }
  async confirmPaycheck(id: string, actual_amount?: number, received_date?: string) {
    const row = this.paychecks.get(id);
    if (!row) return { id, confirmed: true };
    Object.assign(row, { confirmed: true, received_date: received_date || new Date().toISOString().slice(0, 10) }, actual_amount != null ? { actual_amount } : {});
    return row;
  }
  async deletePaycheck(id: string) { return this.paychecks.delete(id); }

  // Loan stubs
  async getLoanSchedule(_loanId: string) { return []; }
  async getAllLoanSchedules() { return []; }
  async createLoanSchedule(entries: any[]) { return entries; }
  async markLoanPayment(id: string) { return { id, paid: true }; }
  async unmarkLoanPayment(_loanId: string, _match: { paymentNumber?: number | null; paymentDate?: string | null }) { return 0; }

  // Cashflow stubs
  async getCashflow(_month?: string) { return []; }
  async upsertCashflow(entry: any) { return entry; }

  // Bulk delete all user data (in-memory)
  async deleteAllUserData(): Promise<{ deleted: Record<string, number>; errors: Record<string, string> }> {
    const deleted: Record<string, number> = {};
    deleted.expenses = this.expenses.size; this.expenses.clear();
    deleted.tasks = this.tasks.size; this.tasks.clear();
    deleted.habits = this.habits.size; this.habits.clear();
    deleted.trackers = this.trackers.size; this.trackers.clear();
    deleted.obligations = this.obligations.size; this.obligations.clear();
    deleted.events = this.events.size; this.events.clear();
    deleted.documents = this.documents.size; this.documents.clear();
    deleted.journal = this.journal.size; this.journal.clear();
    deleted.goals = this.goals.size; this.goals.clear();
    deleted.artifacts = this.artifacts.size; this.artifacts.clear();
    deleted.memories = this.memories.size; this.memories.clear();
    deleted.incomes = this.incomes.size; this.incomes.clear();
    deleted.domains = this.domains.size; this.domains.clear();
    deleted.domainEntries = this.domainEntries.size; this.domainEntries.clear();
    deleted.entityLinks = this.entityLinks.size; this.entityLinks.clear();
    this.preferences.clear();
    return { deleted, errors: {} };
  }

  // Liabilities — stubs (MemStorage is dev-only; no persistence needed).
  async getLiabilityAssetLinks(_id?: string) { return []; }
  async getLiabilityAssetLinksForAsset(_id: string) { return []; }
  async createLiabilityAssetLink(_data: any): Promise<any> { throw new Error("MemStorage: liability links not implemented"); }
  async updateLiabilityAssetLink(_id: string, _patch: any): Promise<any> { return undefined; }
  async deleteLiabilityAssetLink(_id: string) { return false; }
  async getLiabilityProfileLinks(_id?: string) { return []; }
  async getLiabilityProfileLinksForParty(_id: string) { return []; }
  async createLiabilityProfileLink(_data: any): Promise<any> { throw new Error("MemStorage: liability links not implemented"); }
  async updateLiabilityProfileLink(_id: string, _patch: any): Promise<any> { return undefined; }
  async deleteLiabilityProfileLink(_id: string) { return false; }
  async ensureLiabilityOwnerLink(_id: string) { /* MemStorage: no-op */ }
  async getAssetPartyLinks(_id?: string) { return []; }
  async getAssetPartyLinksForParty(_id: string) { return []; }
  async getProfileAssetValue(_profileId: string) { return { assetValue: 0, liabilityValue: 0, netValue: 0, assets: [], liabilities: [] }; }
  async createAssetPartyLink(_data: any): Promise<any> { throw new Error("MemStorage: asset party links not implemented"); }
  async updateAssetPartyLink(_id: string, _patch: any) { return undefined; }
  async deleteAssetPartyLink(_id: string) { return false; }
  async setAssetOwners(_assetProfileId: string, _owners: any[]): Promise<any[]> { return []; }
  async setLiabilityOwners(_liabilityProfileId: string, _owners: any[]): Promise<any[]> { return []; }
  async getOwnershipHistory(_opts?: any) { return []; }
  async recordOwnershipHistory(_entry: any): Promise<any> { return { id: "mem", changedAt: new Date().toISOString(), ..._entry }; }
  async deleteOwnershipHistoryEntry(_id: string) { return false; }
  async getLiabilityPayments(_id: string) { return []; }
  async getAllLiabilityPayments() { return [] as any[]; }
  async getLiabilityPayment(_id: string) { return undefined; }
  async createLiabilityPayment(_data: any): Promise<any> { throw new Error("MemStorage: liability payments not implemented"); }
  async updateLiabilityPayment(_id: string, _data: any): Promise<any> { return undefined; }
  async deleteLiabilityPayment(_id: string) { return false; }

  // Universal Captures (PR Y) ---------------------------------------------
  private captures: Map<string, import("@shared/schema").Capture> = new Map();
  async getCaptures(opts?: { status?: string; ownerProfileId?: string; limit?: number }) {
    let list = Array.from(this.captures.values());
    if (opts?.status) list = list.filter(c => c.status === opts.status);
    if (opts?.ownerProfileId) list = list.filter(c => c.ownerProfileId === opts.ownerProfileId);
    list.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
    if (opts?.limit) list = list.slice(0, opts.limit);
    return list;
  }
  async getCapture(id: string) { return this.captures.get(id); }
  async createCapture(data: import("@shared/schema").InsertCapture): Promise<import("@shared/schema").Capture> {
    const now = new Date().toISOString();
    const capture: import("@shared/schema").Capture = {
      id: randomUUID(),
      type: (data.type as any) || "unknown",
      ownerProfileId: data.ownerProfileId ?? null,
      title: data.title || "",
      rawInput: data.rawInput,
      structuredData: data.structuredData || {},
      metadata: data.metadata || {},
      relationships: data.relationships || [],
      source: data.source || "chat",
      confidence: data.confidence ?? 0.5,
      status: (data.status as any) || "pending",
      projections: data.projections || [],
      clarifyingQuestion: data.clarifyingQuestion ?? null,
      createdAt: now, updatedAt: now,
    };
    this.captures.set(capture.id, capture);
    return capture;
  }
  async updateCapture(id: string, patch: Partial<import("@shared/schema").Capture>) {
    const existing = this.captures.get(id);
    if (!existing) return undefined;
    const updated = { ...existing, ...patch, id: existing.id, updatedAt: new Date().toISOString() };
    this.captures.set(id, updated);
    return updated;
  }
  async deleteCapture(id: string) { return this.captures.delete(id); }
}

// Storage factory — uses Supabase if env vars are set, otherwise falls back to SQLite
// IMPORTANT: Lazy initialization — dotenv.config() must run before first access.
// SupabaseStorage is the only backend. SQLite was removed to eliminate
// the maintenance burden of two diverging implementations.
import { SupabaseStorage, capProfileDetailLists } from './supabase-storage';

let _storageInstance: IStorage | null = null;

function getStorage(): IStorage {
  if (!_storageInstance) {
    const supabaseUrl = process.env.VITE_SUPABASE_URL;
    const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (!supabaseUrl || !supabaseKey) {
      throw new Error("VITE_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required. SQLite backend has been removed.");
    }
    logger.info("storage", "Using Supabase PostgreSQL storage");
    _storageInstance = new SupabaseStorage(supabaseUrl, supabaseKey, 'anonymous');
  }
  return _storageInstance!;
}

// Which method names the write journal cares about, resolved once per name.
// The classifier is a couple of regexes and a map lookup, but this proxy is on
// the hot path of every storage call in the app, so the answer is cached.
const journaledMethods = new Map<string, boolean>();
function shouldJournal(name: string): boolean {
  let hit = journaledMethods.get(name);
  if (hit === undefined) {
    hit = isJournaledStorageMethod(name);
    journaledMethods.set(name, hit);
  }
  return hit;
}

// Proxy that returns the per-request storage instance if available,
// otherwise falls back to the global singleton (for auth routes, startup, etc.)
//
// It is also where the per-request WRITE JOURNAL is filled in. Every write in
// the app — REST handler, AI tool, cron job — goes through here, so this is the
// one place that can observe what a request changed without any call site
// having to declare it. See server/write-journal.ts.
export const storage: IStorage = new Proxy({} as IStorage, {
  get(_target, prop, _receiver) {
    // Prefer per-request scoped instance from AsyncLocalStorage
    const requestScoped = requestStorageContext.getStore();
    const instance = requestScoped || getStorage();
    const value = (instance as any)[prop];
    if (typeof value === 'function') {
      // An MCP call's permissions hold here too (server/mcp-access.ts): a
      // read-only call cannot write, a profile-limited connection sees and
      // changes only its profiles' rows. A no-op outside an MCP call.
      const bound = typeof prop === "string" ? guardStorageMethod(prop, value.bind(instance), instance) : value.bind(instance);
      if (typeof prop !== "string" || !shouldJournal(prop)) return bound;
      const method = prop;
      return (...args: any[]) => {
        // Rule 1: a READ turn is technically incapable of writing. Every
        // journaled method is write-shaped, so this is the one check that
        // covers the tool loop, the fast paths and the bulk executor alike.
        assertMutationAllowed(method);
        const out = bound(...args);
        // A read after a write in the same request must see the write. The
        // per-request read memo (enableRequestMemo, on for a chat turn) was
        // cleared only between tool calls, so a tool that wrote and then read
        // back got the memoized pre-write rows: link_entities filed a task
        // under Kin, read it back as unfiled, answered "could NOT be filed",
        // and the turn reported no write (chat-tools.task-linked-to-person,
        // preview, 2026-11-29). Every journaled write now drops the memo.
        const forget = () => { try { (instance as any).clearRequestMemo?.(); } catch { /* not memoizing */ } };
        if (out && typeof out.then === "function") {
          return out.then((resolved: any) => {
            forget();
            journalStorageCall(method, args, resolved);
            return resolved;
          });
        }
        forget();
        journalStorageCall(method, args, out);
        return out;
      };
    }
    return value;
  },
  set(_target, prop, value) {
    const requestScoped = requestStorageContext.getStore();
    const instance = requestScoped || getStorage();
    (instance as any)[prop] = value;
    return true;
  },
});

/**
 * Create a new storage instance scoped to a specific userId.
 * Used by auth middleware to eliminate the global userId race condition.
 */
export function createScopedStorage(userId: string): IStorage {
  const supabaseUrl = process.env.VITE_SUPABASE_URL;
  const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (supabaseUrl && supabaseKey) {
    return new SupabaseStorage(supabaseUrl, supabaseKey, userId);
  }
  throw new Error("Supabase env vars required for scoped storage");
}

export function isSupabaseStorage(): boolean {
  return !!(process.env.VITE_SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY);
}
