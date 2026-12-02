// shared/attention.ts — the one model behind the Executive tab's attention feed.
//
// The tab used to render 17 sections that each hand-rolled their own idea of
// urgency, so the same record could appear three times with three different
// labels. The worst case was structural: server/notification-service.ts
// SYNTHESIZES `task_overdue` / `bill_due` notifications from the very same
// tasks and obligations tables the other sections read, so every overdue task
// and bill was listed twice — once as itself, once as a "Critical notification".
//
// This module is the fix. It takes the entities the dashboard already fetches,
// collapses every representation of one record onto a single `sourceKey`,
// scores what survives, and drops anything that doesn't clear the bar. The
// contract is deliberately the same as shared/now-rank.ts: pure, no DOM, no DB,
// no imports beyond other shared modules — so it is trivially testable and the
// client and any future server resolver can never disagree.
//
// score = urgency (shared curve) + impact. Higher surfaces sooner.

import { classifyTask, daysUntilDue } from "./task-day";
import { isQuietAutoPayBill } from "./autopay";
import { isDateRowDismissed, alertIdsOfDateRow } from "./alert-ids";
import { dayLabel, urgencyScore } from "./now-rank";
import { ruleClaimKey, dateRuleVerbs, DOC_UPCOMING_WINDOW_DAYS, type DateRuleType } from "./date-rules";
import { isHabitDueOn, isHabitDoneOn, type HabitScheduleShape } from "./habit-schedule";
import { habitDayProgress } from "./habit-progress";

export type AttentionKind =
  | "task" | "bill" | "document" | "habit" | "reminder" | "event" | "goal" | "alert";

/** 🔴 now · 🟠 this week · 🟡 further out but consequential. */
export type AttentionTier = "immediate" | "soon" | "upcoming";

export type AttentionActionKind =
  // `taken` and `markdone` are deliberately distinct from `complete`, and from
  // each other: completing routes to PATCH /api/tasks/:id, a medication dose is
  // an obligation payment, and checking off one occurrence of a recurring date
  // is an edit to that event's tags. Same word to a user, three different writes.
  | "complete" | "pay" | "checkin" | "dismiss" | "snooze" | "open" | "taken" | "markdone";

export interface AttentionItem {
  /** Stable React key. */
  key: string;
  /**
   * `${entityType}:${entityId}` — the identity every representation of this
   * record collapses onto. Notifications carry entityType/entityId already
   * (notification-service.ts), so a derived alert lands on the same key as the
   * record it was derived from and loses the tie-break.
   */
  sourceKey: string;
  kind: AttentionKind;
  title: string;
  /** Why it's here, in the user's words: "$140 overdue", "expires in 9d". */
  reason: string;
  tier: AttentionTier;
  /** Negative = overdue, 0 = today, positive = days out, null = undated. */
  daysUntil: number | null;
  amount?: number;
  score: number;
  /** Route to the source record — never a dead end. */
  href: string;
  action?: { kind: AttentionActionKind; label: string };
  /**
   * For a dated record, what its date MEANS ("due", "expiration", "renewal").
   * Set on document rows so a surface can say "Due in 31d" where it means due,
   * and so a due date can earn a slot an expiration would not.
   */
  ruleType?: string;
  /**
   * The alert ids (shared/alert-ids) a "Dismiss" on this row stores. Set on
   * document rows; an alert row's id is its own key.
   */
  dismissIds?: string[];
  /** Rolled-up members (habits for the day, a medication's doses). */
  children?: AttentionItem[];
  /** Members represented by this row, including itself. */
  count?: number;
}

export interface AttentionConfig {
  /** Expiring documents further out than this never surface. */
  docsWithinDays: number;
  /** Bills further out than this never surface. */
  billsWithinDays: number;
  /** Non-overdue tasks further out than this never surface. */
  tasksWithinDays: number;
  includeTasks: boolean;
  includeHabits: boolean;
  includeEvents: boolean;
  includeBirthdays: boolean;
  /** Lowest tier allowed through. "upcoming" = show everything. */
  minTier: AttentionTier;
  /** In the 8–30d band, a bill under this amount isn't worth the real estate. */
  upcomingMinBillAmount: number;
  /**
   * Medication trackers the user asked to be alerted about when doses go
   * unlogged. Empty by default: not logging a dose is not evidence of a
   * missed one, and the dashboard does not nag about it (owner, 2026-11-22).
   */
  medicationGapTrackerIds: string[];
}

