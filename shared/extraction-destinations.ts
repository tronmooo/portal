// shared/extraction-destinations.ts
// =============================================================================
// WHERE does an extracted piece of data go, and WHAT number is it?
// =============================================================================
//
// Why this file exists (user report, 2026-08-25, medical report + screenshot):
//
//   A clinic report printed  Height: 5 ft 7 in (170 cm)
//   and the app created a Height tracker whose only entry read  "5 in".
//
// Two independent failures produced that:
//
//   1. NO DESTINATION MODEL. Document extraction had exactly one destination —
//      "every ticked field becomes a key on profile.fields" — plus a hard-coded
//      25-key allowlist (chat.tsx TRACKABLE_PROFILE_KEYS) that decided which of
//      them could ALSO become a tracker. Creatinine, sodium, potassium, TSH,
//      respiratory rate and SpO2 were not on that list, so a full lab panel was
//      silently flattened into loose profile strings. A penicillin allergy, an
//      appendectomy and "Lungs clear bilaterally" landed the same way.
//
//   2. FOUR COMPETING VALUE PARSERS. The review UI carried its own anchored
//      regexes that understood "5'7\"" but not "5 ft 7 in", fell through to a
//      bare parseFloat (→ 5), and then GUESSED the unit from the field name
//      (→ "in"). Meanwhile shared/estimation-engine.ts already had a correct
//      ft/in/cm parser, and server/tracker-normalize.ts had a third one with no
//      inch unit at all.
//
// This module is the single answer to both. It is PURE (no I/O, no clock) so the
// server proposal, the review UI, and the confirm route all reach the same
// verdict, and so the behaviour is locked by tests/extraction-destinations.test.ts.
//
// It does NOT decide anything on its own authority: `suggestDestination` is a
// RECOMMENDATION. Every item carries `destinationOptions`, the user re-routes
// whatever they like in the review step, and the confirm route obeys the user.
// =============================================================================

import { parseHeightToCm, parseWeightToKg } from "./estimation-engine";
import { destinationsForFamily, matchConcept, type EntityFamily } from "./entity-shape";

// ─── Destinations ────────────────────────────────────────────────────────────

/**
 * Every place a piece of extracted data can land. These are the choices the
 * review UI offers, in the order it offers them.
 *
 * `profile_tracker` is not a hedge — it is one fact with two jobs. A height or a
 * weight is BOTH a current characteristic of the person (used by
 * shared/estimation-engine to size that person's calorie estimates) AND a point
 * in a time series. Splitting it into two rows would make the user tick the same
 * fact twice.
 */
export type ExtractionDestination =
  | "profile"          // structured profile field (DOB, gender, blood type)
  | "profile_tracker"  // profile field AND a time-series tracker (height, weight, BMI)
  | "tracker"          // tracker entry only (vitals, labs)
  | "allergy"          // profile.fields.allergies[]
  | "medication"       // medication/supplement tracker + profile.fields.medications[]
  | "medical_history"  // profile.fields.conditions[] / surgicalHistory[]
  | "note"             // a note artifact linked to the profile
  | "calendar"         // a calendar event
  | "task"             // a to-do
  | "ignore"           // document metadata / junk — written nowhere
  // ── Universal destinations (2026-08-25) ────────────────────────────────────
  // The ten above grew out of ONE document type — a clinic report — and a
  // property attribute, a policy term, a premium or a mortgagee had nowhere to
  // land but `profile`, which is why 75 rows of a declarations page arrived
  // flat on one profile. These are deliberately named for what they DO, not for
  // any document that produces them: a lease, a deed, a loan statement and an
  // insurance policy all reach `entity_field` and `obligation`.
  //
  // Appended, never reordered: DESTINATION_ORDER below still lists the medical
  // ten first, so an existing review pane renders exactly as it did.
  | "entity_field"       // a field on a property/vehicle/asset/liability profile
  | "entity_record"      // a namespaced group on a profile (`insurance.*`, `loan.*`)
  | "structured_append"  // a row appended to a JSONB array (coverages, holdings)
  | "obligation"         // a recurring commitment
  | "expense"            // a one-off ledger row
  | "income"             // a one-off or recurring receipt
  | "relationship_link"  // an edge between two records (owns, insured_by, finances)
  | "document_attach"    // this document, filed against an entity
  | "liability_payment"  // a payment recorded against an existing liability
  | "reference"          // kept on the document ON PURPOSE — must cause nothing
  // A consequence the engine understood and this app has nowhere to put. It is
  // shown, with its reason, and Save is disabled — because "this is a refund
  // and there is no refund record" is real information, and quietly filing it
  // as income instead would be a lie the user only discovers later.
  | "unsupported"
  // ── Appended 2026-08-27 ───────────────────────────────────────────────────
  // Two records the app has always had and extraction could never reach: a
  // journal entry (a dated thing that happened, with no mood attached to it)
  // and a habit (a repeating practice a document proposes — "take with food
  // twice daily", "service every 6 months"). Both are ordinary records, not
  // entities, so neither collides with rule 1.
  | "journal"
  | "habit";

export const ALL_DESTINATIONS: readonly ExtractionDestination[] = [
  "profile", "profile_tracker", "tracker", "allergy", "medication",
  "medical_history", "note", "calendar", "task", "ignore",
  "entity_field", "entity_record", "structured_append", "obligation",
  "expense", "income", "liability_payment", "relationship_link",
  "document_attach", "journal", "habit", "reference", "unsupported",
] as const;

/** Human labels for the review UI's group headers and dropdown. */
export const DESTINATION_LABEL: Record<ExtractionDestination, string> = {
  profile: "Profile data",
  profile_tracker: "Profile + tracker",
  tracker: "Tracker",
  allergy: "Allergies",
  medication: "Medications",
  medical_history: "Medical history",
  note: "Notes",
  calendar: "Calendar",
  task: "Task",
  ignore: "Ignore",
  entity_field: "Entity data",
  entity_record: "Entity record",
  structured_append: "Structured list",
  obligation: "Recurring obligation",
  expense: "Expense",
  income: "Income",
  relationship_link: "Relationship",
  document_attach: "Attach document",
  liability_payment: "Payment",
  journal: "Journal entry",
  habit: "Habit",
  reference: "Saved with document",
  unsupported: "No save destination",
};

