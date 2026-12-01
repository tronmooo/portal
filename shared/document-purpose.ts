// shared/document-purpose.ts — what a document is FOR, before anything is proposed.
// =============================================================================
//
// OWNER, 2026-12-01 (a receipt from Sunny Day Cafe, reviewed): "it wouldn't
// create a tracker for the total amount … It doesn't always have to create a
// tracker … if I just want to save the total amount and just have it as an
// expense because it's a receipt." Then: "Redesign the Universal Document
// Intelligence and Suggested Actions System … the current system treats
// extracted numeric values as potential trackers rather than understanding the
// document's purpose, context and relationships between fields."
//
// What had happened: the planner proposed "Start tracking Subtotal / Tax / Tax
// Rate / Total Amount / Transaction Time" — five charts — and NO expense. The
// reasoner had tagged the total `financial` without saying what kind of money
// it was, so no expense action was built, and the tracker pass then read every
// row by SHAPE alone ("does it parse as a number?") with no idea it was looking
// at one purchase.
//
// This module is the step that was missing, and it is the ONE place the
// question is answered, for every document type:
//
//   1. PURPOSE — what the document represents (a purchase, a bill, a pay stub,
//      a statement, coverage, a measurement, an identity document, an
//      agreement, a prescription, or something general), and therefore which
//      Portol modules may receive anything from it (`modulesFor`).
//   2. TRANSACTION — when the document records money that moved, which rows
//      ARE that one transaction: merchant, total, subtotal, tax, tip, line
//      items, date, time, order number, payment method. One transaction is one
//      record; its parts are never records of their own.
//   3. TRACKER ELIGIBILITY — whether a row is a measurement worth watching
//      over time. Never a part of a transaction, never money on a
//      transactional document, never an identifier, a timestamp or document
//      metadata; money elsewhere may only ADD TO a tracker the person already
//      keeps; a new chart is always offered unticked.
//
// Words decide purpose only through the document's own type and its rows'
// own labels — there is no receipt branch in the planner. A pay stub, an
// invoice and a fuel receipt go through the same three questions.
//
// Pure: no I/O. Pinned by tests/document-purpose.test.ts and the fixture suite.
// =============================================================================

import { normalizeDateString } from "./extraction-normalize";
import { canonicalExpenseCategory } from "./category-canon";
import { matchHealthMetric } from "./extraction-destinations";

// ─── Purpose ─────────────────────────────────────────────────────────────────

export type DocumentPurpose =
  | "purchase"      // money that left: a receipt, a paid invoice, an order
  | "bill"          // money that is OWED: an unpaid invoice, a bill, a fine
  | "income"        // money that arrived: a pay stub, a payout, a deposit slip
  | "statement"     // balances over a period: bank, card, loan, utility account
  | "coverage"      // insurance, warranty, service plan
  | "measurement"   // readings: lab results, vitals, inspections, service logs
  | "identity"      // licence, passport, ID card, registration
  | "agreement"     // lease, contract, terms
  | "prescription"  // medications ordered for someone
  | "general";      // anything else — reviewed, never guessed into a record

/** The Portol modules a document may feed. The review shows only these. */
export type PortolModule =
  | "finance" | "income" | "assets" | "liabilities" | "health" | "trackers"
  | "calendar" | "tasks" | "profile" | "contacts" | "notes" | "documents";

export const MODULE_LABEL: Record<PortolModule, string> = {
  finance: "Finances & expenses",
  income: "Income",
  assets: "Assets & maintenance",
  liabilities: "Liabilities & bills",
  health: "Health & medications",
  trackers: "Trackers",
  calendar: "Calendar & dates",
  tasks: "Tasks & reminders",
  profile: "Profile information",
  contacts: "Contacts",
  notes: "Notes",
  documents: "Document storage",
};

export const PURPOSE_LABEL: Record<DocumentPurpose, string> = {
  purchase: "Purchase",
  bill: "Bill",
  income: "Income",
  statement: "Statement",
  coverage: "Coverage",
  measurement: "Measurements",
  identity: "Identity document",
  agreement: "Agreement",
  prescription: "Prescription",
  general: "Document",
};