export const DEFAULT_ATTENTION_CONFIG: AttentionConfig = {
  // "A month out" is 28–31 days depending on the month, so a 30-day window
  // could miss a document due exactly one month from today. See
  // UPCOMING_WINDOW_DAYS in shared/extraction-calendar.
  docsWithinDays: DOC_UPCOMING_WINDOW_DAYS,
  billsWithinDays: 30,
  tasksWithinDays: 7,
  includeTasks: true,
  includeHabits: true,
  includeEvents: true,
  includeBirthdays: false,
  minTier: "upcoming",
  upcomingMinBillAmount: 100,
  medicationGapTrackerIds: [],
};

export interface AttentionInputs {
  /** User-local now. */
  now?: Date;
  /** User-local YYYY-MM-DD. Derived from `now` when omitted. */
  today?: string;
  /** /api/tasks rows. */
  tasks?: any[];
  /** enhanced.financeSnapshot.upcomingBills. */
  bills?: any[];
  /** enhanced.expiringDocuments. */
  documents?: any[];
  /** /api/habits rows (with `checkins`). */
  habits?: any[];
  /** /api/calendar/timeline items. */
  events?: any[];
  /** /api/goals rows. */
  goals?: any[];
  /** /api/notifications rows. */
  notifications?: any[];
  /** Ids from the `dismissed_notifications` preference. */
  dismissedNotificationIds?: string[];
  /** Document ids the user snoozed (client docSnooze map keys). */
  snoozedDocumentIds?: string[];
}

export interface AttentionResult {
  /** Ranked, deduped, above the bar. */
  items: AttentionItem[];
  /** Real items that exist but didn't clear the bar — powers "show N more". */
  suppressed: number;
  /**
   * Per-tier totals of `items`. Computed here rather than by the renderer:
   * the old headline summed arrays that had ALREADY been `.slice()`d per
   * group, so a user with 14 overdue tasks was told "10".
   */
  counts: Record<AttentionTier, number>;
}

// ── Helpers ──────────────────────────────────────────────────────────────────

/** Titles that read as a birthday/anniversary rather than a commitment. */
export const BIRTHDAY_RE = /\b(birthday|bday|anniversary|b-day)\b/i;

/** Documents whose expiry carries real consequence (mirrors now-rank). */
/** Document date types that cost something if missed — see `earnsUpcomingSlot`. */
const DUE_KIND_RULE_TYPES = new Set(["due", "payment", "deadline"]);

const CRITICAL_DOC =
  /(id|passport|licen|insur|registration|visa|permit|ssn|social|title|deed|will|medical|prescription)/i;

function localDateOf(d: Date): string {
  return d.toLocaleDateString("en-CA");
}

function daysBetween(todayISO: string, dateStr: string | null | undefined): number | null {
  if (!dateStr) return null;
  const target = String(dateStr).slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(target)) return null;
  const a = new Date(`${todayISO}T12:00:00`).getTime();
  const b = new Date(`${target}T12:00:00`).getTime();
  if (isNaN(a) || isNaN(b)) return null;
  return Math.round((b - a) / 86400000);
}

function money(n: number): string {
  return `$${Math.round(n).toLocaleString()}`;
}

/** " · 9:00 AM" for a task with a clock time; "" for an all-day one. */
function clockLabel(hhmm: unknown): string {
  const s = String(hhmm || "");
  if (!/^\d{2}:\d{2}$/.test(s)) return "";
  const [h, m] = s.split(":").map(Number);
  return ` \u00B7 ${((h + 11) % 12) + 1}:${String(m).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`;
}

