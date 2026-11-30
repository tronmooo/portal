// Lightweight production monitor for portol.me (run every 15 minutes by
// .github/workflows/monitor.yml; see docs/autonomy/README.md).
//
// Read-only and small on purpose: about six requests a run, one sign-in as the
// dedicated smoke account, no writes, no direct SQL. The schema probe (which
// touches the database the most) runs once an hour. Prints one JSON report
// and exits 1 when a check FAILED (slow answers are reported, not failed).
//
// Run: node scripts/monitor/probe.ts   (Node 23.6+ strips the types; on 22 add
// --experimental-strip-types)
import { SMOKE_EMAIL, SMOKE_PASSWORD, SB_URL, SB_ANON } from "../../tests/smoke/fixture/account.ts";

const SITE = (process.env.SITE || "https://portol.me").replace(/\/$/, "");
const SLOW_MS = Number(process.env.SLOW_MS || 4000);
const TIMEOUT_MS = 20_000;
const WITH_SCHEMA = process.env.WITH_SCHEMA === "1" || new Date().getUTCMinutes() < 15;

type Check = { name: string; ok: boolean; slow?: boolean; status?: number; ms?: number; detail?: string };
const checks: Check[] = [];

async function timed(url: string, init: RequestInit = {}) {
  const t = Date.now();
  const r = await fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS), redirect: "manual" });
  const body = await r.text();
  return { r, body, ms: Date.now() - t };
}

async function check(name: string, fn: () => Promise<Omit<Check, "name">>) {
  try { const c = await fn(); checks.push({ name, ...c, slow: (c.ms ?? 0) > SLOW_MS }); }
  catch (e: any) { checks.push({ name, ok: false, detail: String(e?.message || e).slice(0, 200) }); }
}

const json = (s: string) => { try { return JSON.parse(s); } catch { return undefined; } };

await check("home page", async () => {
  const { r, body, ms } = await timed(`${SITE}/`);
  return { ok: r.status === 200 && /<div id="root"/.test(body), status: r.status, ms, detail: r.status === 200 ? undefined : `answered ${r.status}${r.headers.get("location") ? " → " + r.headers.get("location") : ""}` };
});

let servedSha = "";
await check("version", async () => {
  const { r, body, ms } = await timed(`${SITE}/api/version`);
  servedSha = json(body)?.sha || "";
  return { ok: r.status === 200 && /^[0-9a-f]{7,40}$/.test(servedSha), status: r.status, ms, detail: servedSha.slice(0, 7) || "no sha" };
});

await check("signed-out API refuses", async () => {
  const { r, ms } = await timed(`${SITE}/api/profiles/lite`);
  return { ok: r.status === 401, status: r.status, ms, detail: r.status === 401 ? undefined : `expected 401, got ${r.status}` };
});

let token = "";
await check("smoke sign-in", async () => {
  const { r, body, ms } = await timed(`${SB_URL}/auth/v1/token?grant_type=password`, {
    method: "POST", headers: { apikey: SB_ANON, "content-type": "application/json" },
    body: JSON.stringify({ email: SMOKE_EMAIL, password: SMOKE_PASSWORD }),
  });
  token = json(body)?.access_token || "";
  return { ok: r.status === 200 && !!token, status: r.status, ms };
});

const authed = (path: string) => timed(`${SITE}${path}`, { headers: { authorization: `Bearer ${token}` } });

if (token) {
  await check("profiles list", async () => {
    const { r, body, ms } = await authed("/api/profiles/lite");
    const d = json(body);
    return { ok: r.status === 200 && Array.isArray(d?.profiles ?? d), status: r.status, ms };
  });
  await check("dashboard bootstrap", async () => {
    const { r, body, ms } = await authed("/api/dashboard-bootstrap");
    return { ok: r.status === 200 && json(body) !== undefined, status: r.status, ms };
  });
  if (WITH_SCHEMA) {
    await check("schema matches the code", async () => {
      const { r, body, ms } = await authed("/api/diagnostics/schema");
      const d = json(body);
      return { ok: r.status === 200 && d?.ok === true, status: r.status, ms, detail: d?.missing?.length ? `missing: ${d.missing.slice(0, 8).join(", ")}` : undefined };
    });
  }
}

const failed = checks.filter((c) => !c.ok);
const slow = checks.filter((c) => c.ok && c.slow);
const report = { at: new Date().toISOString(), site: SITE, servedSha, ok: failed.length === 0, failed: failed.map((c) => c.name), slow: slow.map((c) => c.name), checks };
console.log(JSON.stringify(report, null, 2));
if (process.env.GITHUB_OUTPUT) {
  const { appendFileSync } = await import("node:fs");
  const lines = failed.concat(slow).map((c) => `- ${c.ok ? "slow" : "FAILED"}: ${c.name}${c.status ? ` (HTTP ${c.status})` : ""}${c.ms ? `, ${c.ms} ms` : ""}${c.detail ? ` — ${c.detail}` : ""}`);
  appendFileSync(process.env.GITHUB_OUTPUT, `summary<<EOF\n${lines.join("\n") || "- all checks passed"}\nEOF\n`);
}
process.exit(failed.length ? 1 : 0);
