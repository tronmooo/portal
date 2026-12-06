// server/bank-sync.ts — "Sync from bank" (Claude + Plaid): the writes.
//
// An outside AI app holding the person's bank connector calls three chat tools
// through the MCP door (finance_sync_state, import_accounts,
// import_transactions). This module is what they run. The rules are
// shared/bank-sync.ts (CLAUDE.md "Bank sync rules").
//
// Two stores, on purpose:
//   1. The bank's own record — `financial_accounts` / `financial_transactions`,
//      the tables the Finance tab's connected section and shared/finance-calc
//      already read. A row is stored under the bank's id (prefixed, in the
//      existing unique id column), so the same row sent twice is one row.
//   2. The Portol ledger (expenses / incomes) — only when the person's setting
//      says bank rows count in Portol's figures. It goes through the ONE
//      statement-import engine (server/finance-import.ts): the same undo, the
//      same `import-uid:` identity, the same Auto Pay / pay-day reconciliation
//      (A5, IS8). No second way for bank money to become an expense.
//
// The model supplies rows; every count, flag, sign and total here is the
// server's. A row that lacks an id, an account, a date or an amount is refused
// and named — never stored with a blank.

import { linkedMerchantsByBill } from "./bank-recurring";
import { randomUUID } from "crypto";
import { buildBillsTimeline } from "@shared/bills-timeline";
import { payBillOccurrence } from "./liability-payments";
import type { SupabaseClient } from "@supabase/supabase-js";
import { getFinanceDb, logFinanceError } from "./stripe-config";
import { analyzeRecent } from "./finance-sync";
import { planImport, applyImport, undoImport, IMPORT_UID_PREFIX, type FinanceImportStore, type ImportHooks } from "./finance-import";
import type { FinanceImportPayload } from "@shared/finance-import-schema";
import { isAccountProfile, toAccountView } from "@shared/finance-accounts";
import {
  BANK_SYNC_PROVIDER, BANK_SYNC_MAX_ROWS, BANK_SYNC_ID_PREFIX, BANK_SYNC_PREF_KEY,
  externalKey, externalIdOf, normalizeBankAccount, normalizeBankTransaction, nextWindowStart,
  readWindow, stalePendingIds, planLedgerRows, parseBankSyncSettings, isDebtType,
  matchBillCharge, type AssumedBillRow,
  CONNECTED_BANK_SOURCE, CONNECTED_ROW_PREFIX, CONNECTED_LEDGER_WINDOW_DAYS, storedRowFlags,
  type BankSyncSettings, type NormalizedBankTransaction, type LedgerCandidate, type ManualRow,
} from "@shared/bank-sync";

const CONNECTION_LABEL = "Bank sync (Claude + Plaid)";

/** What the ledger half needs from the request's storage (the user's own, already scoped). */
export interface BankSyncStore extends FinanceImportStore {
  getPreference(key: string): Promise<string | null>;
  adjustAccountBalance?(id: string, input: { newBalance?: number | null; date?: string | null; reason?: string | null; source?: any }): Promise<any>;
  /** The lock the statement import takes: two imports never apply to one account at once. */
  acquireUserLock?(name: string, ttlMs: number): Promise<boolean>;
  releaseUserLock?(name: string): Promise<void>;
}

export interface BankSyncContext {
  userId: string;
  store: BankSyncStore;
  /** The person's calendar day and month (their zone, never the host's). */
  today: string;
  month: string;
  hooks?: ImportHooks;
  db?: SupabaseClient;
}

export class BankSyncError extends Error {
  constructor(public code: string, message: string) { super(message); }
}

function must<T>(res: { data: T; error: any }, what: string): T {
  if (res.error) throw new BankSyncError("storage_failed", `Portol could not ${what}. Nothing was changed by this step; try again.`);
  return res.data;
}

async function settingsOf(store: BankSyncStore): Promise<BankSyncSettings> {
  return parseBankSyncSettings(await store.getPreference(BANK_SYNC_PREF_KEY));
}

async function findConnection(db: SupabaseClient, userId: string): Promise<any | null> {
  const rows = must(await db.from("financial_connections").select("*")
    .eq("user_id", userId).eq("stripe_account_holder_id", BANK_SYNC_PROVIDER)
    .order("created_at", { ascending: true }).limit(1), "read the bank connection") as any[] | null;
  return rows?.[0] ?? null;
}

async function ensureConnection(db: SupabaseClient, userId: string): Promise<any> {
  const existing = await findConnection(db, userId);
  if (existing) {
    if (existing.connection_status !== "active") {
      must(await db.from("financial_connections").update({ connection_status: "active", disconnected_at: null })
        .eq("id", existing.id).eq("user_id", userId), "reopen the bank connection");
    }
    return existing;
  }
  const made = {
    id: randomUUID(), user_id: userId, stripe_account_holder_id: BANK_SYNC_PROVIDER,
    institution_name: CONNECTION_LABEL, connection_status: "active", created_at: new Date().toISOString(),
  };
  must(await db.from("financial_connections").insert(made), "create the bank connection");
  return made;
}

