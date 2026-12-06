// The pure rules of "Sync from bank" (shared/bank-sync.ts; CLAUDE.md BS1–BS7).
import { describe, it, expect } from "vitest";
import {
  normalizeBankAccount, normalizeBankTransaction, classifyBankRow, portolCategory, readMoney,
  stalePendingIds, planLedgerRows, nextWindowStart, readWindow, parseBankSyncSettings,
  claudeChatUrl, BANK_SYNC_PROMPT, externalKey, externalIdOf, matchBillCharge, bankAccountType, isDebtType, BANK_SYNC_PREF_KEY, storedRowFlags, openRefreshDue, OPEN_REFRESH_MIN_GAP_MS,
  type StoredBankRow, type LedgerCandidate,
} from "../shared/bank-sync";

const ok = <T,>(r: { ok: true; value: T } | { ok: false; reason: string }): T => {
  if (!r.ok) throw new Error(`expected ok, got: ${r.reason}`);
  return r.value;
};
const reason = (r: { ok: boolean; reason?: string }): string => {
  if (r.ok) throw new Error("expected a rejection");
  return String(r.reason);
};

describe("a row is stored whole or refused (never a blank filled in)", () => {
  const base = { external_id: "t1", account_external_id: "a1", date: "2026-12-01", amount: 12.34 };

  it("reads Plaid's sign: positive is money OUT, stored negative", () => {
    const t = ok(normalizeBankTransaction(base));
    expect(t.amount).toBe(-1234);
    expect(t.bankAmount).toBe(1234);
    const income = ok(normalizeBankTransaction({ ...base, amount: -2500 }));
    expect(income.amount).toBe(250000);
  });

  it("a stated direction wins over the sign", () => {
    expect(ok(normalizeBankTransaction({ ...base, amount: -12.34, direction: "outflow" })).amount).toBe(-1234);
    expect(ok(normalizeBankTransaction({ ...base, amount: 12.34, direction: "inflow" })).amount).toBe(1234);
    expect(reason(normalizeBankTransaction({ ...base, direction: "sideways" }))).toMatch(/direction/);
  });

  it("dollars become exact cents; cents are taken as they are; a disagreement is refused", () => {
    expect(ok(normalizeBankTransaction({ ...base, amount: 0.1 + 0.2 })).amount).toBe(-30);
    expect(ok(normalizeBankTransaction({ ...base, amount: undefined, amount_cents: 1999 })).amount).toBe(-1999);
    expect(ok(normalizeBankTransaction({ ...base, amount: 19.99, amount_cents: 1999 })).amount).toBe(-1999);
    expect(reason(normalizeBankTransaction({ ...base, amount: 19.99, amount_cents: 2000 }))).toMatch(/disagree/);
    expect(reason(normalizeBankTransaction({ ...base, amount: undefined, amount_cents: 19.5 }))).toMatch(/whole number/);
  });

  it.each([
    [{ ...base, external_id: "" }, /external_id/],
    [{ ...base, external_id: undefined }, /external_id/],
    [{ ...base, account_external_id: undefined }, /account_external_id/],
    [{ ...base, date: "12/01/2026" }, /date/],
    [{ ...base, date: "2026-02-30" }, /date/],
    [{ ...base, amount: undefined }, /amount/],
    [{ ...base, amount: "12.34" }, /amount/],
    [{ ...base, amount: Number.NaN }, /amount/],
    [null, /object/],
    [[base], /object/],
  ])("refuses %j", (row, why) => {
    expect(reason(normalizeBankTransaction(row))).toMatch(why);
  });

  it("an amount that is not a number is refused, never read as zero", () => {
    expect(readMoney({ amount: "free" }, "amount", "usd")).toEqual({ ok: false, reason: "amount must be a number" });
    expect(readMoney({}, "amount", "usd")).toEqual({ ok: true, minor: null });
  });

  it("strips control characters from labels", () => {
    const t = ok(normalizeBankTransaction({ ...base, merchant_name: "Spot\u0000ify\n USA" }));
    expect(t.merchantName).toBe("Spot ify USA");
  });
});

