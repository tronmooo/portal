// The permanent regression ledger (owner requirement 14: "Preserve every
// previously confirmed defect as a permanent regression test").
//
// Read from the source, never hand-kept:
//   bug-id   every `BUG-YYYYMMDD-…` id a test carries (REGRESSION_TESTS.md's
//            append-only ledger convention)
//   guard    every test that CLAUDE.md, docs/GLOBAL_RULES.md or
//            docs/INTEGRITY_REGISTER.md names as the guard of a rule — each of
//            those rules is a defect the owner hit
//   qa-file  every QA / error-hunt / regression test file (tests/qa-*,
//            tests/error-hunt-*, *regression*)
//
// tests/coverage/regression-ledger.json is APPEND-ONLY: `--update` adds what
// is new and never drops an entry. tests/coverage-ledger.test.ts fails when an
// entry's id or file disappears, or its file is no longer run by a vitest
// config (a regression test that does not run protects nothing).
//
//   npx tsx scripts/coverage/regression-ledger.ts --update
import fs from "fs";
import path from "path";
import { ROOT } from "../workflow-inventory";

export const LEDGER_FILE = "tests/coverage/regression-ledger.json";

export interface LedgerEntry { kind: "bug-id" | "guard" | "qa-file"; id: string; file: string }
export interface Ledger { note: string; entries: LedgerEntry[] }

const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), "utf8");
const exists = (rel: string) => fs.existsSync(path.join(ROOT, rel));

function walk(dir: string, out: string[] = []): string[] {
  const abs = path.join(ROOT, dir);
  if (!fs.existsSync(abs)) return out;
  for (const e of fs.readdirSync(abs, { withFileTypes: true })) {
    const rel = `${dir}/${e.name}`;
    if (e.isDirectory()) { if (e.name !== "node_modules") walk(rel, out); } else if (/\.tsx?$/.test(e.name)) out.push(rel);
  }
  return out;
}

const RULE_DOCS = ["CLAUDE.md", "docs/GLOBAL_RULES.md", "docs/INTEGRITY_REGISTER.md"];

/** What the source holds now. */
export function discover(): LedgerEntry[] {
  const out = new Map<string, LedgerEntry>();
  const add = (e: LedgerEntry) => { const k = `${e.kind}:${e.id}`; if (!out.has(k)) out.set(k, e); };
  for (const file of walk("tests")) {
    if (file.startsWith("tests/coverage")) continue;
    for (const m of read(file).matchAll(/BUG-\d{8}-[A-Za-z0-9-]+/g)) add({ kind: "bug-id", id: m[0], file });
    if (/^tests\/(qa-|error-hunt-)|regression/.test(file) && /\.test\.tsx?$/.test(file)) add({ kind: "qa-file", id: file, file });
  }
  for (const doc of RULE_DOCS.filter(exists)) {
    for (const m of read(doc).matchAll(/tests\/[A-Za-z0-9_./-]+\.test\.tsx?/g)) add({ kind: "guard", id: m[0], file: m[0] });
  }
  return [...out.values()].sort((a, b) => `${a.kind}:${a.id}`.localeCompare(`${b.kind}:${b.id}`));
}

export function readLedger(): Ledger | null {
  return exists(LEDGER_FILE) ? JSON.parse(read(LEDGER_FILE)) : null;
}

/** Is this test file run by some vitest config? (local suite, or the pre-push contract suite) */
export function isRun(file: string): boolean {
  const local = read("vitest.config.ts");
  const excluded = (/exclude:\s*\[([^\]]*)\]/.exec(local)?.[1] ?? "").includes(file);
  if (!excluded && local.includes(`'${file}'`)) return true;
  if (/^tests\/smoke\/contracts\/.*\.test\.ts$/.test(file)) return true; // vitest.smoke.config.ts include glob
  for (const cfg of ["vitest.e2e.config.ts", "vitest.live.config.ts", "vitest.multiaction.config.ts"]) {
    if (exists(cfg) && read(cfg).includes(file)) return true;
  }
  return false;
}

if (process.argv[1] && /regression-ledger\.ts$/.test(process.argv[1])) {
  const now = discover();
  const prev = readLedger();
  const keep = new Map((prev?.entries ?? []).map((e) => [`${e.kind}:${e.id}`, e]));
  let added = 0;
  for (const e of now) {
    const k = `${e.kind}:${e.id}`;
    if (!keep.has(k)) { keep.set(k, e); added++; }
    else keep.set(k, { ...keep.get(k)!, file: e.file }); // a bug id that moved files is still the same bug
  }
  if (process.argv.includes("--update")) {
    const ledger: Ledger = {
      note: "APPEND-ONLY. Every confirmed defect's permanent regression test. Written by `npx tsx scripts/coverage/regression-ledger.ts --update`; never remove an entry. tests/coverage-ledger.test.ts fails when an entry disappears or stops running.",
      entries: [...keep.values()].sort((a, b) => `${a.kind}:${a.id}`.localeCompare(`${b.kind}:${b.id}`)),
    };
    fs.writeFileSync(path.join(ROOT, LEDGER_FILE), JSON.stringify(ledger, null, 1) + "\n");
    console.log(`wrote ${LEDGER_FILE}: ${ledger.entries.length} entries (${added} new)`);
  } else {
    console.log(`${now.length} found in the source; ${added} not yet in the ledger (run with --update)`);
  }
}
