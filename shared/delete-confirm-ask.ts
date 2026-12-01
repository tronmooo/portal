// A direct "delete X" is its own confirmation (review 2026-11-30; integrity
// chat runs 2026-11-27: about one delete in six — a tracker entry, a budget —
// came back as "…Shall I go ahead?" with no tool run, although the chat's
// instructions say a plain "delete X" counts as confirmation).
//
// The server does not depend on the model reading that instruction: when the
// person's message is a plain request to delete ONE record and the model
// answers with a yes/no question about doing it — having run no destructive
// tool, so no candidates or ambiguity came back — the turn gets ONE more
// round, told that the message was the confirmation.
//
// Narrow on purpose, because the push is toward a delete:
//   · the message must START with the request ("delete …", "please remove …",
//     "can you get rid of …"), not merely contain a destructive word — "I
//     think I logged it twice" may deserve a question;
//   · "cancel" and "clear" are not delete words here: "Cancel my Netflix" may
//     mean an end date, and "delete the bill or set an end date?" is the
//     right question;
//   · it must name ONE record by its kind ("entry", "budget", "event" …): not
//     everything / all / several ("delete my entries", "remove the last 3
//     entries", "delete everything"), and not a bare name ("remove Bob"),
//     whose delete cascades — those keep the model's question;
//   · the reply must be a yes/no confirmation about one record ("Shall I go
//     ahead?", "Do you want me to delete it?", "Are you sure?"), never a
//     question about WHICH record or WHAT to do ("which one", " or ", a list
//     of choices, "I found 2 matches", "both", two amounts or dates, "the $6
//     one");
//   · a message that itself offers a choice or points at one of several
//     ("… or …", a question, "the expense I added twice", "the duplicate")
//     keeps the question. When in doubt the turn is left alone.

const DELETE_VERB =
  "delete|remove|erase|trash|discard|drop|scrap|purge|wipe|get\\s+rid\\s+of|take\\s+(?:off|out)";
const POLITE = "(?:(?:ok(?:ay)?|hey|so|and|also|now|then|please|pls|just|go\\s+ahead\\s+and|can\\s+you|could\\s+you|would\\s+you|will\\s+you|i\\s+(?:want|need)\\s+(?:you\\s+)?to|i'?d\\s+like\\s+(?:you\\s+)?to)[,\\s]+)*";
const DIRECT_DELETE_RE = new RegExp(`^\\s*${POLITE}(?:${DELETE_VERB})\\b\\s+\\S`, "i");
const NEGATION_RE = /\b(?:don'?t|do\s+not|never|not)\s+(?:\w+\s+){0,2}(?:delete|remove|erase|clear|trash|discard|drop|cancel|scrap|purge|wipe)\b/i;
/** A message that is a question about deleting ("should I delete…?") asks for advice, not an action. */
const ADVICE_RE = /^\s*(?:should|shall|would|is\s+it|what\s+if|how)\b/i;

/** One record, named by its kind. */
const RECORD_NOUN =
  "entry|reading|log|budget|expense|income|paycheck|event|appointment|task|reminder|note|checklist|tracker|habit|goal|bill|subscription|payment|transaction|document|workout|meal|memory|alert|widget";
const ONE_RECORD_RE = new RegExp(`\\b(?:${RECORD_NOUN})\\b`, "i");
/** Several records, or everything. */
const MANY_RE = new RegExp(
  "\\b(?:all|every|everything|each|both|any|entries|readings|logs|budgets|expenses|incomes|events|appointments|tasks|reminders|notes|checklists|trackers|habits|goals|bills|subscriptions|payments|transactions|documents|workouts|meals|memories|records|items|data|history)\\b" +
  "|\\b(?:last|first|past|previous|recent)\\s+(?:\\d+|two|three|four|five|six|seven|eight|nine|ten|few|several)\\b" +
  `|\\b(?:\\d+|two|three|four|five|six|seven|eight|nine|ten)\\s+(?:${RECORD_NOUN})`,
  "i",
);
/** Quoted names are the user's labels: "Pushups" in a quoted tracker name is not a plural. */
const stripQuoted = (t: string) => t.replace(/["“”][^"“”]*["“”]/g, " ");

const CONFIRM_ASK_RE =
  /\b(?:shall\s+i|should\s+i|do\s+you\s+want\s+me\s+to|would\s+you\s+like\s+me\s+to|want\s+me\s+to|can\s+you\s+confirm|could\s+you\s+confirm|please\s+confirm|confirm\s+(?:that|you|if|whether)|are\s+you\s+sure|ok(?:ay)?\s+to\s+(?:delete|remove|proceed)|go\s+ahead\s*\?|proceed\s*\?|just\s+to\s+confirm)\b/i;
/** A question about which record, or what to do, is a real question: the turn is left alone. */
const WHICH_RE = /\bwhich\b|\s(?:or|either)\s|^\s*(?:\d+[.)]|[-*•])\s+\S/im;
/** A reply about several records ("I found 2 matches", "delete both?"). */
const SEVERAL_REPLY_RE =
  /\b(?:both|all\s+(?:of\s+)?(?:them|these|those|\d+)|these|those|several|multiple|others?|duplicates?|(?:\d+|two|three|four|five|six|seven|eight|nine|ten)\s+(?:[\w$.'’-]+\s+){0,2}(?:matches|matching|entries|records|items|budgets|expenses|incomes|events|tasks|notes|trackers|bills|habits|goals|results|payments|transactions|readings|logs|of\s+them))\b|\bthe\s+\S+\s+one\b|\b(?:another|this\s+one|that\s+one|also\s+one)\b/i;
const MONEY_G = /\$\s?\d[\d,]*(?:\.\d+)?/g;
const DATE_G = /\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+\d{1,2}(?:st|nd|rd|th)?\b|\b\d{4}-\d{2}-\d{2}\b|\b\d{1,2}\/\d{1,2}(?:\/\d{2,4})?\b|\b(?:today|yesterday|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/gi;
const distinct = (text: string, re: RegExp) => new Set((text.match(re) || []).map((x) => x.toLowerCase().replace(/\s+/g, " "))).size;
/** A message that offers a choice or points at one of several ("the expense I added twice"). */
const CHOICE_IN_MESSAGE_RE = /\s(?:or|either)\s|\?\s*$|\b(?:twice|duplicates?|duplicated|the\s+other|one\s+of|another|again|extra)\b/i;

/** True when the person's message is itself a plain request to delete ONE record. */
export function isDirectDeleteRequest(message: unknown): boolean {
  const text = String(message ?? "").trim();
  if (!text || ADVICE_RE.test(text) || NEGATION_RE.test(text)) return false;
  if (!DIRECT_DELETE_RE.test(text)) return false;
  if (CHOICE_IN_MESSAGE_RE.test(stripQuoted(text))) return false;
  const unquoted = stripQuoted(text);
  if (MANY_RE.test(unquoted)) return false;
  return ONE_RECORD_RE.test(unquoted);
}

/** True when the reply asks the person to confirm (yes/no) about one record rather than to choose. */
export function isDeleteConfirmationQuestion(reply: unknown): boolean {
  const text = String(reply ?? "");
  if (!text.includes("?")) return false;
  if (WHICH_RE.test(text) || SEVERAL_REPLY_RE.test(text)) return false;
  // Two amounts or two dates: the reply is weighing candidates, whatever its wording.
  if (distinct(text, MONEY_G) >= 2 || distinct(text, DATE_G) >= 2) return false;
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