async function bankAccounts(db: SupabaseClient, userId: string): Promise<any[]> {
  const rows = must(await db.from("financial_accounts").select("*").eq("user_id", userId), "read the bank accounts") as any[] | null;
  return (rows ?? []).filter((r) => externalIdOf(r.stripe_financial_connections_account_id) !== null);
}

async function runsOf(db: SupabaseClient, userId: string, connectionId: string, limit = 20): Promise<any[]> {
  const rows = must(await db.from("finance_sync_runs").select("*")
    .eq("user_id", userId).eq("financial_connection_id", connectionId)
    .order("started_at", { ascending: false }).limit(limit), "read the sync history") as any[] | null;
  return rows ?? [];
}

// ── finance_sync_state ──────────────────────────────────────────────────────

export interface BankSyncState {
  connected: boolean;
  lastSyncedAt: string | null;
  importedFrom: string | null;
  importedTo: string | null;
  transactionCount: number;
  accounts: Array<{ externalId: string; name: string | null; institution: string | null; lastFour: string | null; type: string; linkedToPortolAccount: boolean }>;
  windowStart: string;
  today: string;
  settings: BankSyncSettings;
  lastRun: { id: string; status: string; startedAt: string; completedAt: string | null; inserted: number; updated: number; undone: boolean } | null;
}

export async function getBankSyncState(ctx: BankSyncContext): Promise<BankSyncState> {
  const db = ctx.db ?? getFinanceDb();
  const settings = await settingsOf(ctx.store);
  const conn = await findConnection(db, ctx.userId);
  const empty: BankSyncState = {
    connected: false, lastSyncedAt: null, importedFrom: null, importedTo: null, transactionCount: 0, accounts: [],
    windowStart: nextWindowStart(ctx.today, null), today: ctx.today, settings, lastRun: null,
  };
  if (!conn) return empty;
  const [accounts, runs] = await Promise.all([bankAccounts(db, ctx.userId), runsOf(db, ctx.userId, conn.id)]);
  const edge = async (ascending: boolean) => {
    const rows = must(await db.from("financial_transactions").select("transaction_date")
      .eq("user_id", ctx.userId).eq("source", BANK_SYNC_PROVIDER)
      .order("transaction_date", { ascending }).limit(1), "read the imported range") as any[] | null;
    return rows?.[0]?.transaction_date ?? null;
  };
  const [from, to] = await Promise.all([edge(true), edge(false)]);
  const counted = await db.from("financial_transactions").select("id", { count: "exact", head: true })
    .eq("user_id", ctx.userId).eq("source", BANK_SYNC_PROVIDER);
  if (counted.error) throw new BankSyncError("storage_failed", "Portol could not count the imported transactions.");
  const lastGood = runs.find((r) => r.status === "success" && r.completed_at);
  const last = runs[0] ?? null;
  // With nothing imported (a first sync, or every sync undone) the window is the first one again.
  const lastDay = from && lastGood ? String(lastGood.completed_at).slice(0, 10) : null;
  return {
    connected: accounts.length > 0,
    lastSyncedAt: lastGood?.completed_at ?? null,
    importedFrom: from, importedTo: to,
    transactionCount: counted.count ?? 0,
    accounts: accounts.map((a) => ({
      externalId: externalIdOf(a.stripe_financial_connections_account_id)!,
      name: a.account_display_name ?? a.account_name ?? null,
      institution: a.institution_name ?? null,
      lastFour: a.last_four ?? null,
      type: a.account_type ?? "other",
      linkedToPortolAccount: !!a.matched_profile_id,
    })),
    windowStart: nextWindowStart(ctx.today, lastDay),
    today: ctx.today, settings,
    lastRun: last ? {
      id: last.id, status: last.status, startedAt: last.started_at, completedAt: last.completed_at ?? null,
      inserted: last.transactions_inserted ?? 0, updated: last.transactions_updated ?? 0,
      undone: last.error_code === "undone",
    } : null,
  };
}

// ── import_accounts ─────────────────────────────────────────────────────────

export interface Rejection { index: number; external_id: string | null; reason: string }

export interface ImportAccountsResult {
  syncRunId: string;
  received: number;
  created: number;
  updated: number;
  rejected: number;
  rejectedReasons: Rejection[];
  /** Balances carried onto the Portol accounts they are linked to (only when bank rows count in Portol's figures). */
  balancesUpdated: number;
  /** Cash and investment accounts with no Portol account linked: their balances are not in Portol's net worth. */
  notLinked: string[];
}

