/**
 * "Sarah and I both played soccer" is TWO entries, and they are not copies of
 * each other.
 *
 * Reported 2026-09-02, twice. The first fix told the model to write one entry
 * per participant; guidance is not a guarantee, and the user was explicit that
 * there must be two records — "one for Sarah and one for [me] and they're
 * completely different from each other because they're two different entries
 * dealing with two different people".
 *
 * So the fan-out is deterministic now. This module plans it: given the joint
 * subjects in the message and the tracker entries the turn actually wrote, it
 * returns the writes that are MISSING — one per participant who has no entry
 * for that activity yet. A participant the model already logged is never
 * planned again, so the fan-out can only ever fill gaps, never double-log.
 *
 * The planned values are deliberately NOT a verbatim copy. Everything that
 * depends on whose body did the activity — calories burned, steps, heart rate,
 * pace — is stripped, because the server's enrichment recomputes those from
 * the target profile's own weight, height and history (see the enrichment
 * branch in server/ai-engine.ts, which uses targetProfileId's fields and only
 * ever fills fields that are absent). What the participants genuinely shared —
 * the activity, its duration, its intensity, a distance they covered
 * together — carries over. That is what makes the two entries different
 * records about two different people rather than one record written twice.
 *
 * Pure and dependency-light so the contract tests can pin it.
 */
import { clausesForWrite, writeDescriptor, type AttributionPlan, type AttributionProfile } from "./profile-attribution";

/** A tracker entry this turn already wrote. */
export interface FanoutWrite {
  /** The tracker name the tool was ASKED for ("Soccer"). */
  trackerName: string;
  /** Profile the entry landed on; null/undefined means the user's own. */
  profileId?: string | null;
  values: Record<string, any>;
}

export interface FanoutParticipant {
  id: string;
  name: string;
  /** Body weight in kg, when the profile records one. Used to scale the
   *  energy cost of the shared activity onto this person. */
  weightKg?: number | null;
}

export interface PlannedFanout {
  trackerName: string;
  /** Participant NAME — the tool resolves the profile from it. */
  forProfile: string;
  participantId: string;
  values: Record<string, any>;
  /** The clause that named this shared activity, for the log line. */
  clause: string;
}

/**
 * Fields whose value belongs to ONE person's body and must be recomputed for
 * the other participant rather than copied. `calories` is deliberately absent:
 * on a Nutrition entry it is the food's calories, which two people eating the
 * same dish genuinely share, and stripping it would leave a blank row.
 */
const PERSON_DERIVED = new Set([
  "caloriesburned", "calories_burned", "caloriesburnt",
  "steps", "stepcount", "step_count",
  // A body measurement is one body's — never copied onto the other person.
  "weight", "bodyweight", "body_weight", "bmi", "bodyfat", "body_fat", "bodyfatpct",
  "speedmph", "pace", "paceminutespermile",
  "heartrate", "avgheartrate", "heart_rate", "maxheartrate",
  "_enrichment",
  // The model's note is written from the logging user's point of view
  // ("played with Sarah this afternoon") and is simply wrong on Sarah's row.
  "_notes",
]);

/**
 * Trackers whose entries describe ONE body: a weigh-in, a blood pressure, a
 * glucose reading. Two people can share a run, a pizza or a bottle of water
 * each; they cannot share a weigh-in, so a measurement is never copied.
 */
const BODY_MEASUREMENT_RE = /\b(weight|weigh|bmi|body\s*fat|blood\s*pressure|\bbp\b|glucose|blood\s*sugar|heart\s*rate|resting\s*hr|hrv|temperature)\b/i;
export function isBodyMeasurementTracker(trackerName: string | null | undefined): boolean {
  return BODY_MEASUREMENT_RE.test(String(trackerName || ""));
}

/** "We split a pizza", "shared one bottle": one thing between them, not one EACH. */
const DIVIDED_RE = /\b(split|shared?\s+(?:a|an|one|the)|half|halves|between\s+us)\b/i;

function numeric(v: any): number | null {
  const n = typeof v === "number" ? v : parseFloat(String(v ?? "").replace(/[^0-9.-]/g, ""));
  return Number.isFinite(n) ? n : null;
}

