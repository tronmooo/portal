// Storage conformance: the REAL SupabaseStorage against a REAL Postgres.
//
// Why this exists (docs/architecture/DIAGNOSIS.md, findings F90–F92): the
// production storage class was essentially untested before merge. Route tests
// ran on an in-memory re-implementation or on fakes that answered any unknown
// call with []; one test constructed the real class. So a wrong filter, a
// swallowed database error, a lock that did not lock or a constraint the code
// assumed could only be found in production.
//
// This script constructs the class the server uses (createScopedStorage) and
// drives it against the isolated stack (tests/isolated/up.sh): real PostgREST,
// real constraints, real concurrency. It refuses to run against anything that
// is not on this machine.
//
//   tests/isolated/up.sh
//   set -a; . tests/isolated/.run/app.env; set +a
//   npx tsx tests/isolated/storage-conformance.ts [--only <section>]
//
// A section per contract. Add one when an entity moves to a command service
// (docs/architecture/MANDATE.md): its create / update / delete, concurrency,
// retries, failed writes and isolation between accounts belong here, checked
// on the stored rows.
import { randomUUID } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import { createScopedStorage } from "../../server/storage";
import { SupabaseStorage } from "../../server/supabase-storage";
import { withUserLock, LockBusyError } from "../../server/user-lock";
import { applyLiabilityPayment } from "../../server/liability-payments";
import { createExpense } from "../../server/commands/expense";
import { createTask } from "../../server/commands/task";
import { createIncome } from "../../server/commands/income";
import { getUserToday } from "../../shared/timezone";
import { planImport, applyImport, undoImport } from "../../server/finance-import";
import { recordAssetPurchase } from "../../server/asset-purchase";
import { validateFinanceImport } from "../../shared/finance-import-schema";
import { SMOKE_USER_ID } from "../smoke/fixture/account";

const url = process.env.VITE_SUPABASE_URL || "";
const key = process.env.SUPABASE_SERVICE_ROLE_KEY || "";
if (!/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?\/?$/.test(url) || !key) {
  console.error(`storage conformance runs only against the isolated stack on this machine (VITE_SUPABASE_URL is "${url || "unset"}"). Start tests/isolated/up.sh and load tests/isolated/.run/app.env.`);
  process.exit(2);
}

const db = createClient(url, key, { auth: { persistSession: false } });
const USER = SMOKE_USER_ID;
/** A second account, for isolation checks (created by tests/isolated/up.sh). */
const OTHER = "7d0c2f6e-3b1a-4c58-9e47-1f2a3b4c5d6e";
const RUN = `conf-${randomUUID().slice(0, 8)}`;

