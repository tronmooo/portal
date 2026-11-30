// The migration pipeline's runner (.github/workflows/db-migrations.yml).
//
//   npx tsx scripts/db/migrate.ts plan              # what is pending, and each one's lane
//   npx tsx scripts/db/migrate.ts apply --lane routine    # apply pending routine migrations, in order
//   npx tsx scripts/db/migrate.ts apply --lane approval   # (approved run) apply the rest, in order
//   npx tsx scripts/db/migrate.ts verify            # isolated database: apply all, then re-run each (must be re-runnable)
//   npx tsx scripts/db/migrate.ts status            # fails while a routine migration is still pending
//
// The database is DATABASE_URL. Production's comes from the protected GitHub
// environment secret SUPABASE_DB_URL and is never printed.
//
// Which files: migrations/ files at or after PIPELINE_CUTOFF_VERSION
// (scripts/db/migration-safety.ts). "Applied" is a row in Supabase's own
// ledger, supabase_migrations.schema_migrations, named after the file — the
// same ledger the Supabase dashboard, list_migrations and the Project Status
// page read.
//
// Each migration runs in ONE transaction: an advisory lock, the security
// findings (scripts/db/security-findings.ts) read before, the file, the
// findings read after, the ledger row. A new finding the file does not allow,
// or any error, rolls the whole migration back. Migrations are applied in
// file order and the run stops at the first one its lane may not apply, so a
// later migration never lands before an earlier one.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import {
  classifyMigration,
  describeLane,
  isPipelineMigration,
  ledgerNamesFor,
  migrationName,
  sortMigrations,
  type Classification,
  type Lane,
} from "./migration-safety";
import { securityFindingsSql } from "./security-findings";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const DIR = process.env.MIGRATIONS_DIR || path.join(ROOT, "migrations");
const REPORT_DIR = path.join(ROOT, "test-results", "db-migrations");
const CREATED_BY = process.env.MIGRATION_CREATED_BY || "github-actions:db-migrations";

type Mode = "plan" | "apply" | "verify" | "status";
const mode = process.argv[2] as Mode;
const laneArg = (() => {
  const i = process.argv.indexOf("--lane");
  return (i > 0 ? process.argv[i + 1] : "routine") as Lane;
})();
if (!["plan", "apply", "verify", "status"].includes(mode)) {
  console.error("usage: migrate.ts plan|apply|verify|status [--lane routine|approval]");
  process.exit(2);
}
if (!["routine", "approval"].includes(laneArg)) {
  console.error("--lane must be routine or approval");
  process.exit(2);
}

interface Item {
  file: string;
  name: string;
  sql: string;
  cls: Classification;
  applied: boolean;
}

interface Outcome {
  name: string;
  lane: Lane;
  result: "applied" | "already applied" | "waiting for approval" | "refused" | "failed" | "pending" | "re-run ok" | "re-run failed";
  detail?: string;
  newFindings?: string[];
  allowedFindings?: string[];
}

const outcomes: Outcome[] = [];

function lanesAllowed(lane: Lane): Lane[] {
  return lane === "approval" ? ["routine", "approval"] : ["routine"];
}

function clientFor(url: string): pg.Client {
  const host = (() => {
    try { return new URL(url).hostname; } catch { return ""; }
  })();
  const local = host === "127.0.0.1" || host === "localhost" || host === "";
  return new pg.Client({
    connectionString: url,
    // Supabase's pooler requires TLS. Its certificate is signed by Supabase's
    // own root, which Node does not carry, so the channel is encrypted but the
    // certificate chain is not verified (libpq's sslmode=require).
    ssl: local ? undefined : { rejectUnauthorized: false },
    application_name: "portol-db-migrations",
    statement_timeout: 15 * 60 * 1000,
  });
}

function redact(s: string): string {
  return s.replace(/postgres(?:ql)?:\/\/[^@\s]+@/gi, "postgres://***@");
}

async function hasStorageSchema(db: pg.Client): Promise<boolean> {
  const r = await db.query("select to_regclass('storage.buckets') is not null as ok");
  return r.rows[0].ok === true;
}

async function ensureLedger(db: pg.Client, create: boolean): Promise<void> {
  const r = await db.query("select to_regclass('supabase_migrations.schema_migrations') is not null as ok");
  if (r.rows[0].ok) return;
  if (!create) throw new Error("supabase_migrations.schema_migrations does not exist on this database");
  await db.query(`create schema if not exists supabase_migrations;
    create table if not exists supabase_migrations.schema_migrations (
      version text primary key, statements text[], name text, created_by text, idempotency_key text, rollback text[])`);
}

