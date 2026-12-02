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
  const seen = (id: string) => page.locator(t(id)).first().isVisible().catch(() => false);
  // The board is redrawn while its list loads, and an account with no task has
  // no board at all (the page's empty state), so this looks again rather than
  // holding on to one element: a tile that was replaced under the pointer is
  // simply found again (CI, 2026-12-02: "element was detached from the DOM").
  const end = Date.now() + 15000;
  let boardSeen = false;
  while (Date.now() < end) {
    if (await seen("tasks-showing-all")) return;
    if (await seen("tasks-tabs")) {
      boardSeen = true;
      const open = page.locator(`${t("tasks-tabs")} [aria-selected="true"]`).first();
      const tile = (await open.count()) > 0 ? open : page.locator(t("tasks-tab-today")).first();
      await (s.surface === "phone" ? tile.tap({ timeout: 1500 }) : tile.click({ timeout: 1500 })).catch(() => undefined);
      if (await page.waitForSelector(t("tasks-showing-all"), { timeout: 1500 }).then(() => true).catch(() => false)) return;
    } else if (Date.now() > end - 9000) {
      return; // six seconds in and no board on the page: the account has no task to look for
    }
    await page.waitForTimeout(250);
  }
  // A board that was there and is gone (the last task was removed as the page
  // loaded) is an empty account again: nothing to open.
  if (boardSeen && (await seen("tasks-tabs"))) throw new Error("the Tasks board never showed every open task");
}
