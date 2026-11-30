// CROSS-DEVICE SYNC MATRIX (isolated stack only): every kind of record, made,
// changed and deleted on ONE device, shows on ANOTHER device's open screen
// without a reload — and the second device never floods the server to get it.
//
// Owner, 2026-11-29: "Verify synchronization across every data type, not just
// trackers. Test creating, editing, and deleting records across multiple
// devices. Ensure synchronization never creates infinite requests, excessive
// database reads, or reload loops. Run intensive testing against the isolated
// database, not production."
//
// Device A is the API fixture (its own sign-in: a different device, with no
// knowledge of B's cache). Device B is a real browser tab — desktop, then a
// phone with touch — that is ALREADY OPEN when A writes. For each kind:
//   create  → B opens the kind's screen by in-app navigation: the record is there;
//   change  → B stays on that screen: the new name arrives on its own;
//   delete  → B stays on that screen: the record leaves on its own.
// Every /api request B sends is counted. A phase that needs more than
// MAX_PER_PHASE, any page reload, or an idle minute that keeps asking, fails.
//
// Run: tests/isolated/up.sh && tests/isolated/serve.sh, then
//   set -a; . tests/isolated/.run/app.env; set +a; npx tsx tests/isolated/sync-matrix-check.ts
import { chromium, openSignedIn, type SignedInPage } from "../helpers/live-browser";
import { api } from "../smoke/fixture/api";
import { MODE_TEMPLATES, modeFromTemplate } from "../../shared/ai-modes";

