// Architectural guards (owner mandate, 2026-12-01, §7: "Architectural
// violations must fail CI"). Each guard turns one CATEGORY of defect into a
// check over the whole repository, so the category cannot come back in a
// file nobody thought to test. The categories, their root causes and every
// other guard that holds one are listed in docs/INTEGRITY_REGISTER.md — and
// the last guard here keeps that register honest.
import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";

const ROOT = path.resolve(__dirname, "..");
const APP_DIRS = ["server", "client/src", "shared", "api"];
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), "utf8");

function walk(dir: string, out: string[] = []): string[] {
  const abs = path.join(ROOT, dir);
  if (!fs.existsSync(abs)) return out;
  for (const e of fs.readdirSync(abs, { withFileTypes: true })) {
    const rel = path.join(dir, e.name);
    if (e.isDirectory()) { if (e.name !== "node_modules" && e.name !== "dist") walk(rel, out); }
    else if (/\.(ts|tsx)$/.test(e.name) && !/\.d\.ts$/.test(e.name)) out.push(rel);
  }
  return out;
}
const APP_FILES = APP_DIRS.flatMap((d) => walk(d));
/** Source with comments removed, so a guard reads code, not prose about it. */
function code(rel: string): string {
  return read(rel).replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1");
}

// The record tables every total reads; they carry `is_test`
// (migrations/20261201_test_data_structural_flag.sql).
const RECORD_TABLES = ["profiles", "expenses", "incomes", "tasks", "habits", "trackers", "events", "goals", "documents"];
const FROM_RE = new RegExp(`\\.from\\(["'\`](${RECORD_TABLES.join("|")})["'\`]\\)`, "g");

