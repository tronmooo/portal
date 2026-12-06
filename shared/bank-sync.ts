// shared/bank-sync.ts — the rules of "Sync from bank" (Claude + Plaid).
//
// Owner, 2026-12-04: one button on the Finance tab opens a Claude chat with a
// prefilled prompt; Claude reads the bank through the person's Plaid connector
// and hands the rows to Portol through the Portol MCP connector. "Claude copies
// values; Portol computes everything derived."
//
// This module is the pure half (CLAUDE.md "Bank sync rules", BS1–BS7): what a
// row must carry, how a Plaid row becomes a `financial_*` row in the app's own
// sign convention, which pending rows a finished sync removes, which bank rows
// may enter the Portol ledger, and the prompt the button sends. The writes are
// server/bank-sync.ts. Nothing here reads a database or a clock.
//
// Guard: tests/bank-sync-rules.test.ts.

import { majorToMinor } from "./money";
import { normalizeMerchant } from "./finance-calc";

/** `financial_transactions.source` and the connection's holder id for this door. */
export const BANK_SYNC_PROVIDER = "claude_plaid";
/** Prefix of the id stored in the `stripe_*` id columns (their unique indexes are the idempotency). */
export const BANK_SYNC_ID_PREFIX = "claude_plaid:";
export const BANK_SYNC_MAX_ROWS = 100;
/** Re-pulled on every sync so a charge that was pending last time is replaced by its posted row. */
export const BANK_SYNC_OVERLAP_DAYS = 10;
export const BANK_SYNC_FIRST_WINDOW_DAYS = 90;
/** The preference holding the person's choice: do bank rows count in Portol's own figures? */
export const BANK_SYNC_PREF_KEY = "bank_sync_settings";

export interface BankSyncSettings {
  /** Bank transactions are added to the Portol ledger (expenses / income), so every Finance figure counts them. */
  ledger: boolean;
}
export const DEFAULT_BANK_SYNC_SETTINGS: BankSyncSettings = { ledger: true };

export function parseBankSyncSettings(raw: string | null | undefined): BankSyncSettings {
  if (!raw) return { ...DEFAULT_BANK_SYNC_SETTINGS };
  try {
    const v = JSON.parse(raw);
    return { ledger: typeof v?.ledger === "boolean" ? v.ledger : DEFAULT_BANK_SYNC_SETTINGS.ledger };
  } catch {
    return { ...DEFAULT_BANK_SYNC_SETTINGS };
  }
}

export function externalKey(externalId: string): string {
  return `${BANK_SYNC_ID_PREFIX}${externalId}`;
}
export function externalIdOf(key: string | null | undefined): string | null {
  const k = String(key || "");
  return k.startsWith(BANK_SYNC_ID_PREFIX) ? k.slice(BANK_SYNC_ID_PREFIX.length) : null;
}

// ── Reading what the outside app sent ───────────────────────────────────────

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

function text(v: unknown, max = 300): string | null {
  if (typeof v !== "string") return null;
  // A NUL cannot be stored; other control characters have no place in a label.
  const s = v.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  return s ? s.slice(0, max) : null;
}

function day(v: unknown): string | null {
  const s = typeof v === "string" ? v.trim().slice(0, 10) : "";
  if (!DAY_RE.test(s)) return null;
  const d = new Date(`${s}T00:00:00Z`);
  return Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s ? null : s;
}

/**
 * A money value as the bank gave it: `<name>_cents` (a whole number) or
 * `<name>` in the currency's major unit (12.34). Never both guessed: when the
 * two are sent and disagree the value is refused; a value that is not a plain
 * finite number is refused, not read as zero.
 */