/**
 * Which modules a purpose may feed. `documents` is always there: every
 * extracted value is saved with the document whatever else happens.
 */
export function modulesFor(purpose: DocumentPurpose): PortolModule[] {
  const base: PortolModule[] = ["documents"];
  switch (purpose) {
    case "purchase": return ["finance", "assets", "calendar", "trackers", "notes", ...base];
    case "bill": return ["finance", "liabilities", "calendar", "tasks", ...base];
    case "income": return ["income", "finance", "calendar", ...base];
    case "statement": return ["finance", "liabilities", "trackers", "calendar", ...base];
    case "coverage": return ["liabilities", "assets", "profile", "calendar", "tasks", "contacts", ...base];
    case "measurement": return ["trackers", "health", "profile", "assets", "calendar", "tasks", "notes", ...base];
    case "identity": return ["profile", "calendar", "tasks", ...base];
    case "agreement": return ["liabilities", "calendar", "tasks", "contacts", "notes", ...base];
    case "prescription": return ["health", "calendar", "tasks", "notes", ...base];
    default: return ["profile", "calendar", "tasks", "notes", "trackers", "finance", "contacts", ...base];
  }
}

/** A purpose whose money is ONE transaction rather than a set of figures. */
export function isTransactional(purpose: DocumentPurpose): boolean {
  return purpose === "purchase" || purpose === "bill" || purpose === "income";
}

export interface PurposeRow {
  id: string;
  key: string;
  label: string;
  value: unknown;
  date?: string | null;
  roles?: readonly string[];
}

export interface PurposeReading {
  purpose: DocumentPurpose;
  label: string;
  /** 0–1. Below `PURPOSE_CONFIDENT` nothing is pre-selected from the purpose. */
  confidence: number;
  modules: PortolModule[];
  /** In words, for the review header: "Read as a purchase — a total and a merchant". */
  reason: string;
}

export const PURPOSE_CONFIDENT = 0.6;

const norm = (s: unknown) => String(s ?? "").toLowerCase().replace(/[_\-.]+/g, " ").replace(/([a-z])([A-Z])/g, "$1 $2").replace(/\s+/g, " ").trim();
const rowText = (r: PurposeRow) => norm(`${spaceCamel(r.key)} ${r.label}`);
function spaceCamel(s: string): string {
  return String(s ?? "").replace(/([a-z0-9])([A-Z])/g, "$1 $2");
}

// The document's own type is the strongest evidence; each pattern is checked
// in order, so "earnings statement" is income before it is a statement and
// "prescription receipt" is a purchase before it is a prescription.
const TYPE_PATTERNS: Array<[DocumentPurpose, RegExp]> = [
  ["income", /\b(pay ?stub|payslip|pay slip|earnings statement|payroll|salary slip|direct deposit|w ?2|1099|remittance advice|payout)\b/],
  ["purchase", /\b(receipt|purchase|order confirmation|sales slip|transaction record|checkout|paid invoice)\b/],
  ["bill", /\b(invoice|bill|citation|ticket|fine|statement of charges|amount due notice|toll)\b/],
  ["prescription", /\b(prescription|rx|medication list|pharmacy label)\b/],
  ["coverage", /\b(insurance|policy|declarations?|coverage|warranty|service plan|protection plan)\b/],
  ["statement", /\b(statement|account summary|balance summary)\b/],
  ["measurement", /\b(lab|labs|laboratory|blood|panel|test results?|biometric|wellness|vitals?|screening|inspection|service record|maintenance record|odometer|readings?|medical report|health report|check ?up|physical exam)\b/],
  ["identity", /\b(licen[cs]e|passport|id card|identification|birth certificate|social security|registration card|green card|visa|permit)\b/],
  ["agreement", /\b(lease|contract|agreement|terms of service|rental agreement)\b/],
];

const MONEY_VALUE = /^\s*[-(]?\s*[$€£¥]?\s*-?\d[\d,]*(\.\d+)?\s*\)?\s*$/;

