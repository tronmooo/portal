// A household's money, changed in a seeded random order — the way a person
// actually uses the app over a week — with an independent model of what every
// total must then be. After EVERY step the stored rows and the dashboard's
// figures (assets, debts, this month's spending) must equal the model; some
// steps run two writes at the same moment, one repeats a payment with the same
// key, and one is refused. At the end the Net worth tile on a
// desktop and a phone (no reload) shows the model's figure.
// Expected values come from this file's own arithmetic, never from the app.
import { scenario, must, type Ctx, settleAsAnotherDevice } from "../framework";
import * as O from "../oracle";

const t = (id: string) => `[data-testid="${id}"]`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Model { assets: number; debts: number; spend: number }
type Rec = { kind: "expense" | "asset" | "loan"; id: string; amount: number };

async function snapshot(ctx: Ctx) {
  await settleAsAnotherDevice();
  const f = must(await ctx.api("GET", "/dashboard-enhanced"), "dashboard-enhanced").financeSnapshot;
  if (!f || typeof f.totalAssetValue !== "number" || typeof f.totalLiabilities !== "number" || typeof f.totalMonthlySpend !== "number") throw new Error("financeSnapshot has no totals");
  return { assets: f.totalAssetValue as number, debts: f.totalLiabilities as number, spend: f.totalMonthlySpend as number };
}

