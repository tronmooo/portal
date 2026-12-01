// A direct "delete X" is its own confirmation (review 2026-11-30; integrity
// chat runs 2026-11-27: about one delete in six — a tracker entry, a budget —
// came back as "…Shall I go ahead?" with no tool run, although the chat's
// instructions say a plain "delete X" counts as confirmation).
//
// The server does not depend on the model reading that instruction: when the
// person's message is a plain request to delete something and the model
// answers with a yes/no question about doing it — having run no destructive
// tool, so no candidates or ambiguity came back — the turn gets ONE more
// round, told that the message was the confirmation.
//
// Narrow on purpose:
//   · the message must START with the request ("delete …", "please remove …",
//     "can you get rid of …"), not merely contain a destructive word — "I
//     think I logged it twice" may deserve a question;
//   · the reply must be a yes/no confirmation ("Shall I go ahead?", "Do you
//     want me to delete it?", "Are you sure?"), never a question about WHICH
//     record ("which one", a numbered or bulleted list of choices).

const DELETE_VERB =
  "delete|remove|erase|clear|trash|discard|drop|cancel|scrap|purge|wipe|get\\s+rid\\s+of|take\\s+(?:off|out)";
const POLITE = "(?:(?:ok(?:ay)?|hey|so|and|also|now|then|please|pls|just|go\\s+ahead\\s+and|can\\s+you|could\\s+you|would\\s+you|will\\s+you|i\\s+(?:want|need)\\s+(?:you\\s+)?to|i'?d\\s+like\\s+(?:you\\s+)?to)[,\\s]+)*";
const DIRECT_DELETE_RE = new RegExp(`^\\s*${POLITE}(?:${DELETE_VERB})\\b\\s+\\S`, "i");
const NEGATION_RE = /\b(?:don'?t|do\s+not|never|not)\s+(?:\w+\s+){0,2}(?:delete|remove|erase|clear|trash|discard|drop|cancel|scrap|purge|wipe)\b/i;
/** A message that is a question about deleting ("should I delete…?") asks for advice, not an action. */
const ADVICE_RE = /^\s*(?:should|shall|would|is\s+it|what\s+if|how)\b/i;

const CONFIRM_ASK_RE =
  /\b(?:shall\s+i|should\s+i|do\s+you\s+want\s+me\s+to|would\s+you\s+like\s+me\s+to|want\s+me\s+to|can\s+you\s+confirm|could\s+you\s+confirm|please\s+confirm|confirm\s+(?:that|you|if|whether)|are\s+you\s+sure|ok(?:ay)?\s+to\s+(?:delete|remove|proceed)|go\s+ahead\s*\?|proceed\s*\?|just\s+to\s+confirm)\b/i;
/** A question about which record is a real question: the turn is left alone. */
const WHICH_RE = /\bwhich\b|^\s*(?:\d+[.)]|[-*•])\s+\S/im;

/** True when the person's message is itself a plain request to delete something. */
export function isDirectDeleteRequest(message: unknown): boolean {
  const text = String(message ?? "").trim();
  if (!text || ADVICE_RE.test(text) || NEGATION_RE.test(text)) return false;
  return DIRECT_DELETE_RE.test(text);
}

/** True when the reply asks the person to confirm (yes/no) rather than to choose. */
export function isDeleteConfirmationQuestion(reply: unknown): boolean {
  const text = String(reply ?? "");
  if (!text.includes("?")) return false;
  if (WHICH_RE.test(text)) return false;
  return CONFIRM_ASK_RE.test(text);
}

/**
 * Should the turn get one more round because the model asked to confirm a
 * deletion the person already asked for in plain words?
 */
export function asksToConfirmRequestedDelete(opts: {
  message: unknown;
  reply: unknown;
  /** A destructive tool already ran this turn: its answer (candidates, not found) may be why it asks. */
  destructiveToolRan: boolean;
}): boolean {
  if (opts.destructiveToolRan) return false;
  return isDirectDeleteRequest(opts.message) && isDeleteConfirmationQuestion(opts.reply);
}

export function deleteConfirmRetryInstruction(message: string): string {
  const quoted = String(message || "").trim().slice(0, 200);
  return `[SYSTEM] The user's message — "${quoted}" — already asked for this deletion in plain words. That message IS their confirmation: do not ask them to confirm again. Call the matching delete tool now for exactly what they named. Only if more than one record matches and you cannot tell which one they mean, ask which — otherwise act.`;
}
