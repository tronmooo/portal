// Two facts about a chat message, read conservatively, that decide what a
// date tool may do — independent of what the model chose.
//
// 1. A weekday named ON that weekday is today (owner, 2026-11-27: "Friday on
//    a Friday should mean today unless the user specifies next Friday or
//    otherwise indicates a future date"). The model was told; it still filed
//    "todo pick up dry cleaning friday" a week out on some runs.
//
// 2. A statement of something new does not move something that exists.
//    "lunch with Sam tomorrow at noon" MOVED an existing "Lunch with Sam" from
//    December 3 to tomorrow (chat-variations check, preview, 2026-11-27): the
//    earlier lunch was lost and no new one was made. An existing event or task
//    is re-dated only when the message asks for a change.
const DAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];

/** True when the message names today's weekday, alone, with nothing pointing later. */
export function bareWeekdayMeansToday(message: unknown, todayISO: string): boolean {
  const text = String(message ?? "").toLowerCase();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(todayISO)) return false;
  const today = DAYS[new Date(`${todayISO}T12:00:00Z`).getUTCDay()];
  const named = DAYS.filter((d) => new RegExp(`\\b${d}s?\\b`).test(text));
  if (named.length !== 1 || named[0] !== today) return false;
  // "next Friday", "Friday next week", "the following Friday", "a week from Friday", "Friday after next"
  if (new RegExp(`\\b(?:next|following)\\s+(?:week\\s+)?${today}\\b|\\b${today}\\s+(?:next\\s+week|after\\s+next|week)\\b|\\bweek\\s+(?:from|on|after)\\b|\\bin\\s+(?:a|one|two|\\d+)\\s+weeks?\\b|\\bnext\\s+week\\b|\\bevery\\b|\\beach\\b|\\bweekly\\b`).test(text)) return false;
  // another explicit day in the message decides instead
  // (a month counts only beside a day number: "Marriott" is not March)
  const MONTH = "(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)";
  if (new RegExp(`\\b(?:tomorrow|yesterday)\\b|\\d{4}-\\d{2}-\\d{2}|\\b\\d{1,2}\\/\\d{1,2}\\b|\\b${MONTH}\\.?\\s+\\d{1,2}\\b|\\b\\d{1,2}(?:st|nd|rd|th)?\\s+(?:of\\s+)?${MONTH}\\b`).test(text)) return false;
  return true;
}

/** The date a create should carry: today, when the model put a bare today-weekday a week out. */
export function correctBareWeekday(date: unknown, message: unknown, todayISO: string): string | null {
  const d = String(date ?? "").slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return null;
  if (!bareWeekdayMeansToday(message, todayISO)) return null;
  const weekOut = new Date(`${todayISO}T12:00:00Z`);
  weekOut.setUTCDate(weekOut.getUTCDate() + 7);
  return d === weekOut.toISOString().slice(0, 10) ? todayISO : null;
}

const CHANGE = /\b(?:move[ds]?|moving|reschedul\w*|push(?:ed|ing)?|postpon\w*|delay\w*|bump\w*|shift\w*|chang(?:e|ed|ing)\s+(?:it|that|this|the|my|our)\b|chang(?:e|ed|ing)\s+\w+(?:\s+\w+)?\s+to\b|updat\w*|edit\w*|renam\w*|instead|make\s+(?:it|that|the)|actually|correction|oops|whoops|no[,.]?\s+wait|i\s+meant|i\s+mean|should\s+(?:be|have\s+been)|cancel\w*|switch\w*|swap\w*|set\s+(?:it|that|the)|bring\s+\w+\s+forward|earlier|later|not\s+(?:on|at)|extend\w*|shorten\w*|fix\w*|correct\w*|replace\w*|adjust\w*|modify\w*|mark\w*|complete\w*|done|finish\w*|skip\w*|add\s+(?:a\s+)?(?:note|location|reminder)|remind\w*|repeat\w*|every|recurring|same\s+(?:time|day))\b/i;

/** Does the message ask for a change to something that exists? */
export function asksForAChange(message: unknown): boolean {
  return CHANGE.test(String(message ?? ""));
}

