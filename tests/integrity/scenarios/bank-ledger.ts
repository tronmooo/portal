// The two bank-ledger doors the integrity map listed as named by a test but
// verified by no scenario (docs/INTEGRITY_MAP.md, 2026-12-01):
//
//   bankLedger.complete.api — POST /api/finance/connections/complete
//   bankLedger.edit.chat    — the chat's refresh_financial_data
//
// Both run over connected bank rows SEEDED into the account (seedBank, shared
// with api-rest.ts: the account's own token, row-level security in force), so
// they are isolatedOnly — fabricated bank rows are never put in a deployed
// account. (Their ids share api-rest.ts's prefix, so the isolated run's records-api
// shard runs them.) Neither door can reach a bank here (the isolated stack's Stripe keys
// are placeholders), which is exactly what these scenarios hold the app to: a
// completion or refresh the bank provider cannot vouch for changes nothing that
// was imported, moves no figure, and is never reported as a success. The
// success path of /complete — the session read back from Stripe, its accounts
// imported under one connection, a retry adding nothing, another user's session
// refused — is driven through the real route over a fake Stripe in
// tests/routes-finance-connections.test.ts.
import { scenario, must, type Ctx } from "../framework";
import { seedBank, ledger, usd, dbWrite, mine, type Bank } from "./api-rest";

const brief = (v: unknown, n = 240) => JSON.stringify(v).slice(0, n);
const is4xx = (s: number) => s >= 400 && s < 500;

/** Everything a sync could change about the seeded rows, read straight from the database. */
async function imported(ctx: Ctx, b: Bank) {
  const acctIds = `(${b.checking.id},${b.savings.id})`;
  const accounts = (await ctx.db.rows("financial_accounts", `id=in.${acctIds}&order=account_name.asc`))
    .map((a: any) => [a.id, a.current_balance, a.available_balance, a.status, a.financial_connection_id, a.account_name]);
  const txns = (await ctx.db.rows("financial_transactions", `financial_account_id=in.${acctIds}&order=stripe_transaction_id.asc`))
    .map((t: any) => [t.id, t.amount, t.category, t.merchant_name, t.description, t.is_income, t.is_expense, t.is_transfer, t.excluded_from_totals, t.transaction_date]);
  return { accounts, txns };
}
async function connectedAssets(ctx: Ctx, b: Bank): Promise<number> {
  const nw = must(await ctx.api("GET", `/finance/summary?accountIds=${b.checking.id},${b.savings.id}`), "summary").netWorth;
  if (!nw?.connectedAssets) throw new Error(`the finance summary has no connected assets: ${brief(nw)}`);
  return usd(nw.connectedAssets);
}

