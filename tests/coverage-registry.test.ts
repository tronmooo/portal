// The master operation registry stays reconciled with the source (owner,
// 2026-12-05: "Make CI detect new or changed functionality that does not have
// corresponding coverage requirements … Do not claim complete coverage until
// the actual source-derived inventory has been reconciled against the test
// registry."). The registry is read from the code by scripts/coverage/registry.ts;
// tests/coverage/registry-baseline.json is the last accepted reconciliation.
//
// When this fails:
//   NEW   — you added a route, chat tool, MCP tool, screen, write call, table,
//           relationship, calculation, job, setting, integration, dependency or
//           migration. Give it the evidence it owes (the message lists it), then
//           `npm run coverage:registry -- --update`. A new operation with NO
//           evidence is refused unless tests/coverage/acknowledged-gaps.json names
//           it with a reason.
//   LOST  — an operation stopped meeting evidence it met before (a test deleted,
//           renamed, or no longer run by vitest.config.ts). Restore it.
//   STALE — an operation was removed from the source: `--update`.
import { describe, it, expect, beforeAll } from "vitest";
import { loadRegistry } from "../scripts/coverage/load";
import { KINDS, metOf, requirementsFor, verbOfRoute, verbOfTool, type Registry } from "../scripts/coverage/registry";
import { compare, readAck, readBaseline } from "../scripts/coverage/baseline";
import { changedOperations } from "../scripts/coverage/changed-gate";

let reg: Registry;
beforeAll(() => { reg = loadRegistry(); }, 120_000);