async function ledgerNames(db: pg.Client): Promise<Set<string>> {
  const r = await db.query("select name from supabase_migrations.schema_migrations where name is not null");
  return new Set(r.rows.map((x: { name: string }) => x.name));
}

function loadItems(applied: Set<string>): Item[] {
  const files = sortMigrations(fs.readdirSync(DIR).filter((f) => f.endsWith(".sql") && isPipelineMigration(f)));
  return files.map((f) => {
    const sql = fs.readFileSync(path.join(DIR, f), "utf8");
    return {
      file: path.join(DIR, f),
      name: migrationName(f),
      sql,
      cls: classifyMigration(sql),
      applied: ledgerNamesFor(f).some((n) => applied.has(n)),
    };
  });
}

async function findings(db: pg.Client, storage: boolean): Promise<Map<string, string>> {
  const r = await db.query(securityFindingsSql(storage));
  return new Map(r.rows.map((x: { key: string; detail: string }) => [x.key, x.detail]));
}

async function nextVersion(db: pg.Client): Promise<string> {
  const now = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  let v = Number(`${now.getUTCFullYear()}${p(now.getUTCMonth() + 1)}${p(now.getUTCDate())}${p(now.getUTCHours())}${p(now.getUTCMinutes())}${p(now.getUTCSeconds())}`);
  const r = await db.query("select max(version) as max from supabase_migrations.schema_migrations where version ~ '^[0-9]{14}$'");
  const max = Number(r.rows[0].max || 0);
  if (v <= max) v = max + 1;
  return String(v);
}

/** Runs one migration in one transaction. `record` writes the ledger row and
 *  commits; otherwise (a re-run check) it is rolled back. */
async function runOne(db: pg.Client, it: Item, storage: boolean, record: boolean): Promise<{ ok: true; allowed: string[] } | { ok: false; error: string; newFindings?: string[] }> {
  await db.query("begin");
  try {
    await db.query("select pg_advisory_xact_lock(hashtext('portol-db-migrations'))");
    await db.query("set local lock_timeout = '10s'");
    const before = await findings(db, storage);
    await db.query(it.sql);
    const after = await findings(db, storage);
    const introduced = [...after.keys()].filter((k) => !before.has(k));
    const notAllowed = introduced.filter((k) => !it.cls.allow.includes(k));
    if (notAllowed.length) {
      await db.query("rollback");
      return { ok: false, error: "the migration introduced security finding(s) it does not allow", newFindings: notAllowed.map((k) => `${k} — ${after.get(k)}`) };
    }
    if (record) {
      const version = await nextVersion(db);
      await db.query(
        "insert into supabase_migrations.schema_migrations (version, name, statements, created_by) values ($1, $2, $3, $4)",
        [version, it.name, [it.sql], CREATED_BY],
      );
      await db.query("commit");
    } else {
      await db.query("rollback");
    }
    return { ok: true, allowed: introduced };
  } catch (e) {
    try { await db.query("rollback"); } catch { /* connection gone */ }
    const err = e as { message?: string; position?: string; where?: string };
    return { ok: false, error: redact([err.message, err.where].filter(Boolean).join(" — ")) };
  }
}

function writeReport(title: string, items: Item[], footer: string[]): void {
  fs.mkdirSync(REPORT_DIR, { recursive: true });
  fs.writeFileSync(path.join(REPORT_DIR, `${mode}.json`), JSON.stringify({ mode, lane: laneArg, outcomes, at: new Date().toISOString() }, null, 2));
  const lines: string[] = [`## ${title}`, ""];
  if (!outcomes.length) lines.push("No pipeline migrations are pending.");
  for (const o of outcomes) {
    const it = items.find((x) => x.name === o.name);
    lines.push(`- **${o.name}** — ${o.result} · ${describeLane(o.lane)}${o.detail ? ` · ${o.detail}` : ""}`);
    if (it && o.lane !== "routine" && !o.result.startsWith("re-run")) {
      const seen = new Set<string>();
      for (const r of it.cls.reasons.filter((x) => x.lane !== "routine")) {
        const line = `  - ${r.lane}: ${r.rule} — ${r.detail}`;
        if (!seen.has(line)) { seen.add(line); lines.push(line); }
      }
    }
    for (const f of o.newFindings ?? []) lines.push(`  - new security finding: ${f}`);
    for (const f of o.allowedFindings ?? []) lines.push(`  - allowed security finding (named by the file): ${f}`);
  }
  lines.push("", ...footer);
  const md = lines.join("\n") + "\n";
  fs.writeFileSync(path.join(REPORT_DIR, `${mode}.md`), md);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, md);
  console.log(md);
}

function setOutput(key: string, value: string): void {
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `${key}=${value.replace(/\n/g, " ")}\n`);
}