export async function importBankAccounts(ctx: BankSyncContext, rawRows: unknown): Promise<ImportAccountsResult> {
  if (!Array.isArray(rawRows)) throw new BankSyncError("invalid_input", "accounts must be a list.");
  if (rawRows.length === 0) throw new BankSyncError("invalid_input", "accounts is empty: send the accounts the bank connector listed.");
  if (rawRows.length > BANK_SYNC_MAX_ROWS) throw new BankSyncError("invalid_input", `Send at most ${BANK_SYNC_MAX_ROWS} accounts in one call.`);
  const db = ctx.db ?? getFinanceDb();
  const conn = await ensureConnection(db, ctx.userId);

  // A run somebody started and never finished is closed as partial before a new one starts.
  const open = (await runsOf(db, ctx.userId, conn.id)).filter((r) => r.status === "running");
  for (const r of open) {
    await db.from("finance_sync_runs").update({ status: "partial", completed_at: new Date().toISOString(), error_code: "abandoned" })
      .eq("id", r.id).eq("user_id", ctx.userId);
  }
  const run = { id: randomUUID() };
  must(await db.from("finance_sync_runs").insert({
    id: run.id, user_id: ctx.userId, financial_connection_id: conn.id, sync_type: "manual", status: "running",
    started_at: new Date().toISOString(),
  }), "start the sync");
  await db.from("financial_connections").update({ last_attempted_sync_at: new Date().toISOString() })
    .eq("id", conn.id).eq("user_id", ctx.userId);

  const rejectedReasons: Rejection[] = [];
  const seen = new Set<string>();
  const good: Array<ReturnType<typeof normalizeBankAccount> & { ok: true }> = [];
  rawRows.forEach((raw, index) => {
    const n = normalizeBankAccount(raw);
    const id = raw && typeof raw === "object" && typeof (raw as any).external_id === "string" ? (raw as any).external_id : null;
    if (!n.ok) { rejectedReasons.push({ index, external_id: id, reason: n.reason }); return; }
    if (seen.has(n.value.externalId)) { rejectedReasons.push({ index, external_id: id, reason: "repeated in this call" }); return; }
    seen.add(n.value.externalId);
    good.push(n);
  });

  const existing = new Map((await bankAccounts(db, ctx.userId)).map((a) => [a.stripe_financial_connections_account_id as string, a] as const));
  let created = 0, updated = 0;
  const now = new Date().toISOString();
  for (const { value: a } of good) {
    const key = externalKey(a.externalId);
    const prior = existing.get(key);
    // What the bank reports is refreshed; what the PERSON set (display name,
    // hidden, in net worth, the linked Portol account) is never touched.
    const reported: Record<string, unknown> = {
      financial_connection_id: conn.id,
      institution_name: a.institutionName ?? prior?.institution_name ?? null,
      account_name: a.accountName ?? prior?.account_name ?? null,
      account_category: a.accountCategory,
      account_subcategory: a.accountSubcategory,
      account_type: a.accountType,
      last_four: a.lastFour ?? prior?.last_four ?? null,
      currency: a.currency,
      status: "active",
      // The run that last covered this account (read by the pending cleanup).
      last_transaction_refresh_id: run.id,
    };
    // A balance the bank did not send leaves the stored one alone.
    if (a.currentBalance !== null) { reported.current_balance = a.currentBalance; reported.balance_as_of = a.balanceAsOf ?? now; }
    if (a.availableBalance !== null) reported.available_balance = a.availableBalance;
    if (prior) {
      must(await db.from("financial_accounts").update(reported).eq("id", prior.id).eq("user_id", ctx.userId), "update a bank account");
      updated++;
    } else {
      must(await db.from("financial_accounts").insert({
        id: randomUUID(), user_id: ctx.userId, stripe_financial_connections_account_id: key,
        account_display_name: a.accountName, permissions: ["balances", "transactions"], ...reported,
      }), "save a bank account");
      created++;
    }
  }
  must(await db.from("finance_sync_runs").update({ accounts_processed: created + updated }).eq("id", run.id).eq("user_id", ctx.userId), "record the sync");

  // Balances into Portol's own accounts: only a link the person made, only
  // cash and investments (a card or loan is a liability record with its own
  // fields), and only when bank rows are set to count in Portol's figures.
  const settings = await settingsOf(ctx.store);
  let balancesUpdated = 0;
  const notLinked: string[] = [];
  const after = await bankAccounts(db, ctx.userId);
  const profiles = settings.ledger ? await ctx.store.getProfiles() : [];
  for (const { value: a } of good) {
    const row = after.find((r) => r.stripe_financial_connections_account_id === externalKey(a.externalId));
    if (!row || isDebtType(a.accountType)) continue;
    const label = [row.account_display_name ?? row.account_name ?? "Account", row.last_four ? `••${row.last_four}` : ""].filter(Boolean).join(" ");
    if (!row.matched_profile_id) { notLinked.push(label); continue; }
    if (!settings.ledger || a.currentBalance === null || a.currency !== "usd" || !ctx.store.adjustAccountBalance) continue;
    const profile = (profiles as any[]).find((p) => p.id === row.matched_profile_id);
    if (!profile || !isAccountProfile(profile)) continue;
    const dollars = a.currentBalance / 100;
    if (Math.round(Number(toAccountView(profile).balance ?? NaN) * 100) === a.currentBalance) continue;
    try {
      const done = await ctx.store.adjustAccountBalance(profile.id, { newBalance: dollars, date: ctx.today, reason: "Bank sync", source: "bank_sync" });
      if (done) balancesUpdated++;
    } catch (e) {
      logFinanceError("bankSync.adjustAccountBalance", e, { userId: ctx.userId.slice(0, 8) });
    }
  }

  return {
    syncRunId: run.id, received: rawRows.length, created, updated,
    rejected: rejectedReasons.length, rejectedReasons, balancesUpdated, notLinked,
  };
}

