// Live check (production, smoke account, the REAL chat model): whose record an
// AI command writes is decided by the words, never by the dashboard that is
// open (CLAUDE.md Rule 14, shared/profile-attribution.ts; owner, 2026-12-01:
// "Log Yoga" with Jane's dashboard open was saved for Jane).
//
// Creates one person profile (a unique name), sends the chat requests WITH that
// person selected (X-Active-Profile-Ids — as the app does), reads back every
// tracker entry the turns wrote and who owns it, and deletes what it made.
// Takes the gate lock.
//   npx tsx tests/live-profile-attribution-check.ts
import { api, getSmokeToken, fetchWithRateLimitRetry } from "./smoke/fixture/api";
import { API_BASE, UI_BASE } from "./smoke/fixture/account";
import { acquireGateLock, preferenceLockIo } from "./smoke/fixture/gate-lock";

let failed = false;
const check = (ok: boolean, what: string) => { console.log(`${ok ? "PASS" : "FAIL"}  ${what}`); if (!ok) failed = true; };

async function call(method: string, path: string, body?: any, activeIds: string[] = []): Promise<any> {
  const { response } = await fetchWithRateLimitRetry(`${API_BASE}${path}`, {
    method,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${await getSmokeToken()}`,
      ...(activeIds.length ? { "X-Active-Profile-Ids": activeIds.join(",") } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  let data: any = text;
  try { data = JSON.parse(text); } catch { /* text */ }
  if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${text.slice(0, 200)}`);
  return data;
}

type Entry = { id: string; trackerId: string; tracker: string; item: string; owner: string; at: number };

/** Every tracker entry written since `since`, with the profile it belongs to. */
async function entriesSince(since: number, names: Map<string, string>, selfId: string): Promise<Entry[]> {
  const trackers: any[] = await call("GET", "/trackers");
  const out: Entry[] = [];
  for (const t of trackers) {
    for (const e of t.entries || []) {
      const at = Date.parse(e.createdAt || e.timestamp || "");
      if (!(at >= since)) continue;
      const ownerId = e.profileId || (t.linkedProfiles || [])[0] || selfId;
      out.push({ id: e.id, trackerId: t.id, tracker: t.name, item: String(e.values?.item || ""), owner: names.get(ownerId) || ownerId, at });
    }
  }
  return out;
}

async function main() {
  const release = await acquireGateLock(preferenceLockIo((m, p, b) => api(m, p, b)), { gate: "live-profile-attribution-check" });
  const tag = Math.random().toString(36).replace(/[^a-z]/g, "").slice(0, 5);
  const first = `Quilla${tag}`;
  let personId = "";
  const written: Entry[] = [];
  try {
    const version = await (await fetch(`${UI_BASE}/api/version`)).json();
    console.log(`production is serving ${String(version.sha).slice(0, 7)}`);

    const person = await call("POST", "/profiles", { name: first, type: "person", fields: { gender: "female" } });
    personId = person.id;
    const profiles: any[] = await call("GET", "/profiles");
    const self = profiles.find((p) => p.type === "self");
    const names = new Map<string, string>(profiles.map((p) => [p.id, p.type === "self" ? "YOU" : p.name]));
    console.log(`person ${first} created; ${first}'s dashboard is the selected one for every request below`);

    // 1. Nobody named: the user's, whoever's dashboard is open.
    let since = Date.now() - 2000;
    const r1 = await call("POST", "/chat", { message: "Log Yoga", history: [] }, [personId]);
    let got = await entriesSince(since, names, self.id);
    written.push(...got);
    console.log(`  "Log Yoga" → ${got.map((e) => `${e.tracker} (${e.owner})`).join(", ") || "nothing"}\n  reply: ${String(r1.reply).slice(0, 160)}`);
    check(got.length >= 1, `"Log Yoga" logged something`);
    check(got.every((e) => e.owner === "YOU"), `"Log Yoga" with ${first}'s dashboard open is the user's, not ${first}'s`);

    // 2. The owner's mixed-person example.
    since = Date.now() - 2000;
    const msg = `${first} and I both ate pizza. She played golf for 30 minutes, and I ran 3 miles. We both drank a bottle of water.`;
    const r2 = await call("POST", "/chat", { message: msg, history: [] }, [personId]);
    got = (await entriesSince(since, names, self.id)).filter((e) => !written.some((w) => w.id === e.id));
    written.push(...got);
    const label = (e: Entry) => (/nutrition|food|meal/i.test(e.tracker) && e.item ? e.item : e.tracker);
    const by = (who: string) => got.filter((e) => e.owner === who).map(label).sort();
    console.log(`  YOU: ${by("YOU").join(", ")}\n  ${first}: ${by(first).join(", ")}\n  reply: ${String(r2.reply).slice(0, 400)}`);
    const has = (who: string, re: RegExp) => by(who).some((x) => re.test(x));
    check(has("YOU", /pizza/i), "the user has pizza");
    check(has("YOU", /run/i), "the user has the 3-mile run");
    check(has("YOU", /hydration|water/i), "the user has water");
    check(!has("YOU", /golf/i), "the user does NOT have golf");
    check(has(first, /pizza/i), `${first} has pizza`);
    check(has(first, /golf/i), `${first} has golf`);
    check(has(first, /hydration|water/i), `${first} has water`);
    check(!has(first, /run/i), `${first} does NOT have the run`);
    check(new RegExp(first, "i").test(String(r2.reply)), `the reply says what was recorded for ${first}`);
  } finally {
    for (const e of written) await call("DELETE", `/trackers/${e.trackerId}/entries/${e.id}`).catch(() => undefined);
    if (personId) await call("DELETE", `/profiles/${personId}`).catch(() => undefined);
    await release();
  }
  console.log(failed ? "\nSOME CHECKS FAILED" : "\nALL CHECKS PASSED");
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