/** Display order for the grouped review pane. */
export const DESTINATION_ORDER: readonly ExtractionDestination[] = [
  "profile", "profile_tracker", "tracker", "allergy", "medication",
  "medical_history", "note", "calendar", "task", "ignore",
  "entity_record", "entity_field", "structured_append", "obligation",
  "liability_payment", "expense", "income", "relationship_link",
  "document_attach", "journal", "habit", "reference", "unsupported",
] as const;

// ─── The unified review item ─────────────────────────────────────────────────

/**
 * One row in the review pane. The server proposes; the user disposes.
 *
 * `source` records WHERE the item came from so the confirm route can reconstruct
 * the right payload shape when the user leaves the destination alone — and so a
 * re-routed item (an allergy the user sends to Notes) is still writable.
 */
export interface ExtractionItem {
  /** Stable within one extraction; the UI keys rows on it. */
  id: string;
  /** Field key for profile writes ("dateOfBirth"), or a slug for prose items. */
  key: string;
  /** What the user reads ("Blood Pressure", "Penicillin"). */
  label: string;
  /** The value as printed, editable in the review pane. */
  value: any;
  /** Secondary line ("Rash", "10 mg — once daily as needed"). */
  detail?: string;
  destination: ExtractionDestination;
  /** Which destinations this item may be re-routed to. */
  destinationOptions: ExtractionDestination[];
  selected: boolean;
  source: "field" | "tracker" | "allergy" | "medication" | "condition" | "surgery" | "note" | "followup";
  /** Set for tracker-bound items: the canonical tracker to write to. */
  trackerName?: string;
  unit?: string;
  category?: string;
  /** Parsed numeric values, when the item is a measurement. */
  values?: Record<string, number>;
  /** Normalized YYYY-MM-DD, when the item is a date. */
  date?: string;
  /** Structured payload for allergy/medication/condition/surgery/note items. */
  payload?: Record<string, any>;

  // ── Semantic layer (2026-08-25) ────────────────────────────────────────────
  // Filled in by shared/extraction-actions.ts AFTER the reasoning stage, never
  // by `buildExtractionItems` below — which is why every one of them is
  // optional and why nothing that constructs an ExtractionItem today had to
  // change. A row that carries none of these behaves exactly as it always has.
  /** What this fact IS (a fact can be several things at once). */
  roles?: string[];
  /** Entity ref of WHO/WHAT it is about. Resolved to a record by the planner. */
  subjectRef?: string;
  /** The semantic fact this raw row was read into. */
  factId?: string;
  /** Which proposed actions cite this row as evidence. */
  actionIds?: string[];
  /** "→ Create recurring obligation" — what the review row prints. */
  actionLabel?: string;
  /**
   * The record this row's DATA belongs to, resolved by the planner rather than
   * by whichever profile was picked at upload. Lets the review say
   * "John Doe → Health" per row, and scopes tracker matching to the right owner.
   */
  ownerProfileId?: string;
  ownerName?: string;
  /**
   * The section of `profile.fields` this belongs in ("insurance", "loan",
   * "housing"). Set when the field is a concept that lives in one — which is
   * how an agent's phone number stays attached to the policy on the house
   * instead of becoming the house's phone number.
   */
  group?: string;
}

// ─── Health metric registry ──────────────────────────────────────────────────

export interface HealthMetric {
  id: string;
  /** Matched against the NORMALIZED key/label (lowercase, alphanumerics only). */
  match: RegExp;
  /** Canonical tracker name — "Hemoglobin A1C" and "A1C" resolve to one tracker. */
  trackerName: string;
  /** Canonical unit. Declared explicitly so shared/tracker-units.ts precedence #1
   *  (the field's own unit) wins — its FIELD_UNIT table would otherwise map
   *  sodium and cholesterol to grams. */
  unit: string;
  category: string;
  /** True when the value is ALSO a current characteristic of the person. */
  profileField?: string;
  /** Multi-component measurements (blood pressure) name their value keys. */
  components?: string[];
}

/**
 * ORDER MATTERS — specific before generic. "Total Cholesterol" must be tested
 * before "cholesterol", and "hemoglobinA1c" before any "hemoglobin".
 */
export const HEALTH_METRICS: readonly HealthMetric[] = [
  // Body characteristics — profile AND tracker.
  { id: "height", match: /^(height|heightinches|heightcm)$/, trackerName: "Height", unit: "in", category: "health", profileField: "height" },
  { id: "weight", match: /^(weight|bodyweight|weightlbs|weightkg)$/, trackerName: "Weight", unit: "lbs", category: "health", profileField: "weight" },
  { id: "bmi", match: /^(bmi|bodymassindex)$/, trackerName: "BMI", unit: "kg/m²", category: "health", profileField: "bmi" },

  // Vitals.
  { id: "bloodPressure", match: /(bloodpressure|^bp$|systolic|diastolic)/, trackerName: "Blood Pressure", unit: "mmHg", category: "health", components: ["systolic", "diastolic"] },
  { id: "heartRate", match: /(heartrate|^hr$|pulse|restingheartrate)/, trackerName: "Heart Rate", unit: "bpm", category: "health" },
  { id: "respiratoryRate", match: /(respiratoryrate|respirationrate|resprate|breathingrate|breathsperminute)/, trackerName: "Respiratory Rate", unit: "breaths/min", category: "health" },
  { id: "temperature", match: /(bodytemperature|^temperature$|^temp$)/, trackerName: "Temperature", unit: "°F", category: "health" },
  { id: "oxygenSaturation", match: /(oxygensaturation|^spo2$|o2saturation|o2sat|pulseox)/, trackerName: "Oxygen Saturation", unit: "%", category: "health" },

  // Labs — specific first.
  { id: "a1c", match: /(hemoglobina1c|glycatedhemoglobin|hba1c|^a1c$)/, trackerName: "Hemoglobin A1C", unit: "%", category: "health" },
  { id: "totalCholesterol", match: /(totalcholesterol|cholesteroltotal)/, trackerName: "Total Cholesterol", unit: "mg/dL", category: "health" },
  { id: "ldl", match: /(ldlcholesterol|^ldl$)/, trackerName: "LDL Cholesterol", unit: "mg/dL", category: "health" },
  { id: "hdl", match: /(hdlcholesterol|^hdl$)/, trackerName: "HDL Cholesterol", unit: "mg/dL", category: "health" },
  { id: "triglycerides", match: /(triglycerides?)/, trackerName: "Triglycerides", unit: "mg/dL", category: "health" },
  { id: "glucose", match: /(fastingglucose|bloodglucose|bloodsugar|^glucose$|glucosefasting)/, trackerName: "Blood Glucose", unit: "mg/dL", category: "health" },
  { id: "creatinine", match: /(creatinine)/, trackerName: "Creatinine", unit: "mg/dL", category: "health" },
  { id: "sodium", match: /(^sodium$|serumsodium)/, trackerName: "Sodium", unit: "mmol/L", category: "health" },
  { id: "potassium", match: /(^potassium$|serumpotassium)/, trackerName: "Potassium", unit: "mmol/L", category: "health" },
  { id: "tsh", match: /(^tsh$|thyroidstimulatinghormone)/, trackerName: "TSH", unit: "mIU/L", category: "health" },
  { id: "vitaminD", match: /(vitamind\b|vitamind25|hydroxyvitamind|^vitd$)/, trackerName: "Vitamin D", unit: "ng/mL", category: "health" },
  // Generic cholesterol LAST so it never steals LDL/HDL/Total.
  { id: "cholesterol", match: /(cholesterol)/, trackerName: "Total Cholesterol", unit: "mg/dL", category: "health" },
] as const;