export function readMoney(row: Record<string, unknown>, name: string, currency: string): { ok: true; minor: number | null } | { ok: false; reason: string } {
  const centsKey = `${name}_cents`;
  const hasCents = row[centsKey] !== undefined && row[centsKey] !== null;
  const hasMajor = row[name] !== undefined && row[name] !== null;
  if (!hasCents && !hasMajor) return { ok: true, minor: null };
  let fromCents: number | null = null;
  let fromMajor: number | null = null;
  if (hasCents) {
    const n = row[centsKey];
    if (typeof n !== "number" || !Number.isFinite(n) || !Number.isInteger(n)) return { ok: false, reason: `${centsKey} must be a whole number of cents` };
    fromCents = n;
  }
  if (hasMajor) {
    const n = row[name];
    if (typeof n !== "number" || !Number.isFinite(n)) return { ok: false, reason: `${name} must be a number` };
    fromMajor = majorToMinor(n, currency);
  }
  if (fromCents !== null && fromMajor !== null && fromCents !== fromMajor) {
    return { ok: false, reason: `${name} and ${centsKey} disagree` };
  }
  const minor = fromCents ?? fromMajor!;
  if (Math.abs(minor) > 1e13) return { ok: false, reason: `${name} is out of range` };
  return { ok: true, minor };
}

// ── Accounts ────────────────────────────────────────────────────────────────

export type BankAccountType = "depository" | "credit" | "loan" | "investment" | "other";

/** Plaid's account `type` (and, failing that, its subtype) → Portol's bucket. */
export function bankAccountType(type: unknown, subtype: unknown): BankAccountType {
  const t = String(type || "").toLowerCase();
  const s = String(subtype || "").toLowerCase();
  if (t === "depository") return "depository";
  if (t === "credit") return "credit";
  if (t === "loan") return "loan";
  if (t === "investment" || t === "brokerage") return "investment";
  if (/credit/.test(s)) return "credit";
  if (/mortgage|loan|line of credit|heloc/.test(s)) return "loan";
  if (/checking|savings|money market|cd\b|cash management|prepaid/.test(s)) return "depository";
  if (/401k|ira|brokerage|529|roth|pension|retirement/.test(s)) return "investment";
  return "other";
}

export function isDebtType(t: BankAccountType): boolean {
  return t === "credit" || t === "loan";
}

export interface NormalizedBankAccount {
  externalId: string;
  institutionName: string | null;
  accountName: string | null;
  accountType: BankAccountType;
  /** Stripe-era columns the Finance tab already reads. */
  accountCategory: "cash" | "credit" | "investment" | "other";
  accountSubcategory: string | null;
  lastFour: string | null;
  currency: string;
  /** Signed from the holder's side: cash positive, debt negative. Null when the bank gave none. */
  currentBalance: number | null;
  availableBalance: number | null;
  balanceAsOf: string | null;
}

export type RowResult<T> = { ok: true; value: T } | { ok: false; reason: string };

export function normalizeBankAccount(raw: unknown): RowResult<NormalizedBankAccount> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, reason: "not an object" };
  const row = raw as Record<string, unknown>;
  const externalId = text(row.external_id, 200);
  if (!externalId) return { ok: false, reason: "external_id is required" };
  const currency = (text(row.currency, 8) || "usd").toLowerCase();
  const type = bankAccountType(row.type, row.subtype);
  const cur = readMoney(row, "current", currency);
  if (!cur.ok) return { ok: false, reason: cur.reason };
  const avail = readMoney(row, "available", currency);
  if (!avail.ok) return { ok: false, reason: avail.reason };
  // Only the last four digits are ever kept, whatever was sent.
  const digits = String(row.last_four ?? "").replace(/\D/g, "");
  const lastFour = digits.length >= 2 ? digits.slice(-4) : null;
  const asOf = typeof row.balance_as_of === "string" && !Number.isNaN(Date.parse(row.balance_as_of))
    ? new Date(row.balance_as_of).toISOString() : null;
  // A bank reports what is OWED on a card or loan as a positive number.
  const debt = isDebtType(type);
  const signed = (m: number | null) => (m == null ? null : debt ? -Math.abs(m) : m);
  return {
    ok: true,
    value: {
      externalId,
      institutionName: text(row.institution_name, 120),
      accountName: text(row.account_name, 160),
      accountType: type,
      accountCategory: type === "depository" ? "cash" : type === "credit" || type === "loan" ? "credit" : type === "investment" ? "investment" : "other",
      accountSubcategory: text(row.subtype, 60)?.toLowerCase().replace(/\s+/g, "_") ?? null,
      lastFour,
      currency,
      currentBalance: signed(cur.minor),
      // What can still be spent is not a debt figure: it keeps its sign.
      availableBalance: avail.minor,
      balanceAsOf: asOf,
    },
  };
}

