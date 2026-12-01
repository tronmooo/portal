// Architecture guard: test data is STRUCTURAL — an account, or a row's
// data_environment — never a name (owner, 2026-12-01: "Test and production
// data must be distinguished using reliable structural metadata and enforced
// access boundaries, not naming conventions or string matching … CI must fail
// on violations"; and "Every test account must be structurally isolated from
// real accounts, regardless of whether a request identifies itself as a
// test").
//
// It fails when:
//  1. a name-based test-data classifier comes back anywhere in client/,
//     server/, shared/ or scripts/ (TEST_PATTERNS, isTestDataRow, a
//     /^SMOKE…/ regex, a "show test data" toggle, an includeTestData switch…);
//  2. a file outside the storage layer names the data_environment column (it
//     would be a second filter — the storage read layer is the only one);
//  3. the storage layer stops wrapping its client in the filter;
//  4. a cross-account surface reads without the account flag: the AI mode
//     library is read only in server/ai-mode-library.ts, every read there is
//     either the caller's own rows or filtered by the environment, and the
//     database's report count joins account_environments;
//  5. a script signs in without asking whether the account is a test account
//     (tests/helpers/test-account.ts) — a misconfigured LIVE_EMAIL must not
//     be able to write into a real account.
import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";

const ROOT = path.resolve(__dirname, "..");
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), "utf8");

function walk(dir: string, exts = [".ts", ".tsx", ".js", ".mjs"]): string[] {
  const out: string[] = [];
  const abs = path.join(ROOT, dir);
  if (!fs.existsSync(abs)) return out;
  for (const e of fs.readdirSync(abs, { withFileTypes: true })) {
    if (e.name === "node_modules" || e.name.startsWith(".")) continue;
    const rel = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(rel, exts));
    else if (exts.some((x) => e.name.endsWith(x))) out.push(rel);
  }
  return out;
}

const PRODUCT = [...walk("client/src"), ...walk("server"), ...walk("shared"), ...walk("scripts"), ...walk("api")];

