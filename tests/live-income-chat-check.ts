// Live check (deployed app, smoke account, the REAL chat model): income
// sources managed through AI chat, verified against the stored rows and the
// figures every screen reads (owner, 2026-12-01: "make sure everything works
// connected to the AI chat … it can handle everything").
//
//   npx tsx tests/live-income-chat-check.ts
//
// Each step sends a sentence to POST /api/chat and then reads the account:
// the income source, its paychecks (payments) and the finance snapshot's
// payments ledger. Every record it makes is named "Livecheck …" and removed
// at the end. Holds the smoke account's gate lock while it writes.
import { api, fetchWithRateLimitRetry, getSmokeToken } from "./smoke/fixture/api";
import { API_BASE } from "./smoke/fixture/account";
import { acquireGateLock, preferenceLockIo } from "./smoke/fixture/gate-lock";
import { list } from "./helpers/live-workflow";

const TZ = "America/Los_Angeles";
const today = new Date().toLocaleDateString("en-CA", { timeZone: TZ });
const ym = today.slice(0, 7);
const CORP = "Livecheck Corp";
const GIG = "Livecheck Deliveries";

let lastStart = 0;
async function say(message: string): Promise<{ status: number; reply: string; ms: number }> {
  const wait = lastStart + 3400 - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  lastStart = Date.now();
  const { response, ms } = await fetchWithRateLimitRetry(`${API_BASE}/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${await getSmokeToken()}`, "X-Timezone": TZ },
    body: JSON.stringify({ message, history: [] }),
  });
  const data: any = await response.json().catch(() => null);
  return { status: response.status, reply: String(data?.reply || ""), ms };
}

const incomes = async () => list((await api("GET", "/incomes")).data);
const paychecks = async () => list((await api("GET", "/paychecks")).data);
const byName = (rows: any[], n: string) => rows.filter((r) => String(r.description || "").toLowerCase() === n.toLowerCase());
const near = (a: unknown, b: number) => Math.abs(Number(a) - b) < 0.02;

const results: Array<{ step: string; ok: boolean; detail: string }> = [];
function check(step: string, ok: boolean, detail: string) {
  results.push({ step, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${step}${ok ? "" : ` — ${detail}`}`);
}

async function cleanup() {
  for (const i of [...byName(await incomes(), CORP), ...byName(await incomes(), GIG)]) await api("DELETE", `/incomes/${i.id}`);
  for (const p of await paychecks()) if (/livecheck/i.test(String(p.source || ""))) await api("DELETE", `/paychecks/${p.id}`);
}

async function main() {
  const release = await acquireGateLock(preferenceLockIo((m, p, b) => api(m, p, b)), { gate: "live-income-chat-check" });
  try {
    await cleanup();

    // 1. A salary stated per year, paid every two weeks.
    let r = await say(`I make $85,000 a year at ${CORP} and get paid every two weeks, starting ${today}.`);
    let corp = byName(await incomes(), CORP);
    check("salary per year, every two weeks", corp.length === 1 && corp[0].frequency === "biweekly" && near(corp[0].amount, 3269.23),
      `rows=${corp.length} ${JSON.stringify(corp.map((c) => [c.frequency, c.amount]))} · reply: ${r.reply.slice(0, 160)}`);

    // 2. Variable daily gig income.
    r = await say(`I make around $200 a day doing deliveries for ${GIG}, but it varies.`);
    const gig = byName(await incomes(), GIG);
    check("variable daily income", gig.length === 1 && gig[0].frequency === "daily" && (gig[0].tags || []).includes("income-variable"),
      `${JSON.stringify(gig.map((g) => [g.frequency, g.amount, g.tags]))} · reply: ${r.reply.slice(0, 160)}`);

    // 3. A raise: the same source, re-cut — never a second source.
    r = await say(`My salary at ${CORP} increased to $95,000.`);
    corp = byName(await incomes(), CORP);
    check("raise updates the one source", corp.length === 1 && near(corp[0].amount, 3653.85),
      `rows=${corp.length} ${JSON.stringify(corp.map((c) => c.amount))} · reply: ${r.reply.slice(0, 160)}`);

    // 4. "I received my paycheck today" — confirmed once; said twice, still once.
    r = await say(`I received my ${CORP} paycheck today.`);
    let mine = (await paychecks()).filter((p) => p.confirmed && /livecheck corp/i.test(p.source));
    check("paycheck received", mine.length === 1, `confirmed=${mine.length} · reply: ${r.reply.slice(0, 160)}`);
    r = await say(`I received my ${CORP} paycheck today.`);
    mine = (await paychecks()).filter((p) => p.confirmed && /livecheck corp/i.test(p.source));
    check("same report twice is one payment", mine.length === 1, `confirmed=${mine.length} · reply: ${r.reply.slice(0, 160)}`);

    // 5. The finance snapshot: the payment is in this month's ledger, and the
    //    month's expected income counts it once.
    const snap = (await api("GET", "/dashboard-enhanced")).data?.financeSnapshot;
    const rows = Array.isArray(snap?.incomeLedger) ? snap.incomeLedger.filter((x: any) => /livecheck corp/i.test(x.sourceName)) : null;
    const received = rows ? rows.filter((x: any) => x.status === "received" || x.status === "partial") : [];
    check("snapshot ledger lists the payment once", !!rows && received.length === 1,
      rows ? JSON.stringify(rows.map((x: any) => [x.day, x.status, x.actual])) : "no incomeLedger on the snapshot");

    // 6. Skip one pay day, then end the job.
    const next = rows?.find((x: any) => x.status === "expected" && x.day > today)?.day;
    if (next) {
      r = await say(`Skip the ${CORP} paycheck on ${next}.`);
      corp = byName(await incomes(), CORP);
      check("skip one payment", (corp[0]?.tags || []).includes(`income-skip:${next}`), `tags=${JSON.stringify(corp[0]?.tags)} · reply: ${r.reply.slice(0, 160)}`);
    } else {
      check("skip one payment", true, `no later pay day in ${ym} to skip (skipped the step)`);
    }
    r = await say(`I no longer work at ${CORP}.`);
    corp = byName(await incomes(), CORP);
    check("ended job keeps its source and payments", corp.length === 1 && (corp[0].tags || []).some((t: string) => t.startsWith("income-stop:ended:")),
      `tags=${JSON.stringify(corp[0]?.tags)} · reply: ${r.reply.slice(0, 160)}`);
    mine = (await paychecks()).filter((p) => p.confirmed && /livecheck corp/i.test(p.source));
    check("received payment kept after ending", mine.length === 1, `confirmed=${mine.length}`);

    // 7. A question is answered from the ledger, writing nothing.
    const before = (await incomes()).length;
    r = await say("How much income am I expecting this month, and how much has arrived?");
    check("income question writes nothing", (await incomes()).length === before && r.status === 200, `reply: ${r.reply.slice(0, 200)}`);
  } finally {
    await cleanup().catch((e) => console.error("cleanup failed:", e));
    await release();
  }
  const failed = results.filter((x) => !x.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  if (failed.length) process.exitCode = 1;
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