/** A row's value as a positive amount of money, or null. */
export function moneyOf(value: unknown): number | null {
  if (typeof value === "number") return isFinite(value) ? value : null;
  const s = String(value ?? "").trim();
  if (!s || !MONEY_VALUE.test(s)) return null;
  const n = Number(s.replace(/[^0-9.\-]/g, ""));
  return isFinite(n) ? n : null;
}

/**
 * What this document is for.
 *
 * Evidence, strongest first: the type the classifier or reasoner named; then
 * the rows themselves (a gross/net pay pair is income; a total beside a
 * merchant is a purchase; two or more readings the health registry knows are
 * measurements). A paid invoice is a purchase; an unpaid receipt is not a
 * thing. With nothing to go on the answer is `general`, at low confidence, and
 * the review asks rather than routes.
 */
export function classifyDocumentPurpose(input: {
  documentType?: string | null;
  label?: string | null;
  rows: readonly PurposeRow[];
  financialStatus?: string | null;
}): PurposeReading {
  const type = norm(`${input.documentType ?? ""} ${input.label ?? ""}`);
  const rows = input.rows;
  const texts = rows.map(rowText);
  const has = (re: RegExp) => texts.some((t) => re.test(t));
  const paid = input.financialStatus === "paid";

  let purpose: DocumentPurpose | null = null;
  let confidence = 0;
  let reason = "";

  for (const [p, re] of TYPE_PATTERNS) {
    if (re.test(type)) {
      purpose = p;
      confidence = 0.85;
      reason = `the document is a ${input.documentType || input.label}`;
      break;
    }
  }

  // An invoice that says it was paid recorded a purchase; a receipt is paid
  // by definition. The financial-status engine has already read the page.
  if (purpose === "bill" && paid) {
    purpose = "purchase";
    reason = `${reason}, marked paid`;
  }

  // Rows, when the type said nothing (or only something general).
  if (!purpose) {
    const healthHits = rows.filter((r) => matchHealthMetric(r.key) || matchHealthMetric(r.label)).length;
    const hasTotal = has(/\b(total|amount paid|amount due|grand total|balance due)\b/);
    const hasMerchant = has(/\b(merchant|vendor|store|seller|restaurant|cafe|business name|sold by)\b/);
    const hasItems = has(/\b(line items?|items? purchased|qty|quantity)\b/) || has(/\bsub ?total\b/);
    if (has(/\b(net pay|gross pay|take home|earnings|ytd gross)\b/)) {
      purpose = "income"; confidence = 0.75; reason = "it lists gross and net pay";
    } else if (hasTotal && (hasMerchant || hasItems) && !has(/\b(due date|pay by|payment due)\b/)) {
      purpose = "purchase"; confidence = 0.7; reason = "a total beside a merchant and what was bought";
    } else if (hasTotal && has(/\b(due date|pay by|payment due|amount due)\b/)) {
      purpose = paid ? "purchase" : "bill"; confidence = 0.65; reason = "an amount with a date it is due";
    } else if (healthHits >= 2) {
      purpose = "measurement"; confidence = 0.7; reason = `${healthHits} readings the app recognises`;
    } else if (has(/\b(opening|closing|statement) balance\b/)) {
      purpose = "statement"; confidence = 0.6; reason = "opening and closing balances";
    } else if (has(/\b(policy (number|no)|premium|deductible|insured)\b/)) {
      purpose = "coverage"; confidence = 0.6; reason = "a policy and its terms";
    }
  }

  const final = purpose ?? "general";
  return {
    purpose: final,
    label: PURPOSE_LABEL[final],
    confidence: purpose ? confidence : 0.3,
    modules: modulesFor(final),
    reason: purpose ? reason : "nothing on the page says what it is for",
  };
}

// ─── The transaction ─────────────────────────────────────────────────────────

export interface TransactionLine {
  name: string;
  amount?: number;
  quantity?: number;
  itemIds: string[];
}

export interface TransactionPart {
  itemId: string;
  value: number;
}

/**
 * One transaction, assembled from the rows that state it. Every row listed in
 * `memberItemIds` belongs to THIS record and to no other: it never becomes an
 * expense, a tracker or a field of its own.
 */