describe("1. no name-based test-data classification", () => {
  const FORBIDDEN: Array<[RegExp, string]> = [
    [/\bTEST_PATTERNS\b/, "TEST_PATTERNS"],
    [/\bisTestDataRow\b/, "isTestDataRow"],
    [/\bisTestEntity\b/, "isTestEntity"],
    [/\bexcludeTestData\b/, "excludeTestData"],
    [/showTestData/i, "a show-test-data toggle"],
    [/portol_show_test_data/, "the show-test-data preference"],
    [/\bincludeTestData\b/, "an includeTestData switch"],
    [/\bQA_PREFIX\b/, "QA_PREFIX"],
    [/\bforEnvironment\b/, "forEnvironment (a per-consumer filter)"],
    [/\bisTestData\b/, "an isTestData flag"],
    [/shared\/test-data/, "shared/test-data"],
    [/test-holdings/, "shared/test-holdings"],
    // A regex literal that recognises test data by its name.
    [/\/\^\s*\(?\s*(?:SMOKE|QA|AUDIT|TEST|W2_|EMPTYPROBE)/i, "a regex that matches a test-looking name"],
    [/\/[^/\n]*QA_TEST[^/\n]*\/[gimsuy]*/, "a QA_TEST pattern"],
  ];
  it.each(PRODUCT)("%s", (file) => {
    const src = read(file);
    for (const [re, what] of FORBIDDEN) {
      const hit = src.split("\n").findIndex((l) => re.test(l));
      expect(hit, `${file}:${hit + 1} reintroduces ${what}: test data is an account or a row's data_environment, never a name`).toBe(-1);
    }
  });

  it("the old modules are gone", () => {
    for (const f of ["shared/test-data.ts", "shared/test-holdings.ts", "client/src/lib/showTestData.ts", "scripts/cleanup-audit-test-data.ts"]) {
      expect(fs.existsSync(path.join(ROOT, f)), f).toBe(false);
    }
  });
});

describe("2. only the storage layer filters on data_environment", () => {
  // The storage layer, the module that names the column, and the schema list.
  const ALLOWED = new Set([
    "server/storage-data-environment.ts",
    "server/supabase-storage.ts",
    "server/storage.ts",
    "shared/domain/data-environment.ts",
    "shared/schema-expectations.ts",
  ]);
  it.each(PRODUCT.filter((f) => !ALLOWED.has(f)))("%s", (file) => {
    // Code, not prose: a comment may say where the filter lives.
    const isComment = (l: string) => /^\s*(\/\/|\*|\/\*)/.test(l);
    const line = read(file).split("\n").findIndex((l) => !isComment(l) && /\bdata_environment\b|DATA_ENVIRONMENT_COLUMN|dataEnvironmentOf\(/.test(l));
    expect(line, `${file}:${line + 1} reads the data_environment marker outside the storage layer — the storage read layer is the ONE filter`).toBe(-1);
  });
});

describe("3. the storage layer's client is the filtered one", () => {
  it("SupabaseStorage wraps its client in productionRowsOnly", () => {
    expect(read("server/supabase-storage.ts")).toMatch(/this\.supabase = productionRowsOnly\(getSharedSupabaseClient\(/);
  });
  it("every table the migration marks is filtered", () => {
    const sql = read("migrations/20261201_test_data_environment.sql");
    const marked = [...sql.matchAll(/ALTER TABLE public\.(\w+) ADD COLUMN IF NOT EXISTS data_environment/g)].map((m) => m[1]).sort();
    const filtered = [...read("server/storage-data-environment.ts").matchAll(/"(\w+)"/g)].map((m) => m[1]);
    expect(marked.length).toBeGreaterThan(5);
    for (const t of marked) expect(filtered, `${t} carries the marker but is not filtered`).toContain(t);
  });
});

describe("4. cross-account surfaces read the account flag", () => {
  it("the AI mode library is reached only through server/ai-mode-library.ts", () => {
    for (const f of PRODUCT.filter((x) => x.startsWith("server/") && x !== "server/ai-mode-library.ts")) {
      expect(read(f), `${f} reads the shared mode library directly`).not.toMatch(/ai_mode_library/);
    }
  });

  it("every function there that reads the library filters by environment or by the caller's own author id", () => {
    const src = read("server/ai-mode-library.ts");
    const fns = src.split(/\n(?=(?:export )?async function )/).filter((chunk) => /^(?:export )?async function /.test(chunk));
    expect(fns.length).toBeGreaterThanOrEqual(5);
    for (const fn of fns) {
      if (!/from\(LIBRARY_TABLE\)[\s\S]*?\.select\(/.test(fn) && !/visibleEntry\(/.test(fn)) continue;
      const name = /async function (\w+)/.exec(fn)![1];
      const scoped = /ENV_COLUMN/.test(fn) || /visibleEntry\(/.test(fn) || /"author_id", userId/.test(fn);
      expect(scoped, `${name} reads ai_mode_library without the environment (or the caller's own author id)`).toBe(true);
    }
    // listing others' entries is filtered by the environment
    expect(src).toMatch(/q = q\.eq\(ENV_COLUMN, env\)/);
  });

  it("the database's report count only counts reporters of the entry's environment", () => {
    const sql = read("migrations/20261201_test_data_environment.sql");
    const fn = /CREATE OR REPLACE FUNCTION public\.ai_mode_library_report[\s\S]*?END \$\$;/.exec(sql)?.[0] ?? "";
    expect(fn).toMatch(/account_environments/);
    expect(fn).toMatch(/author_environment/);
  });

  it("outbound doors check the account: e-mail and a live bank connection", () => {
    const routes = read("server/routes.ts");
    const email = routes.slice(routes.indexOf('"/api/documents/:id/send-email"'));
    expect(email.indexOf("isTestAccount(")).toBeGreaterThan(-1);
    expect(email.indexOf("isTestAccount(")).toBeLessThan(email.indexOf("api.resend.com"));
    const fin = read("server/finance-routes.ts");
    const session = fin.slice(fin.indexOf('"/api/finance/connections/session"'));
    expect(session.indexOf("isTestAccount(")).toBeGreaterThan(-1);
    expect(session.indexOf("isTestAccount(")).toBeLessThan(session.indexOf("sessions.create"));
  });
});

describe("5. every script that signs in asks whether it is a test account first", () => {
  const SIGN_IN = /signInWithPassword\(|\/auth\/signin|auth\/v1\/token|input-signin-password/;
  const CHECKS = /\brequireTestAccount\(|\brequireLiveTestAccount\(|\bsignInTestAccount\(/;
  // Files that sign in but cannot write into a real account, each with why.
  const EXEMPT: Record<string, string> = {
    "tests/helpers/test-account.ts": "the helper itself",
    "tests/test-data-structural-guard.test.ts": "this guard (patterns only)",
    "tests/auth-rate-limit-shared.test.ts": "a unit test over a fake auth client",
    "tests/password-reset-link-session.test.ts": "reads server source; signs nobody in",
    "tests/integrity/scenarios/accounts.ts": "isolated stack only (isolatedOnly): signs up throwaway accounts there",
    "tests/integrity/scenarios/resilience.ts": "intercepts the browser's token refresh; no sign-in of its own",
    "tests/integrity/scenarios/ui-profiles.ts": "re-signs in the run's own account, already verified by the framework",
    "tests/live-profile-account-workflows-check.ts": "signs in only with wrong or missing passwords (refused); writes through api(), which verifies",
    "scripts/monitor/probe.ts": "a read-only uptime probe: it makes no write",
  };
  const files = [...walk("tests"), ...walk("scripts")];
  it.each(files.filter((f) => SIGN_IN.test(read(f))))("%s", (file) => {
    if (EXEMPT[file]) return;
    expect(CHECKS.test(read(file)), `${file} signs in without requireTestAccount / requireLiveTestAccount (tests/helpers/test-account.ts)`).toBe(true);
  });

  it("the shared sign-in helpers check, and every harness request is marked", () => {
    const api = read("tests/smoke/fixture/api.ts");
    expect(api).toMatch(/await requireTestAccount\(data\.session\.access_token/);
    expect(api).toMatch(/const marked = withTestRunHeader\(init\)/);
    expect(read("tests/integrity/framework.ts")).toMatch(/await requireTestAccount\(/);
    expect(read("tests/helpers/live-browser.ts")).toMatch(/await requireLiveTestAccount\(/);
  });
});
