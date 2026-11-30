// AI Modes through the API (AM1–AM2): create, edit, duplicate and delete are
// each applied to the ONE stored preference row (`ai_modes`), read back here
// straight from Postgres. The mode body is a literal — what the builder sends
// — not built with the app's own helpers; expectations are this file's own.
import { scenario, must, type Ctx } from "../framework";
import { fetchWithRateLimitRetry, getSmokeToken } from "../../smoke/fixture/api";
import { SB_URL, SB_ANON, SMOKE_USER_ID } from "../../smoke/fixture/account";

const enc = encodeURIComponent;
const mine = `user_id=eq.${SMOKE_USER_ID}`;
async function dbWrite(method: "POST" | "PATCH" | "DELETE", q: string, body?: unknown): Promise<any[]> {
  const { response } = await fetchWithRateLimitRetry(`${SB_URL}/rest/v1/${q}`, {
    method,
    headers: { apikey: SB_ANON, Authorization: `Bearer ${await getSmokeToken()}`, "Content-Type": "application/json", Prefer: "return=representation" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${method} ${q} → ${response.status} ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : [];
}
const prefRow = async (ctx: Ctx, key: string) => (await ctx.db.rows("preferences", `key=eq.${enc(key)}`))[0] ?? null;
async function restorePref(key: string, before: any | null) {
  if (before) {
    const upd = await dbWrite("PATCH", `preferences?key=eq.${enc(key)}&${mine}`, { value: before.value });
    if (upd.length === 0) await dbWrite("POST", "preferences", { user_id: SMOKE_USER_ID, key, value: before.value });
  } else await dbWrite("DELETE", `preferences?key=eq.${enc(key)}&${mine}`);
}
const storedModes = async (ctx: Ctx): Promise<any[]> => {
  const r = await prefRow(ctx, "ai_modes");
  if (!r) return [];
  const v = JSON.parse(r.value);
  return Array.isArray(v) ? v : Array.isArray(v?.modes) ? v.modes : [];
};

scenario({
  id: "api-rest.ai-modes",
  title: "An AI Mode created, renamed and pinned, duplicated and deleted: each change lands on the one stored row, the id and creation date never move, and deleting forgets its memory",
  area: "AI Modes",
  covers: ["aiMode.create.api", "aiMode.edit.api", "aiMode.duplicate.api", "aiMode.delete.api"],
  requires: ["action", "db", "derived"],
  run: async (ctx) => {
    const slug = ctx.tag.toLowerCase().replace(/[^a-z0-9]+/g, "-");
    const id = `${slug}-coach`;
    const memKey = `ai_memory:mode-${id}`;
    const [modes0Row, mem0] = [await prefRow(ctx, "ai_modes"), await prefRow(ctx, memKey)];
    ctx.cleanup(async () => { await restorePref("ai_modes", modes0Row); await restorePref(memKey, mem0); });
    const before = await storedModes(ctx);
    const created = "2026-11-01T10:00:00.000Z";
    const mode = {
      id, name: `${ctx.tag} Coach`, icon: "compass", color: "violet", tagline: "Patterns and goals",
      personality: "Warm and direct", instructions: "Help me set one small goal at a time.",
      access: ["tasks", "goals"], remember: true,
      tabs: [
        { id: "overview", title: "Overview", kind: "overview", widgets: [{ id: "my-goals", title: "My Goals", icon: "target", source: "goals", limit: 4 }] },
        { id: "chat", title: "Chat", kind: "chat" },
      ],
      prompts: ["What should I focus on this week?"], reminders: [], checkins: [],
      pinned: false, createdAt: created, updatedAt: created,
    };

    // ── create ──
    const c = must(await ctx.api("POST", "/workspace/modes", { mode }), "create the mode");
    ctx.check("action", c?.mode?.id === id && c?.mode?.name === mode.name, "the route answers with the mode it saved", JSON.stringify(c?.mode ?? c).slice(0, 200));
    let rows = await storedModes(ctx);
    const mine1 = rows.find((m) => m.id === id);
    ctx.check("db", !!mine1 && mine1.name === mode.name && JSON.stringify(mine1.access) === JSON.stringify(["tasks", "goals"]), "the stored row holds the mode as sent (name, what it may read)", JSON.stringify(mine1 ?? null).slice(0, 200));
    ctx.same("derived", rows.length, before.length + 1, "the stored list grew by one; every other mode is still there");
    ctx.check("db", before.every((b) => rows.some((r) => r.id === b.id && r.name === b.name)), "no other mode was changed");
    // The creation date is the server's own stamp (the body's is not taken);
    // what AM2 forbids is a later PATCH moving it.
    const createdAt = mine1?.createdAt;
    ctx.check("db", typeof createdAt === "string" && !Number.isNaN(Date.parse(createdAt)), "the stored mode has a creation date", String(createdAt));
    const listed = must(await ctx.api("GET", "/workspace/modes"), "list");
    ctx.check("action", (listed?.modes ?? []).some((m: any) => m.id === id), "the list route shows it");

    // ── edit: rename, pin, and a smuggled id change ──
    const newName = `${ctx.tag} Coach Kim`;
    must(await ctx.api("PATCH", `/workspace/modes/${id}`, { patch: { name: newName, pinned: true, id: "hijack", createdAt: "2001-01-01T00:00:00.000Z" } }), "edit the mode");
    rows = await storedModes(ctx);
    const edited = rows.find((m) => m.id === id);
    ctx.check("db", !!edited && edited.name === newName && edited.pinned === true, "the stored mode is renamed and pinned", JSON.stringify(edited ?? null).slice(0, 200));
    ctx.check("db", !rows.some((m) => m.id === "hijack"), "a PATCH never changes the id (AM2)");
    ctx.same("db", edited?.createdAt, createdAt, "a PATCH never changes the creation date (AM2), even when the body names another");
    ctx.same("derived", rows.length, before.length + 1, "an edit adds nothing");

    // ── duplicate ──
    const d = must(await ctx.api("POST", `/workspace/modes/${id}/duplicate`), "duplicate the mode");
    const copyId = d?.mode?.id;
    ctx.check("action", !!copyId && copyId !== id && /\(copy\)/.test(String(d?.mode?.name)), "the copy has its own id and says it is a copy", JSON.stringify(d?.mode ?? d).slice(0, 200));
    rows = await storedModes(ctx);
    const copy = rows.find((m) => m.id === copyId);
    ctx.check("db", !!copy && copy.pinned === false && copy.instructions === mode.instructions, "the stored copy carries the setup, not the pin", JSON.stringify(copy ?? null).slice(0, 200));
    ctx.check("db", rows.find((m) => m.id === id)?.name === newName, "the original is unchanged by the copy");
    ctx.same("derived", rows.length, before.length + 2, "the stored list now holds both");

    // ── delete (the original, with a memory to forget) ──
    await dbWrite("POST", "preferences", { user_id: SMOKE_USER_ID, key: memKey, value: JSON.stringify({ memories: [{ id: "m1", text: `${ctx.tag} is training for a 10k`, at: "2026-11-20T00:00:00Z", by: "ai" }], turns: [], lastTalked: null }) })
      .catch(async () => dbWrite("PATCH", `preferences?key=eq.${enc(memKey)}&${mine}`, { value: JSON.stringify({ memories: [{ id: "m1", text: "x", at: "2026-11-20T00:00:00Z", by: "ai" }], turns: [], lastTalked: null }) }));
    must(await ctx.api("DELETE", `/workspace/modes/${id}`), "delete the mode");
    rows = await storedModes(ctx);
    ctx.check("db", !rows.some((m) => m.id === id), "the stored row no longer holds the deleted mode");
    ctx.check("db", rows.some((m) => m.id === copyId), "its copy is kept");
    ctx.same("derived", rows.length, before.length + 1, "only the deleted mode left the list");
    const mem = await prefRow(ctx, memKey);
    const memories = mem ? (JSON.parse(mem.value).memories ?? []) : [];
    ctx.same("db", memories.length, 0, "deleting the mode forgot its memories (AM2)");
    const again = await ctx.api("DELETE", `/workspace/modes/${id}`);
    ctx.same("action", again.status, 404, "deleting it again finds nothing");
    must(await ctx.api("DELETE", `/workspace/modes/${copyId}`), "remove the copy");
  },
});

// ─────────────────────────────────────────────────────────────────────────────
// Twenty different AIs, built by the REAL model (owner, 2026-11-29: "Test at
// least 20 substantially different custom AI modes using the real AI model.
// Verify that each mode automatically generates relevant, functional, and
// specialized tabs … analysis automatically populates using authorized user
// data … updates when relevant underlying data changes without generating
// excessive AI requests … conversational customization persists").
//
// `chat: true`: it spends model calls, so it runs where the app has a model —
// the isolated stack in CI (its own throwaway database), or the deployed app.
// Expectations are this file's own: the fixed sets are written out here, not
// imported from shared/.
const SCENES = ["aurora", "sunset", "starfield", "grid", "mist", "peaks", "waves", "orbs", "dawn", "ember", "prism", "plain"];
const SOURCES = ["profile", "tasks", "calendar", "finance", "health", "goals", "assets", "documents", "notes", "journal"];
const TAB_KINDS = ["overview", "widgets", "charts", "log", "insights", "chat"];
/** Tab names any assistant could have: a workspace made of only these is not specialized. */
const GENERIC_TABS = new Set(["overview", "insights", "analysis", "progress", "chat", "patterns", "plan", "plans", "records", "summary", "trends", "goals", "dashboard"]);

const TWENTY: string[] = [
  "Create an AI that helps me become more disciplined.",
  "Create a personal business strategist that challenges my ideas.",
  "Create an AI nutritionist that understands my eating habits.",
  "Create an AI that teaches me Spanish through conversations.",
  "Create a motivational coach that holds me accountable.",
  "Create an AI mechanic that understands my vehicles and maintenance history.",
  "A calm sleep coach that looks at how I sleep and helps me wind down at night.",
  "A blunt debt payoff planner that tracks what I owe and tells me what to pay first.",
  "A marathon training partner that watches my runs and plans my week.",
  "A home maintenance manager that keeps track of repairs, filters and seasonal chores.",
  "A reading companion that discusses the books I'm reading and remembers what I thought of them.",
  "A meeting-prep chief of staff that looks at my calendar and tasks every morning.",
  "A frugal grocery budget keeper that watches my food spending week by week.",
  "A gentle guitar teacher that plans short daily practice and tracks my minutes.",
  "A travel planner for a two-week trip to Japan with a budget and an itinerary.",
  "A parenting helper for keeping track of my kids' school events, appointments and chores.",
  "A freelance bookkeeper that follows my income, invoices and tax deadlines.",
  "A meditation guide that keeps my streak going and notices when I skip.",
  "A document clerk that knows which of my documents expire soon and what to renew.",
  "A playful creative-writing muse that gives me a prompt a day and remembers my characters.",
];

/**
 * A long model call over the network can lose its connection ("fetch failed":
 * no answer came back at all). For a request that proposes or reads — building
 * a mode, opening an analysis — asking once more is the same request; an
 * answer of any status is never retried.
 */
async function overDrops<T>(call: () => Promise<T>): Promise<T> {
  try { return await call(); }
  catch (err) { if (!/fetch failed|ECONNRESET|socket hang up|terminated/i.test(String((err as Error)?.message || err))) throw err; await new Promise((r) => setTimeout(r, 3000)); return call(); }
}
const digestKey = (id: string) => `ai_mode_digest:${id}`;
/** A deleted mode's memory row is emptied, not removed (its `clearedAt` stops a reply in flight from being saved): the run takes its own away. */
const memoryKey = (id: string) => `ai_memory:mode-${id}`;
const dropModeRows = (id: string) => Promise.all([digestKey(id), memoryKey(id)].map((k) => dbWrite("DELETE", `preferences?key=eq.${enc(k)}&${mine}`).catch(() => [])));
/** Move a kept analysis back in time, so "half an hour later" does not take half an hour. */
async function ageKeptRun(ctx: Ctx, modeId: string, tabId: string, minutes: number): Promise<string | null> {
  const row = await prefRow(ctx, digestKey(modeId));
  if (!row) return null;
  const v = JSON.parse(row.value);
  if (!v?.runs?.[tabId]) return null;
  const at = new Date(Date.parse(v.runs[tabId].at) - minutes * 60_000).toISOString();
  v.runs[tabId].at = at;
  await dbWrite("PATCH", `preferences?key=eq.${enc(digestKey(modeId))}&${mine}`, { value: JSON.stringify(v) });
  return at;
}

scenario({
  id: "chat.ai-modes-variety",
  title: "Twenty different AIs described in plain words (real model): each gets its own identity, look and specialized workspace; saved; its analysis fills itself from authorized records, is kept, and is redone when those records change — once; its conversation answers; a wish said to it becomes its setup; another account sees none of it",
  area: "AI Modes",
  chat: true,
  covers: ["aiMode.create.api", "aiMode.edit.api"],
  requires: ["action", "db", "derived"],
  run: async (ctx) => {
    const before = await prefRow(ctx, "ai_modes");
    ctx.cleanup(() => restorePref("ai_modes", before));
    const T = ctx.tag;

    // Records for the analyses to stand on (each kind a different source).
    const day = (n: number) => { const d = new Date(`${ctx.today}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
    for (const [title, due] of [[`${T} Book the dentist`, day(0)], [`${T} Renew car registration`, day(-4)], [`${T} Call the plumber`, day(2)]] as const) {
      const t = must(await ctx.api("POST", "/tasks", { title, dueDate: due, priority: "medium" }), "task");
      ctx.cleanup(() => ctx.api("DELETE", `/tasks/${t.id}`));
    }
    for (const [amount, category, description, n] of [[86.4, "groceries", `${T} Market`, -1], [42, "transport", `${T} Fuel`, -3], [18.5, "dining", `${T} Lunch`, -2]] as const) {
      const e = must(await ctx.api("POST", "/expenses", { amount, category, description, date: day(n) }), "expense");
      ctx.cleanup(() => ctx.api("DELETE", `/expenses/${e.id}`));
    }
    const sleep = must(await ctx.api("POST", "/trackers", { name: `${T} Sleep`, category: "health", unit: "hours", fields: [{ name: "hours", type: "number", unit: "h", isPrimary: true }] }), "tracker");
    ctx.cleanup(() => ctx.api("DELETE", `/trackers/${sleep.id}`));
    for (let i = 0; i < 6; i++) must(await ctx.api("POST", `/trackers/${sleep.id}/entries`, { values: { hours: 5.5 + (i % 3) * 0.9 }, timestamp: `${day(-i)}T07:00:00.000Z`, allowDuplicate: true }), "sleep entry");
    const goal = must(await ctx.api("POST", "/goals", { title: `${T} Emergency fund`, type: "savings", target: 3000, unit: "USD", deadline: day(200) }), "goal");
    ctx.cleanup(() => ctx.api("DELETE", `/goals/${goal.id}`));
    const car = must(await ctx.api("POST", "/profiles", { name: `${T} Civic`, type: "vehicle", fields: { value: 9000, mileage: 81000 } }), "vehicle");
    ctx.cleanup(() => ctx.api("DELETE", `/profiles/${car.id}`));

    // ── 1. Each description is BUILT, by the model, as a valid and specialized mode ──
    ctx.step(`describe ${TWENTY.length} different AIs to POST /workspace/modes/generate, one at a time`);
    const built: Array<{ said: string; mode: any; by: string }> = [];
    for (const [i, said] of TWENTY.entries()) {
      const gen = await overDrops(() => ctx.api("POST", "/workspace/modes/generate", { description: said }));
      const m = gen.data?.mode;
      ctx.check("action", gen.status === 200 && !!m?.name, `#${i + 1} "${said.slice(0, 60)}" is built (${gen.status}, by ${gen.data?.by})`);
      if (m) built.push({ said, mode: m, by: String(gen.data?.by) });
    }
    const byAi = built.filter((b) => b.by === "ai");
    ctx.check("action", byAi.length >= TWENTY.length - 2, `the model itself designed at least ${TWENTY.length - 2} of ${TWENTY.length} (the fixed rules stand in when its answer is unusable)`, `${byAi.length} by the model; by rules: ${built.filter((b) => b.by !== "ai").map((b) => b.said.slice(0, 30)).join(" | ")}`);
    const bad: string[] = [];
    for (const { mode: m } of built) {
      const tabs: any[] = Array.isArray(m.tabs) ? m.tabs : [];
      const titles = tabs.map((t) => String(t.title || ""));
      const why: string[] = [];
      if (String(m.greeting || "").length < 12) why.push("no greeting of its own");
      if (String(m.personality || "").length < 4) why.push("no personality");
      if (String(m.instructions || "").length < 30) why.push("no instructions");
      if (!SCENES.includes(m.theme?.scene)) why.push(`scene ${m.theme?.scene}`);
      if (tabs.length < 3) why.push(`${tabs.length} tabs`);
      if (tabs.at(-1)?.kind !== "chat" || tabs.filter((t) => t.kind === "chat").length !== 1) why.push("not exactly one Chat tab, last");
      if (!tabs.every((t) => TAB_KINDS.includes(t.kind))) why.push("a tab of an unknown kind");
      if (tabs.filter((t) => t.kind === "insights").length > 2) why.push(`${tabs.filter((t) => t.kind === "insights").length} analysis tabs (at most two)`);
      if (!tabs.some((t) => t.kind !== "chat" && t.kind !== "insights")) why.push("nothing but questions: no list, graph, log or overview");
      if (!titles.some((t) => !GENERIC_TABS.has(t.toLowerCase()))) why.push(`only generic tab names (${titles.join(", ")})`);
      if (new Set(titles.map((t) => t.toLowerCase())).size !== titles.length) why.push("two tabs with one name");
      if (tabs.some((t) => t.kind === "insights" && String(t.focus || "").length < 15)) why.push("an analysis tab with no question");
      if (!Array.isArray(m.access) || m.access.length === 0 || !m.access.every((s: string) => SOURCES.includes(s))) why.push("reads nothing, or something unknown");
      if ((m.access || []).includes("journal")) why.push("the journal switched on by the builder");
      const moneyLog = tabs.find((t) => t.kind === "log" && /\b(payments?|income|expenses?|invoices?)\b|\bspending\b(?!\s+time)/i.test(`${t.title} ${t.tracker?.name ?? ""}`));
      if (moneyLog) why.push(`a form that would keep money outside Finance ("${moneyLog.title}")`);
      if (why.length) bad.push(`${m.name}: ${why.join("; ")}`);
      ctx.step(`built "${m.name}" — ${m.icon}/${m.color}/${m.theme?.scene} — tabs: ${tabs.map((t) => `${t.title} (${t.kind})`).join(", ")} — reads ${(m.access || []).join(", ")}`);
    }
    ctx.check("derived", bad.length === 0, `every one of them is a whole mode: its own greeting, personality and instructions, a look, a specialized workspace around ONE Chat tab, at most two analysis tabs, and it reads only what it names`, bad.join(" || "));
    const distinct = (f: (m: any) => string) => new Set(built.map((b) => f(b.mode))).size;
    ctx.check("derived", distinct((m) => String(m.name).toLowerCase()) === built.length, "no two of them share a name");
    ctx.check("derived", distinct((m) => m.theme?.scene) >= 5 && distinct((m) => m.color) >= 5 && distinct((m) => m.icon) >= 8, `they do not all look alike (${distinct((m) => m.theme?.scene)} scenes, ${distinct((m) => m.color)} colors, ${distinct((m) => m.icon)} icons)`);
    ctx.check("derived", distinct((m) => String(m.greeting)) >= built.length - 1, "each greets in its own words");
    const rowsBefore = await storedModes(ctx);
    ctx.same("db", rowsBefore.length, before ? rowsBefore.length : 0, "building twenty proposals stored nothing");

    // ── 2. Saved ──
    const saved: Array<{ id: string; mode: any }> = [];
    for (const { mode } of built) {
      const r = await ctx.api("POST", "/workspace/modes", { mode: { ...mode, name: `${String(mode.name).slice(0, 28)} ${T}` } });
      if (r.status === 201 && r.data?.mode?.id) { saved.push({ id: r.data.mode.id, mode: r.data.mode }); ctx.cleanup(() => dropModeRows(r.data.mode.id)); }
    }
    ctx.same("action", saved.length, built.length, "every one of them saves");
    const stored = await storedModes(ctx);
    ctx.check("db", saved.every((s) => { const row = stored.find((m) => m.id === s.id); return !!row && row.theme?.scene === s.mode.theme.scene && row.greeting === s.mode.greeting && row.tabs.length === s.mode.tabs.length; }), "the stored row holds each mode with its look, greeting and tabs");

    // ── 3. Its analysis fills itself, from what it may read, and is kept ──
    let answered = 0; let withFindings = 0; let nothingToRead = 0; let keptAgain = 0; let other = 0;
    const outside: string[] = [];
    let target: { id: string; tabId: string; access: string[] } | null = null;
    for (const s of saved) {
      const tab = s.mode.tabs.find((t: any) => t.kind === "insights");
      if (!tab) continue;
      const first = await overDrops(() => ctx.api("POST", "/workspace/modes/insights", { modeId: s.id, tabId: tab.id }));
      if (first.status === 400) { nothingToRead++; continue; }
      if (first.status !== 200 || !Array.isArray(first.data?.items)) { other++; continue; }
      answered++;
      if (first.data.items.length > 0) withFindings++;
      for (const it of first.data.items) if (!(it.sources || []).every((x: string) => s.mode.access.includes(x))) outside.push(`${s.mode.name}: ${it.title} from ${(it.sources || []).join(",")}`);
      const again = await overDrops(() => ctx.api("POST", "/workspace/modes/insights", { modeId: s.id, tabId: tab.id }));
      if (again.status === 200 && again.data?.kept === true && again.data?.at === first.data.at) keptAgain++;
      if ((!target || (target.access.includes("finance") && !s.mode.access.includes("finance"))) && first.data.items.length > 0 && s.mode.access.includes("tasks")) target = { id: s.id, tabId: tab.id, access: s.mode.access };
    }
    ctx.check("action", other === 0, `every analysis tab answers when it is opened, with no Analyze step (${answered} answered, ${nothingToRead} had nothing on file to read)`, `${other} failed`);
    ctx.check("derived", withFindings >= 8, `the analyses find something in the records (${withFindings} of ${answered} had findings)`);
    ctx.check("derived", outside.length === 0, "no finding stands on a source its mode may not read", outside.slice(0, 4).join(" | "));
    ctx.same("derived", keptAgain, answered, "opening a tab again answers from the kept run (same time, no new model call)");
    const digestRows = (await Promise.all(saved.slice(0, 6).map((s) => prefRow(ctx, digestKey(s.id))))).filter(Boolean);
    ctx.check("db", digestRows.length > 0 && digestRows.every((r: any) => { const v = JSON.parse(r.value); return v.runs && Object.values(v.runs).every((run: any) => typeof run.at === "string" && Array.isArray(run.items)); }), "each answer is kept in its mode's own digest row");

    // ── 4. …and is redone when the records it reads change — once ──
    if (ctx.check("derived", !!target, "one mode that reads tasks has findings to follow")) {
      const tg = target!;
      const ask = () => ctx.api("POST", "/workspace/modes/insights", { modeId: tg.id, tabId: tg.tabId });
      await ageKeptRun(ctx, tg.id, tg.tabId, 45);
      // `stale` (a kept answer over a day old) tells the screen to ask for a new one behind it; a fresh one carries no such mark.
      const fresh = (r: any) => r.status === 200 && r.data?.kept === true && r.data?.stale !== true;
      ctx.check("derived", fresh(await ask()), "45 minutes on with nothing changed: still the kept answer, and nothing to renew");
      const t = must(await ctx.api("POST", "/tasks", { title: `${T} Replace the smoke alarm battery`, dueDate: day(-9), priority: "high" }), "a new overdue task");
      ctx.cleanup(() => ctx.api("DELETE", `/tasks/${t.id}`));
      await new Promise((r) => setTimeout(r, 2600)); // the server's view of the versions is refreshed every ~2 s
      const redone = await ask();
      ctx.check("derived", redone.status === 200 && redone.data?.kept === false, "a task was added and the answer was 45 minutes old: it is worked out again", `${redone.status} kept=${redone.data?.kept} stale=${redone.data?.stale}`);
      const e = must(await ctx.api("POST", "/expenses", { amount: 7.25, category: "dining", description: `${T} Coffee`, date: day(0) }), "an expense");
      ctx.cleanup(() => ctx.api("DELETE", `/expenses/${e.id}`));
      if (!tg.access.includes("finance")) {
        await new Promise((r) => setTimeout(r, 2600));
        await ageKeptRun(ctx, tg.id, tg.tabId, 45);
        const sameKept = await ask();
        await ageKeptRun(ctx, tg.id, tg.tabId, -45); // back to its real age for what follows
        // Only the expense is new since the run just made, and this mode does not read money.
        ctx.check("derived", fresh(sameKept), "a change to something this mode does not read (an expense) is no reason to ask again", `kept=${sameKept.data?.kept} stale=${sameKept.data?.stale}`);
      }
      const t2 = must(await ctx.api("POST", "/tasks", { title: `${T} Descale the kettle`, dueDate: day(1) }), "another task");
      ctx.cleanup(() => ctx.api("DELETE", `/tasks/${t2.id}`));
      await new Promise((r) => setTimeout(r, 2600));
      const calls = await Promise.all([ask(), ask(), ask()]);
      ctx.check("derived", calls.every(fresh), "another change minutes later is not a reason to renew (at most once per half hour)");
    }

    // ── 5. Its conversation answers; a wish about the mode becomes its setup ──
    let talks = 0;
    for (const s of saved) {
      const r = await ctx.api("POST", "/workspace/modes/chat", { modeId: s.id, messages: [{ role: "user", content: "In one sentence, what can you help me with?" }] });
      if (r.status === 200 && typeof r.data?.answer === "string" && r.data.answer.length > 10 && !r.data.proposal) talks++;
    }
    ctx.same("action", talks, saved.length, "every one of them answers in its conversation (and an ordinary question proposes no change)");
    let applied = 0;
    for (const s of saved.slice(0, 3)) {
      const wish = await ctx.api("POST", "/workspace/modes/chat", { modeId: s.id, messages: [{ role: "user", content: "Be more direct with me" }] });
      const proposal = wish.data?.proposal;
      if (!ctx.check("action", wish.status === 200 && Array.isArray(proposal?.changes) && proposal.changes.length > 0, `"Be more direct with me", said to ${s.mode.name}, comes back with a change to apply`, `${wish.status} ${JSON.stringify(proposal?.changes ?? null).slice(0, 160)}`)) continue;
      const unchanged = (await storedModes(ctx)).find((m) => m.id === s.id);
      ctx.same("db", unchanged?.personality, s.mode.personality, "…and nothing is stored until it is applied");
      const { id: _i, createdAt: _c, updatedAt: _u, pinned: _p, ...patch } = proposal.mode;
      must(await ctx.api("PATCH", `/workspace/modes/${s.id}`, { patch }), "apply the change");
      const after = (await storedModes(ctx)).find((m) => m.id === s.id);
      if (after && after.personality === proposal.mode.personality && after.personality !== s.mode.personality && after.id === s.id) applied++;
    }
    ctx.same("db", applied, 3, "applied, the new manner is in the stored mode (the same mode, the same id)");

    // ── 6. Another account sees none of it ──
    const theirs = await ctx.apiAsOther("GET", "/workspace/modes");
    ctx.check("action", theirs.status === 200 && !(theirs.data?.modes || []).some((m: any) => saved.some((s) => s.id === m.id) || String(m.name).includes(T)), "another account's list holds none of these modes");
    const s0 = saved[0];
    const theirPatch = await ctx.apiAsOther("PATCH", `/workspace/modes/${s0.id}`, { patch: { name: "taken" } });
    const theirChat = await ctx.apiAsOther("POST", "/workspace/modes/chat", { modeId: s0.id, messages: [{ role: "user", content: "hello" }] });
    const insightTab = s0.mode.tabs.find((t: any) => t.kind === "insights");
    const theirInsights = insightTab ? await ctx.apiAsOther("POST", "/workspace/modes/insights", { modeId: s0.id, tabId: insightTab.id }) : { status: 404 };
    ctx.check("action", theirPatch.status === 404 && theirChat.status === 404 && theirInsights.status === 404, `another account can neither change, talk to nor analyse with one of them (${theirPatch.status}, ${theirChat.status}, ${theirInsights.status})`);
    ctx.same("db", (await storedModes(ctx)).find((m) => m.id === s0.id)?.name, (await ctx.api("GET", "/workspace/modes")).data?.modes?.find((m: any) => m.id === s0.id)?.name, "its name is untouched");

    for (const s of saved) await ctx.api("DELETE", `/workspace/modes/${s.id}`);
    ctx.same("db", (await storedModes(ctx)).filter((m) => saved.some((s) => s.id === m.id)).length, 0, "deleted, none of them is left in the stored row");
  },
});

scenario({
  id: "chat.ai-mode-talk-and-customize",
  title: "A mode by hand (touch, real model): its analysis is there on opening, \"Talk about this\" carries the finding into the conversation and is answered, a wish said to it is applied and still holds after a reload; on desktop the same mode opens on the kept findings",
  area: "AI Modes",
  chat: true,
  browser: true,
  covers: ["aiMode.edit.api"],
  requires: ["action", "db", "screen"],
  run: async (ctx) => {
    const before = await prefRow(ctx, "ai_modes");
    ctx.cleanup(() => restorePref("ai_modes", before));
    const T = ctx.tag;
    const t = (id: string) => `[data-testid="${id}"]`;
    const day = (n: number) => { const d = new Date(`${ctx.today}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
    for (const [title, due] of [[`${T} File the insurance claim`, day(-6)], [`${T} Pay the plumber`, day(-2)], [`${T} Book the dentist`, day(0)], [`${T} Order contact lenses`, day(3)]] as const) {
      const task = must(await ctx.api("POST", "/tasks", { title, dueDate: due, priority: "high" }), "task");
      ctx.cleanup(() => ctx.api("DELETE", `/tasks/${task.id}`));
    }
    const mode = {
      name: `Organiser ${T}`, icon: "target", color: "amber", tagline: "Priorities, without the noise",
      greeting: `What is the one thing weighing on you today, ${T}?`,
      personality: "Warm and patient", instructions: "Help me decide what to do next from my open tasks. Use only what is on file.",
      access: ["tasks"], remember: true, pinned: false, prompts: [],
      theme: { scene: "grid", accent2: "gold", motion: "still", glow: true },
      tabs: [
        { id: "overview", title: "Overview", kind: "overview", widgets: [{ id: "open", title: "Open tasks", icon: "check", source: "tasks", limit: 5 }] },
        { id: "overdue", title: "Overdue Review", kind: "insights", focus: "Which of my tasks are overdue or due today, and which one should I do first?" },
        { id: "chat", title: "Chat", kind: "chat" },
      ],
    };
    const made = must(await ctx.api("POST", "/workspace/modes", { mode }), "the mode");
    const id = made.mode.id as string;
    // One undo, in this order: deleting the mode writes its emptied memory row, so the rows are taken away after it.
    ctx.cleanup(async () => { await ctx.api("DELETE", `/workspace/modes/${id}`); await dropModeRows(id); });

    const s = ctx.ui!.phone;
    const L = (x: string) => `[phone] ${x}`;
    // Every answer the analysis route gave this tab: `kept` false is the model working it out, true is the kept run handed back.
    const answers: boolean[] = [];
    const onResponse = async (r: any) => { try { if (new URL(r.url()).pathname.endsWith("/api/workspace/modes/insights") && r.request().method() === "POST") { const j = await r.json(); answers.push(j?.kept === true); } } catch { /* not an answer we can read */ } };
    s.page.on("response", onResponse);
    await s.page.evaluate((r: string) => { window.location.hash = `#${r}`; }, `/workspace/mode/${id}`);
    await s.page.waitForSelector(t("mode-hero-name"), { timeout: 30000 });
    ctx.check("screen", (await s.page.locator(t("mode-chat-opening")).innerText().catch(() => "")).includes(mode.greeting), L("the mode opens on its conversation, with its own greeting"));
    ctx.step(L("open the Overdue Review tab — press nothing else"));
    await s.press(t("workspace-tab-overdue"));
    const filled = await s.page.locator(t("mode-insight-discuss")).first().waitFor({ timeout: 90000 }).then(() => true, () => false);
    const page = await s.page.locator(t("mode-insights-overdue")).innerText().catch(() => "");
    ctx.check("screen", filled && !/\bAnalyze\b/.test(page), L("its findings are there on opening — no Analyze button was pressed"), page.slice(0, 200));
    ctx.check("screen", /File the insurance claim|Pay the plumber|Book the dentist/.test(page), L("the findings name the person's own tasks"), page.slice(0, 300));
    const firstTitle = (await s.page.locator(`${t("mode-insights-overdue")} li p`).first().innerText().catch(() => "")).trim();
    await s.press(t("mode-insight-discuss"));
    const said = await s.page.locator(t("mode-chat-user")).first().waitFor({ timeout: 15000 }).then(() => s.page.locator(t("mode-chat-user")).first().innerText(), () => "");
    ctx.check("screen", (await s.page.locator(t("workspace-tab-chat")).getAttribute("aria-selected")) === "true" && said.includes("Let's talk about this:") && firstTitle.length > 3 && said.includes(firstTitle), L("\"Talk about this\" opens the conversation with that finding as what was said"), `${said.slice(0, 160)} | finding: ${firstTitle}`);
    const answered = await s.page.locator(t("mode-chat-assistant")).first().waitFor({ timeout: 90000 }).then(() => true, () => false);
    ctx.check("screen", answered, L("…and the mode answers it"));

    ctx.step(L("type \"Be more direct with me\" in its conversation and send it"));
    const stillWarm = (await storedModes(ctx)).find((m) => m.id === id)?.personality;
    await s.page.fill(t("mode-chat-input"), "Be more direct with me");
    await s.press(t("mode-chat-send"));
    const offered = await s.page.locator(t("mode-chat-change-apply")).waitFor({ timeout: 120000 }).then(() => true, () => false);
    ctx.check("screen", offered, L("the wish comes back as a change to apply, under the reply"));
    ctx.same("db", (await storedModes(ctx)).find((m) => m.id === id)?.personality, stillWarm, L("nothing is stored until Apply"));
    if (offered) {
      await s.press(t("mode-chat-change-apply"));
      const savedNote = await s.page.getByText("Saved to this mode").first().waitFor({ timeout: 20000 }).then(() => true, () => false);
      ctx.check("action", savedNote, L("Apply says it is saved to the mode"));
      const now = (await storedModes(ctx)).find((m) => m.id === id);
      ctx.check("db", !!now && now.personality !== stillWarm && String(now.personality).length > 3, L("the stored mode holds the new manner"), `${stillWarm} → ${now?.personality}`);
      ctx.step(L("reload the page and open Settings"));
      await s.page.reload();
      await s.page.waitForSelector(t("mode-hero-name"), { timeout: 40000 });
      await s.press(t("workspace-tab-__settings"));
      const field = s.page.locator(t("mode-personality"));
      await field.waitFor({ timeout: 20000 });
      ctx.same("screen", await field.inputValue(), now?.personality, L("after a reload, Settings shows the manner that was asked for in conversation"));
    }
    s.page.off("response", onResponse);
    const workedOut = answers.filter((kept) => !kept).length;
    // The tab re-asks after each write to the mode (its memory, its setup): the server hands back the kept run, the model is not asked again.
    ctx.check("screen", workedOut === 1 && answers.length <= 8, L(`the model worked the analysis out once; the ${answers.length - workedOut} other time(s) the tab asked, the kept answer came back`), `${answers.length} answers, ${workedOut} worked out`);

    const d = ctx.ui!.desktop;
    await d.page.evaluate((r: string) => { window.location.hash = `#${r}`; }, `/workspace/mode/${id}`);
    await d.page.waitForSelector(t("mode-hero-name"), { timeout: 30000 });
    ctx.check("screen", (await d.page.locator(t("workspace-header")).getAttribute("data-scene")) === "grid", "[desktop] the same mode wears its look on another device");
    await d.press(t("workspace-tab-overdue"));
    const kept = await d.page.locator(t("mode-insight-discuss")).first().waitFor({ timeout: 30000 }).then(() => true, () => false);
    ctx.check("screen", kept, "[desktop] another device opens the tab on the findings already worked out");
    await s.page.evaluate(() => { window.location.hash = "#/chat"; });
    await d.page.evaluate(() => { window.location.hash = "#/chat"; });
  },
});
