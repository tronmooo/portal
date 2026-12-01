// ── "I don't see X" is the database's to say, not the context list's ────────
//
// 2026-12-01 (owner, production): after "No, it was a task" the chat answered
// 'I don't see a task called "Pet my dog" in your data. Would you like me to
// create that task?' — with NO tool run. The task was open on the Tasks page.
// The model had read the context's task list (cut short, and scoped to the
// profiles selected in the app) as if it were the account.
//
// A reply that says a task / habit / goal / event / reminder does not exist,
// when no tool ran this turn, gets one more round told to look it up with the
// tool that searches every record (shared/entity-resolution.ts: the database
// decides existence).

const KIND = String.raw`(?:task|to-?do|habit|goal|event|appointment|reminder)s?`;
const DENIAL_RES: RegExp[] = [
  new RegExp(String.raw`\b(?:don'?t|do not|can'?t|cannot|couldn'?t|could not|didn'?t|did not)\s+(?:see|find|locate)\s+(?:any\s+|a\s+|an\s+|the\s+)?${KIND}\b`, "i"),
  new RegExp(String.raw`\bno\s+${KIND}\s+(?:called|named|titled|matching|by that name|like that)\b`, "i"),
  new RegExp(String.raw`\bthere(?:'s| is| are)\s+no\s+${KIND}\b`, "i"),
  new RegExp(String.raw`\b${KIND}\s+(?:called|named|titled)\s+["“][^"”]{1,80}["”]\s+(?:doesn'?t|does not)\s+exist\b`, "i"),
];

/** True when the reply denies that an actionable record exists. */
export function deniesRecordExists(reply: unknown): boolean {
  const r = String(reply ?? "");
  return DENIAL_RES.some((re) => re.test(r));
}

/**
 * Should the turn get one more round to look the record up? Only when the
 * reply denies a record and NOTHING was looked up or written this turn.
 */
export function shouldRetryUnlookedDenial(args: { reply: unknown; toolCallsSoFar: number }): boolean {
  return args.toolCallsSoFar === 0 && deniesRecordExists(args.reply);
}

export const UNLOOKED_DENIAL_RETRY_INSTRUCTION =
  "[SYSTEM] You told the user a record does not exist without looking it up. The lists in EXISTING DATA are cut short and scoped to the profiles selected in the app — they are not the account. Look it up now with the tool that searches every record (a task: complete_task or query_tasks; a habit: checkin_habit; otherwise search), using the name the user gave in this conversation, and do what they asked. If your previous action this conversation was on the wrong record, take it back first (a habit check-in: uncomplete_habit). Say a record is missing only if the tool says so, and do not offer to create it unless they ask.";