// ── import_transactions ─────────────────────────────────────────────────────

export interface LedgerOutcome {
  enabled: boolean;
  expensesAdded: number;
  incomesAdded: number;
  /** Bank rows that confirmed a payment or pay day already on the books (A5, IS8): nothing new written. */
  confirmedExisting: number;
  /** Bank rows that are an entry the person made by hand: not added again. */
  matchedManual: number;
  failed: number;
  notAdded: { pending: number; transfers: number; refunds: number; loanPayments: number; unclassified: number; foreignCurrency: number; alreadyAdded: number; excluded: number };
}

export interface ImportTransactionsResult {
  syncRunId: string;
  received: number;
  inserted: number;
  updated: number;
  rejected: number;
  rejectedReasons: Rejection[];
  ledger: LedgerOutcome;
  final: boolean;
  /** Set on the final call. */
  finished?: { stalePendingRemoved: number; transfersDetected: number; runInserted: number; runUpdated: number };
}

export interface ImportTransactionsInput {
  sync_run_id?: unknown; window_start?: unknown; window_end?: unknown; transactions?: unknown; final?: unknown;
}

async function runForWrite(db: SupabaseClient, userId: string, runId: unknown): Promise<any> {
  if (typeof runId !== "string" || !/^[0-9a-f-]{8,}$/i.test(runId)) {
    throw new BankSyncError("invalid_input", "sync_run_id is required: it is what import_accounts returned.");
  }
  const rows = must(await db.from("finance_sync_runs").select("*").eq("id", runId).eq("user_id", userId).limit(1), "read the sync run") as any[] | null;
  const run = rows?.[0];
  const conn = run ? await findConnection(db, userId) : null;
  if (!run || !conn || run.financial_connection_id !== conn.id) {
    throw new BankSyncError("unknown_run", "No sync run with that sync_run_id. Call import_accounts first and use the id it returns.");
  }
  if (run.error_code === "undone" || run.error_code === "abandoned" || run.status === "failed") {
    throw new BankSyncError("run_closed", "That sync run is closed. Start a new one with import_accounts.");
  }
  return { run, conn };
}

function emptyLedger(enabled: boolean): LedgerOutcome {
  return {
    enabled, expensesAdded: 0, incomesAdded: 0, confirmedExisting: 0, matchedManual: 0, failed: 0,
    notAdded: { pending: 0, transfers: 0, refunds: 0, loanPayments: 0, unclassified: 0, foreignCurrency: 0, alreadyAdded: 0, excluded: 0 },
  };
}

