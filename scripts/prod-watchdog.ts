// Production watchdog for a release (light: three requests every 15 s as the
// smoke account). Prints ALERT on three consecutive bad rounds — any 5xx, a
// timeout, or an answer slower than 8 s — and a summary line every 5 minutes.
// Whoever runs it rolls back on ALERT (docs/ROLLBACK.md).
//   npx tsx scripts/prod-watchdog.ts [minutes]
import { getSmokeToken } from "../tests/smoke/fixture/api";

const BASE = "https://portol.me/api";
const minutes = Number(process.argv[2] || 30);
const end = Date.now() + minutes * 60_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function probe(path: string, token?: string): Promise<{ ok: boolean; ms: number; status: number }> {
  const t0 = Date.now();
  try {
    const r = await fetch(`${BASE}${path}`, { headers: token ? { Authorization: `Bearer ${token}` } : {}, signal: AbortSignal.timeout(15_000) });
    await r.text();
    const ms = Date.now() - t0;
    return { ok: r.status < 500 && ms < 8_000, ms, status: r.status };
  } catch { return { ok: false, ms: Date.now() - t0, status: 0 }; }
}

(async () => {
  let token = await getSmokeToken();
  let bad = 0, rounds = 0, failures = 0, slowest = 0, lastSummary = Date.now();
  let sha = "";
  while (Date.now() < end) {
    const v = await fetch(`${BASE}/version`).then((r) => r.json()).catch(() => null);
    if (v?.sha && v.sha !== sha) { sha = v.sha; console.log(`serving ${String(sha).slice(0, 8)}`); }
    const rs = await Promise.all([probe("/version"), probe("/data-version", token), probe("/tasks", token)]);
    if (rs.some((r) => r.status === 401)) token = await getSmokeToken(true).catch(() => token);
    rounds++;
    slowest = Math.max(slowest, ...rs.map((r) => r.ms));
    const roundBad = rs.some((r) => !r.ok);
    if (roundBad) { bad++; failures++; } else bad = 0;
    if (bad >= 3) { console.log(`ALERT ${new Date().toISOString()} three bad rounds: ${rs.map((r) => `${r.status}/${r.ms}ms`).join(" ")}`); bad = 0; }
    if (Date.now() - lastSummary > 300_000) {
      console.log(`ok-summary ${new Date().toISOString()} rounds=${rounds} badRounds=${failures} slowest=${slowest}ms`);
      lastSummary = Date.now(); rounds = 0; failures = 0; slowest = 0;
    }
    await sleep(15_000);
  }
  console.log("watchdog done");
})();