describe("what a row is, from the bank's category and the direction", () => {
  it("a purchase is an expense; a merchant credit is a refund, not income", () => {
    expect(classifyBankRow(-500, "FOOD_AND_DRINK", null, null)).toMatchObject({ isExpense: true, isRefund: false, isIncome: false });
    expect(classifyBankRow(500, "GENERAL_MERCHANDISE", null, null)).toMatchObject({ isRefund: true, isIncome: false, isExpense: false });
  });
  it("income is income only when the bank says INCOME", () => {
    expect(classifyBankRow(250000, "INCOME", "INCOME_WAGES", null)).toMatchObject({ isIncome: true });
    // A deposit with no category is left for review.
    expect(classifyBankRow(250000, null, null, "MOBILE DEPOSIT")).toEqual({ isIncome: false, isExpense: false, isTransfer: false, isRefund: false, isLoanPayment: false });
  });
  it("transfers and card payments are neither spending nor income", () => {
    expect(classifyBankRow(-10000, "TRANSFER_OUT", null, null)).toMatchObject({ isTransfer: true, isExpense: false });
    expect(classifyBankRow(10000, "TRANSFER_IN", null, null)).toMatchObject({ isTransfer: true, isIncome: false });
    expect(classifyBankRow(-40000, "LOAN_PAYMENTS", "LOAN_PAYMENTS_CREDIT_CARD_PAYMENT", null)).toMatchObject({ isTransfer: true, isExpense: false });
    expect(classifyBankRow(40000, "LOAN_PAYMENTS", "LOAN_PAYMENTS_CREDIT_CARD_PAYMENT", null)).toMatchObject({ isTransfer: true });
    expect(classifyBankRow(-10000, null, null, "Online Transfer to SAV 1234")).toMatchObject({ isTransfer: true });
  });
  it("a loan payment is money out, marked as a loan payment", () => {
    expect(classifyBankRow(-35000, "LOAN_PAYMENTS", "LOAN_PAYMENTS_CAR_PAYMENT", null)).toMatchObject({ isExpense: true, isLoanPayment: true });
  });
  it("maps the bank's categories onto Portol's", () => {
    expect(portolCategory("FOOD_AND_DRINK", "FOOD_AND_DRINK_COFFEE")).toBe("food");
    expect(portolCategory("RENT_AND_UTILITIES", "RENT_AND_UTILITIES_RENT")).toBe("housing");
    expect(portolCategory("RENT_AND_UTILITIES", "RENT_AND_UTILITIES_INTERNET_AND_CABLE")).toBe("utilities");
    expect(portolCategory("GENERAL_SERVICES", "GENERAL_SERVICES_INSURANCE")).toBe("insurance");
    expect(portolCategory("SOMETHING_NEW", null)).toBe("general");
    expect(portolCategory(null, null)).toBeNull();
  });
});

describe("accounts", () => {
  it("what is owed on a card is stored negative; cash keeps its sign", () => {
    const card = ok(normalizeBankAccount({ external_id: "c1", type: "credit", subtype: "credit card", current: 412.5, available: 4587.5 }));
    expect(card.accountType).toBe("credit");
    expect(card.currentBalance).toBe(-41250);
    expect(card.availableBalance).toBe(458750);
    const checking = ok(normalizeBankAccount({ external_id: "d1", type: "depository", subtype: "checking", current_cents: 123456 }));
    expect(checking.currentBalance).toBe(123456);
    expect(checking.accountCategory).toBe("cash");
  });
  it("keeps only the last four digits, whatever was sent", () => {
    expect(ok(normalizeBankAccount({ external_id: "d1", last_four: "000123456789" })).lastFour).toBe("6789");
    expect(ok(normalizeBankAccount({ external_id: "d1", last_four: "••4321" })).lastFour).toBe("4321");
  });
  it("a balance the bank did not send is null, not zero", () => {
    expect(ok(normalizeBankAccount({ external_id: "d1", type: "depository" })).currentBalance).toBeNull();
  });
  it("refuses an account with no id", () => {
    expect(reason(normalizeBankAccount({ account_name: "Checking" }))).toMatch(/external_id/);
  });
});