scenario({
  id: "api-rest.bank-complete",
  title: "Completing a bank connection needs the bank provider's word: a made-up, malformed or replayed session id stores no connection or account, changes nothing imported and moves no figure",
  area: "Connected bank data",
  covers: ["bankLedger.complete.api"],
  requires: ["action", "db", "derived"],
  isolatedOnly: true,
  run: async (ctx) => {
    const b = await seedBank(ctx);
    const connRow = () => ctx.db.row("financial_connections", b.conn.id);
    const conns = () => ctx.db.count("financial_connections", "id=not.is.null");
    const accts = () => ctx.db.count("financial_accounts", "id=not.is.null");
    const before = { conns: await conns(), accts: await accts(), conn: await connRow(), rows: await imported(ctx, b) };
    const l0 = await ledger(ctx, b);
    const w0 = await connectedAssets(ctx, b);
    ctx.same("derived", w0, b.BAL_C + b.BAL_S, "as seeded: connected assets are the two balances (cents)");

    // malformed: refused before the provider is asked
    for (const [what, body] of [["no session id", {}], ["a session id too short", { sessionId: "fcsess_1" }], ["a session id that is not text", { sessionId: 12345678901 }], ["a session id over 200 characters", { sessionId: `fcsess_${"x".repeat(200)}` }]] as const) {
      const r = await ctx.api("POST", "/finance/connections/complete", body);
      ctx.check("action", r.status === 400 && typeof r.data?.code === "string" && r.data?.connectionId === undefined, `${what} is refused (400, a code, no connection)`, `${r.status} ${brief(r.data)}`);
    }

    // well-formed but nothing the provider will vouch for — including the
    // session id of the connection this account already has: the browser
    // naming a session is never enough on its own.
    for (const [what, sessionId] of [["a made-up session", `fcsess_${ctx.tag}_0000000000`], ["the id of this account's own existing session", b.conn.stripe_session_id]] as const) {
      const r = await ctx.api("POST", "/finance/connections/complete", { sessionId });
      ctx.check("action", (is4xx(r.status) || r.status === 503) && r.data?.connectionId === undefined, `${what} is refused or reported unavailable — never a server error, never a success`, `${r.status} ${brief(r.data)}`);
      ctx.check("action", typeof r.data?.code === "string" && typeof r.data?.error === "string" && !/sk_|req_|stack|at \w+ \(/i.test(String(r.data?.error)), `${what}: the answer is a code and a plain sentence, with no provider internals`, brief(r.data));
    }
    const theirs = await ctx.apiAsOther("POST", "/finance/connections/complete", { sessionId: b.conn.stripe_session_id });
    ctx.check("isolation", theirs.status >= 400 && theirs.data?.connectionId === undefined, "another account naming this account's session gets nothing", `${theirs.status}`);

    // and two at once, as a double-fired browser callback would send them
    const pair = await Promise.all([0, 1].map(() => ctx.api("POST", "/finance/connections/complete", { sessionId: `fcsess_${ctx.tag}_1111111111` })));
    ctx.check("action", pair.every((r) => r.status >= 400 && r.status < 600 && r.status !== 500), "two at once are both refused, neither a server error", pair.map((r) => r.status).join(","));

    // nothing was stored, nothing imported was touched
    ctx.same("db", [await conns(), await accts()], [before.conns, before.accts], "no connection and no account row was added");
    const after = await connRow();
    ctx.same("db", [after?.connection_status, after?.institution_name, after?.stripe_session_id, after?.disconnected_at ?? null], [before.conn?.connection_status, before.conn?.institution_name, before.conn?.stripe_session_id, before.conn?.disconnected_at ?? null], "the existing connection row is as it was (status, institution, session, not disconnected)");
    ctx.same("db", brief(await imported(ctx, b), 20000), brief(before.rows, 20000), "both accounts (balances, status, connection) and all five transactions are exactly as imported");

    // and no figure moved
    const l1 = await ledger(ctx, b);
    ctx.same("derived", [l1.inflows, l1.outflows, l1.net, l1.income, l1.spending], [l0.inflows, l0.outflows, l0.net, l0.income, l0.spending], "the month's money in, money out, net, income and spending did not move (cents)");
    ctx.same("derived", await connectedAssets(ctx, b), w0, "connected assets did not move");
  },
});

// ── bankLedger.edit.chat — "refresh my bank data" in AI Chat ────────────────

/** One chat request; which tools ran is read from the reply's actions and the chat's own ledger. */
async function chat(ctx: Ctx, message: string, history: Array<{ role: "user" | "assistant"; content: string }> = []) {
  const since = new Date(Date.now() - 1500).toISOString();
  const r = await ctx.api("POST", "/chat", { message, history });
  if (!r.ok) throw new Error(`chat "${message.slice(0, 60)}": ${r.status} ${brief(r.data, 200)}`);
  const reply = String(r.data?.reply ?? "");
  const logged = await ctx.db.rows("ai_action_log", `created_at=gte.${since}&order=created_at.asc`).catch(() => [] as any[]);
  const acted = (Array.isArray(r.data?.actions) ? r.data.actions : []).map((a: any) => String(a?.data?._tool || a?.type || ""));
  const tools = [...new Set([...acted, ...logged.map((x: any) => String(x.tool))].filter(Boolean))];
  ctx.step(`chat reply: ${reply.replace(/\s+/g, " ").slice(0, 260)}`);
  ctx.step(`tools: ${tools.join(", ") || "(none)"}`);
  return { reply, tools };
}

scenario({
  id: "api-rest.bank-refresh-chat",
  title: "A bank refresh asked for in AI Chat runs the refresh, and when the bank cannot be reached it keeps every imported row and balance, moves no figure, and never claims new data",
  area: "Connected bank data",
  covers: ["bankLedger.edit.chat"],
  requires: ["action", "db", "derived"],
  chat: true,
  isolatedOnly: true,
  requiresEnv: ["INTEGRITY_FINANCE_CONNECTED"],
  run: async (ctx) => {
    const cfg = must(await ctx.api("GET", "/finance/config"), "finance config");
    if (!cfg?.configured) throw new Error("the app under test has no Stripe keys, so the chat has no bank to refresh (start it with test keys: tests/isolated/up.sh)");
    const b = await seedBank(ctx);
    const acctIds = `(${b.checking.id},${b.savings.id})`;
    const before = await imported(ctx, b);
    const txnCount0 = await ctx.db.count("financial_transactions", `financial_account_id=in.${acctIds}`);
    const l0 = await ledger(ctx, b);
    const w0 = await connectedAssets(ctx, b);

    const ask = "Refresh my connected bank data now — pull fresh balances and transactions from my bank. Yes, I confirm.";
    let t = await chat(ctx, ask);
    if (!t.tools.includes("refresh_financial_data") && /\?\s*$|confirm/i.test(t.reply)) {
      ctx.step("chat asked before refreshing; answered yes");
      const second = await chat(ctx, "Yes, refresh it now.", [{ role: "user", content: ask }, { role: "assistant", content: t.reply }]);
      t = { reply: second.reply, tools: [...t.tools, ...second.tools] };
    }
    ctx.check("action", t.tools.includes("refresh_financial_data"), "the chat ran the bank refresh (refresh_financial_data) for an explicit, confirmed request", t.tools.join(", ") || "(no tool)");
    const claimsNew = /\b(imported|pulled in|added|synced|brought in|found)\s+\d+\s+(new\s+)?(transactions?|accounts?)\b/i.test(t.reply)
      || /\b(refresh(ed)?|sync(ed)?)\b[^.]{0,40}\b(complete|completed|successful(ly)?|succeeded)\b/i.test(t.reply);
    ctx.check("action", !claimsNew, "the reply claims no successful sync and no new transactions (the bank could not be reached)", t.reply.replace(/\s+/g, " ").slice(0, 260));

    // nothing imported changed, nothing was added
    ctx.same("db", brief(await imported(ctx, b), 20000), brief(before, 20000), "both accounts (balances, status) and all five transactions are exactly as imported");
    ctx.same("db", await ctx.db.count("financial_transactions", `financial_account_id=in.${acctIds}`), txnCount0, "no transaction row was added to the seeded accounts");
    const conn = await ctx.db.row("financial_connections", b.conn.id);
    ctx.check("db", !!conn && conn.disconnected_at == null && ["active", "failed", "action_required"].includes(conn.connection_status), "the connection is kept (not disconnected, not deleted); a failed attempt may mark it failed", brief(conn && [conn.connection_status, conn.last_sync_status, conn.disconnected_at]));

    // and no figure moved
    const l1 = await ledger(ctx, b);
    ctx.same("derived", [l1.inflows, l1.outflows, l1.net, l1.income, l1.spending], [l0.inflows, l0.outflows, l0.net, l0.income, l0.spending], "the month's money in, money out, net, income and spending did not move (cents)");
    ctx.same("derived", await connectedAssets(ctx, b), w0, "connected assets did not move");
  },
});

// ── A recurring bank charge is one of the person's bills (BS9) ──────────────
// Owner, 2026-12-06: "Save as subscription" made a bill with no amount and no
// due date, and a charge could not be linked to a bill already there.
const shiftDay = (d: string, n: number) => { const t = new Date(`${d}T00:00:00Z`); t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0, 10); };

