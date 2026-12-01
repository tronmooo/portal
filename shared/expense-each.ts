// "Two coffees, $5 each" is two expenses (owner ruling, 2026-11-30: identical
// purchases are legitimate — I14 — and a message that says two must produce
// two records, like "one food = one entry", Rule 11a).
//
// Two pieces, both read from the USER'S words, never from the model's:
//   · `splitEachExpenseCalls` — the chat model sometimes answers that message
//     with ONE create_expense of $5 (or of $10). Before the round runs, such
//     a call becomes one $5 call per purchase.
//   · `expenseRepeatAllowance` — the turn's "one request creates ONE record"
//     guard (findDuplicateCreateInTurn) lets that many same-name expenses
//     through, and refuses the next: "I bought a coffee for $5" answered with
//     two identical calls is still ONE expense.
//
// Narrow on purpose. A claim needs an explicit count (a number or a count
// word) in front of a price followed by "each" / "apiece", and the expense
// must be ABOUT the thing counted (its description names it). Nothing is
// claimed from a message about sharing or owing ("split 3 ways", "my friends
// owe me"), about only part of it ("but I only paid for one"), about
// something already logged, or for a weight or measure ("10 lbs of apples at
// $2 each" is one purchase of apples).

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
  /** What was counted, as the user wrote it ("coffees", "movie tickets"). */
  noun: string;
  /** The words the claim was read from ("two coffees, $5 each"). */
  phrase: string;
}

const COUNT = `(\\d{1,2}|${Object.keys(COUNT_WORDS).join("|")})`;
// count · up to five words (no digits, no $) · optional "at/for/," · $price · each
const EACH_RE = new RegExp(
  `\\b(?:a\\s+)?${COUNT}\\s+(?:of\\s+)?((?:[a-z][\\w'’-]*\\s*){1,5}?)[,:]?\\s*(?:at|for|@|costing|,)?\\s*\\$\\s?(\\d{1,6}(?:\\.\\d{1,2})?)\\s*(?:each|apiece|a\\s+piece|per\\s+(?:one|piece|item))\\b`,
  "gi",
);
/** A message about sharing, owing, paying for part, or something already on file claims nothing. */
const NOT_PURCHASES_RE =
  /\b(?:split|splitting|ways|owe|owes|owed|owing|reimburs\w*|pay\s+(?:me\s+)?back|paid\s+me|only\s+(?:paid|bought|got|used|kept|ate|drank)|already\s+(?:logged|added|recorded|saved|entered|paid|on\s+file|there)|returned|refund\w*)\b/i;
/** A count of people is not a count of purchases. */
const PEOPLE_RE = /\b(?:us|them|you|we|people|persons|friends?|guys|kids|adults|children|coworkers?|colleagues?|roommates?|guests?)\b|^of\s+(?:my|our|the|his|her|their)\b/i;
/** A weight or measure is an amount of one purchase. */
const MEASURE_RE = /^(?:lbs?|pounds?|kgs?|kilos?|kilograms?|oz|ounces?|g|grams?|gallons?|gal|liters?|litres?|l|ml|quarts?|pints?|cups?|feet|foot|ft|yards?|yds?|meters?|metres?|m|inches?|in|miles?|mi|hours?|hrs?|minutes?|mins?|days?|nights?|weeks?|months?|sq|square|cubic)\b/i;

/** A counted phrase that joins things: "coffees and a muffin", "bagels plus donuts". */
const LIST_IN_NOUN_RE = /\b(?:and|plus|or)\b|[&+,]/i;