async function main(): Promise<number> {
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error("DATABASE_URL is not set (production: the SUPABASE_DB_URL secret of the GitHub environment).");
    return 2;
  }
  const db = clientFor(url);
  db.on("notice", (n) => console.log(`  notice: ${n.message}`));
  await db.connect();
  try {
    await ensureLedger(db, mode === "verify");
    const storage = await hasStorageSchema(db);
    const items = loadItems(await ledgerNames(db));
    const pending = items.filter((i) => !i.applied);
    const refused = pending.filter((i) => i.cls.lane === "refused");

    if (mode === "plan" || mode === "status") {
      for (const it of pending) outcomes.push({ name: it.name, lane: it.cls.lane, result: it.cls.lane === "refused" ? "refused" : "pending" });
      const routinePrefix = (() => { let n = 0; for (const it of pending) { if (it.cls.lane !== "routine") break; n++; } return n; })();
      setOutput("pending", pending.map((i) => i.name).join(","));
      setOutput("needs_approval", pending.filter((i) => i.cls.lane === "approval").map((i) => i.name).join(","));
      setOutput("refused", refused.map((i) => i.name).join(","));
      writeReport(mode === "plan" ? "Database migrations: plan" : "Database migrations: production status", items, [
        `${items.length - pending.length} of ${items.length} pipeline migration(s) are recorded in production's ledger.`,
      ]);
      if (mode === "status") return pending.some((i) => i.cls.lane === "routine") && routinePrefix > 0 ? 1 : 0;
      return refused.length ? 1 : 0;
    }

    if (refused.length) {
      for (const it of refused) outcomes.push({ name: it.name, lane: "refused", result: "refused", detail: it.cls.reasons.filter((r) => r.lane === "refused").map((r) => r.detail).join("; ") });
      writeReport("Database migrations: refused", items, ["Nothing was applied: fix the refused file(s) first."]);
      return 1;
    }

    if (mode === "apply") {
      const allowed = lanesAllowed(laneArg);
      const waiting: string[] = [];
      let failed = false;
      for (const it of pending) {
        if (failed || waiting.length || !allowed.includes(it.cls.lane)) {
          // stop at the first one this lane may not apply: order is kept
          outcomes.push({ name: it.name, lane: it.cls.lane, result: failed ? "pending" : "waiting for approval" });
          if (!failed) waiting.push(it.name);
          continue;
        }
        console.log(`applying ${it.name} (${it.cls.lane})`);
        const r = await runOne(db, it, storage, true);
        if (r.ok) outcomes.push({ name: it.name, lane: it.cls.lane, result: "applied", allowedFindings: r.allowed });
        else { outcomes.push({ name: it.name, lane: it.cls.lane, result: "failed", detail: r.error, newFindings: r.newFindings }); failed = true; }
      }
      setOutput("applied", outcomes.filter((o) => o.result === "applied").map((o) => o.name).join(","));
      setOutput("waiting", waiting.join(","));
      setOutput("failed", outcomes.filter((o) => o.result === "failed").map((o) => o.name).join(","));
      writeReport(`Database migrations: apply (${laneArg} lane)`, items, [
        waiting.length ? `Waiting for the owner's approval: ${waiting.join(", ")} (and everything after it, to keep the order).` : "",
      ]);
      return failed ? 1 : 0;
    }

    // verify: the isolated database — every pending migration, then each again
    let failed = false;
    for (const it of pending) {
      console.log(`isolated: applying ${it.name} (${it.cls.lane})`);
      const r = await runOne(db, it, storage, true);
      if (r.ok) outcomes.push({ name: it.name, lane: it.cls.lane, result: "applied", allowedFindings: r.allowed });
      else { outcomes.push({ name: it.name, lane: it.cls.lane, result: "failed", detail: r.error, newFindings: r.newFindings }); failed = true; break; }
    }
    if (!failed) {
      for (const it of pending) {
        const r = await runOne(db, it, storage, false);
        outcomes.push({ name: `${it.name}`, lane: it.cls.lane, result: r.ok ? "re-run ok" : "re-run failed", detail: r.ok ? "applying it a second time succeeds" : `a pipeline migration must be re-runnable: ${r.error}` });
        if (!r.ok) failed = true;
      }
    }
    writeReport("Database migrations: isolated database", items, [
      failed ? "FAILED: nothing may be applied to production until this passes." : "PASS: every pending migration applies cleanly to the isolated copy of production's schema, adds no unallowed security finding, and can be re-run.",
    ]);
    return failed ? 1 : 0;
  } finally {
    await db.end();
  }
}

main().then((code) => process.exit(code)).catch((e) => {
  console.error(redact(String(e?.stack || e)));
  process.exit(1);
});
