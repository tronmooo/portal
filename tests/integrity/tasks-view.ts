// The Tasks page opens on TODAY, which by the task-day rule (owner,
// 2026-12-02; shared/task-day.ts) holds what is overdue, due today, undated
// or done today: a task due later is "listed apart". A scenario that goes to
// the Tasks page to find ONE task therefore opens the view that lists every
// open task, as a person looking for it would (tapping the open tile again).
// The scenarios used to wait for the card on the default view, which before
// that rule also listed the coming days; brought in line with it (I13).
const t = (id: string) => `[data-testid="${id}"]`;

/** On the Tasks page: show every open task. Changes a view; writes nothing. */
export async function showEveryTask(s: any): Promise<void> {
  const page = s.page;
  await page.waitForSelector(t("tasks-tabs"), { timeout: 20000 }).catch(() => undefined); // an empty account has no board
  if ((await page.locator(t("tasks-tabs")).count()) === 0) return;
  if (await page.locator(t("tasks-showing-all")).first().isVisible().catch(() => false)) return;
  const open = page.locator(`${t("tasks-tabs")} [aria-selected="true"]`).first();
  const tile = (await open.count()) > 0 ? open : page.locator(t("tasks-tab-today")).first();
  await (s.surface === "phone" ? tile.tap() : tile.click());
  await page.waitForSelector(t("tasks-showing-all"), { timeout: 10000 });
}
