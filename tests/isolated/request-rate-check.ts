// LOAD CHECK (isolated stack only): one account cannot flood the server.
//
// Production incident 2026-11-29: an account's open tabs re-read their lists
// in a loop (~135 reads a second) until the database stopped answering for
// everyone. This drives the REAL app in two browser tabs signed in as the same
// account and counts every /api request each tab sends:
//   1. idle, with the dashboard open;
//   2. while another device writes (the sync path that looped);
//   3. while the database's REST layer is DOWN (retries, version checks and the
//      read breaker), and
//   4. after it is back: the tab recovers on its own and shows the other
//      device's write without a reload.
// Run: tests/isolated/up.sh && tests/isolated/serve.sh, then
//   set -a; . tests/isolated/.run/app.env; set +a; npx tsx tests/isolated/request-rate-check.ts
import { execSync } from "node:child_process";
import { chromium, openSignedIn, t } from "../helpers/live-browser";
import { api } from "../smoke/fixture/api";

if (!/127\.0\.0\.1|localhost/.test(process.env.SMOKE_API_BASE || "")) {
  console.error("isolated stack only: SMOKE_API_BASE must point at this machine");
  process.exit(2);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const check = (ok: boolean, what: string) => { console.log(`${ok ? "ok  " : "FAIL"} ${what}`); if (!ok) failed++; };

async function main() {
  const browser = await chromium.launch();
  const a = await openSignedIn(browser, "desktop");
  const b = await openSignedIn(browser, "phone");
  const counts = new Map<any, number>();
  for (const tab of [a, b]) {
    counts.set(tab, 0);
    tab.page.on("request", (r: any) => { if (new URL(r.url()).pathname.startsWith("/api/")) counts.set(tab, (counts.get(tab) || 0) + 1); });
  }
  const window = async (label: string, ms: number, maxPerTab: number) => {
    for (const tab of [a, b]) counts.set(tab, 0);
    await sleep(ms);
    for (const [i, tab] of [a, b].entries()) {
      const n = counts.get(tab) || 0;
      check(n <= maxPerTab, `${label}: tab ${i + 1} sent ${n} requests in ${ms / 1000}s (limit ${maxPerTab})`);
    }
  };

  await a.open("/dashboard"); await b.open("/dashboard");
  await sleep(8000);
  await window("idle", 60_000, 30);

  // Another device writes ten tasks, one every 3 s.
  const tag = `rate-${Date.now()}`;
  const ids: string[] = [];
  const writes = (async () => {
    for (let i = 0; i < 10; i++) {
      const r = await api("POST", "/tasks", { title: `${tag} ${i}` });
      if ((r.data as any)?.id) ids.push((r.data as any).id);
      await sleep(3000);
    }
  })();
  await window("another device writing", 40_000, 120);
  await writes;

  // THE INCIDENT'S TRIGGER: data reads still answer but the version lookup
  // fails, on an account whose counters are past MAX_VERSION_LOOKAHEAD (the
  // smoke account's were ~10,000). Raise this account's counters (both tabs
  // learn them), then refuse reads of user_data_versions only.
  const sql = (q: string) => execSync(`docker exec isolated-db-1 psql -U supabase_admin -d postgres -tAc "${q}"`, { encoding: "utf8" }).trim();
  const me = (await api("GET", "/auth/me")).data as any;
  const uid = me?.id || me?.user?.id;
  // (only up to 9000 + what it has: re-running never piles the counters up)
  sql(`update user_data_versions set version = greatest(version, 20000), domains = (select jsonb_object_agg(k, greatest((v::text)::bigint, 9000)) from jsonb_each(domains) as e(k, v)) where user_id = '${uid}'`);
  await api("POST", "/tasks", { title: `${tag} bump` }).then((r) => { if ((r.data as any)?.id) ids.push((r.data as any).id); });
  for (const tab of [a, b]) await tab.open("/tasks");
  await sleep(10_000);
  // The server reads versions with the service key (RLS does not apply), so
  // the lookup is made to fail by hiding the column it selects.
  sql("alter table public.user_data_versions rename column domains to domains_rate_check");
  try { await window("version lookup failing", 45_000, 60); }
  finally { sql("alter table public.user_data_versions rename column domains_rate_check to domains"); }
  await sleep(3000);

  // The database's REST layer goes down for 45 s.
  execSync("docker stop isolated-rest-1", { stdio: "ignore" });
  try { await window("database down", 45_000, 60); }
  finally { execSync("docker start isolated-rest-1", { stdio: "ignore" }); }
  await sleep(5000);

  // Back up: one more write elsewhere, and both tabs show it with no reload.
  const last = await api("POST", "/tasks", { title: `${tag} after` });
  if ((last.data as any)?.id) ids.push((last.data as any).id);
  for (const [i, tab] of [a, b].entries()) {
    await tab.open("/tasks");
    const seen = await tab.page.getByText(`${tag} after`).first().waitFor({ timeout: 90_000 }).then(() => true, () => false);
    check(seen, `recovered: tab ${i + 1} shows the write made after the outage`);
  }
  await window("after recovery", 30_000, 30);

  for (const id of ids) await api("DELETE", `/tasks/${id}`).catch(() => undefined);
  await browser.close();
  console.log(failed ? `${failed} FAILED` : "all passed");
  process.exit(failed ? 1 : 0);
}
void t;
main().catch((e) => { console.error(e); try { execSync("docker start isolated-rest-1", { stdio: "ignore" }); } catch {} process.exit(1); });