/** This batch's settled spending and income → the Portol ledger, through the statement-import engine. */
async function addToLedger(ctx: BankSyncContext, runId: string, rows: NormalizedBankTransaction[], excludedIds: ReadonlySet<string>): Promise<LedgerOutcome> {
  const out = emptyLedger(true);
  if (rows.length === 0) return out;
  const self = ctx.store.getSelfProfile ? await ctx.store.getSelfProfile() : undefined;
  if (!self?.id) throw new BankSyncError("no_self_profile", "Portol could not find the account holder's own profile to file the transactions under.");

  const [expenses, incomes] = await Promise.all([ctx.store.getExpenses(), ctx.store.getIncomes()]);
  const uidOf = (r: any): string | null => {
    const tag = (r.tags || []).find((t: any) => String(t).startsWith(IMPORT_UID_PREFIX));
    return tag ? String(tag).slice(IMPORT_UID_PREFIX.length) : null;
  };
  const alreadyAdded = new Set<string>();
  const manual: ManualRow[] = [];
  const collect = (list: any[], kind: "expense" | "income") => {
    for (const r of list) {
      const uid = uidOf(r);
      if (uid) { const ext = externalIdOf(uid); if (ext) alreadyAdded.add(ext); continue; }
      const date = String(r.date || "").slice(0, 10);
      // A recurring income SOURCE is a schedule, not one payment that arrived.
      if (kind === "income" && r.frequency && r.frequency !== "once") continue;
      if (date) manual.push({ id: String(r.id), date, amount: Number(r.amount) || 0, kind });
    }
  };
  collect(expenses as any[], "expense");
  collect(incomes as any[], "income");

  const candidates: LedgerCandidate[] = rows.map((t) => ({
    externalId: t.externalId, date: t.date, amount: t.amount, currency: t.currency,
    label: t.merchantName || t.description || "", category: t.category, pending: t.pending, flags: t.flags,
    excluded: excludedIds.has(t.externalId),
  }));
  const plan = planLedgerRows(candidates, manual, alreadyAdded);
  out.notAdded = plan.skipped;
  out.matchedManual = plan.matched.length;
  if (plan.rows.length === 0) return out;

  const payload: FinanceImportPayload = {
    accounts: [], subscriptions: [], recurring_bills: [], income: [], assets: [], liabilities: [], investments: [], budgets: [],
    transactions: plan.rows.map((r) => ({
      unique_id: r.uniqueId, date: r.date, amount: r.amount, currency: "USD", merchant: r.merchant, category: r.category,
      account: "", type: r.type, confidence: 1, notes: "", source: BANK_SYNC_PROVIDER,
    })),
  };
  const clock = { month: ctx.month, today: ctx.today };
  const importPlan = await planImport(ctx.store, payload, self.id, clock);
  if (!importPlan.ops.some((o) => o.action === "create")) {
    out.notAdded.alreadyAdded += plan.rows.length;
    return out;
  }
  // The batch record names the sync it belongs to, so undoing a sync undoes its batches.
  (importPlan.summary as any).bankSyncRunId = runId;
  const result = await applyImport(ctx.store, payload, self.id, importPlan, clock, ctx.hooks ?? {});
  out.expensesAdded = result.record.createdRecords.expenses.length;
  out.incomesAdded = result.record.createdRecords.incomes.length;
  out.confirmedExisting = result.reconciled.length;
  out.failed = result.failed.length;
  // What the engine would not create because the same day, merchant and amount is already on file.
  out.notAdded.alreadyAdded += Math.max(0, plan.rows.length - importPlan.ops.filter((o) => o.action === "create").length);
  return out;
}

