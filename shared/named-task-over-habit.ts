// ── A task the person named in full beats a habit they named in part ────────
//
// 2026-12-01 (owner, production): "Pet my dog" — an open weekly task on the
// Tasks page — was reported in chat. The model picked checkin_habit, the habit
// matcher let the one shared word "dog" stand for "Walk the Dog", and the reply
// was 'Checked in "Walk the Dog" — 1 of 2 today'. The person had named the
// task word for word.
//
// The rule: when the words the person used (or the name the model passed)
// contain an open task's WHOLE title, and do not contain the matched habit's
// whole name, the person was talking about the task. Exactly one such title,
// or nothing is decided here (the caller's own rules stand).

import { normalizeHabitText, habitTokens } from "./habit-match";

/** `phrase` appears in `text` as whole words (both already normalized). */
function containsPhrase(text: string, phrase: string): boolean {
  if (!text || !phrase) return false;
  return ` ${text} `.includes(` ${phrase} `);
}

export interface TaskLike { id: string; title?: string | null; status?: string | null }

/**
 * The open task the person named in full, when the habit about to be checked
 * in (if any) was not named in full — else null.
 */
export function taskNamedOverHabit<T extends TaskLike>(args: {
  habitName: string;
  /** The name the model passed to the habit tool. */
  name: string;
  /** The person's own message. */
  message: string;
  tasks: T[];
}): T | null {
  const name = normalizeHabitText(args.name);
  const msg = normalizeHabitText(args.message);
  // The habit was named in full — every word of its name, in any tense ("I
  // walked the dog" names "Walk the Dog") — so it is what they meant. The
  // person's own words decide; the model's `name` only when there are none
  // (it is a paraphrase, and passed "Walk the Dog" for "Pet my dog done").
  const habitWords = habitTokens(args.habitName);
  if (habitWords.length > 0) {
    const said = new Set(habitTokens(msg || name));
    if (habitWords.every((w) => said.has(w))) return null;
  }

  // A title is named when every one of its words is in what was said, in any
  // tense: "I petted my dog" names "Pet my dog" (2026-12-01, the owner's
  // second message — a literal phrase match missed it).
  const saidMsg = new Set(habitTokens(msg));
  const saidName = new Set(habitTokens(name));
  const byTitle = new Map<string, T>();
  for (const t of args.tasks) {
    if (String(t?.status || "").trim().toLowerCase() === "done") continue;
    const title = normalizeHabitText(t?.title);
    // A note in brackets is not part of the name: "Oil change — Honda (every
    // 5,000 miles or 6 months)" is named by "Oil change — Honda" (2026-12-01).
    const words = habitTokens(String(t?.title || "").replace(/\([^)]*\)/g, " "));
    // A title of one short word ("Eat") is too easily part of any sentence.
    if (!title || words.length === 0 || (words.length < 2 && words[0].length < 4)) continue;
    const named = title === name || containsPhrase(name, title) || containsPhrase(msg, title)
      || words.every((w) => saidMsg.has(w)) || (!msg && words.every((w) => saidName.has(w)));
    if (named && !byTitle.has(title)) byTitle.set(title, t);
  }
  // Two different titles both named in full: not this rule's to choose.
  return byTitle.size === 1 ? [...byTitle.values()][0] : null;
}
