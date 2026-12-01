// The single-implementation register's guard (docs/INTEGRITY_REGISTER.md).
//
// Owner, 2026-12-01: every business calculation, classification, ownership
// rule, permission, filter and relationship has ONE authoritative
// implementation, and a recurring category of defect becomes a permanent
// architectural safeguard — not another isolated regression test.
//
// Each row below names a concept, the ONE function the product must call for
// it, and the source shapes that re-implement it. The scan counts every such
// shape outside the canonical module. It is a RATCHET against the checked-in
// baseline (tests/fixtures/single-implementation-baseline.json), which lists
// every known violation by file and matched text:
//   - a violation that is not in the baseline FAILS (a new copy appeared —
//     even when another one was fixed in the same change);
//   - a baseline entry that is no longer found FAILS (a copy was removed —
//     lower the baseline in the same change, so the progress is locked in).
// Lowering the baseline: `SINGLE_IMPL_WRITE=1 npx vitest run
// tests/single-implementation-register.test.ts` rewrites the file from the
// source. It refuses when any row would GROW, so it cannot be used to accept
// a new copy; a reviewer reads the diff.
//
// This file folds in two older chain guards as rows (their patterns and
// allowlists unchanged, baseline 0): sync-rules-guards §1
// (`asset-value-currentvalue-chain`) and no-inline-liability-field-chains
// (`liability-field-chains`).
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { queryClient } from "../client/src/lib/queryClient";
import { invalidateDomains, __resetManifestCoverage, DERIVED_KEY_SHAPES } from "../client/src/lib/cache-bus";
import { bootstrapSeedEntries } from "../client/src/lib/bootstrap-seed-keys";
import type { Domain } from "@shared/entity-domains";

const ROOT = path.resolve(__dirname, "..");
const BASELINE_PATH = path.join(ROOT, "tests/fixtures/single-implementation-baseline.json");
const REGISTER = "docs/INTEGRITY_REGISTER.md";
const PRODUCT_DIRS = ["client/src", "server", "shared"];

// ─── Source walking (from sync-rules-guards / no-inline-liability-field-chains) ───

type Source = { rel: string; text: string };
let _sources: Source[] | null = null;
function allSources(): Source[] {
  if (_sources) return _sources;
  const out: Source[] = [];
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
      if (e.name === "node_modules" || e.name === "dist" || e.name.startsWith(".")) continue;
      const rel = `${dir}/${e.name}`;
      if (e.isDirectory()) walk(rel);
      else if (/\.tsx?$/.test(e.name) && !/\.test\.tsx?$/.test(e.name)) out.push({ rel, text: fs.readFileSync(path.join(ROOT, rel), "utf8") });
    }
  };
  PRODUCT_DIRS.forEach(walk);
  _sources = out;
  return out;
}
const inDirs = (rel: string, dirs: string[]) => dirs.some((d) => rel === d || rel.startsWith(d.endsWith("/") ? d : `${d}/`));

/** Logical lines: a line ending in `??` or `||` is joined with the next, so a
 *  fallback chain written one operand per line is ONE match. Comment lines
 *  are dropped (they describe old code). */
function logicalLines(text: string): Array<{ line: number; text: string }> {
  const raw = text.split("\n");
  const out: Array<{ line: number; text: string }> = [];
  for (let i = 0; i < raw.length; i++) {
    if (/^\s*(\/\/|\*|\/\*)/.test(raw[i])) continue;
    const start = i;
    let t = raw[i];
    while (/(\?\?|\|\|)\s*$/.test(t) && i + 1 < raw.length) t += " " + raw[++i].trim();
    out.push({ line: start + 1, text: t });
  }
  return out;
}

// ─── The table ────────────────────────────────────────────────────────

type Allow = { file: string; reason: string; line?: RegExp };
type Violation = { file: string; match: string; line?: number };
type Row = {
  id: string;
  concept: string;
  /** The ONE implementation the product must call instead. */
  canonical: string;
  /** Section of docs/INTEGRITY_REGISTER.md. */
  section: string;
  forbid?: RegExp[];
  /** Lines in these files are not violations (each with its reason). */
  allow?: Allow[];
  /** A line that matches this is not a violation of the row (e.g. it already calls the canonical function). */
  exceptLine?: RegExp;
  scanDirs?: string[];
  /** Rows that are not line patterns compute their violations themselves. */
  collect?: () => Violation[] | Promise<Violation[]>;
};