export async function importBankTransactions(ctx: BankSyncContext, input: ImportTransactionsInput): Promise<ImportTransactionsResult> {
  const db = ctx.db ?? getFinanceDb();
  const rawRows = input.transactions ?? [];
  if (!Array.isArray(rawRows)) throw new BankSyncError("invalid_input", "transactions must be a list.");
  if (rawRows.length > BANK_SYNC_MAX_ROWS) throw new BankSyncError("invalid_input", `Send at most ${BANK_SYNC_MAX_ROWS} transactions in one call.`);
  const window = readWindow(input.window_start, input.window_end);
  if (!window.ok) throw new BankSyncError("invalid_input", window.reason);
  const final = input.final === true;
  const { run, conn } = await runForWrite(db, ctx.userId, input.sync_run_id);

  const accounts = await bankAccounts(db, ctx.userId);
  const accountByExternal = new Map(accounts.map((a) => [externalIdOf(a.stripe_financial_connections_account_id)!, a] as const));

  const rejectedReasons: Rejection[] = [];
  const byId = new Map<string, NormalizedBankTransaction>();
  rawRows.forEach((raw, index) => {
    const id = raw && typeof raw === "object" && typeof (raw as any).external_id === "string" ? (raw as any).external_id : null;
    const n = normalizeBankTransaction(raw);
    if (!n.ok) { rejectedReasons.push({ index, external_id: id, reason: n.reason }); return; }
    const t = n.value;
    if (!accountByExternal.has(t.accountExternalId)) {
      rejectedReasons.push({ index, external_id: id, reason: "unknown account_external_id: send the account with import_accounts first" });
      return;
    }
    if (t.date < window.value.start || t.date > window.value.end) {
      rejectedReasons.push({ index, external_id: id, reason: "date is outside window_start..window_end" });
      return;
    }
    if (byId.has(t.externalId)) { rejectedReasons.push({ index, external_id: id, reason: "repeated in this call" }); return; }
    byId.set(t.externalId, t);
  });
  const rows = [...byId.values()];

  // Which already exist? (For honest inserted/updated counts, and so a row
  // keeps the run that FIRST brought it: that is what undo removes.)
  const keys = rows.map((t) => externalKey(t.externalId));
  const prior = new Map<string, any>();
  if (keys.length > 0) {
    const found = must(await db.from("financial_transactions").select("id, stripe_transaction_id, raw_metadata")
      .eq("user_id", ctx.userId).in("stripe_transaction_id", keys), "read the stored transactions") as any[] | null;
    for (const r of found ?? []) prior.set(r.stripe_transaction_id, r);
  }

  const toRow = (t: NormalizedBankTransaction) => {
    const account = accountByExternal.get(t.accountExternalId)!;
    const was = prior.get(externalKey(t.externalId));
    return {
      user_id: ctx.userId,
      financial_account_id: account.id,
      stripe_transaction_id: externalKey(t.externalId),
      transaction_date: t.date,
      posted_at: t.postedDate ? `${t.postedDate}T00:00:00Z` : null,
      description: t.description ?? t.merchantName,
      merchant_name: t.merchantName,
      amount: t.amount,
      currency: t.currency,
      transaction_type: t.amount < 0 ? "debit" : "credit",
      status: t.pending ? "pending" : "posted",
      category: t.category,
      subcategory: t.categoryDetail ? t.categoryDetail.toLowerCase() : null,
      is_income: t.flags.isIncome,
      is_expense: t.flags.isExpense,
      is_transfer: t.flags.isTransfer,
      is_refund: t.flags.isRefund,
      is_duplicate: false,
      excluded_from_totals: false,
      source: BANK_SYNC_PROVIDER,
      raw_metadata: {
        provider: BANK_SYNC_PROVIDER,
        bank_amount: t.bankAmount,
        category_primary: t.categoryPrimary,
        category_detail: t.categoryDetail,
        posted_date: t.postedDate,
        loan_payment: t.flags.isLoanPayment,
        first_run_id: was?.raw_metadata?.first_run_id ?? run.id,
        last_run_id: run.id,
      },
    };
  };

  let inserted = 0, updated = 0;
  if (rows.length > 0) {
    must(await db.from("financial_transactions").upsert(rows.map(toRow), { onConflict: "user_id,stripe_transaction_id", ignoreDuplicates: false }), "save the transactions");
    for (const k of keys) (prior.has(k) ? updated++ : inserted++);
  }

  const runInserted = (run.transactions_inserted ?? 0) + inserted;
  const runUpdated = (run.transactions_updated ?? 0) + updated;
  must(await db.from("finance_sync_runs").update({ transactions_inserted: runInserted, transactions_updated: runUpdated })
    .eq("id", run.id).eq("user_id", ctx.userId), "record the sync");

  // The ledger half. A failure here is reported, never hidden, and never
  // undoes the bank rows already stored (they are the bank's record).
  const settings = await settingsOf(ctx.store);
  let ledger = emptyLedger(settings.ledger);
  if (settings.ledger && rows.length > 0) {
    // A row the person excluded from totals in the bank list stays out of the ledger too.
    const excluded = new Set<string>();
    const ids = [...prior.values()].map((r) => r.id);
    if (ids.length > 0) {
      const ov = must(await db.from("financial_transaction_overrides").select("financial_transaction_id, excluded_from_totals")
        .eq("user_id", ctx.userId).in("financial_transaction_id", ids), "read the transaction corrections") as any[] | null;
      const excludedRowIds = new Set((ov ?? []).filter((o) => o.excluded_from_totals === true).map((o) => o.financial_transaction_id));
      for (const [key, r] of prior) if (excludedRowIds.has(r.id)) excluded.add(externalIdOf(key)!);
    }
    const locked = ctx.store.acquireUserLock ? await ctx.store.acquireUserLock("finance-import", 120_000) : true;
    if (!locked) {
      // The bank rows above are stored; sending this page again is safe and adds the rest.
      throw new BankSyncError("busy", "Another import is being applied to this account. Wait a few seconds and send this same page again.");
    }
    try {
      ledger = await addToLedger(ctx, run.id, rows, excluded);
    } finally {
      if (ctx.store.releaseUserLock) await ctx.store.releaseUserLock("finance-import").catch(() => {});
    }
  }

  const result: ImportTransactionsResult = {
    syncRunId: run.id, received: rawRows.length, inserted, updated,
    rejected: rejectedReasons.length, rejectedReasons, ledger, final,
  };
  if (!final) return result;

  // ── Finish the sync ──
  // Pending rows this sync did not send again are the old copies of charges
  // that have since posted under a new id (or holds that were released).
  const covered = new Set(accounts.filter((a) => a.last_transaction_refresh_id === run.id).map((a) => a.id as string));
  const pending = must(await db.from("financial_transactions").select("id, transaction_date, financial_account_id, raw_metadata")
    .eq("user_id", ctx.userId).eq("source", BANK_SYNC_PROVIDER).eq("status", "pending")
    .gte("transaction_date", window.value.start).lte("transaction_date", window.value.end), "read the pending transactions") as any[] | null;
  const stale = stalePendingIds(
    (pending ?? []).map((r) => ({ id: r.id, date: r.transaction_date, accountId: r.financial_account_id, lastRunId: r.raw_metadata?.last_run_id ?? null })),
    { runId: run.id, start: window.value.start, end: window.value.end, accountIds: covered },
  );
  for (let i = 0; i < stale.length; i += 200) {
    must(await db.from("financial_transactions").delete().eq("user_id", ctx.userId).in("id", stale.slice(i, i + 200)), "remove the replaced pending transactions");
  }

  let transfersDetected = 0;
  try {
    transfersDetected = (await analyzeRecent(db, ctx.userId)).transfersDetected;
  } catch (e) {
    logFinanceError("bankSync.analyzeRecent", e, { userId: ctx.userId.slice(0, 8) });
  }

  const now = new Date().toISOString();
  must(await db.from("finance_sync_runs").update({ status: "success", completed_at: now, error_code: null })
    .eq("id", run.id).eq("user_id", ctx.userId), "close the sync");
  await db.from("financial_connections").update({ last_successful_sync_at: now, last_sync_status: "success", last_sync_error: null })
    .eq("id", conn.id).eq("user_id", ctx.userId);

  result.finished = { stalePendingRemoved: stale.length, transfersDetected, runInserted, runUpdated };
  return result;
}