export interface TransactionReading {
  direction: "out" | "in";
  amount: number | null;
  amountItemId?: string;
  /** How the amount was found: printed as the total, or added up from parts. */
  amountBasis: "stated" | "summed" | "single" | "none";
  counterparty?: { name: string; itemId: string };
  date?: { iso: string; itemId: string };
  time?: { value: string; itemId: string };
  subtotal?: TransactionPart;
  tax?: TransactionPart;
  taxRate?: { value: string; itemId: string };
  tip?: TransactionPart;
  discount?: TransactionPart;
  fees: TransactionPart[];
  /** Income only: what was earned before deductions. */
  gross?: TransactionPart;
  deductions: TransactionPart[];
  period?: { start?: string; end?: string; itemIds: string[] };
  lineItems: TransactionLine[];
  /** Order #, cashier, register, card ending, payment method… */
  references: Array<{ label: string; value: string; itemId: string }>;
  memberItemIds: string[];
  /** canonical expense category, or "" for income */
  category: string;
}

const RE = {
  counterpartyOut: /\b(merchant|vendor|store|seller|business|company|restaurant|cafe|shop|payee|provider|biller|billed by|sold by|retailer|pharmacy|clinic|hospital|garage|dealer)( name)?\b/,
  counterpartyIn: /\b(employer|company|payer|paid by|from|organization|business)( name)?\b/,
  notCounterparty: /\b(phone|fax|address|street|city|zip|postal|email|website|url|number|no|id|code|hours)\b/,
  total: /\b(grand total|total amount|amount paid|total paid|total charged|amount charged|total due|amount due|balance due|total)\b/,
  subtotal: /\bsub ?total\b/,
  taxRate: /\btax ?(rate|percent(age)?)\b/,
  tax: /\b(tax|taxes|vat|gst|hst|sales tax)\b/,
  tip: /\b(tip|gratuity)\b/,
  discount: /\b(discount|savings|coupon|promo)\b/,
  fee: /\b(shipping|delivery|service fee|surcharge|bag fee|convenience fee|handling)\b/,
  netPay: /\b(net pay|take home|net amount|net earnings|deposit amount|amount deposited)\b/,
  grossPay: /\b(gross pay|gross earnings|gross amount|total earnings|gross)\b/,
  deduction: /\b(deduction|withholding|withheld|federal|state tax|fica|social security|medicare|401 ?k|retirement|health insurance|dental|vision|garnish)\b/,
  periodStart: /\b(period (start|begin|from)|pay period start|start date)\b/,
  periodEnd: /\b(period end|pay period end|period to|end date)\b/,
  txDate: /\b(transaction|purchase|order|sale|receipt|invoice|pay|payment|check|deposit|service|visit)? ?date\b/,
  notTxDate: /\b(due|expir|renew|birth|effective|maturity|return by|warranty|issue|period)\b/,
  time: /\b(time|timestamp)\b/,
  lineItem: /\b(line ?items?|items? purchased|purchased items?|order items?|products?|items?)\b/,
  lineAmount: /\b(price|amount|total|cost|subtotal|line total|ext(ended)? price)\b$/,
  lineQty: /\b(qty|quantity|count|units?)\b$/,
  reference: /\b(order|receipt|invoice|transaction|confirmation|reference|ticket|check|table|server|cashier|register|terminal|store number|store no|auth(orization)?|approval|card ending|last 4|last four|payment method|paid with|card type|tender|account ending|pay ?(date)? ?id|employee id|check number)\b/,
};

const TIME_VALUE = /^\s*\d{1,2}:\d{2}(:\d{2})?\s*([ap]\.?m\.?)?\s*$/i;
const PERCENT_VALUE = /^\s*\d+(\.\d+)?\s*%\s*$/;