/**
 * The same activity costs a heavier person more energy. The server's own
 * estimator already models this as MET x weight x hours, so scaling the
 * template's burn by the weight ratio is that formula with everything but
 * weight held constant — the honest way to carry one participant's number
 * onto another. Without both weights there is nothing to scale by, and an
 * invented number would be worse than an absent one: the field is left off
 * and the entry still records what was actually shared.
 */
function scaledCaloriesBurned(
  template: Record<string, any>,
  source: FanoutParticipant | undefined,
  target: FanoutParticipant,
): number | null {
  const burned = numeric(template.caloriesBurned ?? template.calories_burned ?? template.caloriesBurnt);
  if (burned == null || burned <= 0) return null;
  const from = source?.weightKg;
  const to = target.weightKg;
  if (!from || !to || from <= 0 || to <= 0) return null;
  return Math.round(burned * (to / from));
}

function shareableValues(values: Record<string, any>): Record<string, any> {
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(values || {})) {
    if (PERSON_DERIVED.has(k.toLowerCase())) continue;
    out[k] = v;
  }
  return out;
}

/**
 * The entries a shared activity still needs.
 *
 * The clauses and their owners are shared/profile-attribution's reading of the
 * message — the one reading every AI door uses. A write is matched to the
 * clause it records by its own words (tracker, item); a clause with two or
 * more owners that has an entry for some of them gets one for each of the
 * rest. A participant already logged is never planned again, so this only
 * ever fills gaps. `participant` returns the profile for an id (weight for the
 * energy scaling), or null to skip that person.
 */
export function planSharedActivityFanout(opts: {
  plan: AttributionPlan;
  writes: FanoutWrite[];
  participant: (id: string) => FanoutParticipant | null;
  /** Every profile, so a person's name in the message is not read as the activity. */
  profiles?: ReadonlyArray<AttributionProfile>;
}): PlannedFanout[] {
  const { plan, writes, participant } = opts;
  if (!writes.length) return [];
  const nameWords = new Set<string>();
  for (const p of opts.profiles || []) for (const w of String(p.name || "").toLowerCase().split(/\s+/)) if (w) nameWords.add(w);
  const selfId = plan.self?.id || "";

  const planned: PlannedFanout[] = [];
  const claimed = new Set<string>();
  for (const clause of plan.clauses) {
    if (!clause.shared || clause.ambiguous) continue;
    const sources = writes.filter((w) => {
      if (isBodyMeasurementTracker(w.trackerName)) return false;
      const desc = writeDescriptor({ trackerName: w.trackerName, values: w.values });
      return clausesForWrite(plan, desc, nameWords).includes(clause);
    });
    if (sources.length === 0) continue;
    // "We split a pizza" is one pizza between two: what each person had is
    // not known, so no intake is copied. An activity they did together is.
    if (DIVIDED_RE.test(clause.text) && sources.every((w) => /nutrition|food|meal|diet|calorie|hydration|water|drink/i.test(w.trackerName))) continue;
    // One template per distinct thing recorded (a pizza AND a soda in one clause).
    const byThing = new Map<string, FanoutWrite[]>();
    for (const w of sources) {
      const key = `${w.trackerName.toLowerCase()}::${String(w.values?.item ?? w.values?.food ?? "").toLowerCase()}`;
      byThing.set(key, [...(byThing.get(key) || []), w]);
    }
    for (const [thing, group] of Array.from(byThing.entries())) {
      const template = group[0];
      const covered = new Set(group.map((w) => w.profileId || selfId).filter(Boolean));
      const sourceParticipant = participant(template.profileId || selfId) || undefined;
      for (const id of clause.ownerIds) {
        if (covered.has(id)) continue;
        const key = `${thing}::${id}`;
        if (claimed.has(key)) continue;
        claimed.add(key);
        const p = participant(id);
        if (!p) continue;
        const values = shareableValues(template.values);
        const burned = scaledCaloriesBurned(template.values, sourceParticipant, p);
        if (burned != null) values.caloriesBurned = burned;
        planned.push({ trackerName: template.trackerName, forProfile: p.name, participantId: p.id, values, clause: clause.text });
      }
    }
  }
  return planned;
}