describe("AG1 — test data is structural, never a name (Rule 27)", () => {
  it("no app code decides test data from a name, a fixture prefix or a client toggle", () => {
    const banned: Array<[RegExp, string]> = [
      [/\bisTestDataRow\b/, "isTestDataRow (name matching)"],
      [/\buseShowTestData\b|\bshowTestData\b/, "a per-screen show-test-data toggle"],
      [/includeTestData=1/, "a query switch that re-admits test rows"],
      [/__qa|QA_TEST|QAMULTI|EMPTYPROBE|AUDIT\[0-9|__aichat_audit/, "a fixture-name pattern"],
    ];
    const hits: string[] = [];
    for (const f of APP_FILES) {
      const src = code(f);
      for (const [re, what] of banned) if (re.test(src)) hits.push(`${f}: ${what}`);
    }
    expect(hits).toEqual([]);
  });

  it("every storage read of a record table that skips deleted rows also skips test rows", () => {
    const src = read("server/supabase-storage.ts");
    const misses: string[] = [];
    let reads = 0;
    for (const m of src.matchAll(FROM_RE)) {
      const start = m.index! + m[0].length;
      const ends = [src.indexOf(";", start), src.indexOf(".then(", start), src.indexOf(".from(", start)].filter((i) => i !== -1);
      const chunk = src.slice(start, Math.min(...ends));
      if (!/^\s*\.select\(/.test(chunk)) continue;
      if (!/\.(is|not)\("deleted_at"/.test(chunk)) continue;
      reads++;
      // A lookup that mirrors a unique index must see every row the index
      // sees, test rows included, or it cannot find the row that collided.
      const fn = src.slice(Math.max(0, m.index! - 600), m.index!);
      if (/findTrackerIdByOwnerAndName/.test(fn.slice(fn.lastIndexOf("async ")))) continue;
      if (!/\.eq\("is_test", false\)/.test(chunk)) misses.push(`line ${src.slice(0, m.index).split("\n").length}: ${m[1]}`);
    }
    expect(reads).toBeGreaterThan(30);
    expect(misses).toEqual([]);
  });

  it("record tables are read only through the storage layer (no side door around the gate)", () => {
    const allowed = new Set(["server/supabase-storage.ts", "server/merge-profiles.ts"]);
    const hits: string[] = [];
    for (const f of APP_FILES) {
      if (allowed.has(f)) continue;
      if (FROM_RE.test(code(f))) hits.push(f);
      FROM_RE.lastIndex = 0;
    }
    expect(hits).toEqual([]);
    // merge-profiles only WRITES profiles (it re-points links); it never lists them.
    const merge = code("server/merge-profiles.ts");
    for (const m of merge.matchAll(FROM_RE)) {
      const after = merge.slice(m.index! + m[0].length, m.index! + m[0].length + 40);
      expect(after, `merge-profiles reads ${m[1]}`).not.toMatch(/^\s*\.select\(/);
    }
  });
});

describe("AG2 — one net worth (Rule 1)", () => {
  it("the assets − liabilities subtraction is written once, in shared/net-worth.ts", () => {
    // Any spelling: assets, assetValue, assetsTotal, totalAssets … minus
    // liabilities, liabilitiesTotal, debt … (2026-12-01: `assetValue -
    // liabilities` in Finance and `assetsTotal - liabilitiesTotal` in the
    // snapshot writer slipped past the first, narrower pattern).
    const re = /\b\w*[aA]ssets?\w*\s*-\s*\w*(?:[lL]iabilit\w*|[dD]ebts?\w*)\b/;
    const owners = new Set(["shared/net-worth.ts"]);
    // Arithmetic only: string literals and JSX text ("assets - liabilities"
    // as a caption) are not a calculation.
    const arithmetic = (f: string) => code(f)
      .replace(/"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`/g, '""')
      .replace(/>[^<>{}]*</g, "><");
    const hits = APP_FILES.filter((f) => !owners.has(f) && re.test(arithmetic(f)));
    expect(hits).toEqual([]);
  });

  it("only shared/net-worth.ts builds a balance sheet (one engine for every surface)", () => {
    // An ownership share applied to an asset or debt value IS a balance
    // sheet. 2026-12-01: there were three — the finance snapshot's
    // (server/net-worth-history.ts), computeNetWorth's, and chat's per-profile
    // one (getProfileAssetValue) — each with its own link defaults.
    const owners = new Set(["shared/net-worth.ts", "shared/ownership-model.ts"]);
    const hits = APP_FILES.filter((f) => !owners.has(f) && /\bshareForParties\s*\(/.test(code(f)));
    expect(hits).toEqual([]);
    expect(code("server/net-worth-history.ts")).toMatch(/from "\.\.\/shared\/net-worth"/);
    expect(code("server/supabase-storage.ts")).toMatch(/balanceSheetLines\(allProfiles, allAssetLinks as any\[\], allLiabLinks as any\[\], \[profileId\]\)/);
  });

  it("screens draw net worth from the shared functions, not their own walk", () => {
    for (const f of ["client/src/lib/net-worth-view.ts", "client/src/lib/sheet-functions.ts", "shared/chat-home.ts", "client/src/pages/dashboard.tsx"]) {
      expect(code(f), f).toMatch(/netWorthFromTotals|balanceSheetFromSnapshot|computeNetWorth/);
    }
    expect(code("server/ai-financial-snapshot.ts")).toMatch(/computeNetWorth\(/);
  });
});

describe("AG4 — one profile scope (Rule 9, R6)", () => {
  it("chat's per-person summaries, tables, charts and reports scope through passesProfileFilter", () => {
    // 2026-12-01: these filtered `linkedProfiles.includes(id)`, so "my tasks"
    // in chat left out the unassigned tasks the Tasks screen shows, and a
    // bill on Sam's car was not Sam's. They now share the screens' rule.
    const src = code("server/ai-engine.ts");
    const body = (start: string) => {
      const a = src.indexOf(start);
      expect(a, start).toBeGreaterThan(-1);
      const b = src.indexOf("\nasync function ", a + start.length);
      return src.slice(a, b === -1 ? undefined : b);
    };
    const bodies = [
      body("async function buildChartSpec("),
      body("async function buildTableSpec("),
      body("async function buildReportSpec("),
    ];
    for (const b of bodies) {
      expect(b).toMatch(/chatScopeFor\(/);
      expect(b).not.toMatch(/linkedProfiles[^;\n]*\.includes\(/);
    }
    expect(src).not.toMatch(/includes\(filterProfileId/);
    expect(src).toMatch(/async function chatScopeFor[\s\S]{0,400}passesProfileFilter\(/);
  });
});

describe("AG5 — one monthly cost of a bill", () => {
  it("the cadence table (weekly 52/12, biweekly 26/12 …) is written once, in shared/obligation-windows.ts", () => {
    // 2026-12-01: profile-detail had weekly × 4.345 and daily × 30.44 and two
    // more local tables; trackers.tsx one inline; chat summed bills with no
    // cadence at all. Now: toMonthlyAmount / monthlyEquivalent.
    const re = /\b52\s*\/\s*12\b|\b26\s*\/\s*12\b|\b4\.3(?:3|45)\b|\b2\.17\b/;
    const owners = new Set(["shared/obligation-windows.ts"]);
    const hits = APP_FILES.filter((f) => !owners.has(f) && re.test(code(f)));
    expect(hits).toEqual([]);
  });

  it("every monthly-bills total is monthlyObligationsTotal (active bills, monthly equivalent)", () => {
    for (const f of ["server/supabase-storage.ts", "server/storage.ts", "server/ai-engine.ts", "client/src/pages/profile-detail.tsx"]) {
      expect(code(f), f).toMatch(/monthlyObligationsTotal\(/);
      // An obligations total is never a bare sum of amounts.
      expect(code(f), f).not.toMatch(/obligations\.(?:filter\([^;]*\)\s*\.)?reduce\(\s*\(\s*\w+\s*,\s*\w+\s*\)\s*=>\s*\w+\s*\+\s*(?:toMonthly\w*\(|\w+\.amount\b)/);
    }
  });
});

describe("AG6 — one task day (owner, 2026-12-02)", () => {
  // "The dashboard says four tasks remain and two are completed, while the
  // Tasks page says two of two are completed today." Each screen had its own
  // rule for left / done today / overdue / upcoming. Every one of them is
  // shared/task-day (classifyTask, summarizeTaskDay); a screen picks a list,
  // never a bucket. These are the shapes the old rules were written in.
  const RULES: Array<[RegExp, string]> = [
    [/\b(?:t|task)\.dueDate[^;\n]{0,40}(?:<|>|===|!==|<=|>=)\s*(?:today|todayStr|todayISO|todayLocal|now)\b/, "a task's due date compared with today"],
    [/\b(?:today|todayStr|todayISO|todayLocal)\s*(?:<|>|===|!==|<=|>=)[^;\n]{0,30}\b(?:t|task)\.dueDate/, "today compared with a task's due date"],
    [/localDayOf\(\s*(?:t|task)\.dueDate/, "a task's due day read on its own"],
    [/daysBetween\(\s*(?:today|todayStr|todayISO)\s*,\s*(?:t|task)\.dueDate/, "days to a task's due date counted on its own"],
    [/\b(?:completedAt|updatedAt)\b[^;\n]{0,40}\.slice\(0,\s*10\)[^;\n]{0,30}\b(?:today|todayStr|todayISO)\b/, "a completion stamp's UTC day compared with today"],
  ];
  // A placement, not a count: what a row SAYS once it is in a list.
  const ALLOWED = new Set([
    "shared/task-day.ts",
    "shared/now-rank.ts", // labels the rows the server already bucketed (classifyTask)
  ]);
  it("no file outside shared/task-day.ts decides which day bucket a task is in", () => {
    const hits: string[] = [];
    for (const f of APP_FILES) {
      if (ALLOWED.has(f.split(path.sep).join("/"))) continue;
      const lines = code(f).split("\n");
      lines.forEach((l, i) => { for (const [re, what] of RULES) if (re.test(l)) hits.push(`${f}:${i + 1} ${what}`); });
    }
    expect(hits).toEqual([]);
  });
  it("the guard sees the shapes it bans", () => {
    const samples = [
      "tasks.filter(t => t.status !== \"done\" && t.dueDate && t.dueDate < todayStr)",
      "const d = localDayOf(t.dueDate, tz);",
      "if (String(t.completedAt || \"\").slice(0, 10) === today) n++;",
    ];
    for (const s of samples) expect(RULES.some(([re]) => re.test(s))).toBe(true);
  });
  it("every task screen reads the one hook, and the board and the chat read the one module", () => {
    for (const f of ["client/src/components/dashboard/ExecutiveBriefing.tsx", "client/src/components/hub/HubKpiStrip.tsx", "client/src/pages/tasks.tsx"]) {
      expect(read(f), f).toMatch(/\buseTaskDay\(/);
    }
    expect(read("shared/task-board.ts")).toMatch(/summarizeTaskDay\(/);
    expect(read("server/ai-engine.ts")).toMatch(/taskDayLine\(chatTaskDay\(/);
  });
});

describe("AG3 — the integrity register is current", () => {
  const register = read("docs/INTEGRITY_REGISTER.md");
  const vitestConfig = read("vitest.config.ts");

  it("every guard it names exists and runs in CI", () => {
    const named = Array.from(new Set(Array.from(register.matchAll(/`(tests\/[\w./-]+\.(?:test|dom\.test)\.tsx?)`/g)).map((m) => m[1])));
    expect(named.length).toBeGreaterThan(10);
    const missing = named.filter((t) => !fs.existsSync(path.join(ROOT, t)));
    expect(missing).toEqual([]);
    const notRun = named.filter((t) => !vitestConfig.includes(`'${t}'`) && !vitestConfig.includes(`"${t}"`));
    expect(notRun).toEqual([]);
  });

  it("every module it names exists", () => {
    const mods = Array.from(new Set(Array.from(register.matchAll(/`((?:shared|server|client\/src|scripts|migrations)\/[\w./-]+\.(?:ts|tsx|sql))`/g)).map((m) => m[1])));
    expect(mods.length).toBeGreaterThan(10);
    expect(mods.filter((m) => !fs.existsSync(path.join(ROOT, m)))).toEqual([]);
  });

  it("each category has a root cause, a safeguard and a guard", () => {
    const entries = register.split(/\n### /).slice(1);
    expect(entries.length).toBeGreaterThanOrEqual(8);
    for (const e of entries) {
      const title = e.split("\n")[0];
      expect(e, title).toMatch(/\*\*Root cause\.\*\*/);
      expect(e, title).toMatch(/\*\*Safeguard\.\*\*/);
      expect(e, title).toMatch(/\*\*Guard\.\*\*[^\n]*`tests\//);
    }
  });
});
