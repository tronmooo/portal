// shared/ai-claim-check.ts — TOOL-RESULT-GROUNDED RESPONSES.
//
// "THE AI MUST DESCRIBE WHAT THE SYSTEM ACTUALLY DID, NOT WHAT THE MODEL
// THINKS IT DID."
//
// The model writes its summary in the same turn it requests tool calls, and it
// writes that summary from its own plan. When the plan and the execution
// diverge the prose follows the plan:
//
//   "Updated the Dodge Ram 2025 — color: white, drive type: 4WD."
//        …on a turn where the user said CREATE.
//   "'Walk the Dog' habit created (daily). Note: habits are binary daily
//    check-ins…"
//        …a capability claim about the system that stopped being true.
//
// This module re-reads the finished reply against the operations that actually
// executed and reports every divergence. It is pure: the caller decides what
// to do with a mismatch (downgrade the reply, log it, or both).

import { toolOperation, TOOL_INTENT_ENTITY } from "./ai-tool-routing";
import type { IntentEntity, IntentOperation } from "./ai-intent";

/** One executed write, as the engine records it. */
export interface ExecutedOperation {
  tool: string;
  status: "ok" | "failed" | "skipped" | "deduped";
  entityId?: string;
  /** Human label for the record touched ("Dodge Ram 2025"). */
  raw?: string;
  /** The step stopped to ask the person this (nothing was saved). */
  question?: string;
}

export type ClaimMismatch =
  | "claimed_success_without_write"
  | "claimed_create_but_updated"
  | "claimed_stale_capability"
  | "claimed_entity_not_written";

export interface ClaimViolation {
  mismatchType: ClaimMismatch;
  /** The sentence fragment that triggered it, for the failure log. */
  claim: string;
  detail: string;
}

const lc = (s: unknown) => String(s ?? "").toLowerCase();

// ── Success verbs the assistant may only use after a confirmed write ────────
// Ordered longest-first so "marked complete" is not swallowed by "marked".
/** "Saved / added / recorded / created / updated / deleted" in Spanish,
 *  Portuguese, French, German and Italian. Letters on either side rule a match
 *  out (\b does not know accented letters). */
const OTHER_LANGUAGE_WRITE_CLAIM = new RegExp(
  "(?<![\\p{L}])(?:" + [
    // Spanish / Portuguese
    "guardad[oa]s?", "añadid[oa]s?", "agregad[oa]s?", "registrad[oa]s?", "anotad[oa]s?", "cread[oa]s?", "criad[oa]s?",
    "actualizad[oa]s?", "atualizad[oa]s?", "eliminad[oa]s?", "borrad[oa]s?", "programad[oa]s?", "adicionad[oa]s?", "salv[oa]s?", "exclu[ií]d[oa]s?", "removid[oa]s?",
    // French
    "enregistrée?s?", "ajoutée?s?", "créée?s?", "sauvegardée?s?", "notée?s?", "supprimée?s?", "mise?s? à jour", "programmée?s?",
    // German
    "gespeichert", "hinzugefügt", "erstellt", "eingetragen", "angelegt", "aktualisiert", "gelöscht", "notiert", "geändert",
    // Italian
    "salvat[oaie]", "aggiunt[oaie]", "registrat[oaie]", "creat[oaie]", "aggiornat[oaie]", "eliminat[oaie]", "annotat[oaie]",
  ].join("|") + ")(?![\\p{L}])", "iu");

