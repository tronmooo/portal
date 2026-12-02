// A request that names several things to set up is done only when EACH of
// them was done (owner, 2026-12-02: "When a user requests an asset, financing,
// insurance, and a recurring maintenance task in a single message, the AI must
// execute and verify every requested action individually. It must never
// report the entire request as successful when only the asset was created.")
//
// Pure. `requestedAssetParts` reads the person's message into the parts it
// asks for around an asset; `missingAssetParts` checks each part against the
// calls that COMPLETED this turn (a call that answered with an error is not a
// completion). The chat loop gives the model one more round naming exactly
// what is missing; whatever is still missing after it is stated in the reply,
// never covered by a success line.

export type AssetPartKind = "asset" | "financing" | "insurance" | "operating" | "recurring_task" | "income";

export interface AssetPart {
  kind: AssetPartKind;
  /** What the person said it is, for the instruction and the reply. */
  label: string;
  /** The part must also be LINKED to the asset (financing, insurance, operating, income). */
  mustLink: boolean;
}

export interface CoverageCall {
  tool: string;
  input: Record<string, any>;
  result: any;
}

const ASSET_NOUN =
  /\b(motorcycle|motorbike|dirt bike|scooter|car|truck|suv|van|minivan|sedan|pickup|jeep|tesla|vehicle|boat|yacht|jet ?ski|rv|camper|trailer|atv|house|home|condo|apartment|townhouse|property|duplex|cabin|land|lot|building|rental property|tractor|mower|equipment|machine|generator|piano|e-?bike|bike)\b/i;
const ACQUIRE =
  /\b(bought|buy|purchased|purchase|got|getting|picked up|acquired|add(?:ed)?|new|leased|financed|own|track)\b/i;

const FINANCING = /\b(financ\w*|loan|mortgage|heloc|lien|borrowed|apr|interest rate|\d+(?:\.\d+)?\s?%|down payment|monthly payments? of|payments? of \$?\d)/i;
const INSURANCE = /\b(insur\w*|insured|policy|premium|coverage)\b/i;
const OPERATING = /\b(registration|subscription|maintenance plan|service plan|warranty|storage|parking|hoa|tags?\s+renewal|roadside)\b/i;
const TASK_WORDS = /\b(maintenance|maintain|oil change|change the oil|service|servicing|tune.?up|inspect\w*|wash|clean|rotate|lube|lubricat\w*|chain|check|replace|filter|winteriz\w*|detail|mow|flush)\b/i;
const CADENCE = /\b(every\s+(?:\d+|other|two|three|four|five|six|twelve)?\s*(?:day|week|month|year|mile|km|hour)s?|daily|weekly|monthly|quarterly|yearly|annually|twice a year|each (?:month|year|week)|remind me)\b/i;
const INCOME = /\b(rent(?:ing)? it out|rental income|rent of \$|tenants? pays?|earns?|revenue|income from it|makes? \$\d)/i;

/** Split a message into clauses so a cadence or a price belongs to its own part. */
function clauses(message: string): string[] {
  return String(message || "")
    .split(/(?<=[.;!?])\s+|\s*\n+\s*|,\s*(?:and\s+)?|\s+and\s+(?=(?:i|it|the|a|an|my|set|add|create|remind|also|then|insur|financ|get|put|track|schedule)\b)|\s+plus\s+|\s+also\s+/i)
    .map((c) => c.trim())
    .filter(Boolean);
}

/**
 * The parts a message asks for around an asset. Empty unless the message names
 * an asset AND at least one more part: a single request is not a bundle.
 */
export function requestedAssetParts(message: string): AssetPart[] {
  const text = String(message || "");
  if (!text.trim()) return [];
  const noun = text.match(ASSET_NOUN);
  if (!noun) return [];
  // A question about an asset is not a request to set one up.
  if (/^\s*(what|how|which|when|why|is|are|do|does|did|can|could|should|show|list)\b/i.test(text) && /\?\s*$/.test(text)) return [];
  const parts: AssetPart[] = [];
  const name = noun[1].toLowerCase();
  const cls = clauses(text);
  if (ACQUIRE.test(text)) parts.push({ kind: "asset", label: `the ${name}`, mustLink: false });
  if (cls.some((c) => FINANCING.test(c) && !INSURANCE.test(c))) parts.push({ kind: "financing", label: "the financing (loan)", mustLink: true });
  if (cls.some((c) => INSURANCE.test(c))) parts.push({ kind: "insurance", label: "the insurance", mustLink: true });
  const op = cls.find((c) => OPERATING.test(c) && !INSURANCE.test(c) && !(TASK_WORDS.test(c) && CADENCE.test(c) && !/\$\s?\d/.test(c)));
  if (op) parts.push({ kind: "operating", label: (op.match(OPERATING)?.[1] || "the recurring cost").toLowerCase(), mustLink: true });
  const task = cls.find((c) => TASK_WORDS.test(c) && CADENCE.test(c) && !INSURANCE.test(c) && !(FINANCING.test(c) && /\$\s?\d/.test(c)));
  if (task) parts.push({ kind: "recurring_task", label: `the recurring task (${(task.match(TASK_WORDS)?.[1] || "maintenance").toLowerCase()})`, mustLink: false });
  if (cls.some((c) => INCOME.test(c))) parts.push({ kind: "income", label: "the income it brings in", mustLink: true });
  const nonAsset = parts.filter((p) => p.kind !== "asset");
  return nonAsset.length >= 1 && parts.length >= 2 ? parts : [];
}

const text = (v: unknown) => String(v ?? "").toLowerCase();
const ok = (c: CoverageCall) => c.result && !c.result.error && c.result.success !== false;
const isAssetProfileCreate = (c: CoverageCall) =>
  (c.tool === "create_profile" || c.tool === "create_asset") && ok(c)
  && !/^(person|self|pet|liability|loan|subscription)$/i.test(String(c.input?.type || c.result?.type || ""));