const VALUE_KEYS = "currentValue|value|marketValue|estimatedValue|purchasePrice|cost|amount|price|balance|currentBalance|remainingBalance|loanBalance|monthlyPayment|monthlyAmount|monthlyCost|minimumPayment|originalBalance|originalLoanAmount|creditLimit|paymentAmount";
const FIELD_RECEIVER = String.raw`(?:\b(?:f|fin|finance|rf|lf|src|other|housing|fields|\w+Fields)|\.fields)\??\.`;
const FIELD_CHAIN = new RegExp(
  `${FIELD_RECEIVER}(?:${VALUE_KEYS})\\b\\)?\\s*(?:\\?\\?|\\|\\|)\\s*(?:\\w+\\()?[\\w?.]*?${FIELD_RECEIVER}(?:${VALUE_KEYS})\\b`,
);

const ROWS: Row[] = [
  // 1 ─ Net worth / balance sheet
  {
    id: "net-worth",
    concept: "Net worth, total assets and total debt",
    canonical: "server/net-worth-history.ts#balanceSheetLines → financeSnapshot; client/src/lib/net-worth-view.ts#netWorthView",
    section: "net-worth",
    forbid: [
      /\bcomputeNetWorth\(/,
      /\bcalculateNetWorth\(/,
      /\b(?:snap|snapshot|fin|enh|data|financeSnapshot)\??\.total(?:AssetValue|Liabilities)\b/,
      /\.reduce\([^;]*\bresolve(?:AssetValue|LiabilityBalance)\(/,
      /\basync getProfileAssetValue\(/,
    ],
    allow: [
      { file: "shared/net-worth.ts", reason: "defines computeNetWorth / balanceSheetFromSnapshot" },
      { file: "shared/finance-calc.ts", reason: "defines calculateNetWorth (connected-finance ledger)" },
      { file: "client/src/lib/net-worth-view.ts", reason: "the client's one reader of the snapshot" },
      { file: "server/net-worth-history.ts", reason: "the balance sheet itself" },
      { file: "server/supabase-storage.ts", reason: "takeNetWorthSnapshot writes the audit log (NW1: never what a screen compares)", line: /const (assetsTotal|liabilitiesTotal) = Number\(fin\./ },
    ],
  },
  // 2 ─ Asset value / liability fields
  {
    id: "asset-value",
    concept: "An asset's value, a debt's balance, a bill's payment (field fallback chains)",
    canonical: "shared/asset-value.ts#resolveAssetValue / resolveLiabilityBalance; shared/liability-fields.ts#readBalance / readMonthlyPayment / readOriginalBalance",
    section: "asset-value",
    forbid: [FIELD_CHAIN, /\bresolve(?:AssetValue|LiabilityBalance)\w*\(\s*[\w?.]*[fF]ields\s*[),]/],
    exceptLine: /!!\(/, // "is any of these keys present?" decides a kind, not a value
    allow: [
      { file: "shared/asset-value.ts", reason: "the resolvers" },
      { file: "shared/liability-fields.ts", reason: "the canonical readers" },
    ],
  },
  {
    id: "asset-value-server-copies",
    concept: "A second payment / balance resolver on the server",
    canonical: "shared/liability-fields.ts#readMonthlyPayment / readBalance",
    section: "asset-value",
    forbid: [/\bfunction resolveMonthlyPayment\(/, /\bfunction extractBaseLoans\(/, /\bfunction extractMonthlyExpense\(/, /import \{[^}]*\bresolve\w+[^}]*\} from ["'](?:\.\/|\.\.\/server\/)supabase-storage["']/],
  },
  {
    // Folded in from tests/sync-rules-guards.test.ts §1 (unchanged).
    id: "asset-value-currentvalue-chain",
    concept: "An asset's value read with an inline currentValue fallback chain (Rule 1)",
    canonical: "shared/asset-value.ts#resolveAssetValue",
    section: "asset-value",
    forbid: [/currentValue\s*(\|\||\?\?)\s*[\w.?]*(value|Value|purchasePrice|marketValue|estimatedValue|balance)\b/],
    allow: [
      { file: "shared/asset-value.ts", reason: "the resolver itself" },
      { file: "client/src/components/asset/CurrentValueCard.tsx", reason: "the user's typed number (userEnteredValue/currentValue)" },
      { file: "server/valuation/service.ts", reason: "mirror: is currentValue present / estimator-owned?" },
      { file: "server/routes.ts", reason: "lookup-value: the value the user typed" },
    ],
  },
  {
    // Folded in from tests/no-inline-liability-field-chains.test.ts (unchanged).
    id: "liability-field-chains",
    concept: "A loan's APR, balance or payment read through an inline alias chain (Rule 11, L3)",
    canonical: "shared/liability-fields.ts#readInterestRatePct / readBalance / readMonthlyPayment",
    section: "asset-value",
    forbid: [
      /\bannualInterestRate\s*\?\?/,
      /\bf\.apr\s*\?\?/,
      /interestRate\s*\|\|\s*\w*\.?rate\s*\|\|\s*\w*\.?apr/,
      /\.apr\s*\?\?\s*[\w.]*interestRate/,
      /monthlyPayment\s*\?\?\s*[\w.?\s]*monthlyAmount/,
      /monthlyAmount\s*\?\?\s*[\w.?\s]*monthlyPayment/,
      /currentBalance\s*\?\?\s*[\w.?\s]*remainingBalance/,
      /remainingBalance\s*\?\?\s*[\w.?\s]*\.balance\b/,
    ],
    allow: [
      { file: "shared/liability-fields.ts", reason: "the canonical readers" },
      { file: "shared/asset-value.ts", reason: "the value resolver they delegate to" },
    ],
  },
  // 4 ─ Profile scope / ownership
  {
    id: "profile-scope",
    concept: "Is this record in the selected profile scope?",
    canonical: "shared/profile-filter.ts#passesProfileFilter (records); shared/ownership-model.ts#itemVisibleForSelection (holdings); server/net-worth-history.ts#scopeShare (money)",
    section: "profile-scope",
    forbid: [/\.linkedProfiles\)?\??\.(?:some|includes)\(/, /\b(?:filterIds|fpIds)\.includes\(/],
    allow: [
      { file: "server/net-worth-history.ts", reason: "the balance sheet's own scope" },
      { file: "client/src/components/CalendarView.tsx", reason: "the event form's own checkbox state, not a scope read" },
      { file: "server/merge-profiles.ts", reason: "write path: re-points records from the merged profile" },
      { file: "server/supabase-storage.ts", reason: "write path: linking a document to its parent", line: /!doc\.linkedProfiles\.includes\(parentId\)/ },
      { file: "server/supabase-storage.ts", reason: "write path: which links an update ADDS", line: /!existing\.linkedProfiles\.includes\(pid\)/ },
      { file: "client/src/pages/dashboard.tsx", reason: "the filter chip's label (names the selection)", line: /\.map\(\(p: any\) => p\.name\)/ },
    ],
  },
  // 5 ─ Dates
  {
    id: "local-today",
    concept: "Today, as a calendar day in the user's zone",
    canonical: "shared/timezone.ts#getUserToday / toLocalDateStr (server); client/src/lib/format.ts#parseLocalDate (client)",
    section: "local-day",
    forbid: [/new Date\(\)\.toISOString\(\)\.(?:slice|split|substring|substr)\(/],
  },
  {
    id: "day-difference",
    concept: "Days between two calendar days (private day-difference helpers)",
    canonical: "shared/date-rules.ts#daysBetweenISO / daysUntilISO",
    section: "local-day",
    forbid: [/\bfunction (?:daysBetween|dayDiff|daysDiff|daysFromToday|diffDays)\s*\(/, /\bconst (?:daysBetween|dayDiff|daysDiff|daysFromToday|diffDays)\s*=\s*(?:\([^)]*\)|\w+)\s*(?::\s*[\w |]+)?\s*=>/],
    allow: [
      { file: "shared/date-rules.ts", reason: "the canonical day arithmetic" },
      { file: "client/src/lib/dates.ts", reason: "the client's day-from-today, in the browser's zone" },
    ],
  },
  {
    id: "bill-next-date",
    concept: "A bill's next due date (A7: an elapsed recurring date is assumed paid)",
    canonical: "shared/bills-timeline.ts#nextBillDate / rollBillsForward / upcomingBillDate / nextBillDateForFields",
    section: "bill-next-date",
    scanDirs: ["client/src"],
    forbid: [/\b(?:o|ob|b|bill|obligation|full|linkedMonthlyBill)\??\.nextDueDate\b(?!\s*=[^=])/, /\)\??\.nextDueDate\b(?!\s*=[^=])/],
    exceptLine: /nextBillDate|rollBillsForward|upcomingBillDate|shownOccurrenceToPay|deriveScheduleFields/,
    allow: [
      { file: "client/src/pages/wellness.tsx", reason: "appointments and refills are one-off dates, not bills" },
      { file: "client/src/components/CalendarManagerPanel.tsx", reason: "previewing the payload about to be created", line: /preview\.payload/ },
    ],
  },
  {
    id: "task-done",
    concept: "Is a task (occurrence) done / open / overdue?",
    canonical: "shared/task-occurrences.ts#isTaskOccurrenceDone; shared/task-counts.ts#countTasksByDay",
    section: "task-done",
    forbid: [/(?:filter|some|every|find)\(\s*\(?\w+(?::\s*any)?\)?\s*=>[^;]*\bstatus\s*[!=]==?\s*["']done["']/],
    exceptLine: /\bo\.status\b/, // a recurring series' OCCURRENCE status, not a task row
    allow: [
      { file: "shared/task-occurrences.ts", reason: "the rule" },
      { file: "shared/task-counts.ts", reason: "the counts" },
    ],
  },
  // 6 ─ Counts
  {
    id: "counts",
    concept: "Open / overdue task counts shown on a screen",
    canonical: "shared/task-counts.ts#countTasksByDay",
    section: "counts",
    scanDirs: ["client/src"],
    forbid: [/\.activeTasks\b/, /\b(?:enhanced|old)\??\.overdueTasks\b/],
  },
  // 7 ─ Period totals and monthly normalisation
  {
    id: "period-spend",
    concept: "This month's spending / income / budget spent (month filter on rows)",
    canonical: "server financeSnapshot (server/supabase-storage.ts getDashboardEnhanced) over shared/expense-ledger.ts#monthlySpend / rowsInMonth / spendByCategory",
    section: "period-totals",
    forbid: [/\.date\b[^;]{0,30}\.(?:startsWith\(|slice\(0,\s*7\)\s*[!=]==)/, /\bexport function (?:spendByCategory|sumByCategory|calculateSpendingByCategory|periodTotals|totalSpend)\(/],
    exceptLine: /\bo\.date\.slice\(0, 7\)/, // picking an occurrence of a series by month, not a total
    allow: [
      { file: "shared/expense-ledger.ts", reason: "the ledger" },
      { file: "server/supabase-storage.ts", reason: "getDashboardEnhanced: the financeSnapshot itself (the canon every screen reads)", line: /\b(?:userYearMonth|lastMonthYM)\b/ },
    ],
  },
  {
    id: "monthly-normalisation",
    concept: "An amount per week / year / quarter as a monthly amount",
    canonical: "shared/obligation-windows.ts#toMonthlyAmount",
    section: "monthly-normalisation",
    forbid: [/\b(?:52|26|365)\s*\)?\s*\/\s*12\b/, /\b4\.3\d+\b/],
    allow: [
      { file: "shared/obligation-windows.ts", reason: "the canonical normaliser" },
      { file: "shared/spending-baseline.ts", reason: "converts a window's DAYS into months, not an amount" },
    ],
  },
  // 8 ─ Cache keys (computed rows below)
  { id: "cache-key-reachable", concept: "Every query key is reached by a write's invalidation", canonical: "client/src/lib/cache-bus.ts#domainKeys / DERIVED_ENDPOINT_DEPENDENCIES / DERIVED_KEY_SHAPES", section: "cache-keys", collect: () => cacheKeyReachability() },
  { id: "cache-key-template", concept: "No template-literal query keys (one logical key, one shape)", canonical: "shared/query-keys.ts#scopedKey (array keys with the id as its own segment)", section: "cache-keys", scanDirs: ["client/src"], forbid: [/queryKey:\s*\[\s*`/] },
  { id: "cache-key-seed-shape", concept: "A bootstrap seed key is a key some reader builds", canonical: "client/src/lib/bootstrap-seed-keys.ts#bootstrapSeedEntries over shared/query-keys.ts#scopedKey", section: "cache-keys", collect: () => seedKeysWithoutReader() },
  // 9 ─ AI chat, AI modes, workspace AI, spreadsheet functions
  {
    id: "ai-money-totals",
    concept: "Chat tools, AI modes and spreadsheet functions summing money themselves",
    canonical: "the server financeSnapshot / shared/expense-ledger.ts (the figures every screen shows)",
    section: "ai-and-sheets",
    scanDirs: ["server/ai-engine.ts", "server/ai-modes.ts", "server/ai-financial-snapshot.ts", "server/insights-engine.ts", "server/workspace-ai.ts", "server/workspace-intel.ts", "client/src/lib/sheet-functions.ts"],
    forbid: [/\.reduce\([^;]*\.amount\b/],
  },
  {
    id: "goal-progress",
    concept: "A goal's progress percent",
    canonical: "none yet — to be created as shared/goal-progress.ts#goalProgressPct",
    section: "goal-progress",
    forbid: [/\(\s*(?:\w+\.)?(?:current\w*|heroVal)\s*\/\s*[\w.]*\btarget\b/, /\(\s*[\w.]*current\s*\/\s*[\w.]*target\s*\)/i],
  },
  {
    id: "tracker-latest",
    concept: "A tracker's latest reading",
    canonical: "none yet — to be created beside shared/tracker-summary.ts#summarizeTrackerToday",
    section: "tracker-latest",
    forbid: [/\b(?:t|tr|tracker|bpTracker)\??\.entries\[\s*\w+\??\.entries\.length\s*-\s*1\s*\]/, /\bfunction pickLatest\w*\(/],
  },
  // 10 ─ Type sets, duplicate detection
  {
    id: "type-sets",
    concept: "Which profile types are assets / debts / bills (literal type sets)",
    canonical: "shared/asset-value.ts#isAssetProfile / isAssetTabProfile / isNetWorthLiabilityProfile; shared/liability-types.ts#isRecurringBillProfile; shared/debt-payments-timeline.ts#isCalendarDebtProfile",
    section: "type-sets",
    forbid: [/(?:new Set\(|\[)\s*\[?\s*["'](?:vehicle|property|loan|mortgage|credit_card|subscription|asset|investment|liability)["']\s*,\s*["'](?:vehicle|property|loan|mortgage|credit_card|subscription|asset|investment|liability|account|auto_loan|student_loan|personal_loan|real_estate|electronics)["']/],
    exceptLine: /["'](?:self|person|pet)["']/, // an enumeration of every type, not an asset/debt classification
    allow: [
      { file: "shared/asset-value.ts", reason: "the classifiers" },
      { file: "shared/liability-types.ts", reason: "the liability type table" },
      { file: "shared/account-kinds.ts", reason: "the account kind table" },
    ],
  },
  {
    id: "person-types",
    concept: "Which profile types are people",
    canonical: "shared/scope.ts#PERSON_TYPES / isPersonType / isPersonLikeType; shared/entity-classify.ts#offerablePeople",
    section: "type-sets",
    forbid: [/\[\s*["'](?:self|person|pet)["']\s*,\s*["'](?:self|person|pet)["']/],
    exceptLine: /["'](?:subscription|liability|loan)["']/, // an enumeration of every type
    allow: [
      { file: "shared/scope.ts", reason: "the person-type set" },
      { file: "shared/entity-classify.ts", reason: "offerablePeople" },
    ],
  },
  {
    id: "recurring-bill-test",
    concept: "Is this profile a recurring bill?",
    canonical: "shared/liability-types.ts#isRecurringBillProfile",
    section: "type-sets",
    forbid: [/\bisRecurringBill\(\s*[\w?.]*\.(?:type_key|typeKey)\b/],
  },
  {
    id: "duplicate-detection",
    concept: "Is this money a duplicate? (I14: never by content)",
    canonical: "shared/duplicate-guard.ts#findPossibleDuplicates (scores nothing for transactions) + server/idempotent-id.ts",
    section: "duplicate-detection",
    forbid: [/\bfindDuplicateExpense\(/, /\bdate\s*===\s*[\w.]+\.date\s*&&\s*Math\.abs\(\s*[\w.]*amount/],
  },
  // Import graph ─ shared/domain/* is wired in or deleted
  { id: "domain-unused-exports", concept: "Every shared/domain export has a product importer", canonical: "wire the module into the product, or delete it", section: "domain-layer", collect: () => unusedDomainExports() },
];

// ─── Line-pattern rows ────────────────────────────────────────────────

function scanRow(row: Row): Violation[] {
  const out: Violation[] = [];
  const dirs = row.scanDirs ?? PRODUCT_DIRS;
  for (const { rel, text } of allSources()) {
    if (!inDirs(rel, dirs)) continue;
    const fileAllows = (row.allow ?? []).filter((a) => a.file === rel);
    if (fileAllows.some((a) => !a.line)) continue;
    for (const { line, text: t } of logicalLines(text)) {
      if (!row.forbid!.some((re) => re.test(t))) continue;
      if (row.exceptLine && row.exceptLine.test(t)) continue;
      if (fileAllows.some((a) => a.line!.test(t))) continue;
      out.push({ file: rel, match: t.trim().replace(/\s+/g, " ").slice(0, 200), line });
    }
  }
  return out;
}

// ─── Cache keys ───────────────────────────────────────────────────────

/** Every `queryKey: [ … ]` literal in the client, as its elements' source text. */
function queryKeyLiterals(): Array<{ file: string; line: number; text: string; elements: string[] }> {
  const out: Array<{ file: string; line: number; text: string; elements: string[] }> = [];
  for (const { rel, text } of allSources()) {
    if (!rel.startsWith("client/src/")) continue;
    const re = /queryKey:\s*\[/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text))) {
      const open = m.index + m[0].length - 1;
      let depth = 0, i = open, inStr: string | null = null;
      for (; i < text.length; i++) {
        const c = text[i];
        if (inStr) { if (c === "\\") { i++; continue; } if (c === inStr) inStr = null; continue; }
        if (c === '"' || c === "'" || c === "`") { inStr = c; continue; }
        if (c === "[" || c === "(" || c === "{") depth++;
        else if (c === "]" || c === ")" || c === "}") { depth--; if (depth === 0) break; }
      }
      const body = text.slice(open + 1, i);
      const lineNo = text.slice(0, m.index).split("\n").length;
      const lineText = text.split("\n")[lineNo - 1] ?? "";
      if (/^\s*(\/\/|\*)/.test(lineText)) continue;
      out.push({ file: rel, line: lineNo, text: `[${body}]`.replace(/\s+/g, " ").slice(0, 200), elements: splitTopLevel(body) });
    }
  }
  return out;
}
function splitTopLevel(body: string): string[] {
  const parts: string[] = [];
  let depth = 0, cur = "", inStr: string | null = null;
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (inStr) { cur += c; if (c === "\\") { cur += body[++i] ?? ""; continue; } if (c === inStr) inStr = null; continue; }
    if (c === '"' || c === "'" || c === "`") { inStr = c; cur += c; continue; }
    if ("[({".includes(c)) depth++;
    if ("])}".includes(c)) depth--;
    if (c === "," && depth === 0) { parts.push(cur.trim()); cur = ""; continue; }
    cur += c;
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}
const STRING_LIT = /^(["'])(.*)\1$/;

/** First segments that are not account data a write can change (each with its reason). */
const KEY_ALLOW: Record<string, string> = {
  "/api/auth/me": "the signed-in user, not account data",
  "/api/version": "the deployment's version",
  "/api/profile-types": "the fixed type registry, not account data",
  "/api/oauth/authorize-info": "a one-shot read of an OAuth request's client",
  "/api/calendar/status": "the external calendar connection's status",
  "/api/calendar/sync-status": "the external calendar connection's status",
};

// Every domain a write's manifest can name, except "everything" (chat's catch-all).
const WRITE_DOMAINS: Domain[] = [
  "tasks", "habits", "trackers", "profiles", "assets", "liabilities", "people", "documents", "expenses", "incomes",
  "obligations", "budgets", "goals", "events", "journal", "notifications", "preferences", "artifacts",
] as Domain[];

async function cacheKeyReachability(): Promise<Violation[]> {
  const literals = queryKeyLiterals().filter((k) => STRING_LIT.test(k.elements[0] ?? ""));
  // The key as the cache would hold it: literal strings kept, anything computed
  // stands in as "x", spreads (`...ids`) are empty.
  const synth = (els: string[]) => els.filter((e) => !e.startsWith("...")).map((e) => (STRING_LIT.test(e) ? e.replace(STRING_LIT, "$2") : "x"));
  const shapes = new Map<string, unknown[]>();
  for (const k of literals) shapes.set(JSON.stringify(synth(k.elements)), synth(k.elements));
  queryClient.clear();
  for (const key of shapes.values()) queryClient.setQueryData(key, { probe: true });
  __resetManifestCoverage();
  for (const d of WRITE_DOMAINS) await invalidateDomains(d);
  const reached = (key: unknown[]) =>
    queryClient.getQueryState(key)?.isInvalidated === true || DERIVED_KEY_SHAPES.some((s) => s.matches(key));
  const out: Violation[] = [];
  for (const k of literals) {
    const key = synth(k.elements);
    if (KEY_ALLOW[String(key[0])]) continue;
    if (!String(key[0]).startsWith("/api/")) continue; // local UI state keys, not server data
    if (!reached(key)) out.push({ file: k.file, match: k.text, line: k.line });
  }
  queryClient.clear();
  return out;
}

/** A shape token for a key element: literal strings as themselves; scope, ids
 *  and month by what the variable is called; anything else "*". */
function shapeToken(el: string): string {
  if (STRING_LIT.test(el)) return el.replace(STRING_LIT, "$2");
  if (/^\.\.\.\s*[\w.]*(?:ids|Ids|IDs|selection|selected)\b/.test(el) || /^\.\.\./.test(el)) return "<ids>";
  if (/(?:^|\W)(?:filterMode|mode|scopeMode|profileMode)\b/.test(el)) return "<mode>";
  if (/month|ym\b|yearMonth/i.test(el)) return "<month>";
  return "*";
}
function seedKeysWithoutReader(): Violation[] {
  // Every reader shape: literal keys, and scopedKey("/api/x", mode, ids, …extras) calls.
  const readers: string[][] = queryKeyLiterals().map((k) => k.elements.map(shapeToken));
  for (const { rel, text } of allSources()) {
    if (!rel.startsWith("client/src/") || rel === "client/src/lib/bootstrap-seed-keys.ts") continue;
    for (const m of text.matchAll(/\bscopedKey\(([^;]*?)\)/g)) {
      const args = splitTopLevel(m[1]);
      if (!STRING_LIT.test(args[0] ?? "")) continue;
      readers.push([args[0].replace(STRING_LIT, "$2"), "<mode>", "<ids>", ...args.slice(3).map(shapeToken)]);
    }
    // goalsQueryKey(ids) is scopedKey("/api/goals", mode, ids).
    if (/\bgoalsQueryKey\(/.test(text)) readers.push(["/api/goals", "<mode>", "<ids>"]);
  }
  const fits = (seed: string[], reader: string[]) =>
    seed.length === reader.length && seed.every((s, i) => s === reader[i] || reader[i] === "*" || (s === "<month>" && reader[i] === "*"));
  const all = {
    stats: 1, enhanced: 1, profiles: [], incomes: [], budgetSummary: {}, expenses: [], budgets: [], obligations: [], assetPartyLinks: [],
    liabilityProfileLinks: [], tasks: [], habits: [], goals: [], journal: [], events: [], documents: [], trackers: [], netWorthHistory: {},
    notifications: [], calendarTimeline: { items: [], start: "2026-12-01", end: "2027-01-15" },
  };
  const MODE = "everyone", MONTH = "2026-12";
  const seedShape = (key: unknown[]) =>
    key.map((s, i) => (i > 0 && s === MODE ? "<mode>" : s === MONTH ? "<month>" : i > 0 && /^\d{4}-\d{2}-\d{2}$/.test(String(s)) ? "*" : String(s)))
      // the selection's ids sit right after the scope (none in "everyone")
      .flatMap((s, i, arr) => (s === "<mode>" ? ["<mode>", "<ids>"] : [s]));
  const out: Violation[] = [];
  for (const { key } of bootstrapSeedEntries(all, MODE, [], MONTH)) {
    const shape = seedShape(key);
    if (!readers.some((r) => fits(shape, r))) out.push({ file: "client/src/lib/bootstrap-seed-keys.ts", match: JSON.stringify(shape) });
  }
  return out;
}

// ─── Import graph: shared/domain/* ────────────────────────────────────

/** Modules another PR is replacing (test-data classification); left out here. */
const DOMAIN_SKIP = new Set(["shared/domain/data-environment.ts", "shared/domain/index.ts"]);
function unusedDomainExports(): Violation[] {
  const domainDir = path.join(ROOT, "shared/domain");
  const modules = fs.readdirSync(domainDir).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts")).map((f) => `shared/domain/${f}`);
  const exportsOf = new Map<string, string[]>();
  for (const mod of modules) {
    const text = fs.readFileSync(path.join(ROOT, mod), "utf8");
    exportsOf.set(mod, [...text.matchAll(/^export\s+(?:async\s+)?(?:function\*?|const|let|class|enum)\s+(\w+)/gm)].map((m) => m[1]));
  }
  const used = new Set<string>(); // "module#name"
  const resolveSpec = (fromRel: string, spec: string): string | null => {
    let abs: string;
    if (spec.startsWith("@shared/")) abs = path.join(ROOT, "shared", spec.slice("@shared/".length));
    else if (spec.startsWith(".")) abs = path.resolve(path.dirname(path.join(ROOT, fromRel)), spec);
    else return null;
    const rel = path.relative(ROOT, abs).split(path.sep).join("/");
    if (rel === "shared/domain" || rel === "shared/domain/index") return "shared/domain/index.ts";
    if (rel.startsWith("shared/domain/")) return `${rel.replace(/\.ts$/, "")}.ts`;
    return null;
  };
  for (const { rel, text } of allSources()) {
    if (rel.startsWith("shared/domain/")) continue; // the layer importing itself is not the product calling it
    for (const m of text.matchAll(/import\s+(?:type\s+)?([\s\S]*?)\s+from\s+["']([^"']+)["']/g)) {
      const target = resolveSpec(rel, m[2]);
      if (!target) continue;
      const clause = m[1];
      const ns = clause.match(/\*\s+as\s+(\w+)/);
      const names = (clause.match(/\{([\s\S]*)\}/)?.[1] ?? "").split(",").map((s) => s.trim().replace(/^type\s+/, "").split(/\s+as\s+/)[0]).filter(Boolean);
      const candidates = target === "shared/domain/index.ts" ? modules : [target];
      for (const mod of candidates) {
        for (const name of exportsOf.get(mod) ?? []) {
          if (names.includes(name) || (ns && new RegExp(`\\b${ns[1]}\\.${name}\\b`).test(text))) used.add(`${mod}#${name}`);
        }
      }
    }
  }
  const out: Violation[] = [];
  for (const mod of modules) {
    if (DOMAIN_SKIP.has(mod)) continue;
    for (const name of exportsOf.get(mod) ?? []) {
      if (!used.has(`${mod}#${name}`)) out.push({ file: mod, match: `unused — scheduled: ${name}` });
    }
  }
  return out;
}

// ─── The ratchet ──────────────────────────────────────────────────────

type BaselineEntry = { canonical: string; guard: string; violations: Array<{ file: string; match: string }> };
type Baseline = Record<string, BaselineEntry>;

async function violationsOf(row: Row): Promise<Violation[]> {
  return row.collect ? await row.collect() : scanRow(row);
}
const keyOf = (v: { file: string; match: string }) => `${v.file}\u0000${v.match}`;
function multiset(vs: Array<{ file: string; match: string }>): Map<string, number> {
  const m = new Map<string, number>();
  for (const v of vs) m.set(keyOf(v), (m.get(keyOf(v)) ?? 0) + 1);
  return m;
}
function readBaseline(): Baseline {
  return fs.existsSync(BASELINE_PATH) ? JSON.parse(fs.readFileSync(BASELINE_PATH, "utf8")) : {};
}

const CURRENT = new Map<string, Violation[]>();
const current = async (row: Row) => {
  if (!CURRENT.has(row.id)) CURRENT.set(row.id, await violationsOf(row));
  return CURRENT.get(row.id)!;
};

describe("single-implementation register — the ratchet", () => {
  const baseline = readBaseline();

  it("row ids are unique, kebab-case, and each names a canonical function and a register section", () => {
    const ids = ROWS.map((r) => r.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const r of ROWS) {
      expect(r.id).toMatch(/^[a-z][a-z0-9-]*$/);
      expect(r.canonical.length).toBeGreaterThan(5);
      expect(!!r.forbid || !!r.collect).toBe(true);
    }
    const register = fs.readFileSync(path.join(ROOT, REGISTER), "utf8");
    for (const r of ROWS) expect(register, `${REGISTER} has no section anchor "${r.section}" for row ${r.id}`).toContain(`<a id="${r.section}"></a>`);
  });

  if (process.env.SINGLE_IMPL_REPORT) {
    // Every current violation WITH its line, for the register's tables.
    it("writes a report of the current violations", async () => {
      const report: Record<string, Violation[]> = {};
      for (const row of ROWS) report[row.id] = await current(row);
      fs.writeFileSync(process.env.SINGLE_IMPL_REPORT!, JSON.stringify(report, null, 2));
    });
    return;
  }

  if (process.env.SINGLE_IMPL_WRITE === "1") {
    it("writes the baseline (refuses to let any row grow)", async () => {
      const grew: string[] = [];
      const next: Baseline = {};
      for (const row of ROWS) {
        const vs = await current(row);
        const before = baseline[row.id]?.violations.length;
        if (before !== undefined && vs.length > before) grew.push(`${row.id}: ${before} → ${vs.length}`);
        next[row.id] = {
          canonical: row.canonical,
          guard: `tests/single-implementation-register.test.ts › ${row.id}`,
          violations: vs.map(({ file, match }) => ({ file, match })).sort((a, b) => keyOf(a).localeCompare(keyOf(b))),
        };
      }
      // Rows another change added to the register file are kept as they are.
      for (const [id, entry] of Object.entries(baseline)) if (!next[id]) next[id] = entry;
      expect(grew, "A row would GROW. Call the canonical function instead of adding a copy:\n" + grew.join("\n")).toEqual([]);
      fs.writeFileSync(BASELINE_PATH, JSON.stringify(next, null, 2) + "\n");
    });
    return;
  }

  for (const row of ROWS) {
    it(`${row.id} — ${row.concept}`, async () => {
      const entry = baseline[row.id];
      expect(entry, `No baseline for row "${row.id}" in tests/fixtures/single-implementation-baseline.json`).toBeDefined();
      const now = await current(row);
      const want = multiset(entry.violations);
      const have = multiset(now);
      const added: string[] = [];
      const left = new Map(want);
      for (const v of now) {
        const k = keyOf(v);
        const n = left.get(k) ?? 0;
        if (n > 0) left.set(k, n - 1);
        else added.push(`  ${v.file}${v.line ? `:${v.line}` : ""}  ${v.match}`);
      }
      const removed: string[] = [];
      for (const [k, n] of left) for (let i = 0; i < n; i++) { const [file, match] = k.split("\u0000"); removed.push(`  ${file}  ${match}`); }
      const where = `${REGISTER}#${row.section}`;
      expect(
        added,
        `[${row.id}] ${row.concept}: ${added.length} NEW re-implementation(s) (baseline ${entry.violations.length}, now ${now.length}).\n` +
          `Call ${row.canonical} instead. See ${where}.\n${added.join("\n")}\n` +
          `(Only edited a line that was already baselined? Re-run with SINGLE_IMPL_WRITE=1 — it refuses if the row grows.)`,
      ).toEqual([]);
      expect(
        removed,
        `[${row.id}] ${row.concept}: ${removed.length} baselined violation(s) are gone — lock the progress in: ` +
          `lower the baseline in the same change (SINGLE_IMPL_WRITE=1 npx vitest run tests/single-implementation-register.test.ts) ` +
          `and mark them fixed in ${where}.\n${removed.join("\n")}`,
      ).toEqual([]);
    });
  }

  it("the baseline has an entry for every row (and records each row's canonical function)", () => {
    for (const row of ROWS) {
      expect(baseline[row.id]?.canonical, `baseline for ${row.id}`).toBe(row.canonical);
    }
  });
});
