// I14 (owner, 2026-11-27): "Identical expenses must be allowed … Prevent
// technical duplicates through idempotency keys, request identifiers, and retry
// protection." A statement's rows are identified by their `unique_id` (the
// schema refuses a repeated one); two rows with their own ids — two $4.50
// coffees at the same café on the same day — are two charges. The planner used
// to hash every row of the payload by date + merchant + amount and fold the
// second into the first as a "duplicate", so the import silently dropped money
// that moved (integrity run ui-gaps-b.statement-import, 2026-11-28). A row that
// matches an expense ALREADY on file is still a duplicate: that is what keeps a
// re-import of the same statement from writing it twice.
import { describe, it, expect } from "vitest";
import { validateFinanceImport } from "../shared/finance-import-schema";
import { planImport, applyImport } from "../server/finance-import";

function store(existing: any[] = []) {
  const created: any[] = [];
  const s: any = {
    getExpenses: async () => existing, getObligations: async () => [], getIncomes: async () => [],
    getProfiles: async () => [{ id: "self-1", type: "self", name: "Me" }], getBudgets: async () => [],
    createExpense: async (d: any) => { const r = { id: `e${created.length + 1}`, ...d }; created.push(r); return r; },
    createIncome: async (d: any) => { const r = { id: `i${created.length + 1}`, ...d }; created.push(r); return r; },
    createFinanceImport: async (r: any) => ({ ...r, createdAt: "" }),
  };
  return { s, created };
}

const statement = (rows: any[]) => {
  const v = validateFinanceImport(JSON.stringify({ version: "1.0", transactions: rows }));
  if (!v.ok) throw new Error(JSON.stringify(v.errors));
  return v.data!;
};
const coffee = (id: string) => ({ unique_id: id, date: "2026-11-03", merchant: "Corner Cafe", amount: 4.5, category: "food", type: "expense" });

describe("statement import: identical rows of one statement are separate transactions (I14)", () => {
  it("two identical coffees with their own ids are both created and both written", async () => {
    const { s, created } = store();
    const payload = statement([coffee("t1"), coffee("t2")]);
    const plan = await planImport(s, payload, "self-1", { month: "2026-11", today: "2026-11-28" });
    expect(plan.ops.map((o) => o.action)).toEqual(["create", "create"]);
    expect(plan.summary).toMatchObject({ created: 2, duplicates: 0 });
    const out = await applyImport(s, payload, "self-1", plan, { month: "2026-11", today: "2026-11-28" });
    expect(created.map((r) => [r.description, r.amount, r.date])).toEqual([["Corner Cafe", 4.5, "2026-11-03"], ["Corner Cafe", 4.5, "2026-11-03"]]);
    expect(out.record.createdRecords.expenses).toEqual(["e1", "e2"]);
  });

  // Re-importing writes nothing twice — decided by the statement's own row
  // id, never by what a row says (I14). This case used to give an UNTAGGED
  // expense (one the person typed) the power to drop both bank charges.
  it("re-importing the same statement: rows already imported (their own id on file) are duplicates", async () => {
    const { s } = store([
      { id: "x1", date: "2026-11-03", description: "Corner Cafe", vendor: "Corner Cafe", amount: 4.5, tags: ["source:chatgpt_import", "import-uid:t1"] },
      { id: "x2", date: "2026-11-03", description: "Corner Cafe", vendor: "Corner Cafe", amount: 4.5, tags: ["source:chatgpt_import", "import-uid:t2"] },
    ]);
    const plan = await planImport(s, statement([coffee("t1"), coffee("t2")]), "self-1");
    expect(plan.ops.map((o) => o.action)).toEqual(["duplicate", "duplicate"]);
  });
  it("an expense the person typed never swallows the bank's identical charge (I14)", async () => {
    const { s } = store([{ id: "x1", date: "2026-11-03", description: "Corner Cafe", vendor: "Corner Cafe", amount: 4.5, tags: [] }]);
    const plan = await planImport(s, statement([coffee("t1")]), "self-1");
    expect(plan.ops.map((o) => o.action)).toEqual(["create"]);
  });
  it("a row from an import made before ids were stored still matches by content, so an old statement is not doubled", async () => {
    const { s } = store([{ id: "x1", date: "2026-11-03", description: "Corner Cafe", vendor: "Corner Cafe", amount: 4.5, tags: ["source:chatgpt_import", "import:old-batch"] }]);
    const plan = await planImport(s, statement([coffee("t1")]), "self-1");
    expect(plan.ops.map((o) => o.action)).toEqual(["duplicate"]);
  });
});