// ── A bank connected directly: its stored rows → the ledger ────────────────

/**
 * The rows a direct bank connection has stored (a refresh, or the bank's own
 * push between visits) → the Portol ledger, by the same rules and through the
 * same door as a bank sync (BS6): settled spending and income only, never a
 * row already added, never an entry the person made by hand. Safe to run on
 * every app open: a row is known by its `import-uid:`, so a second run adds
 * nothing.
 */
export async function postConnectedRowsToLedger(ctx: BankSyncContext): Promise<LedgerOutcome> {
  const settings = await settingsOf(ctx.store);
  if (!settings.ledger) return emptyLedger(false);
  const db = ctx.db ?? getFinanceDb();
  const since = new Date(Date.parse(`${ctx.today}T00:00:00Z`) - CONNECTED_LEDGER_WINDOW_DAYS * 86_400_000).toISOString().slice(0, 10);
  const stored = must(await db.from("financial_transactions")
    .select("id, financial_account_id, stripe_transaction_id, transaction_date, description, merchant_name, amount, currency, status, category, is_transfer, is_refund, is_duplicate, excluded_from_totals")
    .eq("user_id", ctx.userId).eq("source", CONNECTED_BANK_SOURCE)
    // No upper bound: the bank dates a row in UTC, which can be the person's tomorrow.
    .gte("transaction_date", since), "read the bank's transactions") as any[] | null;
  const rows = (stored ?? []).filter((r) => !r.is_duplicate);
  if (rows.length === 0) return emptyLedger(true);

  const accounts = must(await db.from("financial_accounts").select("id, status, is_hidden").eq("user_id", ctx.userId), "read the bank accounts") as any[] | null;
  const liveAccounts = new Set((accounts ?? []).filter((a) => a.status !== "disconnected" && a.is_hidden !== true).map((a) => a.id as string));
  const overrides = must(await db.from("financial_transaction_overrides")
    .select("financial_transaction_id, category, is_income, is_expense, is_transfer, is_refund, excluded_from_totals")
    .eq("user_id", ctx.userId), "read the transaction corrections") as any[] | null;
  const overrideOf = new Map((overrides ?? []).map((o) => [o.financial_transaction_id as string, o] as const));
  const links = must(await db.from("financial_transfer_links").select("outflow_transaction_id, inflow_transaction_id, state")
    .eq("user_id", ctx.userId), "read the detected transfers") as any[] | null;
  const linked = new Set<string>();
  for (const l of links ?? []) {
    if (l.state === "rejected") continue;
    linked.add(l.outflow_transaction_id); linked.add(l.inflow_transaction_id);
  }
  const incomes: any[] = (await ctx.store.getIncomes()) || [];
  const incomeNames = incomes.filter((i) => i.frequency && i.frequency !== "once").map((i) => String(i.description || "")).filter(Boolean);

  const excluded = new Set<string>();
  const candidates: NormalizedBankTransaction[] = [];
  for (const r of rows) {
    if (!liveAccounts.has(r.financial_account_id)) continue;
    const o = overrideOf.get(r.id);
    const externalId = `${CONNECTED_ROW_PREFIX}${r.stripe_transaction_id}`;
    if ((o?.excluded_from_totals ?? r.excluded_from_totals) === true) excluded.add(externalId);
    const amount = Number(r.amount) || 0;
    const category = (o?.category ?? r.category) || null;
    candidates.push({
      externalId, accountExternalId: String(r.financial_account_id), date: String(r.transaction_date).slice(0, 10), postedDate: null,
      amount, bankAmount: -amount, currency: String(r.currency || "usd").toLowerCase(),
      merchantName: r.merchant_name || null, description: r.description || null,
      categoryPrimary: null, categoryDetail: null, category,
      pending: r.status !== "posted",
      flags: storedRowFlags({
        amount, description: r.description || null, merchantName: r.merchant_name || null, category,
        isTransfer: r.is_transfer === true, isRefund: r.is_refund === true, inTransferLink: linked.has(r.id),
        override: o ? { isIncome: o.is_income, isExpense: o.is_expense, isTransfer: o.is_transfer, isRefund: o.is_refund } : null,
      }, incomeNames),
    });
  }
  if (candidates.length === 0) return emptyLedger(true);

  const locked = ctx.store.acquireUserLock ? await ctx.store.acquireUserLock("finance-import", 120_000) : true;
  if (!locked) throw new BankSyncError("busy", "Another import is being applied to this account. It will be picked up the next time the app opens.");
  try {
    return await addToLedger(ctx, `connected:${ctx.today}`, candidates, excluded);
  } finally {
    if (ctx.store.releaseUserLock) await ctx.store.releaseUserLock("finance-import").catch(() => {});
  }
}