/** Every "<count> <things> … $<price> each" the user wrote that is a run of purchases. */
export function eachPurchasesIn(message: string): EachPurchase[] {
  const text = String(message || "").toLowerCase();
  if (NOT_PURCHASES_RE.test(text)) return [];
  const out: EachPurchase[] = [];
  for (const m of text.matchAll(EACH_RE)) {
    const rawCount = m[1];
    const count = /^\d+$/.test(rawCount) ? Number(rawCount) : COUNT_WORDS[rawCount];
    let noun = String(m[2] || "").trim();
    const unit = Number(m[3]);
    // "Each" over a LIST ("2 coffees and a muffin, $5 each", "3 bagels and 2
    // coffees, $4 each") names more than one thing: which ones cost the
    // price is a guess, so nothing in the message is claimed (verifier,
    // 2026-12-01: a muffin was counted as a second coffee).
    if (/(?:\band|\bplus|&|,|\+)\s*$/.test(text.slice(0, m.index)) || LIST_IN_NOUN_RE.test(noun)) return [];
    // "two coffees with oat milk": what was counted is the coffees.
    noun = noun.replace(/\s+with\b.*$/, "").trim();
    if (!count || count < 2 || count > MAX_EACH_COUNT) continue;
    if (!noun || PEOPLE_RE.test(noun) || MEASURE_RE.test(noun)) continue;
    if (!(unit > 0)) continue;
    out.push({ count, unit, noun, phrase: m[0].trim() });
  }
  return out;
}

const STOP = new Set(["the", "and", "with", "for", "from", "some", "our", "my", "a", "an", "of", "at", "to", "in", "on"]);
function singular(w: string): string {
  if (w.length > 4 && /(?:ches|shes|xes|sses|zes)$/.test(w)) return w.slice(0, -2);
  if (w.length > 4 && w.endsWith("ies")) return `${w.slice(0, -3)}y`;
  if (w.length > 3 && w.endsWith("s") && !w.endsWith("ss")) return w.slice(0, -1);
  return w;
}
const words = (s: unknown) => String(s ?? "").toLowerCase().split(/[^a-z]+/).filter((w) => w.length >= 3 && !STOP.has(w)).map(singular);

/** Is this expense about what the claim counted? Its description (or vendor) names it. */
export function expenseNamesClaim(input: Record<string, any> | null | undefined, claim: EachPurchase): boolean {
  const said = new Set(words(claim.noun));
  if (said.size === 0) return false;
  return words(`${input?.description ?? ""} ${input?.vendor ?? ""}`).some((w) => said.has(w));
}

const sameMoney = (a: number, b: number) => Math.abs(a - b) < 0.005;
const amountOf = (input: any): number => {
  const v = input?.amount;
  const n = typeof v === "number" ? v : parseFloat(String(v ?? ""));
  return Number.isFinite(n) ? n : NaN;
};

/**
 * How many expenses like this one the user's message asks for: the count of
 * a claim this expense is (same thing named, the unit price), else 1.
 */
export function expenseRepeatAllowance(userMessage: string, input: Record<string, any> | null | undefined): number {
  let allowed = 1;
  for (const claim of eachPurchasesIn(userMessage)) {
    if (sameMoney(amountOf(input), claim.unit) && expenseNamesClaim(input, claim)) allowed = Math.max(allowed, claim.count);
  }
  return allowed;
}

export interface ExpenseCall { name: string; input: Record<string, any> }

/**
 * For the create_expense calls of one round, the calls to run instead: a map
 * from the index of a call to the inputs that replace it (one per purchase,
 * each at the unit price). Calls not in the map run as they are.
 *
 * Only calls that name the counted thing take part. A claim is satisfied
 * when the round already holds `count` such calls at the unit price;
 * otherwise ONE call at the unit price (or at the total) is expanded to make
 * up the count. `alreadySplit` holds the claims handled in an earlier round
 * of the same turn, so a later round never adds more.
 */
export function splitEachExpenseCalls(
  calls: ExpenseCall[],
  userMessage: string,
  alreadySplit: Set<string> = new Set(),
): Map<number, Array<Record<string, any>>> {
  const out = new Map<number, Array<Record<string, any>>>();
  const used = new Set<number>();
  for (const claim of eachPurchasesIn(userMessage)) {
    const key = `${claim.count}x${claim.unit}:${claim.noun}`;
    if (alreadySplit.has(key)) continue;
    const expenseIdx = calls
      .map((c, i) => (c.name === "create_expense" && !used.has(i) && expenseNamesClaim(c.input, claim) ? i : -1))
      .filter((i) => i >= 0);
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