describe("the sync window and pending cleanup", () => {
  it("first sync is 90 days; later syncs overlap by 10 days", () => {
    expect(nextWindowStart("2026-12-05", null)).toBe("2026-09-06");
    expect(nextWindowStart("2026-12-05", "2026-12-01")).toBe("2026-11-21");
  });
  it("refuses a malformed or backwards window", () => {
    expect(readWindow("2026-12-01", "2026-12-05").ok).toBe(true);
    expect(readWindow("2026-12-06", "2026-12-05").ok).toBe(false);
    expect(readWindow("yesterday", "2026-12-05").ok).toBe(false);
  });
  it("removes only pending rows inside the window, on covered accounts, that this sync did not send", () => {
    const rows = [
      { id: "old-pending", date: "2026-12-02", accountId: "A", lastRunId: "run1" },
      { id: "still-pending", date: "2026-12-03", accountId: "A", lastRunId: "run2" },
      { id: "outside-window", date: "2026-11-01", accountId: "A", lastRunId: "run1" },
      { id: "other-account", date: "2026-12-02", accountId: "B", lastRunId: "run1" },
    ];
    expect(stalePendingIds(rows, { runId: "run2", start: "2026-11-25", end: "2026-12-05", accountIds: new Set(["A"]) })).toEqual(["old-pending"]);
  });
});

describe("which bank rows enter the Portol ledger", () => {
  const exp = (id: string, date: string, cents: number, extra: Partial<LedgerCandidate> = {}): LedgerCandidate => ({
    externalId: id, date, amount: -cents, currency: "usd", label: "Shop", category: "shopping", pending: false,
    flags: { isIncome: false, isExpense: true, isTransfer: false, isRefund: false, isLoanPayment: false }, ...extra,
  });

  it("settled spending and income are added; the rest is counted, not added", () => {
    const plan = planLedgerRows([
      exp("e1", "2026-12-01", 1200),
      exp("p1", "2026-12-01", 500, { pending: true }),
      exp("x1", "2026-12-01", 9000, { flags: { isIncome: false, isExpense: false, isTransfer: true, isRefund: false, isLoanPayment: false } }),
      exp("r1", "2026-12-01", 0, { amount: 700, flags: { isIncome: false, isExpense: false, isTransfer: false, isRefund: true, isLoanPayment: false } }),
      exp("l1", "2026-12-01", 35000, { flags: { isIncome: false, isExpense: true, isTransfer: false, isRefund: false, isLoanPayment: true } }),
      exp("u1", "2026-12-01", 0, { amount: 5000, flags: { isIncome: false, isExpense: false, isTransfer: false, isRefund: false, isLoanPayment: false } }),
      exp("i1", "2026-12-01", 0, { amount: 250000, label: "ACME PAYROLL", category: "income", flags: { isIncome: true, isExpense: false, isTransfer: false, isRefund: false, isLoanPayment: false } }),
      exp("f1", "2026-12-01", 100, { currency: "eur" }),
      exp("done", "2026-12-01", 100),
      exp("ex1", "2026-12-01", 100, { excluded: true }),
    ], [], new Set(["done"]));
    expect(plan.rows.map((r) => [r.uniqueId, r.type, r.amount, r.category])).toEqual([
      [externalKey("e1"), "expense", 12, "shopping"],
      [externalKey("i1"), "income", 2500, "general"],
    ]);
    expect(plan.skipped).toEqual({ pending: 1, transfers: 1, refunds: 1, loanPayments: 1, unclassified: 1, foreignCurrency: 1, alreadyAdded: 1, excluded: 1 });
  });

  it("an entry made by hand for the same money (within two days) is not added again, each used once", () => {
    const plan = planLedgerRows(
      [exp("b1", "2026-12-03", 450), exp("b2", "2026-12-03", 450), exp("b3", "2026-12-10", 450)],
      [{ id: "m1", date: "2026-12-02", amount: 4.5, kind: "expense" }, { id: "m-income", date: "2026-12-03", amount: 4.5, kind: "income" }],
      new Set(),
    );
    expect(plan.matched).toEqual([{ externalId: "b1", manualId: "m1" }]);
    expect(plan.rows.map((r) => r.uniqueId)).toEqual([externalKey("b2"), externalKey("b3")]);
  });

  it("the match is the same on the next sync, when the other row is already in the ledger", () => {
    const manual = [{ id: "m1", date: "2026-12-03", amount: 4.5, kind: "expense" as const }];
    const second = planLedgerRows([exp("b1", "2026-12-03", 450), exp("b2", "2026-12-03", 450)], manual, new Set(["b2"]));
    expect(second.rows).toEqual([]);
    expect(second.matched).toEqual([{ externalId: "b1", manualId: "m1" }]);
  });
});

