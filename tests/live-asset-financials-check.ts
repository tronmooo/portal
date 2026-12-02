// Live check (deployed app, smoke account): an asset's financial profile
// (IS11). Makes two vehicles, one income linked to both with a stated split,
// a confirmed payment and an expense, then reads GET /api/assets/financials
// and asks chat "Which assets are costing me more than they're making?".
// Everything it makes is removed. Holds the smoke account's gate lock.
//
//   npx tsx tests/live-asset-financials-check.ts
import { api, fetchWithRateLimitRetry, getSmokeToken } from "./smoke/fixture/api";
import { API_BASE } from "./smoke/fixture/account";
import { acquireGateLock, preferenceLockIo } from "./smoke/fixture/gate-lock";
import { list } from "./helpers/live-workflow";

const TZ = "America/Los_Angeles";
const today = new Date().toLocaleDateString("en-CA", { timeZone: TZ });
const CAR = "Livecheck Fin Car";
const BOAT = "Livecheck Fin Boat";
const INC = "Livecheck Fin Deliveries";
const results: Array<{ step: string; ok: boolean; detail: string }> = [];
const check = (step: string, ok: boolean, detail = "") => { results.push({ step, ok, detail }); console.log(`${ok ? "PASS" : "FAIL"}  ${step}${ok ? "" : ` — ${detail}`}`); };

async function cleanup() {
  for (const i of list((await api("GET", "/incomes")).data)) if (i.description === INC) await api("DELETE", `/incomes/${i.id}`);
  for (const p of list((await api("GET", "/paychecks")).data)) if (p.source === INC) await api("DELETE", `/paychecks/${p.id}`);
  for (const e of list((await api("GET", "/expenses")).data)) if (/^Livecheck Fin/.test(String(e.description || ""))) await api("DELETE", `/expenses/${e.id}`);
  for (const p of list((await api("GET", "/profiles")).data)) if (p.name === CAR || p.name === BOAT) await api("DELETE", `/profiles/${p.id}`);
}

async function main() {
  const release = await acquireGateLock(preferenceLockIo((m, p, b) => api(m, p, b)), { gate: "live-asset-financials-check" });
  try {
    await cleanup();
    const car = (await api("POST", "/profiles", { type: "vehicle", name: CAR, fields: { purchasePrice: 24000, currentValue: 18000 } })).data;
    const boat = (await api("POST", "/profiles", { type: "vehicle", name: BOAT, fields: { purchasePrice: 15000, currentValue: 12000 } })).data;
    const inc = (await api("POST", "/incomes", { description: INC, amount: 1000, frequency: "monthly", category: "freelance", date: today, tags: [] })).data;
    let r = await api("POST", `/incomes/${inc.id}/links`, { linkIds: [car.id, boat.id], shares: { [car.id]: 75 } });
    check("links with a stated share", r.status === 200 && (r.data.tags || []).includes(`income-share:${car.id}:75`), JSON.stringify(r.data?.tags || r.data));
    r = await api("POST", `/incomes/${inc.id}/payments/${today}`, { action: "received" });
    check("a payment is received", r.status === 200, JSON.stringify(r.data));
    await api("POST", "/expenses", { amount: 400, category: "transportation", description: "Livecheck Fin boat slip", date: today, linkedProfiles: [boat.id] });
    await api("POST", "/expenses", { amount: 100, category: "transportation", description: "Livecheck Fin gas", date: today, linkedProfiles: [car.id] });

    const c = (await api("GET", `/assets/financials?id=${car.id}`)).data;
    const b = (await api("GET", `/assets/financials?id=${boat.id}`)).data;
    check("car: 75% of $1,000 in, $100 out", c?.own?.revenueYear === 750 && c?.own?.costsYear === 100 && c?.own?.netYear === 650, JSON.stringify(c?.own && [c.own.revenueYear, c.own.costsYear, c.own.netYear]));
    check("boat: 25% in, $400 out — costing", b?.own?.revenueYear === 250 && b?.verdict === "costing", JSON.stringify(b?.own && [b.own.revenueYear, b.own.costsYear, b.verdict]));
    check("car: value change and cost of ownership", c?.valueChange === -6000 && c?.totalCostOfOwnership === 6100, JSON.stringify([c?.valueChange, c?.totalCostOfOwnership]));

    const { response } = await fetchWithRateLimitRetry(`${API_BASE}/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${await getSmokeToken()}`, "X-Timezone": TZ },
      body: JSON.stringify({ message: "Which of my assets are costing me more than they're making?", history: [] }),
    });
    const reply = String(((await response.json().catch(() => null)) as any)?.reply || "");
    check("chat names the asset that costs more than it makes", response.status === 200 && reply.includes(BOAT), reply.slice(0, 300));
  } finally {
    await cleanup().catch((e) => console.error("cleanup failed:", e));
    await release();
  }
  const failed = results.filter((x) => !x.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  if (failed.length) process.exitCode = 1;
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