/**
 * Collapse the variants one repeating series gets written under.
 *
 * A recurrence used to be expanded into N independent rows whose title the
 * model picked freely each turn, so a single amoxicillin course existed as
 * "Take Amoxicillin 500mg", "…(Morning Dose)" and "…(Evening Dose)" — three
 * parallel series the exact-title dedupe never merged. One recurring task
 * replaces all of that, but the historical rows are still out there, so the
 * strip stays.
 */
export function normalizeReminderTitle(raw: string): string {
  return stripDoseQualifier(raw).toLowerCase().replace(/\s+/g, " ");
}

/** The same strip, but keeping the author's capitalisation — for display.
 *  Grouping needs a lowercased key; the row still has to read "Take
 *  Amoxicillin 500mg", not "Take amoxicillin 500mg". */
export function stripDoseQualifier(raw: string): string {
  return String(raw || "")
    .replace(/\s*\((?:[^)]*\b(?:dose|dosage|morning|afternoon|evening|night|bedtime|am|pm)\b[^)]*)\)\s*$/i, "")
    .trim();
}

function tierOf(daysUntil: number | null): AttentionTier {
  if (daysUntil == null) return "soon";
  if (daysUntil <= 0) return "immediate";
  if (daysUntil <= 7) return "soon";
  return "upcoming";
}

const TIER_RANK: Record<AttentionTier, number> = { immediate: 0, soon: 1, upcoming: 2 };

// ── The model ────────────────────────────────────────────────────────────────

/**
 * The identity of ONE profile-carried expiration.
 *
 * Not the person — several of their dates can expire, and claiming the person
 * would silence every other alert about them, including a critical one.
 */
function profileExpirationClaimKey(profileId: string, dateISO: string): string {
  return `profile-exp:${profileId}:${String(dateISO).slice(0, 10)}`;
}

