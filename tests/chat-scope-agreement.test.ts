// Cross-feature agreement (owner mandate 2026-12-01, §6): "what does Sam
// have" is ONE answer whether it is asked of a screen's profile scope or of
// the chat. Screens filter with passesProfileFilter (shared/profile-filter);
// chat's summary, table and report tools now ask the same rule
// (chatScopeFor, server/ai-engine.ts). Before, chat used
// `linkedProfiles.includes(id)`: "my tasks" in chat left out every
// unassigned task, and a bill on Sam's car was not Sam's.
import { describe, it, expect } from "vitest";
import { requestStorageContext, MemStorage } from "../server/storage";
import { executeTool } from "../server/ai-engine";
import { passesProfileFilter } from "../shared/profile-filter";

async function world() {
  const s = new MemStorage();
  (s as any)._timezone = "UTC";
  const me = await s.createProfile({ type: "self", name: "Me", fields: {} } as any);
  const sam = await s.createProfile({ type: "person", name: "Sam", fields: {} } as any);
  const car = await s.createProfile({ type: "vehicle", name: "Sam's Car", fields: { currentValue: 9000 }, parentProfileId: sam.id } as any);
  await s.createTask({ title: "Unassigned chore", linkedProfiles: [] } as any);
  await s.createTask({ title: "My task", linkedProfiles: [me.id] } as any);
  await s.createTask({ title: "Sam's task", linkedProfiles: [sam.id] } as any);
  await s.createTask({ title: "Car inspection", linkedProfiles: [car.id] } as any);
  await s.createExpense({ amount: 40, category: "transportation", description: "Car wash", date: "2026-11-20", linkedProfiles: [car.id] } as any);
  await s.createExpense({ amount: 12, category: "food", description: "Lunch", date: "2026-11-20", linkedProfiles: [] } as any);
  return { s, me, sam };
}

const run = <T,>(s: MemStorage, fn: () => Promise<T>) =>
  new Promise<T>((resolve, reject) => requestStorageContext.run(s, () => fn().then(resolve, reject)));

describe("chat's per-person answers use the screens' profile scope", () => {
  for (const who of ["Me", "Sam"] as const) {
    it(`get_summary for ${who} lists what the ${who} scope shows on screen`, async () => {
      const { s, me, sam } = await world();
      const id = who === "Me" ? me.id : sam.id;
      const allProfiles = await s.getProfiles();
      const ctx = { selectedIds: [id], allProfiles, assetPartyLinks: [], liabilityProfileLinks: [] };
      const screenTasks = (await s.getTasks()).filter((t) => passesProfileFilter(t.linkedProfiles, ctx)).map((t) => t.title).sort();
      const screenSpend = (await s.getExpenses()).filter((e) => passesProfileFilter(e.linkedProfiles, ctx)).reduce((n, e) => n + e.amount, 0);

      const summary: any = await run(s, () => executeTool("get_summary", { entity_type: "all", forProfile: who }, "u-1"));
      expect(summary.tasks.items.map((t: any) => t.title).sort()).toEqual(screenTasks);
      expect(summary.expenses.totalAmount).toBe(screenSpend);
      if (who === "Me") {
        // The unassigned chore and lunch are the account holder's (Rule 9).
        expect(screenTasks).toContain("Unassigned chore");
        expect(screenSpend).toBe(12);
      } else {
        // The car is Sam's, so its inspection and wash are too.
        expect(screenTasks).toEqual(["Car inspection", "Sam's task"]);
        expect(screenSpend).toBe(40);
      }
    });
  }
});