// ── Transactions ────────────────────────────────────────────────────────────

/** Plaid's primary category → the category names the Finance tab already uses. */
export function portolCategory(primary: string | null, detail: string | null): string | null {
  const p = (primary || "").toUpperCase().replace(/[\s-]+/g, "_");
  const d = (detail || "").toUpperCase().replace(/[\s-]+/g, "_");
  if (!p && !d) return null;
  if (/PET/.test(d)) return "pet";
  if (/INSURANCE/.test(d)) return "insurance";
  switch (p) {
    case "FOOD_AND_DRINK": return "food";
    case "RENT_AND_UTILITIES": return /_RENT$/.test(d) ? "housing" : "utilities";
    case "HOME_IMPROVEMENT": return "housing";
    case "TRANSPORTATION": return "transport";
    case "MEDICAL": return "health";
    case "ENTERTAINMENT": return "entertainment";
    case "GENERAL_MERCHANDISE": return "shopping";
    case "PERSONAL_CARE": return "personal";
    case "TRAVEL": return "travel";
    case "INCOME": return "income";
    case "TRANSFER_IN": case "TRANSFER_OUT": return "transfer";
    case "LOAN_PAYMENTS": return "debt";
    default: return "general";
  }
}

const TRANSFER_TEXT = /\b(online transfer|transfer (to|from)|xfer|to savings|from savings|internal transfer)\b/i;
const REFUND_TEXT = /\b(refund|reversal|returned|chargeback|credit adjustment|rebate)\b/i;

export interface BankFlags { isIncome: boolean; isExpense: boolean; isTransfer: boolean; isRefund: boolean; isLoanPayment: boolean }

/**
 * What a row IS, from the bank's own category and the direction of the money
 * (`amount` in the app's convention: positive = into the account). A deposit
 * with no category is left unclassified: the Finance tab lists it for review
 * rather than calling it salary.
 */
export function classifyBankRow(amount: number, primary: string | null, detail: string | null, description: string | null): BankFlags {
  const p = (primary || "").toUpperCase().replace(/[\s-]+/g, "_");
  const d = (detail || "").toUpperCase().replace(/[\s-]+/g, "_");
  const words = description || "";
  const flags: BankFlags = { isIncome: false, isExpense: false, isTransfer: false, isRefund: false, isLoanPayment: false };
  if (amount === 0) return flags;
  // Paying a card off moves money between the person's own accounts: the
  // purchases on the card are the spending.
  const cardPayment = /CREDIT_CARD_PAYMENT/.test(d);
  if (p === "TRANSFER_IN" || p === "TRANSFER_OUT" || cardPayment || (!p && TRANSFER_TEXT.test(words))) {
    flags.isTransfer = true;
    return flags;
  }
  if (amount > 0) {
    if (p === "INCOME") flags.isIncome = true;
    else if (p === "LOAN_PAYMENTS") flags.isTransfer = true; // a payment arriving ON the loan account
    else if (p || REFUND_TEXT.test(words)) flags.isRefund = true;
    return flags;
  }
  flags.isExpense = true;
  if (p === "LOAN_PAYMENTS") flags.isLoanPayment = true;
  return flags;
}

export interface NormalizedBankTransaction {
  externalId: string;
  accountExternalId: string;
  date: string;
  postedDate: string | null;
  /** Minor units, positive = INTO the account (the app's convention). */
  amount: number;
  /** What the bank sent, in ITS convention (Plaid: positive = out), kept for debugging. */
  bankAmount: number;
  currency: string;
  merchantName: string | null;
  description: string | null;
  categoryPrimary: string | null;
  categoryDetail: string | null;
  category: string | null;
  pending: boolean;
  flags: BankFlags;
}