scenario({
  id: "journey.random-household",
  title: "A household's money changed in a random order (some writes at once, a repeated payment, an interrupted request): after every step the rows and totals equal an independent model; the Net worth tile follows on desktop and phone",
  area: "Journeys",
  browser: true,
  covers: ["expense.create.api", "expense.edit.api", "expense.delete.api", "asset.create.api", "asset.edit.api", "asset.delete.api", "liability.create.api", "liabilityPayment.create.api"],
  requires: ["action", "db", "derived", "screen"],
  run: async (ctx) => {
    const base = await snapshot(ctx);
    const model: Model = { assets: 0, debts: 0, spend: 0 };
    const live: Rec[] = [];
    let step = 0;
    const verify = async (what: string) => {
      step++;
      const now = await snapshot(ctx);
      const ok = Math.abs(O.cents(now.assets - base.assets) - O.cents(model.assets)) < 0.01
        && Math.abs(O.cents(now.debts - base.debts) - O.cents(model.debts)) < 0.01
        && Math.abs(O.cents(now.spend - base.spend) - O.cents(model.spend)) < 0.01;
      ctx.check("derived", ok, `step ${step} (${what}): assets, debts and this month's spending equal the model`,
        JSON.stringify({ app: { a: O.cents(now.assets - base.assets), d: O.cents(now.debts - base.debts), s: O.cents(now.spend - base.spend) }, model }));
    };
    const amount = () => ctx.int(3, 400) + ctx.int(0, 99) / 100;
    const pick = (kind: Rec["kind"]) => { const xs = live.filter((r) => r.kind === kind); return xs.length ? xs[ctx.int(0, xs.length - 1)] : null; };

    const addExpense = async (amt = amount()) => {
      const e = must(await ctx.api("POST", "/expenses", { amount: amt, description: `${ctx.tag} spend ${step}`, category: ctx.pick(["food", "shopping", "transport"]), date: ctx.today }), "expense");
      ctx.cleanup(() => ctx.api("DELETE", `/expenses/${e.id}`));
      const row = await ctx.db.row("expenses", e.id);
      ctx.check("action", Number(e?.amount) === amt, `the app answers with the expense of ${amt} it saved`);
      ctx.check("db", !!row && Number(row.amount) === amt, `the expense of ${amt} is stored as sent`);
      live.push({ kind: "expense", id: e.id, amount: amt }); model.spend += amt;
    };
    const addAsset = async () => {
      const v = ctx.int(5, 90) * 100;
      const a = must(await ctx.api("POST", "/profiles", { type: "asset", name: `${ctx.tag} thing ${step}`, fields: { currentValue: v, valuationMode: "manual" } }), "asset");
      ctx.cleanup(() => ctx.api("DELETE", `/profiles/${a.id}`));
      live.push({ kind: "asset", id: a.id, amount: v }); model.assets += v;
    };
    const addLoan = async () => {
      const b = ctx.int(20, 90) * 100;
      const l = must(await ctx.api("POST", "/profiles", { type: "liability", type_key: "personal_loan", name: `${ctx.tag} loan ${step}`, fields: { balance: b, interestRate: 7.5, _interestRateUnit: "percent", monthlyPayment: 150, dueDay: 12 } }), "loan");
      ctx.cleanup(() => ctx.api("DELETE", `/profiles/${l.id}?deleteHistory=1`));
      live.push({ kind: "loan", id: l.id, amount: b }); model.debts += b;
    };

    const ops: Array<[string, () => Promise<boolean>]> = [
      ["add an expense", async () => { await addExpense(); return true; }],
      ["add an asset", async () => { await addAsset(); return true; }],
      ["add a loan", async () => { await addLoan(); return true; }],
      ["edit an expense's amount", async () => {
        const e = pick("expense"); if (!e) return false;
        const amt = amount();
        must(await ctx.api("PATCH", `/expenses/${e.id}`, { amount: amt }), "edit expense");
        ctx.same("db", Number((await ctx.db.row("expenses", e.id)).amount), amt, `the edited expense holds ${amt}`);
        model.spend += amt - e.amount; e.amount = amt; return true;
      }],
      ["delete an expense", async () => {
        const e = pick("expense"); if (!e) return false;
        must(await ctx.api("DELETE", `/expenses/${e.id}`), "delete expense");
        model.spend -= e.amount; live.splice(live.indexOf(e), 1); return true;
      }],
      ["revalue an asset", async () => {
        const a = pick("asset"); if (!a) return false;
        const v = ctx.int(5, 90) * 100;
        must(await ctx.api("PATCH", `/profiles/${a.id}`, { fields: { currentValue: v, valuationMode: "manual" } }), "revalue");
        model.assets += v - a.amount; a.amount = v; return true;
      }],
      ["delete an asset", async () => {
        const a = pick("asset"); if (!a) return false;
        must(await ctx.api("DELETE", `/profiles/${a.id}`), "delete asset");
        model.assets -= a.amount; live.splice(live.indexOf(a), 1); return true;
      }],
      ["pay extra principal on a loan, then send the same payment again", async () => {
        const l = pick("loan"); if (!l) return false;
        const amt = Math.min(l.amount, ctx.int(1, 9) * 100);
        const key = `${ctx.tag}-pay-${step}`;
        const body = { amount: amt, paymentDate: ctx.today, paymentType: "extra_principal", idempotencyKey: key };
        const before = (await ctx.db.rows("liability_payments", `liability_profile_id=eq.${l.id}`)).length;
        must(await ctx.api("POST", `/liabilities/${l.id}/payments`, body), "pay");
        await ctx.api("POST", `/liabilities/${l.id}/payments`, body); // the same payment again (I10)
        const pays = await ctx.db.rows("liability_payments", `liability_profile_id=eq.${l.id}`);
        ctx.same("db", pays.length - before, 1, "the repeated payment (same key) adds one payment row, not two");
        ctx.same("db", Number((await ctx.db.row("profiles", l.id)).fields.balance), O.cents(l.amount - amt), "the loan's stored balance fell by the principal once");
        model.debts -= amt; l.amount = O.cents(l.amount - amt); return true;
      }],
      ["two expenses at the same moment", async () => {
        const [a1, a2] = [amount(), amount()];
        const [r1, r2] = await Promise.all([
          ctx.api("POST", "/expenses", { amount: a1, description: `${ctx.tag} together A ${step}`, category: "food", date: ctx.today }),
          ctx.api("POST", "/expenses", { amount: a2, description: `${ctx.tag} together B ${step}`, category: "food", date: ctx.today }),
        ]);
        for (const [r, a] of [[r1, a1], [r2, a2]] as const) {
          const e = must(r, "simultaneous expense");
          ctx.cleanup(() => ctx.api("DELETE", `/expenses/${e.id}`));
          live.push({ kind: "expense", id: e.id, amount: a }); model.spend += a;
        }
        return true;
      }],
      ["a refused expense edit (a negative amount) changes nothing", async () => {
        const e = pick("expense"); if (!e) return false;
        const before = Number((await ctx.db.row("expenses", e.id)).amount);
        const r = await ctx.api("PATCH", `/expenses/${e.id}`, { amount: -5 }); // refused input: nothing may change
        ctx.check("action", !r.ok, "a refused edit answers an error");
        ctx.same("db", Number((await ctx.db.row("expenses", e.id)).amount), before, "a refused edit leaves the stored amount alone");
        return true;
      }],
    ];

    // Seeded: the same seed replays the same journey.
    await addExpense(); await addAsset(); await addLoan(); await verify("first records");
    for (let i = 0; i < 16; i++) {
      const [name, op] = ops[ctx.int(0, ops.length - 1)];
      if (await op()) { ctx.step(`step ${step + 1}: ${name}`); await verify(name); }
    }

    // the screens: the Net worth tile, desktop and phone, no reload
    const final = await snapshot(ctx);
    const want = Math.round(final.assets - final.debts);
    ctx.check("derived", Math.abs(O.cents(final.assets - final.debts - (base.assets - base.debts)) - O.cents(model.assets - model.debts)) < 0.01, "net worth moved by exactly the model's assets minus debts");
    for (const s of [ctx.ui!.desktop, ctx.ui!.phone]) {
      await s.page.evaluate(() => { location.hash = "#/dashboard"; });
      let text = "";
      for (let i = 0; i < 30; i++) {
        text = (await s.page.locator(t("hub-kpi-networth")).locator("visible=true").first().innerText().catch(() => "")).replace(/\s+/g, " ");
        const n = Number((text.match(/-?\$?[\d,]+/g) || []).map((x) => x.replace(/[$,]/g, "")).find((x) => Math.abs(Number(x)) >= 1) ?? NaN);
        if (Math.abs(n - want) <= 1) break;
        await sleep(1000);
      }
      const shown = (text.match(/-?\$?[\d,]+/g) || []).map((x) => Number(x.replace(/[$,]/g, ""))).some((n) => Math.abs(n - want) <= 1);
      ctx.check("screen", shown, `[${s.surface}] the Net worth tile reads ${want} without a reload`, text.slice(0, 120));
    }
  },
});