const normKey = (s: unknown) => String(s ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");

/** Which health metric (if any) does this field key/label name? */
export function matchHealthMetric(keyOrLabel: string | null | undefined): HealthMetric | null {
  const n = normKey(keyOrLabel);
  if (!n) return null;
  for (const m of HEALTH_METRICS) if (m.match.test(n)) return m;
  return null;
}

// ─── Measurement parsing ─────────────────────────────────────────────────────

export interface ParsedMeasurement {
  /** Field name → number, ready for a tracker entry. */
  values: Record<string, number>;
  /** The unit the numbers are in. */
  unit: string;
}

/**
 * A document that prints two forms of the same measurement prints the PRIMARY
 * one first and the conversion in parentheses: "5 ft 7 in (170 cm)",
 * "300 lb (136.1 kg)", "98.4 °F (36.9 °C)". Keep the primary; the parenthetical
 * is the same fact in another unit and re-parsing it only invites picking the
 * wrong one.
 */
function primaryForm(raw: string): string {
  const cut = raw.indexOf("(");
  return (cut > 0 ? raw.slice(0, cut) : raw).trim();
}

// Longest-first, and the tail is a NOT-A-LETTER lookahead rather than \b: a
// word boundary sits between the "kg" and the "/" of "kg/m²", so a trailing \b
// let the shorter alternative win and a BMI of 47.0 kg/m² came back as 47 kg.
const UNIT_TOKEN = /(kg\/m²|kg\/m2|mg\/dl|mmol\/l|miu\/l|mcg\/dl|ng\/ml|g\/dl|mmhg|breaths?\/min|bpm|lbs?|pounds?|kilograms?|kgs?|inches|inch|in|cm|feet|ft|°?f|°?c|%|iu|mg|mcg|ml)(?![a-z])/i;

/** Canonical spelling for a unit token as printed on a document. */
function canonMeasurementUnit(u: string | null | undefined): string {
  const t = String(u ?? "").trim().toLowerCase().replace(/\s+/g, "");
  if (!t) return "";
  if (t === "mg/dl") return "mg/dL";
  if (t === "mmol/l") return "mmol/L";
  if (t === "miu/l") return "mIU/L";
  if (t === "ng/ml") return "ng/mL";
  if (t === "g/dl") return "g/dL";
  if (t === "mcg/dl") return "mcg/dL";
  if (t === "mmhg") return "mmHg";
  if (t === "kg/m2" || t === "kg/m²") return "kg/m²";
  if (/^breaths?\/min$/.test(t)) return "breaths/min";
  if (t === "bpm") return "bpm";
  if (t === "lb" || t === "lbs" || t === "pound" || t === "pounds") return "lbs";
  if (t === "kg" || t === "kgs" || t === "kilogram" || t === "kilograms") return "kg";
  if (t === "in" || t === "inch" || t === "inches" || t === '"') return "in";
  if (t === "cm") return "cm";
  if (t === "ft" || t === "feet" || t === "'") return "ft";
  if (t === "f" || t === "°f") return "°F";
  if (t === "c" || t === "°c") return "°C";
  if (t === "%") return "%";
  return u ? String(u).trim() : "";
}

const CM_PER_IN = 2.54;

/**
 * Parse a printed measurement into numbers plus a unit, or null when there is no
 * number to be had.
 *
 * THE RULE THAT MATTERS: this function never invents a unit. If it cannot read a
 * unit off the value and the metric does not declare one, it returns the number
 * with an empty unit. The old code's "no unit? guess one from the field name"
 * step is exactly how 5 (from "5 ft 7 in") became "5 in".
 *
 *   "5 ft 7 in (170 cm)"  → { values: { value: 67 },                     unit: "in"   }
 *   "300 lb (136.1 kg)"   → { values: { value: 300 },                    unit: "lbs"  }
 *   "138/86 mmHg"         → { values: { systolic: 138, diastolic: 86 },  unit: "mmHg" }
 *   "98.4 °F (36.9 °C)"   → { values: { value: 98.4 },                   unit: "°F"   }
 *   "5.8%"                → { values: { value: 5.8 },                    unit: "%"    }
 */
export function parseMeasurement(raw: unknown, metric?: HealthMetric | null): ParsedMeasurement | null {
  if (raw === null || raw === undefined) return null;

  // Already-structured values (the model can emit {systolic, diastolic}).
  if (typeof raw === "object" && !Array.isArray(raw)) {
    const values: Record<string, number> = {};
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      const n = Number(v);
      if (isFinite(n)) values[k] = n;
    }
    return Object.keys(values).length ? { values, unit: metric?.unit ?? "" } : null;
  }

  if (typeof raw === "number") {
    return isFinite(raw) ? { values: { value: raw }, unit: metric?.unit ?? "" } : null;
  }

  const s = primaryForm(String(raw).trim());
  if (!s) return null;

  // ── Blood pressure: "138/86", "138 / 86 mmHg" ──
  const bp = s.match(/^(\d{2,3})\s*\/\s*(\d{2,3})/);
  if (bp && (!metric || metric.id === "bloodPressure")) {
    return { values: { systolic: Number(bp[1]), diastolic: Number(bp[2]) }, unit: "mmHg" };
  }

  // ── Height: delegate to the ONE correct ft/in/cm parser and report inches ──
  // parseHeightToCm understands 5'7", 5 ft 7, 5 feet 7 in, 67 in and 170 cm.
  if (metric?.id === "height" || /\d\s*(?:'|ft|feet|foot)/i.test(s)) {
    const cm = parseHeightToCm(s);
    if (cm != null && isFinite(cm)) {
      return { values: { value: Math.round((cm / CM_PER_IN) * 10) / 10 }, unit: "in" };
    }
  }

  // ── Weight: keep the printed unit, but let the shared parser read the number ──
  if (metric?.id === "weight") {
    const um = s.match(UNIT_TOKEN);
    const printed = canonMeasurementUnit(um?.[1]);
    if (printed === "kg") {
      const kg = parseWeightToKg(s);
      if (kg != null && isFinite(kg)) return { values: { value: Math.round(kg * 10) / 10 }, unit: "kg" };
    }
    const num = s.match(/-?\d+(?:\.\d+)?/);
    if (num) return { values: { value: Number(num[0]) }, unit: printed || metric.unit };
    return null;
  }

  // ── Everything else: leading number + optional printed unit ──
  const num = s.match(/-?\d+(?:\.\d+)?/);
  if (!num) return null;
  const value = Number(num[0]);
  if (!isFinite(value)) return null;

  // Look for a unit AFTER the number only — "Vitamin D 27 ng/mL" must not read
  // the "D" as a unit, and a leading "$" is not a measurement anyway.
  const after = s.slice((num.index ?? 0) + num[0].length);
  const um = after.match(UNIT_TOKEN);
  const unit = canonMeasurementUnit(um?.[1]) || metric?.unit || "";

  return { values: { value }, unit };
}

// ─── Destination suggestion ──────────────────────────────────────────────────

/**
 * Pure document metadata. These describe the FILE, not the person, and were
 * already excluded from profile writes by a duplicate list in
 * server/routes.ts and server/ai-engine.ts — this is now the one copy.
 */
export const DOC_METADATA_KEYS: ReadonlySet<string> = new Set([
  "filename", "barcode", "signaturetype", "documenttitle", "reporttitle",
  "signedby", "electronicsignature", "electronicallysignedby", "facilityaddress",
  "organizationname", "npi", "npinumber", "providerphone", "clinicphone",
]);

/** Keys that name a person's stable characteristics — profile, never a tracker. */
const PROFILE_KEYS =
  /^(name|fullname|firstname|middlename|lastname|patientname|dateofbirth|dob|birthday|age|sex|gender|bloodtype|bloodgroup|email|phone|phonenumber|address|streetaddress|addressline1|addressline2|city|state|zip|zipcode|postalcode|country|relationship|emergencycontact|maritalstatus|occupation|nationality|ethnicity|preferredlanguage|insuranceprovider|memberid|policynumber)$/;

/** Keys whose value is a follow-up commitment rather than a fact about today. */
const FOLLOWUP_KEYS = /(followup|nextvisit|nextappointment|returnvisit|repeatlabs|recheck|nextduedate)/;

/** Keys that name narrative clinical prose. */
const NARRATIVE_KEYS =
  /(physicalexam|examsummary|examination|assessment|impression|plan|recommendation|clinicalnote|findings|observations|interpretation|conclusion|comments|summary|history|chiefcomplaint|reviewofsystems)/;

const DATE_KEYS = /(date|expir|renew|due|valid|issued|birth|appoint|scheduled)/;

export interface SuggestInput {
  key: string;
  label?: string;
  value?: unknown;
  /** True when the value already parsed as a real calendar date. */
  isDate?: boolean;
  /**
   * What the document is filed under. Without it the router behaves exactly as
   * it did before entity-awareness existed — everything it cannot place goes to
   * `profile`, which is where every field went when this module was written for
   * a clinic report.
   */
  family?: EntityFamily;
}

/**
 * The RECOMMENDED destination for an extracted field. Deterministic, and
 * deliberately conservative: anything it cannot place confidently goes to
 * `profile`, which is where every field went before this module existed.
 */
export function suggestDestination(input: SuggestInput): ExtractionDestination {
  const key = normKey(input.key);
  const label = normKey(input.label ?? input.key);
  const family = input.family;
  // A person and a pet have a profile in the sense this module was built for.
  // Everything else — a house, a car, a debt — has ENTITY data, and calling it
  // "Profile data" is how eight coverage lines and an agent's phone number
  // ended up looking like facts about a building.
  const isPersonal = !family || family === "person" || family === "pet";
  const fieldHome: ExtractionDestination = isPersonal ? "profile" : "entity_field";

  if (!key) return "ignore";
  if (DOC_METADATA_KEYS.has(key) || DOC_METADATA_KEYS.has(label)) return "ignore";

  // A concept this entity already has a name for goes to its own section — an
  // insurance policy number belongs to the policy on the house, not to the
  // house. Checked before the medical heuristics below so a non-person entity
  // never reaches them at all.
  if (family) {
    const concept = matchConcept(family, input.key, { insurance: true })
      ?? matchConcept(family, String(input.label ?? ""), { insurance: true });
    // A PERSON's recognised concepts stay on their profile. Their sections are
    // a display grouping the profile page already applies; re-routing blood
    // type into a nested `health` group would move data every medical surface
    // reads from the top level.
    if (concept) return isPersonal ? "profile" : (concept.group ? "entity_record" : fieldHome);
  }

  // The medical vocabulary applies to living things only.
  if (!isPersonal) {
    if (input.isDate || DATE_KEYS.test(key)) return "calendar";
    if (NARRATIVE_KEYS.test(key) || NARRATIVE_KEYS.test(label)) return "note";
    if (isProseValue(input.value)) return "note";
    return fieldHome;
  }

  // A person's own attributes beat every heuristic below: "bloodType: O+" is
  // profile data even though "blood" also appears in Blood Pressure.
  if (PROFILE_KEYS.test(key) || PROFILE_KEYS.test(label)) return "profile";

  const metric = matchHealthMetric(key) ?? matchHealthMetric(label);
  if (metric && parseMeasurement(input.value, metric)) {
    return metric.profileField ? "profile_tracker" : "tracker";
  }

  if (FOLLOWUP_KEYS.test(key) || FOLLOWUP_KEYS.test(label)) return "task";
  if (input.isDate || DATE_KEYS.test(key)) return "calendar";
  if (NARRATIVE_KEYS.test(key) || NARRATIVE_KEYS.test(label)) return "note";

  // Long prose is a note, not a profile field. A whole paragraph stored as
  // `fields.abdomen` is unreadable everywhere the profile is rendered.
  if (isProseValue(input.value)) return "note";

  return "profile";
}

// ─── Person profiles: a fact about the PERSON, or a fact about the DOCUMENT? ──
//
// Bug report 2026-09-17 (parking ticket): a citation belonging to "Sarah" was
// confirmed and its `dueDate` ended up as `fields.dueDate` on the user's OWN
// profile, so the Info page announced "DUE DATE 2026-09-25" as if it were a
// fact about Alex. Two things went wrong, and the helpers below are the one
// answer to each:
//
//   1. Every ticked scalar was written onto whichever profile was resolved.
//      That is right for an asset — a receipt's service date IS a fact about
//      the car — but a person is not a filing cabinet: a fine, a citation
//      number and a payment deadline describe the ticket, not the person.
//      `personFieldScope` says which is which. Document-scoped keys stay on
//      the document's extractedData, which is where shared/date-rules already
//      derives their calendar and Upcoming entries from.
//
//   2. When the document named a person nobody in the household matched, the
//      route fell back to the SELF profile. `personNameFields` is how the
//      route knows a document names somebody at all, so it can decline to
//      guess; `profileNamedBy` is the deterministic match it tries first.

/**
 * Keys whose VALUE is who the document is about. A parking ticket says
 * "violator", a policy "named insured", a report "patient" — the value is a
 * person's name, and the only thing to do with it is pick the profile.
 */
const PERSON_NAME_KEYS =
  /(^name$|fullname|firstname|lastname|givenname|surname|familyname|patient|holder|owner|insured|recipient|licensee|driver|violator|offender|registrant|applicant|customer|client|^member$|membername|subscriber|borrower|tenant|beneficiary|employee|student|guest|passenger|traveler|payer|payee|billto|issuedto|addressee|policyhold)/;

/**
 * Keys that contain one of the words above but name an organisation, a place
 * or a thing rather than a person. `providerName: PG&E` must not read as
 * "this bill names somebody", or a utility bill would never reach anyone.
 */
const NOT_A_PERSON_NAME_KEYS =
  /(company|organi[sz]ation|business|provider|bank|agency|agent|carrier|insurer|lender|institution|facility|clinic|hospital|pharmacy|vendor|merchant|store|dealer|shop|issuer|employer|school|manufacturer|brand|product|plan|street|file|document|report|item|city|state|county|country|user|login|drug|medication|test|lab|doctor|physician|prescriber|signed|court|officer|title|nick|middle)/;

/**
 * The name-bearing fields among a document's confirmed fields — the fields
 * that say WHO it is about. Empty when the document names nobody (a receipt,
 * a utility bill, a spec sheet), in which case the route may still fall back
 * to the self profile as it always has.
 */
export function personNameFields(
  fields: ReadonlyArray<{ key: string; value: unknown }>,
): Array<{ key: string; value: string }> {
  const out: Array<{ key: string; value: string }> = [];
  for (const f of fields) {
    const key = normKey(f?.key);
    if (!key) continue;
    if (DOC_METADATA_KEYS.has(key)) continue;
    if (!PERSON_NAME_KEYS.test(key)) continue;
    if (NOT_A_PERSON_NAME_KEYS.test(key)) continue;
    const value = unwrapValue(f.value);
    if (typeof value !== "string") continue;
    const v = value.trim();
    // A name is a few words — not a number, a date or a sentence.
    if (v.length < 2 || v.length > 80) continue;
    if (/\d{3,}/.test(v)) continue;
    if (v.split(/\s+/).length > 6) continue;
    out.push({ key: f.key, value: v });
  }
  return out;
}

/** True when the confirmed fields name a person (see personNameFields). */
export function namesAPerson(fields: ReadonlyArray<{ key: string; value: unknown }>): boolean {
  return personNameFields(fields).length > 0;
}

const nameTokens = (s: string): string[] =>
  String(s ?? "").toLowerCase().normalize("NFKD").replace(/[^a-z\s]/g, " ").split(/\s+/)
    // "Sarah J. Miller" vs "Sarah Miller": initials and honorifics do not decide.
    .filter((t) => t.length > 1 && !/^(mr|mrs|ms|dr|jr|sr|ii|iii|iv|the|of|and)$/.test(t));

/**
 * The ONE profile a document's name-bearing fields point at, decided without a
 * model: every word of the profile's name appears in a printed name (so
 * "Sarah Miller" matches "SARAH J MILLER" and "Miller, Sarah"), or a one-word
 * profile name equals a one-word printed name. Null when nothing matches —
 * and null, deliberately, when two profiles match the same printed name,
 * because guessing between two people is the mistake this exists to stop.
 */
export function profileNamedBy<P extends { id: string; name?: string | null }>(
  fields: ReadonlyArray<{ key: string; value: unknown }>,
  profiles: ReadonlyArray<P>,
): P | null {
  const printed = personNameFields(fields).map((f) => nameTokens(f.value)).filter((t) => t.length > 0);
  if (printed.length === 0) return null;
  // A licence prints the name as `firstName` + `lastName`; the union of every
  // printed word is what a two-word profile name is matched against.
  const everyWord = new Set(printed.flat());
  const matches = new Map<string, P>();
  for (const p of profiles) {
    const own = nameTokens(p.name ?? "");
    if (own.length === 0) continue;
    const hit = own.length >= 2
      ? own.every((w) => everyWord.has(w))
      : printed.some((words) => words.length === 1 && words[0] === own[0]);
    if (hit) matches.set(p.id, p);
  }
  if (matches.size !== 1) return null;
  return matches.values().next().value ?? null;
}

/**
 * Keys whose value describes the document's own transaction — what is owed,
 * by when, under which reference — rather than a lasting characteristic of a
 * person. They live on the document. Spelled out rather than "anything with a
 * number in it", because `licenseNumber` and `memberId` ARE about the person
 * (PROFILE_KEYS, which is checked first).
 */
const DOCUMENT_SCOPED_KEYS =
  /(due|amount|fine|fee$|fees|penalt|total|subtotal|balance|premium|deductible|copay|coinsurance|cost|price|charge|paid|payment|invoice|receipt|citation|ticket|violation|infraction|offen[cs]e|court|docket|case(number|no|id)|claim(number|no|id)|confirmation|reference(number|no|id)|order(number|no|id)|tracking|transaction|check(number|no)|accountnumber|accountno|acctno|acct$|routing|expir|renew|effective|maturity|issued|issuedate|servicedate|visitdate|reportdate|statementdate|billingdate|billdate|periodstart|periodend|term$|termlength|frequency|interest|apr$|rate$)/;

/**
 * Where a scalar field confirmed for a PERSON belongs.
 *
 * Conservative in the same direction as suggestDestination: a person's stable
 * attributes (PROFILE_KEYS) always reach the profile, the document's own
 * dates, amounts and reference numbers always stay on the document, and
 * anything neither list can place goes to the profile as it always did.
 * Assets are not routed through here at all — a car's service date IS a fact
 * about the car.
 */
export function personFieldScope(input: SuggestInput): "profile" | "document" {
  const key = normKey(input.key);
  const label = normKey(input.label ?? input.key);
  if (!key) return "document";
  if (DOC_METADATA_KEYS.has(key) || DOC_METADATA_KEYS.has(label)) return "document";
  // The person's own attributes beat every heuristic below — including
  // `policyNumber` and `memberId`, which name the person's OWN cover.
  if (PROFILE_KEYS.test(key) || PROFILE_KEYS.test(label)) return "profile";
  // A birthday or an anniversary is the person's date, whatever it is called.
  if (/(birth|anniversar|wedding)/.test(key)) return "profile";
  // "violator: Sarah Miller" says WHO the document is about; the link between
  // document and profile already records that.
  if (personNameFields([{ key: input.key, value: input.value ?? "x" }]).length > 0) return "document";
  if (DOCUMENT_SCOPED_KEYS.test(key) || DOCUMENT_SCOPED_KEYS.test(label)) return "document";
  const dest = suggestDestination({ ...input, family: "person" });
  if (dest === "calendar" || dest === "task" || dest === "ignore") return "document";
  return "profile";
}

/** `{value, confidence}` → value; anything else as is. */
function unwrapValue(v: unknown): unknown {
  return (v && typeof v === "object" && "value" in (v as any)) ? (v as any).value : v;
}

/** True when a value reads as a sentence rather than a datum. */
export function isProseValue(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const s = value.trim();
  if (s.length < 60) return false;
  return /\s/.test(s) && s.split(/\s+/).length >= 10;
}

/**
 * Which destinations may this item be re-routed to? Every item can always go to
 * a Note or be Ignored — those are the universal escape hatches. Measurements
 * additionally offer the tracker destinations, and structured medical items
 * offer their own homes.
 */
export function destinationOptionsFor(
  suggested: ExtractionDestination,
  hasMeasurement: boolean,
  hasDate: boolean,
  /**
   * What the document is filed under. Omit only when it genuinely is not known
   * — the options then fall back to the permissive set this function always
   * returned, so nothing that called it before this parameter existed changed.
   */
  family?: EntityFamily,
): ExtractionDestination[] {
  const opts = new Set<ExtractionDestination>([suggested, "note", "ignore"]);
  if (hasMeasurement) { opts.add("tracker"); opts.add("profile_tracker"); }
  if (hasDate) { opts.add("calendar"); opts.add("task"); }

  if (family) {
    // ENTITY-AWARE. A house was being offered Allergies, Medications and
    // Medical history for every field on its insurance policy (screenshot,
    // 2026-08-26), because this function added them unconditionally — the
    // destination vocabulary grew out of a clinic report and every document
    // since had been handed a patient's chart.
    //
    // What a field can MEAN depends on what the thing is. A person has a
    // medical history; a house has an insurance section and a mortgage.
    for (const d of destinationsForFamily(family)) opts.add(d);
    // Whatever was suggested stays offered even if the family table does not
    // list it: the router had a reason, and silently dropping the recommended
    // option would leave a row with no way back to where it started.
    opts.add(suggested);
    return ALL_DESTINATIONS.filter((d) => opts.has(d));
  }

  // No family known — the pre-entity-aware behaviour, unchanged.
  opts.add("profile");
  opts.add("allergy");
  opts.add("medication");
  opts.add("medical_history");
  return ALL_DESTINATIONS.filter((d) => opts.has(d));
}

// ─── Structured profile arrays ───────────────────────────────────────────────
//
// `profile.fields` is a JSONB blob, so these shapes are a convention rather than
// a table. They are declared here (not in schema.ts) because this module is what
// writes and dedupes them, and because every reader must agree on the key used
// for deduplication — a re-uploaded report must add nothing.

export interface ProfileAllergy {
  substance: string;
  reaction?: string;
  /** "medication" | "environmental" | "food" | "other" */
  type?: string;
  source?: string;
}

export interface ProfileMedication {
  name: string;
  dose?: string;
  frequency?: string;
  /** "as needed" prescriptions are NOT a daily schedule. */
  asNeeded?: boolean;
  /** "medication" | "supplement" */
  kind?: string;
  trackerId?: string;
  source?: string;
}

export interface ProfileCondition {
  name: string;
  /** "active" | "history" | "resolved" */
  status?: string;
  source?: string;
}

export interface ProfileSurgery {
  procedure: string;
  year?: number;
  source?: string;
}

const dedupeKey = (s: unknown) => String(s ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");

export function allergyKey(a: Partial<ProfileAllergy>): string { return dedupeKey(a.substance); }
export function medicationKey(m: Partial<ProfileMedication>): string { return dedupeKey(m.name); }
export function conditionKey(c: Partial<ProfileCondition>): string { return dedupeKey(c.name); }
export function surgeryKey(s: Partial<ProfileSurgery>): string {
  return `${dedupeKey(s.procedure)}|${s.year ?? ""}`;
}

/**
 * Merge structured records into an existing profile array, idempotently.
 *
 * Back-compat: `profile.fields.allergies` and `.medications` were free-text
 * STRINGS before this change (rendered by profile-detail's Emergency group). A
 * string is converted to a one-element record on the first structured write so
 * nothing the user typed is lost.
 *
 * Existing records win on conflict — a value the user edited is never clobbered
 * by a re-upload — but blank slots on an existing record are filled in.
 */
export function mergeStructuredRecords<T extends Record<string, any>>(
  existing: unknown,
  incoming: T[],
  keyOf: (x: Partial<T>) => string,
  fromLegacyString: (s: string) => T,
): T[] {
  const out: T[] = [];
  const index = new Map<string, number>();

  const push = (rec: T) => {
    const k = keyOf(rec);
    if (!k) return;
    const at = index.get(k);
    if (at === undefined) {
      index.set(k, out.length);
      out.push(rec);
      return;
    }
    // Fill blanks on the record already there; never overwrite a real value.
    const prior = out[at];
    for (const [field, v] of Object.entries(rec)) {
      if (v === null || v === undefined || v === "") continue;
      const cur = (prior as any)[field];
      if (cur === null || cur === undefined || cur === "") (prior as any)[field] = v;
    }
  };

  if (Array.isArray(existing)) {
    for (const rec of existing) if (rec && typeof rec === "object") push(rec as T);
  } else if (typeof existing === "string" && existing.trim()) {
    // Legacy free text: "Penicillin, Pollen, Dust" → three records.
    for (const part of existing.split(/[,;]/)) {
      const t = part.trim();
      if (t) push(fromLegacyString(t));
    }
  }

  for (const rec of incoming) push(rec);
  return out;
}

// ─── Building the review list ────────────────────────────────────────────────

export interface RawExtractedField {
  key: string;
  label: string;
  value: any;
  selected?: boolean;
  isDate?: boolean;
  category?: string;
  suggestedEvent?: string;
}

export interface RawTrackerEntry {
  trackerName?: string;
  values?: Record<string, any>;
  unit?: string;
  category?: string;
}

export interface BuildItemsInput {
  extractedFields: RawExtractedField[];
  trackerEntries?: RawTrackerEntry[];
  allergies?: any[];
  medications?: any[];
  conditions?: any[];
  surgicalHistory?: any[];
  clinicalNotes?: any[];
  followUps?: any[];
  /** "<documentType> <label>" — context for date classification. */
  docContext?: string;
  /**
   * The family of the record this document was filed under. Decides which
   * destinations are even offered and which concepts a field can be — a house
   * is never offered Allergies, and "Living Area" is recognised as square
   * footage only when we know we are looking at a property.
   */
  family?: EntityFamily;
  /** Normalizer for printed dates. Injected so this module stays dependency-light. */
  normalizeDate?: (v: unknown) => string | null;
}

const slug = (s: string) => String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

/**
 * Turn everything the extractor produced into ONE ordered list of review items,
 * each with a proposed destination.
 *
 * The old payload had three parallel shapes the UI rendered in three different
 * places (`extractedFields` in a table, `trackerEntries` in a checkbox list,
 * `pendingFinancial` in a third panel), which is why there was nowhere to put a
 * destination: a row's destination was implied by WHICH LIST it was in. One list
 * plus an explicit destination is what makes re-routing possible at all.
 *
 * `extractedFields` and `trackerEntries` are still returned unchanged on the
 * payload alongside this, so older chat messages keep rendering.
 */
export function buildExtractionItems(input: BuildItemsInput): ExtractionItem[] {
  const items: ExtractionItem[] = [];
  const seenTracker = new Set<string>();
  const usedIds = new Set<string>();

  const takeId = (base: string) => {
    let id = base || "item";
    let n = 2;
    while (usedIds.has(id)) id = `${base}-${n++}`;
    usedIds.add(id);
    return id;
  };

  // 1. Every extracted field.
  //
  // One fact, one row. Two spellings of the same field (dob / birthday /
  // dateOfBirth) collapse onto one canonical key via matchConcept, but that
  // alone left two ExtractionItems carrying the same key and the same value —
  // the "Birthday 1975-04-12" beside "date Of Birth 1975-04-12" the review
  // showed. Rows are therefore also deduped by (canonical key, value), keeping
  // the better-written label of the two.
  const byKeyValue = new Map<string, number>();
  const prettierLabel = (a: string, b: string) => {
    // A hand-written "Birthday" beats a camel-split "date Of Birth".
    const artifact = (s: string) => /^[a-z]/.test(s) || / [A-Z] /.test(s);
    if (artifact(a) && !artifact(b)) return b;
    return a;
  };
  const family = input.family;
  // Only a living thing has health metrics. Matching them on a house turned
  // "Total Policy Premium" into a tracker candidate more than once.
  const personal = !family || family === "person" || family === "pet";

  for (const f of input.extractedFields || []) {
    const metric = personal ? (matchHealthMetric(f.key) ?? matchHealthMetric(f.label)) : null;
    const measurement = metric ? parseMeasurement(f.value, metric) : null;
    const destination = suggestDestination({ key: f.key, label: f.label, value: f.value, isDate: f.isDate, family });
    const date = f.isDate && input.normalizeDate ? input.normalizeDate(f.value) : null;
    // The same fact under a third spelling should not become a third field.
    const concept = family ? matchConcept(family, f.key, { insurance: true })
      ?? matchConcept(family, f.label, { insurance: true }) : null;

    const item: ExtractionItem = {
      id: takeId(`field-${slug(f.key)}`),
      key: concept?.canonical ?? f.key,
      label: f.label,
      value: f.value,
      destination,
      destinationOptions: destinationOptionsFor(destination, !!measurement, !!date, family),
      // A field the router sends to the bin is not ticked by default. Everything
      // else keeps the extractor's own selected flag.
      selected: destination === "ignore" ? false : (f.selected ?? true),
      source: "field",
    };
    if (measurement && metric) {
      item.trackerName = metric.trackerName;
      item.unit = measurement.unit || metric.unit;
      item.category = metric.category;
      item.values = measurement.values;
      seenTracker.add(trackerDedupeKey(metric.trackerName));
    }
    if (date) item.date = date;
    if (concept?.group) item.group = concept.group;

    const dedupe = `${String(item.key).toLowerCase()}::${String(item.value).trim().toLowerCase()}`;
    const priorIndex = byKeyValue.get(dedupe);
    if (priorIndex != null && item.value !== "" && item.value != null) {
      const prior = items[priorIndex];
      prior.label = prettierLabel(prior.label, item.label);
      // The survivor inherits whatever the duplicate knew that it did not.
      if (!prior.date && item.date) prior.date = item.date;
      if (!prior.group && item.group) prior.group = item.group;
      if (!prior.trackerName && item.trackerName) {
        prior.trackerName = item.trackerName;
        prior.unit = item.unit;
        prior.category = item.category;
        prior.values = item.values;
      }
      prior.selected = prior.selected || item.selected;
      continue;
    }
    byKeyValue.set(dedupe, items.length);
    items.push(item);
  }

  // 2. Tracker entries the model proposed that no field already covers. A lab
  //    panel usually arrives BOTH ways; two rows for one measurement would mean
  //    two entries on the same tracker for the same reading.
  for (const t of input.trackerEntries || []) {
    const name = String(t.trackerName || "").trim();
    if (!name) continue;
    const metric = matchHealthMetric(name);
    const canonical = metric?.trackerName || humanizeTrackerName(name);
    if (seenTracker.has(trackerDedupeKey(canonical))) continue;
    seenTracker.add(trackerDedupeKey(canonical));

    const parsed = parseMeasurement(t.values, metric) ?? parseMeasurement((t.values || {}).value, metric);
    if (!parsed) continue;
    const unit = canonMeasurementUnit(t.unit) || parsed.unit || metric?.unit || "";
    items.push({
      id: takeId(`tracker-${slug(canonical)}`),
      key: slug(canonical),
      label: canonical,
      value: formatMeasurement(parsed.values, unit),
      destination: metric?.profileField ? "profile_tracker" : "tracker",
      destinationOptions: destinationOptionsFor("tracker", true, false),
      selected: true,
      source: "tracker",
      trackerName: canonical,
      unit,
      category: t.category || metric?.category || "health",
      values: parsed.values,
    });
  }

  // 3. Structured medical sections.
  for (const a of input.allergies || []) {
    const substance = String(a?.substance ?? a?.name ?? "").trim();
    if (!substance) continue;
    const reaction = String(a?.reaction ?? "").trim();
    items.push({
      id: takeId(`allergy-${slug(substance)}`),
      key: `allergy.${slug(substance)}`,
      label: substance,
      value: substance,
      detail: reaction || undefined,
      destination: "allergy",
      destinationOptions: destinationOptionsFor("allergy", false, false),
      selected: true,
      source: "allergy",
      payload: { substance, reaction: reaction || undefined, type: a?.type ? String(a.type) : undefined },
    });
  }

  for (const m of input.medications || []) {
    const name = String(m?.name ?? "").trim();
    if (!name) continue;
    const dose = String(m?.dose ?? m?.dosage ?? "").trim();
    const frequency = String(m?.frequency ?? "").trim();
    const asNeeded = m?.asNeeded === true || /as needed|\bprn\b/i.test(frequency);
    const detail = [dose, frequency].filter(Boolean).join(" — ") || undefined;
    items.push({
      id: takeId(`medication-${slug(name)}`),
      key: `medication.${slug(name)}`,
      label: name,
      value: name,
      detail,
      destination: "medication",
      destinationOptions: destinationOptionsFor("medication", false, false),
      selected: true,
      source: "medication",
      trackerName: name,
      category: "medication",
      payload: {
        name,
        dose: dose || undefined,
        frequency: frequency || undefined,
        asNeeded,
        kind: m?.kind ? String(m.kind) : undefined,
      },
    });
  }

  for (const c of input.conditions || []) {
    const name = String(c?.name ?? c?.condition ?? "").trim();
    if (!name) continue;
    const status = String(c?.status ?? "").trim();
    items.push({
      id: takeId(`condition-${slug(name)}`),
      key: `condition.${slug(name)}`,
      label: name,
      value: name,
      detail: status || undefined,
      destination: "medical_history",
      destinationOptions: destinationOptionsFor("medical_history", false, false),
      selected: true,
      source: "condition",
      payload: { name, status: status || undefined },
    });
  }

  for (const s of input.surgicalHistory || []) {
    const procedure = String(s?.procedure ?? s?.name ?? "").trim();
    if (!procedure) continue;
    const year = Number(s?.year);
    items.push({
      id: takeId(`surgery-${slug(procedure)}`),
      key: `surgery.${slug(procedure)}`,
      label: procedure,
      value: procedure,
      detail: isFinite(year) && year > 0 ? String(year) : undefined,
      destination: "medical_history",
      destinationOptions: destinationOptionsFor("medical_history", false, false),
      selected: true,
      source: "surgery",
      payload: { procedure, year: isFinite(year) && year > 0 ? year : undefined },
    });
  }

  for (const n of input.clinicalNotes || []) {
    const body = String(n?.body ?? n?.content ?? "").trim();
    if (!body) continue;
    const title = String(n?.title ?? "").trim() || "Clinical note";
    items.push({
      id: takeId(`note-${slug(title)}`),
      key: `note.${slug(title)}`,
      label: title,
      value: body,
      destination: "note",
      destinationOptions: destinationOptionsFor("note", false, false),
      selected: true,
      source: "note",
      payload: { title, body },
    });
  }

  for (const f of input.followUps || []) {
    const label = String(f?.label ?? f?.title ?? "").trim();
    if (!label) continue;
    const date = input.normalizeDate ? input.normalizeDate(f?.date) : (f?.date ? String(f.date) : null);
    if (!date) continue;
    const kind = String(f?.kind ?? "").toLowerCase();
    const destination: ExtractionDestination = kind === "appointment" ? "calendar" : "task";
    items.push({
      id: takeId(`followup-${slug(label)}`),
      key: `followup.${slug(label)}`,
      label,
      value: date,
      date,
      destination,
      destinationOptions: destinationOptionsFor(destination, false, true),
      selected: true,
      source: "followup",
      payload: { title: label, date },
    });
  }

  return items;
}

/** "blood_pressure" → "Blood Pressure". */
export function humanizeTrackerName(name: string): string {
  return String(name || "")
    .replace(/[_-]+/g, " ")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

/** Loose key for "is this the same tracker?" within one extraction. */
function trackerDedupeKey(name: string): string {
  return normKey(name);
}

/** "138/86 mmHg", "67 in" — what the review row shows for a parsed measurement. */
export function formatMeasurement(values: Record<string, number>, unit?: string): string {
  const keys = Object.keys(values || {});
  if (keys.length === 0) return "";
  const u = unit ? ` ${unit}` : "";
  if ("systolic" in values && "diastolic" in values) {
    return `${values.systolic}/${values.diastolic}${u}`;
  }
  if (keys.length === 1) return `${values[keys[0]]}${u}`;
  return keys.map((k) => `${k} ${values[k]}`).join(", ") + u;
}