/** "no se ha guardado", "n'a pas été enregistré", "nicht gespeichert", "non è stato salvato". */
const OTHER_LANGUAGE_NEGATION = /(?<![\p{L}])(?:no\s+(?:se\s+)?(?:ha|han|he|pude|pudo|fue|está|se)|não\s+(?:foi|pude|está)|n['’](?:a|est|ai)\s+pas|pas\s+(?:été|pu)|nicht|konnte|non\s+(?:è|ho|sono))(?![\p{L}])/iu;

const SUCCESS_VERBS: Array<{ re: RegExp; operation: IntentOperation }> = [
  { re: /\b(?:marked\s+(?:it\s+)?(?:complete|completed|done|off)|checked\s+(?:it\s+)?(?:in|off))\b/i, operation: "complete" },
  { re: /\b(?:created|added|made|set\s+up|scheduled|logged|recorded|started)\b/i, operation: "create" },
  { re: /\b(?:updated|changed|edited|modified|renamed|adjusted|revised)\b/i, operation: "update" },
  { re: /\b(?:deleted|removed|cleared|erased)\b/i, operation: "delete" },
  // "Saved" is true of a create AND an update — it claims a write, but not
  // which kind. Classed as a create it turned "✅ Your car is updated — saved
  // and verified" into a create-claim on an update turn, and the reply was
  // thrown away for a bare "Updated asset "Smoke Car"." (2026-11-12). Checked
  // LAST, so a sentence that also names the operation is classed by that.
  { re: /\bsaved\b/i, operation: "unknown" },
  // The assistant answers in the user's language, and a claim is a claim in
  // any of them. "Gasto de $15 en tacos guardado. 🌮" — with no expense saved
  // — went through because every verb above is English (chat-variations
  // check, production, 2026-11-27). Past participles only: "voy a guardar" /
  // "je vais enregistrer" are offers. Which kind of write is not claimed.
  { re: OTHER_LANGUAGE_WRITE_CLAIM, operation: "unknown" },
];

/**
 * Does the reply assert that something was written? Present/past tense only —
 * "I'll create…", "want me to create…", "to create a habit you…" are offers
 * and questions, not claims.
 */
export function extractSuccessClaims(reply: string): Array<{ claim: string; operation: IntentOperation }> {
  const out: Array<{ claim: string; operation: IntentOperation }> = [];
  const sentences = String(reply ?? "")
    .split(/(?<=[.!?\n])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);

  for (const sentence of sentences) {
    // Skip conditionals, offers and questions.
    if (/\b(?:i(?:'| wi)ll|i can|would you|want me to|should i|do you want|if you)\b/i.test(sentence)) continue;
    if (sentence.trimEnd().endsWith("?")) continue;
    if (/\bcould\s+not|couldn'?t|failed|didn'?t\s+(?:go|save|work)|nothing\s+was\s+saved\b/i.test(sentence)) continue;
    if (OTHER_LANGUAGE_NEGATION.test(sentence)) continue;
    for (const { re, operation } of SUCCESS_VERBS) {
      if (re.test(sentence)) {
        out.push({ claim: sentence.slice(0, 200), operation });
        break;
      }
    }
  }
  return out;
}

// ── Capability claims that are no longer true ───────────────────────────────
//
// Habits gained targetPerDay (shared/schema.ts), scheduled times, and multiple
// check-ins per day (shared/habit-schedule.ts). Any reply that tells the user
// otherwise is describing a system that no longer exists — and in the report
// that opened this work, it talked the user out of the feature that would have
// served them.
const STALE_CAPABILITY_CLAIMS: Array<{ re: RegExp; detail: string }> = [
  {
    re: /habits?\s+are\s+(?:only\s+)?binary|binary\s+(?:daily\s+)?check-?ins?|habits?\s+(?:can\s+)?only\s+(?:be\s+)?(?:checked|marked)\s+(?:off\s+)?once/i,
    detail: "Habits support targetPerDay and multiple check-ins per day — the binary-habit limitation no longer exists.",
  },
  {
    re: /(?:you'?ll|you\s+(?:can|must|have\s+to|need\s+to))\s+(?:check|mark)\s+it\s+off\s+(?:\w+\s+){0,3}manually/i,
    detail: "Multiple check-ins per day are counted against the habit's daily target automatically.",
  },
  {
    re: /(?:create|make)\s+two\s+separate\s+habits?|two\s+separate\s+habits?\s+\(/i,
    detail: "A twice-a-day habit is ONE habit with dailyTarget 2, not two habits.",
  },
  {
    re: /habits?\s+(?:don'?t|do\s+not|can'?t)\s+(?:support|have)\s+(?:a\s+)?(?:daily\s+)?(?:targets?|counts?|goals?)/i,
    detail: "Habits do support a per-day target (targetPerDay 1-10).",
  },
];

/**
 * Remove the sentences that assert a limitation the app no longer has, keeping
 * the rest of the answer. Used when the write itself succeeded — the user
 * should still hear about their new habit, just without being told it can only
 * be checked off once a day.
 */
export function stripStaleCapabilityClaims(reply: string): string {
  const s = String(reply ?? "");
  if (!s) return "";
  const kept = s
    .split(/(?<=[.!?])\s+/)
    .filter((sentence) => !STALE_CAPABILITY_CLAIMS.some(({ re }) => re.test(sentence)))
    .join(" ")
    .replace(/\s{2,}/g, " ")
    .trim();
  // A "Note:" lead-in whose body we just removed reads as a dangling fragment.
  return kept.replace(/\bNote:\s*$/i, "").trim();
}

export function findStaleCapabilityClaims(reply: string): ClaimViolation[] {
  const s = String(reply ?? "");
  const out: ClaimViolation[] = [];
  for (const { re, detail } of STALE_CAPABILITY_CLAIMS) {
    const hit = s.match(re);
    if (hit) {
      out.push({ mismatchType: "claimed_stale_capability", claim: hit[0].slice(0, 200), detail });
    }
  }
  return out;
}

// ── The check ───────────────────────────────────────────────────────────────

export interface ClaimCheckInput {
  reply: string;
  operations: ExecutedOperation[];
  /** The turn's parsed intent, when one was confidently derived. */
  intentEntity?: IntentEntity;
  intentOperation?: IntentOperation;
  /**
   * Rule 1: the turn was classified READ and could not have written. A reply
   * that DESCRIBES history ("your paycheck was saved under Income") answers
   * the question and must pass; only a first-person claim of a fresh write
   * ("I've logged it", "Done — added.") is a lie on such a turn.
   */
  readOnlyTurn?: boolean;
}

/** "I saved…", "I've logged…", "Done — added…": the assistant claiming its own write NOW. */
const FIRST_PERSON_WRITE_CLAIM =
  /(?:\bI(?:'ve|\s+have|\s+just|\s+also|\s+went\s+ahead\s+and)?\s+(?:created|added|made|set\s+up|scheduled|logged|saved|recorded|started|updated|changed|edited|modified|renamed|deleted|removed|cleared|marked|checked)\b)|(?:^\s*(?:done|all\s+set|got\s+it)\b[^.!\n]*\b(?:created|added|logged|saved|recorded|updated|deleted|removed|marked)\b)|(?:^\s*(?:created|added|logged|saved|recorded|updated|deleted|removed|marked)\b)/i;

export function isFirstPersonWriteClaim(sentence: string): boolean {
  return FIRST_PERSON_WRITE_CLAIM.test(String(sentence ?? ""));
}

export interface ClaimCheckResult {
  violations: ClaimViolation[];
  /** True when the reply asserts a write that no successful tool performed. */
  unsupportedSuccess: boolean;
}

/**
 * RESPONSE MUST MATCH TOOL RESULT.
 *
 * Rules, in order of severity:
 *  1. The reply claims a write and NOTHING succeeded → unsupported success.
 *  2. The reply says "created" but only an update-class tool ran → the
 *     create-became-update swap, described as if it were a create.
 *  3. The reply claims an entity nothing was written to.
 *  4. The reply repeats a capability limitation that no longer exists.
 */
export function checkClaims(input: ClaimCheckInput): ClaimCheckResult {
  const { reply, operations } = input;
  const violations: ClaimViolation[] = [];
  // On a READ turn nothing could have been written, so a sentence that merely
  // describes an earlier save is the answer, not a claim about this turn.
  const claims = input.readOnlyTurn
    ? extractSuccessClaims(reply).filter((c) => isFirstPersonWriteClaim(c.claim))
    : extractSuccessClaims(reply);
  // "deduped" landed in the database exactly as much as "ok" did — the tool
  // found the record already there and merged into it. The honesty question
  // here is "was anything saved", and for a dedup the answer is yes. Whether
  // the reply should have said "created" or "already existed" is the tool's
  // own message to relay, not a missing write.
  const succeeded = operations.filter((o) => o.status === "ok" || o.status === "deduped");

  violations.push(...findStaleCapabilityClaims(reply));

  if (claims.length === 0) {
    return { violations, unsupportedSuccess: false };
  }

  // 1. Claimed a write with nothing confirmed.
  if (succeeded.length === 0) {
    for (const c of claims) {
      violations.push({
        mismatchType: "claimed_success_without_write",
        claim: c.claim,
        detail:
          operations.length === 0
            ? "The reply reports an action but no tool ran."
            : `The reply reports an action but all ${operations.length} tool call(s) failed.`,
      });
    }
    return { violations, unsupportedSuccess: true };
  }

  const executedOps = new Set(succeeded.map((o) => toolOperation(o.tool)));
  const executedEntities = new Set(
    succeeded.map((o) => TOOL_INTENT_ENTITY[o.tool]).filter(Boolean) as IntentEntity[],
  );

  // 2. "Created …" with only update-class writes behind it.
  const claimsCreate = claims.some((c) => c.operation === "create");
  if (claimsCreate && !executedOps.has("create") && executedOps.has("update")) {
    const c = claims.find((x) => x.operation === "create")!;
    violations.push({
      mismatchType: "claimed_create_but_updated",
      claim: c.claim,
      detail: `The reply says something was created, but the only writes were update-class tools: ${succeeded.map((o) => o.tool).join(", ")}.`,
    });
  }

  // 3. "Updated …" when the turn's intent — and the writes — were creates.
  const claimsUpdate = claims.some((c) => c.operation === "update");
  if (claimsUpdate && !executedOps.has("update") && executedOps.has("create")) {
    const c = claims.find((x) => x.operation === "update")!;
    violations.push({
      mismatchType: "claimed_entity_not_written",
      claim: c.claim,
      detail: `The reply says something was updated, but every write was a create: ${succeeded.map((o) => o.tool).join(", ")}.`,
    });
  }

  // 4. The turn's intent entity was never written to.
  if (
    input.intentEntity &&
    input.intentEntity !== "unknown" &&
    executedEntities.size > 0 &&
    !executedEntities.has(input.intentEntity) &&
    // asset/profile are the same table
    !(input.intentEntity === "asset" && executedEntities.has("profile")) &&
    !(input.intentEntity === "profile" && executedEntities.has("asset"))
  ) {
    violations.push({
      mismatchType: "claimed_entity_not_written",
      claim: claims[0].claim,
      detail: `The user asked about a ${input.intentEntity}, but the writes touched: ${[...executedEntities].join(", ")}.`,
    });
  }

  return { violations, unsupportedSuccess: false };
}

/**
 * The model answered a write request in prose — "✅ Logged everything!", "I've
 * added your 3 expenses" — without calling a single tool, so nothing reached
 * the database. The chat loop gives the model ONE more round with an explicit
 * instruction to make the tool calls, instead of ending the turn with an
 * apology the user has to answer by retyping the message.
 * (2026-11-12: "Yesterday I spent $65 at Walmart, $42 on gas, and $18 on
 * lunch. I also earned $230 doing deliveries." → "I wasn't able to complete
 * that — nothing was saved.")
 *
 * True only when: no tool has run this turn, the turn may write, and the
 * reply claims a write (the same claim detection the final gate uses, so a
 * claim the retry lets through would have been rewritten into a failure
 * anyway). A question back to the user, an offer, or an answer is not a claim.
 */
export function shouldRetryUnbackedWriteClaim(input: {
  reply: string;
  toolCallsSoFar: number;
  readOnlyTurn: boolean;
}): boolean {
  if (input.readOnlyTurn || input.toolCallsSoFar > 0) return false;
  const reply = String(input.reply ?? "");
  if (!reply.trim()) return false;
  if (extractSuccessClaims(reply).length > 0) return true;
  // "✅ All set!" / "Done!" with no verb the extractor keys on.
  return /^\W*(?:done|all\s+set|you'?re\s+all\s+set|got\s+it\s*[—–-]\s*(?:logged|saved|added))\b/i.test(reply.trim());
}

/** The instruction sent back to the model when its reply claimed an unexecuted write. */
export const UNBACKED_WRITE_RETRY_INSTRUCTION =
  "[SYSTEM] Your previous reply said the request was done, but you did not call any tool, so NOTHING was saved. " +
  "Call the tools now — one call per item the user gave (for example one create_expense per purchase and one log_income per earning), " +
  "using the dates the user stated. Do not answer in prose until the tool calls have run.";

/**
 * A reply that argues with the retry instruction above, or talks about the
 * machinery (tool names, "tool call"), instead of speaking to the person.
 */
export function isRetryBackTalk(reply: string): boolean {
  const r = String(reply ?? "");
  if (r.includes("[SYSTEM]")) return true;
  if (/\btool calls?\b/i.test(r)) return true;
  if (/\bI (?:didn'?t|did not|never) (?:claim|say)\b/i.test(r)) return true;
  return /\b(?:delete|create|update|log|set|get)_[a-z]+(?:_[a-z]+)*\b/.test(r);
}

/**
 * The honest reply to send when a claim could not be grounded. Used instead of
 * rendering success — never alongside it.
 */
export function honestFailureReply(operations: ExecutedOperation[]): string {
  // A step that stopped to ASK is not a failure to apologise for: its question
  // is the reply. The model sometimes answered such a question with "Updated
  // your goal", the gate rightly refused the claim, and the person was told
  // "1 step didn't go through" instead of being asked ("save $5,000 for a
  // vacation" beside a $3,000 vacation goal; chat variations, 2026-11-28).
  const questions = Array.from(new Set(operations.map((o) => (o.status === "failed" ? String(o.question ?? "").trim() : "")).filter(Boolean)));
  if (questions.length > 0) return questions.join("\n\n");
  const failed = operations.filter((o) => o.status !== "ok" && o.status !== "deduped").length;
  if (operations.length === 0) {
    return "I wasn't able to complete that — nothing was saved. Could you rephrase it and I'll try again?";
  }
  return `I couldn't complete that${failed ? ` — ${failed} step${failed > 1 ? "s" : ""} didn't go through` : ""}. Nothing was saved, so please try again.`;
}

const OP_VERB: Record<IntentOperation, string> = {
  create: "Created",
  update: "Updated",
  delete: "Deleted",
  complete: "Marked complete",
  read: "Read",
  unknown: "Saved",
};

const ENTITY_NOUN: Partial<Record<IntentEntity, string>> = {
  asset: "asset", profile: "profile", habit: "habit", task: "task",
  event: "event", tracker: "tracker entry",
  expense: "expense", income: "income", obligation: "bill",
  liability: "liability", goal: "goal", journal: "journal entry",
  memory: "memory", artifact: "artifact", document: "document",
};

/**
 * What these tools did, in their own words. A refund counts as an "update"
 * of an expense, and a full one removes it: "Updated expense." was the
 * sentence a refunded user read (chat tool sweep, 2026-11-24).
 */
/**
 * The noun a tool's record goes by when the intent entity would misname it.
 * A profile tool writes a person as readily as a car, and the intent map files
 * them all under "asset": the summary read `Updated asset "John Hancock"` for
 * a person and `Created record "…"` for a note (PR 59 review, 2026-11-30).
 * "profile" is true of every kind.
 */
const TOOL_SUMMARY_NOUN: Record<string, string> = {
  create_profile: "profile", update_profile: "profile", delete_profile: "profile",
  merge_profiles: "profile", repair_profile_types: "profile",
  create_note: "note", update_note: "note", delete_note: "note",
};

const TOOL_SUMMARY_PHRASE: Record<string, string> = {
  refund_expense: "Recorded the refund",
};

/**
 * A summary built ONLY from what executed — used to replace prose whose verb
 * or entity contradicted the tool results. Deliberately plain: its job is to
 * be true, and the action cards below it carry the detail.
 */
export function groundedSummary(operations: ExecutedOperation[]): string {
  const ok = operations.filter((o) => o.status === "ok" || o.status === "deduped");
  if (ok.length === 0) return honestFailureReply(operations);

  const parts = ok.slice(0, 6).map((o) => {
    // A dedup is not a create: say what actually happened to the record.
    const verb = o.status === "deduped" ? "Updated the existing" : OP_VERB[toolOperation(o.tool)];
    const noun = TOOL_SUMMARY_NOUN[o.tool] ?? ENTITY_NOUN[TOOL_INTENT_ENTITY[o.tool]] ?? "record";
    const label = o.raw && o.raw !== o.tool ? ` "${o.raw}"` : "";
    // A tool whose outcome is not "created / updated / deleted a <noun>".
    const phrase = o.status === "ok" ? TOOL_SUMMARY_PHRASE[o.tool] : undefined;
    if (phrase) return `${phrase}${label}`;
    return `${verb} ${noun}${label}`;
  });
  const more = ok.length > parts.length ? ` (+${ok.length - parts.length} more)` : "";
  const failed = operations.length - ok.length;
  const tail = failed ? ` ${failed} step${failed > 1 ? "s" : ""} didn't go through.` : "";
  return `${parts.join(". ")}.${more}${tail}`;
}

/** Human label for a mismatch, used in logs and dashboards. */
export function describeMismatch(type: ClaimMismatch): string {
  switch (type) {
    case "claimed_success_without_write": return "assistant claimed success without backend confirmation";
    case "claimed_create_but_updated": return "assistant claimed CREATE but tool executed UPDATE";
    case "claimed_stale_capability": return "assistant claimed a capability limitation that no longer exists";
    case "claimed_entity_not_written": return "assistant described a different entity than was written";
  }
}