export function computeAttention(
  input: AttentionInputs,
  config?: Partial<AttentionConfig>,
): AttentionResult {
  const cfg: AttentionConfig = { ...DEFAULT_ATTENTION_CONFIG, ...(config || {}) };
  const now = input.now ?? new Date();
  const today = input.today || localDateOf(now);
  const nowMs = now.getTime();
  const nowClock = now.toTimeString().slice(0, 5);

  const built: AttentionItem[] = [];
  // Entities claim their key first; a derived notification for the same record
  // arrives later and is dropped. See the notifications pass at the bottom.
  const claimed = new Set<string>();

  const claim = (item: AttentionItem) => {
    if (claimed.has(item.sourceKey)) return;
    claimed.add(item.sourceKey);
    built.push(item);
  };
  /**
   * Mark a key as spoken for without emitting a row.
   *
   * Rows are identified per DATE now — one record can carry a passport and a
   * licence — but the notifications pass at the bottom only knows entity ids
   * (`${entityType}:${entityId}`). Claiming the row's own key alone left the
   * record unclaimed, so notification-service's "Expiring soon" alert for the
   * same licence came back as a second Immediate Attention row.
   */
  const alsoClaim = (key: string | null | undefined) => {
    if (key) claimed.add(key);
  };

  // ── Tasks ──────────────────────────────────────────────────────────────────
  if (cfg.includeTasks) {
    for (const t of input.tasks || []) {
      // Open and dated, by the one task day (shared/task-day). Undated tasks are
      // a backlog, not an alert — they'd never stop showing.
      if (!t?.id) continue;
      const bucket = classifyTask(t, today);
      if (bucket !== "overdue" && bucket !== "today" && bucket !== "upcoming") continue;
      const du = daysUntilDue(t, today)!;
      if (du > cfg.tasksWithinDays) continue;
      const prio = String(t.priority || "").toLowerCase();
      const impact = prio === "high" || prio === "urgent" ? 120 : prio === "low" ? -20 : 30;
      // A task carries a clock time now, so a timed one says its hour — this is
      // the row that used to come from the reminders table ("Take meds · 8:00
      // AM"), and losing the time would make it read as a vague all-day chore.
      const at = clockLabel(t.dueTime);
      claim({
        key: `task:${t.id}`,
        sourceKey: `task:${t.id}`,
        kind: "task",
        title: t.title || "Task",
        reason: (du < 0 ? dayLabel(du) : du === 0 ? "Due today" : `Due ${dayLabel(du)}`) + at,
        tier: tierOf(du),
        daysUntil: du,
        score: urgencyScore(du) + impact,
        href: "/dashboard/tasks",
        action: { kind: "complete", label: "Complete" },
      });
    }
  }

  // ── Bills ──────────────────────────────────────────────────────────────────
  for (const b of input.bills || []) {
    if (!b?.id) continue;
    const du = typeof b.daysUntil === "number" ? b.daysUntil : daysBetween(today, b.dueDate);
    if (du == null || du > cfg.billsWithinDays) continue;
    // Auto Pay handles it: nothing for the user to do, so it is not attention.
    if (isQuietAutoPayBill(b, du)) continue;
    const amt = Number(b.amount) || 0;
    // Money at risk is real impact; autopay collects itself, so it's a notice.
    const impact = Math.min(220, amt / 25) + (b.autopay ? -120 : 0);
    claim({
      // Notifications call this entity an "obligation" — match them, or the
      // "Overdue bill: Electric bill" alert lands on a different key and the
      // bill shows up twice. This one mapping is most of the duplication fix.
      key: `bill:${b.id}`,
      sourceKey: `obligation:${b.id}`,
      kind: "bill",
      title: b.name || "Bill",
      reason: du < 0
        ? `${money(amt)} overdue`
        : du === 0 ? `${money(amt)} due today` : `${money(amt)} due ${dayLabel(du)}`,
      tier: tierOf(du),
      daysUntil: du,
      amount: amt,
      score: urgencyScore(du) + impact,
      href: "/dashboard/obligations",
      action: b.autopay ? { kind: "open", label: "Open" } : { kind: "pay", label: "Pay" },
    });
  }

  // ── Expiring documents ─────────────────────────────────────────────────────
  // One row per DATE RULE.
  //
  // It used to be one row per record — "a card with both an expiration_date and
  // a valid_until is still one thing to go renew" — but two spellings of one
  // date now collapse in the rule engine, and what reaches here instead is a
  // record that can genuinely carry SEVERAL different dates: a person with a
  // passport and a licence, a vehicle with insurance and registration. Keyed on
  // the record they collapsed to whichever expired first.
  //
  // The key also has to match `shared/executive-sections`, which moved to the
  // rule: with different sourceKeys the claim loop cannot tell they are the
  // same row, and an expired licence rendered in Immediate Attention AND under
  // Documents. And a snooze taken by rule id stopped suppressing this one.
  {
    const snoozed = new Set(input.snoozedDocumentIds || []);
    const dismissedAlertIds = new Set(input.dismissedNotificationIds || []);
    const bestByDoc = new Map<string, { doc: any; du: number }>();
    for (const d of input.documents || []) {
      const id = d?.documentId || d?.id;
      if (!id) continue;
      // Hidden by the user: dismissed (the server store, shared with the alert
      // this date also raises) or snoozed on this device before dismissals
      // moved to the server. Either way the RECORD is still claimed, so the
      // notifications pass cannot raise the same date as "Expired: <name>" in
      // the row's place — which is how a dismissed Home Depot expiration came
      // back (2026-11-22).
      if (snoozed.has(d?.ruleId) || snoozed.has(id) || isDateRowDismissed(d, dismissedAlertIds)) {
        alsoClaim(`document:${id}`);
        if (d?.relatedProfileId && d?.expirationDate) {
          alsoClaim(profileExpirationClaimKey(d.relatedProfileId, d.expirationDate));
        }
        continue;
      }
      const du = typeof d.daysUntil === "number" ? d.daysUntil : daysBetween(today, d.expirationDate);
      if (du == null || du > cfg.docsWithinDays) continue;
      const groupKey = d?.ruleId || id;
      const prev = bestByDoc.get(groupKey);
      if (!prev || du < prev.du) bestByDoc.set(groupKey, { doc: d, du });
    }
    for (const [groupKey, { doc, du }] of bestByDoc) {
      const id = doc?.documentId || doc?.id || groupKey;
      const name = doc.documentName || doc.name || doc.fieldName || "Document";
      const critical = CRITICAL_DOC.test(`${name} ${doc.documentType || ""} ${doc.fieldName || ""}`);
      claim({
        key: `doc:${groupKey}`,
        // The SAME key `shared/executive-sections` uses, so the two surfaces
        // agree that this row and its calendar-item twin are one thing.
        sourceKey: doc?.ruleId ? ruleClaimKey(doc.ruleId) : `document:${groupKey}`,
        kind: "document",
        title: name,
        ruleType: doc?.ruleType ? String(doc.ruleType) : undefined,
        // The verb follows what the date MEANS. This list carries a document's
        // DUE dates as well as its expirations now, and "Expires in 31 days"
        // was simply wrong about a parking citation.
        reason: (() => {
          const [future, past] = dateRuleVerbs((doc?.ruleType as DateRuleType) || "expiration");
          if (du < 0) return du === -1 ? `${past} yesterday` : `${past} ${Math.abs(du)} days ago`;
          if (du === 0) return `${future} today`;
          return `${future} ${dayLabel(du)}`;
        })(),
        tier: tierOf(du),
        daysUntil: du,
        score: urgencyScore(du) + (critical ? 160 : 20),
        // An expiration can be carried by a PROFILE as well as by a document,
        // and `/documents/<profileId>` leads nowhere. The row knows its record.
        href: String(doc?.href || "").replace(/^#/, "") || `/documents/${id}`,
        action: { kind: "open", label: "Review" },
        dismissIds: alertIdsOfDateRow(doc),
      });
      // …and the DOCUMENT, so the notifications pass does not raise the same
      // expiration again under the entity's own key.
      //
      // Deliberately not the profile: a person's key stands for the person, and
      // claiming it because one of their documents expires would silence every
      // other alert about them — including a critical one. A duplicated row is
      // a nuisance; a swallowed critical alert is not.
      alsoClaim(`document:${id}`);
      // A profile-carried expiration is raised by notification-service under
      // the PROFILE's key, which nothing here claims — so the same licence came
      // back as a second alert. Claiming the person outright would silence
      // every other alert about them, so the claim names the DATE: this
      // expiration on this person, and nothing else about them.
      if (doc?.relatedProfileId && doc?.expirationDate) {
        alsoClaim(profileExpirationClaimKey(doc.relatedProfileId, doc.expirationDate));
      }
    }
  }

  // ── Habits ─────────────────────────────────────────────────────────────────
  // Seven "not checked in yet" rows every morning would bury an overdue bill,
  // so the routine ones ride in a single roll-up. A habit whose streak is on
  // the line is a different proposition and gets promoted to its own row.
  if (cfg.includeHabits) {
    const outstanding: any[] = [];
    for (const h of input.habits || []) {
      if (!h?.id) continue;
      const habit = h as HabitScheduleShape;
      if (!isHabitDueOn(habit, today)) continue;   // weekly habits stop nagging daily
      if (isHabitDoneOn(habit, today)) continue;
      outstanding.push(h);
    }
    const atRisk = outstanding.filter((h) => Number(h.currentStreak ?? h.streak ?? 0) >= 3);
    const routine = outstanding.filter((h) => !atRisk.includes(h));

    for (const h of atRisk) {
      const streak = Number(h.currentStreak ?? h.streak ?? 0);
      claim({
        key: `habit:${h.id}`,
        sourceKey: `habit:${h.id}`,
        kind: "habit",
        title: h.name || "Habit",
        // A part-done multi-completion habit is not "nothing done yet".
        reason: (() => {
          const p = habitDayProgress(h, today);
          return p.isPartial
            ? `${streak}-day streak breaks today · ${p.completed} of ${p.required} done`
            : `${streak}-day streak breaks today`;
        })(),
        tier: "immediate",
        daysUntil: 0,
        score: urgencyScore(0) + 140,
        href: "/dashboard/habits",
        action: { kind: "checkin", label: "Check in" },
      });
    }

    if (routine.length > 0) {
      const children: AttentionItem[] = routine.map((h) => ({
        key: `habit:${h.id}`,
        sourceKey: `habit:${h.id}`,
        kind: "habit" as const,
        title: h.name || "Habit",
        reason: "Not checked in yet",
        tier: "soon" as const,
        daysUntil: 0,
        score: urgencyScore(0),
        href: "/dashboard/habits",
        action: { kind: "checkin" as const, label: "Check in" },
      }));
      for (const c of children) claimed.add(c.sourceKey);
      built.push({
        key: "habits:today",
        sourceKey: "habits:today",
        kind: "habit",
        title: routine.length === 1 ? routine[0].name : `${routine.length} habits still due today`,
        reason: routine.length === 1 ? "Not checked in yet" : "Not checked in yet",
        tier: "soon",
        daysUntil: 0,
        // Deliberately below a real deadline: habits are recoverable, an
        // expired licence is not.
        score: urgencyScore(0) - 200,
        href: "/dashboard/habits",
        action: routine.length === 1 ? { kind: "checkin", label: "Check in" } : undefined,
        children,
        count: routine.length,
      });
    }
  }

  // (Removed 2026-08-09: a Reminders block that read /api/reminders rows,
  // windowed them by staleness and collapsed them per series+day. Reminders
  // were retired — a scheduled dose or chore is a TASK with a due time, which
  // the Tasks block above already claims, so keeping this would double it.)

  // ── Events ─────────────────────────────────────────────────────────────────
  // Only what's still ahead of you today. The Calendar owns the schedule; a
  // meeting you've already had is not attention.
  if (cfg.includeEvents) {
    // Recurrence is expanded into one timeline row per occurrence, so collapse
    // a series onto its sourceId before picking.
    const seenSeries = new Set<string>();
    for (const e of input.events || []) {
      if (!e?.id || (e.type && e.type !== "event")) continue;
      const date = String(e.date || "").slice(0, 10);
      if (date !== today) continue;
      const isBirthday = BIRTHDAY_RE.test(`${e.title || ""} ${e.category || ""}`);
      if (isBirthday && !cfg.includeBirthdays) continue;
      // All-day rows have no "still ahead" to speak of; timed ones must not
      // have started yet.
      if (!isBirthday) {
        if (!e.time || e.allDay) continue;
        if (String(e.time).slice(0, 5) < nowClock) continue;
      }
      const series = String(e.sourceId || e.id);
      if (seenSeries.has(series)) continue;
      seenSeries.add(series);
      claim({
        key: `event:${e.id}`,
        sourceKey: `event:${series}`,
        kind: "event",
        title: e.title || "Event",
        reason: isBirthday ? "Today" : `At ${e.time}`,
        tier: "immediate",
        daysUntil: 0,
        score: urgencyScore(0) + 40,
        href: "/calendar",
        action: { kind: "open", label: "Open" },
      });
    }
  }

  // ── Goals (overdue / at-risk only) ─────────────────────────────────────────
  for (const g of input.goals || []) {
    if (!g?.id) continue;
    const status = String(g.status || "").toLowerCase();
    if (status === "completed" || status === "abandoned") continue;
    const du = daysBetween(today, g.deadline);
    if (du == null) continue;
    const pct = Number(g.target) > 0 ? ((Number(g.current) || 0) / Number(g.target)) * 100 : 0;
    const overdue = du < 0 && pct < 100;
    const atRisk = du >= 0 && du <= 14 && pct < 50;
    if (!overdue && !atRisk) continue;
    claim({
      key: `goal:${g.id}`,
      sourceKey: `goal:${g.id}`,
      kind: "goal",
      title: g.title || "Goal",
      reason: overdue ? `${Math.abs(du)}d overdue · ${Math.round(pct)}%` : `Due ${dayLabel(du)} · ${Math.round(pct)}%`,
      tier: tierOf(du),
      daysUntil: du,
      score: urgencyScore(du) + (overdue ? 120 : 60),
      href: "/goals",
      action: { kind: "open", label: "Open" },
    });
  }

  // ── Notifications, LAST ────────────────────────────────────────────────────
  // Everything above has already claimed its key, so a notification derived
  // from one of those records is dropped here. What survives is what has no
  // other representation on this surface: custom/AI-raised items and streak
  // milestones. (Profile-field expirations used to belong on that list, back
  // when notification-service was the only thing that scanned profile.fields.
  // The Date Rule engine scans them now, so those rows claim their record above
  // and this pass correctly skips them.)
  {
    const dismissed = new Set(input.dismissedNotificationIds || []);
    for (const n of input.notifications || []) {
      if (!n?.id || n.dismissed || dismissed.has(n.id)) continue;
      if (n.severity === "info") continue;   // info is bell material, not attention
      // A profile-field expiration identifies itself by the DATE, not by the
      // person: several of a person's dates can expire, and they are not one
      // another. The expirations pass above claims the same key.
      const sourceKey = n.entityType === "profile" && n.entityId && n.dueDate
          && String(n.type || "") === "document_expiring"
        ? profileExpirationClaimKey(n.entityId, n.dueDate)
        : n.entityType && n.entityId
          ? `${n.entityType}:${n.entityId}`
          : `notification:${n.id}`;
      if (claimed.has(sourceKey)) continue;  // ← the duplication fix
      const du = daysBetween(today, n.dueDate);
      const critical = n.severity === "critical";
      claim({
        key: `alert:${n.id}`,
        sourceKey,
        kind: "alert",
        title: n.title || "Alert",
        reason: n.message || (critical ? "Needs attention" : "Review"),
        tier: critical ? "immediate" : tierOf(du),
        daysUntil: du,
        score: urgencyScore(du) + (critical ? 100 : 40),
        href: n.entityType === "document" && n.entityId ? `/documents/${n.entityId}`
          : n.entityType === "profile" && n.entityId ? `/profiles/${n.entityId}`
          : n.entityType === "task" ? "/dashboard/tasks"
          : n.entityType === "habit" ? "/dashboard/habits"
          : n.entityType === "obligation" ? "/dashboard/obligations"
          : "/calendar",
        action: { kind: "dismiss", label: "Dismiss" },
      });
    }
  }

  // ── Threshold + rank ───────────────────────────────────────────────────────
  const minRank = TIER_RANK[cfg.minTier];
  const kept: AttentionItem[] = [];
  let suppressed = 0;
  for (const item of built) {
    if (TIER_RANK[item.tier] > minRank) { suppressed++; continue; }
    // The 8–30d band is where clutter lives: only things that actually cost
    // something if missed earn a slot that far out.
    if (item.tier === "upcoming" && !earnsUpcomingSlot(item, cfg)) { suppressed++; continue; }
    kept.push(item);
  }
  kept.sort((a, b) => b.score - a.score);

  const counts: Record<AttentionTier, number> = { immediate: 0, soon: 0, upcoming: 0 };
  for (const i of kept) counts[i.tier]++;

  return { items: kept, suppressed, counts };
}

/** Is this worth showing 8–30 days out, or is it just noise with a date? */
function earnsUpcomingSlot(item: AttentionItem, cfg: AttentionConfig): boolean {
  switch (item.kind) {
    case "document":
      // A passport matters a month out; a warranty card does not.
      //
      // A DUE date is the other thing that does: a citation, an invoice or a
      // filing deadline costs money or a penalty if it is missed, whatever the
      // document is called, so it earns the slot on what the date MEANS rather
      // than on whether the title happens to match a critical-document word.
      return CRITICAL_DOC.test(item.title) || DUE_KIND_RULE_TYPES.has(String(item.ruleType || ""));
    case "bill":
      return (item.amount ?? 0) >= cfg.upcomingMinBillAmount;
    case "task":
      // High priority is the only reason a task that far out is "attention".
      return item.score >= urgencyScore(item.daysUntil) + 100;
    case "goal":
    case "alert":
      return true;
    default:
      return false;
  }
}