scenario({
  id: "api-rest.bank-recurring-bill",
  title: "A recurring bank charge added as a bill is complete (amount, frequency, a next date that has not passed); linked to a bill the person has, it leaves that bill's figures alone and its charge is recorded as the bill's payment, never a second expense",
  area: "Connected bank data",
  covers: ["bankLedger.link.api"],
  requires: ["action", "db", "derived"],
  isolatedOnly: true,
  run: async (ctx) => {
    const b = await seedBank(ctx);
    const t = ctx.tag, R = ctx.int(2100, 6900);
    const last = shiftDay(ctx.today, -5);
    const merchant = `${t} Fitness`;
    await dbWrite("POST", "financial_transactions", [95, 65, 35, 5].map((ago, i) => ({
      user_id: b.conn.user_id, financial_account_id: b.checking.id, stripe_transaction_id: `${t}-gym${i}`,
      transaction_date: shiftDay(ctx.today, -ago), amount: -R, status: "posted", category: null,
      description: merchant, merchant_name: merchant, is_income: false, is_expense: true,
    })));
    // No bank is asked in this scenario: the connection reads as just attempted.
    await dbWrite("PATCH", `financial_connections?id=eq.${b.conn.id}&${mine}`, { last_attempted_sync_at: new Date().toISOString() });
    const post = (body: Record<string, unknown>) => ctx.api("POST", "/finance/recurring-links", body);
    const groups = must(await ctx.api("GET", "/finance/recurring"), "recurring charges").recurring as any[];
    const g = groups.find((x) => String(x.merchantName) === merchant);
    if (!g) throw new Error(`the seeded monthly charge was not detected: ${brief(groups)}`);
    ctx.cleanup(async () => { await post({ key: g.key, action: "reopen" }); });
    const billsNamed = async () => (must(await ctx.api("GET", "/obligations"), "bills") as any[]).filter((o) => String(o.name).includes(t));

    // 1. add: a complete bill
    const made = await post({ key: g.key, action: "create" });
    ctx.check("action", made.status === 200 && made.data?.created === true && !!made.data?.bill?.id, "adding the charge answers with the new bill", `${made.status} ${brief(made.data)}`);
    const billId = String(made.data?.bill?.id || "");
    let mineBills = await billsNamed();
    ctx.same("action", mineBills.length, 1, "exactly one bill was made");
    ctx.same("derived", Number(mineBills[0]?.amount), R / 100, "the bill's amount is the bank's typical charge");
    ctx.same("derived", mineBills[0]?.frequency, "monthly", "the bill repeats monthly, as the charge does");
    ctx.check("derived", /^\d{4}-\d{2}-\d{2}$/.test(String(mineBills[0]?.nextDueDate)) && String(mineBills[0].nextDueDate) >= shiftDay(ctx.today, -1), "the bill's next due date exists and has not passed", String(mineBills[0]?.nextDueDate));
    const row = await ctx.db.row("profiles", billId);
    ctx.check("db", Number(row?.fields?.amount) === R / 100 && !!row?.fields?.dueDate && !!row?.fields?.frequency, "the stored bill carries amount, frequency and due date under the keys every screen reads", brief(row?.fields));
    const links1 = must(await ctx.api("GET", "/finance/recurring-links"), "links");
    ctx.same("action", links1.links?.[g.key]?.billId, billId, "the charge is linked to the bill it made");

    // 2. add again after unlinking: still one bill
    await post({ key: g.key, action: "reopen" });
    ctx.same("action", must(await ctx.api("GET", "/finance/recurring-links"), "links").links?.[g.key], undefined, "removing the link leaves the charge open");
    await post({ key: g.key, action: "create" });
    ctx.same("action", (await billsNamed()).length, 1, "adding the same charge again reuses the bill (one bill = one record)");
    await post({ key: g.key, action: "reopen" });
    must(await ctx.api("DELETE", `/profiles/${billId}`), "delete the made bill");

    // 3. link to the person's own bill, named differently from the bank's text
    const own = must(await ctx.api("POST", "/obligations", { name: `${t} Gym plan`, amount: R / 100, frequency: "monthly", nextDueDate: last, category: "subscription" }), "the person's own bill");
    const linked = await post({ key: g.key, action: "link", billId: own.id });
    ctx.check("action", linked.status === 200 && Array.isArray(linked.data?.filled) && linked.data.filled.length === 0, "linking a bill that has its figures fills nothing in", `${linked.status} ${brief(linked.data)}`);
    mineBills = await billsNamed();
    ctx.same("derived", [mineBills.length, Number(mineBills[0]?.amount)], [1, R / 100], "still one bill, with its own amount");
    const missing = await post({ key: g.key, action: "link", billId: "00000000-0000-4000-8000-000000000000" });
    ctx.same("action", missing.status, 404, "a bill that does not exist cannot be linked");
    ctx.same("action", must(await ctx.api("GET", "/finance/recurring-links"), "links").links?.[g.key]?.billId, own.id, "the refused link changed nothing");

    // 4. the bank's rows join the ledger: the linked charge IS the bill's payment
    const opened = must(await ctx.api("POST", "/finance/refresh-on-open", {}), "refresh on open");
    ctx.check("action", opened.ledgerError == null && Number(opened.ledger?.confirmedExisting) >= 1, "the ledger step ran and handed a charge to an existing record", brief(opened));
    const expenses = (must(await ctx.api("GET", "/expenses"), "expenses") as any[]).filter((e) => String(e.description || "").includes(t) || String(e.vendor || "").includes(t));
    const onDay = expenses.filter((e) => String(e.date).slice(0, 10) === last && Math.abs(Number(e.amount) - R / 100) < 0.005);
    ctx.same("derived", onDay.length, 1, "the money that left on the due day is ONE expense (the bill's payment), not a payment and an imported charge");
    const payments = await ctx.db.rows("liability_payments", `liability_profile_id=eq.${own.id}`);
    ctx.check("db", payments.length === 1 && Math.abs(Number(payments[0].amount) - R / 100) < 0.005, "the bill has one recorded payment at the bank's amount", brief(payments));
    const again = must(await ctx.api("POST", "/finance/refresh-on-open", {}), "refresh on open again");
    ctx.same("derived", [Number(again.ledger?.expensesAdded), Number(again.ledger?.incomesAdded)], [0, 0], "opening the app again adds nothing");
    ctx.same("db", (await ctx.db.rows("liability_payments", `liability_profile_id=eq.${own.id}`)).length, 1, "and records no second payment");
  },
});