// ── A bank charge that is a bill's payment ──────────────────────────────────

/**
 * The bank's charge for a recurring bill whose date Portol already counts as
 * paid: record it as THAT date's payment, at the bank's amount, on the day the
 * money moved. Its expense carries the charge's import uid, so the next sync
 * knows the charge is on the books.
 */
export async function settleBillFromBank(
  store: any, txn: { id: string; amount: number; date: string; description: string }, today: string, timezone: string,
): Promise<{ matched: boolean; liabilityName?: string }> {
  const obligations: any[] = (await store.getObligations()) || [];
  // A merchant the person linked to a bill is that bill, whatever it is called.
  const merchants = typeof store.getPreferenceStrict === "function" ? await linkedMerchantsByBill(store) : new Map<string, string[]>();
  const rows: AssumedBillRow[] = buildBillsTimeline(obligations, today, { pastDays: 120 }).past
    .filter((r) => r.state === "assumed")
    .map((r) => {
      const o = obligations.find((x) => x.id === r.billId);
      return {
        billId: r.linkedLiabilityId || r.billId, name: r.name, amount: Number(r.amount) || 0, date: r.date,
        variable: o?.billingModel === "variable", merchants: merchants.get(r.billId) || [],
      };
    });
  const hit = matchBillCharge(rows, txn);
  if (!hit) return { matched: false };
  const paid = await payBillOccurrence(store, hit.billId, {
    occurrenceDate: hit.date, amount: txn.amount, paymentDate: txn.date, method: "bank",
    notes: `${IMPORT_UID_PREFIX}${txn.id}`, logExpense: true, verification: "confirmed",
    idempotencyKey: `bank:${txn.id}`, source: "route",
  }, timezone);
  if (!paid.ok || !paid.recurring) return { matched: false };
  if (paid.expenseId) {
    const expense = ((await store.getExpenses()) as any[]).find((e) => e.id === paid.expenseId);
    const tags: string[] = Array.isArray(expense?.tags) ? expense.tags : [];
    const uid = `${IMPORT_UID_PREFIX}${txn.id}`;
    if (expense && !tags.includes(uid)) await store.updateExpense(paid.expenseId, { tags: [...tags, uid] });
  }
  return { matched: true, liabilityName: hit.name };
}

// ── Undo ────────────────────────────────────────────────────────────────────

export interface UndoSyncResult { undone: boolean; runId: string | null; bankRowsRemoved: number; ledgerRowsRemoved: number }

/**
 * Take back the last sync: the bank rows it FIRST brought, and the expenses /
 * incomes it added to the ledger (through the import engine's own undo).
 * Rows an earlier sync brought stay, as do pending rows it cleaned up.
 */
export async function undoLastBankSync(ctx: BankSyncContext): Promise<UndoSyncResult> {
  const db = ctx.db ?? getFinanceDb();
  const conn = await findConnection(db, ctx.userId);
  const none: UndoSyncResult = { undone: false, runId: null, bankRowsRemoved: 0, ledgerRowsRemoved: 0 };
  if (!conn) return none;
  const run = (await runsOf(db, ctx.userId, conn.id)).find((r) => r.error_code !== "undone" && r.status !== "failed");
  if (!run) return none;

  let ledgerRowsRemoved = 0;
  const batches = (await ctx.store.listFinanceImports(500)).filter((b) => b.status === "committed" && (b.summary as any)?.bankSyncRunId === run.id);
  for (const b of batches) ledgerRowsRemoved += (await undoImport(ctx.store, b.id)).removed;

  // Read in pages: the API returns at most 1,000 rows to one request.
  const ids: string[] = [];
  for (let from = 0; ; from += 1000) {
    const page = must(await db.from("financial_transactions").select("id, raw_metadata")
      .eq("user_id", ctx.userId).eq("source", BANK_SYNC_PROVIDER)
      .order("id", { ascending: true }).range(from, from + 999), "read the synced transactions") as any[] | null;
    for (const r of page ?? []) if (r.raw_metadata?.first_run_id === run.id) ids.push(r.id as string);
    if (!page || page.length < 1000) break;
  }
  for (let i = 0; i < ids.length; i += 200) {
    must(await db.from("financial_transactions").delete().eq("user_id", ctx.userId).in("id", ids.slice(i, i + 200)), "remove the synced transactions");
  }
  must(await db.from("finance_sync_runs").update({ status: "failed", error_code: "undone", completed_at: run.completed_at ?? new Date().toISOString() })
    .eq("id", run.id).eq("user_id", ctx.userId), "mark the sync undone");
  return { undone: true, runId: run.id, bankRowsRemoved: ids.length, ledgerRowsRemoved };
}

export { BANK_SYNC_ID_PREFIX };