describe("operation registry: reading the source", () => {
  it("finds every kind of operation, pinned to ones known to exist", () => {
    // A reader that silently stops matching would report "no gaps" for an empty
    // list, so each kind is pinned to an operation that is certainly there.
    const ids = new Set(reg.operations.map((o) => o.id));
    for (const id of [
      "api-route:POST /api/tasks/:id/occurrence",
      "ai-tool:add_liability_payment",
      "mcp-tool:portol_find_tools",
      "screen:DashboardPage",
      "db-table:tasks",
      "background-job:/api/cron/fire-due-reminders",
      "setting:exec_card_prefs",
      "integration:anthropic-sdk",
      "dependency:/api/notifications",
      "record-operation:task.complete",
      "migration:001_enable_rls.sql",
    ]) expect(ids, id).toContain(id);
    expect(reg.operations.some((o) => o.id.startsWith("calculation:shared/net-worth.ts#computeNetWorth"))).toBe(true);
    expect(reg.operations.some((o) => o.kind === "db-relationship" && /tracker_entries/.test(o.name))).toBe(true);
    expect(reg.operations.some((o) => o.kind === "ui-action" && /POST \/api\/tasks/.test(o.name))).toBe(true);
    for (const k of KINDS) expect(reg.byKind[k].length, k).toBeGreaterThan(0);
    expect(reg.byKind["api-route"].length).toBeGreaterThan(300);
    expect(reg.byKind["ai-tool"].length).toBeGreaterThan(140);
    expect(reg.byKind.calculation.length).toBeGreaterThan(1000);
  });

  it("ids are unique, so the baseline cannot hide one operation behind another", () => {
    const ids = reg.operations.map((o) => o.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("finds the evidence that is there", () => {
    const op = (id: string) => reg.operations.find((o) => o.id === id)!;
    expect(op("api-route:POST /api/tasks/:id/occurrence").evidence.unit!.length).toBeGreaterThan(0);
    expect(op("ai-tool:add_liability_payment").evidence.unit!.length).toBeGreaterThan(0);
    const nw = reg.operations.find((o) => o.id === "calculation:shared/net-worth.ts#computeNetWorth")!;
    expect(nw.evidence.unit).toContain("tests/net-worth-agreement.test.ts");
  });

  it("classifies the owner's verbs", () => {
    expect(verbOfRoute("GET", "/api/tasks")).toBe("retrieve");
    expect(verbOfRoute("POST", "/api/tasks")).toBe("create");
    expect(verbOfRoute("POST", "/api/tasks/:id/occurrence")).toBe("recur");
    expect(verbOfRoute("DELETE", "/api/liability-asset-links/:id")).toBe("unlink");
    expect(verbOfRoute("POST", "/api/liability-asset-links")).toBe("link");
    expect(verbOfTool("undo_last_payment")).toBe("reverse");
    expect(verbOfTool("delete_task")).toBe("delete");
    expect(verbOfTool("query_tasks")).toBe("retrieve");
  });

  it("a write never counts as covered on mocked evidence alone", () => {
    // Requirement 15: a write route owes a run against real Postgres.
    expect(requirementsFor({ kind: "api-route", write: true, notes: [] })).toContain("isolated-db");
    expect(requirementsFor({ kind: "ai-tool", write: true, notes: [] })).toEqual(expect.arrayContaining(["isolated-db", "real-model"]));
    for (const o of reg.operations.filter((x) => x.status === "covered")) {
      expect(metOf(o).length, o.id).toBe(o.requires.length);
    }
  });

  it("an unsupported verb is never counted as covered", () => {
    for (const o of reg.byKind["record-operation"].filter((x) => x.status === "unsupported")) {
      expect(o.notes.join(" ")).toMatch(/no route or chat tool/);
    }
  });
});

describe("operation registry: CI gate against the baseline", () => {
  it("has a baseline", () => {
    expect(readBaseline(), "run `npm run coverage:registry -- --update`").not.toBeNull();
  });

  it("no NEW operation without an accepted coverage requirement", () => {
    const d = compare(reg.operations, readBaseline()!, readAck());
    const lines = d.added.map((o) => `${o.id} — owes ${o.requires.join(", ")}; has ${metOf(o).join(", ") || "NOTHING"} (${o.file}:${o.line})`);
    expect(lines, "give each new operation its tests, then `npm run coverage:registry -- --update`").toEqual([]);
  });

  it("no operation LOST evidence it had", () => {
    const d = compare(reg.operations, readBaseline()!, readAck());
    expect(d.lost.map(({ op, lost }) => `${op.id} lost ${lost.join(", ")}`), "a test that supplied it was removed or stopped running").toEqual([]);
  });

  it("no STALE baseline entries", () => {
    const d = compare(reg.operations, readBaseline()!, readAck());
    expect(d.stale, "the operation is gone: `npm run coverage:registry -- --update`").toEqual([]);
  });

  it("every acknowledged gap names a live operation and a reason", () => {
    const ack = readAck();
    const ids = new Set(reg.operations.map((o) => o.id));
    for (const [id, why] of Object.entries(ack.gaps)) {
      expect(ids.has(id), `${id} is not in the source`).toBe(true);
      expect(String(why).trim().length, `${id} needs a reason`).toBeGreaterThan(10);
    }
  });
});

describe("operation registry: changed-code gate", () => {
  it("maps a changed line to the operation whose span holds it, per kind", () => {
    const mk = (id: string, kind: any, file: string, line: number) =>
      ({ id, kind, name: id, file, line, area: null, verb: null, write: true, requires: ["unit"], evidence: {}, status: "uncovered", notes: [] }) as any;
    const ops = [
      mk("a", "api-route", "server/x.ts", 10),
      mk("b", "api-route", "server/x.ts", 40),
      mk("c", "calculation", "shared/y.ts", 5),
      mk("r", "record-operation", "server/x.ts", 1),
      mk("s", "setting", "server/x.ts", 20),
      mk("j", "background-job", "server/x.ts", 40),
    ];
    const hit = (lines: Record<string, number[]>) =>
      changedOperations(ops, new Map(Object.entries(lines).map(([f, l]) => [f, new Set(l)]))).map((o) => o.id).sort();
    expect(hit({ "server/x.ts": [12] })).toEqual(["a"]);
    expect(hit({ "server/x.ts": [20] })).toEqual(["a", "s"]); // a setting is the one line that names it
    expect(hit({ "server/x.ts": [39, 41] })).toEqual(["a", "b", "j"]); // a job is the route it runs
    expect(hit({ "server/x.ts": [3] })).toEqual([]); // before the first operation; derived rows never match
    expect(hit({ "shared/y.ts": [500] })).toEqual(["c"]); // the last operation runs to the end of its file
  });
});
