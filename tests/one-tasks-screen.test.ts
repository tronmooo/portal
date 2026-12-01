// One Tasks screen (owner, 2026-12-01: "Why is there two different versions
// here? There should only be one version"). The dashboard opened its own
// Tasks popup — another list, other tabs, another way to complete a task —
// beside the Tasks page. Every Tasks door now opens the Tasks page through
// `openTasksPage` (client/src/lib/open-tasks.ts). This guard fails if a second
// task manager comes back.

import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { tasksPageHref, TASKS_PAGE_ROUTE } from "../client/src/lib/open-tasks";

const ROOT = join(__dirname, "../client/src");
function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? walk(p) : /\.(tsx?|jsx?)$/.test(n) ? [p] : [];
  });
}
const FILES = walk(ROOT).map((p) => ({ p, src: readFileSync(p, "utf8") }));
const read = (rel: string) => readFileSync(join(ROOT, rel), "utf8");

describe("there is one Tasks screen", () => {
  it("no client file defines or renders a Tasks popup", () => {
    const offenders = FILES.filter(({ src }) => /\bTasksPopup\b/.test(src.replace(/\/\/.*$/gm, ""))).map(({ p }) => p);
    expect(offenders).toEqual([]);
  });

  it("the dashboard's Tasks doors open the Tasks page", () => {
    for (const rel of [
      "components/dashboard/ExecutiveBriefing.tsx",
      "components/hub/HubKpiStrip.tsx",
      "pages/dashboard.tsx",
      "components/CalendarManagerPanel.tsx",
    ]) {
      const src = read(rel);
      expect(src, rel).toMatch(/openTasksPage\(/);
      expect(src, rel).not.toMatch(/setPopup\(["']tasks["']\)/);
    }
  });

  it("a tap on one task lands on that task, through the page's own highlight", () => {
    expect(tasksPageHref()).toBe(TASKS_PAGE_ROUTE);
    expect(tasksPageHref("abc-123")).toBe(`${TASKS_PAGE_ROUTE}?highlight=task:abc-123`);
    // The page reads that parameter (useRecordHighlight("task")).
    expect(read("pages/tasks.tsx")).toMatch(/useRecordHighlight\("task"\)/);
  });

  it("the Tasks page has the quick add the popup had", () => {
    expect(read("pages/tasks.tsx")).toMatch(/<QuickAddTask \/>/);
  });
});