describe("the button", () => {
  it("opens a Claude chat with the whole prompt in the address", () => {
    const url = claudeChatUrl(BANK_SYNC_PROMPT);
    expect(url.startsWith("https://claude.ai/new?q=")).toBe(true);
    expect(decodeURIComponent(url.slice("https://claude.ai/new?q=".length))).toBe(BANK_SYNC_PROMPT);
  });
  it("the prompt names the three Portol tools and tells Claude not to total anything", () => {
    for (const tool of ["portol_finance_sync_state", "portol_import_accounts", "portol_import_transactions"]) expect(BANK_SYNC_PROMPT).toContain(tool);
    expect(BANK_SYNC_PROMPT).toMatch(/Report only the counts Portol returned/);
  });
  it("settings default to counting bank rows, and survive a bad row", () => {
    expect(parseBankSyncSettings(null)).toEqual({ ledger: true });
    expect(parseBankSyncSettings("{not json")).toEqual({ ledger: true });
    expect(parseBankSyncSettings(JSON.stringify({ ledger: false }))).toEqual({ ledger: false });
  });
  it("ids round-trip through the stored key", () => {
    expect(externalIdOf(externalKey("abc"))).toBe("abc");
    expect(externalIdOf("fca_123")).toBeNull();
  });
});

describe("a bank charge that is a bill already on the books", () => {
  const bills = [
    { billId: "netflix", name: "Netflix", amount: 15.49, date: "2026-12-01" },
    { billId: "netflix", name: "Netflix", amount: 15.49, date: "2026-11-01" },
    { billId: "power", name: "City Power", amount: 100, date: "2026-12-03", variable: true },
  ];
  it("settles the nearest date of the one bill the charge names", () => {
    expect(matchBillCharge(bills, { amount: 15.49, date: "2026-12-02", description: "NETFLIX.COM" })).toMatchObject({ billId: "netflix", date: "2026-12-01" });
    expect(matchBillCharge(bills, { amount: 16.5, date: "2026-11-03", description: "Netflix" })).toMatchObject({ date: "2026-11-01" });
  });
  it("a variable bill matches at whatever the bank charged", () => {
    expect(matchBillCharge(bills, { amount: 143.2, date: "2026-12-04", description: "CITY POWER & LIGHT" })).toMatchObject({ billId: "power" });
  });
  it("anything less certain stays its own expense", () => {
    expect(matchBillCharge(bills, { amount: 45, date: "2026-12-02", description: "Netflix" })).toBeNull(); // wrong amount
    expect(matchBillCharge(bills, { amount: 15.49, date: "2026-12-12", description: "Netflix" })).toBeNull(); // too far from a due date
    expect(matchBillCharge(bills, { amount: 15.49, date: "2026-12-02", description: "Corner Cafe" })).toBeNull(); // names no bill
    expect(matchBillCharge(bills, { amount: 15.49, date: "2026-12-02", description: "" })).toBeNull();
    const two = [...bills, { billId: "netflix-2", name: "Netflix Kids", amount: 15.49, date: "2026-12-01" }];
    expect(matchBillCharge(two, { amount: 15.49, date: "2026-12-02", description: "Netflix" })).toBeNull(); // two bills answer to it
  });
});

describe("what kind of account the bank's row is", () => {
  it("reads the type first, then the subtype, and never guesses", () => {
    expect(bankAccountType("depository", "checking")).toBe("depository");
    expect(bankAccountType("credit", "credit card")).toBe("credit");
    expect(bankAccountType("loan", "mortgage")).toBe("loan");
    expect(bankAccountType("brokerage", "")).toBe("investment");
    expect(bankAccountType("", "savings")).toBe("depository");
    expect(bankAccountType("", "home equity line of credit")).toBe("credit");
    expect(bankAccountType("", "mortgage")).toBe("loan");
    expect(bankAccountType("", "roth")).toBe("investment");
    expect(bankAccountType("", "")).toBe("other");
    expect(bankAccountType(undefined, undefined)).toBe("other");
  });
  it("a card and a loan are debts; cash and investments are not", () => {
    expect(isDebtType("credit")).toBe(true);
    expect(isDebtType("loan")).toBe(true);
    expect(isDebtType("depository")).toBe(false);
    expect(isDebtType("investment")).toBe(false);
    expect(isDebtType("other")).toBe(false);
  });
});