if (!/127\.0\.0\.1|localhost/.test(process.env.SMOKE_API_BASE || "")) {
  console.error("isolated stack only: SMOKE_API_BASE must point at this machine");
  process.exit(2);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const check = (ok: boolean, what: string, detail?: string) => { console.log(`${ok ? "ok  " : "FAIL"} ${what}${!ok && detail ? ` — ${detail}` : ""}`); if (!ok) failed++; };
const tag = `SYNC${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
/** The day the app calls today (its browsers run in America/Los_Angeles). */
const today = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles" }).format(new Date());

/** How long B may take to show another device's write while it sits on the screen (the version check runs twice a minute). */
const ARRIVES_MS = 50_000;
/** The most /api requests one phase may cost one tab. A list re-read plus the screen's own dependents is a few dozen; a loop is thousands. */
const MAX_PER_PHASE = 90;

interface Kind {
  name: string;
  /** B's screen for this kind. */
  route: string;
  create: (label: string) => Promise<{ id: string }>;
  /** Change the text B shows; answers nothing. */
  rename: (id: string, label: string) => Promise<void>;
  remove: (id: string) => Promise<void>;
  /** The text B must show for a record labelled `label` (defaults to the label). */
  shown?: (label: string) => string;
  /** B's screen when it is the record's own page. */
  routeFor?: (id: string) => string;
  /** Anything the kind set up beside its record, taken away at the end. */
  after?: () => Promise<unknown>;
}

const made = async (r: any, what: string) => { if (!r.ok || !r.data?.id) throw new Error(`${what}: ${r.status} ${JSON.stringify(r.data).slice(0, 200)}`); return { id: String(r.data.id) }; };
const done = async (r: any, what: string) => { if (!r.ok) throw new Error(`${what}: ${r.status} ${JSON.stringify(r.data).slice(0, 200)}`); };
const simple = (name: string, route: string, path: string, body: (label: string) => any, field: string): Kind => ({
  name, route,
  create: async (label) => made(await api("POST", path, body(label)), `create ${name}`),
  rename: async (id, label) => done(await api("PATCH", `${path}/${id}`, { [field]: label }), `rename ${name}`),
  remove: async (id) => done(await api("DELETE", `${path}/${id}`), `delete ${name}`),
});

function incomeKind(): Kind {
  const amounts = new Map<string, number>();
  const amountFor = (label: string) => { if (!amounts.has(label)) amounts.set(label, 400 + amounts.size * 37 + Math.round(Math.random() * 9000) / 100); return amounts.get(label)!; };
  return {
    name: "income", route: "/dashboard/finance",
    create: async (label) => made(await api("POST", "/incomes", { description: label, amount: amountFor(label), category: "salary", frequency: "one_time", date: today, tags: [], linkedProfiles: [] }), "create income"),
    rename: async (id, label) => done(await api("PATCH", `/incomes/${id}`, { amount: amountFor(label) }), "change income"),
    remove: async (id) => done(await api("DELETE", `/incomes/${id}`), "delete income"),
    shown: (label) => `$${amountFor(label).toFixed(2)}`,
  };
}

function trackerKind(): Kind {
  const fields = [{ name: "duration", type: "number", unit: "min", isPrimary: true }];
  return {
    ...simple("tracker", "/trackers", "/trackers", (l) => ({ name: l, category: "fitness", unit: "min", fields }), "name"),
    create: async (label) => {
      const tr = await made(await api("POST", "/trackers", { name: label, category: "fitness", unit: "min", fields }), "create tracker");
      await done(await api("POST", `/trackers/${tr.id}/entries`, { values: { duration: 21 }, allowDuplicate: true }), "tracker entry");
      return tr;
    },
  };
}

/** A budget shows as its limit: the amount is what this device watches. */
function budgetKind(): Kind {
  const amounts = new Map<string, number>();
  const amountFor = (label: string) => { if (!amounts.has(label)) amounts.set(label, 1400 + amounts.size * 113 + Math.floor(Math.random() * 90)); return amounts.get(label)!; };
  return {
    name: "budget", route: "/dashboard/finance",
    create: async (label) => made(await api("POST", "/budgets", { month: today.slice(0, 7), category: "entertainment", amount: amountFor(label) }), "create budget"),
    rename: async (id, label) => done(await api("PATCH", `/budgets/${id}`, { amount: amountFor(label) }), "change budget"),
    remove: async (id) => done(await api("DELETE", `/budgets/${id}`), "delete budget"),
    shown: (label) => `$${amountFor(label).toLocaleString("en-US")}`,
  };
}

/** One READING of a tracker that is already there: made, corrected and deleted elsewhere. */
function trackerEntryKind(): Kind {
  const values = new Map<string, number>();
  const valueFor = (label: string) => { if (!values.has(label)) values.set(label, 400 + values.size * 71 + Math.floor(Math.random() * 60) + 0.5); return values.get(label)!; };
  let trackerId = "";
  const fields = [{ name: "duration", type: "number", unit: "min", isPrimary: true }];
  return {
    name: "tracker entry", route: "/trackers",
    create: async (label) => {
      const tr = await made(await api("POST", "/trackers", { name: `${label} log`, category: "fitness", unit: "min", fields }), "tracker for the entry");
      trackerId = tr.id;
      const e = await api("POST", `/trackers/${trackerId}/entries`, { values: { duration: valueFor(label) }, allowDuplicate: true });
      const id = e.data?.id ?? e.data?.entry?.id;
      if (!e.ok || !id) throw new Error(`create tracker entry: ${e.status} ${JSON.stringify(e.data).slice(0, 200)}`);
      return { id: String(id) };
    },
    rename: async (id, label) => done(await api("PATCH", `/trackers/${trackerId}/entries/${id}`, { values: { duration: valueFor(label) } }), "change tracker entry"),
    remove: async (id) => done(await api("DELETE", `/trackers/${trackerId}/entries/${id}`), "delete tracker entry"),
    shown: (label) => String(valueFor(label)),
    after: async () => { if (trackerId) await api("DELETE", `/trackers/${trackerId}`); trackerId = ""; },
  };
}

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

const KINDS: Kind[] = [
  budgetKind(),
  trackerEntryKind(),
  simple("document", "/artifacts", "/documents", (l) => ({ name: l, type: "other", mimeType: "image/png", fileData: PNG, extractedData: {} }), "name"),
  simple("task", "/tasks", "/tasks", (l) => ({ title: l, dueDate: today, priority: "medium" }), "title"),
  simple("event", "/calendar", "/events", (l) => ({ title: l, date: today, time: "18:00" }), "title"),
  simple("expense", "/dashboard/finance", "/expenses", (l) => ({ amount: 12.34, category: "groceries", description: l, date: today }), "description"),
  // Finance shows income as money, not by its description: the amount is what this device watches.
  incomeKind(),
  simple("bill", "/linked?tab=liabilities", "/obligations", (l) => ({ name: l, amount: 41.5, frequency: "monthly", category: "utilities", nextDueDate: today, autopay: false }), "name"),
  simple("habit", "/habits", "/habits", (l) => ({ name: l, frequency: "daily" }), "name"),
  simple("goal", "/goals", "/goals", (l) => ({ title: l, type: "savings", target: 500, unit: "USD", deadline: `${Number(today.slice(0, 4)) + 1}-01-01` }), "title"),
  // A tracker with no reading is folded into the "no data" pile: one reading, so its card is on the page.
  trackerKind(),
  simple("note", "/artifacts", "/notes", (l) => ({ title: l, content: `Body of ${l}` }), "title"),
  simple("journal entry", "/journal", "/journal", (l) => ({ content: `${l} was a long day at work.`, date: today, title: l }), "title"),
  simple("asset", "/linked?tab=assets", "/profiles", (l) => ({ name: l, type: "vehicle", fields: { value: 9000 } }), "name"),
  // The People list follows the profile scope (it may hide a new person, and says so): the person's own page is watched.
  { ...simple("person", "/profiles", "/profiles", (l) => ({ name: l, type: "person", fields: {} }), "name"), routeFor: (id) => `/profiles/${id}` },
  {
    name: "AI mode", route: "/workspace/modes",
    create: async (label) => { const m = modeFromTemplate(MODE_TEMPLATES[0], [], new Date()); const r = await api("POST", "/workspace/modes", { mode: { ...m, name: label } }); if (!r.ok || !r.data?.mode?.id) throw new Error(`create AI mode: ${r.status}`); return { id: r.data.mode.id }; },
    rename: async (id, label) => done(await api("PATCH", `/workspace/modes/${id}`, { patch: { name: label } }), "rename AI mode"),
    remove: async (id) => done(await api("DELETE", `/workspace/modes/${id}`), "delete AI mode"),
  },
];

async function exercise(b: SignedInPage, kinds: Kind[]) {
  let requests = 0;
  let reloads = 0;
  const paths: string[] = [];
  b.page.on("request", (r: any) => { const u = new URL(r.url()); if (u.pathname.startsWith("/api/")) { requests++; paths.push(u.pathname); } });
  b.page.on("load", () => { reloads++; });
  const L = (x: string) => `[${b.surface}] ${x}`;
  const shows = (text: string, ms: number) => b.page.getByText(text, { exact: false }).locator("visible=true").first().waitFor({ timeout: ms }).then(() => true, () => false);
  const gone = (text: string, ms: number) => b.page.waitForFunction((x: string) => !Array.from(document.querySelectorAll("body *")).some((el) => el.children.length === 0 && (el.textContent || "").includes(x) && (el as HTMLElement).offsetParent !== null), text, { timeout: ms }).then(() => true, () => false);
  const top = () => { const c = new Map<string, number>(); for (const p of paths) c.set(p, (c.get(p) || 0) + 1); return [...c.entries()].sort((x, y) => y[1] - x[1]).slice(0, 5).map(([p, n]) => `${p}×${n}`).join(", "); };
  const phase = async (label: string, run: () => Promise<boolean>) => {
    requests = 0; paths.length = 0;
    const ok = await run();
    check(ok, L(label));
    check(requests <= MAX_PER_PHASE, L(`…in ${requests} requests (at most ${MAX_PER_PHASE})`), top());
  };

  for (const k of kinds) {
    const firstLabel = `${tag} ${b.surface} ${k.name} one`;
    const secondLabel = `${tag} ${b.surface} ${k.name} two`;
    const first = k.shown ? k.shown(firstLabel) : firstLabel;
    const second = k.shown ? k.shown(secondLabel) : secondLabel;
    let id = "";
    try {
      // B is somewhere else, with its lists already loaded, when A writes.
      await b.page.evaluate(() => { window.location.hash = "#/chat"; });
      await sleep(1500);
      id = (await k.create(firstLabel)).id;
      const route = k.routeFor ? k.routeFor(id) : k.route;
      await phase(`${k.name}: made on another device, it is on ${k.routeFor ? "its own page" : k.route} when that screen is opened (no reload)`, async () => {
        await b.page.evaluate((r: string) => { window.location.hash = `#${r}`; }, route);
        return shows(first, 25_000);
      });
      await k.rename(id, secondLabel);
      await phase(`${k.name}: changed on another device, the open screen shows the change on its own`, () => shows(second, ARRIVES_MS));
      await k.remove(id); id = "";
      await phase(`${k.name}: deleted on another device, it leaves the open screen on its own`, () => gone(second, ARRIVES_MS));
    } catch (err) {
      check(false, L(`${k.name}: ${String((err as Error)?.message || err).slice(0, 200)}`));
    } finally {
      if (id) await k.remove(id).catch(() => undefined);
      if (k.after) await k.after().catch(() => undefined);
    }
  }
  check(reloads === 0, L(`none of it reloaded the page (${reloads} reloads)`));
  const problems = b.problems();
  check(problems.length === 0, L("no script error and no 5xx along the way"), problems.slice(0, 4).join(" | "));

  // Idle: nothing changing anywhere. A tab may check the versions twice a minute, and that is all.
  requests = 0; paths.length = 0;
  await sleep(65_000);
  check(requests <= 12, L(`an idle minute costs ${requests} requests (at most 12)`), top());
}

async function main() {
  const browser = await chromium.launch();
  try {
    for (const surface of ["desktop", "phone"] as const) {
      const b = await openSignedIn(browser, surface);
      const want = (process.env.SYNC_KINDS || "").split(",").map((x) => x.trim()).filter(Boolean);
      const unknown = want.filter((w) => !KINDS.some((k) => k.name === w));
      if (unknown.length) { check(false, `SYNC_KINDS names no such kind: ${unknown.join(", ")} (known: ${KINDS.map((k) => k.name).join(", ")})`); break; }
      try { await exercise(b, want.length ? KINDS.filter((k) => want.includes(k.name)) : KINDS); } finally { await b.close(); }
    }
  } finally { await browser.close(); }
  console.log(failed ? `\n${failed} FAILED` : "\nALL PASS");
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