type Check = { section: string; name: string; fn: () => Promise<void> };
const checks: Check[] = [];
const section = (s: string) => (name: string, fn: () => Promise<void>) => checks.push({ section: s, name, fn });
function assert(cond: unknown, msg: string): asserts cond { if (!cond) throw new Error(msg); }
const eq = (a: unknown, b: unknown, msg: string) => assert(JSON.stringify(a) === JSON.stringify(b), `${msg}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);
async function rejects(p: Promise<unknown>, msg: string): Promise<any> {
  try { await p; } catch (e) { return e; }
  throw new Error(`${msg}: expected a rejection, got a result`);
}
/** A storage for one request, as the auth middleware makes it. */
const storageFor = (userId = USER) => createScopedStorage(userId);
/** The row as Postgres holds it, not as the app reports it. */
async function prefRows(k: string, userId = USER): Promise<Array<{ value: string }>> {
  const { data, error } = await db.from("preferences").select("value").eq("user_id", userId).eq("key", k);
  if (error) throw error;
  return data || [];
}
/** A storage whose database cannot be reached: every query fails. */
const brokenStorage = () => new SupabaseStorage("http://127.0.0.1:9", key, USER);
/** A real storage on which ONE step fails: an UPDATE of `table` (the owner
 *  write that follows a create's insert). Everything else reaches Postgres. */
function storageWhoseUpdateFails(table: string): SupabaseStorage {
  const s = new SupabaseStorage(url, key, USER);
  const real = (s as any).supabase;
  const refused: any = { eq: () => refused, in: () => refused, select: () => refused, then: (ok: any) => Promise.resolve({ data: null, error: { message: "injected: the owner write failed" } }).then(ok) };
  (s as any).supabase = new Proxy(real, {
    get(target, prop) {
      if (prop !== "from") { const v = target[prop]; return typeof v === "function" ? v.bind(target) : v; }
      return (t: string) => {
        const builder = target.from(t);
        if (t !== table) return builder;
        return new Proxy(builder, { get(b, k) { if (k === "update") return () => refused; const v = (b as any)[k]; return typeof v === "function" ? v.bind(b) : v; } });
      };
    },
  });
  return s;
}

// ── Preferences (F13, F14) ──────────────────────────────────────────────────
{
  const check = section("preferences");
  const k = (n: string) => `${RUN}:pref:${n}`;

  check("an absent row reads as null, not an error", async () => {
    eq(await storageFor().getPreference(k("absent")), null, "absent preference");
  });
  check("a write is stored; a second write replaces it in the same row", async () => {
    const s = storageFor();
    await s.setPreference(k("a"), "one");
    eq(await prefRows(k("a")), [{ value: "one" }], "after the first write");
    await s.setPreference(k("a"), "two");
    eq(await prefRows(k("a")), [{ value: "two" }], "after the second write");
    eq(await storageFor().getPreference(k("a")), "two", "read back through storage");
  });
  check("twenty concurrent first writes of one key leave exactly one row, and none of them fails", async () => {
    const results = await Promise.allSettled(Array.from({ length: 20 }, (_, i) => storageFor().setPreference(k("race"), `v${i}`)));
    const failed = results.filter((r) => r.status === "rejected");
    eq(failed.length, 0, `concurrent writes rejected (${(failed[0] as any)?.reason?.message || ""})`);
    const rows = await prefRows(k("race"));
    eq(rows.length, 1, "rows for the key");
    assert(/^v\d+$/.test(rows[0].value), `the stored value is one of the writes, got ${rows[0].value}`);
  });
  check("a failed read THROWS: it is never 'no row'", async () => {
    await rejects(brokenStorage().getPreference(k("a")), "getPreference on an unreachable database");
    await rejects(brokenStorage().getPreferenceStrict(k("a")), "getPreferenceStrict on an unreachable database");
  });
  check("a failed write THROWS: it is never reported as saved", async () => {
    await rejects(brokenStorage().setPreference(k("never"), "x"), "setPreference on an unreachable database");
    eq(await prefRows(k("never")), [], "nothing was stored");
  });
  check("one account's preference is invisible to another", async () => {
    await storageFor(USER).setPreference(k("mine"), "secret");
    eq(await storageFor(OTHER).getPreference(k("mine")), null, "the other account's read");
    await storageFor(OTHER).setPreference(k("mine"), "theirs");
    eq(await storageFor(USER).getPreference(k("mine")), "secret", "the first account's value after the other wrote the same key");
  });
}

// ── Per-user locks (F10, F11, F12) ──────────────────────────────────────────
{
  const check = section("locks");
  const name = (n: string) => `${RUN}:lock:${n}`;
  const lockRows = (n: string) => prefRows(`lock:${name(n)}`);

  check("of two claims, exactly one holds; the holder's release frees it", async () => {
    const a = storageFor(), b = storageFor();
    eq(await a.acquireUserLock(name("one"), 30_000), true, "first claim");
    eq(await b.acquireUserLock(name("one"), 30_000), false, "second claim while held");
    await a.releaseUserLock(name("one"));
    eq(await lockRows("one"), [], "row after the holder released");
    eq(await b.acquireUserLock(name("one"), 30_000), true, "claim after release");
    await b.releaseUserLock(name("one"));
  });
  check("fifty concurrent claims: exactly one wins", async () => {
    const stores = Array.from({ length: 50 }, () => storageFor());
    const got = await Promise.all(stores.map((s) => s.acquireUserLock(name("many"), 30_000)));
    eq(got.filter((g) => g === true).length, 1, "winners");
    await Promise.all(stores.map((s) => s.releaseUserLock(name("many"))));
    eq(await lockRows("many"), [], "row after every claimant released");
  });
  check("a release by someone who does not hold the lock leaves it held", async () => {
    const a = storageFor(), stranger = storageFor();
    eq(await a.acquireUserLock(name("held"), 30_000), true, "claim");
    await stranger.releaseUserLock(name("held"));
    eq((await lockRows("held")).length, 1, "the holder's row after a stranger's release");
    eq(await storageFor().acquireUserLock(name("held"), 30_000), false, "a third claim while still held");
    await a.releaseUserLock(name("held"));
  });
  check("an expired claim can be taken over, and the old holder's late release does not free the new holder's lock", async () => {
    const a = storageFor(), b = storageFor(), c = storageFor();
    eq(await a.acquireUserLock(name("ttl"), 30_000), true, "first claim");
    await new Promise((r) => setTimeout(r, 60));
    eq(await b.acquireUserLock(name("ttl"), 20), true, "takeover of a claim older than the ttl");
    await a.releaseUserLock(name("ttl")); // a finishes late
    eq((await lockRows("ttl")).length, 1, "b's row after a's late release");
    eq(await c.acquireUserLock(name("ttl"), 30_000), false, "a third writer while b holds it");
    await b.releaseUserLock(name("ttl"));
    eq(await lockRows("ttl"), [], "row after b released");
  });
  check("withUserLock serializes a read-modify-write: 25 concurrent increments make 25", async () => {
    const counter = `${RUN}:counter`;
    await storageFor().setPreference(counter, "0");
    const bump = () => { const s = storageFor(); return withUserLock(s, name("counter"), { ttlMs: 30_000, waitMs: 60_000, everyMs: 20 }, async () => {
      const n = Number(await s.getPreference(counter));
      await new Promise((r) => setTimeout(r, 5));
      await s.setPreference(counter, String(n + 1));
    }); };
    await Promise.all(Array.from({ length: 25 }, bump));
    eq(await storageFor().getPreference(counter), "25", "the counter");
  });
  check("withUserLock FAILS CLOSED: when the lock cannot be had, the work does not run", async () => {
    const holder = storageFor();
    eq(await holder.acquireUserLock(name("busy"), 30_000), true, "holder's claim");
    let ran = false;
    const err = await rejects(withUserLock(storageFor(), name("busy"), { ttlMs: 30_000, waitMs: 300 }, async () => { ran = true; }), "withUserLock while held");
    assert(err instanceof LockBusyError, `a LockBusyError, got ${err?.constructor?.name}: ${err?.message}`);
    eq(ran, false, "the protected work ran");
    await holder.releaseUserLock(name("busy"));
  });
  check("withUserLock FAILS CLOSED when the claim itself errors", async () => {
    let ran = false;
    await rejects(withUserLock(brokenStorage(), name("down"), { ttlMs: 30_000, waitMs: 300 }, async () => { ran = true; }), "withUserLock on an unreachable database");
    eq(ran, false, "the protected work ran");
  });
  check("one account's lock does not block another account", async () => {
    const mine = storageFor(USER), theirs = storageFor(OTHER);
    eq(await mine.acquireUserLock(name("iso"), 30_000), true, "first account");
    eq(await theirs.acquireUserLock(name("iso"), 30_000), true, "second account, same name");
    await mine.releaseUserLock(name("iso")); await theirs.releaseUserLock(name("iso"));
  });
}

// ── Payments on one debt, in flight together (F10) ──────────────────────────
// The lock exists so that two payments on one liability take turns: the second
// reads the ledger and the balance the first left. Checked on the stored rows.
{
  const check = section("payments");
  const made: string[] = [];
  const loan = async (balance: number) => {
    const p: any = await storageFor().createProfile({
      type: "liability", name: `${RUN} loan ${made.length + 1}`, tags: [RUN], notes: "",
      fields: { balance, interestRate: 12, _interestRateUnit: "percent", monthlyPayment: 300, dueDay: 15 },
    } as any);
    made.push(p.id);
    return p;
  };
  const balanceInDb = async (id: string) => {
    const { data, error } = await db.from("profiles").select("fields").eq("id", id).single();
    if (error) throw error;
    return Number((data!.fields as any).balance);
  };
  const paymentsInDb = async (id: string) => {
    const { data, error } = await db.from("liability_payments").select("amount, principal_portion, interest_portion").eq("liability_profile_id", id);
    if (error) throw error;
    return data || [];
  };
  const cents = (n: number) => Math.round(n * 100);

  check("six concurrent payments on one loan: six ledger rows, the month's interest charged once, and the balance is the start less the principal paid", async () => {
    const start = 10_000;
    const l = await loan(start);
    const day = new Date().toISOString().slice(0, 10);
    const results = await Promise.allSettled(Array.from({ length: 6 }, () =>
      applyLiabilityPayment(storageFor(), l, { amount: 300, paymentDate: day, id: randomUUID() })));
    const failed = results.filter((r) => r.status === "rejected") as PromiseRejectedResult[];
    eq(failed.length, 0, `payments rejected (${failed[0]?.reason?.message || ""})`);
    const rows = await paymentsInDb(l.id);
    eq(rows.length, 6, "ledger rows");
    const withInterest = rows.filter((r: any) => Number(r.interest_portion) > 0);
    eq(withInterest.length, 1, "payments that carried the month's interest");
    eq(cents(Number(withInterest[0].interest_portion)), cents(start * 0.12 / 12), "the month's interest, in cents");
    const principal = rows.reduce((sum: number, r: any) => sum + cents(Number(r.principal_portion)), 0);
    eq(cents(await balanceInDb(l.id)), cents(start) - principal, "stored balance, in cents");
    eq(principal, 6 * cents(300) - cents(start * 0.12 / 12), "principal paid, in cents");
  });
  check("a payment that cannot get the lock is NOT recorded: no ledger row, the balance unchanged", async () => {
    const l = await loan(5_000);
    const holder = storageFor();
    eq(await holder.acquireUserLock(`liability-payment:${l.id}`, 60_000), true, "another request holds the payment lock");
    const err = await rejects(applyLiabilityPayment(storageFor(), l, { amount: 200, paymentDate: new Date().toISOString().slice(0, 10), id: randomUUID() }), "a payment while the lock is held");
    assert(err instanceof LockBusyError, `a LockBusyError, got ${err?.constructor?.name}: ${err?.message}`);
    eq((await paymentsInDb(l.id)).length, 0, "ledger rows");
    eq(await balanceInDb(l.id), 5_000, "stored balance");
    await holder.releaseUserLock(`liability-payment:${l.id}`);
  });
  check("cleanup: the loans this run made are deleted with their payments", async () => {
    for (const id of made) await storageFor().deleteProfile(id);
    const { data, error } = await db.from("profiles").select("id").in("id", made);
    if (error) throw error;
    eq((data || []).length, 0, "loans left behind");
    const left = await db.from("liability_payments").select("id").in("liability_profile_id", made);
    if (left.error) throw left.error;
    eq((left.data || []).length, 0, "payments left behind");
  });
}

// ── Expenses: the one command, on the real storage (F62) ────────────────────
{
  const check = section("expenses");
  const TZ = "America/Chicago";
  const ctxFor = (userId = USER, over: Partial<{ idempotencyKey: string; source: any; timezone: string }> = {}) =>
    ({ storage: storageFor(userId), timezone: TZ, source: "form" as const, ...over });
  const expenseRows = async (description: string, userId = USER) => {
    const { data, error } = await db.from("expenses").select("id, amount, description, vendor, category, date, tags, linked_profiles, deleted_at, source").eq("user_id", userId).eq("description", description);
    if (error) throw error;
    return data || [];
  };
  const made: Array<{ user: string; id: string }> = [];
  const create = async (ctx: any, input: any) => {
    const r = await createExpense(ctx, input);
    if (r.ok) made.push({ user: USER, id: r.expense.id });
    return r;
  };
  const name = (n: string) => `${RUN} expense ${n}`;

  check("an expense is stored as sent: cents, canonical category, cleaned text, the day given", async () => {
    const r = await create(ctxFor(), { amount: 12.5, description: name("lunch"), category: "Groceries", vendor: "Corner Deli", date: "2026-11-03" });
    assert(r.ok, `refused: ${(r as any).error}`);
    const rows = await expenseRows(name("lunch"));
    eq(rows.length, 1, "rows");
    eq([Number(rows[0].amount), rows[0].vendor, String(rows[0].date).slice(0, 10)], [12.5, "Corner Deli", "2026-11-03"], "amount, vendor, date");
    assert(typeof rows[0].category === "string" && rows[0].category === rows[0].category.toLowerCase(), `a canonical category, got ${rows[0].category}`);
  });
  check("float noise is stored as cents (0.1 + 0.2 is 0.30)", async () => {
    const r = await create(ctxFor(), { amount: 0.1 + 0.2, description: name("cents") });
    assert(r.ok, `refused: ${(r as any).error}`);
    eq(Number((await expenseRows(name("cents")))[0].amount), 0.3, "stored amount");
  });
  check("with no date it is TODAY in the person's zone, not the server's", async () => {
    const r = await create(ctxFor(USER, { timezone: "Pacific/Kiritimati" }), { amount: 3, description: name("kiritimati") });
    const r2 = await create(ctxFor(USER, { timezone: "Pacific/Pago_Pago" }), { amount: 3, description: name("pago") });
    assert(r.ok && r2.ok, "refused");
    const east = String((await expenseRows(name("kiritimati")))[0].date).slice(0, 10);
    const west = String((await expenseRows(name("pago")))[0].date).slice(0, 10);
    const day = (zone: string) => new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
    eq(east, day("Pacific/Kiritimati"), "the day in UTC+14");
    eq(west, day("Pacific/Pago_Pago"), "the day in UTC-11");
    assert(east !== west, "two zones a day apart got the same day");
  });
  check("the same submission twice is ONE row, and the second answer says so", async () => {
    const key = `${RUN}-key-a`;
    const a = await create(ctxFor(USER, { idempotencyKey: key }), { amount: 20, description: name("retry") });
    const b = await create(ctxFor(USER, { idempotencyKey: key }), { amount: 20, description: name("retry") });
    assert(a.ok && b.ok, "refused");
    eq([a.replayed, b.replayed], [false, true], "replayed flags");
    eq(a.expense.id, b.expense.id, "the second answer is the first row");
    eq((await expenseRows(name("retry"))).length, 1, "rows");
  });
  check("ten copies of one submission arriving together are ONE row", async () => {
    const key = `${RUN}-key-burst`;
    const all = await Promise.all(Array.from({ length: 10 }, () => create(ctxFor(USER, { idempotencyKey: key }), { amount: 7, description: name("burst") })));
    eq(all.filter((r) => !r.ok).length, 0, "refusals");
    eq((await expenseRows(name("burst"))).length, 1, "rows");
  });
  check("identical expenses under different submissions, or none, are separate rows (I14)", async () => {
    await create(ctxFor(USER, { idempotencyKey: `${RUN}-k1` }), { amount: 18, description: name("twice"), date: "2026-11-05" });
    await create(ctxFor(USER, { idempotencyKey: `${RUN}-k2` }), { amount: 18, description: name("twice"), date: "2026-11-05" });
    await create(ctxFor(), { amount: 18, description: name("twice"), date: "2026-11-05" });
    await create(ctxFor(), { amount: 18, description: name("twice"), date: "2026-11-05" });
    eq((await expenseRows(name("twice"))).length, 4, "rows");
  });
  check("what is not an expense is refused and nothing is stored", async () => {
    const bad: Array<[string, any]> = [
      ["zero", { amount: 0, description: name("bad") }], ["negative", { amount: -5, description: name("bad") }],
      ["a string amount", { amount: "12", description: name("bad") }], ["over the ceiling", { amount: 1e10, description: name("bad") }],
      ["a third decimal", { amount: 1.005, description: name("bad") }], ["no description", { amount: 5, description: "   " }],
      ["an unreal date", { amount: 5, description: name("bad"), date: "2026-02-31x" }],
    ];
    for (const [what, input] of bad) {
      const r = await createExpense(ctxFor(), input);
      assert(!r.ok && r.status === 400, `${what}: expected a 400 refusal, got ${JSON.stringify(r).slice(0, 120)}`);
    }
    eq((await expenseRows(name("bad"))).length, 0, "rows stored by refused requests");
  });
  check("unsafe markup is removed from the text and the answer says so", async () => {
    const r = await create(ctxFor(), { amount: 9, description: `${name("xss")}<script>alert(1)</script>`, vendor: "Shop<iframe src=x></iframe>" });
    assert(r.ok, "refused");
    eq(r.sanitized, true, "sanitized flag");
    const rows = await expenseRows(name("xss"));
    eq([rows.length, rows[0]?.vendor], [1, "Shop"], "the stored text");
  });
  check("a payment tag naming no payment is dropped; the app's own pipeline keeps its tags", async () => {
    const ghost = `payment:${randomUUID()}`;
    const a = await create(ctxFor(), { amount: 4, description: name("tag-form"), tags: [ghost, "coffee"] });
    const b = await create(ctxFor(USER, { source: "system" }), { amount: 4, description: name("tag-system"), tags: [ghost, "coffee"] });
    assert(a.ok && b.ok, "refused");
    eq((await expenseRows(name("tag-form")))[0].tags, ["coffee"], "a form's tags");
    eq((await expenseRows(name("tag-system")))[0].tags, [ghost, "coffee"], "the pipeline's tags");
  });
  check("an owner that is not this account's profile is refused, and nothing is stored", async () => {
    await rejects(createExpense(ctxFor(), { amount: 5, description: name("stranger"), linkedProfiles: [randomUUID()] }), "an expense owned by a profile that does not exist");
    eq((await expenseRows(name("stranger"))).length, 0, "rows");
  });
  check("one account's expense is invisible to another", async () => {
    await create(ctxFor(), { amount: 6, description: name("mine") });
    const theirs = await storageFor(OTHER).getExpenses();
    eq(theirs.filter((e: any) => String(e.description).startsWith(`${RUN} expense`)).length, 0, "this run's expenses seen by the other account");
  });
  check("a failed write THROWS: it is never reported as created", async () => {
    await rejects(createExpense({ storage: new SupabaseStorage("http://127.0.0.1:9", key, USER), timezone: TZ, source: "form" }, { amount: 5, description: name("down") }), "createExpense on an unreachable database");
    eq((await expenseRows(name("down"))).length, 0, "rows");
  });
  check("an owner write that fails leaves NO expense: never a row nobody owns, reported as created", async () => {
    await rejects(createExpense({ storage: storageWhoseUpdateFails("expenses") as any, timezone: TZ, source: "form" }, { amount: 5, description: name("ownerless") }), "createExpense whose owner write failed");
    eq((await expenseRows(name("ownerless"))).length, 0, "rows left behind");
  });
  check("update keeps what was not sent; delete is soft and restore brings the same row back", async () => {
    const r = await create(ctxFor(), { amount: 30, description: name("life"), vendor: "Hardware", date: "2026-11-07", tags: ["tools"] });
    assert(r.ok, "refused");
    const s = storageFor();
    await s.updateExpense(r.expense.id, { amount: 31 } as any);
    let row = (await expenseRows(name("life")))[0];
    eq([Number(row.amount), row.vendor, String(row.date).slice(0, 10), row.tags], [31, "Hardware", "2026-11-07", ["tools"]], "after an amount-only update");
    await s.deleteExpense(r.expense.id);
    row = (await expenseRows(name("life")))[0];
    assert(row && row.deleted_at, "the row is kept, marked deleted");
    eq((await storageFor().getExpenses()).some((e: any) => e.id === r.expense.id), false, "listed after delete");
    eq(await storageFor().restoreEntity("expense", r.expense.id), true, "restore answered");
    eq((await storageFor().getExpenses()).some((e: any) => e.id === r.expense.id), true, "listed after restore");
  });
  // The app's own pipelines and imports write through the same command.
  check("a statement import's row is cleaned and validated like any other expense", async () => {
    const self: any = await storageFor().getSelfProfile();
    assert(self?.id, "the account has no Self profile");
    const merchant = `${name("statement")}<script>alert(1)</script>`;
    const v = validateFinanceImport(JSON.stringify({ version: "1.0", base_currency: "USD", transactions: [
      { unique_id: `${RUN}-t1`, date: "2026-11-09", merchant, amount: 21.5, type: "expense", category: "Groceries" },
    ] }));
    assert(v.ok && v.data, `the payload was refused: ${JSON.stringify(v.errors)}`);
    const s = storageFor();
    const plan = await planImport(s as any, v.data!, self.id, { month: "2026-11", today: "2026-11-09" });
    const out = await applyImport(s as any, v.data!, self.id, plan, { month: "2026-11", today: "2026-11-09", timezone: TZ });
    eq(out.failed, [], "failed rows");
    const rows = await expenseRows(name("statement"));
    eq(rows.length, 1, "rows stored under the cleaned description");
    eq([Number(rows[0].amount), rows[0].vendor, String(rows[0].date).slice(0, 10)], [21.5, name("statement"), "2026-11-09"], "the stored row");
    assert((rows[0].tags || []).includes(`import-uid:${RUN}-t1`), "the import's own tag is kept");
    await undoImport(s as any, out.batchId);
  });
  check("an asset's purchase is one expense on its day, however often it is recorded", async () => {
    const asset: any = await storageFor().createProfile({ type: "asset", name: `${RUN} expense bike`, tags: [RUN], notes: "", fields: { purchasePrice: 900 } } as any);
    const a = await recordAssetPurchase(storageFor() as any, asset.id, { amount: 200.004, date: "2026-11-02", kind: "down_payment" }, "2026-11-10", TZ);
    const b = await recordAssetPurchase(storageFor() as any, asset.id, { amount: 200, date: "2026-11-02", kind: "down_payment" }, "2026-11-10", TZ);
    assert(a.ok && b.ok, "refused");
    eq([(a as any).row.id === (b as any).row.id, (b as any).existing], [true, true], "the second call");
    const tag = `asset-purchase:${asset.id}:down_payment`;
    const rows = (await storageFor().getExpenses()).filter((e: any) => (e.tags || []).includes(tag));
    eq(rows.length, 1, "rows");
    eq([Number(rows[0].amount), String(rows[0].date).slice(0, 10), rows[0].linkedProfiles], [200, "2026-11-02", [asset.id]], "the stored row");
    await db.from("expenses").delete().eq("id", rows[0].id);
    await db.from("profiles").delete().eq("id", asset.id);
  });
  check("cleanup: this run's expenses are removed", async () => {
    const { error } = await db.from("expenses").delete().eq("user_id", USER).like("description", `${RUN} expense%`);
    if (error) throw error;
    const { data } = await db.from("expenses").select("id").eq("user_id", USER).like("description", `${RUN} expense%`);
    eq((data || []).length, 0, "rows left");
  });
}

// ── Tasks: the one command, on the real storage (F61) ───────────────────────
{
  const check = section("tasks");
  const TZ = "America/Chicago";
  const ctxFor = (userId = USER, over: Partial<{ source: any }> = {}) => ({ storage: storageFor(userId), timezone: TZ, source: "form" as const, ...over });
  const name = (n: string) => `${RUN} task ${n}`;
  const taskRows = async (title: string, userId = USER) => {
    const { data, error } = await db.from("tasks").select("id, title, description, status, priority, due_date, due_time, tags, linked_profiles, deleted_at").eq("user_id", userId).eq("title", title);
    if (error) throw error;
    return data || [];
  };

  check("a task is stored as sent: cleaned text, a read clock time, the day given, an anchored series", async () => {
    const r = await createTask(ctxFor(), { title: `${name("shape")}<script>alert(1)</script>`, description: "Bring the form<iframe src=x></iframe>", dueDate: "2027-01-31", dueTime: "3pm", priority: "high", tags: ["recur:monthly"] });
    assert(r.ok, `refused: ${(r as any).error}`);
    eq(r.ok && r.sanitized, true, "the answer says text was cleaned");
    const rows = await taskRows(name("shape"));
    eq(rows.length, 1, "rows under the cleaned title");
    eq([rows[0].description, rows[0].priority, rows[0].status, String(rows[0].due_date).slice(0, 10), String(rows[0].due_time).slice(0, 5), rows[0].tags],
      ["Bring the form", "high", "todo", "2027-01-31", "15:00", ["recur:monthly", "ranchor:31"]], "the stored row");
  });
  check("an anchored monthly task keeps its day (Jan 31 → Feb 28, still anchored to the 31st), one date per completion", async () => {
    const s = storageFor();
    const first = (await taskRows(name("shape")))[0];
    await s.updateTask(first.id, { status: "done" } as any);
    const open = async () => (await taskRows(name("shape"))).filter((t: any) => t.status !== "done" && !t.deleted_at);
    let next = await open();
    eq(next.map((t: any) => String(t.due_date).slice(0, 10)), ["2027-02-28"], "the date after January 31");
    assert((next[0].tags || []).includes("ranchor:31"), "the next date still carries the series' day, so March is the 31st");
    // The date a completion just made cannot be completed before its day (O7).
    await rejects(s.updateTask(next[0].id, { status: "done" } as any), "completing the date a completion created moments ago");
    eq((await open()).map((t: any) => String(t.due_date).slice(0, 10)), ["2027-02-28"], "still one open date");
  });
  check("what is not a task is refused and nothing is stored", async () => {
    for (const [input, label] of [[{ title: "" }, "no title"], [{ title: name("bad-date"), dueDate: "next week" }, "a date that is not a day"], [{ title: name("bad-priority"), priority: "urgent" }, "an unknown priority"]] as const) {
      const r = await createTask(ctxFor(), input as any);
      eq(r.ok, false, label);
    }
    eq((await taskRows(name("bad-date"))).length + (await taskRows(name("bad-priority"))).length, 0, "rows");
  });
  check("an owner that is not this account's profile is refused, and nothing is stored", async () => {
    await rejects(createTask(ctxFor(), { title: name("stranger"), linkedProfiles: [randomUUID()] }), "a task owned by a profile that does not exist");
    eq((await taskRows(name("stranger"))).length, 0, "rows");
  });
  check("one account's task is invisible to another", async () => {
    const r = await createTask(ctxFor(), { title: name("mine") });
    assert(r.ok, "refused");
    eq((await storageFor(OTHER).getTasks()).filter((t: any) => String(t.title).startsWith(`${RUN} task`)).length, 0, "this run's tasks seen by the other account");
  });
  check("a failed write THROWS: it is never reported as created", async () => {
    await rejects(createTask({ storage: new SupabaseStorage("http://127.0.0.1:9", key, USER), timezone: TZ, source: "form" }, { title: name("down") }), "createTask on an unreachable database");
    eq((await taskRows(name("down"))).length, 0, "rows");
  });
  check("an owner write that fails leaves NO task: never a row nobody owns, reported as created", async () => {
    await rejects(createTask({ storage: storageWhoseUpdateFails("tasks") as any, timezone: TZ, source: "form" }, { title: name("ownerless") }), "createTask whose owner write failed");
    eq((await taskRows(name("ownerless"))).length, 0, "rows left behind");
  });
  check("update keeps what was not sent; delete is soft and restore brings the same row back", async () => {
    const r = await createTask(ctxFor(), { title: name("life"), description: "keep me", dueDate: "2027-02-10", dueTime: "08:15", tags: ["home"] });
    assert(r.ok, "refused");
    const s = storageFor();
    await s.updateTask(r.task.id, { priority: "low" } as any);
    let row = (await taskRows(name("life")))[0];
    eq([row.priority, row.description, String(row.due_date).slice(0, 10), String(row.due_time).slice(0, 5), row.tags], ["low", "keep me", "2027-02-10", "08:15", ["home"]], "after a priority-only update");
    await s.deleteTask(r.task.id);
    row = (await taskRows(name("life")))[0];
    assert(row && row.deleted_at, "the row is kept, marked deleted");
    eq((await storageFor().getTasks()).some((t: any) => t.id === r.task.id), false, "listed after delete");
    eq(await storageFor().restoreEntity("task", r.task.id), true, "restore answered");
    eq((await storageFor().getTasks()).some((t: any) => t.id === r.task.id), true, "listed after restore");
  });
  check("cleanup: this run's tasks are removed", async () => {
    const { error } = await db.from("tasks").delete().eq("user_id", USER).like("title", `${RUN} task%`);
    if (error) throw error;
    const { data } = await db.from("tasks").select("id").eq("user_id", USER).like("title", `${RUN} task%`);
    eq((data || []).length, 0, "rows left");
  });
}

// ── Incomes: the one command, on the real storage (F64) ────────────────────
{
  const check = section("incomes");
  const TZ = "America/Chicago";
  const ctxFor = (userId = USER, over: Partial<{ idempotencyKey: string }> = {}) => ({ storage: storageFor(userId), timezone: TZ, source: "form" as const, ...over });
  const name = (n: string) => `${RUN} income ${n}`;
  const incomeRows = async (description: string, userId = USER) => {
    const { data, error } = await db.from("incomes").select("id, description, amount, category, frequency, date, tags, linked_profiles, deleted_at").eq("user_id", userId).eq("description", description);
    if (error) throw error;
    return data || [];
  };

  check("an income is stored as sent: cleaned name, whole cents, a canonical schedule, the first pay day", async () => {
    const r = await createIncome(ctxFor(), { description: `${name("shape")}<script>alert(1)</script>`, amount: "2100.50", frequency: "Bi-Weekly", date: "2027-01-08", tags: ["income-kind:salary"] });
    assert(r.ok, `refused: ${(r as any).error}`);
    eq(r.ok && r.sanitized, true, "the answer says the name was cleaned");
    const rows = await incomeRows(name("shape"));
    eq(rows.length, 1, "rows under the cleaned name");
    eq([Number(rows[0].amount), rows[0].frequency, rows[0].category, String(rows[0].date).slice(0, 10), rows[0].tags], [2100.5, "biweekly", "salary", "2027-01-08", ["income-kind:salary"]], "the stored row");
    eq((rows[0].linked_profiles || []).length, 1, "owners (the account holder, by the storage layer's rule)");
  });
  check("a one-time income with no date is stored on TODAY in the person's zone, so a total can count it", async () => {
    const r = await createIncome(ctxFor(), { description: name("undated-once"), amount: 40, frequency: "once" });
    assert(r.ok, `refused: ${(r as any).error}`);
    eq(String((await incomeRows(name("undated-once")))[0].date).slice(0, 10), getUserToday(TZ), "its date");
    const recurring = await createIncome(ctxFor(), { description: name("undated-monthly"), amount: 40, frequency: "monthly" });
    assert(recurring.ok, "refused");
    eq((await incomeRows(name("undated-monthly")))[0].date, null, "a recurring source with no first pay day keeps none");
  });
  check("what is not an income is refused and nothing is stored", async () => {
    for (const [input, label] of [
      [{ description: name("no-amount") }, "no amount"], [{ description: name("neg"), amount: -5 }, "a negative amount"],
      [{ description: name("huge"), amount: 1e10 }, "an amount over the ceiling"], [{ description: name("subcent"), amount: 1.005 }, "an amount finer than a cent"],
      [{ description: name("freq"), amount: 5, frequency: "every blue moon" }, "an unknown schedule"], [{ description: name("date"), amount: 5, date: "next week" }, "a date that is not a day"],
      [{ description: "", amount: 5 }, "no name"],
    ] as const) {
      const r = await createIncome(ctxFor(), input as any);
      eq(r.ok, false, label);
    }
    const { data } = await db.from("incomes").select("id").eq("user_id", USER).in("description", ["no-amount", "neg", "huge", "subcent", "freq", "date"].map(name));
    eq((data || []).length, 0, "rows");
  });
  check("the same submission twice is ONE row; another key is another income, however alike", async () => {
    const key = `${RUN}-income-key`;
    const a = await createIncome(ctxFor(USER, { idempotencyKey: key }), { description: name("twice"), amount: 75, frequency: "once", date: "2027-01-09" });
    const b = await createIncome(ctxFor(USER, { idempotencyKey: key }), { description: name("twice"), amount: 75, frequency: "once", date: "2027-01-09" });
    assert(a.ok && b.ok, "refused");
    eq([a.ok && a.replayed, b.ok && b.replayed, a.ok && b.ok && a.income.id === b.income.id], [false, true, true], "first / replay / same id");
    const c = await createIncome(ctxFor(USER, { idempotencyKey: `${key}-2` }), { description: name("twice"), amount: 75, frequency: "once", date: "2027-01-09" });
    assert(c.ok, "refused");
    eq((await incomeRows(name("twice"))).length, 2, "rows");
  });
  check("the same submission arriving twice AT ONCE is one row", async () => {
    const key = `${RUN}-income-race`;
    const results = await Promise.all([0, 1, 2].map(() => createIncome(ctxFor(USER, { idempotencyKey: key }), { description: name("race"), amount: 12, frequency: "once", date: "2027-01-10" })));
    assert(results.every((r) => r.ok), "one of the three was refused");
    eq((await incomeRows(name("race"))).length, 1, "rows");
  });
  check("an owner that is not this account's profile is refused, and nothing is stored", async () => {
    await rejects(createIncome(ctxFor(), { description: name("stranger"), amount: 5, linkedProfiles: [randomUUID()] }), "an income owned by a profile that does not exist");
    eq((await incomeRows(name("stranger"))).length, 0, "rows");
  });
  check("one account's income is invisible to another", async () => {
    const theirs = await storageFor(OTHER).getIncomes();
    eq(theirs.filter((i: any) => String(i.description).startsWith(`${RUN} income`)).length, 0, "this run's incomes seen by the other account");
  });
  check("a failed write THROWS: it is never reported as created", async () => {
    await rejects(createIncome({ storage: new SupabaseStorage("http://127.0.0.1:9", key, USER), timezone: TZ, source: "form" }, { description: name("down"), amount: 5 }), "createIncome on an unreachable database");
    eq((await incomeRows(name("down"))).length, 0, "rows");
  });
  check("update keeps what was not sent; delete takes it off every list and keeps the row", async () => {
    const r = await createIncome(ctxFor(), { description: name("life"), amount: 300, frequency: "weekly", date: "2027-01-11", tags: ["income-variable"] });
    assert(r.ok, "refused");
    const s = storageFor();
    await s.updateIncome(r.income.id, { amount: 310 } as any);
    let row = (await incomeRows(name("life")))[0];
    eq([Number(row.amount), row.frequency, String(row.date).slice(0, 10), row.tags], [310, "weekly", "2027-01-11", ["income-variable"]], "after an amount-only update");
    await s.deleteIncome(r.income.id);
    row = (await incomeRows(name("life")))[0];
    assert(row && row.deleted_at, "the row is kept, marked deleted");
    eq((await storageFor().getIncomes()).some((i: any) => i.id === r.income.id), false, "listed after delete");
  });
  check("cleanup: this run's incomes are removed", async () => {
    const { error } = await db.from("incomes").delete().eq("user_id", USER).like("description", `${RUN} income%`);
    if (error) throw error;
    const { data } = await db.from("incomes").select("id").eq("user_id", USER).like("description", `${RUN} income%`);
    eq((data || []).length, 0, "rows left");
  });
}

// ── Run ─────────────────────────────────────────────────────────────────────
(async () => {
  const only = process.argv.includes("--only") ? process.argv[process.argv.indexOf("--only") + 1] : "";
  const run = checks.filter((c) => !only || c.section === only);
  let failed = 0;
  for (const c of run) {
    try { await c.fn(); console.log(`  ok    ${c.section}: ${c.name}`); }
    catch (e: any) { failed++; console.log(`  FAIL  ${c.section}: ${c.name}\n        ${e?.message || e}`); }
  }
  // Clean up by this run's tag (rows of both accounts).
  for (const u of [USER, OTHER]) {
    const { error } = await db.from("preferences").delete().eq("user_id", u).or(`key.like.${RUN}:%,key.like.lock:${RUN}:%`);
    if (error) { failed++; console.log(`  FAIL  cleanup: ${error.message}`); }
  }
  console.log(`\nstorage conformance: ${run.length - failed} passed, ${failed} failed (${run.length} checks, real Postgres)`);
  process.exit(failed ? 1 : 0);
})();
