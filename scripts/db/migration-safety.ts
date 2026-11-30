// The database migration pipeline's safety rules (owner, 2026-11-30: "For
// routine, non-destructive database migrations, automatically … apply …
// Preserve approval requirements for destructive SQL, irreversible changes,
// changes to existing customer data, and security-sensitive operations").
//
// Pure: no database, no file system. `classifyMigration` reads one migration
// file's SQL and says which lane it takes:
//
//   routine   — additive and reversible: applied by the pipeline on its own.
//   approval  — destructive, changes existing rows, or touches security
//               (SECURITY DEFINER, grants, policies on existing tables,
//               Supabase-managed schemas…): applied only after the owner
//               approves the GitHub deployment (environment
//               `production-db-approval`).
//   refused   — cannot be applied safely by the pipeline at all (a new public
//               table without row-level security, a statement that cannot run
//               inside a transaction, its own BEGIN/COMMIT…). The run fails and
//               nothing is applied.
//
// The classifier fails CLOSED: a statement it does not recognise needs
// approval. Its guard is tests/db-migration-safety.test.ts. The runner
// (scripts/db/migrate.ts) adds the runtime check: each migration runs in one
// transaction with the security findings read before and after, and any new
// finding the file does not name in `-- pipeline-allow:` rolls it back.

export type Lane = "routine" | "approval" | "refused";

export interface Reason {
  lane: Lane;
  rule: string;
  detail: string;
  statement: string;
}

export interface Classification {
  lane: Lane;
  reasons: Reason[];
  /** Security finding keys the file says it introduces on purpose. */
  allow: string[];
  statements: number;
  createdTables: string[];
}

/** Files in migrations/ whose version (the digits before the first "_",
 *  padded to 14) is at or after this are the pipeline's. Older files were
 *  applied by hand over the years under other names and are never re-run. */
export const PIPELINE_CUTOFF_VERSION = "20261130000000";