function lineItemName(text: string): string {
  return text
    .replace(RE.lineItem, "")
    .replace(RE.lineAmount, "")
    .replace(RE.lineQty, "")
    .replace(/\b(name|description)\b/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function titleCase(s: string): string {
  return s.replace(/\b([a-z])/g, (m) => m.toUpperCase());
}

/**
 * The one transaction a transactional document records.
 *
 * Returns null for a document that is not transactional. Everything is read
 * from labels and arithmetic — the total is the row printed as the total, else
 * the money row the others add up to, else subtotal + tax + tip − discount.
 * A line item's price, the subtotal and the tax are PARTS of that amount.
 */
export function readTransaction(
  rows: readonly PurposeRow[],
  purpose: DocumentPurpose,
  opts: { documentType?: string | null } = {},
): TransactionReading | null {
  if (!isTransactional(purpose)) return null;
  const direction: "out" | "in" = purpose === "income" ? "in" : "out";
  const t: TransactionReading = {
    direction, amount: null, amountBasis: "none", fees: [], deductions: [],
    lineItems: [], references: [], memberItemIds: [], category: "",
  };
  const member = new Set<string>();
  const lines = new Map<string, TransactionLine>();
  let totalRow: TransactionPart | undefined;
  let netRow: TransactionPart | undefined;
  const otherMoney: TransactionPart[] = [];

  for (const r of rows) {
    const text = rowText(r);
    const raw = String(r.value ?? "").trim();
    if (!raw) continue;
    const amount = moneyOf(r.value);
    const iso = normalizeDateString(r.date) || (/\d/.test(raw) ? normalizeDateString(raw) : null);

    // ── Line items: "line Items Avocado Toast price", "Items 2 Quantity" ──
    if (RE.lineItem.test(text) && (RE.lineAmount.test(text) || RE.lineQty.test(text) || amount === null)) {
      const name = titleCase(lineItemName(norm(spaceCamel(r.label || r.key)))) || `Item ${lines.size + 1}`;
      const line = lines.get(name) ?? { name, itemIds: [] };
      if (RE.lineQty.test(text) && amount !== null) line.quantity = amount;
      else if (amount !== null) line.amount = amount;
      else if (!line.amount && raw.length < 80) line.name = raw;
      line.itemIds.push(r.id);
      lines.set(name, line);
      member.add(r.id);
      continue;
    }

    // ── Who the money went to (or came from) ──
    const cpRe = direction === "out" ? RE.counterpartyOut : RE.counterpartyIn;
    if (!t.counterparty && amount === null && !iso && cpRe.test(text) && !RE.notCounterparty.test(text)
      && raw.length <= 80) {
      t.counterparty = { name: raw, itemId: r.id };
      member.add(r.id);
      continue;
    }

    // ── When ──
    if (TIME_VALUE.test(raw) || (RE.time.test(text) && !iso && amount === null) || (RE.time.test(text) && TIME_VALUE.test(raw))) {
      if (!t.time) t.time = { value: raw, itemId: r.id };
      member.add(r.id);
      continue;
    }
    if (iso && !RE.notTxDate.test(text) && RE.txDate.test(text)) {
      if (!t.date) t.date = { iso, itemId: r.id };
      member.add(r.id);
      continue;
    }
    if (iso && direction === "in" && (RE.periodStart.test(text) || RE.periodEnd.test(text))) {
      t.period = t.period ?? { itemIds: [] };
      if (RE.periodStart.test(text)) t.period.start = iso; else t.period.end = iso;
      t.period.itemIds.push(r.id);
      member.add(r.id);
      continue;
    }

    // ── A rate is not an amount ──
    if (RE.taxRate.test(text) || (RE.tax.test(text) && PERCENT_VALUE.test(raw))) {
      t.taxRate = { value: raw, itemId: r.id };
      member.add(r.id);
      continue;
    }

    // ── Money ──
    if (amount !== null && amount !== 0) {
      const part = { itemId: r.id, value: Math.abs(amount) };
      if (direction === "in") {
        if (RE.netPay.test(text)) { netRow = part; member.add(r.id); continue; }
        if (RE.grossPay.test(text) && !/ytd|year to date/.test(text)) { t.gross = t.gross ?? part; member.add(r.id); continue; }
        if (RE.deduction.test(text) && !/ytd|year to date/.test(text)) { t.deductions.push(part); member.add(r.id); continue; }
        if (/ytd|year to date/.test(text)) { member.add(r.id); continue; }
      }
      if (RE.subtotal.test(text)) { t.subtotal = part; member.add(r.id); continue; }
      if (RE.tip.test(text)) { t.tip = part; member.add(r.id); continue; }
      if (RE.discount.test(text)) { t.discount = part; member.add(r.id); continue; }
      if (RE.tax.test(text)) { t.tax = part; member.add(r.id); continue; }
      if (RE.fee.test(text)) { t.fees.push(part); member.add(r.id); continue; }
      if (RE.total.test(text)) {
        // The largest printed total is THE total ("total savings" is a discount above).
        if (!totalRow || part.value > totalRow.value) totalRow = part;
        member.add(r.id);
        continue;
      }
      if (/\b(amount|paid|charge|price|cost|payment)\b/.test(text)) {
        otherMoney.push(part);
        continue;
      }
    }

    // ── Reference details: order #, cashier, card ending ──
    if (RE.reference.test(text) && raw.length <= 60) {
      t.references.push({ label: r.label || r.key, value: raw, itemId: r.id });
      member.add(r.id);
      continue;
    }
  }

  t.lineItems = Array.from(lines.values());

  // ── The amount ──
  const lineSum = t.lineItems.reduce((n, l) => n + (l.amount ?? 0), 0);
  const parts = (t.subtotal?.value ?? (lineSum || 0)) + (t.tax?.value ?? 0) + (t.tip?.value ?? 0)
    + t.fees.reduce((n, f) => n + f.value, 0) - (t.discount?.value ?? 0);
  if (direction === "in") {
    const pick = netRow ?? totalRow ?? t.gross;
    if (pick) { t.amount = pick.value; t.amountItemId = pick.itemId; t.amountBasis = "stated"; }
    else if (t.gross && t.deductions.length) {
      t.amount = round2(t.gross.value - t.deductions.reduce((n, d) => n + d.value, 0));
      t.amountBasis = "summed";
    }
  } else if (totalRow) {
    t.amount = totalRow.value; t.amountItemId = totalRow.itemId; t.amountBasis = "stated";
  } else if (parts > 0 && (t.subtotal || t.tax || t.tip || lineSum > 0)) {
    t.amount = round2(parts); t.amountBasis = "summed";
  } else if (otherMoney.length === 1) {
    t.amount = otherMoney[0].value; t.amountItemId = otherMoney[0].itemId; t.amountBasis = "single";
    member.add(otherMoney[0].itemId);
  } else if (otherMoney.length > 1) {
    // The amount the others add up to, if one does.
    const sorted = [...otherMoney].sort((a, b) => b.value - a.value);
    const top = sorted[0];
    const rest = sorted.slice(1).reduce((n, p) => n + p.value, 0);
    if (Math.abs(rest - top.value) <= 0.011) {
      t.amount = top.value; t.amountItemId = top.itemId; t.amountBasis = "stated";
      for (const p of otherMoney) member.add(p.itemId);
    }
  }

  t.memberItemIds = Array.from(member);
  t.category = direction === "out"
    ? guessExpenseCategory([t.counterparty?.name, opts.documentType, ...t.lineItems.map((l) => l.name)].filter(Boolean).join(" "))
    : "";
  if (t.amount === null && !t.counterparty && t.lineItems.length === 0) return null;
  return t;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

// ─── Category ────────────────────────────────────────────────────────────────

const CATEGORY_WORDS: Array<[string, RegExp]> = [
  ["food", /\b(cafe|caf[eé]|coffee|restaurant|diner|bistro|grill|bakery|pizza|burger|taco|sushi|bar|pub|brewery|deli|kitchen|eatery|latte|espresso|toast|muffin|sandwich|meal|dining|food|grocery|groceries|supermarket|market|whole foods|trader joe|safeway|kroger|costco)\b/],
  ["transport", /\b(uber|lyft|taxi|cab|transit|metro|subway|train|bus|parking|toll|fare)\b/],
  ["vehicle", /\b(gas|fuel|gasoline|diesel|shell|chevron|exxon|mobil|oil change|tire|auto|car wash|mechanic|repair shop|dmv|smog)\b/],
  ["health", /\b(pharmacy|cvs|walgreens|rite aid|clinic|hospital|doctor|dental|dentist|medical|vision|optometr|prescription|copay)\b/],
  ["pet", /\b(vet|veterinary|petco|petsmart|pet|grooming)\b/],
  ["entertainment", /\b(cinema|movie|theater|theatre|concert|tickets?|museum|bowling|arcade|netflix|spotify|game)\b/],
  ["utilities", /\b(electric|electricity|water|sewer|internet|cable|phone bill|utility|power company|gas company)\b/],
  ["travel", /\b(hotel|motel|airbnb|airline|flight|airport|resort|inn)\b/],
  ["shopping", /\b(store|shop|mart|target|walmart|amazon|best buy|home depot|lowe'?s|hardware|clothing|apparel|mall|retail|outlet)\b/],
  ["education", /\b(tuition|school|university|college|course|textbook|bookstore)\b/],
  ["insurance", /\b(insurance|premium)\b/],
  ["housing", /\b(rent|mortgage|hoa|landlord|property management)\b/],
];

/** A canonical expense category from the words on a transaction, or "general". */
export function guessExpenseCategory(text: string): string {
  const s = norm(text);
  for (const [cat, re] of CATEGORY_WORDS) if (re.test(s)) return canonicalExpenseCategory(cat);
  return "general";
}

// ─── Tracker eligibility ─────────────────────────────────────────────────────

export type TrackerVerdict =
  | { eligible: false; reason: string }
  | { eligible: true; appendOnly: boolean; reason: string };

/**
 * May this row become (or join) a tracker?
 *
 * The tracker pass in the planner asks this BEFORE it asks whether a value
 * parses as a number. A number on a page is not a measurement because it is a
 * number: it is one because the document is measuring something.
 *
 *   • part of the transaction            → no (it is the expense's detail)
 *   • a time of day                      → no (a timestamp is not a reading)
 *   • money on a transactional document  → no (the transaction records it)
 *   • money or a rate anywhere else      → only ADD TO an existing tracker
 *   • a bare unitless number on a
 *     transactional, identity or
 *     agreement document                 → no
 *   • anything else that measures        → yes; a NEW chart starts unticked
 */
export function trackerVerdict(input: {
  row: PurposeRow;
  purpose: DocumentPurpose;
  transaction: TransactionReading | null;
  basis: "health_metric" | "measured" | "money" | "numeric";
  unit?: string | null;
}): TrackerVerdict {
  const { row, purpose, transaction, basis } = input;
  const raw = String(row.value ?? "").trim();
  const text = rowText(row);
  if (transaction?.memberItemIds.includes(row.id)) {
    return { eligible: false, reason: transaction.direction === "in" ? "part of the income record" : "part of the purchase" };
  }
  if (TIME_VALUE.test(raw) || (RE.time.test(text) && !/duration|minutes|hours|elapsed|total time/.test(text))) {
    return { eligible: false, reason: "a time of day, not a measurement" };
  }
  if ((row.roles ?? []).includes("document_metadata") || (row.roles ?? []).includes("reference_only")) {
    return { eligible: false, reason: "document metadata" };
  }
  if (RE.reference.test(text) && basis !== "health_metric") {
    return { eligible: false, reason: "a reference detail" };
  }
  const unit = String(input.unit ?? "").trim();
  const isMoney = basis === "money" || /^[$€£¥]$/.test(unit) || /^[$€£¥]/.test(raw);
  const isRate = PERCENT_VALUE.test(raw) || unit === "%";
  if (isTransactional(purpose) && (isMoney || isRate)) {
    return { eligible: false, reason: purpose === "income" ? "money on a pay record" : "money on a purchase or bill" };
  }
  if ((isTransactional(purpose) || purpose === "identity" || purpose === "agreement" || purpose === "prescription")
    && basis === "numeric" && !unit) {
    return { eligible: false, reason: "a bare number on a document that measures nothing" };
  }
  if (isMoney || isRate) {
    return { eligible: true, appendOnly: true, reason: "a figure worth adding to a tracker you already keep" };
  }
  return { eligible: true, appendOnly: false, reason: basis === "health_metric" ? "a reading the app recognises" : "a measured value" };
}