/**
 * One row as the outside app sent it → a row Portol can store, or the reason
 * it cannot. Nothing is filled in: a row with no id, no account, no date or no
 * amount is REJECTED and named, never stored with a blank.
 */
export function normalizeBankTransaction(raw: unknown): RowResult<NormalizedBankTransaction> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, reason: "not an object" };
  const row = raw as Record<string, unknown>;
  const externalId = text(row.external_id, 200);
  if (!externalId) return { ok: false, reason: "external_id is required" };
  const accountExternalId = text(row.account_external_id, 200);
  if (!accountExternalId) return { ok: false, reason: "account_external_id is required" };
  const date = day(row.date);
  if (!date) return { ok: false, reason: "date must be YYYY-MM-DD" };
  const currency = (text(row.currency, 8) || "usd").toLowerCase();
  const money = readMoney(row, "amount", currency);
  if (!money.ok) return { ok: false, reason: money.reason };
  if (money.minor === null) return { ok: false, reason: "amount (or amount_cents) is required" };
  // Plaid: positive = money out. A stated direction wins over the sign.
  const direction = String(row.direction || "").toLowerCase();
  let amount: number;
  if (/^(out|outflow|debit|expense)$/.test(direction)) amount = -Math.abs(money.minor);
  else if (/^(in|inflow|credit|income)$/.test(direction)) amount = Math.abs(money.minor);
  else if (direction) return { ok: false, reason: "direction must be \"outflow\" or \"inflow\"" };
  else amount = -money.minor;
  if (Object.is(amount, -0)) amount = 0;
  const merchantName = text(row.merchant_name, 160);
  const description = text(row.description, 300);
  // "category" is the tool's name for it; the bank's own name is accepted too.
  const categoryPrimary = text(row.category, 80) ?? text(row.category_primary, 80);
  const categoryDetail = text(row.category_detail, 120);
  return {
    ok: true,
    value: {
      externalId, accountExternalId, date,
      postedDate: day(row.posted_date),
      amount, bankAmount: money.minor, currency, merchantName, description,
      categoryPrimary, categoryDetail,
      category: portolCategory(categoryPrimary, categoryDetail),
      pending: row.pending === true,
      flags: classifyBankRow(amount, categoryPrimary, categoryDetail, description),
    },
  };
}

// ── A bank charge that IS a bill already on the books ───────────────────────

export interface AssumedBillRow {
  billId: string; name: string; amount: number; date: string; variable?: boolean;
  /** Bank merchants (normalized) the person LINKED to this bill (shared/bank-recurring). */
  merchants?: readonly string[];
}
export const BILL_MATCH_DAYS = 5;
export const BILL_MATCH_TOLERANCE = 0.15;

/**
 * Portol counts a recurring bill's elapsed date as paid (A7). The bank's charge
 * for it is that same money: it settles the bill's date, never a second
 * expense. A match needs ONE bill named in the charge's text, a due date
 * within BILL_MATCH_DAYS and an amount within BILL_MATCH_TOLERANCE (any amount
 * for a variable bill). Anything less certain is left as its own expense.
 * A merchant the person linked to a bill IS that bill, whatever either is
 * called ("ABC*ANYTIME FIT 4471" → "Gym"): the link wins over the names.
 */