export function migrationVersion(file: string): string | null {
  const base = file.replace(/^.*\//, "");
  const m = /^(\d{8,14})_[a-z0-9_]+\.sql$/i.exec(base);
  if (!m) return null;
  return m[1].padEnd(14, "0");
}

export function migrationName(file: string): string {
  return file.replace(/^.*\//, "").replace(/\.sql$/i, "");
}

export function isPipelineMigration(file: string): boolean {
  const v = migrationVersion(file);
  return v !== null && v >= PIPELINE_CUTOFF_VERSION;
}

/** Ledger names that mean "this file was applied": its own name, or the name
 *  without its date prefix (what Supabase's apply_migration records). */
export function ledgerNamesFor(file: string): string[] {
  const n = migrationName(file);
  return [n, n.replace(/^\d{8,14}_/, "")];
}

export function sortMigrations(files: string[]): string[] {
  return [...files].sort((a, b) => {
    const va = migrationVersion(a) ?? "";
    const vb = migrationVersion(b) ?? "";
    return va === vb ? migrationName(a).localeCompare(migrationName(b)) : va.localeCompare(vb);
  });
}

// ── Splitting ────────────────────────────────────────────────────────────────

export interface Statement {
  /** As written (comments kept), trimmed. */
  text: string;
  /** Comments removed, string and dollar-quoted contents blanked, whitespace
   *  collapsed, upper-cased: what the rules read. */
  code: string;
  /** The contents of each dollar-quoted block, in order (function / DO bodies). */
  bodies: string[];
}

/** Splits SQL into statements at top-level semicolons, honouring comments,
 *  quotes, quoted identifiers and dollar quotes. */
export function splitStatements(sql: string): Statement[] {
  const out: Statement[] = [];
  let text = "";
  let code = "";
  let bodies: string[] = [];
  let i = 0;
  const flush = () => {
    const t = text.trim();
    const c = code.replace(/\s+/g, " ").trim().toUpperCase();
    if (c) out.push({ text: t, code: c, bodies });
    text = "";
    code = "";
    bodies = [];
  };
  while (i < sql.length) {
    const ch = sql[i];
    const next = sql[i + 1];
    if (ch === "-" && next === "-") {
      const end = sql.indexOf("\n", i);
      const stop = end === -1 ? sql.length : end;
      text += sql.slice(i, stop);
      code += " ";
      i = stop;
      continue;
    }
    if (ch === "/" && next === "*") {
      let depth = 1;
      let j = i + 2;
      while (j < sql.length && depth > 0) {
        if (sql[j] === "/" && sql[j + 1] === "*") { depth++; j += 2; continue; }
        if (sql[j] === "*" && sql[j + 1] === "/") { depth--; j += 2; continue; }
        j++;
      }
      text += sql.slice(i, j);
      code += " ";
      i = j;
      continue;
    }
    if (ch === "'" ) {
      let j = i + 1;
      while (j < sql.length) {
        if (sql[j] === "'" && sql[j + 1] === "'") { j += 2; continue; }
        if (sql[j] === "'") break;
        j++;
      }
      const lit = sql.slice(i, j + 1);
      text += lit;
      // keep short literals readable for the rules (e.g. 'tutorial-studio')
      code += lit.length <= 80 ? lit : "'…'";
      i = j + 1;
      continue;
    }
    if (ch === '"') {
      const j = sql.indexOf('"', i + 1);
      const stop = j === -1 ? sql.length : j + 1;
      const ident = sql.slice(i, stop);
      text += ident;
      code += ident.replace(/"/g, "").replace(/\s+/g, "_");
      i = stop;
      continue;
    }
    if (ch === "$") {
      const m = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i));
      if (m) {
        const tag = m[0];
        const end = sql.indexOf(tag, i + tag.length);
        const stop = end === -1 ? sql.length : end + tag.length;
        const body = sql.slice(i + tag.length, end === -1 ? sql.length : end);
        bodies.push(body);
        text += sql.slice(i, stop);
        code += " $BODY$ ";
        i = stop;
        continue;
      }
    }
    if (ch === ";") {
      text += ch;
      flush();
      i++;
      continue;
    }
    text += ch;
    code += ch;
    i++;
  }
  flush();
  return out;
}

// ── Rules ────────────────────────────────────────────────────────────────────

const MANAGED_SCHEMAS = /^(AUTH|STORAGE|VAULT|CRON|REALTIME|EXTENSIONS|GRAPHQL|GRAPHQL_PUBLIC|PGSODIUM|PGSODIUM_MASKS|NET|SUPABASE_[A-Z_]+|PG_CATALOG|INFORMATION_SCHEMA)\./;

const IDENT = String.raw`(?:[A-Z_][A-Z0-9_$]*\.)?[A-Z_][A-Z0-9_$]*`;

function qualify(name: string): string {
  const n = name.trim().toUpperCase();
  return n.includes(".") ? n : `PUBLIC.${n}`;
}

function firstMatch(re: RegExp, s: string): string | null {
  const m = re.exec(s);
  return m ? m[1] : null;
}

const RANK: Record<Lane, number> = { routine: 0, approval: 1, refused: 2 };

export function worstLane(a: Lane, b: Lane): Lane {
  return RANK[a] >= RANK[b] ? a : b;
}

/** Statements inside a DO body that change something. A DO block that only
 *  checks (IF … RAISE) is routine; one that writes is not. */
const DO_WRITES = /\b(INSERT|UPDATE|DELETE|TRUNCATE|MERGE|COPY|DROP|ALTER|GRANT|CREATE|COMMENT|SECURITY\s+DEFINER)\b/;

export function classifyMigration(sql: string): Classification {
  const statements = splitStatements(sql);
  const reasons: Reason[] = [];
  const allow = Array.from(sql.matchAll(/^\s*--\s*pipeline-allow:\s*(\S+)/gim)).map((m) => m[1]);

  const createdTables = new Set<string>();
  const createdTriggers = new Set<string>(); // "NAME ON TABLE"
  const createdPolicies = new Set<string>(); // "NAME ON TABLE"
  const createdIndexes = new Set<string>();
  const createdViews = new Set<string>();
  const rlsEnabled = new Set<string>();

  for (const s of statements) {
    const c = s.code;
    let m: RegExpExecArray | null;
    if ((m = new RegExp(String.raw`^CREATE (?:UNLOGGED )?TABLE (?:IF NOT EXISTS )?(${IDENT})`).exec(c))) createdTables.add(qualify(m[1]));
    if ((m = new RegExp(String.raw`^CREATE (?:OR REPLACE )?(?:CONSTRAINT )?TRIGGER (${IDENT}) .*? ON (${IDENT})`).exec(c))) createdTriggers.add(`${m[1]} ON ${qualify(m[2])}`);
    if ((m = new RegExp(String.raw`^CREATE POLICY (${IDENT}) ON (${IDENT})`).exec(c))) createdPolicies.add(`${m[1]} ON ${qualify(m[2])}`);
    if ((m = new RegExp(String.raw`^CREATE (?:UNIQUE )?INDEX (?:IF NOT EXISTS )?(${IDENT})`).exec(c))) createdIndexes.add(qualify(m[1]));
    if ((m = new RegExp(String.raw`^CREATE (?:OR REPLACE )?VIEW (${IDENT})`).exec(c))) createdViews.add(qualify(m[1]));
    if ((m = new RegExp(String.raw`^ALTER TABLE (?:ONLY )?(?:IF EXISTS )?(${IDENT}) ENABLE ROW LEVEL SECURITY`).exec(c))) rlsEnabled.add(qualify(m[1]));
  }

  const add = (lane: Lane, rule: string, detail: string, s: Statement) =>
    reasons.push({ lane, rule, detail, statement: s.text.length > 240 ? `${s.text.slice(0, 240)}…` : s.text });

  const managed = (target: string | null, s: Statement) => {
    if (target && MANAGED_SCHEMAS.test(qualify(target))) {
      add("approval", "managed-schema", `changes ${target.toLowerCase()} in a Supabase-managed schema`, s);
      return true;
    }
    return false;
  };

  for (const s of statements) {
    const c = s.code;
    const target = (re: string) => firstMatch(new RegExp(re), c);

    // Transaction control and statements that cannot run inside one.
    if (/^(BEGIN|START TRANSACTION|COMMIT|END|ROLLBACK|SAVEPOINT|RELEASE)\b/.test(c)) {
      add("refused", "transaction-control", "the pipeline wraps each migration in its own transaction; remove BEGIN/COMMIT", s);
      continue;
    }
    if (/\bCONCURRENTLY\b/.test(c) || /^(VACUUM|REINDEX|CLUSTER)\b/.test(c) || /^ALTER SYSTEM\b/.test(c) || /^CREATE DATABASE\b/.test(c)) {
      add("refused", "non-transactional", "cannot run inside a transaction; apply it by hand with the owner", s);
      continue;
    }
    if (/^(SET|RESET) (LOCAL )?(ROLE|SESSION AUTHORIZATION)\b/.test(c)) {
      add("refused", "role-switch", "a migration may not switch roles", s);
      continue;
    }
    if (/^SET (LOCAL )?(LOCK_TIMEOUT|STATEMENT_TIMEOUT|CHECK_FUNCTION_BODIES|CLIENT_MIN_MESSAGES|SEARCH_PATH)\b/.test(c)) continue;
    if (/^(NOTIFY PGRST|ANALYZE)\b/.test(c)) continue;
    if (/^COMMENT ON\b/.test(c)) continue;

    // Tables
    if (/^CREATE (UNLOGGED )?TABLE\b/.test(c)) {
      const t = target(String.raw`^CREATE (?:UNLOGGED )?TABLE (?:IF NOT EXISTS )?(${IDENT})`);
      if (managed(t, s)) continue;
      if (/ AS (SELECT|TABLE|WITH)\b/.test(c)) { add("approval", "copies-data", "CREATE TABLE … AS copies existing rows", s); continue; }
      if (t && qualify(t).startsWith("PUBLIC.") && !rlsEnabled.has(qualify(t))) {
        add("refused", "table-without-rls", `${t.toLowerCase()} is a new public table with no ALTER TABLE … ENABLE ROW LEVEL SECURITY in this file`, s);
      }
      continue;
    }
    if (/^ALTER TABLE\b/.test(c)) {
      const t = target(String.raw`^ALTER TABLE (?:ONLY )?(?:IF EXISTS )?(${IDENT})`);
      if (managed(t, s)) continue;
      const own = t !== null && createdTables.has(qualify(t));
      if (/ DISABLE ROW LEVEL SECURITY| NO FORCE ROW LEVEL SECURITY/.test(c)) { add("approval", "rls-off", "turns row-level security off", s); continue; }
      if (own) continue;
      const clauses = c.replace(new RegExp(String.raw`^ALTER TABLE (?:ONLY )?(?:IF EXISTS )?${IDENT} `), "").split(/,(?![^()]*\))/).map((x) => x.trim());
      for (const cl of clauses) {
        if (/^(ADD COLUMN|ADD CONSTRAINT|ADD (IF NOT EXISTS )?[A-Z_]|ENABLE ROW LEVEL SECURITY|FORCE ROW LEVEL SECURITY|VALIDATE CONSTRAINT|ENABLE (ALWAYS )?TRIGGER)/.test(cl)
            && !/^ADD (UNIQUE|PRIMARY KEY|CHECK|FOREIGN KEY|EXCLUDE)\b/.test(cl)) {
          continue;
        }
        if (/^ADD (UNIQUE|PRIMARY KEY|CHECK|FOREIGN KEY|EXCLUDE)\b/.test(cl)) continue; // a constraint: refuses bad rows, changes none
        if (/^ALTER (COLUMN )?[A-Z_]+ (SET DEFAULT|SET NOT NULL|SET STATISTICS)/.test(cl)) continue;
        if (/^ALTER (COLUMN )?[A-Z_]+ (SET DATA )?TYPE\b/.test(cl)) { add("approval", "column-type", "changes a column's type (rewrites existing rows)", s); continue; }
        if (/^DROP\b/.test(cl)) { add("approval", "destructive", "drops part of an existing table", s); continue; }
        if (/^RENAME\b/.test(cl)) { add("approval", "rename", "renames part of an existing table (running code still uses the old name)", s); continue; }
        if (/^OWNER TO\b/.test(cl)) { add("approval", "ownership", "changes a table's owner", s); continue; }
        if (/^DISABLE TRIGGER\b/.test(cl)) { add("approval", "trigger-off", "switches a trigger off", s); continue; }
        add("approval", "unrecognised", `ALTER TABLE clause not on the routine list: ${cl.slice(0, 80)}`, s);
      }
      continue;
    }

    // Indexes
    if (/^CREATE (UNIQUE )?INDEX\b/.test(c)) {
      const on = target(String.raw` ON (?:ONLY )?(${IDENT})`);
      managed(on, s);
      continue;
    }

    // Functions
    if (/^CREATE (OR REPLACE )?(FUNCTION|PROCEDURE)\b/.test(c)) {
      const f = target(String.raw`^CREATE (?:OR REPLACE )?(?:FUNCTION|PROCEDURE) (${IDENT})`);
      if (managed(f, s)) continue;
      if (/\bSECURITY DEFINER\b/.test(c)) {
        if (!/\bSET SEARCH_PATH\b/.test(c)) {
          add("refused", "definer-without-search-path", `${(f ?? "function").toLowerCase()} is SECURITY DEFINER with no SET search_path`, s);
        } else {
          add("approval", "security-definer", `${(f ?? "function").toLowerCase()} runs with its owner's rights (SECURITY DEFINER)`, s);
        }
      }
      continue;
    }

    // Triggers
    if (/^CREATE (OR REPLACE )?(CONSTRAINT )?TRIGGER\b/.test(c)) {
      const on = target(String.raw` ON (${IDENT})`);
      managed(on, s);
      continue;
    }

    // Policies
    if (/^CREATE POLICY\b/.test(c)) {
      const on = target(String.raw`^CREATE POLICY ${IDENT} ON (${IDENT})`);
      if (managed(on, s)) continue;
      if (/\b(USING|WITH CHECK) \( ?TRUE ?\)/.test(c)) { add("approval", "open-policy", "a policy that lets every row through (USING (true))", s); continue; }
      if (on && !createdTables.has(qualify(on))) add("approval", "policy-existing-table", `changes who can reach rows of the existing table ${on.toLowerCase()}`, s);
      continue;
    }
    if (/^ALTER POLICY\b/.test(c)) { add("approval", "policy-change", "changes an existing policy", s); continue; }
    if (/^ALTER TABLE\b.* ROW LEVEL SECURITY/.test(c)) continue;

    // Views
    if (/^CREATE (OR REPLACE )?VIEW\b/.test(c)) {
      const v = target(String.raw`^CREATE (?:OR REPLACE )?VIEW (${IDENT})`);
      if (managed(v, s)) continue;
      if (!/SECURITY_INVOKER ?= ?(TRUE|ON)/.test(c)) add("approval", "view-bypasses-rls", "a view without security_invoker reads past row-level security", s);
      continue;
    }
    if (/^CREATE MATERIALIZED VIEW\b/.test(c)) { add("approval", "materialized-view", "a materialized view reads past row-level security", s); continue; }

    // Other additive objects
    if (/^CREATE (SEQUENCE|TYPE|DOMAIN)\b/.test(c)) continue;
    if (/^ALTER TYPE \S+ ADD VALUE\b/.test(c)) continue;

    // Privileges
    if (/^REVOKE\b/.test(c)) continue;
    if (/^GRANT\b/.test(c)) {
      if (/ TO SERVICE_ROLE ?$/.test(c)) continue;
      add("approval", "grant", "grants a privilege to a client role", s);
      continue;
    }
    if (/^(CREATE|ALTER|DROP) ROLE\b|^ALTER DEFAULT PRIVILEGES\b|^ALTER (FUNCTION|PROCEDURE|SCHEMA|DATABASE|SEQUENCE|VIEW|INDEX)\b|^CREATE (SCHEMA|EXTENSION|RULE|EVENT TRIGGER|PUBLICATION|SUBSCRIPTION|SERVER|FOREIGN)\b|^ALTER EXTENSION\b/.test(c)) {
      add("approval", "security-sensitive", c.split(" ").slice(0, 3).join(" ").toLowerCase(), s);
      continue;
    }

    // Drops
    if (/^DROP\b/.test(c)) {
      let m: RegExpExecArray | null;
      if ((m = new RegExp(String.raw`^DROP TRIGGER (?:IF EXISTS )?(${IDENT}) ON (${IDENT})`).exec(c)) && createdTriggers.has(`${m[1]} ON ${qualify(m[2])}`)) continue;
      if ((m = new RegExp(String.raw`^DROP POLICY (?:IF EXISTS )?(${IDENT}) ON (${IDENT})`).exec(c))) {
        const key = `${m[1]} ON ${qualify(m[2])}`;
        if (createdPolicies.has(key) && createdTables.has(qualify(m[2]))) continue;
        if (managed(m[2], s)) continue;
        add("approval", createdPolicies.has(key) ? "policy-existing-table" : "destructive", `replaces or removes policy ${m[1].toLowerCase()} on ${m[2].toLowerCase()}`, s);
        continue;
      }
      if ((m = new RegExp(String.raw`^DROP INDEX (?:IF EXISTS )?(${IDENT})`).exec(c)) && createdIndexes.has(qualify(m[1]))) continue;
      if ((m = new RegExp(String.raw`^DROP VIEW (?:IF EXISTS )?(${IDENT})`).exec(c)) && createdViews.has(qualify(m[1]))) continue;
      add("approval", "destructive", `drops: ${c.split(" ").slice(0, 4).join(" ").toLowerCase()}`, s);
      continue;
    }
    if (/^TRUNCATE\b/.test(c)) { add("approval", "destructive", "removes every row of a table", s); continue; }

    // Data
    if (/^(WITH\b.*\b)?(INSERT|UPDATE|DELETE|MERGE)\b/.test(c) || /^COPY\b/.test(c)) {
      const t = target(String.raw`\b(?:INSERT INTO|UPDATE|DELETE FROM|MERGE INTO|COPY) (?:ONLY )?(${IDENT})`);
      if (managed(t, s)) continue;
      if (/^INSERT\b/.test(c) && t && createdTables.has(qualify(t))) continue; // seeding a table this file creates
      add("approval", /\bDELETE\b/.test(c) ? "destructive" : "data-change", `changes existing rows${t ? ` of ${t.toLowerCase()}` : ""}`, s);
      continue;
    }
    if (/^SELECT\b/.test(c)) { add("approval", "select-call", "a top-level SELECT can call functions with side effects", s); continue; }

    // DO blocks: a check is routine, a write is not, dynamic SQL needs eyes.
    if (/^DO\b/.test(c)) {
      const body = s.bodies.join("\n").toUpperCase().replace(/--[^\n]*/g, " ");
      if (/\bEXECUTE\b/.test(body)) { add("approval", "dynamic-sql", "a DO block that runs dynamic SQL (EXECUTE)", s); continue; }
      const w = DO_WRITES.exec(body);
      if (w) {
        const lane: Lane = "approval";
        const rule = /DELETE|TRUNCATE|DROP/.test(w[1]) ? "destructive" : /INSERT|UPDATE|MERGE|COPY/.test(w[1]) ? "data-change" : "security-sensitive";
        add(lane, rule, `a DO block that runs ${w[1]}`, s);
      }
      continue;
    }

    add("approval", "unrecognised", `not on the routine list: ${c.split(" ").slice(0, 4).join(" ").toLowerCase()}`, s);
  }

  let lane: Lane = "routine";
  for (const r of reasons) lane = worstLane(lane, r.lane);
  if (allow.length && lane === "routine") {
    lane = "approval";
    reasons.push({ lane: "approval", rule: "allows-finding", detail: `asks to allow security finding(s): ${allow.join(", ")}`, statement: "" });
  }
  if (statements.length === 0) {
    lane = "refused";
    reasons.push({ lane: "refused", rule: "empty", detail: "the file has no statements", statement: "" });
  }
  return { lane, reasons, allow, statements: statements.length, createdTables: [...createdTables].map((t) => t.toLowerCase()) };
}

export function describeLane(lane: Lane): string {
  return lane === "routine"
    ? "routine (applied automatically)"
    : lane === "approval"
      ? "needs the owner's approval in GitHub"
      : "refused (not applied)";
}