/** A liability result that says it was linked to an asset. */
const linkedOnCreate = (c: CoverageCall) => !!(c.result?.linkedAsset?.name || c.result?.result?.linkedAsset?.name);

function nameOf(c: CoverageCall): string {
  return text(c.input?.name || c.input?.liabilityName || c.result?.name || c.result?.result?.name || c.result?.result?.liabilityName);
}

function linkCallsFor(calls: CoverageCall[], pred: (liabilityName: string, relationship: string) => boolean): boolean {
  return calls.some((c) => c.tool === "link_liability_asset" && ok(c)
    && pred(text(c.input?.liabilityName || c.result?.result?.liabilityName), text(c.result?.result?.relationship || c.input?.relationship)));
}

export interface CoverageGap { part: AssetPart; reason: "not_done" | "not_linked" }

/** Each requested part that no completed call covers. */
export function missingAssetParts(parts: ReadonlyArray<AssetPart>, calls: ReadonlyArray<CoverageCall>): CoverageGap[] {
  const done = calls.filter(ok);
  const gaps: CoverageGap[] = [];
  for (const part of parts) {
    if (part.kind === "asset") {
      const assetDone = done.some(isAssetProfileCreate)
        || done.some((c) => c.tool === "update_profile")
        || done.some(linkedOnCreate)
        || done.some((c) => c.tool === "link_liability_asset");
      if (!assetDone) gaps.push({ part, reason: "not_done" });
      continue;
    }
    if (part.kind === "financing") {
      const created = done.filter((c) => c.tool === "create_liability"
        || (c.tool === "create_obligation" && /loan|financ|mortgage|payment/.test(nameOf(c) + text(c.input?.category))));
      if (!created.length) { gaps.push({ part, reason: "not_done" }); continue; }
      const linked = created.some(linkedOnCreate) || linkCallsFor(done as CoverageCall[], (n, rel) => rel !== "operating" && created.some((c) => n && (nameOf(c).includes(n) || n.includes(nameOf(c)))));
      if (!linked) gaps.push({ part, reason: "not_linked" });
      continue;
    }
    if (part.kind === "insurance" || part.kind === "operating") {
      const want = part.kind === "insurance" ? /insur|policy|premium|coverage/ : /./;
      const created = done.filter((c) => (c.tool === "create_obligation" || c.tool === "create_liability")
        && (part.kind === "operating" ? !/insur|policy|premium|loan|financ|mortgage/.test(nameOf(c) + text(c.input?.category)) : want.test(nameOf(c) + " " + text(c.input?.category) + " " + text(c.input?.subtype))));
      if (!created.length) { gaps.push({ part, reason: "not_done" }); continue; }
      const linked = created.some(linkedOnCreate) || linkCallsFor(done as CoverageCall[], (n) => created.some((c) => n && (nameOf(c).includes(n) || n.includes(nameOf(c)))));
      if (!linked) gaps.push({ part, reason: "not_linked" });
      continue;
    }
    if (part.kind === "recurring_task") {
      const has = done.some((c) => (c.tool === "create_task" || c.tool === "create_reminder")
        && (!!c.input?.recurrence || /recur:/.test(JSON.stringify(c.result?.tags || c.result?.result?.tags || []))))
        || done.some((c) => c.tool === "create_event" && !!(c.input?.recurrence || c.input?.recurring));
      if (!has) gaps.push({ part, reason: "not_done" });
      continue;
    }
    if (part.kind === "income") {
      const has = done.some((c) => c.tool === "log_income" || c.tool === "update_income");
      if (!has) gaps.push({ part, reason: "not_done" });
      continue;
    }
  }
  return gaps;
}

const HOW: Record<AssetPartKind, string> = {
  asset: "create_profile for the asset (type vehicle / property / asset)",
  financing: "create_liability for the loan with linkAssetName set to the asset (relationship 'financing'), or link_liability_asset if it already exists",
  insurance: "create_obligation for the insurance with forAsset set to the asset (it is an OPERATING cost), or link_liability_asset(relationship:'operating') if it already exists",
  operating: "create_obligation with forAsset set to the asset (an OPERATING cost), or link_liability_asset(relationship:'operating') if it already exists",
  recurring_task: "create_task with recurrence (e.g. 'quarterly' for every 3 months) and forProfile set to the asset",
  income: "log_income with linkTo set to the asset",
};

/** The one-more-round instruction: exactly what is missing and how to do it. */
export function missingAssetPartsInstruction(gaps: ReadonlyArray<CoverageGap>): string {
  const lines = gaps.map((g) => g.reason === "not_linked"
    ? `- ${g.part.label} was created but NOT linked to the asset → ${g.part.kind === "financing" ? "link_liability_asset(relationship:'financing')" : "link_liability_asset(relationship:'operating')"}`
    : `- ${g.part.label} was NOT done → ${HOW[g.part.kind]}`);
  return [
    "SYSTEM CHECK (not from the user): the user's message asked for several things, and these parts have not been done yet:",
    ...lines,
    "Do each missing part now with the tools named. Do not repeat anything that already succeeded. Then reply with what was done for EACH part.",
  ].join("\n");
}

/** The honest line for whatever is still missing at the end of the turn. */
export function missingAssetPartsReply(gaps: ReadonlyArray<CoverageGap>): string {
  if (!gaps.length) return "";
  const items = gaps.map((g) => g.reason === "not_linked" ? `${g.part.label} was saved but is not linked to the asset yet` : `${g.part.label} was not set up`);
  return `Not done yet: ${items.join("; ")}. Tell me the details and I'll finish ${gaps.length === 1 ? "it" : "them"}.`;
}