/** Does this update re-date (or re-time) the record? */
export function changesWhen(changes: unknown): boolean {
  if (!changes || typeof changes !== "object") return false;
  return ["date", "time", "dueDate", "dueTime", "startDate", "endDate", "endTime", "start", "end"].some((k) => (changes as Record<string, unknown>)[k] !== undefined);
}

/**
 * "the 3rd of next month" is the 3rd of the month AFTER this one — arithmetic,
 * not a judgement. On the last day of November the model filed it under
 * January (chat-variations check, production, 2026-11-30: the 7-day reference
 * it is given was almost all December). Returns the right day when the message
 * names exactly that and the model's date has the right day number in the
 * wrong month; null otherwise (nothing else is second-guessed).
 */
export function correctDayOfNextMonth(date: unknown, message: unknown, todayISO: string): string | null {
  const d = String(date ?? "").slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || !/^\d{4}-\d{2}-\d{2}$/.test(todayISO)) return null;
  const text = String(message ?? "").toLowerCase();
  const m = text.match(/\b(?:the\s+)?(\d{1,2})(?:st|nd|rd|th)?\s+of\s+next\s+month\b/)
    ?? text.match(/\bnext\s+month\s+on\s+the\s+(\d{1,2})(?:st|nd|rd|th)?\b/);
  if (!m) return null;
  const dayNum = Number(m[1]);
  if (!(dayNum >= 1 && dayNum <= 31)) return null;
  const [y, mo] = todayISO.split("-").map(Number);
  const ny = mo === 12 ? y + 1 : y;
  const nm = mo === 12 ? 1 : mo + 1;
  const daysInMonth = new Date(Date.UTC(ny, nm, 0)).getUTCDate();
  if (dayNum > daysInMonth) return null; // "the 31st of next month" in a 30-day month: not ours to invent
  const want = `${ny}-${String(nm).padStart(2, "0")}-${String(dayNum).padStart(2, "0")}`;
  if (d === want) return null;
  return Number(d.slice(8, 10)) === dayNum ? want : null;
}

/**
 * "next Tuesday" is the Tuesday of the FOLLOWING week (owner, 2026-11-30:
 * "Interpret 'next Tuesday' on Monday as Tuesday of the following week. 'This
 * Tuesday' or 'tomorrow' means the following day."). Weeks run Monday to
 * Sunday, so said on a Saturday "next Friday" is six days away, and said on a
 * Friday it is seven (the 2026-11-27 rule).
 */
export function nextNamedWeekday(todayISO: string, dow: number): string | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(todayISO) || !(dow >= 0 && dow <= 6)) return null;
  const t = new Date(`${todayISO}T12:00:00Z`);
  const mondayOffset = (t.getUTCDay() + 6) % 7;           // days since this week's Monday
  const target = (dow + 6) % 7;                            // Monday = 0 … Sunday = 6
  t.setUTCDate(t.getUTCDate() - mondayOffset + 7 + target);
  return t.toISOString().slice(0, 10);
}

/**
 * The date a create should carry when the message says "next <weekday>" (one
 * weekday, said once, nothing else dating it) and the model put it on that
 * weekday in another week. Null when there is nothing to correct.
 */
export function correctNextWeekday(date: unknown, message: unknown, todayISO: string): string | null {
  const d = String(date ?? "").slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || !/^\d{4}-\d{2}-\d{2}$/.test(todayISO)) return null;
  const text = String(message ?? "").toLowerCase();
  const named = DAYS.filter((day) => new RegExp(`\\b${day}s?\\b`).test(text));
  if (named.length !== 1) return null;
  if (!new RegExp(`\\bnext\\s+${named[0]}\\b`).test(text)) return null;
  // another explicit date in the message decides instead
  if (/\b(?:tomorrow|yesterday|today)\b|\d{4}-\d{2}-\d{2}|\b\d{1,2}\/\d{1,2}\b|\bevery\b|\beach\b|\bweekly\b|\bafter\s+next\b|\bin\s+(?:a|one|two|\d+)\s+weeks?\b/.test(text)) return null;
  const dow = DAYS.indexOf(named[0]);
  const want = nextNamedWeekday(todayISO, dow);
  if (!want || d === want) return null;
  // only the WEEK is corrected: the model's date must already be that weekday
  return new Date(`${d}T12:00:00Z`).getUTCDay() === dow ? want : null;
}
