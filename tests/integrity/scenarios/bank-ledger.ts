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
import { seedBank, ledger, usd, type Bank } from "./api-rest";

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
