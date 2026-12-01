// "Two coffees, $5 each" is two expenses (owner ruling, 2026-11-30: identical
// purchases are legitimate — I14 — and a message that says two must produce
// two records, like "one food = one entry", Rule 11a).
//
// The chat model sometimes answers that message with ONE create_expense of
// $5 (or one of $10). The server does not depend on it: before a round runs,
// `splitEachExpenseCalls` turns such a call into one $5 call per purchase.
//
// Narrow on purpose: only an explicit count (a number or a count word) in
// front of a price followed by "each" / "apiece". "$5 each" with no count,
// "two of us paid $15 each", or anything the model already sent as separate
// calls is left alone.

const COUNT_WORDS: Record<string, number> = {
  two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, couple: 2, pair: 2,
};
/** More than this is not a run of purchases to file one by one. */
export const MAX_EACH_COUNT = 12;

export interface EachPurchase {
  /** How many were bought. */
  count: number;
  /** The price of one, in dollars. */
  unit: number;
  /** The words the claim was read from ("two coffees, $5 each"). */
  phrase: string;
}

const COUNT = `(\\d{1,2}|${Object.keys(COUNT_WORDS).join("|")})`;
// count · up to five words (no digits, no $) · optional "at/for/," · $price · each
const EACH_RE = new RegExp(
  `\\b(?:a\\s+)?${COUNT}\\s+(?:of\\s+)?((?:[a-z][\\w'’-]*\\s*){1,5}?)[,:]?\\s*(?:at|for|@|costing|,)?\\s*\\$\\s?(\\d{1,6}(?:\\.\\d{1,2})?)\\s*(?:each|apiece|a\\s+piece|per\\s+(?:one|piece|item))\\b`,
  "gi",
);
/** A count of people sharing a bill is not a count of purchases. */
const PEOPLE_RE = /^(?:of\s+(?:us|them|you)|us|people|persons|friends|guys|kids|adults|children|we)\b/i;

/** Every "<count> <things> … $<price> each" the user wrote. */
export function eachPurchasesIn(message: string): EachPurchase[] {
  const out: EachPurchase[] = [];
  const text = String(message || "").toLowerCase();
  for (const m of text.matchAll(EACH_RE)) {
    const rawCount = m[1];
    const count = /^\d+$/.test(rawCount) ? Number(rawCount) : COUNT_WORDS[rawCount];
    const noun = String(m[2] || "").trim();
    const unit = Number(m[3]);
    if (!count || count < 2 || count > MAX_EACH_COUNT) continue;
    if (!noun || PEOPLE_RE.test(noun)) continue;
    if (!(unit > 0)) continue;
    out.push({ count, unit, phrase: m[0].trim() });
  }
  return out;
}

const sameMoney = (a: number, b: number) => Math.abs(a - b) < 0.005;
const amountOf = (input: any): number => {
  const v = input?.amount;
  const n = typeof v === "number" ? v : parseFloat(String(v ?? ""));
  return Number.isFinite(n) ? n : NaN;
};

export interface ExpenseCall { name: string; input: Record<string, any> }

/**
 * For the create_expense calls of one round, the calls to run instead: a map
 * from the index of a call to the inputs that replace it (one per purchase,
 * each at the unit price). Calls not in the map run as they are.
 *
 * A claim is satisfied when the round already holds `count` calls at the
 * unit price; otherwise ONE call at the unit price (or at the total) is
 * expanded to make up the count. `alreadySplit` holds the claims handled in
 * an earlier round of the same turn, so a later round never adds more.
 */
export function splitEachExpenseCalls(
  calls: ExpenseCall[],
  userMessage: string,
  alreadySplit: Set<string> = new Set(),
): Map<number, Array<Record<string, any>>> {
  const out = new Map<number, Array<Record<string, any>>>();
  const used = new Set<number>();
  for (const claim of eachPurchasesIn(userMessage)) {
    const key = `${claim.count}x${claim.unit}`;
    if (alreadySplit.has(key)) continue;
    const expenseIdx = calls.map((c, i) => (c.name === "create_expense" && !used.has(i) ? i : -1)).filter((i) => i >= 0);
    const atUnit = expenseIdx.filter((i) => sameMoney(amountOf(calls[i].input), claim.unit));
    const atTotal = expenseIdx.filter((i) => sameMoney(amountOf(calls[i].input), claim.unit * claim.count));
    if (atUnit.length >= claim.count) { atUnit.slice(0, claim.count).forEach((i) => used.add(i)); continue; }
    let target: number | undefined;
    let copies: number;
    if (atUnit.length > 0) {
      target = atUnit[0];
      copies = claim.count - atUnit.length + 1;
      atUnit.forEach((i) => used.add(i));
    } else if (atTotal.length === 1) {
      target = atTotal[0];
      copies = claim.count;
      used.add(target);
    } else {
      continue; // nothing in this round is this purchase: leave the round alone
    }
    const base = calls[target].input;
    out.set(target, Array.from({ length: copies }, () => ({ ...base, amount: claim.unit })));
    alreadySplit.add(key);
  }
  return out;
}