export function matchBillCharge(rows: readonly AssumedBillRow[], txn: { amount: number; date: string; description: string }): AssumedBillRow | null {
  const desc = String(txn.description || "").toLowerCase();
  if (!desc || !(txn.amount > 0)) return null;
  const merchant = normalizeMerchant(desc);
  const linked = merchant ? rows.filter((r) => (r.merchants || []).includes(merchant)) : [];
  const named = linked.length ? linked : rows.filter((r) => {
    const n = String(r.name || "").toLowerCase().trim();
    if (n.length < 3) return false;
    if (desc.includes(n) || (desc.length >= 4 && n.includes(desc))) return true;
    const word = n.split(/\s+/)[0];
    return word.length >= 4 && desc.includes(word);
  });
  if (new Set(named.map((r) => r.billId)).size !== 1) return null;
  const gap = (r: AssumedBillRow) => Math.abs((Date.parse(`${r.date}T00:00:00Z`) - Date.parse(`${txn.date}T00:00:00Z`)) / 86_400_000);
  const fits = named.filter((r) => gap(r) <= BILL_MATCH_DAYS
    && (r.variable || (r.amount > 0 && Math.abs(txn.amount - r.amount) <= r.amount * BILL_MATCH_TOLERANCE)));
  if (!fits.length) return null;
  return [...fits].sort((a, b) => gap(a) - gap(b) || a.date.localeCompare(b.date))[0];
}

// ── The sync window ─────────────────────────────────────────────────────────

function shiftDay(d: string, by: number): string {
  const t = new Date(`${d}T00:00:00Z`);
  t.setUTCDate(t.getUTCDate() + by);
  return t.toISOString().slice(0, 10);
}

/** Where the next pull starts: the last sync less the overlap, else the first window. */
export function nextWindowStart(today: string, lastSyncedDay: string | null): string {
  if (!lastSyncedDay) return shiftDay(today, -BANK_SYNC_FIRST_WINDOW_DAYS);
  const start = shiftDay(lastSyncedDay.slice(0, 10), -BANK_SYNC_OVERLAP_DAYS);
  return start > today ? today : start;
}

export function readWindow(start: unknown, end: unknown): RowResult<{ start: string; end: string }> {
  const s = day(start), e = day(end);
  if (!s || !e) return { ok: false, reason: "window_start and window_end must be YYYY-MM-DD" };
  if (s > e) return { ok: false, reason: "window_start is after window_end" };
  return { ok: true, value: { start: s, end: e } };
}

export interface StoredPendingRow { id: string; date: string; accountId: string; lastRunId: string | null }

/**
 * The pending rows a finished sync removes. The bank gives a charge a NEW id
 * when it posts, so the posted row arrives as another row: a pending row
 * inside the window, on an account this sync covered, that this sync did not
 * send again is the old copy (or a hold that was released). Never a row
 * outside the window or on an account the sync did not cover.
 */
export function stalePendingIds(rows: StoredPendingRow[], run: { runId: string; start: string; end: string; accountIds: ReadonlySet<string> }): string[] {
  return rows
    .filter((r) => r.lastRunId !== run.runId && r.date >= run.start && r.date <= run.end && run.accountIds.has(r.accountId))
    .map((r) => r.id);
}

// ── Into the Portol ledger (the option) ─────────────────────────────────────

export interface LedgerCandidate {
  externalId: string;
  date: string;
  /** Minor units, positive = in. */
  amount: number;
  currency: string;
  label: string;
  category: string | null;
  pending: boolean;
  flags: BankFlags;
  excluded?: boolean;
}

export interface ManualRow { id: string; date: string; amount: number; kind: "expense" | "income" }

export interface LedgerRow { uniqueId: string; type: "expense" | "income"; date: string; amount: number; merchant: string; category: string }

export interface LedgerPlan {
  rows: LedgerRow[];
  /** Bank rows that ARE an entry the person already made by hand (same money, within two days): not added. */
  matched: Array<{ externalId: string; manualId: string }>;
  skipped: { pending: number; transfers: number; refunds: number; loanPayments: number; unclassified: number; foreignCurrency: number; alreadyAdded: number; excluded: number };
}

export const LEDGER_MATCH_DAYS = 2;

