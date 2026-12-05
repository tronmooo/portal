// The master operation registry: every supported operation in Portol, read
// from the SOURCE, reconciled against the evidence the test suites hold.
//
// WHY (owner, 2026-12-05: "a comprehensive, automatically maintained testing
// architecture that inventories every supported operation in Portol directly
// from the source code … Do not claim complete coverage until the actual
// source-derived inventory has been reconciled against the test registry.
// Identify every remaining gap explicitly."):
//
// docs/WORKFLOW_MATRIX.md lists the DOORS (routes, chat tools, screens) and
// docs/INTEGRITY_MAP.md the record types and their dependents. Neither covers
// the database's relationships, the calculations, the background jobs, the
// settings, the integrations or the client's own write call sites, and
// neither says what evidence each item is OWED — only what happens to mention
// it. This module adds both, on top of the same readers
// (scripts/workflow-inventory.ts, tests/integrity/model.ts):
//
//   1. INVENTORY  — every operation, by kind, with the file and line it lives on.
//   2. REQUIREMENT — the evidence kinds that operation owes (`requirementsFor`).
//   3. EVIDENCE   — the test files that supply each kind, found in the code.
//   4. STATUS     — covered (every requirement met) / partial / uncovered,
//                   and `unsupported` for a record-type verb no door offers.
//
// A reference is evidence, never proof (the workflow matrix's rule): a test
// that names a route may assert little about it. Execution RESULTS come from
// scripts/coverage/report.ts, which joins this registry with recorded runs.
//
// Used by: scripts/coverage/gen-registry.ts (docs + baseline),
// scripts/coverage/report.ts (the coverage report),
// scripts/coverage/changed-gate.ts (CI: changed code with no evidence) and
// tests/coverage-registry.test.ts (CI: new operations with no entry).

import fs from "fs";
import path from "path";
import {
  ROOT, extractApiRoutes, extractScreens, loadTestFiles, reachableClientFiles, apiRefs, matchPattern,
  domainOfRoute, domainOfTool, isReadTool, type TestFile, type ApiRoute,
} from "../workflow-inventory";
import { MODEL, entityOfRoute, entityOfTool, operationOfRoute, operationOfTool } from "../../tests/integrity/model";

// ── Vocabulary ───────────────────────────────────────────────────────────────

export const KINDS = [
  "api-route", "ai-tool", "mcp-tool", "screen", "ui-action", "db-table", "db-relationship",
  "calculation", "background-job", "setting", "integration", "dependency", "record-operation", "migration",
] as const;
export type Kind = (typeof KINDS)[number];

/** The kinds of evidence an operation can owe.
 *  unit         — a test in `npx vitest run` (vitest.config.ts) references it
 *  isolated-db  — an integrity scenario that runs against the throwaway Postgres
 *                 (tests/integrity/scenarios, `.github/workflows/integrity-isolated.yml`)
 *  deployed     — the contract suite or a live check against the deployed app
 *  browser      — a real-browser (Playwright) check reaches it
 *  touch        — … in a phone (touch) context
 *  dom          — a jsdom component test renders it
 *  real-model   — a live check drives it through the real chat model
 *  mcp          — a test drives it through the MCP server
 *  invariant    — a database invariant / SQL assertion names it
 *  fault        — a test drives it through a failure (timeout, 5xx, outage)
 *  mutation     — a controlled defect in it was injected and a test caught it
 *                 (tests/coverage/defect-catalog.ts, last run recorded)
 *  migration-replay — scripts/test-migrations.sh replays it on a scratch cluster */
export const EVIDENCE = [
  "unit", "isolated-db", "deployed", "browser", "touch", "dom", "real-model", "mcp", "invariant", "fault", "mutation", "migration-replay",
] as const;
export type Evidence = (typeof EVIDENCE)[number];

/** The owner's verbs (requirement 2), finer than the integrity model's ten. */
export const VERBS = [
  "create", "retrieve", "edit", "delete", "restore", "transfer", "link", "unlink", "complete",
  "reverse", "recur", "correct-history",
] as const;
export type Verb = (typeof VERBS)[number];

export interface Operation {
  /** Stable id: `<kind>:<name>`. The CI baseline is keyed by it. */
  id: string;
  kind: Kind;
  name: string;
  /** Where it lives in the source (repo-relative), and the line it starts on. */
  file: string;
  line: number;
  /** Domain / record type it belongs to (null for cross-cutting kinds). */
  area: string | null;
  verb: Verb | null;
  /** Writes stored data. */
  write: boolean;
  /** The evidence kinds it owes, and the ones met. */
  requires: Evidence[];
  evidence: Partial<Record<Evidence, string[]>>;
  status: "covered" | "partial" | "uncovered" | "unsupported";
  /** Free-form facts the report prints (e.g. "no screen calls it"). */
  notes: string[];
}

// ── Small readers ────────────────────────────────────────────────────────────

const posix = (p: string) => p.split(path.sep).join("/");
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), "utf8");
const exists = (rel: string) => fs.existsSync(path.join(ROOT, rel));

function walk(dir: string, keep: (rel: string) => boolean, out: string[] = []): string[] {
  const abs = path.join(ROOT, dir);
  if (!fs.existsSync(abs)) return out;
  for (const e of fs.readdirSync(abs, { withFileTypes: true })) {
    const rel = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name === "node_modules" || e.name === "dist" || e.name.startsWith(".")) continue;
      walk(rel, keep, out);
    } else if (keep(posix(rel))) out.push(posix(rel));
  }
  return out;
}