describe("the bank_sync_settings preference", () => {
  it("is stored under the one key and counts bank rows unless switched off", () => {
    expect(BANK_SYNC_PREF_KEY).toBe("bank_sync_settings");
    expect(parseBankSyncSettings(undefined).ledger).toBe(true);
    expect(parseBankSyncSettings('{"ledger":false}').ledger).toBe(false);
    expect(parseBankSyncSettings("not json").ledger).toBe(true);
  });
});

describe("a bank connected directly", () => {
  const row = (amount: number, description: string, extra: Partial<StoredBankRow> = {}): StoredBankRow =>
    ({ amount, description, merchantName: null, category: null, isTransfer: false, isRefund: false, ...extra });

  it("asks the bank again only once the gap has passed (never synced = ask)", () => {
    const now = Date.parse("2026-12-06T12:00:00Z");
    expect(openRefreshDue(null, now)).toBe(true);
    expect(openRefreshDue("not a date", now)).toBe(true);
    expect(openRefreshDue(new Date(now - OPEN_REFRESH_MIN_GAP_MS + 1000).toISOString(), now)).toBe(false);
    expect(openRefreshDue(new Date(now - OPEN_REFRESH_MIN_GAP_MS).toISOString(), now)).toBe(true);
  });

  it("money out is spending; a transfer, a refund and a detected transfer leg are not", () => {
    expect(storedRowFlags(row(-450, "COFFEE SHOP"))).toMatchObject({ isExpense: true, isTransfer: false });
    expect(storedRowFlags(row(-50000, "ONLINE TRANSFER TO SAVINGS", { isTransfer: true }))).toMatchObject({ isTransfer: true, isExpense: false });
    expect(storedRowFlags(row(-30000, "CARD PAYMENT", { inTransferLink: true }))).toMatchObject({ isTransfer: true, isExpense: false });
    expect(storedRowFlags(row(2000, "REFUND STORE", { isRefund: true }))).toMatchObject({ isRefund: true, isIncome: false });
    expect(storedRowFlags(row(0, "nothing"))).toEqual({ isIncome: false, isExpense: false, isTransfer: false, isRefund: false, isLoanPayment: false });
  });

  it("a deposit is income only when it reads as pay or names an income source; otherwise it is left for review", () => {
    expect(storedRowFlags(row(250000, "ACME CORP PAYROLL")).isIncome).toBe(true);
    expect(storedRowFlags(row(250000, "DIRECT DEP ACME")).isIncome).toBe(true);
    expect(storedRowFlags(row(90000, "Rental Unit B deposit"), ["Rental Unit B"]).isIncome).toBe(true);
    expect(storedRowFlags(row(90000, "MOBILE DEPOSIT"), ["Rental Unit B"])).toEqual({ isIncome: false, isExpense: false, isTransfer: false, isRefund: false, isLoanPayment: false });
    // A three-letter source name is too short to recognise a deposit by.
    expect(storedRowFlags(row(90000, "ABC deposit"), ["ABC"]).isIncome).toBe(false);
  });

  it("the person's own correction wins over what the row looked like", () => {
    expect(storedRowFlags(row(90000, "MOBILE DEPOSIT", { override: { isIncome: true } })).isIncome).toBe(true);
    expect(storedRowFlags(row(250000, "ACME PAYROLL", { override: { isIncome: false } })).isIncome).toBe(false);
    expect(storedRowFlags(row(-5000, "ZELLE TO SAM", { isTransfer: true, override: { isTransfer: false } }))).toMatchObject({ isExpense: true, isTransfer: false });
    expect(storedRowFlags(row(-5000, "STORE", { override: { isExpense: false } })).isExpense).toBe(false);
  });

  it("a payment toward a debt is a loan payment, not spending to add", () => {
    expect(storedRowFlags(row(-40000, "AUTO LOAN PMT", { category: "debt" }))).toMatchObject({ isExpense: true, isLoanPayment: true });
  });
});