function dayDiff(a: string, b: string): number {
  return Math.abs(Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / 86_400_000;
}

/**
 * Which bank rows become Portol expenses / incomes.
 *
 * Only money that is settled and is spending or income: a pending row (its id
 * changes when it posts), a transfer between the person's own accounts, a
 * loan payment (its principal is not spending — A4; it is recorded on the
 * loan) and a refund (the ledger holds no negative expense) stay in the bank
 * list only, and are counted so the reply can say so. A row already added by
 * an earlier sync is not added again, and a row that matches an entry the
 * person made by hand — same amount, within two days, each hand entry used
 * once — is left out so the money is not counted twice.
 */
export function planLedgerRows(candidates: LedgerCandidate[], manual: ManualRow[], alreadyAdded: ReadonlySet<string>): LedgerPlan {
  const plan: LedgerPlan = {
    rows: [], matched: [],
    skipped: { pending: 0, transfers: 0, refunds: 0, loanPayments: 0, unclassified: 0, foreignCurrency: 0, alreadyAdded: 0, excluded: 0 },
  };
  const free = new Map(manual.map((m) => [m.id, m] as const));
  // A fixed order, so the same bank row meets the same hand entry on every sync.
  const ordered = [...candidates].sort((a, b) => (a.date === b.date ? (a.externalId < b.externalId ? -1 : 1) : a.date < b.date ? -1 : 1));
  for (const c of ordered) {
    if (c.excluded) { plan.skipped.excluded++; continue; }
    if (c.pending) { plan.skipped.pending++; continue; }
    if (c.flags.isTransfer) { plan.skipped.transfers++; continue; }
    if (c.flags.isRefund) { plan.skipped.refunds++; continue; }
    if (c.flags.isLoanPayment) { plan.skipped.loanPayments++; continue; }
    const type = c.flags.isIncome ? "income" : c.flags.isExpense ? "expense" : null;
    if (!type || c.amount === 0) { plan.skipped.unclassified++; continue; }
    if (c.currency !== "usd") { plan.skipped.foreignCurrency++; continue; }
    if (alreadyAdded.has(c.externalId)) { plan.skipped.alreadyAdded++; continue; }
    const dollars = Math.abs(c.amount) / 100;
    let hit: ManualRow | null = null;
    for (const m of free.values()) {
      if (m.kind !== type || Math.round(m.amount * 100) !== Math.abs(c.amount)) continue;
      const gap = dayDiff(m.date, c.date);
      if (gap > LEDGER_MATCH_DAYS) continue;
      if (!hit || gap < dayDiff(hit.date, c.date) || (gap === dayDiff(hit.date, c.date) && m.id < hit.id)) hit = m;
    }
    if (hit) {
      free.delete(hit.id);
      plan.matched.push({ externalId: c.externalId, manualId: hit.id });
      continue;
    }
    plan.rows.push({
      uniqueId: externalKey(c.externalId), type, date: c.date, amount: dollars,
      merchant: c.label || (type === "income" ? "Bank deposit" : "Bank transaction"),
      category: c.category && c.category !== "income" && c.category !== "transfer" && c.category !== "debt" ? c.category : "general",
    });
  }
  return plan;
}

// ── The button ──────────────────────────────────────────────────────────────

export const BANK_SYNC_PROMPT = [
  "Sync my bank data to Portol.",
  "1. Call portol_finance_sync_state. Use the window_start and today it returns.",
  "2. Call list_accounts and get_balances in my bank (Plaid) connector; send every account to portol_import_accounts. Keep the sync_run_id it returns.",
  "3. Call search_transactions from window_start to today. Page with limit 100 and offset until has_more is false.",
  "   Send each page to portol_import_transactions with the sync_run_id, window_start and window_end; set final: true on the last page (send an empty final page if there were no transactions).",
  "   Copy every value exactly as the bank gave it. Do not skip, merge, round, re-categorise or invent rows.",
  "4. Call get_liabilities. For each card or loan that matches a liability already in Portol, update its balance, APR, minimum payment and due day with portol_update_liability. Do not create new liabilities.",
  "5. Report only the counts Portol returned. Do not summarize or total anything yourself.",
].join("\n");

export const BANK_SYNC_BACKFILL_PROMPT = [
  "Backfill older bank history into Portol.",
  "1. Call portol_finance_sync_state and read imported_from.",
  "2. Call list_accounts and get_balances in my bank (Plaid) connector; send every account to portol_import_accounts. Keep the sync_run_id.",
  "3. Call search_transactions for the 12 months BEFORE imported_from (window_end = imported_from). Page with limit 100 and offset until has_more is false; wait when the bank connector says it is rate limited.",
  "   Send each page to portol_import_transactions with the sync_run_id, window_start and window_end; set final: true on the last page.",
  "   Copy every value exactly as the bank gave it.",
  "4. Report only the counts Portol returned.",
].join("\n");

/** A new Claude chat with the prompt filled in. */
export function claudeChatUrl(prompt: string): string {
  return `https://claude.ai/new?q=${encodeURIComponent(prompt)}`;
}

// ── A bank connected directly (refreshed when the app opens) ────────────────

/** Rows a direct bank connection stored (Stripe Financial Connections). */
export const CONNECTED_BANK_SOURCE = "stripe_financial_connections";
/** Its rows' identity in the ledger: `import-uid:claude_plaid:bank:<the bank row's id>`. */
export const CONNECTED_ROW_PREFIX = "bank:";
/** Opening the app asks the bank for new data at most this often. */
export const OPEN_REFRESH_MIN_GAP_MS = 60 * 60 * 1000;
/** How far back stored rows are looked at for the ledger. */
export const CONNECTED_LEDGER_WINDOW_DAYS = BANK_SYNC_FIRST_WINDOW_DAYS;

/** Is it time to ask the bank again? Never synced, or the last sync is older than the gap. */
export function openRefreshDue(lastSyncAt: string | null | undefined, now: number = Date.now()): boolean {
  if (!lastSyncAt) return true;
  const at = Date.parse(lastSyncAt);
  if (!Number.isFinite(at)) return true;
  return now - at >= OPEN_REFRESH_MIN_GAP_MS;
}

const PAYROLL_TEXT = /\b(payroll|direct dep(osit)?|dir dep|salary|paycheck|pay check|wages)\b/i;

export interface StoredBankRow {
  /** Minor units, positive = into the account. */
  amount: number;
  description: string | null;
  merchantName: string | null;
  category: string | null;
  isTransfer: boolean;
  isRefund: boolean;
  /** The person's own corrections to this row; `null` = not corrected. */
  override?: { isIncome?: boolean | null; isExpense?: boolean | null; isTransfer?: boolean | null; isRefund?: boolean | null } | null;
  /** The row is one leg of a detected transfer between the person's own accounts. */
  inTransferLink?: boolean;
}

/**
 * What a row a direct connection stored IS. The connection gives no category
 * of its own, so: the person's correction wins; a transfer or refund stays
 * one; money out is spending (a payment toward a debt is a loan payment —
 * A4); money in is income only when it reads as pay or names one of the
 * person's active income sources — any other deposit is left unclassified and
 * listed for review, never called salary.
 */
export function storedRowFlags(row: StoredBankRow, incomeNames: readonly string[] = []): BankFlags {
  const flags: BankFlags = { isIncome: false, isExpense: false, isTransfer: false, isRefund: false, isLoanPayment: false };
  if (row.amount === 0) return flags;
  const o = row.override || {};
  const transfer = o.isTransfer ?? (row.isTransfer || row.inTransferLink === true);
  if (transfer) { flags.isTransfer = true; return flags; }
  const refund = o.isRefund ?? row.isRefund;
  if (refund) { flags.isRefund = true; return flags; }
  const words = `${row.description || ""} ${row.merchantName || ""}`;
  if (row.amount > 0) {
    if (o.isIncome === false) return flags;
    const lower = words.toLowerCase();
    const named = incomeNames.some((n) => n.trim().length >= 4 && lower.includes(n.trim().toLowerCase()));
    if (o.isIncome === true || PAYROLL_TEXT.test(words) || named) flags.isIncome = true;
    return flags;
  }
  if (o.isExpense === false) return flags;
  flags.isExpense = true;
  if (/^(debt|loan|loans|mortgage)$/i.test(row.category || "")) flags.isLoanPayment = true;
  return flags;
}