function lineOf(src: string, index: number): number {
  let n = 1;
  for (let i = 0; i < index && i < src.length; i++) if (src.charCodeAt(i) === 10) n++;
  return n;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// ── Verbs ────────────────────────────────────────────────────────────────────

/** The owner's verb for a route, refining the integrity model's operation. */
export function verbOfRoute(method: string, p: string): Verb {
  const op = operationOfRoute(method, p);
  const lp = p.toLowerCase();
  if (op === "read") return "retrieve";
  if (/\/unlink|\/unshare/.test(lp) || (method === "DELETE" && /links?(\/|$)|owners|\/share$/.test(lp))) return "unlink";
  if (/\/link$|-links(\/|$)|entity-links|\/links$|\/share$/.test(lp)) return "link";
  if (/\/undo|\/reverse|\/unpay|\/uncheck|\/unskip|\/reopen|\/uncomplete|\/refund|\/last-payment/.test(lp)) return "reverse";
  if (/\/occurrence|\/series|\/schedule|\/skip|\/recur|\/pause|\/resume|\/materialize/.test(lp)) return "recur";
  if (/\/history|\/balance-history|\/correct|\/backfill|\/rescale|\/adjust$|\/versions\/.*restore/.test(lp)) return "correct-history";
  switch (op) {
    case "create": case "duplicate": return "create";
    case "edit": return "edit";
    case "delete": case "archive": return "delete";
    case "restore": return "restore";
    case "transfer": return "transfer";
    case "complete": return "complete";
    case "reschedule": return "recur";
    case "cancel": return "reverse";
  }
  return "edit";
}

export function verbOfTool(name: string): Verb {
  const op = operationOfTool(name);
  if (op === null) return "retrieve";
  if (/^unlink_/.test(name)) return "unlink";
  if (/^link_/.test(name)) return "link";
  if (/^(undo_|uncomplete_|refund_|reverse_)/.test(name)) return "reverse";
  if (/occurrence|recurr|series|^skip_|schedule/.test(name)) return "recur";
  if (/history|correct|backfill|rescale/.test(name)) return "correct-history";
  switch (op) {
    case "create": case "duplicate": return "create";
    case "edit": return "edit";
    case "delete": case "archive": return "delete";
    case "restore": return "restore";
    case "transfer": return "transfer";
    case "complete": return "complete";
    case "reschedule": return "recur";
    case "cancel": return "reverse";
  }
  return "edit";
}

// ── Requirements ─────────────────────────────────────────────────────────────

/** What each operation OWES. Written once, here, so the report and the CI gate
 *  cannot disagree about what "covered" means. Mocked-only evidence never
 *  satisfies a workflow that writes (requirement 15): a write route owes a run
 *  on the isolated Postgres as well as a unit test. */
export function requirementsFor(op: Pick<Operation, "kind" | "write" | "notes">, ctx: { uiCalls?: boolean } = {}): Evidence[] {
  switch (op.kind) {
    case "api-route": return op.write ? ["unit", "isolated-db", ...(ctx.uiCalls ? (["browser"] as Evidence[]) : [])] : ["unit", "isolated-db"];
    case "ai-tool": return op.write ? ["unit", "isolated-db", "real-model"] : ["unit", "real-model"];
    case "mcp-tool": return ["mcp"];
    case "screen": return ["dom", "browser", "touch"];
    case "ui-action": return ["dom", "browser"];
    case "db-table": return ["isolated-db", "invariant"];
    case "db-relationship": return ["invariant"];
    case "calculation": return ["unit", "mutation"];
    case "background-job": return ["unit", "isolated-db"];
    case "setting": return ["unit"];
    case "integration": return ["unit", "fault"];
    case "dependency": return ["unit"];
    case "record-operation": return ["isolated-db"];
    case "migration": return ["migration-replay"];
  }
}

function settle(op: Operation): Operation {
  if (op.status === "unsupported") return op;
  const met = op.requires.filter((r) => (op.evidence[r]?.length ?? 0) > 0);
  op.status = met.length === op.requires.length ? "covered" : met.length ? "partial" : "uncovered";
  return op;
}

// ── Evidence indexes ─────────────────────────────────────────────────────────

export interface EvidenceIndex {
  tests: TestFile[];
  local: TestFile[];
  scenarios: TestFile[];
  deployed: TestFile[];
  browser: TestFile[];
  touch: TestFile[];
  dom: TestFile[];
  realModel: TestFile[];
  mcp: TestFile[];
  sql: Array<{ file: string; src: string }>;
  fault: TestFile[];
  /** Calculations a controlled defect was caught in (from the last recorded defect-injection run). */
  mutationKilled: Map<string, string[]>;
}

const SCENARIO_DIR = "tests/integrity/scenarios/";
const FAULT_WORDS = /\b(timeout|timed out|ETIMEDOUT|ECONNRESET|ECONNREFUSED|503|502|504|unavailable|outage|AbortError|rejects?\.toThrow|mockRejected|fault|interrupt)/i;

export function buildEvidenceIndex(): EvidenceIndex {
  // The coverage machinery names operations by the hundred; it is never
  // evidence for any of them.
  const OWN = /^tests\/coverage[-/]|^scripts\/coverage\//;
  const tests = loadTestFiles().filter((t) => !OWN.test(t.file));
  // Integrity scenarios are loaded by loadTestFiles as "live" scripts; they are
  // ALSO what runs on the isolated Postgres in CI, so they are their own kind.
  // Each SCENARIO is its own piece of evidence (`<file>#<scenario id>`), so the
  // report can join it to that scenario's own result, and a file of ten
  // scenarios does not vouch for what only one of them touches. Helpers above
  // the first scenario are not attributed to any (no over-counting).
  const scenarios: TestFile[] = [];
  for (const file of walk("tests/integrity/scenarios", (f) => /\.ts$/.test(f))) {
    const src = read(file);
    const starts = [...src.matchAll(/\bscenario\(\{/g)].map((m) => m.index!);
    starts.forEach((at, i) => {
      const block = src.slice(at, i + 1 < starts.length ? starts[i + 1] : src.length);
      const id = /\bid:\s*["'`]([^"'`]+)["'`]/.exec(block)?.[1] ?? `#${i + 1}`;
      const browser = /chromium|playwright|\bpage\.|\bui\b|browser/.test(block);
      scenarios.push({ file: `${file}#${id}`, layer: "live", src: block, browser, touch: browser && /hasTouch|touch|phone/.test(block), desktop: browser });
    });
  }
  const local = tests.filter((t) => t.layer === "local");
  const deployed = tests.filter((t) => (t.layer === "contract" || t.layer === "live") && !t.file.startsWith("tests/integrity/"));
  const browser = [...tests.filter((t) => t.browser), ...scenarios.filter((s) => s.browser)];
  const touch = browser.filter((t) => t.touch);
  const dom = local.filter((t) => /\.tsx$/.test(t.file) || /@testing-library|jsdom/.test(t.src));
  const realModel = tests.filter((t) => t.layer !== "local" && t.layer !== "unlisted" && /\/api\/chat|\bchat\(|sendChat|chatTurn|\/chat["'`]/.test(t.src));
  const mcp = [...local, ...deployed].filter((t) => /mcp/i.test(t.file));
  const sql = [
    ...walk("tests/sql", (f) => /\.sql$/.test(f)),
    ...walk("tests/coverage", (f) => /\.sql$/.test(f)),
  ].map((file) => ({ file, src: read(file) }));
  const fault = [...local, ...scenarios.filter((s) => /resilience|hardening|concurrency/.test(s.file))].filter((t) => FAULT_WORDS.test(t.src));

  const mutationKilled = new Map<string, string[]>();
  const results = "tests/coverage/defect-injection-results.json";
  if (exists(results)) {
    try {
      const j = JSON.parse(read(results));
      for (const r of j.results ?? []) {
        if (r.outcome !== "caught") continue;
        for (const sym of r.targets ?? []) mutationKilled.set(sym, [...(mutationKilled.get(sym) ?? []), ...(r.caughtBy ?? [])]);
      }
    } catch { /* a corrupt results file is no evidence */ }
  }
  return { tests, local, scenarios, deployed, browser, touch, dom, realModel, mcp, sql, fault, mutationKilled };
}

const files = (list: Array<{ file: string }>) => [...new Set(list.map((t) => t.file))].sort();

// ── 1. API routes ────────────────────────────────────────────────────────────

function routeLines(): Map<string, { file: string; line: number }> {
  const out = new Map<string, { file: string; line: number }>();
  for (const file of walk("server", (f) => /\.ts$/.test(f) && !f.includes("/shims/"))) {
    const src = read(file);
    const re = /\b(?:app|router)\.(get|post|put|patch|delete)\(\s*["'`](\/api\/[^"'`]*)["'`]/g;
    for (let m; (m = re.exec(src)); ) {
      const key = `${m[1].toUpperCase()} ${m[2].replace(/\/$/, "")}`;
      if (!out.has(key)) out.set(key, { file, line: lineOf(src, m.index) });
    }
  }
  return out;
}

/** For each file, the registered routes it references (resolved once per file). */
function routeRefIndex(list: Array<{ file: string; src: string }>, all: ApiRoute[], bare: boolean): Map<string, string[]> {
  const byMethod = new Map<string, ApiRoute[]>();
  for (const r of all) byMethod.set(r.method, [...(byMethod.get(r.method) ?? []), r]);
  const out = new Map<string, string[]>();
  for (const t of list) {
    for (const ref of apiRefs(t.src, { bare })) {
      // A reference with no method beside it (a query key) can only vouch for the read.
      const hit = matchPattern(ref.path, byMethod.get(ref.method ?? "GET") ?? []);
      if (!hit) continue;
      const key = `${hit.method} ${hit.path}`;
      const l = out.get(key) ?? [];
      if (!l.includes(t.file)) l.push(t.file);
      out.set(key, l);
    }
  }
  for (const l of out.values()) l.sort();
  return out;
}

function apiRouteOps(ix: EvidenceIndex): Operation[] {
  const routes = extractApiRoutes();
  const lines = routeLines();
  const loaded = reachableClientFiles();
  const clientFiles = walk("client/src", (f) => /\.tsx?$/.test(f)).filter((f) => loaded.has(f)).map((file) => ({ file, src: read(file) }));
  const ui = routeRefIndex(clientFiles, routes, false);
  const unit = routeRefIndex(ix.local, routes, false);
  const scen = routeRefIndex(ix.scenarios, routes, true);
  const dep = routeRefIndex(ix.deployed, routes, true);
  const brw = routeRefIndex(ix.browser, routes, true);
  return routes.map((r) => {
    const key = `${r.method} ${r.path}`;
    const write = r.method !== "GET" && operationOfRoute(r.method, r.path) !== "read";
    const callers = ui.get(key) ?? [];
    const domain = domainOfRoute(r.path);
    const notes: string[] = [];
    if (domain === "System (not a user workflow)") notes.push("system route (not a user workflow)");
    if (write && !callers.length) notes.push("no screen calls it");
    const op: Operation = {
      id: `api-route:${key}`, kind: "api-route", name: key,
      file: lines.get(key)?.file ?? r.file, line: lines.get(key)?.line ?? 1,
      area: entityOfRoute(r.path)?.key ?? domain, verb: verbOfRoute(r.method, r.path), write,
      requires: [], evidence: {}, status: "uncovered", notes,
    };
    op.requires = requirementsFor(op, { uiCalls: callers.length > 0 });
    op.evidence = {
      unit: unit.get(key) ?? [],
      "isolated-db": scen.get(key) ?? [],
      deployed: dep.get(key) ?? [],
      browser: brw.get(key) ?? [],
    };
    return settle(op);
  });
}

// ── 2. AI tools and 3. MCP tools ─────────────────────────────────────────────

function toolLines(names: string[]): Map<string, { file: string; line: number }> {
  const out = new Map<string, { file: string; line: number }>();
  for (const file of walk("server", (f) => /\.ts$/.test(f))) {
    const src = read(file);
    for (const n of names) {
      if (out.has(n)) continue;
      const m = new RegExp(`name:\\s*["'\`]${escapeRe(n)}["'\`]`).exec(src);
      if (m) out.set(n, { file, line: lineOf(src, m.index) });
    }
  }
  return out;
}

const toolRe = (name: string) => new RegExp(`["'\`#]${escapeRe(name)}\\b(?!_)`);

/** A file that names most of the registry (a sweep) is not evidence for one tool
 *  (the workflow matrix's rule) — except the per-tool sweep that drives each. */
function sweepFiles(list: TestFile[], names: string[]): Set<string> {
  const PER_TOOL = new Set(["scripts/verify-all-chat-tools.ts"]);
  return new Set(list.filter((t) => !PER_TOOL.has(t.file) && names.filter((n) => toolRe(n).test(t.src)).length > names.length / 3).map((t) => t.file));
}

function aiToolOps(ix: EvidenceIndex, toolNames: string[]): Operation[] {
  const lines = toolLines(toolNames);
  const sweeps = sweepFiles([...ix.tests, ...(ix.scenarios as TestFile[])], toolNames);
  const by = (list: Array<TestFile | { file: string; src: string }>, n: string) =>
    files(list.filter((t) => !sweeps.has(t.file) && toolRe(n).test(t.src)));
  return toolNames.map((name) => {
    const write = !isReadTool(name);
    const op: Operation = {
      id: `ai-tool:${name}`, kind: "ai-tool", name,
      file: lines.get(name)?.file ?? "server/ai-engine.ts", line: lines.get(name)?.line ?? 1,
      area: entityOfTool(name)?.key ?? domainOfTool(name), verb: verbOfTool(name), write,
      requires: [], evidence: {}, status: "uncovered", notes: [],
    };
    op.requires = requirementsFor(op);
    op.evidence = {
      unit: by(ix.local, name),
      "isolated-db": by(ix.scenarios, name),
      "real-model": by(ix.realModel, name),
      deployed: by(ix.deployed, name),
    };
    return settle(op);
  });
}

function mcpToolOps(ix: EvidenceIndex, mcpTools: Array<{ name: string; chatTool: string | null; readOnly: boolean }>): Operation[] {
  const src = exists("server/mcp-server.ts") ? read("server/mcp-server.ts") : "";
  return mcpTools.map((t) => {
    const named = new RegExp(`\\b${escapeRe(t.name)}\\b`);
    const viaChat = t.chatTool ? toolRe(t.chatTool) : null;
    const hits = files(ix.mcp.filter((f) => named.test(f.src) || (viaChat && viaChat.test(f.src))));
    const m = t.chatTool ? new RegExp(`\\b${escapeRe(t.chatTool)}\\b`).exec(src) : new RegExp(escapeRe(t.name.replace(/^portol_/, ""))).exec(src);
    const op: Operation = {
      id: `mcp-tool:${t.name}`, kind: "mcp-tool", name: t.name, file: "server/mcp-server.ts", line: m ? lineOf(src, m.index) : 1,
      area: t.chatTool ? entityOfTool(t.chatTool)?.key ?? domainOfTool(t.chatTool) : "mcp", verb: t.chatTool ? verbOfTool(t.chatTool) : "retrieve",
      write: !t.readOnly, requires: [], evidence: { mcp: hits, deployed: files(ix.deployed.filter((f) => named.test(f.src))) }, status: "uncovered",
      notes: t.chatTool ? [`runs chat tool ${t.chatTool}`] : ["catalog tool"],
    };
    op.requires = requirementsFor(op);
    return settle(op);
  });
}

// ── 4. Screens and 5. UI actions ─────────────────────────────────────────────

function screenOps(ix: EvidenceIndex): Operation[] {
  const src = read("client/src/App.tsx");
  const screens = extractScreens();
  const HASH_REF = /#\/(?:\$\{[^}]*\}|[\w\-./:])*/g;
  const browserRefs = ix.browser.map((t) => ({
    t,
    refs: [
      ...(t.src.match(HASH_REF) ?? []).map((m) => m.slice(1)),
      ...[...t.src.matchAll(/\bpath:\s*(?:\([^)]*\)\s*=>\s*)?["'`](\/[^"'`]*)["'`]/g)].map((m) => m[1]),
      ...[...t.src.matchAll(/goto\([^)]*["'`][^"'`]*#(\/[^"'`]*)["'`]/g)].map((m) => m[1]),
    ],
  }));
  const pages = new Map<string, Operation>();
  for (const s of screens) {
    const id = `screen:${s.component}`;
    const m = new RegExp(`path="${escapeRe(s.path)}"`).exec(src);
    const op = pages.get(id) ?? {
      id, kind: "screen" as Kind, name: s.component, file: "client/src/App.tsx", line: m ? lineOf(src, m.index) : 1,
      area: null, verb: null, write: false, requires: requirementsFor({ kind: "screen", write: false, notes: [] }),
      evidence: { dom: [], browser: [], touch: [] } as Partial<Record<Evidence, string[]>>, status: "uncovered" as const, notes: [] as string[],
    };
    op.notes.push(`route ${s.path}`);
    for (const { t, refs } of browserRefs) {
      if (refs.some((r) => matchPattern(r.replace(/[./]+$/, "") || "/", [s])?.path === s.path)) {
        if (!op.evidence.browser!.includes(t.file)) op.evidence.browser!.push(t.file);
        if (t.touch && !op.evidence.touch!.includes(t.file)) op.evidence.touch!.push(t.file);
      }
    }
    const comp = new RegExp(`\\b${escapeRe(s.component)}\\b`);
    for (const t of ix.dom) if (comp.test(t.src) && !op.evidence.dom!.includes(t.file)) op.evidence.dom!.push(t.file);
    pages.set(id, op);
  }
  return [...pages.values()].map(settle);
}

/** A UI action is a place in the loaded client that sends a write: one
 *  (component file, method, route) triple. Evidence: a jsdom test that renders
 *  that component, and a real-browser check that reaches the same route. */
function uiActionOps(ix: EvidenceIndex, routeOps: Operation[]): Operation[] {
  const routes = extractApiRoutes();
  const loaded = reachableClientFiles();
  const out: Operation[] = [];
  for (const file of [...loaded].filter((f) => /\.tsx?$/.test(f) && f.startsWith("client/src/")).sort()) {
    const src = read(file);
    const seen = new Set<string>();
    for (const ref of apiRefs(src)) {
      if (!ref.method || ref.method === "GET") continue;
      const hit = matchPattern(ref.path, routes.filter((r) => r.method === ref.method));
      if (!hit) continue;
      const key = `${hit.method} ${hit.path}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const at = src.indexOf(ref.path);
      const base = path.basename(file).replace(/\.tsx?$/, "");
      const imp = new RegExp(`from\\s+["'][^"']*\\b${escapeRe(base)}["']`);
      const route = routeOps.find((r) => r.name === key);
      const op: Operation = {
        id: `ui-action:${file}#${key}`, kind: "ui-action", name: `${base} → ${key}`, file, line: at >= 0 ? lineOf(src, at) : 1,
        area: route?.area ?? null, verb: route?.verb ?? null, write: true, requires: [], status: "uncovered", notes: [],
        evidence: { dom: files(ix.dom.filter((t) => imp.test(t.src))), browser: route?.evidence.browser ?? [] },
      };
      op.requires = requirementsFor(op);
      out.push(settle(op));
    }
  }
  return out;
}

// ── 6. Database tables and 7. relationships ─────────────────────────────────

function dbOps(ix: EvidenceIndex): Operation[] {
  const schemaFile = "tests/isolated/schema.sql";
  if (!exists(schemaFile)) return [];
  const src = read(schemaFile);
  const out: Operation[] = [];
  const tables = new Set<string>();
  for (const m of src.matchAll(/CREATE TABLE public\.(\w+) \(/g)) tables.add(m[1]);
  const scenarioSrc = ix.scenarios.map((s) => ({ file: s.file, src: s.src }));
  for (const t of [...tables].sort()) {
    const m = new RegExp(`CREATE TABLE public\\.${t} \\(`).exec(src)!;
    const named = new RegExp(`["'\`]${escapeRe(t)}["'\`]|\\bpublic\\.${escapeRe(t)}\\b|\\b(FROM|INTO|UPDATE|JOIN)\\s+(public\\.)?${escapeRe(t)}\\b`, "i");
    const op: Operation = {
      id: `db-table:${t}`, kind: "db-table", name: t, file: schemaFile, line: lineOf(src, m.index), area: null, verb: null, write: false,
      requires: requirementsFor({ kind: "db-table", write: false, notes: [] }), status: "uncovered", notes: [],
      evidence: {
        "isolated-db": files(scenarioSrc.filter((s) => named.test(s.src))),
        invariant: files(ix.sql.filter((s) => named.test(s.src))),
        unit: files(ix.local.filter((s) => named.test(s.src))),
      },
    };
    out.push(settle(op));
  }
  const fk = /ALTER TABLE public\.(\w+) ADD CONSTRAINT (\w+) FOREIGN KEY \(([^)]+)\) REFERENCES ([\w.]+)\(([^)]+)\)( ON DELETE (CASCADE|SET NULL|RESTRICT|NO ACTION))?/g;
  for (const m of src.matchAll(fk)) {
    const [, table, name, cols, ref, refCols, , onDelete] = m;
    const named = new RegExp(`\\b${escapeRe(name)}\\b`);
    const op: Operation = {
      id: `db-relationship:${name}`, kind: "db-relationship", name: `${table}(${cols}) → ${ref}(${refCols})${onDelete ? ` ON DELETE ${onDelete}` : ""}`,
      file: schemaFile, line: lineOf(src, m.index!), area: table, verb: null, write: false,
      requires: requirementsFor({ kind: "db-relationship", write: false, notes: [] }), status: "uncovered", notes: [],
      evidence: { invariant: files(ix.sql.filter((s) => named.test(s.src))) },
    };
    out.push(settle(op));
  }
  // Soft relationships: a column that holds another record's id without a
  // foreign key (JSON arrays, *_id text). The database cannot hold them, so
  // they owe an invariant check most of all.
  for (const m of src.matchAll(/CREATE TABLE public\.(\w+) \(([\s\S]*?)\n\);/g)) {
    const [, table, body] = m;
    for (const col of body.matchAll(/^\s+(\w+(?:_id|_ids|Profiles|_profiles))\s+(text|uuid|jsonb|text\[\]|uuid\[\])/gm)) {
      const c = col[1];
      if (c === "user_id" || c === "id") continue;
      const hasFk = new RegExp(`ALTER TABLE public\\.${table} ADD CONSTRAINT \\w+ FOREIGN KEY \\(${c}\\)`).test(src);
      if (hasFk) continue;
      const named = new RegExp(`\\b${escapeRe(table)}\\b[\\s\\S]{0,400}\\b${escapeRe(c)}\\b|\\b${escapeRe(c)}\\b[\\s\\S]{0,400}\\b${escapeRe(table)}\\b`);
      const op: Operation = {
        id: `db-relationship:soft:${table}.${c}`, kind: "db-relationship", name: `${table}.${c} (no foreign key)`,
        file: schemaFile, line: lineOf(src, m.index! + m[0].indexOf(col[0])), area: table, verb: null, write: false,
        requires: requirementsFor({ kind: "db-relationship", write: false, notes: [] }), status: "uncovered", notes: ["soft reference: not enforced by the database"],
        evidence: { invariant: files(ix.sql.filter((s) => named.test(s.src))) },
      };
      out.push(settle(op));
    }
  }
  return out;
}

// ── 8. Calculations ──────────────────────────────────────────────────────────

/** Every exported FUNCTION of shared/ (types and constants are not operations).
 *  Evidence: a local test that imports it by name from its module; a
 *  controlled defect in it that a test caught. */
function calculationOps(ix: EvidenceIndex): Operation[] {
  const out: Operation[] = [];
  const importers = new Map<string, Array<{ file: string; names: Set<string> }>>();
  const IMPORT = /import\s+(?:type\s+)?\{([^}]*)\}\s+from\s+["']([^"']+)["']/g;
  for (const t of ix.local) {
    for (const m of t.src.matchAll(IMPORT)) {
      const spec = m[2];
      let mod: string | null = null;
      if (spec.startsWith("@shared/")) mod = `shared/${spec.slice(8)}`;
      else if (/(^|\/)shared\//.test(spec) && spec.startsWith(".")) mod = posix(path.normalize(path.join(path.dirname(t.file), spec)));
      if (!mod) continue;
      mod = mod.replace(/\.tsx?$/, "");
      const names = new Set(m[1].split(",").map((s) => s.trim().replace(/^type\s+/, "").split(/\s+as\s+/)[0]).filter(Boolean));
      importers.set(mod, [...(importers.get(mod) ?? []), { file: t.file, names }]);
    }
  }
  for (const file of walk("shared", (f) => /\.ts$/.test(f) && !/\.d\.ts$/.test(f))) {
    const src = read(file);
    const mod = file.replace(/\.ts$/, "");
    const modAlt = mod.endsWith("/index") ? mod.slice(0, -6) : null;
    const re = /^export\s+(?:async\s+)?function\s+(\w+)|^export\s+const\s+(\w+)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:\([^)]*\)|\w+)\s*(?::\s*[^=]+)?=>/gm;
    for (const m of src.matchAll(re)) {
      const fn = m[1] || m[2];
      const users = [...(importers.get(mod) ?? []), ...(modAlt ? importers.get(modAlt) ?? [] : [])].filter((u) => u.names.has(fn)).map((u) => u.file);
      const op: Operation = {
        id: `calculation:${file}#${fn}`, kind: "calculation", name: `${fn} (${file})`, file, line: lineOf(src, m.index!),
        area: path.basename(file, ".ts"), verb: null, write: false, requires: requirementsFor({ kind: "calculation", write: false, notes: [] }),
        status: "uncovered", notes: [],
        evidence: { unit: [...new Set(users)].sort(), mutation: ix.mutationKilled.get(`${file}#${fn}`) ?? [] },
      };
      out.push(settle(op));
    }
  }
  return out;
}

// ── 9. Background jobs ───────────────────────────────────────────────────────

function jobOps(ix: EvidenceIndex, routeOps: Operation[]): Operation[] {
  const out: Operation[] = [];
  const vercel = exists("vercel.json") ? JSON.parse(read("vercel.json")) : {};
  const scheduled = new Map<string, string>((vercel.crons ?? []).map((c: any) => [c.path, c.schedule]));
  const cronRoutes = routeOps.filter((r) => /^(GET|POST) \/api\/cron\//.test(r.name));
  const names = new Set([...scheduled.keys(), ...cronRoutes.map((r) => r.name.split(" ")[1])]);
  for (const p of [...names].sort()) {
    const route = cronRoutes.find((r) => r.name.endsWith(` ${p}`));
    const notes = [scheduled.has(p) ? `scheduled ${scheduled.get(p)} (vercel.json)` : "not in vercel.json crons: triggered by another scheduler or by hand"];
    if (!route) notes.push("scheduled path has no registered route");
    const op: Operation = {
      id: `background-job:${p}`, kind: "background-job", name: p, file: route?.file ?? "vercel.json", line: route?.line ?? 1,
      area: "system", verb: null, write: true, requires: requirementsFor({ kind: "background-job", write: true, notes: [] }), status: "uncovered", notes,
      evidence: { unit: route?.evidence.unit ?? [], "isolated-db": route?.evidence["isolated-db"] ?? [], deployed: route?.evidence.deployed ?? [] },
    };
    out.push(settle(op));
  }
  // GitHub-scheduled workflows are jobs too (they write as the smoke account).
  for (const wf of walk(".github/workflows", (f) => /\.ya?ml$/.test(f))) {
    const src = read(wf);
    const cron = /cron:\s*["']([^"']+)["']/.exec(src);
    if (!cron) continue;
    out.push(settle({
      id: `background-job:${wf}`, kind: "background-job", name: `${path.basename(wf)} (${cron[1]})`, file: wf, line: lineOf(src, cron.index),
      area: "ci", verb: null, write: false, requires: ["unit"], status: "uncovered", notes: ["CI-scheduled workflow"],
      evidence: { unit: files(ix.local.filter((t) => t.src.includes(path.basename(wf)))) },
    }));
  }
  return out;
}

// ── 10. Settings ─────────────────────────────────────────────────────────────

function settingOps(ix: EvidenceIndex): Operation[] {
  const found = new Map<string, { file: string; line: number }>();
  const note = (key: string, file: string, line: number) => { if (!found.has(key)) found.set(key, { file, line }); };
  for (const file of [...walk("server", (f) => /\.ts$/.test(f)), ...walk("shared", (f) => /\.ts$/.test(f))]) {
    const src = read(file);
    for (const m of src.matchAll(/const\s+[A-Z_]*(?:PREFS?|PREFERENCE)[A-Z_]*KEY[A-Z_]*\s*=\s*["']([a-z][a-z0-9_:]*)["']/g)) note(m[1], file, lineOf(src, m.index!));
    for (const m of src.matchAll(/(?:get|set|delete)Preference(?:Strict)?\(\s*[\w.]+\s*,\s*["'`]([a-z][a-z0-9_]*)/g)) note(m[1], file, lineOf(src, m.index!));
  }
  for (const file of walk("client/src", (f) => /\.tsx?$/.test(f))) {
    const src = read(file);
    for (const m of src.matchAll(/\/api\/preferences\/([a-z][a-z0-9_]*)/g)) note(m[1], file, lineOf(src, m.index!));
    for (const m of src.matchAll(/const\s+[A-Z_]*(?:PREFS?|PREFERENCE)[A-Z_]*KEY[A-Z_]*\s*=\s*["']([a-z][a-z0-9_:]*)["']/g)) note(m[1], file, lineOf(src, m.index!));
  }
  return [...found.entries()].sort().map(([key, at]) => {
    const named = new RegExp(`["'\`/]${escapeRe(key)}["'\`]`);
    return settle({
      id: `setting:${key}`, kind: "setting", name: key, file: at.file, line: at.line, area: "preferences", verb: "edit", write: true,
      requires: requirementsFor({ kind: "setting", write: true, notes: [] }), status: "uncovered", notes: [],
      evidence: { unit: files(ix.local.filter((t) => named.test(t.src))), "isolated-db": files(ix.scenarios.filter((t) => named.test(t.src))) },
    });
  });
}

// ── 11. Integrations ─────────────────────────────────────────────────────────

/** An external service the server calls: a host it fetches, or an SDK it
 *  constructs. Each owes a unit test AND a fault test (the service is down,
 *  slow or wrong — requirement 10). */
function integrationOps(ix: EvidenceIndex): Operation[] {
  const found = new Map<string, { file: string; line: number }>();
  for (const file of [...walk("server", (f) => /\.ts$/.test(f)), ...walk("api", (f) => /\.(ts|js)$/.test(f) && !f.includes("chunks"))]) {
    const src = read(file);
    for (const m of src.matchAll(/https:\/\/([a-z0-9.-]+\.[a-z]{2,})(?=[/"'`?])/gi)) {
      const host = m[1].toLowerCase();
      if (/portol\.me$|localhost|example\.(com|org)|schema\.org|w3\.org|github\.com$|claude\.ai$/.test(host)) continue;
      if (!found.has(host)) found.set(host, { file, line: lineOf(src, m.index!) });
    }
    for (const [re, label] of [
      [/new Anthropic\(/, "anthropic-sdk"], [/createClient\(/, "supabase"], [/new Stripe\(|stripe\./i, "stripe"],
      [/plaid/i, "plaid"], [/googleapis|google\.calendar|gcal_/i, "google-calendar"], [/resend\.com|sendgrid|nodemailer/i, "email"],
    ] as Array<[RegExp, string]>) {
      const m = re.exec(src);
      if (m && !found.has(label)) found.set(label, { file, line: lineOf(src, m.index) });
    }
  }
  return [...found.entries()].sort().map(([name, at]) => {
    const words = name.split(/[.-]/).filter((w) => w.length > 3 && !["https", "com", "www", "api", "org", "gov", "net"].includes(w));
    const named = new RegExp(`${escapeRe(name)}|${words.map(escapeRe).join("|") || "\\b\\B"}`, "i");
    return settle({
      id: `integration:${name}`, kind: "integration", name, file: at.file, line: at.line, area: "integration", verb: null, write: false,
      requires: requirementsFor({ kind: "integration", write: false, notes: [] }), status: "uncovered", notes: [],
      evidence: { unit: files(ix.local.filter((t) => named.test(t.src))), fault: files(ix.fault.filter((t) => named.test(t.src))) },
    });
  });
}

// ── 12. Cross-module dependencies ────────────────────────────────────────────

/** A derived payload and the record domains it is computed from
 *  (DERIVED_ENDPOINT_DEPENDENCIES in the cache bus), and each data type's
 *  declared dependents (tests/integrity/model.ts). A dependency is evidence
 *  when a local test names the derived endpoint (invalidation) — the
 *  integrity model's scenarios add the isolated-db evidence. */
function dependencyOps(ix: EvidenceIndex): Operation[] {
  const out: Operation[] = [];
  const file = "client/src/lib/cache-bus.ts";
  if (exists(file)) {
    const src = read(file);
    const start = src.indexOf("DERIVED_ENDPOINT_DEPENDENCIES");
    const block = src.slice(start, src.indexOf("\n};", start));
    for (const m of block.matchAll(/^\s*["'](\/api\/[^"']+)["']\s*:\s*([^\n]+)/gm)) {
      const endpoint = m[1];
      const named = new RegExp(`["'\`]${escapeRe(endpoint)}["'\`]`);
      out.push(settle({
        id: `dependency:${endpoint}`, kind: "dependency", name: `${endpoint} ← ${m[2].replace(/,\s*$/, "").trim()}`,
        file, line: lineOf(src, start + m.index!), area: "cache-bus", verb: null, write: false,
        requires: requirementsFor({ kind: "dependency", write: false, notes: [] }), status: "uncovered", notes: [],
        evidence: { unit: files(ix.local.filter((t) => named.test(t.src))), "isolated-db": files(ix.scenarios.filter((t) => named.test(t.src))) },
      }));
    }
  }
  const modelFile = "tests/integrity/model.ts";
  const msrc = read(modelFile);
  for (const e of MODEL) {
    e.dependents.forEach((d, i) => {
      const at = msrc.indexOf(d.slice(0, 40));
      out.push(settle({
        id: `dependency:${e.key}#${i}`, kind: "dependency", name: `${e.label}: ${d}`, file: modelFile, line: at >= 0 ? lineOf(msrc, at) : 1,
        area: e.key, verb: null, write: false, requires: ["isolated-db"], status: "uncovered", notes: ["declared dependent (integrity model)"],
        // Only a scenario that declares this data type in `covers` speaks for its dependents.
        evidence: { "isolated-db": files(ix.scenarios.filter((s) => new RegExp(`["'\`]${escapeRe(e.key)}\\.[a-zA-Z]+\\.(api|ui|chat)["'\`]`).test(s.src))) },
      }));
    });
  }
  return out;
}

// ── 13. Record type × verb ───────────────────────────────────────────────────

/** Requirement 2: every supported operation for every record type. A verb no
 *  door offers is `unsupported` — listed, never counted as passing. */
function recordOperationOps(routeOps: Operation[], toolOps: Operation[], ix: EvidenceIndex): Operation[] {
  const out: Operation[] = [];
  for (const e of MODEL.filter((m) => !m.system)) {
    for (const verb of VERBS) {
      const doors = [
        ...routeOps.filter((r) => r.area === e.key && r.verb === verb),
        ...toolOps.filter((t) => t.area === e.key && t.verb === verb),
      ];
      const coverRe = new RegExp(`["'\`]${escapeRe(e.key)}\\.(\\w+)\\.(api|ui|chat)["'\`]`, "g");
      const scen = files(ix.scenarios.filter((s) => {
        for (const m of s.src.matchAll(coverRe)) if (verbOfCoverOp(m[1]) === verb) return true;
        return false;
      }));
      const op: Operation = {
        id: `record-operation:${e.key}.${verb}`, kind: "record-operation", name: `${e.label} — ${verb}`, file: "tests/integrity/model.ts", line: 1,
        area: e.key, verb, write: verb !== "retrieve", requires: requirementsFor({ kind: "record-operation", write: true, notes: [] }),
        status: doors.length ? "uncovered" : "unsupported",
        notes: doors.length ? [`doors: ${doors.map((d) => d.name).join(", ")}`] : ["no route or chat tool offers this verb"],
        evidence: {
          "isolated-db": scen,
          unit: [...new Set(doors.flatMap((d) => d.evidence.unit ?? []))].sort(),
        },
      };
      out.push(settle(op));
    }
  }
  return out;
}

function verbOfCoverOp(o: string): Verb | null {
  const map: Record<string, Verb> = {
    create: "create", duplicate: "create", read: "retrieve", list: "retrieve", edit: "edit", delete: "delete", archive: "delete", purge: "delete",
    restore: "restore", restoreVersion: "restore", transfer: "transfer", nest: "transfer", link: "link", share: "link", unshare: "unlink", unlink: "unlink",
    complete: "complete", pay: "complete", checkin: "complete", autopay: "complete", cancel: "reverse", unpay: "reverse", uncheck: "reverse",
    dismiss: "reverse", pause: "recur", skip: "recur", reschedule: "recur", salvage: "correct-history", correct: "correct-history",
  };
  return map[o] ?? null;
}

// ── 14. Migrations ───────────────────────────────────────────────────────────

function migrationOps(): Operation[] {
  const script = exists("scripts/test-migrations.sh") ? read("scripts/test-migrations.sh") : "";
  const replaysAll = /migrations\/\*\.sql|for f in .*migrations/.test(script);
  return walk("migrations", (f) => /\.sql$/.test(f)).sort().map((file) => settle({
    id: `migration:${path.basename(file)}`, kind: "migration", name: path.basename(file), file, line: 1, area: "schema", verb: null, write: true,
    requires: requirementsFor({ kind: "migration", write: true, notes: [] }), status: "uncovered", notes: [],
    evidence: { "migration-replay": replaysAll || script.includes(path.basename(file)) ? ["scripts/test-migrations.sh"] : [] },
  }));
}

// ── The registry ─────────────────────────────────────────────────────────────

export interface Registry {
  operations: Operation[];
  byKind: Record<Kind, Operation[]>;
  evidence: EvidenceIndex;
}

export interface RegistryInput {
  toolNames: string[];
  mcpTools: Array<{ name: string; chatTool: string | null; readOnly: boolean }>;
}

export function buildRegistry(input: RegistryInput): Registry {
  const ix = buildEvidenceIndex();
  const routes = apiRouteOps(ix);
  const tools = aiToolOps(ix, input.toolNames);
  const operations = [
    ...routes,
    ...tools,
    ...mcpToolOps(ix, input.mcpTools),
    ...screenOps(ix),
    ...uiActionOps(ix, routes),
    ...dbOps(ix),
    ...calculationOps(ix),
    ...jobOps(ix, routes),
    ...settingOps(ix),
    ...integrationOps(ix),
    ...dependencyOps(ix),
    ...recordOperationOps(routes, tools, ix),
    ...migrationOps(),
  ];
  // Ids are the baseline's keys: two operations with one id would hide each other.
  const seen = new Map<string, number>();
  for (const op of operations) {
    const n = seen.get(op.id) ?? 0;
    seen.set(op.id, n + 1);
    if (n) op.id = `${op.id}~${n + 1}`;
  }
  const byKind = Object.fromEntries(KINDS.map((k) => [k, operations.filter((o) => o.kind === k)])) as Record<Kind, Operation[]>;
  return { operations, byKind, evidence: ix };
}

/** The evidence kinds an operation meets, as the baseline stores them. */
export const metOf = (op: Operation): Evidence[] => op.requires.filter((r) => (op.evidence[r]?.length ?? 0) > 0);
