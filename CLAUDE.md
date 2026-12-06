# Portol — working rules for this repository

Personal-life dashboard: React + React Query client (`client/src`), Express API
(`server/`, deployed as Vercel functions), shared pure logic (`shared/`),
Supabase Postgres. Production: https://portol.me (Vercel, deploys from `main`).

The authoritative rule set is `docs/GLOBAL_RULES.md` (with `ARCHITECTURE.md`).
This file is the short version: the rules that, when broken, have shipped
real bugs to the owner. Every rule names the module that implements it and
the test that will fail if you break it.

## Before you push

```bash
npx tsc --noEmit          # what Vercel's prebuild runs
npx vitest run            # local suite; new test files MUST be listed in vitest.config.ts
npm run test:contracts    # the pre-push gate runs this against production with the smoke account
```

The pre-push hook (`.githooks/pre-push`) runs `npm audit`, a secret scan, tsc
and the contract suite. Don't bypass a stage unless the failure is
pre-existing and unrelated, and if you do, say so in the commit message.

## After you push to `main`: verify the deploy

A green CI does not mean production changed. On 2026-10-09, every production
deploy had been failing for two weeks (Vercel retired Node 20) while CI stayed
green. After a push to `main`:

- `curl -s https://portol.me/api/version` must report your commit's `sha`. The
  `Production serves main` workflow (`.github/workflows/deploy-verify.yml`)
  checks this and opens an issue if it doesn't.
- `Live E2E (deployed app)` then runs the scenario suite against production.
  It is green; a red run is a real regression.
- Every production gate (Live E2E, the contract suite) writes as the one
  smoke account, which the server limits to 60 writes/min. Gate requests go
  through `fetchWithRateLimitRetry` (`tests/smoke/fixture/api.ts`), which
  waits out a 429, so contention can't turn a gate red. Never call `fetch`
  directly in a gate. The contract suite also WIPES the account when it
  starts, so gate runs take turns: each holds the account's gate lock
  (`acquireGateLock`, `tests/smoke/fixture/gate-lock.ts`) while it writes.
  Any new script that writes as the smoke account must take it too.
  *Guard:* `tests/live-gate-rate-limit.test.ts`.
- **A merged migration is not an applied migration.** Twice a file in
  `migrations/` was never run on production and the code's "safe" fallback
  hid it (2026-11-09: two months of chat actions unrecorded; 2026-11-24:
  `trackers.linked_habit_id` and `auth_rate_limits` missing — a deleted habit
  left its tracker behind and the shared sign-in limit was not in force).
  Everything a migration adds is listed in `shared/schema-expectations.ts`;
  `GET /api/diagnostics/schema` names what the database lacks. After applying
  a migration, and after a deploy: `npx tsx tests/live-schema-drift-check.ts`.
  A fallback for a missing optional column must keep the feature working
  (`isMissingColumnError`), not switch it off.
  *Guard:* `tests/schema-expectations.test.ts`.
- **SQL reaches production only through the migration pipeline**
  (`docs/autonomy/MIGRATIONS.md`, `.github/workflows/db-migrations.yml`). A
  migration is a re-runnable file in `migrations/` dated 2026-11-30 or later,
  with no BEGIN/COMMIT; merging it to `main` applies it if it is routine
  (additive), or holds it for the owner's approval in GitHub if it is
  destructive, changes existing rows or touches security
  (`scripts/db/migration-safety.ts`). Each file runs in one transaction with
  the security findings compared before and after. Never use Supabase
  `apply_migration` or write through `execute_sql` from a session.
  *Guard:* `tests/db-migration-safety.test.ts`.
- **Every door into the app is in the workflow matrix**
  (`docs/WORKFLOW_MATRIX.md`, from `npx tsx scripts/gen-workflow-matrix.ts`):
  each API route, chat tool and screen with the tests that reference it. A
  new route or tool must be placed in a domain. Live workflow checks
  (`tests/live-*-workflows-check.ts`) share `tests/helpers/live-workflow.ts`.
  *Guard:* `tests/workflow-matrix.test.ts`.
- Node version: `.nvmrc` → `package.json` `engines.node` (what Vercel builds
  with) → every workflow (`node-version-file`). Change all of them together;
  `tests/ops-guards.test.ts` enforces it.

## Architectural integrity (owner mandate, 2026-12-01)

"Stop treating recurring defects as isolated bugs." A defect is a CATEGORY:
find its mechanism, every other place it lives (`docs/INTEGRITY_MAP.md` is the
dependency map: every consumer of every record), move the behaviour into ONE
module, and add a guard that fails on the pattern anywhere — then add the
category to `docs/INTEGRITY_REGISTER.md` (root cause, safeguard, guard).
`tests/architecture-guards.test.ts` fails CI on: name-based test-data
detection anywhere in the app (AG1), a storage read of a record table that
skips `deleted_at` but not `is_test` (AG1), a record table read outside the
storage layer (AG1), an inline `assets - liabilities` outside
`shared/net-worth.ts` (AG2), and a register entry whose guard or module does
not exist or does not run (AG3). Quantities shown on several surfaces get an
AGREEMENT test that drives each surface's own code over a matrix of scopes and
a lifecycle (`tests/net-worth-agreement.test.ts`).
**Test data is structural (Rule 27).** Never decide test data from a name.
A test account is a boundary (`test_accounts`); a test row in a real account
has `is_test = true` and every storage list read excludes it
(`.is("deleted_at", null).eq("is_test", false)`). A new storage read of a
record table carries both filters; a lookup that mirrors a unique index sees
test rows too (`findTrackerIdByOwnerAndName`).

## Synchronization rules (user-facing state must never disagree with the data)

1. **One source per value.** An asset's value is `resolveAssetValue`
   (`shared/asset-value.ts`); net worth is `computeNetWorth`
   (`shared/net-worth.ts`); "what is it worth now" on a value card is
   `currentAssetValue` (`shared/valuation/context.ts`). Never write
   `fields.currentValue || fields.value || …`.
   *Guard:* `tests/sync-rules-guards.test.ts`.
   **Text written ABOUT the dashboard is held to its counts.** The AI summary
   (`POST /api/ai/summary`) is given `briefingFacts` (`shared/dashboard-briefing.ts`):
   the tiles' own counts (`countTasksByDay`, today's events, the snapshot's
   bills), from lists that must be present — a missing list throws, it is never
   a zero. `reconcileBriefing` replaces a paragraph that denies a non-zero
   count with the plain facts, and the cache key carries the facts'
   fingerprint. (2026-11-24: "no tasks, overdue items or events" beside
   "7 tasks due, 1 late" — the route counted keys the payload never had.)
   *Guard:* `tests/qa-2026-11-24-dashboard-calendar.test.ts`.
2. **Writes propagate everywhere.** Mutations go through `apiRequest`. The
   server's write manifest patches the cache and invalidates the right
   domains. If you add a server payload computed from other records, declare
   its source domains in `DERIVED_ENDPOINT_DEPENDENCIES` (or
   `DERIVED_KEY_SHAPES` for id-keyed keys) in `client/src/lib/cache-bus.ts`.
   *Guards:* `tests/sync-rules-invalidation.test.ts`, `tests/sync-rules-guards.test.ts`.
3. **Navigation never writes.** No `apiRequest("POST"|"PATCH"|"PUT"|"DELETE")`
   inside a mount `useEffect`. A control that changes the profile scope must
   say so (label/title).
   *Guard:* `tests/sync-rules-filters.test.ts`.
4. **Filters can't look like deletion.** Use `useSectionFilter` +
   `showFilterControls` + `ActiveFilterNotice` / `FilteredEmptyState`
   (`client/src/lib/view-filters.ts`, `client/src/components/ActiveFilterNotice.tsx`).
   Never persist a filter that hides rows to local/sessionStorage. Never gate
   a filter row on `options.length > 1`. Never say "No X yet" when a filter
   hid them. The app-wide **profile scope** is a filter too: a list it can
   hide must say so. Every shared `EmptyState` in a file that reads the scope
   declares `scope="global"` (it then names the active scope and offers "Show
   everyone") or `scope="none"`; a page that can count what the scope hides
   (Tasks) shows `ActiveFilterNotice`/`FilteredEmptyState`. The filter chip's
   label comes from `scopeLabel()` over the same `useProfileScope` snapshot
   the lists filter with — a selection is never labelled "Everyone".
   (2026-11-09: "Nothing on your list" while a leftover selection hid the
   user's own two tasks.)
   *Guards:* `tests/sync-asset-navigation.dom.test.tsx`, `tests/sync-rules-filters.test.ts`,
   `tests/sync-rules-scope-empty-states.test.tsx`, `tests/sync-tasks-scope-notice.dom.test.tsx`.
5. **Completed actions resolve their alerts, derived from the records.**
   Alerts come from the date-rule engine (`shared/date-rules.ts`;
   `isAlertDateRule` / `isDocumentAttentionRule`). A reporting period's
   boundaries are history (`isReportingPeriodBoundary`). A newer document of
   the same kind and subject supersedes an older one's alert
   (`markSupersededDocumentRules`). Don't add a stored "resolved" flag.
   A field is an expiration for what it says ENDS, not for the noun it starts
   with: `warrantyStartDate` (purchase, registration, effective…) is
   informational (`WARRANTY_ORIGIN_RE`). (2026-11-24: a tyre warranty read
   "Expired" from its start date.)
   A birthday or anniversary known without its year ("December 30") is a
   yearly date (`yearlessMonthDay`, anchored in `YEARLESS_ANCHOR_YEAR`; only
   those two kinds — a yearless expiration is never invented into a date).
   (2026-11-29: chat saved "Robin's birthday is on December 30" to the
   profile, said "Saved", and the Calendar never showed it.) Chat files such a
   birthday as the yearly EVENT whichever tool the model picks: a yearless
   birthday sent to `update_profile` goes through `create_event` (a dated one
   stays the person's date of birth), the two share a `toolInterferenceKey`,
   and the same person's yearly birthday on the same day is one event whatever
   its title (`tests/chat-yearless-birthday-is-yearly-event.test.ts`).
   *Guards:* `tests/sync-rules-notifications.test.ts`,
   `tests/qa-2026-11-24-dashboard-calendar.test.ts`,
   `tests/yearless-birthday-on-calendar.test.ts`.
6. **No stale overwrite.** Don't merge an older row over a newer one
   (`isOlderRow` in `client/src/lib/cache-patch.ts`). Don't do a client
   read-modify-write of a whole array (tags, lists): add a server endpoint
   that applies the change to the stored row, like
   `POST /api/events/:id/occurrence`.
   **A PATCH carries only what was sent.** Every PATCH route validates its
   body with `parsePatch(insertXSchema, req.body)` (`shared/schema.ts`), never
   `schema.partial().safeParse(body)`: on zod 4 a bare partial fills in every
   field that has a `.default()`, so a rename would also write `tags: []`,
   `fields: {}`, `extractedData: {}`, `linkedProfiles: []` over the stored
   values. (2026-11-23, caught while upgrading zod 3 → 4, before it shipped.)
   **A date is saved whole or not at all.** A native date input reports a
   value on every keystroke (typing 2026 reports years 2, 20, 202 first) and
   "" while any part is blank. A date field that SAVES is a `CommitDateInput`
   (`client/src/components/CommitDateInput.tsx`): a whole day commits, a
   half-typed one is held, "" clears. Never `onChange={e => mutate(e.target.value)}`
   on `type="date"`. A form that saves on submit refuses a half-typed date
   (`dateInputState(...) === "partial"`, `client/src/lib/date-input.ts`) rather
   than filing the record with no date. (2026-11-24: the task editor sent
   "0002-11-25", got a 400 and reset; the task stayed Unscheduled. Same day,
   the profile Edit dialog autosaved Next Billing as 0002-, 0020- and
   0202-12-12 on the way to 2026 — its date fields are `CommitDateInput` now,
   `tests/edit-profile-dialog-save.dom.test.tsx`.)
   **The Calendar and the task agree.** A task's occurrence is done by
   `isTaskOccurrenceDone` (`shared/task-occurrences.ts`): an undated task is
   done when its row is. A task with NO due date is not on the Calendar or
   the Executive Timeline at all (`getCalendarTimeline` skips it; it lives in
   the task list as Unscheduled) — QA 2026-11-24, second pass: drawn as an
   all-day item on the day it was added, beside a row saying "No due date".
   The open detail renders the LIVE timeline row (`liveTimelineItem`), not the
   snapshot from the tap — found again by `type` + `sourceId` when an edit
   moved it (the id carries the date). Moving an event's start moves its end
   date with it (`carryEventSpan`, `shared/event-span.ts`, both storages).
   (2026-11-24: an event with an end date could not be moved, and a moved
   event's open detail still read "November 24".)
   *Guards:* `tests/sync-rules-valuation*.test.*`, `tests/sync-rules-followups.test.ts`,
   `tests/patch-keeps-unsent-fields.test.ts`, `tests/commit-date-input.dom.test.tsx`,
   `tests/qa-2026-11-24-date-edits-persist.dom.test.tsx`,
   `tests/qa-2026-11-24-dashboard-calendar.test.ts`.
   *Live check:* `npx tsx tests/live-task-date-and-calendar-check.ts`.
7. **A failed request is not an empty account.** No `queryFn` may turn a
   failure into `[]`/`null`. Let React Query keep the last good data.
   The server holds the same rule: a list a payload embeds is read with a
   helper that THROWS on a query error (`rowsOrThrow` in `getProfileDetail`),
   never `r.data || []`. A list still loading has no count either: say
   "Loading…", never "0 items" (Artifacts, 2026-11-24).
   **A saved snapshot is a first paint, not the truth.** The query cache is
   saved to localStorage and restored on reload (`hydrateQueryCache`,
   `client/src/lib/queryClient.ts`). The LISTS it restores are re-seeded by
   the bootstrap refetch; ONE record's page is not, so a per-record entry
   (`isRecordScopedPersistKey`: `["/api/profiles", id, …]`) is restored with
   its real age and marked invalidated, and its page refetches on mount. Any
   new persisted key that the bootstrap does not re-seed needs the same.
   The snapshot also keeps a write's INVALIDATION (`inv`): a write only marks
   the bootstrap stale off the dashboard, so a bootstrap saved invalidated is
   refetched at launch and the lists seeded from it are first paint only; the
   list the write patched is saved beside it and restored in its place
   (`overlayKeysForStaleBootstrap`). (2026-11-24: a logged run and a one-cent
   expense vanished on the first reload and came back minutes later.)
   (2026-11-24: an expense and a nested asset added from chat showed in
   Finance and Assets, while the asset's own Financials and Contained tabs
   said "No expenses logged" / "No child assets yet" — and still did after a
   manual refresh, because the refresh restored the old page as fresh.)
   *Guards:* `tests/sync-rules-failed-request.dom.test.tsx`,
   `tests/persisted-record-cache.test.ts`, `tests/persisted-write-reload.test.ts`,
   `tests/qa-2026-11-24-findings.test.ts`,
   `tests/qa-2026-11-24-findings.dom.test.tsx`.
   *Live check (real browser, smoke account):* `npx tsx tests/live-qa-2026-11-24-check.ts`.
8. **Destructive buttons take two taps** (`useConfirmArm`). A "snooze" hides
   an alert (`useAlertSnoozes`, synced across devices). It never moves the
   record's real date.
   **Done means gone, and a dismissal has one store.** A row the user
   completes, pays or dismisses on the dashboard leaves on the tap and stays
   out until the write and its refetch settle (`leaveWhile`,
   `ExecutiveBriefing.tsx`); a failed write brings it back. A dated alert has
   ONE id whatever shape it takes (`dateAlertId`, `shared/alert-ids.ts`): the
   document row and its "Expired: …" alert are dismissed together, into the
   server's `dismissed_notifications` list (`useDismissedAlerts`), and every
   dismissed alert can be restored (`DismissedAlertsList`). Never write a new
   dismissal to localStorage (`lib/docSnooze.ts` is read-only legacy).
   (2026-11-22: a dismissed Home Depot expiration came back as its alert
   twin.)
   *Guards:* `tests/dismiss-stays-dismissed.test.ts`,
   `tests/dashboard-done-means-gone.dom.test.tsx`.
   **Next Important is something on the calendar.** The tile is
   `pickNextImportant` (`shared/next-important.ts`): the nearest dated item,
   same-day items ordered by what they are, never a tracker's reading or
   logging gap, and null (not a filler) when nothing qualifies. "N doses
   unlogged" is raised only for a medication the user switched alerts on for
   (`AttentionConfig.medicationGapTrackerIds`; default none). The Wellness
   Weight row is a BODY weight: never a workout tracker, never a `sets` field
   (`isWorkoutShapedTracker`, `BODY_WEIGHT_FIELD`, `client/src/lib/wellness-metrics.ts`).
   (2026-11-22: "Prilosec: 7 doses unlogged this week" as Next Important;
   "Weight · 3 sets".)
   *Guards:* `tests/next-important.test.ts`, `tests/wellness-metrics.test.ts`,
   `tests/executive-sections-router.test.ts`.
   **The dashboard shows what there is, once.** Schedule and Upcoming are
   ONE Timeline card (today's events, then everything coming up in date
   order; bills stay under Money, expirations under Needs Attention). A card
   with nothing to show folds into the quiet row under the grid
   (`QUIET_CARDS`, `exec-quiet-cards`, `ExecutiveBriefing.tsx`) and opens in
   place on a tap; it folds only once its data has loaded, and the row says
   when a profile filter may be why (Rule 4). Needs Attention, Money and
   Documents always render. Money leads with Assets / Debt / Net worth from
   the snapshot (Rule 1). The Documents card never repeats what Needs
   Attention lists. (Owner, 2026-11-22.)
   Which cards show, their order and their size is the user's
   (`shared/exec-card-prefs.ts`, preference `exec_card_prefs`): quiet mode is
   the DEFAULT (Needs Attention, Tasks, Timeline, Money), and every card the
   preferences hide is named under the grid and opens on a tap
   (`exec-hidden-cards`) — hidden never reads as missing.
   **Customize opens from the ⋮ menu at the end of the Next Important bar
   (whenever the briefing is on the page), never from the tab itself; there
   is no Quick Actions row** (owner, 2026-11-23; 2026-11-22: "at the bottom, the customization shouldn't be
   there"). It is the `ExecCustomizeDialog` (`components/dashboard/ExecCustomize.tsx`),
   built to the owner's design, which since 2026-12-01 is the Customize Wellness
   layout ("make Executive look exactly like Wellness, with Executive's own
   content"): no tabs, one scroll — the box to describe a card in your own words
   (always open), the dashboards, **Visible Sections** (drag to reorder, switch,
   chevron for size and details), **Available Sections** (the built-in cards
   that are off: tap to add), **Build Your Own** (offers "From your records" —
   a card is offered only for a list that has records, `suggestExecWidgets`,
   `shared/exec-widgets.ts`, and a list that failed to load is named with a
   retry, never "you have none" — Rule 7; Widget Ideas; a manual builder),
   **Display Options** (Quiet Mode), and Reset / Cancel / Save. It edits a
   DRAFT: opening writes nothing (Rule 3), Save Changes writes the one
   preference row, Cancel drops it; Reset to Default keeps the cards the user
   built. A card switched off moves to Available; a custom card is removed from
   its details (two taps, Rule 8). At most `MAX_EXEC_WIDGETS` (20) custom cards.
   **A custom card stores no data.** A widget (`shared/exec-widgets.ts`) is a
   typed description — a source, a filter, a row count — rendered from the
   same lists every screen reads (`ExecWidgetBody`; Rule 1), with an error and
   retry when a list fails (Rule 7). The AI Builder
   (`GET /api/exec-widgets/suggest`, `server/exec-widget-builder.ts`) only
   CHOOSES among sources the app can draw: its answer passes `sanitizeWidget`
   or is refused, it writes nothing, and with no model it answers by fixed
   rules (`inferWidgetFromText`). Add a new kind of widget by adding a source
   there, never by letting the model emit markup or queries.
   **The builder is held to the words** (owner, 2026-12-01: "it's not doing a
   good enough job"; production had filed "Calories burned" under the Smoke
   Weight tracker, and "spending and net worth" under trackers). One request
   can propose up to `MAX_BUILD_CARDS` cards, each with a size, plus the
   built-in cards that already answer it (`builtins`: net worth is ONLY the
   Money card, `builtinCardsMentioned`). Every card is GROUNDED
   (`groundWidget`): a filter that names nothing the person said is dropped,
   "calories burned" is the workouts-only `caloriesBurned` card (food is
   never burned), "everything due" is the `agenda` source. Sentences about the
   cards already there — "make Money large", "move Tasks to the top", "hide
   Habits" — are read by FIXED rules (`parseLayoutCommands`,
   `shared/exec-layout-commands.ts`) into actions on the dialog's draft; a
   phrase naming no existing card is never guessed, it goes to the builder.
   Sizes are **large / medium / small** (`CARD_SIZES`, the shared engine): a
   small card is the compact layout at every width (`exec-small`; a custom
   card draws its headline and first two rows). A custom card leads with its
   figure as a headline and draws shares as bars (`WidgetRow.bar`).
   **Arrange mode** (⋮ → Arrange cards, `client/src/lib/exec-arrange.ts`):
   every card on the tab carries move (‹ ›, stepping over cards not on
   screen — `moveExecCardAmong`), L / M / S and hide, over a DRAFT the tab
   draws; card bodies are inert meanwhile; Save writes the one row, Cancel and
   leaving the tab write nothing (Rule 3). The dashboard chip row is hidden
   while arranging.
   **Every figure opens its picture** (owner, 2026-12-01: "Everything on the
   executive tab should be pressable showing you a visualization"). Each card's
   title (`exec-chart-<id>`), the Tasks figures, Money's Income / Expenses /
   Cash Flow, the Documents tiles and a custom card's headline open a chart:
   `ExecVisualSheet` over a `VisualSpec` from `shared/exec-visuals.ts`, built
   from the lists the card itself drew (Rule 1) — dated things are LANES on a
   day axis with an Overdue column (Timeline, Needs Attention, Documents,
   agenda / bills / events), counts per day are COLUMNS (tasks done / due /
   overdue, spending, calories, entries), habits a HEATMAP, parts and progress
   BARS, a tracker a LINE. Money opens the net-worth graph, Wellness its own
   popup, the month figures the cash-flow chart. A loading list is "Loading…",
   a failed one says so (Rule 7); opening writes nothing (Rule 3); "See the
   list" opens the card's list popup; a row for one record still opens that
   record. Titles are not buttons while arranging. A new card names its chart.
   *Guards:* `tests/exec-visuals.test.ts`, `tests/exec-visuals.dom.test.tsx`.
   **Each profile has its own dashboard** (owner, 2026-12-01: "When I switch
   the profile filter to someone else, the dashboard should automatically load
   their saved presets … customizing one profile must never overwrite another
   profile's settings"; "that's included the wellness tab"). The owner is read
   from the scope by ONE rule (`dashboardOwnerFor`, `shared/exec-dashboard-owner.ts`):
   exactly one selected profile that is not your Self is THAT profile's
   dashboard; Everyone, your own Self or several people is yours. Each owner
   is its own preference row (`prefsKeyForOwner`): yours stays
   `exec_card_prefs` / `wellness_card_prefs`, anyone else's is
   `<row>:profile:<id>`. A profile with no row starts from the default layout,
   never from yours; while Self is not known a single selection reads nothing
   (`unknown`) rather than flash one person's layout over another's. Customize
   and Arrange write ONLY the row they were opened for (`setBoards(next, to)`),
   say whose it is ("Changes apply to Jane's dashboard only"), and Arrange ends
   if the profile changes. Switching profiles writes nothing (Rule 3).
   *Guards:* `tests/exec-dashboard-owner.test.ts`, `tests/exec-dashboard-per-profile.dom.test.tsx`.
   **Several dashboards, one set of cards** (`shared/exec-dashboards.ts`;
   owner, 2026-11-22: "different customizations for different types of
   executive dashboards"). A dashboard is a named LAYOUT — what shows, order,
   sizes, Quiet Mode — over the eight standard cards and the user's own. The
   stored row holds all of them (`serializeExecDashboards`; a row from before
   reads as the one dashboard "Main"). Screens that draw the tab take
   `activeExecPrefs` and need not know the others exist. A card built while
   editing one dashboard starts hidden on the rest; removing a card removes it
   everywhere; deleting a dashboard (two taps, never the last) keeps the
   cards. New dashboards start from `DASHBOARD_TEMPLATES`. The tab's chip row
   only SWITCHES the active dashboard; arranging them is the dialog.
   Every part of a custom card is editable (`WidgetEditor`): source, kinds,
   text filter, time span, rows, icon, title — each change through
   `sanitizeWidget`. A medium card with nobody beside it on a phone takes the
   row (`lonelyMediumCards`); do not hand-code per-card "wide" exceptions.
   *Guards:* `tests/executive-sections.test.tsx`, `tests/exec-card-prefs.test.ts`,
   `tests/exec-widgets.test.ts`, `tests/exec-dashboards.test.ts`,
   `tests/exec-customize-dialog.dom.test.tsx`, `tests/exec-layout-commands.test.ts`,
   `tests/exec-widget-builder-grounding.test.ts`, `tests/exec-widget-calories-burned.test.ts`,
   `tests/exec-arrange-and-builder.dom.test.tsx`.
9. **Ownership has one writer** (`server/ownership-writer.ts`). Profile
   scoping goes through `shared/profile-filter.ts`. Deleting a profile is
   fail-safe: if any cascade step fails, the profile is kept, so no record
   points at a missing owner (`deleteProfile` in `server/supabase-storage.ts`).
10. **Only owned things are estimated.** The valuation engine never touches an
    `account`: its value is its balance (`isValuableProfile` in
    `server/valuation/service.ts`).

11. **One tracker per owner + name.** `createTracker`
    (`server/supabase-storage.ts`) is the only way a tracker is born. It is
    serialized per (user, tracker identity) in-process, and a unique-index
    collision REUSES the colliding row. Never suffix or rename a tracker to
    get an insert through ("Heart Rate 42c7"). A tool that writes to a second
    tracker as a side effect (BP's pulse split-out → Heart Rate) must share a
    `toolInterferenceKey` with that tracker's own calls and must not repeat a
    value another call in the same batch already logs.
    *Guards:* `tests/tracker-create-no-duplicates.test.ts`,
    `tests/bp-heart-rate-split.test.ts`.

11b. **An edit re-derives what was derived.** Pace, speed, steps and the
    calorie estimate the engine filled into an entry (its provenance,
    `computed.enrichment`) are the engine's until the user changes THAT
    figure: `updateTrackerEntry` drops every derived value the edit left
    alone and derives it again from the edited entry (`rederiveEditedEntry`,
    `shared/entry-rederive.ts`, both storages). The edit form sends every
    field it shows, so merging them back stored the old figures as if typed.
    The form writes the server's row into the lists on success. (QA,
    2026-11-24: a run changed from 1.25 to 1.5 miles kept "11:12/mi · 5.36
    mph" in its history row while the card said 9:20.)
    *Guard:* `tests/tracker-entry-rederive.test.ts`.

11c. **A quick log carries the details of the last entry.** What a new
    entry leaves blank is filled at the one write (`logEntry`, both storages)
    by `fillEntryDefaults` (`shared/entry-defaults.ts`) from the OWNER's last
    entry on that tracker: a descriptor ("walk") and a count are carried,
    calories / distance / steps are scaled by the primary amount (0.5 mi and
    43 cal in 10 min → 1 mi and 86 cal in 20 min); a reading, free text, a
    food and a habit's mirrored tick never are. What was filled is
    `computed.defaults`; editing the amount rescales a filled figure the person
    left alone (`rescaleDefaultsOnEdit`). No door (chips, form, chat, MCP)
    fills values on its own. (Owner, 2026-12-01: "+10 min" on Walk the Dog
    stored only the minutes.)
    *Guard:* `tests/entry-defaults.test.ts`.

11a. **One food = one entry.** Every separate food or drink the user reports
    is its own Nutrition entry with its own numbers ("a banana and a
    doughnut" = two). The chat prompt asks the model for one log per food,
    and the server does not depend on it: a `log_tracker_entry` whose item
    joins several foods is split per food BEFORE it runs
    (`splitCombinedFoodLog`, `server/meal-split.ts`; the rule is
    `splitSeparateFoods`, `shared/food-split.ts`), in the tool loop and the
    bulk lane alike, so each food has its own card and undo. What was added
    to a food stays with it ("coffee with cream and sugar"), and a single
    dish is one food ("mac and cheese"). Never bring back a "one meal = one
    entry" prompt line. (Owner, 2026-11-22: "Banana + Doughnut, 355 kcal".)
    *Guards:* `tests/one-food-one-entry.test.ts`,
    `tests/chat-one-food-one-entry.test.ts`.

12. **A date about a person never shows someone else's name.** Records with
    no owner default to the account holder, so "Jordan's birthday" can be
    stored under Bob. Every screen that prints an owner beside a dated item's
    title goes through `ownerLabelForDatedItem` (`shared/birthday-event.ts`),
    which hides the owner when the title is about another person. The chat
    never files "<Name>'s birthday" under the account holder because the
    model passed `forProfile: "me"`. (2026-11-11: "Jordan's birthday ·
    Birthday · Bob Robertson".)
    *Guards:* `tests/dated-item-owner-guard.test.ts`,
    `tests/birthday-owner-label.dom.test.tsx`.

13. **A name is data, not permission to create a profile.** A person, pet
    or provider profile is created only when the user explicitly asks
    (`hasExplicitProfileCreateIntent`, `shared/profile-intent.ts`;
    `create_profile` refuses otherwise with `PROFILE_NOT_REQUESTED`). The
    original request is completed without one: "Bob's birthday is Sep 30" is
    a yearly event, "Call Mike at 3" a task, "I bought Sarah a gift" an
    expense, all owned by the user. The profile is OFFERED under the reply
    (`server/profile-suggestions.ts` → `ProfileSuggestionCard`), once per
    name, never blocking; No writes nothing. A profile created later picks up
    that person's existing birthday events (re-owned, not copied). Never add a
    prompt line or tool path that auto-creates a person from a mention.
    (2026-11-12: "Bob's birthday…" created a person named Bob.)
    *Guards:* `tests/profile-creation-rules.test.ts`,
    `tests/profile-suggestion-card.dom.test.tsx`.

14. **The words decide whose it is; the open dashboard never does.** (Owner,
    2026-12-01: "Log Yoga" typed while Jane's dashboard was open was saved as
    "Logged yoga for Jane QA".) Every AI door — the chat, a scanned label —
    runs with NO dashboard scope (`isAiAttributionPath` in the auth
    middleware, `runWithoutDashboardScope` around the turn), so what the words
    do not give to someone is the user's (`aiDefaultOwner` is self). Who each
    clause belongs to is ONE reading, `planAttribution`
    (`shared/profile-attribution.ts`): "I/me" is the user; a name or a known
    relation ("my wife", from the profile's `relationship`) is that person;
    "she/he/they" is the one person identified in the message, else in the
    last user turn that named anyone (a recorded gender may narrow it, a name
    never does); "we/both" is the user and everyone identified; anything else
    is ambiguous and ASKED about, never saved. Everything that decides an
    owner reads that plan: the [WHO] directive to the model, the check before
    each owned write (`checkWriteAttribution` → `attribution` violation: a
    person the words do not name, the wrong half of "she played golf, and I
    ran", an unclear "she"; money may always stay with the user — who paid is
    not who it was about), the shared-activity fan-out (a clause with two
    owners gets one entry EACH, food and water included unless it was
    "split"; never a body measurement — `planSharedActivityFanout`), one more
    round when someone the message names got nothing (`missingAttribution`),
    the quick paths (they step aside when `involvesOthers`), and the reply's
    "Recorded for you: … For Jane QA: …" (`attributionReceipt`). Never add a
    second subject/pronoun parser or read the selected scope in an AI path.
    Manual forms keep the scope default (their owner is on screen).
    *Guards:* `tests/profile-attribution.test.ts`, `tests/chat-profile-attribution.test.ts`,
    `tests/shared-activity-fanout.test.ts`, `tests/shared-activity-routing.test.ts`.
    *Live check (production, smoke account, real model, a person's dashboard
    selected):* `npx tsx tests/live-profile-attribution-check.ts`.

## Net worth history (one rebuilt series; bookkeeping is never a change)

Owner, 2026-12-01: "Distinguish actual changes in net worth from changes
caused by adding previously owned assets, correcting balances, deleting
duplicate records or importing historical information … display
'Insufficient history' rather than a misleading percentage." (2026-11-30:
re-entered records read "▼75% this month" against a stored snapshot row.)
**NW1. One source.** Every net-worth-over-time figure — the popup graph and
each range's $ / %, the dashboard, Executive and Finance "this month", chat's
`query_net_worth_history` — is `shared/net-worth-history.ts` (`valueAt`,
`change`, `rangeChanges`, `buildNetWorthHistory`) over items built by
`server/net-worth-history.ts` from the SAME share-aware balance sheet the
finance snapshot draws (`balanceSheetLines`; I7). Served as
`financeSnapshot.netWorthChange` and `GET /api/net-worth/history`
(`{ rows, changes }`). Screens read it (`client/src/lib/net-worth-history.ts`)
and compute no change of their own. The daily `net_worth_snapshots` rows are
an audit log (`?source=recorded`), never what a screen compares.
**NW2. Rebuilt from the records.** An item counts from its acquisition /
origination date, not its entry date (unknown → it was always there); an
asset's value is its last valuation on or before the day; an account's is
its last `balanceHistory` entry on or before the day (`balanceHistory`,
`shared/finance-accounts.ts`), so a loan payment debited from checking offsets
the debt it paid down (verifier, 2026-12-01: carried back flat, paying a loan
read as a gain); a debt's balance is today's plus the principal of every later
payment (reversals add back); an ownership share walks recorded changes back
(owners set on the SAME day an item was entered are setup, not a change). So a long-owned item entered today, a deleted
duplicate and a corrected balance move nothing; a purchase, a valuation or a
loan dated inside the period moves it in full, however large. The change's
`breakdown` (valuation, cash & accounts, debt paid, new assets, new debt,
ownership) sums to the cent to its delta.
**NW3. Invariant.** The series' today is the live net worth for the scope;
each range's first drawn point is its starting balance.
**NW4. Insufficient history.** A start whose balance sheet is more than half
carried back past what was recorded (`MAX_ASSUMED_SHARE`), or with no
evidence at all, is `status: "insufficient-history"`: no %, no $, the words
"Insufficient history". A % needs a start of at least $1 with the same sign.
A failed read (ledger, valuations, ownership history) is an error IN PLACE of
the figure (Rule 7): `financeSnapshot.netWorthChange = { status: "error" }`
(`netWorthChangeForSnapshot`) and screens say "Couldn't load" with a retry;
the dashboard and today's totals still load; the history route answers 500.
*Guards:* `tests/net-worth-history.test.ts`, `tests/net-worth-history-route.test.ts`,
`tests/net-worth-history.dom.test.tsx`.

## Income source rules (one stream, its own page, paused or ended without losing history)

Owner, 2026-12-01: "a dedicated Income Sources section … create, view, edit,
pause, and delete income streams … its own detailed page". An income source is
an `incomes` row; its pay terms and lifecycle are tags read only through
`shared/income-status.ts` (`income-stop:paused|ended:<day>`,
`income-annual:<$>`, `income-hourly:<rate>x<hours>`, `income-variable`,
`income-kind:<kind>`). **IS1.** Every income total honours a pause or end in
`shared/obligation-windows.ts` (`incomeOccurrenceDaysInMonth`,
`sumMonthlyIncomeForMonth`, `sumMonthlyIncome`): never filter stopped sources
on a screen. **IS2.** `amount` is ONE payment; a yearly salary or an hourly
rate is cut into it from the schedule (`perPaymentAmount`) and the statement
is kept. **IS3.** A source's page (`#/finance/income/:id`) is
`buildIncomeSourceView` (`shared/income-sources.ts`) over the payments
ledger (IS6): each pay day's status, upcoming payments, received this month /
this year / all time, the destination account and the linked records. **IS4.** Pause / end / terms /
received are `POST /api/incomes/:id/status|terms|received`
(`server/income-sources.ts`), applied to the stored row; chat's `log_income`,
`update_income` and `confirm_paycheck_received` call the same functions. A
recurring source stated again under the same name and owner is updated, never
duplicated; a payment already recorded for that day and amount is answered,
not booked twice. *Guards:* `tests/income-sources.test.ts`,
`tests/chat-income-sources.test.ts`.
**IS5. Money counts on its day, over the period picked** (owner, 2026-12-02,
replacing 2026-12-01's "expected against expected": "expected paychecks should
only … be accounted for when the month comes and they get the paycheck or if
it's due on the 29th I want to show up on the 29th the assumed income"; "a 30 /
90 / 1 year cash flow … that filter for the finance tab in general and all
time"). Every in / out / net / savings-rate / spending figure — the Finance
tiles and popups, the header chip, the Executive Money card, the dashboard,
the six-month trend — is `cashFlowForPeriod` / `cashFlowBetween`
(`shared/cash-flow-period.ts`): IN = income received in the period + pay days
that came with nothing confirmed (ASSUMED received on that day); OUT = expenses
dated in the period + bill dates that came with nothing recorded (assumed
paid, A7). A pay day or bill still ahead is NOT counted; this month's coming
pay days are listed as "still to come". The server's snapshot carries the
month as `financeSnapshot.cashFlow` (`cashFlowSummary`), read through
`monthCashFlow` (`shared/month-cash-flow.ts`); the Finance tab's period chips
(This month / 30 days / 90 days / 1 year / All time — a view, never stored)
run the same function over the same lists. Never subtract a projection from
what came in on a screen.
**IS5a. One list behind every income figure.** The Income popup's figure, its
counts and its rows are the period's payments; a payment entered on its own
(an expected paycheck with no source) says so and is deleted where it is shown
(two taps). Nothing on the Finance tab sits behind a collapsed block
(2026-12-02: a $2,000 expected paycheck was in the figure and listed only
under the hidden "More").
**IS5b. Buying something records the cash that left** (owner, 2026-12-02: "I
put $2000 down on the motorcycle … there's no expense"; "yes, spending this
month"). `recordAssetPurchase` (`server/asset-purchase.ts`;
`POST /api/assets/:id/purchase-payment`; chat `record_asset_purchase`) writes
ONE expense tagged `asset-purchase:<asset>:down_payment|cash_purchase`, linked
to the asset, on its day; the same asset and kind again is that expense. The
asset's Financials tab (`AssetPurchasePayment`) suggests price − what its
linked loans financed.
*Guards:* `tests/month-cash-flow.dom.test.tsx`, `tests/money-popups.test.tsx`,
`tests/asset-purchase-payment.test.ts`, `tests/finance-income-not-hidden.test.ts`.
**IS6. One payments ledger** (owner, 2026-12-01: "automatically generate
expected payments … Confirmed payments must be included in actual cash flow
based on when they were received … the same centralized financial logic").
`incomeLedgerForMonth` / `monthIncome` (`shared/income-ledger.ts`) is every
pay day of every source with ONE status — expected (ahead), received, partial
(confirmed under what was due; never for a variable source), assumed (its day
has come, not confirmed: counted as income on that day, IS5), skipped
(`income-skip:<day>`). A one-time income is received on
its date; an unmatched confirmed paycheck is its own row; a payment that
arrived in another month is expected in its pay day's month and received
(`lateFor`) in the month it arrived. EXPECTED = confirmed amounts + what is
due − skipped; RECEIVED = confirmed money in the month it arrived. The finance
snapshot (`monthlyIncome` = received, `projectedIncome` = expected,
`incomeLedger`, `incomeTotals` with `arrived` = received + assumed, `cashFlow`), the Cash Flow Trend, chat's summary, the
Calendar (`seriesFromIncomes` marks confirmed and skipped days, stops at an
end) and every income figure read it. *Guard:* `tests/income-one-source.test.ts`
fails on the old month-income helpers anywhere else.
**IS7. A payment is acted on alone.** `POST /api/incomes/:id/payments/:day`
(`setIncomePayment`): received (confirm, record, or EDIT the amount / the day
it arrived — never a second payment for the day), skip, unskip, reopen (two
taps). Chat: `set_income_payment`; "I received my paycheck" confirms the pay
day still due (`payDayToConfirm`), received today, and the same report twice
is answered, not booked.
**IS8. Never income twice.** A confirmed paycheck is matched to the pay day it
covers (`notes: income:<id>` or the source's name + the day, else same day and
amount), so it replaces that day's expectation. A bank deposit in a statement
import is asked first (`matchIncomeDeposit`, the `reconcileIncome` import hook):
one active source named in the description, a pay day within 5 days, an
amount within 15% (any for a variable source) → that pay day is confirmed at
the bank's amount and no income is written; the same import uid again adds
nothing.
**IS9. A total lists its payments.** The Income breakdown and the Cash Flow
popup list the snapshot's `incomeLedger` rows (`IncomePaymentRow`,
`components/finance/IncomePayments.tsx`); the Executive Money figures open
`/finance?open=income|spend|cashflow`.
**IS10. An asset's income.** A source is linked to assets, employers or
businesses by `income-link:<profileId>` and to its account by
`income-account:<id>` (`POST /api/incomes/:id/links`, `setIncomeLinks`; chat:
`linkTo` / `paidInto` on `log_income` / `update_income`, names resolved to
records on file, never created — Rule 13). The asset's Financials tab
(`AssetIncomeSection`) shows the linked sources, expected a month, received
this year, the asset's expenses this year and the net; link an existing
source or create one there. Linked income is still ONE income in every total.
*Guards:* `tests/income-ledger.test.ts`, `tests/income-payments.dom.test.tsx`.
**IS11. An asset's financial profile is one computation** (owner, 2026-12-01:
"gross revenue, net cash flow, ROI, total cost of ownership … projected
profitability"; "Which assets are costing me more than they're making?").
`computeAssetFinancials` (`shared/asset-financials.ts`), read once by
`readAssetFinancials` (`server/asset-financials.ts`) and served as
`GET /api/assets/financials` (`?id=` for one) — the asset page's Financials →
Income section and chat's `get_asset_financials` both read it (Rule 1). Revenue
is RECEIVED money from the ledger (IS6) times the asset's share of each linked
income (`incomeLinkShares`: `income-share:<id>:<pct>` where stated, else an
even split, never over 100% in total), so an income linked to several assets
counts once. Costs are linked expenses on the DEEPEST asset (LC3). A parent's
`total` adds every descendant's own figures once. ROI = (net all time + value
change) ÷ purchase price; cost of ownership = purchase + costs − today's
value; next 12 months = expected income − the last year's average monthly
cost. A share is set on the stored income (`POST /api/incomes/:id/links`
`{shares}`, chat `linkShares`), only for a linked record. Nothing is stored
and net worth never sees future income.
*Guards:* `tests/asset-financials.test.ts`, `tests/chat-asset-financials.test.ts`,
`tests/asset-financials.dom.test.tsx`.
*Not built (2026-12-02):* undoing a statement import does not un-confirm a pay day it
matched; an "irregular" schedule (a variable source is an
estimate on a fixed schedule).

## Asset relationship rules (a link says what the liability is to the asset)

Owner, 2026-12-02 (the motorcycle's insurance was not linked, and the reply
said the four-part request was done): "linking a liability to an asset does
not automatically mean it reduces the asset's net equity … Centralize these
calculation and relationship rules". Read these before touching
`shared/asset-relationships.ts`, `server/asset-links.ts`,
`shared/multi-action-coverage.ts`, `AssetPositionSection`, the asset /
liability link UIs or the link tools in `server/ai-engine.ts`.
*Guards:* `tests/asset-relationships.test.ts`, `tests/chat-asset-relationships.test.ts`,
`tests/multi-action-coverage.test.ts`, `tests/asset-position.dom.test.tsx`.
**AR-1. Three relationships, one module.** Financing (a loan, mortgage, HELOC
on or financing the asset: its principal REDUCES equity, its interest is a cost
of ownership, its principal repayments only pay the debt down — A4); operating
(insurance, subscriptions, maintenance plans, registration, storage: cash flow
and cost of ownership, NEVER equity); income (an income's `income-link:` tag,
IS10). The link's `role` column stores "financing" / "operating";
`relationshipKindForLink` reads it. Every OLDER role — "collateral",
"financed", "secured_by", empty — is read from what the liability IS (a
recurring bill is operating): those were the only choices before, and
production holds insurance linked "secured_by" (2026-12-02). Never subtract a
linked liability's balance from an asset without asking it.
**AR-2. One computation.** `computeAssetPosition` (market value, financing
debt, net equity, operating costs a month, income, monthly cash flow = income −
operating − loan payments, cost of ownership = operating + interest) is carried
by `computeAssetFinancials` (`position` / `totalPosition`) to the asset's
Financials tab (`AssetPositionSection`), chat's `get_asset_financials`, the
Overview's equity (`server/overview-engine.ts` marks an operating link as
insurance / warranty / obligation, never financing) and the Financial
Breakdown. A linked liability's recorded payments are the asset's costs once
(`expensesWithLinkedLiabilities`, by the liability or its payment tag).
**AR-3. Chat links, and says so.** `server/asset-links.ts` is the one door:
`link_liability_asset` (an existing pair is UPDATED to the asked relationship,
never linked twice), `create_liability` with `linkAssetName` / `relationship`,
`create_obligation` with `forAsset` (or a `forProfile` that names an asset). An
asset created by another call in the same round is waited for, briefly, before
a stub is made. A bill whose link could not be made says so (`linkNotMade`).
The person changes the relationship on the liability page (Linked assets) or
the asset page (Linked Liabilities).
**AR-5. The asset's Financials tab reads it once, top to bottom** (owner,
2026-12-02: the loan printed twice, insurance "(loan)", "Spent this month $0"
beside $285.84/mo of linked bills). Ownership & cash flow
(`AssetPositionSection`) → Financial Breakdown (`FinancialsBreakdown`: owned
things and FINANCING only, a debt's figure once under Liab., labelled
"financing"; a loan already nested in the tree is not added again; no Value
Rollup card repeating its total) → Linked Liabilities (manage each link and
its type) → Income → Loan (only when the asset carries a loan of its own; no
empty heading) → Bills & expenses (`AssetFinancesTab`: the server's
`costEntries` — what linked liabilities' payments recorded, "via <name>",
counted once — and a Monthly Burn of the linked schedule plus the average of
everything else, so a scheduled payment is never also "average spend").
*Guard:* `tests/asset-position.dom.test.tsx`.
**AR-4. Every part of a request is checked.** `requestedAssetParts` reads the
parts a message asks for around an asset (the asset, financing, insurance,
another operating cost, a recurring task, income); `missingAssetParts` checks
each against the calls that COMPLETED (an error is not a completion; a bill not
linked is a gap). One more round names exactly what is missing; whatever is
still missing is stated in the reply ("Not done yet: …"). A task can repeat
every N months (`recur:every-<n>-months`, `quarterly` in `create_task`).

## Document intelligence rules (what a document is FOR decides what it creates)

Owner, 2026-12-01, a cafe receipt under review offering five "Start tracking"
charts and no expense: "Redesign the Universal Document Intelligence and
Suggested Actions System … Do not use numeric data types alone to determine
tracker eligibility." Read these before touching `shared/document-purpose.ts`,
`planExtractionActions` (`shared/extraction-actions.ts`),
`shared/trackable-values.ts`, `client/src/pages/document-review.tsx` or
`client/src/components/document-review/SuggestedActionsPanel.tsx`.
*Guards:* `tests/document-purpose.test.ts`, `tests/document-review-receipt.dom.test.tsx`.
**DI1. Purpose first, one module.** `classifyDocumentPurpose` reads the
document's type and its rows (never a model) into purchase / bill / income /
statement / coverage / measurement / identity / agreement / prescription /
general, and the modules each may feed (`modulesFor`). Every pass that decides
a consequence reads it; add a purpose or a module there, never a document-type
branch in the planner.
**DI2. One transaction, one record.** `readTransaction` groups merchant,
total, subtotal, tax, tip, line items, date, time and references into ONE
expense (or, for a pay stub, ONE income) card, built before the per-fact pass
so it claims every fact about its rows — a subtotal, a tax or an item price is
never its own expense, tracker or profile field. The card searches first: the
same amount on the same day already in Finance is a LINK (the document is
attached, nothing new written). An unpaid bill is shown, never booked (Rule 3).
The upload's own `pendingFinancial.expense` is never sent or written beside it
(`planOwnsTransaction`: page, chat pane, confirm route), and the upload writes
no auto-expense for a transactional document.
**DI3. A tracker is a measurement, judged in context** (`trackerVerdict`):
never part of a transaction, a time of day, metadata or a reference; no money
or rate on a transactional document; money elsewhere only APPENDS to a tracker
the person already keeps; a NEW tracker is always offered unticked, appending
to an existing one ticked.
**DI4. Every value is saved with the document.** On a transactional document,
rows that would land on the person's own profile default to "Saved with
document" (`reference`); each row's Destination / Use can still send it to a
profile. "Save Document Only" writes no action and no field.
**DI5. The panel is the owner's design:** one card per module, only the
modules the purpose names, each showing what it creates / updates / appends to
/ links, the grouped values (editable: amount, merchant, date, category,
profile, itemized purchases), existing matches and a tick; a card can switch
the transaction between expense and income, and Calendar / Tracker can be
added by hand from a value on the document. Clear All Selections, Save
Selected Actions, Save Document Only.
*Not built (2026-12-01):* the Analysis / Raw Text tabs of the design; editing
a tracker or calendar suggestion's values in place (they are ticked or not);
an expense's line items as their own stored rows (they name the expense and
stay on the linked document); the same consolidated card in the chat's inline
review pane (it gets the new plan, in its existing layout).

## Liability rules (a debt reads the same everywhere, and a confirmed change is a stored change)

Every rule below is a bug the owner hit in one session (Liabilities tutorial,
2026-11-18). Read them before touching `client/src/pages/liability-detail.tsx`,
the Liabilities list in `client/src/pages/trackers.tsx`, the debt tools in
`server/ai-engine.ts` or `server/liability-payments.ts`.
*Guard for the page-level rules:* `tests/liability-rules-guards.test.ts`.
*Live check (deployed app, smoke account):* `npx tsx tests/live-liability-forms-check.ts`
and `npx tsx tests/live-assets-liabilities-check.ts`.

**L0. The page is the owner's design.** (Owner, 2026-11-23: "let's make it
look more like this"; it replaced the 2026-11-22 card layout.) The header is
ONE card (`DetailHero`'s page layout, `pageTitle`): back, picture, the
"Liability Profile" tag, the name, chips (type menu, lender, owner) and the
four headline figures at the right — Balance / Payment / APR / Payoff for a
debt, Amount / Next due / Frequency / Status for a bill (never APR or payoff
on a bill). Six tabs — Overview, Payments (Auto Pay, quick actions, history),
Schedule (every date, then the amortization table), Cost of Ownership (payoff
outlook, cost of borrowing, calculator), Documents, History (activity, then
record changes) — beside the quick-add row: + Payment, + Expense, + Task,
+ More (document, characteristic, owners & linked records, Ask Portol, delete).
The Overview is Liability Details (a label | value form), Characteristics,
Quick Info, and the AI Summary beside Balance & Payoff
(`components/liability/LiabilityOverviewCards.tsx`, presentation only: every
figure is one the page already derives, Rule 1).
Nothing on it is a dead end or a blank (owner, 2026-11-22: "no empty spaces,
everything editable, everything able to be added"):
- Liability Details edits IN PLACE: Edit, a tap on any value, a header figure
  or the name turns the card into inputs holding the stored values. The terms
  save themselves (L7: `useAutosave`, only what changed, nothing on open); the
  name and notes are written when their box is left and on Save, once. Save
  finishes (it waits for the pending save); Undo puts back what the form
  opened with. Starting an edit never resets a form that is already open.
- A fact the record lacks reads "+ Add". The type is changed by writing
  `type_key` (L4). The payoff date is calculated, so it has no input.
- A payment the record does not store is never printed from the engine's
  360-month assumption; with no rate or payment the payoff figures say what
  to add instead of a guess (`canProject`).
- Characteristics is the plain Add field (D7), drawn as label | value |
  pencil | X lines (`AddFieldPanel` `list`). A field the user adds is always
  listed: only a key the screens own, or a figure/date stored as text, is kept
  out — never a name that merely sounds financial ("Loan number: HF-88213"
  was saved and shown nowhere, `freeFormFieldEntries`). The app's own
  bookkeeping (`source: "obligation"`, `obligationId`, any bare record id) is
  never listed (`isProvenanceField`).
- Owners, linked assets and people, nested debts and the composed facts open
  from the owner chip / More menu (`dialog-links`). When the AI summary has
  nothing to draw, the card beside it takes the row. A count or list from a
  failed request reads "Couldn't load", never empty (Rule 7).
- "Ask Portol about this" opens chat with the liability named
  (`portol_chat_prefill`); + Expense files a cost under the liability and
  + Task links the task to it.
*Guards:* `tests/liability-profile-design.dom.test.tsx`, `tests/add-field-panel.dom.test.tsx`,
`tests/bill-payments-tab.test.ts`.
*Live check (real browser, smoke account; loads, edits in place, adds a
characteristic / expense / task, Auto Pay, every tab, a change made from the
app's chat, delete):* `npx tsx tests/live-liability-profile-check.ts` (to check
an undeployed client against the deployed API:
`SMOKE_UI_BASE=http://localhost:5199 LIVE_API_ORIGIN=https://portol.me`).

**L1. One debt = one record.** A loan or card IS its own bill: its payment
amount and due day are fields on it, and the schedule/calendar are derived
from them (`deriveScheduleFields`, `shared/liability-schedule.ts`). Never
create a second "<name> payment" bill beside a debt, from chat or anywhere
else. ("Wells Fargo Mortgage" + "Wells Fargo Mortgage payment".) BOTH chat
doors hold this: `create_liability` creates nothing beside the debt, and
`create_obligation` for a bill that is the payment of a debt already on file
writes the amount and due day ONTO that debt instead of creating a bill
("an auto loan and a payment" = one card). The two tools share a
`toolInterferenceKey`, so in one model round they take turns.
*Guards:* `tests/chat-liability-one-record.test.ts`, `tests/chat-debt-and-payment-one-card.test.ts`,
`tests/liability-rules-guards.test.ts`. *Live:* `npx tsx tests/live-debt-one-card-check.ts`.

**L2. A change is written under the canonical key.** `balance`,
`interestRate`, `monthlyPayment`, `originalBalance`
(`shared/profile-field-canon.ts`). The storage fold keeps the stored
canonical value when an alias (`currentBalance`, `annualInterestRate`)
disagrees with it, so an alias write is silently discarded — the chat said
"refinanced" and the record kept 6.25% / $311,172. The chat's confirmation is
built from a read-back of the saved record, never from the model's sentence.
That includes WHERE a record sits: the parent named in a confirmation is the
saved row's own parent (`verifyProfileWrite` → `FieldReceipt.parentName`,
"Assets → Tutorial Camera → 50mm Lens"), and the model's line about placement
is dropped (2026-11-24: chat named a different parent than the lens had).
**A bill edit from chat confirms what the bill now holds.** `update_obligation`
applies every change one call carries (Auto Pay and an amount together), writes
only `OBLIGATION_EDITABLE_KEYS`, names anything else in `notApplied`, and
answers with `saved`, a read-back of the stored bill; a call that changed
nothing is an error, never "updated". An end date ("for the next two years")
is `recurrenceEnd`, stored by an edit as it is by a create. A holding with no
owner at all is the account holder's on the Assets / Liabilities lists
(`isOwnerlessHolding`, `client/src/lib/holding-visibility.ts`), as it already
is in net worth. (2026-11-29: "Spotify Premium updated — $10/month, autopay
on, through November 29, 2028": only Auto Pay was stored, on a bill no screen
listed.)
**Every chat update is confirmed against the record, for every tool.** (Owner,
2026-11-29: "make sure stuff like this doesn't happen in the future with
different scenarios".) The envelope (`finalizeToolResult`, `server/ai-envelope.ts`)
compares the record BEFORE and AFTER each `update_*` call with the `changes`
that were asked (`changeReceipt`, `shared/change-receipt.ts`): a key the record
does not show is listed in `notApplied` / `verification.changes_not_stored`,
an update that stored nothing is `success: false`, and each one is logged
(`[integrity:update_not_stored]`). A tool that answers from its own read-back
(`saved`, `fieldReceipt`, `paymentReceipt`) is left to it. A new update tool
gets this for free by being in `TOOL_ENTITY`; never return "updated" from a
branch that skipped part of the request. A bill nobody owns is also in the
Self-scoped server reads (`getObligations(profileIds)`).
*Not covered:* an ownerless LOAN's dates on a Self-scoped calendar
(`profileAndOwnerIds` has no owner default); an Auto Pay-only call on a loan
has no record id, so the envelope does not re-check it (the tool reads back).
*Guards:* `tests/chat-liability-one-record.test.ts`, `tests/profile-field-canon.test.ts`,
`tests/chat-bill-update-confirms-what-was-stored.test.ts`,
`tests/update-confirms-stored-changes.test.ts`.

**L3. A rate is a percent, and the record says so.** `interestRate` is stored
as a percent (6.25) beside the marker `_interestRateUnit: "percent"`
(`RATE_UNIT_KEY`, `shared/liability-fields.ts`). Read it only through that
module (`readInterestRatePct` to show or prefill, `readAnnualRate` for math —
feed the amortization engine the DECIMAL). Write it with `storedRateFields`
(a "%" input: what is typed is the percent) or, in a chat tool, `chatRatePct`
then `storedRateFields`. Never print the raw field and never guess the unit
at a write (`r > 1 ? r / 100 : r`): the guess cannot hold a rate under 1% —
0.9 typed in the loan-terms form was stored as 90 ("APR 90.00%"). Only an
UNMARKED legacy row is still guessed, and the storage layer marks it the
next time it is written (`stampRateUnit`).
*Guards:* `tests/liability-rate-unit.test.ts`, `tests/no-inline-liability-field-chains.test.ts`,
`tests/liability-rules-guards.test.ts`.

**L4. The list and the page agree.** A debt's type comes from the `type_key`
column (`liabilityTypeKeyOf`, `shared/liability-types.ts`), not `fields.*`
(a mortgage read "Other"). Its next due date comes from the temporal engine
(`getRecordTemporalStatus` → `nextLoanDueDate`, `shared/loan-facts.ts`),
counted from today and its payment day — never from a stored
`firstPaymentDate`, which is the loan's origin ("1601d overdue" on a loan
added today). A day of the month (`dueDay`) is a number, not a date
("Jan 1, 2001"); a first-payment date is history, not a deadline
(`shared/overview-semantics.ts`). A nested liability is a CHILD
(`parentProfileId`), so a panel that lists them reads children, not only
link-table edges.
*Guards:* `tests/liability-rules-guards.test.ts`, `tests/liability-qa-2026-11-18-followup.test.ts`,
`tests/temporal-status.test.ts`.

**L5. Payments.** The server owns the principal/interest split
(`planDebtPayment`, `server/liability-payments.ts`); the dialog previews the
same rule. A month's interest is charged once (`interestChargedInMonth`,
`shared/liability-calc.ts`) — a second payment in the month is all principal.
"Extra principal" sends the extra alone as `paymentType: "extra_principal"`
and carries no interest. Reversing a payment takes two taps (Rule 8).
A payment the chat reports IS recorded: on a debt, a second chat payment the
same day is its own payment (only the model's double call — same money, same
day, within a minute — is folded, and then the reply says nothing new was
recorded). The confirmation line is the server's, from the ledger row and a
read-back of the balance (`shared/payment-receipt.ts`), never the model's
subtraction ("$1,150" quoted against a stored $1,173.85; "New balance:
$2,671.64" for a payment that was never written).
*Guards:* `tests/liability-interest-once-per-month.test.ts`, `tests/liability-payment-parity.test.ts`,
`tests/chat-payment-recorded.test.ts`, `tests/liability-rules-guards.test.ts`.

**L6. A write made elsewhere shows when the profile is reopened.** A payment
recorded in chat can only mark the closed profile's query stale; the detail
query must refetch an invalidated cache on mount (never `refetchOnMount:
false`), or the header keeps the old balance beside a Payments tab that
shows the new one. A bare `YYYY-MM-DD` is a calendar day in the user's zone:
parse it with `parseLocalDate` (`client/src/lib/format.ts`), never
`new Date("2026-11-18")` (Activity said Nov 17).
*Guards:* `tests/liability-rules-guards.test.ts`, `tests/format-full-date.test.ts`.

**L7. An edit saves itself.** An edit form has no Save button to forget: the
Edit dialog saves through `client/src/lib/profile-autosave.ts`, the
loan-terms and bill-details forms through `client/src/hooks/useAutosave.ts`
(after a pause in typing, on Done, and on leaving the page; only what changed
since the last save; nothing on open — Rule 3). A new edit form uses one of
these. Because there is no Cancel, the form offers "Undo changes" (back to
the values it opened with — `useAutosave().opened`), and Done awaits the
pending save before closing. The Edit dialog has ONE save chain: Done joins
a save already on its way, a failed save keeps the dialog open ("Close
without saving" on the second press), and leaving the page with a save
pending warns (QA 2026-11-24: a plan changed, Done, reload — the old plan). A saved edit is written into the profile-detail
cache at once so the header does not show the old value until a refetch.
After deleting a liability, an asset or a person the app returns to where
the person was before the record's page (`leaveDeletedRecord`,
`client/src/lib/leave-deleted.ts`: the in-app route trail, the deleted page
replaced in history), else the list it lives in (`/linked?tab=liabilities`,
`/linked?tab=assets`, `/profiles/list`) — never the Info tab (owner,
2026-11-30).
*Guards:* `tests/autosave-edit-forms.dom.test.tsx`, `tests/profile-autosave.test.ts`,
`tests/liability-qa-2026-11-18-followup.test.ts`, `tests/liability-term-and-status.test.ts`.

**L8. A loan's original term is not its months left.** `termMonths` is the
contract term ("a 36-month loan"); `remainingTermMonths` is only what the
user says is LEFT. "Payments left" has one reader, `loanStoredTermMonths(fields,
today)` (`shared/loan-facts.ts`): an explicit remaining figure, else the term
minus the payments scheduled since the first payment. Never count a stored
term from today (a 36-month loan eight months in showed "36 payments left").
The AI summary of a debt is written from its payments and is stale when the
balance or last payment date changes (`shared/profile-summary-fingerprint.ts`).
*Guard:* `tests/liability-term-and-status.test.ts`.

**L9. A variable bill's unrecorded month is projected from its real bills.**
(Owner, 2026-12-01: "estimated amounts, actual billed amounts, historical
averages, and upcoming payment projections"; "My electricity bill varies
between $80 and $150".) For `billingModel: "variable"`, a month with nothing of
its own costs `variableBillProjection` (`shared/liability-billing.ts`): the
average of its last six ACTUAL bills (an Auto Pay `assumed` payment is not
one, A2), else the middle of its stated range (`fields.amountLow` /
`amountHigh`), else its amount. Every caller of `resolveOccurrenceAmount`
passes `periodBaseAmount` — the schedule, the calendar series, the bills list
(`getObligations`) and payment — so they agree; a month's own estimate or
actual still wins and recorded months never move. The schedule response
carries `projection`, which the bill page shows (Typical month, Based on,
Usually). Chat: `create_obligation` / `update_obligation` take `amountLow` +
`amountHigh` (a range makes the bill variable; a backwards range is refused);
one month's actual is `set_liability_amount`.
*Guard:* `tests/variable-bill-projection.test.ts`.

## Journal and Notes rules (what was written stays written, and chat can read it back)

Every rule below is a bug from one session (Journal tutorial, 2026-11-20).
Read them before touching `client/src/pages/journal.tsx`, `upsertJournalEntry`
(`server/content-service.ts`), the journal/note tools in `server/ai-engine.ts`
or the profile Notes boxes.

**J1. A day holds several entries, and a save never writes over another
entry.** There is no one-entry-per-day rule (owner decision 2026-11-20;
`migrations/20261120_journal_many_per_day_and_title.sql` dropped the unique
index). Every journal write is a new entry (`upsertJournalEntry`, mode
`"new"`); only "add this to today's journal" (`append_journal_entry`, mode
`"append"`) joins the writer's latest entry of that day. A new entry is a
duplicate only when its whole text EQUALS an entry's — never "is contained
in": the composer's first autosave is a fragment (`draft: true`, never
de-duplicated), and matching it to another row handed the composer that row
to overwrite, which is how a manual save once replaced the entry chat wrote.
*Guards:* `tests/journal-entries-routes.test.ts`, `tests/journal-composer.dom.test.tsx`,
`tests/error-hunt-2026-09-03.test.ts` (D290).

**J2. Mood is picked or detected, never a silent default.** A mood the writer
picked is kept (`moodPicked`); any other mood is a guess, and a neutral guess
gives way to `detectMoodFromText` (`shared/mood-detect.ts`) — the chat saved
"frustrated and overwhelmed" as Neutral. Text with no feeling in it leaves the
day's mood alone. Both composers show the mood buttons and say whether the
mood shown was picked or detected.
*Guards:* `tests/journal-entries-routes.test.ts`, `tests/chat-journal-read.test.ts`.

**J3. "Save this as today's journal entry" saves the message.** The entry's
text is the user's own words (`journalFilingContent`, `shared/journal-intent.ts`),
filled in when the model sends an empty or paraphrased entry. The confirmation
comes from the saved row: a new entry is "Saved", text joined onto the day's
entry is "Added to" — never "Updated" for one just created.
*Guards:* `tests/journal-intent.test.ts`, `tests/chat-journal-read.test.ts`.

**J4. A question about the journal or a note is answered from that record.**
"Show me my journal entry from today", "what was my mood earlier today" and
"find my note about …" are answered from the stored rows
(`server/journal-read.ts`) before the document lookup; anything else about
the journal goes through `read_journal`, and a summary is handed the entry's
text. Never answer one with a document. A tool result must not put journal
text under an `entries` key (the result summariser strips it).
*Guard:* `tests/chat-journal-read.test.ts`.

**J5. A note is a Note.** A profile's "New note" box saves a Note record with
a title (`NewNoteForm` → `POST /api/notes`), so it shows under Notes &
Artifacts and chat can find it. `profile.notes` is the profile's memo and is
labelled as one. An entry's "last written" time is `updatedAt`, never its
bare `date` ("Last 18h ago" for an entry saved minutes earlier).
*Guard:* `tests/info-tab-editable.dom.test.tsx`.

**J6. A capture request saves; it does not interpret.** A chat request that
carries `capture: { kind, profileId? }` is saved as that object, word for word
(`captureFromButton`, `server/ai-engine.ts`): the chat model does not run, a
line shaped like a question is still an entry, and nothing the text mentions
is logged. The chat box no longer sends it (its Journal / Notes buttons open
workspaces — see "Workspace rules"); the server path stays for requests that
do. Without it, the word "journal" / "note" still routes as before.
*Guard:* `tests/chat-capture-buttons.test.ts`.

**J7. An entry belongs to one person.** "Bob's journal: …", "Note for Bob: …"
(`parseCaptureTarget`, `shared/capture-target.ts`) or the "For" menu files the
record under that profile; Bob's entry and the writer's on the same day are
separate rows, and "my journal" reads only the writer's own
(`journalEntriesFor`). Only people and pets can own one. A name with no
profile creates none (Rule 13): the text is saved whole under the writer and
the reply says so. Two profiles answering to the name: nothing is saved and
the reply asks which.
*Guard:* `tests/chat-capture-buttons.test.ts`.

**J8. Every entry and note has a title, and a title never costs a save.**
What the writer typed; else the chat model's `title` in its tool call; else
`generateTitle` (`server/content-title.ts`: one small bounded call, used by
the buttons and the manual forms); else the first clause of the text
(`fallbackTitle`). A composer draft is titled when it is saved (`autoTitle`),
not mid-sentence.
*Guards:* `tests/journal-entries-routes.test.ts`, `tests/chat-capture-buttons.test.ts`.

**J9. AI Reflection is asked for, never offered on its own** (owner,
2026-11-30: "an optional button called AI Reflection inside each journal
entry … Save the generated reflection alongside the journal entry"; later the
same day: "completely optional. A journal entry should remain a personal entry
unless the user chooses to attach an AI reflection"). The button sits in the
entry's options line (`JournalReflectionButton`,
`client/src/components/workspace/JournalReflection.tsx`) and is the only way
in: saving or opening an entry generates nothing; opening READS its saved
reflection. The button is never greyed out for a short entry: a tap on one
under `REFLECTION_MIN_WORDS` (6) says how many more words it needs and asks
nothing. A tap saves the entry first and reflects on the SAVED text
(`POST /api/workspace/journal/entries/:id/reflection`,
`server/journal-reflection.ts`) IN THE BACKGROUND: writing, + New and leaving
are not blocked, and the answer lands on the entry it was asked for (its own
query key; busy and errors are per entry). What is attached is ONE paragraph
of about 40–70 words (`parseJournalReflection`: the first paragraph, cut back
at a sentence past `REFLECTION_WORDS.max`, too thin is unusable — asked once
more, then an error, never padded), from the fast model
(`ASSET_SUMMARY_FAST_MODEL`, `ANTHROPIC_REFLECTION_MODEL` overrides) given the
entry and, only when "past entries" is on (WA2), a few recent entries cut
short; for "Bob's journal" only Bob's (WA5). It is shown DIRECTLY UNDER the
entry in a compact section with a purple AI mark that folds away
(`JournalReflectionSection`); the blank paper continues below it. The
reflection is ONE row per entry in `journal_reflections`
(`migrations/20261130_journal_reflections.sql`), the AI's own record: the
entry is never changed (W5). A changed entry is named (`entryFingerprint`),
never silently re-reflected, and Refresh REPLACES the row; Remove takes two
taps (Rule 8); deleting the entry deletes it. A reflection stored in the
older sectioned form reads back as its summary (`readStoredReflection`).
Diagnoses the writer never used and stock motivational lines ("You've got
this") are dropped sentence by sentence. Words about self-harm put the fixed
`REFLECTION_SAFETY` line first, whatever the model said. A missing table is
"not available yet" before the model runs (Rule 7).
**J10. + New is immediate and never writes over the entry that was open**
(owner, 2026-11-30: "pressing either button should immediately open a blank
journal entry without overwriting the previous one"). The Journal workspace
keeps one SITTING per page (`sit`, `pages/workspace-journal.tsx`): leaving it
(+ New, the New Entry tab once something is written, another entry) freezes
its last state and hands it to the save chain, and the next page opens at
once. A save on its way writes only its own entry and its answer never moves
the page that is open; an entry already left whose save fails is retried with
backoff until it lands, and the X waits for it (`failing`).
*Guards:* `tests/journal-reflection.test.ts`, `tests/journal-reflection.dom.test.tsx`.
*Live check (deployed app, smoke account, API and a real browser):* `npx tsx tests/live-journal-reflection-check.ts`.

*Live check for J1–J8 (deployed app, smoke account):* `npx tsx tests/live-journal-check.ts` (server).

## Workspace rules (full-screen tools opened from AI Chat)

Owner request 2026-11-22: "each opens its own dedicated, full-screen workspace
… not four versions of the same chat box". The chat box's **Notes, Journal,
Word and Fill In** buttons navigate (`WORKSPACES`,
`client/src/components/workspace/WorkspaceShell.tsx`); they are not modes of
the chat box. Read these before touching that file, `pages/workspace-*.tsx`,
`pages/editor.tsx` or `server/workspace-ai.ts`.
*Guards:* `tests/chat-workspace-buttons.dom.test.tsx`, `tests/workspace-notes.dom.test.tsx`,
`tests/journal-workspace.dom.test.tsx`, `tests/note-markdown.test.ts`,
`tests/doc-rich-content.test.ts`, `tests/workspace-ai.test.ts`,
`tests/workspace-editors-mobile.dom.test.tsx`.
*Live check (deployed app, smoke account, real browser):* `npx tsx tests/live-workspaces-ui-check.ts`.

**W1. Full screen means the whole window.** A workspace is mounted on
`<body>` (`WorkspacePortal`): the app's layout is a centred max-width column,
and a fixed box inside it does not reach the window's edges. While one is open
`useFullScreenWorkspace` marks `<html>`/`<body>`, which hides the floating
chrome (`data-app-floating`) and releases the desktop scrollbar gutters. Stay
at `z-40`: menus and dialogs opened inside a workspace portal at `z-50`.
The app behind an open workspace is covered, so it is also `inert`
(`data-app-shell`, set and handed back by `useFullScreenWorkspace`): its
sidebar links are out of the tab order and the accessibility tree. (2026-11-24:
"Dashboard" / "Artifacts" were found behind the Fill In workspace, clicked at
their position, and nothing happened.) A workspace's last step is never a dead
end: Smart Fill's "done" offers "Show the saved copy", which opens that
document (not the Artifacts list, where the profile filter can hide it).
**W2. The X saves, then leaves; it never discards on its own.** Each
workspace hands `WorkspaceCloseButton` a function that flushes what is pending
and then goes to `/chat`. A failed save keeps the workspace open: the
`onClose` answers `false` and the header shows `UnsavedLeaveBar` ("Keep
editing" / "Leave without saving") — the only way out with unsaved work, and
only after that warning. Closing the browser tab with work unsaved warns
(`useUnsavedWarning`).
**W11. One phone layout for the three editors** (owner, 2026-11-23: "compact,
mobile-friendly, unlimited-length"). The header is `WorkspaceHeader` (the
Document editor draws the same pieces): the title and its save status, then
**Save** and the **X at the upper right** (owner, 2026-11-25: "an X in the
upper-right corner to return to Chat"; it was at the left before — do not move
it back) (`WorkspaceSaveButton`: never hidden,
disabled only while there is nothing to save, "Saved" when it lands; the
tap and the autosave share one save chain, so they make ONE record). Under it
ONE scroll area (`data-workspace-scroll`) holds the compact options (date,
mood chips, category, tags, attach, delete) and a writing area that GROWS
with the text (`useAutoGrow`; never a box with its own scrollbar, never
`flex-1` on the textarea — that pins its height). A row of controls that can
be wider than a phone scrolls sideways inside itself and carries
`data-swipe-ignore` (T1). The frame follows the VISUAL viewport
(`useVisualViewportBox`), so the header stays on screen and the bottom bars
ride above the keyboard; the Ask AI bar steps aside while the keyboard is up
for the writing. "The keyboard is up" is `useKeyboardOpen`: the visual
viewport says so, OR a finger is typing in a field (`useTouchTyping`) — some
in-app browsers resize the window for the keyboard, so the viewport alone
cannot tell and the page was a strip between the bars. The journal page has
no end: tags sit with the options above it, nothing follows the writing but
an AI reflection the person attached (J9), and there is always blank paper
under the last line (owner, 2026-11-29: "there's
a bottom. It should be endless"). A press on a button in the Ask AI bar keeps
the box's focus, and losing focus is acted on a moment later — hiding the
suggestions (or the bar) in that instant moved the button from under the
finger and the tap asked nothing (same day: "Ask AI doesn't work"; no request
had reached the server). A finger's tap on Ask AI asks on its RELEASE
(`pointerup` stays with the pressed button) and the click after it is ignored:
the keyboard closing moves the layout before the click lands (2026-11-30). An open workspace adds `maximum-scale=1` to the viewport
meta so iOS does not zoom into a small field (that zoom was the sideways
scroll); option fields carry `ws-field` / `ws-title` to keep their size.
No body text has a length cap: journal and note bodies are cleaned with
`sanitizeLongText` (`LONG_TEXT_MAX`, `server/routes.ts`), never the 10,000-
character `sanitize` (2026-11-23: a long entry was cut at 10,000 characters
and the save reported success). Attach (`AttachMenu`) offers the photo
library, the camera and any file, several at once: a journal entry points at
photos (`photo:`) and files (`file:`, `journalFileIds`); a note links them in
its text (W8; `removeAttachmentLink` takes one out); a document puts a
picture in the page and links any other file, listed under the text.
*Guards:* `tests/workspace-editors-mobile.dom.test.tsx`, `tests/journal-entries-routes.test.ts`.
*Live check (three phone widths, touch, smoke account):* `npx tsx tests/live-editors-mobile-check.ts`.
**W3. Opening writes nothing (Rule 3); typing does.** Notes creates the note on
the first text and updates THAT note after; Journal creates one DRAFT entry,
then updates it, and titles an untitled entry only if it was written in this
sitting (opening an old entry and leaving writes nothing); a new document
saves itself once it has content. EVERY document autosave leaves the URL alone
(`quietSaveRef`: the route change remounts the editor and drops the caret —
2026-11-23, the second autosave reloaded the page mid-typing); only the Save
button moves it. A new sheet still waits for its first Save. A save that comes back after the
editor has closed never navigates (`stillOnNewEditor`): Save, then Calendar,
reopened the document over the Calendar (QA 2026-11-24, second pass).
Loading a document is not an edit: the editor takes the saved content ONCE per
document and without an update event (`setContent(…, { emitUpdate: false })`;
TipTap 3 emits by default), and a refetch of the saved copy never re-hydrates
the page. (2026-11-24: a saved document, reopened, said "Unsaved" and then
autosaved itself.)
**W4. A save never adopts another record (J1).** When `POST /api/notes`
answers `deduped`, the Notes workspace does not take that id: it would
overwrite the other note with whatever is typed next.
**W5. The AI proposes; the user applies.** `POST /api/workspace/document/assist`,
`/notes/assist` and `/journal/reflect` (`server/workspace-routes.ts`, on
`READONLY_POST_PATHS`, served by the AI function) write nothing. The workspace
shows the proposal with Use / Add / Discard. The Journal AI only READS: it
returns an answer for a side panel, never a replacement entry, and reads the
writer's own entries (`journalEntriesFor`).
**W6. A document never invents a personal fact.** What is not on file is
written `[Missing: …]`; the blanks shown are read back from the returned text
(`documentBlanks`, `shared/workspace-document.ts`), and the HTML is only what
the editor holds (`sanitizeDocumentHtml`). Secrets (password, SSN, card,
passport keys) are never sent to the model; another person's profile only when
the request names them.
**W7. Fill In is Smart Fill, full screen.** Its review (sources, every field,
what is missing) is the approval step; nothing is saved before it and nothing
is ever submitted anywhere. In the workspace the dialog is not modal and sits
under the workspace header, so the X stays in reach.
**W8. A note is markdown; the rich editor is a view of it.** Chat, search and
every list read a note's text, so it stays markdown. The Notes workspace
edits it as rich text through `markdownToNoteHtml` / `noteDocToMarkdown`
(`shared/note-markdown.ts`): check lists are `- [ ]` / `- [x]`. A note holding
what the editor cannot show (a table, a picture, raw HTML —
`noteNeedsPlainEditor`) opens as plain markdown, so editing never drops it.
Never store editor HTML in a note, and offer no formatting markdown cannot
hold (no underline). A category is the note's one `category:<name>` tag; an
attachment is a file saved to Documents and linked from the text
(`#/documents/<id>`). The category filter is a view: it names what it hides
and is never stored (Rule 4).
A saved note opened from Artifacts has Edit, which opens THAT note in the
Notes workspace (`#/workspace/notes?note=<id>&from=artifacts`; the X goes back
to Artifacts). *Guard:* `tests/qa-2026-11-24b-findings.dom.test.tsx`.
**W9. A journal photo is a document the entry points at.** `photo:<documentId>`
tags (`shared/journal-photos.ts`), written by the composer that owns the
entry; the entry's own tags never include them on screen (`journalLabels`).
The Journal workspace is its own screen (`pages/workspace-journal.tsx`) over
the same journal API as the page and chat (J1, J2, J8 hold).
**W10. What a document may hold is one list.** Tables, pictures and alignment
are saved through `cleanDocHtml` (`client/src/lib/doc-html.ts`): the tag list
in `shared/page-setup.ts`, a `style` cut down to its text alignment, a picture
only when embedded or https. Page setup (paper, orientation, margins) is ONE
scalar on the doc, in its `language` metadata field (`serializePageSetup`);
the page, the PDF and the Word file are all drawn from it. A picture never
goes to the AI: it travels as a `[[PICTURE n]]` marker and is put back, or
appended if the model dropped it (`picturesToMarkers` / `markersToPictures`).
*Not built (2026-11-23):* resizing pictures and column widths, headers/footers
and page breaks in the editor; a table button on the phone toolbar;
pictures inside notes; Word and spreadsheet forms, and online (browser) form
filling, in Fill In; a Computer mode.

## Workspace app rules (Notes, Journal and Word are full applications behind three small buttons)

Owner request 2026-11-25: "maintain a minimal Chat interface while providing
three powerful, fully developed applications behind three small buttons". The
chat box's buttons read **Notes, Journal, Word** (the key of Word stays
`document`; Fill In is unchanged). Each opens a full-screen app with its own
tab strip (`WorkspaceTabs`, `client/src/components/workspace/WorkspaceApp.tsx`):
- **Notes** (`pages/workspace-notes.tsx`, tabs in `components/workspace/NotesTabs.tsx`):
  All Notes, Editor, Categories, AI Assistant, AI Insights, Favorites.
- **Journal** (`pages/workspace-journal.tsx`, `components/workspace/JournalTabs.tsx`):
  New Entry, Past Entries (list or calendar), Reflection Coach, AI Insights,
  Trends, Guided Journaling, Personal Growth.
- **Word** (`pages/workspace-word.tsx`): My Documents, Editor, Templates, AI
  Writer, AI Review, Version History. The Editor tab IS the document editor
  (`pages/editor.tsx`, opened with `?source=word`), which draws the same tab
  strip (`WORD_TABS`, `components/workspace/WordTabs.ts`).
Add no main navigation tab and no dashboard card for them. The Workspace rules
above (W1–W11) hold inside every tab. Read these before touching those files,
`server/workspace-intel.ts`, `server/content-versions.ts` or the `shared/`
modules each rule names.
*Guards:* `tests/workspace-rules.test.ts` (the pure rules),
`tests/workspace-intel.test.ts` (the AI functions over a mocked model),
`tests/content-versions-routes.test.ts` (the real routes),
`tests/workspace-apps.dom.test.tsx` (Notes and Journal),
`tests/word-workspace.dom.test.tsx` (Word).
*Live check (deployed app, smoke account, phone touch and desktop):*
`npx tsx tests/live-workspace-apps-check.ts`.

**WA1. A tab is a view; the editor stays mounted.** The Editor / New Entry tab
is hidden, not unmounted, while another tab shows: what is being written is
never dropped by looking elsewhere, and its autosave keeps running. Picking
the Journal's New Entry tab itself starts a blank entry once something is
written (J10; the one written is saved first, in the background). Walking
through every tab writes nothing (Rule 3). A tab's list comes from the one
query the page already has; a failed list is an error with a retry on EVERY
tab that reads it (Rule 7) — written with `listGate(...) ?? content`, where
the gate is a function that answers null. Never test a JSX element with `??`:
an element is never null, and the list is then never drawn (caught by the
tests the day it was written).
**WA2. What an AI may read is the writer's switch, enforced where the prompt
is built.** One preference row (`workspace_ai_access`,
`shared/workspace-access.ts`). The SERVER reads it before it loads anything
(`readAiAccess`; `gatherFacts` in `server/workspace-ai.ts`): a switch that is
off means that data is not loaded for that call, whatever the client sends.
Defaults: each app reads its own records; everything that crosses from one
kind of record to another is OFF (the rest of Portol for Notes; sleep /
exercise / tasks / calendar for Journal; notes, assets and the journal for
Word) except what the Document AI always had (the writer's profile and saved
documents). **Journal text reaches no other app's AI by default**: the Notes
AI has no journal switch at all, and Word's is off until turned on. A new
source is a new switch in `WORKSPACE_AI_ACCESS_LABELS`, default off. The panel
(`AiAccessPanel`) never writes over a row it has not read (`ready`).
**WA3. Every AI tab answers or proposes; none writes a record the person owns
(W5).** The routes are in `WORKSPACE_AI_PATHS` (read-only POSTs) — except the
two conversations (`/notes/chat`, `/journal/coach`), which with remembering on
save to the AI's OWN memory row and nothing else (WA13). Insights, growth, prompts, categories
and the review are asked for on a TAP, never on opening a tab. A category the
AI suggests is filed only by "File under…" / "Apply all"; an AI draft or
revision becomes a document only when the user opens it in the editor.
**WA4. A structured AI answer is grounded before it is shown**
(`shared/workspace-intel.ts`). The model sees notes as labels (`[N1]`), never
stored ids. A note an insight names must be one that was sent; a day a journal
observation cites must be a day that has an entry; a passage a review quotes
must be in the document — otherwise the reference (and an item left with
nothing to stand on) is dropped. Open check-list items and a document's blanks
are COUNTED from the text, never asked of the model. A failed or unusable
answer is asked for ONE more time (`askParsed`; on production one insights
call in three runs came back unusable and the next was fine), then it is an
error with a retry — never a third call, never an invented result.
**WA5. The reflection AI is a companion, not a therapist.** Its instructions
and the line shown with every answer (`REFLECTION_BOUNDARY`) say it does not
diagnose or treat and point to emergency services / a crisis line. It speaks
only from the writer's OWN entries (`journalEntriesFor`; never another
profile's), never rewrites one, and tracker readings reach it as numbers by
day, never a tracker's notes. Do not soften that boundary or add advice about
treatment or medication.
The coach TALKS like a person (owner, 2026-11-25: "make it human"): plain
words, short replies, listens before it suggests, one question at a time, no
therapy jargon, uses what it remembers the way a friend would. That voice is
the `COACH` prompt; the limits in it "do not bend" and it never pretends to be
human when sincerely asked. Warmth is not a reason to loosen a limit.
It WORKS the way a good therapist does (owner, 2026-11-25: "work like an
actual therapist") — the craft, in "HOW YOU WORK": picks up the thread and
asks how a planned step went, reflects before asking, goes one level deeper,
names patterns and exceptions with their days, helps look at a harsh thought,
explores both sides, slows down into a grounding exercise a step at a time,
helps choose one small step and remembers it, wraps up a session. The craft is
used, not announced, and it changes nothing in WA5: it is still not a
therapist, does not diagnose or treat, and says so. The conversation has a
"Wrap up this session" button, and each reply can be saved to the journal by
the PERSON's tap (a new entry titled "Reflection with my coach"; once per
reply) — the coach itself still writes no entry.
**WA13. The coach and the Notes assistant remember; the person is in charge of
what they keep** (owner, 2026-11-25: "the memory for the AI therapist … have
to talk about it"). Per assistant, one preferences row (`ai_memory:<app>`,
`shared/ai-memory.ts`, `server/ai-memory.ts`; the generic preferences route
refuses the prefix): the CONVERSATION (so it is there again next time; the
server sends the history IT saved, never the one the screen sends) and
MEMORIES — short things the person said. The model proposes memories in a
`REMEMBER: [...]` tail that is always stripped from what is shown
(`splitReplyAndMemories`); a duplicate is not kept twice, and a label the AI
came up with is never kept (`looksClinical` — what the person says about
themselves is theirs to keep). Being remembered when you ASK does not depend
on the model: "please remember that …" with no proposal from the model is kept
in the person's own words (`explicitMemoryRequest`; a question about its
memory is not a request) — on the preview the model twice volunteered nothing
for exactly that message. A failed answer saves nothing, and a forget always
wins: a reply already on its way when the person clears the conversation or
forgets everything is not saved afterwards (`clearedAt` / `clearedSince`). Every memory is
on screen (`MemoryPanel`): the person can add their own, forget one or
everything (two taps, Rule 8), and start a new conversation (two taps; the
memories stay). One switch (`memory` in AI access, on by default — it is the
AI's own record, nothing crosses from another kind of record) turns it off:
then nothing is saved and nothing recalled, and the screen says so. A memory
belongs to ITS assistant: the coach's never reaches the Notes assistant,
insights, growth or the Document AI. A memory that could not be loaded is an
error with a retry, never "nothing remembered" (Rule 7).
*Guards:* `tests/ai-memory.test.ts`, `tests/workspace-intel.test.ts`,
`tests/workspace-apps.dom.test.tsx`.
**WA6. How an entry felt.** Energy is the entry's own `energy` column (1–5;
`PATCH {energy: null}` takes it off). Stress and the named emotions ride in
its tags (`stress:<1-5>`, `emotion:<name>` from the fixed `EMOTIONS` list,
`shared/journal-feelings.ts`), like its photos (W9): written by the composer
that owns the entry, never shown among its labels. Trends are computed from
the entries on read (Rule 5): a day's figure is the average of that day's
entries, a day with no reading is a gap in the chart (never a zero), a
direction is stated only from `MIN_TREND_DAYS` days, and the range names the
entries it leaves out (Rule 4). A pattern is a description, not a diagnosis.
**WA7. Version history is kept by the server, one version per sitting.**
`PATCH /api/notes/:id`, `/api/journal/:id` and `/api/artifacts/:id` keep the
text a save REPLACES (`keepVersionBeforeWrite`, `server/content-versions.ts`;
the rule is `keepVersion`, `shared/content-versions.ts`): not on every
autosave — one per `VERSION_MIN_GAP_MS`, at most `VERSION_MAX_COUNT`, bounded
in size. Stored as a preferences row per record (`versions:<kind>:<id>`; the
generic preferences route refuses the prefix). Restoring
(`POST /api/workspace/versions/:kind/:id/restore`) takes two taps (Rule 8),
replaces the TEXT only, and keeps what it replaces first, so a restore can be
undone. Deleting the record deletes its versions. Keeping a version never
fails the save it rides on.
**WA8. One write to the stored row (Rule 6).** A favourite is the note's own
`pinned` flag (`PATCH /api/artifacts/:id {pinned}`). Filing a note from a list
sends `{category}` alone and the server applies it to the note's STORED tags
(`updateNote`); never PATCH a rebuilt tag array for a note that is not the one
open in the editor.
**WA9. Word hands content to the editor; it does not save it.** "Use
template", "Open in the editor" and an accepted AI revision pass the HTML to
the editor once (`setWordSeed` / `takeWordSeed`), and the EDITOR saves it as it
saves anything typed (a revision of a saved document waits for that document,
`forId`, and the server keeps the text it replaces). A template
(`shared/doc-templates.ts`) is structure only: every personal detail is a
`[Missing: …]` blank (W6), never an example value, and a contract template
says it is not legal advice.
**WA10. The address keeps where the editor was opened from.** `source=chat` /
`source=word` is read from the HASH. Navigate with `hashNavigate`, not the
router's `setLocation`, whenever the path carries a `?…`: the router moves the
query out of the hash, and the editor then forgot it had come from Chat or
Word (2026-11-25: a Word tab picked in the editor opened the workspace with
no tab and no document; after the first Save the X left for Artifacts).
**WA11. What was last open comes back; a draft on the device is offered.**
The last tab and record are per-device conveniences in the browser
(`rememberLastOpened`): Notes reopens the last note, Word the document last
open in the Editor, Journal only an entry dated TODAY (reopening an older day
would put today's words into it). Reopening writes nothing. While writing is
not on the server it is also kept in the browser (`useDraftRecovery`) and
dropped when the save lands; one found on opening is OFFERED (Restore /
two-tap Discard), never applied, and is dropped unasked when the server
already has that text.
**WA12. Dictation is the browser's.** `DictateButton` is shown only where the
browser can dictate (never a dead button, O4); what is spoken is typed into
the editor like any other text.
*Not built (2026-11-25):* Word's AI Writer has no memory (it is not a
conversation); a memory cannot be edited in place (forget it and add the
corrected one); semantic search (search is text matching); pictures and
tables inside the rich note editor (a note holding them still opens as
Markdown, W8); folders nested inside folders; the coach reading notes; a
separate "stress" tracker (stress is what the writer sets on an entry); real-
time co-editing; headers, footers and page breaks in Word.

## Auto Pay rules (routine payments record themselves; the books stay honest)

Every liability (bill, subscription, loan, card) has an Auto Pay setting. The
rules are in `shared/autopay.ts`, the operations in `server/autopay.ts`; money
still moves only through `payBillOccurrence` / `unpayBillOccurrence`. Read
them before touching the due-scan cron (`runLiabilityDueScan`,
`server/routes.ts`), `AutoPaySection` or `PaymentStatusControls`.
*Guards:* `tests/autopay-liabilities.test.ts` (car loan, mortgage, phone bill,
subscription over the real pay pipeline), `tests/autopay-controls.dom.test.tsx`,
`tests/chat-autopay.test.ts` (chat: `update_obligation` with `autopay` /
`paymentStatus`, loans included), `tests/autopay-scenarios.test.ts` (credit
card, weekly/quarterly/yearly, paused, month-end, reversals, extra principal,
paired payment bill, statement import).
*Live checks (deployed app, smoke account):* `npx tsx tests/live-autopay-check.ts`,
`npx tsx tests/live-autopay-scenarios-check.ts`.

**A1. Recorded on the due day, once.** `autopayDueOccurrence` is the only
answer to "what does Auto Pay record now": never before the due day, never for
a day before Auto Pay was switched on (`autoRecordSince`, stamped by the
storage layer whichever door flips the switch), never for an occurrence that
is paid, skipped or missed. The occurrence is claimed before the ledger row is
written, so a retry, a second run or a page load cannot add a payment. Only
the cron and the explicit `POST /api/autopay/run` (this user, same rule)
record; no screen does on its own (Rule 3). For a loan or card, "this cycle
is already paid" is `lastPaymentCoversCycle` (`shared/loan-facts.ts`): a late
or delayed payment belongs to the cycle it settled, and an extra-principal
payment is not the instalment. A loan whose "<loan> payment" bill is on Auto
Pay is recorded through the bill only; a one-time debt is recorded once.

**A2. Assumed is not confirmed.** A payment Auto Pay recorded carries
`verification: "assumed"` on its occurrence stamp, the one place that state
lives; a payment a person or a document recorded is confirmed. Show a payment's
status through `occurrencePaymentStatus` / `PaymentStatusBadge`; never print
"Paid" for an assumed one. Its expense carries `ASSUMED_EXPENSE_TAG` until it
is confirmed.

**A3. One occurrence, not the schedule.** Missed, delayed, partial, confirmed
and back-to-scheduled go through `setOccurrenceStatus`
(`POST …/occurrences/:date/status`, `POST /api/liability-payments/:id/status`).
It never writes the liability's amount, due day or Auto Pay flag. Marking a
recorded payment missed reverses it (expense, balance, account) and takes two
taps (Rule 8); the series moves on, and the missed payment is raised as an
alert derived from the stamp (Rule 5) until it is paid, moved or reopened.
Reversing a payment Auto Pay recorded (the Reverse button, deleting its
expense in Finance, chat's undo) marks it missed for the same reason: an open
occurrence would simply be recorded again by the next run
(`unpayBillOccurrence`; pass `reopen: true` only when the caller re-records
or sets its own state).

**A4. Principal is not spending.** A loan or card payment lowers the balance
by its principal (L5); only its interest and fees are logged as an expense
(`debtPaymentExpenseAmount`), tagged `payment-cost:<id>`. A recurring bill's
whole payment is the expense, tagged `payment:<id>`. Never log a loan's full
payment as an expense: the principal would count twice.

**A5. One payment, however it is confirmed.** A bank transaction that is an
assumed payment confirms that payment (`reconcileBankTransaction`; the
statement import asks it before creating an expense). It is re-priced to the
bank's amount in place and never becomes a second expense. A transaction id
matched once answers the same payment again and writes nothing.

**A6. Quiet unless something is wrong.** An upcoming Auto Pay bill is not in
Needs Attention and raises no due-soon alert (`isQuietAutoPayBill`) unless
the user turned "Remind me anyway" on. A payment marked missed is the
exception that shows. Turning Auto Pay off stops future recording only.

**A7. A bill is not a task, and a list names its next date.** No bill ever
becomes a task: the due scan creates none and moves the "Bill due: <name>"
tasks it used to generate to Trash (`isGeneratedBillReminderTask`,
`shared/bill-reminders.ts` — the scan's exact fingerprint, never a task a
person typed or edited). A recurring bill's elapsed due date is ASSUMED PAID
(owner, 2026-11-21 for Finance, 2026-11-22 everywhere): every list, the bell
and the month's still-to-pay total read the bill through `rollBillsForward` /
`nextBillDate` (`shared/bills-timeline.ts`), so nothing shows "115d overdue"
or counts five months of a subscription in one month's Expenses. It is a READ
rule: the stored date still moves only on pay / skip / missed. The dashboard
Money card has no Pay button; a row opens Bills & Payments (`BillsDuePopup`),
the Finance tab's panel.
Bills & Payments also lists each loan's or card's next payment and its
recorded payments (`debtPaymentRows`, `shared/debt-payments-timeline.ts`),
read through the Calendar's own `deriveScheduleFields` → `generateSchedule`,
so the panel and the grid name the same day; a loan instalment is never
"assumed" paid. The Executive Money card lists that timeline's Upcoming rows
(QA 2026-11-24: "Nothing due in the next 30 days" beside the auto loan's
payment on the Calendar). *Guard:* `tests/bills-timeline-debts.test.ts`.
The walk steps over an occurrence already paid, skipped or marked missed
(`settledDates` on the obligation, from the bill's own stamps), because the
stored date does not move when a LATER date is the one settled. A plain "Pay"
(no date named) on a bill whose stored date is stale settles the date the lists
show (`shownOccurrenceToPay`, in the pay route) — never an old month with the
row left in place. An edit form writes a due date only when the user changed
it. The Liabilities list (`nextBillDateForFields`), the bill page header, the
calendar (a recurring bill's past date is not "late") and the AI advice count
read the same next date. Generated bill tasks are retired on the first read of
the task list as well as by the scan (`retireGeneratedBillReminderTasks`).
The bell removes dismissed ids BEFORE collapsing a record's notices, follows
the shared dismissed list after mount, and opening a dated alert from it does
not dismiss it.
*Guards:* `tests/bills-next-date.test.ts`, `tests/dismiss-stays-dismissed.test.ts`,
`tests/executive-sections.test.tsx`, `tests/bills-and-alerts-consistency.test.ts`,
`tests/bell-dismiss-shared.dom.test.tsx`.
*Live check:* `npx tsx tests/live-dashboard-consistency-check.ts`.
*Known gaps (2026-11-22):* the bill page's schedule still lists unrecorded past
dates as overdue (it is where one is recorded). (Closed 2026-11-30: chat's
bill table, summaries and a plain "I paid X" read the next date —
`billDueForChat`, `shownOccurrenceToPay` in `pay_obligation`,
`tests/chat-bill-next-date.test.ts`.) (Closed 2026-11-30: "Clear document
alerts" on a person, pet or account page now dismisses into the server list
through `useRecordAlerts`, like an asset's — `ProfileAlertsSection.tsx`,
`tests/profile-alerts-section.dom.test.tsx`.)

## Record details rules (a characteristic is a typed, reportable value on any record)

Owner request 2026-11-21: "Condition = Good on my car" had nowhere to go but
free text. The detail layer lets the user define a characteristic once and
record it on any record. The rules are in `shared/record-details.ts`, the
operations in `server/record-details.ts`, the routes at `/api/details/*`
(`server/record-details-routes.ts`). The UI is `RecordDetailsPanel`
(`client/src/components/details/`) on the profile Info tab, the person Info
page, the liability Overview and the document Overview, plus the `/details`
page (report, catalog, flags).
*Guards:* `tests/record-details.test.ts`, `tests/record-details-routes.test.ts`,
`tests/chat-record-details.test.ts`, `tests/record-details-panel.dom.test.tsx`.

**D1. One definition per name, reused everywhere.** "Condition" on the car,
the house and the guitar is ONE definition (`findDefinitionByLabel`). Naming
an existing one reuses it and widens its scope to the new record's kind;
naming it with a different type is a 409, never a second "Condition".
**D2. Values are typed and validated, never a text fallback.** Every write goes
through `normalizeDetailValue` ("good" → "Good" on a condition scale; a
rating is a whole number on its scale; min/max are enforced). A value the
type can't hold is a 400 with the reason. The chat infers a new
characteristic's type from the library and the value (`inferDetailDefinition`),
never defaulting to text for something that is plainly a condition, number,
date or yes/no.
**D3. Storage is preferences rows, written under a lock.** `detail_definitions`
holds the catalog, `details:<entityType>:<entityId>` one record's values
(no table, no migration — the valuation precedent). Every read-modify-write
runs inside `withLock` and re-reads the row inside it (Rule 6). The generic
`PUT /api/preferences/:key` refuses these keys. Writes journal under the
`details` cache domain.
**D4. Flags are derived from the current value (Rule 5).** Rules
(`evaluateDetailRules`) and report filters share ONE comparison
(`matchesDetail`), so "flagged Fair or worse" and "show me Fair or worse" can't
disagree. No stored resolved state. `required` flags a record the
characteristic applies to that lacks it.
**D5. One source per value with profile fields.** Chat's `update_profile`
writes a field named like a DEFINED characteristic to that characteristic
(`divertDefinedDetails`) — unless the record already carries that key as a
field (moving one of two copies would leave them disagreeing), or the value
doesn't fit (then nothing is lost: it stays a field). With no characteristics
defined, `update_profile` is unchanged.
**D6. The panel never takes down its page.** An unexpected or failed response
is the panel's error state with a retry (Rule 7); removing a value takes two
taps (Rule 8); opening it writes nothing (Rule 3). Suggestions come from the
fixed `DETAIL_TEMPLATES` library for the record's kind, never random.
**D7. No separate Details box on record pages.** Owner, 2026-11-21: "delete
this, make this simple". New facts go through each page's own Add field.
Values already saved as characteristics show as plain cards
(`DetailValueCells`): tap to change, X (two taps) to remove. The catalog and
reports stay on `/details`. Never put the Details panel back on a record page.
**D8. Everything on the Info page can be changed and removed.** Age has no
field of its own: editing it moves the birth year (`birthdayForAge`,
`client/src/lib/profile-fields.ts`) and removing it removes the birthday;
Birthday has an X like every other field.
Asset and liability profiles have the same Add field (`AddFieldPanel`,
`client/src/components/AddFieldPanel.tsx`): on an asset what is added shows
in the Overview, where every field can be changed or removed (two taps); on a
liability the free-form fields are listed under it. Money, rate, date, switch
and schedule fields are never listed there as text (L2/L3).
*Guards:* `tests/info-tab-editable.dom.test.tsx`, `tests/add-field-panel.dom.test.tsx`,
`tests/overview-render.dom.test.tsx`.

## Asset profile layout (the owner's design; a drawing of stores other screens read)

Owner, 2026-11-23, final round, with three pictures and their order: the
Value card, then the AI summary, then a plain details list — "we're gonna
simplify this completely. Everything else, delete [from] the overview tab."
(Earlier the same day: "everything's just too big … just say Honda CRV and
the value", "any attached photo should be barely anything".) An owned thing's
page (`usesAssetLayout`, `client/src/pages/profile-detail.tsx`; an account
keeps `AccountOverview`) is built from
`client/src/components/asset/AssetOverviewLayout.tsx`. Read this before
touching it.
*Guard:* `tests/asset-overview-layout.dom.test.tsx`.
*Live check (deployed app, smoke account, real browser):* `npx tsx tests/live-asset-overview-check.ts`.

**P0. A slim header, then three things.** `DetailHero layout="slim"`: back ·
a 28px picture (still the photo picker) · the name · the current value
(`AssetHeroValue`) · the ⋯ menu (Edit, Ownership, Documents, Clear / Restore
alerts, Delete). The Overview is these three things and nothing else, shown
**Asset details first, then the AI summary, then Value & Depreciation**
(owner, 2026-11-23: "Asset details should be the first thing you see … then
summary then evaluation"):
1. **Value & Depreciation** (`ValueCard`) — says HOW MUCH it has depreciated:
   one bar that is the purchase price, filled by what has been lost, with the
   amount and percent (with no purchase price it asks for one). Under it:
   when it was last valued (and "couldn't update — showing the estimate from
   …" when a run failed); the **value graph** — the purchase, every stored
   valuation and today on a real time axis, with 1M / 3M / 1Y / All and the
   range's first and last points named (the owner called the undated,
   unlabelled sparkline "a random graph"; a range with under two points says
   so instead of drawing one); the latest change between two different
   values; and a one-year projection only when there is enough to say so
   (`projectDepreciation`, `shared/asset-depreciation.ts`: a dated purchase,
   six months owned, a value that fell, a plausible rate; never below the
   salvage value). No confidence figure here. Then the money lines: Purchase
   price, Current value, Total invested and **Salvage value**, plus Refresh
   and the estimate's details and tracking switch under the disclosure.
   **The salvage value is the lifecycle engine's** (owner, 2026-11-24): see
   "Asset lifecycle rules" below. A figure the user types (page or chat:
   `stampSalvageProvenance`, `shared/asset-salvage.ts`) is theirs and never
   replaced; removing it hands it back. Under the money lines sits the
   lifecycle section (`LifecycleSection`); the graph's "All" range adds the
   projection (dashed), the salvage line and the best time to sell.
2. **AI Asset Summary** (`AISummaryCard compact`) — a title and the text. The
   text is three short sentences: what it is worth, how much it has
   depreciated, and WHEN it would make sense to sell or replace it, with the
   reason (`withAssetSummaryShape`, `shared/asset-summary-prompt.ts`). No
   figure tiles, no to-do list, no Look up value; no card when there is no
   summary.
3. **Asset details** — ONE list (`Line`): label left, value right, a pencil.
   Name, Category, every characteristic, Purchase date, Location, each date,
   Ownership, Notes, then "+ Add characteristic". (Purchase price is the
   Value card's.)
Do not put Quick Info, linked sections, a separate Characteristics card,
recent activity or a boxed form back on the Overview: those are the other
tabs' (Financials, Contained, History). The page keeps only what would
otherwise be unreachable: saved characteristic cells (`DetailValueCells`, D7)
and, when the asset has no Trackers tab, its trackers card (`tailSlot`). The
document count is on the Documents tab; the parent trail and tags are a small
line under the tabs (`asset-trail`).

**P1. The layout owns no data.** Lines and dates are the composed
`OverviewSpec` (through `DynamicOverview`'s `renderBody`, which keeps the
loading state and the fallback). A line writes ONE field with the page's
PATCH — the same field the chat's `update_profile` writes. Add a line by
reading a store that exists, never by storing a copy; never invent a figure.
**P2. One current value, kept current without being asked.** The header and
the Value card both show `useValuePosition`: `currentAssetValue` (Rule 1) —
the estimate while Portol tracks the value, the user's own number once
tracking is off — against the purchase price. Saved figures paint at once;
then (owner, 2026-11-23: "automatically refresh whenever I open …"):
- **Opening a profile** asks for a current estimate when the stored one is
  stale OR the asset is tracked and has not been checked in the last DAY
  (`refreshOnOpen`, `SWEEP_RECHECK_MS`, `client/src/hooks/useAssetValuation.ts`).
  A day, not minutes (owner, 2026-11-23: "everything is just taking way too
  long"): one estimate is ~40 s of live web research. Refresh runs one now.
- **Opening the Assets tab** re-values every tracked asset
  (`useAssetsValuationSweep`: bounded concurrency, one run shared by every
  mount, each result patches its own card and the totals as it lands), then
  re-writes the AI summary of each asset whose estimate CHANGED
  (`refreshSummaries`, two at a time) so it is ready before its profile opens.
- Both share one in-flight map, one per-asset attempt throttle and the same
  one-day window, so the tab followed by a profile asks once. A manual
  asset is never re-estimated; a failed run keeps the last estimate (Rule 7).
- **History holds real moves** (`appendValuationHistory`): a run that reached
  the same estimate as the last entry adds no point. Two runs of the same
  research land a little apart, so a move under 2% with unchanged inputs is
  noise (`isValuationNoise`, `server/valuation/service.ts`): the stored figures
  are kept, and nothing is mirrored, charted or re-summarised.
- **The asset summary is the small request** (`slimAssetSummaryData`,
  `ASSET_SUMMARY_FAST_MODEL`, `shared/asset-summary-prompt.ts`): a fast model,
  the text only, the recent part of the record. While one is being rewritten
  the card says "Updating summary…" over the text it still shows.
Never add a second refresh path, a per-screen timer or an unconditional
summary regeneration: extend these.
*Guards:* `tests/asset-value-refresh.test.ts`, `tests/use-asset-valuation.dom.test.tsx`.
**P3. Alerts are the rule engine's.** The menu's "Clear alerts" is
`useRecordAlerts`: `rulesFromAll` over the UNFLATTENED profile row and its
documents, filtered by `isAlertDateRule`, identified by `dateAlertId` (the
bell's id), cleared and restored through `useDismissedAlerts` (Rule 8). Never
the browser snooze.
**P4. A line is edited where it stands.** The pencil turns the value into an
input; the check writes it (money as a number; `name` and `notes` are the
record's own); the remove button takes two taps (Rule 8); typing and opening
write nothing (Rule 3). Category is the composition's label (read-only) and
Ownership opens the Contained tab. A date stored as something other than a
calendar day ("2024") is edited as text, so it cannot be lost.
**P5. No quick-add row.** The + Task / + Expense / + Note / More row under
the tabs is gone (owner, 2026-11-23: "you can delete that"). A task, an
expense or a note about an asset is added from chat or from the Tasks,
Financials and Notes screens; "Add a date" is in the ⋯ menu
(`AssetAddDateDialog`), beside Edit, Ownership, Documents, the alert actions
and Delete (which only opens the page's confirmation).
**P6. One finance tab.** Where a tab set has both, Money is merged into
**Financials** (rollup, breakdown, linked liabilities, the loan, bills and
expenses); a saved `/money` link opens Financials. Subscriptions and the other
sets that never had Financials keep Money.

## Asset lifecycle rules (the AI chooses assumptions; arithmetic decides)

Owner, 2026-11-24: "an AI-powered Asset Lifecycle Intelligence Engine … The
AI should gather relevant evidence and determine appropriate valuation
assumptions. A deterministic calculation engine should perform the financial
calculations." Read these before touching `shared/asset-lifecycle.ts`,
`server/valuation/lifecycle-ai.ts`, `server/asset-lifecycle-service.ts` or
`client/src/components/asset/AssetLifecycle.tsx`.
*Guards:* `tests/asset-lifecycle-engine.test.ts`, `tests/asset-lifecycle-service.test.ts`,
`tests/asset-lifecycle-integrations.test.ts`, `tests/asset-lifecycle.dom.test.tsx`,
`tests/asset-salvage-ai.test.ts`.
*Live check (deployed app, smoke account):* `npx tsx tests/live-asset-lifecycle-check.ts`.

**LC1. The AI only chooses assumptions.** One model call per asset during the
value-tracking run (`estimateLifecycleAssumptions`, beside the market
research, so no extra wait): value model (depreciating / appreciating /
stable), useful life, yearly rate, salvage value (NEGATIVE = a net disposal
cost), disposal route, replacement cost, confidence, plain-language
assumptions. Its answer passes `sanitizeLifecycleAssumptions` — an
out-of-bounds figure is DROPPED, never clamped into a plausible number — and is
stored as `fields.lifecycleAssumptions` (a valuation OUTPUT,
`PRIOR_VALUATION_KEYS`; never an input). It is re-asked when the valuation
input fingerprint changes, after `LIFECYCLE_MAX_AGE_MS`, or when missing; an
asset whose value is already current gets it on open (`salvageDue` → an
unforced refresh → one quick call). No model or no valid answer: the
category's `typicalAssumptions`, labelled "Typical" and low confidence, never
presented as analysed. An unrecognised item on typical figures is never told
to sell or replace (capped at Monitor).
**LC2. Every figure is the engine's, computed on read.** `computeAssetLifecycle`
is pure: projection, accumulated and next-12-month depreciation, remaining
useful life, selling window (60–85 % of life), replacement cost (the AI's, else
the purchase price inflated 3 %/yr, labelled), recommended replacement date,
repair-versus-replace, ONE recommendation (Keep / Monitor / Consider Selling /
Replace / Dispose-Recycle) with its money reasons, confidence (the weaker of
the value's and the assumptions'), sources and timestamps. Nothing derived is
stored (Rule 5). Every screen reads `GET /api/assets/lifecycle`
(`computeLifecycles`; cache-bus: profiles, assets, expenses, documents) — the
asset page, the Assets tab pill, Needs Attention, the Calendar and Finance can
never disagree (Rule 1). Never add a second projection beside it: the
purchase-price `projectDepreciation` line shows only while no lifecycle has
loaded.
**LC2a. The Optimal Disposal Point is an economic decision model, never the
salvage value** (`shared/disposal-model.ts`; owner, 2026-11-26: "it's giving
me the same value as the salvage value … rebuild the optimal disposal
calculation as an independent, intelligent AI-powered economic decision
model"). The AI, in the lifecycle call, studies THIS asset and chooses its
inputs (`DISPOSAL_FACTOR_KEYS`): a resale CURVE — the market value it expects
at future intervals, from the value it was given or its own
`currentValueEstimate`, stored as ratios (`resaleRetention`) so a new
valuation re-prices the plan without a new call; anticipated repairs; upkeep
and its growth; a major failure's cost and rising chance; carrying and
selling costs; a newer model's running saving; market demand; and an
explanation in words (`sanitizeDisposalReasoning` drops any sentence with its
own dollar figure or year — the figures are the model's). `decideDisposal`
decides, month by month: keeping it a year costs the drop in its resale value
(net of selling costs) plus every running cost; the alternative is a
replacement's equivalent annual cost priced the same way (the AI's price, the
purchase price inflated, else estimated back from today's value); the point is
the first month keeping costs more than replacing (with none in view, the
month its average yearly cost is lowest), bounded by its ECONOMIC end (a year
of owning it would cost more than it still sells for above scrap) and never a
month whose value is at or near the salvage value (`salvageGuard`). That one
market-value path (the AI's curve, else the category's) is also the
lifecycle's projection, so the graph, the 12-month figure and the point agree.
The answer carries the disposal value, date, decision (sell now / keep),
economic life left, projected depreciation, the intervals compared
(`schedule`), every factor with its source, a range (the model read
pessimistically and optimistically, wider when less is known), a confidence
score from what is on file (`disposalConfidence`) and what is missing; when
confidence is low it is an ESTIMATE and the range leads. With no current value,
today's is estimated from the purchase price along the category's pace. It is
computed on read from the records (repairs, usage, condition and valuations
feed it; a change to any re-asks the AI through the input fingerprint). It
changes no Keep/Sell recommendation and raises nothing. The Value card shows
it as a money line BETWEEN Current value and Salvage value
(`OptimalDisposalRow`) on every asset — "None" when it gains or holds value,
what is missing, "Couldn't load" with a retry — and the graph marks it.
A new input is a new key there, a factor line, and a test.
*Guards:* `tests/asset-lifecycle-engine.test.ts`, `tests/asset-lifecycle-service.test.ts`,
`tests/asset-lifecycle.dom.test.tsx`.
**LC3. Nested assets count once.** A parent's lifecycle uses its OWN value;
its descendants are summed separately (`nested`, "not included above"). An
expense linked to a parent and a child belongs to the deepest
(`attributeAssetExpenses`; a tie splits it). Repair-versus-replace reads only
repair/maintenance spending, never loan payments (`payment:` /
`payment-cost:` tags, A4).
**LC4. Significant recommendations surface once, and nothing acts on its own.**
Consider Selling, Replace and Dispose/Recycle join Needs Attention
(`lifecycleAttentionItems`, after the expirations) as a row that OPENS the
asset — no task, no notification, no stored flag. Dismissing stores
`lifecycleAlertId(asset, action)` in the server's dismissed list (Rule 8;
listed and restorable in `DismissedAlertsList`); a different recommendation
later is a new row. The Calendar shows "Replace:" / "Sell by:" / "Best time to
sell opens:" one-off dates (`seriesFromLifecycles`) that are READ-ONLY
(`capabilitiesFor`: only Edit, which opens the asset). Portol never sells,
disposes of or deletes an asset.
*Not built (2026-11-24):* tracker readings (a mileage tracker) as usage input;
a live web price for the replacement cost (the AI's is model knowledge, and
says so); the Executive Timeline card does not list lifecycle dates (the
Calendar does).

## Recurring occurrence rules (one date at a time; the series keeps its schedule)

Owner request 2026-11-21 ("Mow the Lawn": skip December 15, January 15 stays).
Read them before touching `CalendarItemDetail` / `detail/EditSeriesScreen`
(`client/src/components/calendar/`), `shared/calendar-capabilities.ts`, the
task recurrence engine (`shared/recurrence.ts`) or the occurrence routes.
*Guards:* `tests/recurring-occurrence-actions.test.ts` (rule, adapters, real
routes), `tests/calendar-detail-redesign.dom.test.tsx` (the screens).
*Live check (deployed app, smoke account):* `npx tsx tests/live-recurring-occurrence-check.ts`.
The calendar grid opens the same screen (`GridDetailHost`); its old dialog is
only the fallback for an item the occurrence stream does not carry.

**O1. Skipping never deletes.** A skip is a mark on that one date (event:
`rd:skip:`; task: `rskip:`); the series steps over it and every later date
stays. Only "End series" / "Delete" (two taps, Rule 8) stop a series.
**O2. A moved occurrence does not re-anchor the series.** A task moved for
one date carries `rfrom:<scheduled date>`; the next occurrence steps from the
SCHEDULED date (`scheduledDateOf`). Never move one occurrence by PATCHing a
recurring task's `dueDate`.
**O3. Occurrence state is written on the stored row** (Rule 6):
`POST /api/tasks/:id/occurrence`, `POST /api/tasks/:id/schedule`,
`POST /api/events/:id/occurrence`, `POST /api/events/:id/series-settings`.
Never PATCH a rebuilt `tags` array from the client.
**O4. An action that does not apply is not on the screen.** What one date
offers is `occurrenceMenuFor` (a birthday: nothing; a task: only its open
occurrence can be completed). Never render a disabled button whose reason is
a tooltip. Each action says how far it reaches (`hint`).
On one date of a series, the More menu leads with "Change only <date>" (that
date's own actions) and the other row reads "Edit series … for every date";
the series editor says it changes every date, labels its date "Series starts"
and links back to the one date (`onEditOnly`). (QA, 2026-11-24: December 8
was tapped and Edit opened a form dated December 1, with nothing for the 8th.)
**O5. History is derived** (`shared/occurrence-history.ts`) from the marks
and rows the series already has (Rule 5). No stored outcome table.
**O7. The Tasks page is the owner's board; a repeating task's tick is one
date** (owner, 2026-12-01, a picture: "This is what I want the tasks module to
look like … everything is connected"; earlier the same day: "I literally
pressed it and it's still there" — one tap completed Dec 1, next week's row
took its place unticked, and two more taps completed Dec 8 and Dec 15). The
page is ONE board (`TaskBoard`, `client/src/components/tasks/TaskBoard.tsx`),
drawn to the owner's 2026-12-02 phone design: the "Add or find a task…" box
(`QuickAddTask`: typing FILTERS the board as you go, `findInBoard`; Enter or
+ adds; + on an empty box opens New Task), four count tiles — Today / Due
Soon / Recurring / Asset Tasks (`BOARD_TILES`; tapping the open tile again
shows every open task) — the "N of M done today" card with its ring, one row
of filters All / One-Time / Recurring / Asset / Completed (`BOARD_FILTERS`;
Completed is every done task, newest first), the category row (a Category
menu, a chip per category present, a sort menu: due / name / priority,
`sortBoardItems`), and one card per task — check, icon, title, "Kind •
detail", the dated pill ("Due in 2 days • 7 PM"), delete, chevron. A
category is DERIVED, never stored (`taskCategory`): the task's own
`category:<name>` tag, else what it is tied to (vehicle → Vehicle, a home →
Household, a bill → Bills), else a household chore by its words, else
Personal. Delete is on every card (two taps, Rule 8) and goes through ONE
helper (`deleteTaskEverywhere`, `client/src/lib/delete-task.ts`, also the
editor's): a repeating task is deleted WHOLE — every row of the routine, done
and next (`DELETE /api/tasks/:id?series=1`, `routineSeriesIds`) — with Undo
restoring the ids the server names. Habits are NOT on the Tasks page (owner,
same day: "tasks are not habits"); they live on Habits. What each row says
and where it belongs is `shared/task-board.ts` (`buildBoard`, `filterByKind`):
**Every task figure is ONE calculation, the task day** (owner, 2026-12-02:
"Stop patching individual screens … a single authoritative task calculation
service"; the card read "4 Left · 0 Overdue · 2 Done" beside the page's "2 of
2 done today"). `shared/task-day.ts` (`classifyTask`, `summarizeTaskDay`):
**Left today** = open, due today; **Done today** = occurrences completed today
(the stamp read in the person's zone); **Overdue** = open, due before today;
**Upcoming** = open, due after today, listed apart; undated is its own bucket;
progress = done today ÷ (done today + left today). Every screen reads ONE
scoped list through `useTaskDay` (`client/src/hooks/useTaskDay.ts`) — the
Executive card ("Left today / Overdue / Done", its rows: overdue and today,
then an "Upcoming" heading) and headline tile, the header chip ("Due Today ·
N late"), the Tasks page and the chat home — and the server reads the same
module (insights, the dashboard snapshot, Needs Attention, the chat's context
line `taskDayLine`, `query_tasks` / `get_summary` `today`, `bulk_complete_tasks`).
A screen picks which list to draw; it never buckets a task (AG6). The board's
Today is Overdue / Due today / No date / Done today under their own headings;
its Today tile is Left today; Due Soon is the next `DUE_SOON_DAYS` of upcoming.
A ticked row STAYS, struck through and "Completed", for the visit (`keep`): a
tick never makes a row vanish under the finger. **Each occurrence of a repeating
task is its own row with its own state**: today's done date reads Completed and
names the next date ("next Thu, Dec 10"); the next date is its own open row in
Upcoming / Due Soon with its own tick, never on Today before its day and never
folded into the done row (2026-12-01: "Pet my dog" — tomorrow's row stood
unticked on Today beside today's). **A repeating task always comes back**
(owner, 2026-12-02: "make sure the reoccurring tasks get reset and open up when
it needs to open up"): a routine with every row done and nothing open — its
completion never made the next date — reopens on its next date
(`routinesToReopen`, `reopenFinishedRoutines`, both storages, beside
`repairRecurringTasks` on the tasks read and in the daily rollover), unless it
is paused, its series has ended, or the person deleted its open row. The Tasks
page's today turns over at midnight with the page open (`useCurrentDay`,
`client/src/hooks/useCurrentDay.ts`): the list is read again and yesterday's
ticks stop holding today's rows back. A repeating task's tick counts
for its scheduled date and says the next (`routineCompletionMessage`,
`shared/routine-completion.ts`); the storage layer refuses to complete an
occurrence a completion created moments ago before its date has come
(`checkRoutineCompletion`, 409 `ROUTINE_JUST_COMPLETED`, both storages), so
the board, chat and MCP all hold it. Ticking a bill's reminder offers the bill
and records no payment (A1). The chevron opens the editor: Repeats (a new
task's `recur:` tag; an existing one's rule through `/schedule`, O3), Skip one
date (O1), Open what it is tied to, Delete (asks first, Undo). Chat's
`complete_task` answers a routine with `routine` (completedFor, nextDate,
message) and the model confirms with that message.
**There is ONE Tasks screen** (owner, 2026-12-01: "Why is there two different
versions here? There should only be one version"): the Tasks page
(`pages/tasks.tsx`). The dashboard's Tasks popup is gone; every Tasks tile,
card row, "View all tasks" and the calendar's task link open the page through
`openTasksPage` (`client/src/lib/open-tasks.ts`), landing on one task with
`?highlight=task:<id>` (the board opens on All for it). The page carries the
"I want to…" quick add (`QuickAddTask`). Never add a second task list or
editor beside it.
*Guards:* `tests/task-day-agreement.dom.test.tsx` (the card, the chip, the page
and the chat over one scope: the drawn numbers agree through complete / reopen /
add / delete / reschedule), `tests/architecture-guards.test.ts` (AG6),
`tests/task-board.test.ts`, `tests/tasks-board.dom.test.tsx`,
`tests/delete-repeating-task-whole.test.ts`, `tests/recurring-task-reopen.test.ts`,
`tests/use-current-day.dom.test.tsx`, `tests/routine-completion.test.ts`, `tests/chat-routine-completion.test.ts`,
`tests/one-tasks-screen.test.ts`.
**O6. Edit happens where the schedule lives** (`editsInPlace`): an event and
a task are edited in the sheet; a bill, a profile's birthday and a document
date open their source. The edit form has a Save button (owner's design); it
writes nothing on open (Rule 3) and sends only what changed.

## Wellness tab rules (a customizable dashboard over a time range; the same system as Executive)

Owner, 2026-11-23: "Executive manages your life; Wellness helps you understand
your health … the same underlying customization system used by your Executive
tab, rather than building two different widget systems." Read these before
touching `client/src/pages/wellness.tsx`, `client/src/components/wellness/*`,
`shared/dashboard-engine.ts`, `shared/wellness-period.ts`, `shared/wellness-cards.ts`,
`shared/wellness-widgets.ts`, `shared/wellness-dashboards.ts` or
`server/wellness-widget-builder.ts`.
*Guards:* `tests/dashboard-engine.test.ts`, `tests/wellness-period.test.ts`,
`tests/wellness-cards.test.ts`, `tests/wellness-widgets.test.ts`,
`tests/wellness-dashboards.test.ts`, `tests/wellness-widget-builder.test.ts`,
`tests/wellness-dashboard.dom.test.tsx`, `tests/wellness-customize-dialog.dom.test.tsx`.
*Live check (deployed app, smoke account, phone touch browser):* `npx tsx tests/live-wellness-dashboard-check.ts`.

**H1. One dashboard engine.** Ordering, sizes, the lonely-half-card rule,
several dashboards and "a card built on one dashboard starts hidden on the
rest; removing it removes it everywhere" live in `shared/dashboard-engine.ts`.
Executive (`shared/exec-card-prefs`, `shared/exec-dashboards`) and Wellness
(`shared/wellness-dashboards`) are instances of it. Change such a rule in the
engine, never in one tab. A third customizable tab is a third instance.
**H2. One row, on the account.** The Wellness layout — dashboards, hidden /
order / sizes, the user's widgets, the display options — is the preference
`wellness_card_prefs` (`serializeWellnessBoards`). No tables, no browser
storage. A widget stores a DESCRIPTION, never a health value.
**H3. A period is computed once.** Every tile, trend row, widget and insight
reads a series through `summarize` (`shared/wellness-period.ts`): an additive
measure (water, steps, sessions, dollars) is a day's total, a reading (weight,
blood pressure, sleep) the day's last. Never average or count in a component.
A move is judged against the metric's healthy range (`moveIsGood`); weight is
never judged. A trend row compares readings of ONE tracker and opens that
tracker (`trendRows` splits a merged series by source, naming each when there
are several). Miles driven are travel, not exercise: a drive / car commute /
car mileage tracker (`isVehicleTravelTracker`, `shared/wellness-canon.ts`) is
never a workout, an activity tracker or the Distance measurement. (QA
2026-11-24: a 140-mile drive in the workout distance; "Distance 140 → 1.5 mi"
opening the Running tracker.)
**H4. A range is a filter (Rule 4).** A range with no reading names the last
one ("Last: Oct 21"), never "no data"; a latest-reading tile (weight, blood
pressure) still shows that reading, dated. Something never recorded is "not
tracked", never a zero. The on-screen range tabs change the VIEW and are not
saved; the stored default is a display option set in Customize. The picked
range rides in the URL (`#/wellness?range=7d`, `client/src/lib/wellness-range-url.ts`)
so a reload keeps it — never browser storage, never the account.
**H5. Nothing hidden reads as missing.** A card the layout switches off is
named under the grid and opens in place; a card with nothing ever recorded
folds into a named quiet row (only once the data has loaded, and the row says
when a profile filter may be why); a dashboard with every section off says
nothing was deleted.
**H6. Customize is a draft.** `WellnessCustomizeDialog` opens from the tab's
Customize button, writes nothing on open (Rule 3), Save Changes writes the one
row, Cancel drops it. Removing a card or a dashboard takes two taps (Rule 8)
and never the last dashboard. Reset keeps the cards the user built. The
dashboard chips on the tab only SWITCH the active dashboard (and say so).
**H7. Three ways to make a card, one shape.** A Widget Idea, the manual
builder (`WellnessWidgetForm`) and the AI Builder all produce a
`WellnessWidget` that passes `sanitizeWellnessWidget`: METRIC (a source, a
calculation, a display), COMPARE (days split by one source, the other
averaged on each side) or SCORE (weighted parts against targets, a part with
no data left out — never scored zero). There is no free-form formula. Add a
new kind of widget by adding a source or a calculation in
`shared/wellness-widgets.ts`.
**H8. The AI only chooses, from what the person actually tracks.**
`GET /api/wellness-widgets/suggest` writes nothing. The model is given an
OUTLINE of the user's trackers (`outlineTrackers`: name, number fields with
units, entry count, whether it is a workout) and which measurements have
readings — never a reading, a note or a date. Its answer is a LIST of cards
(one description may ask for several, at most `MAX_BUILD_WIDGETS`); each passes
`sanitizeWellnessWidget` and is then GROUNDED (`groundWellnessWidget`): the
tracker's real name and field are written back, and a card over a tracker the
person does not have is refused — on the server against the account, and again
in the dialog against the subject's own trackers (H10). With no model, or no
valid answer, the fixed rules answer (`inferWellnessWidgetsFromText`). The
dialog shows each proposal with a live preview and Add / Discard, plus "Add
all" and "Make a new dashboard" (`addWellnessDashboardWithWidgets`) — W5: it
proposes, the user applies. Never let the model emit a query, a formula or
markup. The box ("Create a widget in your own words") is the FIRST panel of
Customize and always open — never behind a toggle (owner, 2026-11-23, who did
not find it under Build Your Own).
**H8a. Offers come from the records.** "From your trackers"
(`suggestWellnessWidgets`) lists a card only for a tracker or measurement that
has entries, so every offer shows real figures the moment it is added; an
amount is totalled, a level (severity, rating, rate) averaged. Nothing is
offered for an empty account.
**H9. A comparison is a pattern, not a diagnosis.** Every COMPARE card shows
`COMPARE_CAVEAT` and how it was worked out; under `MIN_COMPARE_DAYS` paired
days it says so instead of stating a pattern. Insights name an out-of-range
reading with its number and never advise treatment.
**H10. One subject.** The tab reads exactly one person (`resolveWellnessSubject`,
`belongsToSubject`); journal, expenses and goals a card reads are filtered to
that person too. Health data never blends two people.
**H11. A failed list is an error with a retry (Rule 7)** — the tracker list
for the whole tab, journal / expenses / goals for the cards that read them.
`buildWellnessWidgetView` returns null while a list it needs is not loaded.
*Not built (2026-11-23):* drag-to-reorder on the tab itself (it is in
Customize); per-widget colors; widgets over documents or the calendar; a
custom score replacing the header's Wellness chip.

## Nutrition rules (a food's numbers are its source's, scaled by what was eaten)

Owner, 2026-11-24, with a test sheet: "Chobani Zero Sugar Vanilla Greek
Yogurt, 90 kcal, protein 12 g, carbs 7 g … it's good but it's not great."
(225 g of a 150 g cup: the calories had been scaled and the protein had not.)
The chat model NAMES the food and how much; the figures are the server's.
Read these before touching `shared/nutrition-enrichment.ts`,
`shared/nutrition-label.ts`, `shared/nutrition-db.ts`,
`server/nutrition-enrichment.ts`, `server/nutrition-edits.ts` or the
NUTRITION block of the chat prompt (`server/ai-engine.ts`).
*Guards:* `tests/nutrition-accuracy.test.ts` (the owner's sheet, through the
real in-turn pass, each starting from a deliberately wrong estimate),
`tests/nutrition-corrections.test.ts`, `tests/nutrition-enrichment*.test.ts`,
`tests/nutrition-sources.test.ts` (recorded database responses),
`tests/nutrition-scan.test.ts`, `tests/nutrition-scan-dialog.dom.test.tsx`.
*Live check (deployed app, smoke account, real chat):* `npx tsx tests/live-nutrition-accuracy-check.ts`.

**N1. Source order.** A label the user read out or photographed → the named
brand's own label (`NUTRITION_DB`) → a barcode match → the food databases
(USDA FoodData Central, Open Food Facts: `server/nutrition-sources.ts`) → a
standard reference row → a labelled estimate, last. A full label from the
user (`isFullLabel`: calories and two more values) or a scanned one is the
entry's WHOLE source: no lookup runs beside it. A label belongs to the food
it follows (`labelFor`), not to every food in the message. An averaged
internal row ("cereal") is only what is left when no database knows the food.
**N1a. A model may choose a record; it never supplies a figure.** For a food
the internal table does not have, the databases are searched and a model
picks WHICH record the user's words mean (`modelChoose`: same food, same
form, same variety, same brand — or none) and may read a loose amount ("a
bowl") as grams, which is then marked assumed. Every number is the record's
and every multiplication is the server's (`componentFromSource`,
`resolveAmount`). A branded record's PRINTED per-serving values are used
whenever the amount is a number of label servings; per-100 g figures are
back-calculated and carry the label's rounding twice. A restaurant order
only accepts records carrying the restaurant's name (`restaurantIn`); a
build-your-own order is its ingredients (`restaurantBuildPhrases`: "no X"
leaves X out, "double" is two). With no record, the estimate says what ONE
serving holds and the server scales it by a stated weight
(`amountFromStatedWeight`); only then does an estimate replace the figures
already on the entry. The chat turn itself does only the table lookup
(microseconds); the databases are asked AFTER the reply is on screen (the
client posts the candidate back), because asking inside the turn took a food
log from 3.6 s to 5.6 s and a three-food sentence from 6.9 s to 14.3 s
(measured 2026-11-25; `NUTRITION_INTURN_LOOKUP=1` turns it on). Never put a
network lookup back in the turn without measuring it. Needs `FDC_API_KEY` in the deployment
(`GET /api/nutrition/sources` says whether it is set); without it USDA's
shared demo key allows 10 requests an hour and generic foods fall to estimates.
**N1c. The chat model is never asked for reference facts.** (Owner,
2026-11-30: "Remove the unnecessary model-generated reference facts if
they're causing both accuracy and performance problems.") For five days the
model passed per-100 g facts (`basis`) with each log: on production they were
right 9 times in 22 (cooked pasta 220 kcal/100 g for 158) and each food log
took 1.5–3 s longer. The model NAMES the food, brand, amount and preparation;
figures come from a label, the table, a database record, or a labelled
estimate. Do not add a tool parameter that carries the model's figures for
the server to multiply. A database record is checked against the figure
already on the entry: under half or over double it is the wrong record and is
dropped (`plausibleAgainst`). USDA's reference search is POSTed (a query
string holding "Survey (FNDDS)" was refused 5 times in 12) and an HTML error
page is retried; with no chooser model a record must cover every food word
the user said (`coversEveryWord`), "no skin" is the meat-only record, and
ounces of a solid are a weight.
**N1b. A scanned label is read, shown, then logged.** `Scan label` in the
chat box (`NutritionScanDialog`) or a picture sent in chat with words that ask
for it to be logged (`asksToLogPicturedFood`) is read by a vision model into
`ScannedLabel` (`shared/nutrition-scan.ts`; `sanitizeScannedLabel`: only
canonical nutrients and plain numbers — "<1 g" is dropped, never 0), together
with serving size, servings per container and % Daily Values as printed. How
much was eaten is read against the label's own serving (`consumedFromScan`:
servings, grams, the label's household unit, a share of the package); with no
amount it is one serving, marked assumed. Reading writes nothing; only
`POST /api/nutrition/log-scan` writes, through the same door as a chat log
(`__scan`). A barcode (typed, or its digits read from a picture and checked
with `isValidGtin`) is looked up in Open Food Facts, then USDA Branded.
**N2. The server does the arithmetic.** How much was eaten is read from the
user's words (`normalizeQuantity`: "one and a half", "three quarters of one",
"250-gram", a weight anywhere in the phrase, "two 12 oz", "made two … only
ate …") and multiplies the source's per-serving figures. A stated label is
scaled by its own basis (`parseStatedLabel`: per 40 g, per serving with
"3.5 servings per bag", a share of the whole item, portions of a recipe).
Numbers stated as a total ("2 eggs, about 140 calories") are left as stated.
A number in front of a product noun is the product's name, not a label
("42g protein shake"). Never ask the model to multiply.
**N3. Unknown is not zero.** A nutrient the source does not state has no
value: it is not written as 0, not filled from a generic row, and when the
source is the user's label the model's guess for it is removed from the
entry. "<1 g" is not a number. Net carbs are derived (`netCarbsOf`) and only
when fiber or sugar alcohol is known.
**N4. Printed calories stand.** Never recompute calories as protein×4 +
carbs×4 + fat×9: fiber, sugar alcohols, allulose and label rounding make the
two differ legitimately. Scaled figures keep the arithmetic (`roundNutrient`:
one decimal of a calorie, two of a gram; 1.75 g is not 1.8).
**N5. State and edible weight decide the numbers.** Raw / dry / "weighed
before cooking" is the raw reference (`rawStateOf`; the cooked rows exclude
those words); a weight "including the peel" is scaled by the row's
`edibleFraction` and labelled an estimate; "three eggs but only two of the
yolks" is 3 whites and 2 yolks (`eggPartsOf`); oil a food was cooked with is
its own component. Add a food by adding a `NUTRITION_DB` row with its match
words and exclusions: only label or standard-reference values, and a row
that repeats a word ("half and half") matches as a phrase (`altMatches`).
**N6. Every figure says where it came from.** Components carry their source,
amount and confidence; the reply and the card say Verified (a label, for an
amount the user stated), Reference values, or Estimated (`verificationOf`),
and the amount in the user's own terms (`componentAmount`: "225 g", not
"1.5 × 5.3 oz cup").
**N7. A correction changes the entry that exists** (Rule 6): a portion is
`scaleBy`; "that was yesterday" is `update_tracker_entry(at)`; the entry is
picked by the user's word for it (`match`, `findNutritionEntry`); "remove the
cheese" subtracts that component's own figures (`removeNutritionComponent`)
and, when the entry is one estimate, says so instead of guessing; "it was
cod, not salmon" / "it was weighed dry" is `replaceWith`
(`replaceNutritionFood`: the item is renamed and looked up afresh at the
amount on record; figures only the old food had are removed; with no source
for the new food the entry is put back untouched and the model supplies
figures); "the same breakfast as yesterday" is
`log_tracker_entry(repeatFrom, repeatMeal)`, expanded into one log per food
with the stored numbers (`repeatedMealInputs`; Rule 11a). Never delete and
re-log to correct, and never re-estimate a meal that is on record.
**N8. One food is one entry even when its name has a comma.** "White rice,
dry (100 g)" is one food: a fragment that only says how the food was prepared
or weighed (`isStateOnlyFragment`) never becomes an entry of its own
(2026-11-25, real model on the preview: 100 g of dry rice logged as 730 kcal).
Nor does a piece that DESCRIBES the food before it (`startsOwnFood`,
`shared/food-split.ts`: "no skin", "farmed, baked", "skinless"), or a piece
with no amount of its own after a brand's product name ("Dave's Killer Bread
21 Whole Grains and Seeds"). (2026-11-30, production: 116 g of chicken thigh
stored twice.)
*Live checks against the real model (smoke account; a preview with
`SMOKE_API_BASE=https://<preview>/api SMOKE_UI_BASE=https://<preview>`, and
`NODE_USE_ENV_PROXY=1` in a cloud session):*
`npx tsx tests/live-nutrition-engine-check.ts` (139 cases; expected values and
their sources in `tests/fixtures/nutrition-e2e-cases.json` — USDA records,
Open Food Facts barcodes, label arithmetic, label pictures, corrections) and
`npx tsx tests/live-nutrition-ui-check.ts` (the chat screen on a phone, the
Scan label dialog, the tracker and Wellness screens).
*Not built (2026-11-30):* allulose as its own nutrient on every source; the
reply's sentence can quote the model's first estimate when the database
lookup lands after it (the card and the stored entry carry the looked-up
figure); which tool the real model picks for each correction is checked only
by the live script.

## Chat home rules (what the chat page shows before the first message)

Owner's design, 2026-11-25 (a picture: greeting, daily summary, headline tiles,
insights, today at a glance, suggestions, AI Modes, the chat box). Read these
before touching `shared/chat-home.ts`, `client/src/components/chat/ChatHome.tsx`
or the modes row in `ChatComposer.tsx`.
*Guards:* `tests/chat-home.test.ts`, `tests/chat-home.dom.test.tsx`,
`tests/chat-empty-state.dom.test.tsx`, `tests/chat-workspace-buttons.dom.test.tsx`.

**CH1. The home owns no figure (Rule 1).** `buildChatHome` reads the Wellness
tab's own tiles and summaries over 7 days (`overviewTiles`, `summarize`,
`periodInsights`, `moodSummary`, one subject — H10), the dashboard's finance
snapshot (spending, net worth, categories, assets, `upcomingBills`) and
`countTasksByDay`. The hook uses those screens' query keys. Add a line or a
tile by reading a store that exists; never compute a second version of a
number another screen shows, and never let a model write the summary lines.
**CH1a. The headline tiles are what this person has** (owner, 2026-11-25:
"the six cards should show whatever the user has, not just those
predetermined ones"). `pickHeadlineTiles` offers a tile only for something
with records behind it: the Wellness overview tiles that are tracked, resting
heart rate, the person's other measurements and OWN trackers (the cards
`suggestWellnessWidgets` would offer, read by `buildWellnessWidgetView` over
the 7 days: an amount totalled, a level averaged, a plain log counted),
spending once anything was spent, net worth once anything is owned or owed.
At most `MAX_HOME_TILES`; figures inside the week lead, money keeps its place,
an older reading is shown dated. A workout or food tracker is not listed
beside Activity / Nutrition. Never bring back a fixed list, and never a tile
that reads "Not tracked"; an account with nothing gets one invitation.
**CH2. Loading, failed and zero are three things (Rule 7, H4).** An input is
`undefined` while loading and named in `failed` when its request failed; the
source then has ONE placeholder tile ("…" / "Couldn't load", with a retry) —
what the person tracks is not known yet, so six guesses are not drawn. An
insight with nothing behind it says so and its tap starts the entry in the
chat box. Only a loaded list may read as a zero.
**CH3. Every row goes somewhere.** A route (`href`) or text put in the chat
box (`prompt`); a whole request ("AI Suggestions", AI Briefing) is sent as
typed. Opening the page writes nothing (Rule 3). Rows that scroll sideways
carry `data-swipe-ignore` (T1).
**CH4. The modes and the chat box are pinned; the page scrolls under them.**
The AI Modes row (Chat, Notes, Journal, Word, Fill In, the person's PINNED
modes, More) and the chat box are ONE dock under the scrolling area
(`ChatModesDock`, `ChatHome.tsx`), before the first message and during a
conversation alike; the home and the transcript scroll on their own above it
(owner, 2026-11-28: "keep the AI mode selector and chat input box fixed at the
bottom of the screen while allowing the conversation to scroll independently"
— this replaces 2026-11-27's in-flow home). The modes are on screen once: the
box carries no AI Modes button while the row is shown (`hideModes`). More
opens `ModesSheet` (`components/modes/AiModesMenu.tsx`): the person's modes,
Customize, Create Mode, and Documents / Analyze / Plan / Dashboard
(`CHAT_APPS`, `components/chat/chat-apps.ts`). Chat is the box itself. While
an attachment is staged the dock steps aside for the staging panel. The box
keeps a label for assistive tech (`sr-only`).
**CH5. The home reads from its top;** only a conversation is pinned to its
end. A bill chip reads the bill's NEXT date (`rollBillsForward`, A7).
**CH6. The look is one layer.** The glowing glass surfaces are the `aurora-*`
classes at the end of `client/src/index.css`; the same block carries the look
to every `.bubble` card, primary button, dialog and the bottom bar by colour,
border and shadow only — no layout or size, so no screen's arrangement moves.
*Not built (2026-11-25):* photographs on the suggestion cards and the summary
(they are drawn); a net-worth change on the tile; a water goal (the bar is
today against the week's average day); the summary is rule-written, not
model-written.

## AI Modes rules (workspaces the person builds by describing them)

Owner request 2026-11-27: "users aren't limited to the modes we develop. They
can describe what they want their AI to do, and the AI builds a customized
mode with its own interface, tabs, instructions, tools and access to relevant
personal data … validated configuration schemas using approved interactive
components rather than executing unrestricted generated code." Read these
before touching `shared/ai-modes.ts`, `server/ai-modes.ts`,
`client/src/pages/workspace-modes.tsx`, `client/src/pages/workspace-mode.tsx`
or `client/src/components/modes/*`.
*Guards:* `tests/ai-modes.test.ts` (the pure rules), `tests/ai-modes-routes.test.ts`
(the real routes), `tests/ai-modes-intel.test.ts` (access and grounding over a
mocked model), `tests/ai-modes.dom.test.tsx` (the builder and a mode, clicked),
`tests/chat-home.dom.test.tsx`, `tests/chat-workspace-buttons.dom.test.tsx`.

**AM1. A mode is a description, never code or data.** Name, icon and color
from fixed sets, personality, instructions, what it may read (`MODE_SOURCES`),
whether it remembers, suggested conversations, reminders, check-ins, and its
tabs — each one of SIX approved kinds: `overview`, `widgets` (cards over the
person's records: `ExecWidget`, drawn by `ExecWidgetBody` from the lists every
screen reads — Rule 1), `charts` (graphs: `WellnessWidget`s drawn by the
Wellness widget system over the account holder's trackers — H1, H3, H10),
`log` (a form that saves an entry to the mode's tracker), `insights` (an
analysis on a tap) and `chat` (exactly one, last).
Five tabs by default, at most `MAX_MODE_TABS`. Whatever made it — the model,
a template, the fixed rules, an imported file, a PATCH — it passes
`sanitizeAiMode`: an unknown part is DROPPED, never coerced. Add a new kind
of tab or card by adding it to the schema and a renderer, never by letting a
model emit markup, a query or a URL.
**AM2. One row, changed on the server.** The modes are the preference
`ai_modes` (`serializeAiModes`); the generic preferences route refuses it.
Create, change, pin, duplicate, reorder and delete are each a route that
applies the change to the STORED row under a lock (Rule 6) and answers with
the whole list, which the client writes into its cache (`useAiModes`). A
PATCH never changes the id or the creation date. Deleting a mode (two taps,
Rule 8) forgets its conversation and memories too.
**AM3. What a mode reads is enforced where the prompt is built.** Its chat and
analysis read ONLY the sources the STORED mode allows (`modeDataBlock`); the
client never says what may be read. Passwords, ID and card numbers are never
sent. A bill's date is the rolled-forward one (A7). **The journal is off
unless the person switches it on**: no builder or revision turns it on
(`keepJournal: false`); a mode that would use it shows it as "Suggested".
**AM4. Building proposes; the person saves (W5).**
`POST /api/workspace/modes/generate` and `/revise` write nothing (they are in
`WORKSPACE_AI_PATHS`). The builder always answers: no model, or an unusable
answer, falls back to the fixed rules (`inferModeFromText` over
`MODE_TEMPLATES`; `reviseModeByRules` — what they cannot read is refused,
never guessed). A revision is shown as its differences
(`describeModeChanges`) and written only by Apply.
**AM5. A mode's AI keeps the app's limits.** Its system prompt puts the
person's instructions UNDER rules that do not bend (`modeSystem`): facts only
from the records sent, it changes nothing, general information rather than
medical / financial / legal advice, never a diagnosis. An analysis item that
names a source that was not sent is dropped (`parseModeInsights`). Its memory
is its own row (`ai_memory:mode-<id>`, WA13's rules): it never reaches
another assistant, and with `remember` off nothing is saved or recalled.
**AM6. A mode is an app (W1, WA1).** `#/workspace/mode/<id>` is full screen
(`ModeFrame`), with its tabs and Settings. A tab stays mounted once opened;
opening any tab writes none of the person's records (Rule 3); an analysis tab
fills itself (AM15).
Settings edits a DRAFT (Save / Undo; the X saves first and warns when it
can't). A shared template (`exportModeTemplate`) carries the setup only — no
id, dates, pin, conversation, memories, records or journal switch.
**AM7. Graphs, logs, reminders and check-ins use what exists.** A graph over
a tracker the person lacks is dropped unless the mode's own Log tab creates
it (`groundModeGraphs`; the builder sees tracker names and number fields,
never a reading — H8). A Log tab's tracker is created only on the person's
tap, through `POST /api/trackers` (Rule 11 reuses one with the name). A
reminder turned on IS a recurring task tagged `reminderTaskTag(mode, reminder)`;
whether it is on is read from the task list (Rule 5); off takes two taps. A
check-in is one of the mode's Analysis tabs run by the daily cron
(`/api/cron/mode-checkins`, `runDueCheckins`; at most three per person a run,
`checkinDue`): it writes only the mode's digest row (`ai_mode_digest:<id>`,
refused by the generic preferences route) and one notification that opens
the mode. Nothing a mode runs on its own writes a record the person owns.
**AM8. The library shares a setup, never a person.** Publishing
(`server/ai-mode-library.ts`, table `ai_mode_library`, service role only)
sends `exportModeTemplate` of the STORED mode after the person has read what
will be shared (instructions included) and tapped Publish. The author id is
kept to let them unpublish and is never returned (`mine` only). Installing
returns a proposal reviewed and saved like a generated one (journal off).
Three reports from different people hide an entry. A missing table is "not
available yet" (503), never an empty library.
*Guard:* `tests/ai-mode-library.test.ts`.
**AM9. A mode is reachable from everywhere, and acts through the main chat.**
The main chat's `navigate` tool opens a mode by its spoken name
(`matchModeByName`; an unknown name opens the list and names the modes), the
list, or the builder with the user's words (`create_ai_mode` →
`#/workspace/modes?new=1&describe=…`, which builds a PROPOSAL at once — the
chat itself creates nothing). Search lists the person's modes and "AI Modes"
(shortcut M); Settings has an AI Modes tile; a check-in's notification opens
its mode. A mode's own AI changes nothing (AM5): under each reply,
"Do this in Portol chat" hands the question to the main chat
(`portol_chat_prefill`), where the app's checks apply. A backup
(`GET /api/export`) carries `aiModes`; a restore adds the ones the account
lacks by name.
*Guards:* `tests/ai-modes-connected.test.ts`, `tests/chat-navigation.test.ts`.
*Live check (deployed app, smoke account, phone touch):* `npx tsx tests/live-ai-modes-check.ts`.
**AM10. A mode's look is a description too** (owner, 2026-11-29: "more pop out
and more visually appealing and more customization … 'Make the background
more futuristic'"). `AiMode.theme` (`ModeTheme`, `shared/ai-modes.ts`): a
background SCENE from the fixed `MODE_SCENES`, a second color, movement
(`calm` / `lively` / `still`) and whether the icon glows. The scene is DRAWN by
the app from the mode's two colors (`ModeScene`,
`client/src/components/modes/ModeScene.tsx`; the `.mode-scene` block at the end
of `index.css`) — never a stored picture, a URL or markup, whoever chose it
(`sanitizeModeTheme`: an unknown part is dropped and the default for the
mode's color stands in; a mode stored before looks existed reads with that
default). A new scene is a new key there, its shapes, its CSS and a test.
The mode's screen wears it: the header is the HERO (`ModeFrame` `look`) — the
scene, the strip of chips (Modes, this mode, the PINNED modes, Custom), the
glowing icon, the name and line, the X still at the upper right (W11) — and
everything inside takes the mode's colors through CSS variables
(`modeLookVars`: colour only, no size or layout; CH6). A scene is always dark
with white text on it, in both app themes. While the keyboard is up the hero
folds to one row. Hopping to another mode from the strip saves first, like the
X (W2), and each mode is its own mount (its tabs, draft and conversation).
The hero shows the DRAFT's look, so a change in Settings → Appearance is seen
before Save writes it (Rule 3). Plain words change the look by fixed rules
(`lookFromWords`, in `reviseModeByRules`) only when they are ABOUT the look
(background, color, animation, glow…): "be more intense" stays a matter of
personality; words that name nothing known are refused, never guessed. Each
built-in template has its own look (`TEMPLATE_THEMES`); a shared template
carries it.
*Guards:* `tests/ai-mode-looks.test.ts`, `tests/ai-modes.dom.test.tsx`.
**AM11. Chat first, and no shortcut buttons** (owner, 2026-11-29: "not a
collection of quick-action buttons … The conversation should remain the
central experience. No quick-action buttons, shortcuts, or unnecessary widgets
cluttering the interface"). A mode OPENS on its conversation, whatever tab was
open last, and Chat leads its tab strip (the stored order, Chat last, is
unchanged — AM1). The conversation starts with the mode's own GREETING as its
first message (`AiMode.greeting`; `modeGreeting`, `shared/ai-modes.ts`: its
greeting, else its name and line; someone returning to a mode that remembers
is welcomed back by first name) and carries NO suggestion chips. The builder
writes the greeting; each template has one (`TEMPLATE_GREETINGS`); Settings
edits it. Do not add quick actions, check-in strips or status panels to a
mode: its tabs are its workspace (AM14), behind the conversation. More → **Create Your Own
AI** (`CreateYourOwn`, `AiModesMenu.tsx`) takes the description where the
person is and hands it to the builder, which shows a proposal (AM4); there are
no categories to pick from.
**AM12. A wish about the mode, said to the mode, is a change to its setup**
(owner, 2026-11-29: "update the mode's persistent configuration rather than
treating these instructions as temporary conversation requests"). In a mode's
conversation, a message that addresses the mode itself — how it talks, looks,
is named or what it attends to (`isModeChangeRequest`: "Be more direct with
me", "Change your appearance", "Focus more on my financial progress") — is run
through the same reviser as Settings (`proposeChangeFromChat` →
`reviseMode`), and the change comes back BESIDE the reply (`proposal`), drawn
under it (`ModeChangeCard`) as its differences with Apply / Not now. Only
Apply writes (AM4); the reply is told a change is on offer and never says it
is saved. The proposal keeps the stored id, date, pin and journal switch. The
detector is narrow on purpose — "I want to focus more on my health" and any
question are conversation — and "remember …" is the memory's business (WA13),
not a setup change. The fixed rules cover tone (the newest wish leads the
personality line, so it is never the part cut off), focus (a line added to
the instructions, once), a bare "change your appearance" (the next scene and
a new pair of colors), and a new name.
**AM13. Five modes in the main AI row** (`MAX_PINNED_MODES`; owner,
2026-11-29). The server refuses a sixth pin with the reason and writes
nothing (`updateMode`); every other mode is under More. The row draws at most
five.
**AM14. Chat at the center, its own workspace around it** (owner, 2026-11-29:
"Keep the additional tabs … Chat should be the default experience, but not the
entire experience"). The strip is Chat, the mode's OWN tabs, then **Memory**
and **Settings** (both the app's, never stored on the mode). The builder
names the tabs for the mode's subject — an overview, one or two analyses
("Nutrition Analysis", "Eating Patterns"), observations and recommendations,
and progress (charts when the person's trackers can draw it, else an analysis
of change over time) — never a generic set (`MODE_SCHEMA_PROMPT`; the fixed
rules build Overview / "<Subject> Analysis" / Insights / Progress for a
description no template fits). Every tab is one of the approved kinds (AM1):
cards and charts read the live lists, so they move with every change in
Portol. An analysis tab fills itself (AM15). The Memory tab (`MemoryTab`) is the mode's own memory store
(WA13): listed, added to, forgotten (two taps); a failed read is an error with
a retry; with remembering off it says so. Tabs are changed by talking, in
Settings or in the conversation (AM12: "add a tab for my sleep", "rename the
Patterns tab to Habits", "remove the Goals tab"): a rename keeps the tab's id,
so its question and check-in stay with it, and is listed as a rename; the
Chat tab is never removed; a name already taken is refused, not suffixed.
**AM15. A tab is an interface, not a stored question** (owner, 2026-11-29:
"the AI mode is essentially a collection of predefined prompts with an Analyze
button … It's just a chatbot disguised as multiple tabs. I want each AI mode
… to feel like its own intelligent application, with meaningful interfaces,
personalized information, and interactive features").
- **The Overview is a dashboard of the person's own figures**
  (`ModeDashboardSection`, `components/modes/ModeWorkspaceTabs.tsx`). It owns
  none of them (Rule 1, CH1): they are the chat home's tiles, rows and lines
  (`useChatHome`), kept only for the sources the mode may read
  (`modeDashboard`, `shared/mode-glance.ts` — a mode that may not read money
  shows no money; a line with nothing behind it is not shown). Every tile goes
  somewhere (CH3): its page, saving the mode first (W2), or its words handed
  to Portol's main chat (AM9). Loading, failed and zero are three things (CH2).
  The stored `prompts` are NOT drawn on the Overview: do not bring back a list
  of suggested conversations there.
- **An analysis tab fills itself** (`AnalysisTab`). Opening it asks
  `POST /api/workspace/modes/insights` through a query (no Analyze button to
  press first, and no write in a mount effect). The answer is KEPT on the
  account — the mode's digest row (`ai_mode_digest:<id>`), the AI's own
  record, the one its check-ins write — so the tab opens on it and another
  device sees it. The SERVER decides whether the model runs (`modeInsights`,
  `insightStands`): a kept answer under `INSIGHT_MAX_AGE_MS` (a day, like a
  valuation — P2) for the same question is returned as it is; Refresh
  (`force`) asks now, but never within `INSIGHT_MIN_GAP_MS` of the last run,
  however often it is pressed — a screen cannot drive a storm of model calls
  (2026-11-29's incident was a screen re-asking without a bound). A changed
  question is never answered with the old answer; with no model a kept answer
  still shows, and with none kept the page says why, with a retry (Rule 7).
- **A page never waits on the model when it has an answer** (owner,
  2026-11-29: "Reading your records…" — on production a page took 13–19 s and
  started only when its tab was tapped). A kept answer over a day old is
  returned at once marked `stale`, and the screen asks for a new one behind it
  ONCE for that answer (`force`; the server's gap still bounds it). The
  mode's pages are asked for as the mode opens (`usePrepareAnalyses`: the
  tab's own query, once per page per opening). An analysis is the small
  request (P2): a fast model (`MODE_INSIGHT_MODEL`), at most five short
  findings, and the mode's sources are read together, not one after another.
  Do not move the analysis back to the large model or make opening a page wait
  for a refresh.
- **Findings have a kind** (`INSIGHT_KINDS`: pattern / win / watch / next;
  `groupInsights`): the page is laid out in that order whatever order the
  model answered in, and a kind the model made up is a pattern. Each finding
  can be taken into the conversation ("Talk about this": Chat opens and it is
  sent). What the page looks at and reads is said UNDER the findings.
- **The builder makes workspaces, not lists of questions**: at most two
  analysis tabs; the rest are lists, graphs and a log form where the purpose
  records something (`MODE_SCHEMA_PROMPT`).
A new kind of tab is still a new approved kind with a renderer (AM1).
*Guards:* `tests/mode-glance.test.ts`, `tests/ai-modes-intel.test.ts`,
`tests/ai-modes.dom.test.tsx`.
*Guards:* `tests/ai-mode-looks.test.ts`, `tests/ai-modes-intel.test.ts`,
`tests/ai-modes.dom.test.tsx`.
*Live check for AM10–AM15 (smoke account, phone touch; the deployed app or the
isolated stack — with no AI model it says which checks it skipped):*
`npx tsx tests/live-ai-mode-workspace-check.ts`.
*Not built (2026-11-29):* an analysis that re-runs itself after each
conversation (it refreshes once a day when opened, on Refresh, or by its
check-in); tabs with their own purpose-built screens beyond the six kinds (a
meal planner, a workout builder, a budget editor); figures inside a finding
drawn as a chart; an AI-generated picture as a mode's avatar or
background (its identity is its icon, colors and drawn scene); a mode that
changes records itself (it hands the request to the main chat, AM5/AM9);
more than `MAX_MODES` (40) modes; sizes and drag-to-arrange for a mode's cards.
*Not built (2026-11-27):* premium (paid) modes; a mode that creates forms
other than a tracker log, or a dashboard outside its own tabs; editing an
installed mode's published original; moderation beyond reports.

## Artifact rules (one viewer, the whole artifact, sent anywhere)

Owner, 2026-11-26: an artifact opened from chat showed a half-width pane
reading "Unknown artifact type: markdown". Read these before touching
`client/src/components/artifacts/*`, `client/src/pages/artifacts.tsx`,
`client/src/lib/artifact-share.ts` or the chat's artifact cards.
*Guard:* `tests/artifact-viewer.dom.test.tsx` (with `tests/artifacts-counts.dom.test.tsx`).
*Live check (deployed app, smoke account; phone 390 / 360 with touch and
desktop: every kind full screen and fitting, checklist and star stored, every
share route, the public link signed out, Open in Chat, a chat-made artifact):*
`npx tsx tests/live-artifacts-check.ts`.

**AR1. One renderer, one viewer.** Every artifact body is drawn by
`ArtifactContent` (`components/artifacts/ArtifactContent.tsx`) — the tab, the
chat and the public share page alike; a structured chat payload (`data`) by
`StructuredArtifactBody`. Nothing prints "Unknown artifact type". An artifact
opens FULL SCREEN in `ArtifactViewer` (X at the upper right, star, Share, ⋯),
from chat and from the tab; it renders the LIVE row from `/api/artifacts`
(Rule 6/7) and writes nothing on open (Rule 3). A doc/sheet opens its editor; a
note's Edit opens the Notes workspace (W8). "Open in Chat" is
`#/chat?artifact=<id>` (a read; the parameter is removed from the address).
**AR2. Interactive where the artifact is.** A checklist tap writes the stored
row through the per-item toggle route; a chart's type switch is a view, never
saved; an HTML artifact runs in `/artifact-frame.html` (a static page with
its OWN CSP, `ARTIFACT_FRAME_CSP` in `server/security-headers.ts`, mirrored in
`vercel.json`: inline scripts yes, requests / form posts / frames no), in a
frame with `allow-scripts` and NEVER `allow-same-origin`; the HTML is posted
to it when it says it is ready. Never `srcdoc`: a srcdoc frame inherits the
app's CSP, which blocks the artifact's scripts (live, 2026-11-26: the
calculator's button did nothing). Body text wraps (`[overflow-wrap:anywhere]`);
only a code block or table scrolls sideways, inside itself.
**AR3. Sent anywhere, written only on a tap.** `ArtifactShareMenu`: the system
share sheet, a file, a view-only link (minted on the tap —
`POST /api/artifacts/:id/share`; turned off with DELETE), text, email, text
message, download; an uploaded document sends its own file.
**AR4. The tab is the owner's design** (stat tiles, search + Smart Fill +
filter, chips, Grid / List / Gallery, sort, cards with a drawn preview, star,
share, ⋯). Every count comes from the one filter pipeline: Total is the
rendered set, Files + Notes & reports add up to it, each chip's count is what
pressing it shows. View and sort are per-device conveniences that never hide a
row. A star is the artifact's own `pinned` flag.
The List view is the owner's design (2026-11-30, two screenshots; it
replaced the 2026-11-26 preview rows): the dashboard's Documents table — one
card per person (initials, name, "N items"; the account holder first, an item
with no owner is theirs), then one compact line per item: icon · name · TYPE
badge (a document's own type, else the artifact's kind; under the name on a
phone) · date · delete (opens the confirm, Rule 8). No previews in it
(`groupByOwner`, `rowTypeLabel`, `ArtifactListTable`).
The Grid card is ONE component, `ArtifactCard`
(`components/artifacts/ArtifactCard.tsx`), and a document becomes a card
through `documentToUnified`: the Linked hub's Documents tab
(`/linked?tab=documents`, `trackers.tsx`) draws its grid with it too (owner,
same day: "I like the grid style, it should be in the documents tab"). Never
fork a second document card.
*Guards:* `tests/artifact-viewer.dom.test.tsx`, `tests/documents-tab-artifact-grid.dom.test.tsx`.

## Touch rules (the app is used on a phone; a mouse click proves nothing about a finger)

**T1. A drag on a control never navigates.** The shell turns a quick sideways
swipe into "next tab" (`SwipeNav`, `client/src/App.tsx`). A touch that starts
on a control, a slider, a tab strip or inside anything that scrolls sideways
is that thing's own drag (`touchOwnsHorizontalDrag`,
`client/src/lib/swipe-guard.ts`; every `Slider` carries `data-swipe-ignore`).
A new draggable thing (a chart you scrub, a reorder handle, a carousel) gets
`data-swipe-ignore`. (Owner, 2026-11-23: dragging the ownership slider to
100% left the asset profile for the Dashboard with the change unsaved; every
existing check had clicked with a mouse.)
**T2. A screen with a control is checked by touch.** A live check of a form
runs in a touch context (`hasTouch`, `isMobile`, `tap()`, real touch drags)
at phone width, not only with a desktop mouse.
*Guard:* `tests/swipe-guard.dom.test.tsx`.
*Live check (phone, real touch events, smoke account):* `npx tsx tests/live-touch-gestures-check.ts`.

**T3. The first screen loads once.** With no scope saved for the user (a
first sign-in, and every sign-in after a sign-out) the scope is settled
BEFORE any screen asks for data: one slim profile list, then the default
(`resolveDefaultScope`, `client/src/lib/scope-ready.ts`; `useScopeReady` gates
`HubArea` and the bootstrap prefetch in `App.tsx`). Never mount a scoped
screen on the unchosen "everyone" and let it re-key when the profile list
lands (2026-11-24, measured: the dashboard loaded for Everyone, painted
household totals, then loaded again for the person — 32 requests, 3.9 s to
the dashboard; 23 and 1.4 s after). A saved scope never waits; a failed or
slow list opens the screen as before. A background request reads its
response to the end (`warmProfileDetail`): one nobody reads never finishes.
*Guards:* `tests/scope-ready.dom.test.ts`, `tests/warm-profile-detail.test.ts`.
*Live check (every page, desktop and phone, and the sign-in load):*
`npx tsx tests/live-all-pages-check.ts`.

Dev-only sync logging: `shared/sync-log.ts` (enable in a browser with
`localStorage.portol_sync_debug = "1"`). Off in production.

## Integrity run rules (a feature passes on evidence, not on a success answer)

Owner, 2026-11-27: "Do not mark a feature as passing simply because a button
responds or a success notification appears. A feature passes only when the
intended action, persisted data, dependent calculations, and all affected
screens have been verified." Read `tests/integrity/README.md` before touching
`tests/integrity/*`, `scripts/gen-integrity-map.ts` or `scripts/gen-integrity-report.ts`.
*Guards:* `tests/integrity-model.test.ts`, `tests/integrity-oracle-properties.test.ts`,
`tests/integrity-run-fixes-2026-11-27.test.ts`.
*Live run (deployed app, smoke account, desktop and phone):* `npm run integrity`
(`npx tsx tests/integrity/run.ts --only <id> --seed <n>` for one scenario).
It also runs after every production deploy and nightly
(`.github/workflows/integrity.yml`); a red run opens an issue.

**I1. Every scenario owes evidence.** `action` (read back through the app),
`db` (the row read straight from Postgres with the account's own token — not
through the app), `derived` (each dependent figure against `oracle.ts`) and
`screen` (a real browser, mouse and touch, no reload). A scenario short of a
kind it declares is INCOMPLETE, never PASS (`runScenarios`,
`tests/integrity/framework.ts`). A new scenario declares at least one kind
beyond `action`.
**I2. The oracle is a second opinion.** `tests/integrity/oracle.ts` imports
nothing from `shared/`, `server/` or `client/`. When the app and the oracle
disagree, decide which is wrong from the owner's stated rule; never paste the
app's answer into the oracle. (2026-11-27: the oracle said a loan pays off a
month later than the app — the app folds a last payment under half a payment
into the one before, as a lender does; the oracle gained that rule. The same
day the oracle was right that a `loan`-typed profile is not an asset.)
**I3. Every door has a data type.** A new API route or chat tool is placed in
`tests/integrity/model.ts` (its `routes` / `tools` matchers), and what it must
then change goes in that data type's `derived` / `dependents`.
`docs/INTEGRITY_MAP.md` (`npm run integrity:map`) is the dependency map and the
data type × operation × door coverage matrix: `V` = a scenario verified the
consequences, `tN` = a test names the door (evidence, not proof).
**I4. A finding is not a loosened check.** A deliberate limit or an open
question goes in `tests/integrity/known.ts` with where it was seen, and the
report prints it. A check that fails for a reason the product owns stays
failing until the product is fixed.
**I5. The run cleans up by its tag.** Every record a scenario makes carries
`ctx.tag`; after its own undo steps the run deletes anything still carrying it
(`sweepTagged`) — a payment's expense outlives the bill it paid, a completed
repeating task leaves its next occurrence. Chat scenarios also sweep by time
(`sweepAfter`), because the model may name a record in its own words.
**I6. A change computed from the stored row is written over the row that was
read.** Tag lists that hold occurrence marks (tasks, events) are written
through `writeFromStoredRow` (`server/stored-row-write.ts`): it passes the
`updatedAt` it read and, when the storage layer refuses the write, reads and
computes again. (2026-11-27: two dates skipped at the same moment both
answered 200 and one mark was lost — the route's comment said they "all
survive".) A new route that reads a row, changes part of a JSON or array
column and writes it back uses it (profiles already compare-and-retry inside
`updateProfile`).
**I7. Pass the profile, not its fields, to `resolveAssetValue`.** The loan
rule needs the type: handed bare `fields`, a `loan`-typed profile's balance was
counted as an asset AND a debt in the server's finance snapshot while
`computeNetWorth` (which passes the profile) counted it once (2026-11-27).

**I8. A payload copied into caches it does not own yields to anything newer.**
`seedDashboardCaches` (`client/src/lib/bootstrap-seed.ts`) takes the moment its
request STARTED: a list written after that is left alone, and when a write was
acknowledged — or is still in the air — after that moment
(`readMayPredateWrite`, `client/src/lib/write-clock.ts`, kept by `apiRequest`)
the whole payload is suspect: lists that hold data keep it, what had to be
seeded for a first paint is marked stale, and the bootstrap is read again.
(2026-11-27, about one run in three on production: a task ticked done stayed
under "1 Remaining", Timeline and Next Important — a bootstrap that began
before the tick landed after it and stamped every list fresh for three
minutes.) Anything new that copies one response into several query keys asks
the write clock first.
*Guard:* `tests/bootstrap-seed-no-stale-overwrite.test.ts`.
**I9. Every device learns of a write.** Every GET answers with the account's
per-domain version map (`X-Server-Data-Version`); `GET /api/data-version` is
the cheapest way to ask. `observeServerVersions`
(`client/src/lib/server-versions.ts`) turns "a counter rose that this tab did
not raise" into the domains to read again; a write's own token is checked the
same way against the domains its manifest names. `VersionWatch` (`App.tsx`)
asks on every in-app navigation (`hashchange`), on return to the tab and twice
a minute. A list nobody else wrote is still trusted for three minutes — do not
"fix" staleness by shortening `staleTime` or turning focus refetch back on.
(2026-11-27: a payment recorded elsewhere left a reopened loan's header on the
old balance until a reload.) Measured on production: with the writer's token
the server is coherent (0 stale of 384 reads); a device without it can be
~2 s behind (`VERSION_MEMO_MS`).
A read answered from BEHIND what the tab has already seen is read again
(`domainsBehind`, `client/src/lib/server-versions.ts`): on a reload the lists
go out with the version check, and one could come back from an instance whose
memo lagged, without the other device's write, after that domain had already
been invalidated — and was trusted (2026-11-29, preview, one run in ten). The
server's `X-Server-Data-Version` is what the answer was BUILT from (its memo
merged with the client's token), so the re-read cannot loop.
*Guard:* `tests/server-versions.test.ts`. *Live:* `browser.written-elsewhere`.
**A re-read is bounded, and the server never labels an answer with versions
it did not read.** (Production incident 2026-11-29: a failed version lookup
answered `{}`, the header capped the client's token at
`MAX_VERSION_LOOKAHEAD` — "tasks:1000" to tabs that had seen 9,587 — every
tab re-read every list as fast as answers came back, ~135 reads/s from one
account, and the database went down for everyone.) `currentVersions` throws
on failure and memoizes nothing (no header); a "behind" domain is re-read at
most once per backoff window (5 s doubling to 5 min, `gateBehindRereads`);
reads pause during a burst of failures (`client/src/lib/read-breaker.ts`;
writes never wait); and one account gets `READ_LIMIT_PER_MINUTE` reads per
instance, refused before any database work. Never add a client loop that
re-reads on what a response says without a bound.
A version lookup that was in the air DURING a write comes back with the
pre-write map: the memo keeps the per-domain maximum of what it learned
meanwhile (`newerVersions`, `currentVersions`, `server/routes.ts`), or the
instance is behind its own write for 2 s (isolated CI, 2026-11-30: "this
month's income rose by 538.5, got 0").
*Guards:* `tests/sync-version-loop.test.ts`, `tests/version-lookup-does-not-undo-a-write.test.ts`,
`tests/read-breaker.test.ts`,
`tests/read-rate-limit.test.ts`. *Load check (isolated stack, real browser:
idle, writes elsewhere, version lookup failing, database down, recovery):*
`npx tsx tests/isolated/request-rate-check.ts` — on the 2026-11-29 release it
counted ~11,500 requests per tab in 45 s; fixed, under 10.
**I10. A payment is named by its key.** `POST /api/liabilities/:id/payments`
takes an idempotency key (`Idempotency-Key` header or `idempotencyKey`; the
payment dialog mints one per payment). The same key is the same payment; a
different key is ALWAYS another payment, however alike the money and the
minute (owner, 2026-11-27: "Two identical payments could be legitimate").
The key is claimed compare-and-set on the liability (`_paymentKeys`,
`claimPaymentKey`, `server/liability-payments.ts`) before any money moves.
Without a key (an older client, chat) the amount-and-time fold still applies.
A new door that records a payment a person can repeat sends a key.
*Guard:* `tests/payment-idempotency-keys.test.ts`.
**I11. Deleting a bill or a debt keeps the money already paid.** The expenses
its payments recorded stay, each tagged `from-deleted:<name>`
(`shared/deleted-source.ts`), unless the person ticks "Also delete its
recorded payments" (`DELETE /api/profiles/:id?deleteHistory=1`). The dialog
says what stays. Never cascade-delete payment expenses by default.
*Guard:* `tests/deleted-bill-keeps-history.test.ts`.
**I12. Three payoff states, never confused.** A calculated payoff; a loan that
never amortizes (`neverAmortizes`); and one whose payoff lies beyond the
50-year projection (`beyondHorizon`, `shared/liability-calc.ts`) — every
reader of the first two handles the third with its own words. (A 0% loan
taking 2,535 months was shown as paid off in 600.)
*Guard:* `tests/integrity-oracle-properties.test.ts`.
**I13. A door is verified when its scenario PASSED.** `docs/INTEGRITY_MAP.md`
marks `V` only for a scenario that passed in the last recorded run and `S` for
one that is written but has not; never count a door as verified because a
scenario names it. When triaging a red live check: a product defect is fixed
and guarded; an assertion that contradicts a LATER owner rule is brought in
line with that rule and says so in place; anything else stays red.
`scripts/run-live-checks.ts` frees the gate lock after stopping a check (a
killed holder used to fail the next check too).

**I14. A transaction is never a duplicate because of what it says.** (Owner,
2026-11-27: "Identical expenses must be allowed, just like identical loan
payments… Prevent technical duplicates through idempotency keys, request
identifiers, and retry protection.") An expense or an income is never refused,
questioned or folded because its amount, description or date matches another:
`findPossibleDuplicates` scores nothing for `TRANSACTION_ENTITY_TYPES`
(`shared/duplicate-guard.ts`), and neither create route answers
`POSSIBLE_DUPLICATE`. The only duplicate is the same REQUEST twice: the app
sends one `Idempotency-Key` per submission (`client/src/lib/submission-key.ts`:
the same key while the first is in the air or ended with no answer, a new key
once the server answered), the row's id is derived from that key
(`server/idempotent-id.ts`) so the database refuses the twin, and chat's replay
is the run and action ledgers. Events and tasks keep their content check. Never
bring back an amount/date/description comparison for money that moved.
*Guards:* `tests/identical-transactions-allowed.test.ts`, `tests/duplicate-guard.test.ts`.
**I15. The tracker the person named is the tracker.** (Owner, 2026-11-27.)
"Log to a new tracker called X" creates or uses X, even when the activity has a
canonical tracker (`explicitNewTrackerName`, `shared/tracker-intent.ts`); simply
logging an activity uses the existing one as before. A confirmation names the
tracker the entry is IN, read from the tool result (`__loggedTo`), and
`create_tracker` never reports an existing tracker as created.
*Guard:* `tests/tracker-named-by-user.test.ts`.
**I16. What chat confirms is what was stored.** A goal asked for under an
existing title with a different target is a question, never the old goal handed
back as "Created" (`shared/goal-duplicate.ts`). A report withdrawn in the same
message ("I meditated again… no wait, I only did it once") changes nothing and
removes nothing (`shared/chat-retraction.ts`). A weekday named on that weekday
is TODAY unless "next" or the rest of the message says otherwise
(`parseQuickWhen`, and the dated prompt line). This month's budgets are in
chat's context (`budgetsContextLine`); a reply that argues with the system's
retry instruction is never shown (`isRetryBackTalk`). "The Nth of next month" is
the month after this one, whatever month the model chose
(`correctDayOfNextMonth`, `shared/chat-date-intent.ts`; 2026-11-30: said on
November 30, "the 3rd of next month" was filed under January). "Next
<weekday>" said on another weekday is next week's (the prompt's rule); the
owner has not ruled on it, so the chat check accepts either reading.
*Guards:* `tests/goal-same-title-different-target.test.ts`,
`tests/chat-retraction.test.ts`, `tests/chat-context-version.test.ts`.

**I17. The isolated stack is where accounts are made and destroyed.**
`tests/isolated/up.sh` starts a throwaway Postgres 17 with the production
schema's STRUCTURE (`tests/isolated/schema.sql`, from `dump-schema.sql`: no
rows), auth, REST, file storage and a mail catcher, plus the test accounts
(`ISOLATED_WORKER=1..9` for side-by-side runs). `Integrity (isolated database)`
(`.github/workflows/integrity-isolated.yml`) runs every non-chat scenario on it
for each push to a working branch and each pull request — before a merge.
A scenario that signs up, wipes, exports or floods is `isolatedOnly` and runs
only when the app AND the database are on this machine (`IS_ISOLATED`,
`tests/integrity/framework.ts`); never point one at a deployed app. After a
migration is applied to production, regenerate `schema.sql`:
`tests/isolated/schema-check.ts` fails CI when it lacks anything
`shared/schema-expectations.ts` lists. With a model key in the environment
(`ANTHROPIC_API_KEY`; in CI the repository secret of that name) the stack runs
its AI routes too and every chat scenario runs on it, against the throwaway
database (`tests/isolated/serve.sh`, the workflow); without one, AI routes
answer 503 `AI_UNAVAILABLE` and chat scenarios need the deployed app. The
stack carries placeholder TEST-mode Stripe keys so the connected-bank screens
render over seeded rows (`INTEGRITY_FINANCE_CONNECTED=1`); nothing there calls
Stripe.
**I18. Sign-in never runs on the server's privileged client, and a reset link
is accepted for what it is.** `getSupabaseAuth()` is the server's own client;
a user sign-in or token refresh runs on `userSessionClient()` (no session
kept), or the privileged client carries the last user's session into its
database calls (2026-11-27: the shared sign-in limiter's insert was refused by
row-level security and it fell back to one instance's memory). A password
reset accepts the session an e-mailed link yields — `amr` method `otp`,
`recovery` or `magiclink`, alone and within the hour (`isRecoverySession`,
`server/auth.ts`); it used to accept `recovery` only, so every real link was
refused. A password or OAuth session never resets a password.
An account's Self profile exists before its first request is answered: the
auth middleware waits for it (bounded, `SELF_PROFILE_WAIT_MS`), parallel first
requests share one creation, and an instance remembers "done" only after it
exists (`ensureSelfProfile`, `server/self-profile-gate.ts`; 2026-11-29: it was
fire-and-forget, so under load a new account's first answers had no Self, and
a failed creation was never retried on that instance).
**Deleting the account itself** (`POST /api/account/delete`, Settings →
Delete Account; owner, 2026-11-29) asks for proof and fails safe: the typed
`ACCOUNT_DELETE_CONFIRMATION`, the password re-checked on the server (a Google
account: a sign-in in the last 10 minutes — `reauthenticateForDeletion`),
3 tries an hour. Every row and file goes FIRST (`deleteAllUserData`); only
when that fully succeeded is the sign-in deleted (`deleteAuthUser`), and its
sessions are revoked. A partial wipe keeps the sign-in. Known limit: an access
token already issued is verified locally on other instances until it expires
(≤1 h); the deleting instance refuses it at once and the client signs out.
*Guards:* `tests/password-reset-link-session.test.ts`,
`tests/self-profile-before-first-answer.test.ts`,
`tests/account-delete-route.test.ts`, `tests/delete-account-section.dom.test.tsx`;
live on the isolated
stack: `accounts.delete-account`, `accounts.password-change-and-reset`, `accounts.signup-and-first-data`,
`security.permissions`.

**I19. The same intent through the screen and the chat is the same row.**
`equivalence.*` (`tests/integrity/scenarios/equivalence.ts`) does each intent
once by the screen's request and once by chat and compares the rows field by
field. Fixed from it (2026-11-28): chat files a car under `type_key` "vehicle"
(`chatProfileTypeKey`; an ambiguous type is never guessed); a chat birthday is
the Birthday form's row (all day, `family`, `annualLabelEvent`); a 1900 birth
year is the model's placeholder and is never stored
(`shared/placeholder-birth-year.ts`); an unpicked mood gives way to the
detected one (J2); the budget, expense and income tools list the screens'
categories (`EXPENSE_CATEGORIES`, the Finance form's income list). A chat
update never renames one record into another the user is ADDING
(`renameIsReallyAnAdd`, `shared/rename-intent.ts`: "Add my car Civic C"
renamed the person's Civic M), and `link_entities` resolves each id it is
handed to ONE stored row or writes nothing (`resolveIdRef`, `shared/id-ref.ts`:
it stored a link to the 8-character short id).
Nor does chat answer an add with "<another record> already exists": a reply
that says so about a name the person never wrote, with no tool run, gets one
more round told the names differ (`existsClaimForAnotherName`,
`shared/exists-claim.ts`; 2026-11-29: "Civic …M already exists" for "Add my
car Civic …C", nothing saved).
*Guards:* `tests/chat-screen-equivalence-2026-11-28.test.ts`,
`tests/chat-add-is-not-rename.test.ts`, `tests/chat-link-short-id.test.ts`,
`tests/chat-exists-claim-other-name.test.ts`.
**I20. Small rules the integrity runs set (2026-11-28).** Money is rounded half
up as written in decimal (`roundCents`, `shared/liability-calc.ts`: $59.475
of interest is $59.48; `+Number.EPSILON` is not enough at dollar sizes). The
owner-set lock (`withOwnerSetLock`, `server/supabase-storage.ts`) is
re-entrant within one call chain (a hand-back waited 20 s for itself). With
no AI provider every AI route answers 503 `AI_UNAVAILABLE`
(`answeredAiUnavailable`, `server/ai-unavailable.ts`), never a 500. A
document's fields are changed key by key on the stored row
(`extractedDataChanges`, `shared/extracted-data-changes.ts`) — never a whole
`extractedData` rebuilt from the page's copy (Rule 6). On desktop the
scrollbar gutter is reserved on the right only (`index.css`): `both-edges`
moved every fixed popover 15 px off its anchor. An identical write while the
first is still in the air joins it (`apiRequest`, `client/src/lib/queryClient.ts`;
a double press made two goals); once answered, the same write is a new
submission (I14). The persisted cache keeps the server version map it had
seen, so the first map after a reload invalidates what another device moved
(`restoreServerVersions`, I9).
*Guards:* `tests/payment-interest-half-cent.test.ts`, `tests/owner-set-lock-reentrant.test.ts`,
`tests/ai-unavailable-routes.test.ts`, `tests/document-fields-key-level.test.ts`,
`tests/fixed-overlays-not-shifted.test.ts`, `tests/sync-devices-reload-and-double-submit.test.ts`.

**I22. A read after a write in one request sees the write; a write is a write
however it was reported.** The storage proxy drops the per-request read memo
after every journaled write (`server/storage.ts`), and a chat turn whose write
journal is dirty counts as mutated (versions move, caches bust) even when the
tool answered with an error. (2026-11-29: link_entities filed a task under a
person, read it back from the memo as unfiled, said "could NOT be filed", and
the person's list kept the pre-write copy.)
*Guard:* `tests/read-after-write-in-one-request.test.ts`; live:
`chat-tools.task-linked-to-person`.

**I21. Found by the 2026-11-28 runs.** A screen is a file the app LOADS: the
coverage map counts only client files reachable from `main.tsx`
(`reachableClientFiles`, `scripts/workflow-inventory.ts`) — OnboardingWizard and
QuickCreateFab are in the tree and rendered nowhere. A delete's late answer
redirects only from the deleted record's own page (`stillOnDeletedRecord`,
`client/src/lib/leave-deleted.ts`). An upload is filed under its content's
title only when that title says what it is (`uploadTitle`,
`shared/upload-title.ts`: never "Unreadable Document"), and only the SAME
file (content hash) updates an existing document — a different file titled
alike is a new one. A statement import knows its own rows by
`import-uid:<unique_id>` (I14), never by date + merchant + amount.
A save that has not reached the server is never shown as saved: a new
task whose save fails comes back in its form with what was typed; offline,
React Query holds the save for the connection, the row says "Not saved yet"
and, while any write is pending or held, closing the tab warns
(`PendingWritesGuard`, `client/src/components/PendingWritesGuard.tsx`).
*Guards:* `tests/upload-keeps-name-and-never-overwrites.test.ts`,
`tests/leave-deleted-only-from-its-page.test.ts`,
`tests/finance-import-identical-rows.test.ts`,
`tests/task-create-failed-keeps-typing.dom.test.tsx`,
`tests/offline-save-not-claimed.dom.test.tsx`; live: `resilience.*`.

## MCP server rules (outside AI apps reach the account through chat's own tools)

Owner, 2026-11-30: "create an MCP server for my app so it can connect to any
LLM model", then "a production-ready integration platform": OAuth with a
Connect to Portol screen, no keys in URLs, permissions by category, profile
and action, Connected apps, an activity log, idempotent retries.
`POST /api/mcp` speaks the Model Context Protocol (Streamable HTTP, stateless,
JSON). Read these before touching `shared/mcp-permissions.ts`,
`shared/mcp-connections.ts`, `shared/mcp-activity.ts`, `server/mcp-*.ts`,
`mcpCredentialAuth` (`server/auth.ts`), `runToolDirect` (`server/ai-engine.ts`),
`client/src/pages/oauth-authorize.tsx`, `integrations.tsx` or
`components/settings/ConnectedAppsCard.tsx` / `GrantEditor.tsx`. For whoever
works on it, and the client compatibility table: `docs/MCP_SERVER.md`.
*Guards:* `tests/mcp-permissions.test.ts` (the pure rules),
`tests/mcp-connections-and-oauth.test.ts` (the real routes: OAuth, tokens,
grants, retries, the log), `tests/mcp-access-scope.test.ts` (the storage guard),
`tests/mcp-server-routes.test.ts` (protocol, hostile input),
`tests/mcp-official-client.test.ts` (the official MCP client over HTTP),
`tests/mcp-connected-apps.dom.test.tsx` (Connected apps, the Connect screen).
*Live checks (deployed app or the isolated stack, smoke account):*
`npx tsx tests/live-mcp-check.ts` (API: OAuth, permissions, retries, isolation,
the log), `npx tsx tests/live-mcp-profiles-check.ts` (profile limit, cascade),
`npx tsx tests/live-mcp-oauth-ui-check.ts` (real browser, desktop and phone).

**M1. No second implementation.** An MCP tool IS a chat tool
(`buildMcpCatalog` over `TOOL_DEFINITIONS`), run by `runToolDirect`:
validated, split per food (11a), read before and after (L2), in the action
ledger. Never read or write a record in the MCP files. A chat tool that only
drives Portol's screens or its chat's memory is in `MCP_EXCLUDED_TOOLS`. Keys
starting with `__` are chat's context and are never accepted from outside. A
create answered with the record that already existed (`deduped`) leaves no
ledger row and is logged as nothing new.
**M2. A credential lives in the Authorization header and nowhere else.**
`/api/mcp` is opened only by a personal API key (`portol_key_…`) or an OAuth
access token (`portol_at_…`) — never an app session, a refresh token or a code.
There is no `/api/mcp/<anything>` route and a credential in a query string is
refused (2026-11-30: the first version took a key in the address; it was
removed before release). Only SHA-256 hashes are stored, in the preference
`mcp_connections` (the generic preferences route refuses it), read with
`getPreferenceStrict`: a failed read is a 503 and never an empty row written
back (Rules 6, 7). A credential is shown once and kept in no cache or browser
storage; text that could carry one is passed through `redactMcpTokens` before
it is logged. The management routes (`/api/connected-apps`,
`/api/oauth/approve`) take an app session only: a connection cannot mint,
widen or revoke a connection.
**M3. OAuth is the standard flow, and the person is the check.** Discovery
(RFC 9728, RFC 8414), open stateless registration (`encodeOAuthClient`: the
client id carries the name and redirect URIs; public clients only), PKCE S256
required, one-use codes (a replayed code closes what it made), rotating
refresh tokens (reuse after the grace closes the connection). A redirect URI
is https, http on this device, or a native app's scheme in reverse-domain
form or on the short known list (`validRedirectUri`; never a denylist) and
must be one the client registered (`redirectUriMatches`); an invalid request
never sends the person anywhere. The Connect screen (`/oauth/authorize`, a
PATH: `main.tsx` does not promote it to a hash route) shows the app's name and
WHERE access goes, defaults to read only, and writes nothing until Allow
(Rule 3). The public token endpoints are in `READONLY_POST_PATHS`: with no
user on the request a "write" would clear every account's caches.
**M4. The grant is checked before the tool runs AND held at the storage
layer, by what is actually read and written.** A grant
(`shared/mcp-permissions.ts`) is a level per category (none / read / write /
full; EIGHT categories — "Health & trackers" is one: trackers, medications,
habits and goals share a table, tools and de-duplication, and three
verification rounds each crossed a line drawn between Health and Trackers; do
not split them again without separating the storage) and "all" or a list of profiles; anything not understood grants
nothing (`sanitizeGrant`). Before the tool runs, `grantAllowsTool` needs the
level on EVERY category the call names; a tool nobody placed is cross-category
(`categoriesForCall`; the guard test fails until a new chat tool is placed);
`portol_run_tool` is held to the same check. **A tool's name is not what it
touches**: inside `runWithMcpAccess` the storage proxy (`guardStorageMethod`,
`server/mcp-access.ts`) places every write by its noun
(`categoryForWriteNoun`: a profile by its STORED type, a tracker by its kind;
a noun nobody placed needs every category) and refuses one the grant does not
allow, filters out rows of categories it may not read
(`categoryForReadMethod`; the kind is the METHOD's, never guessed from a row's
shape), and refuses every write of a read-only call. A profile-limited
connection gets `MCP_PROFILE_SCOPED_TOOLS` only, with reads filtered and
writes checked the same way; it fails closed. (2026-11-30, the independent
verifier, before release: a People-only connection changed a loan's balance by
calling it "the <name>"; `create_profile` with type "family" stored an asset;
a Tasks-only connection checked in a habit through `complete_task`; an
Assets-only one read a loan's balance; a Trackers-only one logged a dose.)
A write that RETURNS a row already there (a create that reuses a same-named
tracker or profile) returns it only if the grant could read it; a record is
filed only under profiles the grant can read; a debt's figures on any profile
are a Finance write; an update to a removing status, a full refund and
un-completing a habit need full access (`isDestructiveCall`).
A write is held to what the row IS and what the write would LEAVE
(`assertCategoryWrite`): a second verification round re-typed a person it had
created into a loan, and gave a workout tracker a medication's fields. Any new
field that decides a row's category must be read from the patch there too.
There is no typed user message here, so chat's checks on the person's own
words (delete intent, Rule 13) do not run: the grant stands in. Never default
a new connection above read. A new storage write noun is placed in
`WRITE_NOUN_RULES` or it needs everything.
**M5. Everything a connection does is in the activity log**
(`recordMcpActivity` → `audit_log`, source `mcp`): read / create / modify /
delete, with ok / replayed / denied / error, shortened arguments
(`summarizeArgs`: long text is only its length) and no credential. Connection
events (connected, key created, permissions changed, revoked), a tool search
and a call to a tool that does not exist are entries too.
`POST /api/audit-log` cannot write that source. A failed log read is an error
with a retry, never "nothing yet" (Rule 7).
**M6. A retried write writes nothing twice (Rule 2, I14).** A write is named by
`idempotency_key`, else by session id + JSON-RPC id; the name, tool and
arguments make an operation id whose ledger row answers the retry, under a
per-account lock so two copies arriving together take turns
(`server/mcp-routes.ts`). A different key is always another write. Without a
session or a key nothing is assumed, a failed write is not remembered, and a
key that cannot be used is an error (`INVALID_IDEMPOTENCY_KEY`), never dropped.
**M7. A read moves nothing; a write is seen everywhere.** `/api/mcp` is a
conditional write path (`isConditionalWritePath`): a clean write journal bumps
no version; a dirty one gets the full barrier, so open screens follow
(Rule 2, I9). A checked credential is cached for `MCP_AUTH_TTL_MS` (10 s) per
instance: revocation and permission changes take effect within seconds.
**M8. Bounded.** About sixty tools are listed (`MCP_CORE_TOOLS`); the rest are
behind `portol_find_tools` / `portol_run_tool`, or `?tools=all`. A result is
cut at `MCP_CHARACTER_LIMIT` and says so. 120 requests a minute per
connection; 20 connections an account. An internal error's message is never
sent outside.
**M9. Say only what was verified.** `docs/MCP_SERVER.md` lists each client as
verified (it was run) or not verified. Do not move a client to verified from
its documentation.
**M10. An app asked to show a document is handed its picture** (owner,
2026-12-01: "when I asked for my drivers license it just extracted the data.
It didn't actually pull up the photo"). `portol_retrieve_document` (listed;
`documentId` takes the exact one `search_documents` found) answers with the
details as text, the stored picture as an MCP `image` block and a link that
opens the original in Portol (`documentResult`, `server/mcp-server.ts`). The
picture is the chat tool's own read (`retrieve_document` with the SERVER-side
option `includeDocumentFile` of `runToolDirect`, carried as a Symbol on the
input — no JSON an outside caller or a model sends can set it), through
`storage.getDocumentFile`, so
the grant's Documents permission and the storage guard decide (M4). It is
sized for a model (`imageForModel`, `server/document-image.ts`: upright, at
most 1568 px, JPEG, under `MODEL_IMAGE_MAX_BYTES`), never inside the text
(M8 would cut it), and a file that is not a picture, is missing or cannot be
read is SAID with the link — never an empty or broken image (Rule 7). Only
what the decoder DECODES is a picture: bytes that are not an image under an
image label (HTML, a PDF, SVG markup) are refused, never forwarded; the
dimensions are read first and anything over `MODEL_IMAGE_MAX_PIXELS` is
refused undecoded (a 2 MB "16383×16383" file took 2.5 GB to decode). A
`documentId` that is sent but is not an id names no document — never "the best
match instead". An entry's text is cleaned for the database (`loggableText`):
a NUL in an argument once made the call vanish from the activity log (M5).
Chat is unchanged: its screen fetches the file itself.
*Guard:* `tests/mcp-document-picture.test.ts`; live: `tests/live-mcp-check.ts`.
**M11. Documents are DRAWN in the conversation by a host that renders MCP
Apps** (owner, 2026-12-01, a screenshot of Claude on a phone: the model had
read the address off the licence photo and the chat showed only text — "it's
not showing the actual photo"). A tool's `image` block reaches the model;
Claude does not draw it for the person. `portol_retrieve_document` therefore
names a view (`_meta.ui.resourceUri` and the older `ui/resourceUri`,
`documentViewToolMeta`), the server declares `resources` and answers
`resources/read` for `ui://portol/document-viewer` with ONE fixed page
(`documentViewHtml`, `server/mcp-document-view.ts`, mime
`text/html;profile=mcp-app`). The page holds no data and loads nothing from
the network; the only values set when it is served are this deployment's own
https origin and the tool's name. It never writes a value into markup (names,
kinds and dates as `textContent`; a picture only from an `image` block checked
as base64 of a known picture type), listens only to the frame that hosts it
(`event.source`), completes the host's handshake (`ui/initialize` →
`ui/notifications/initialized`), asks for its height (`size-changed`: a frame
with none is invisible) and bounds every wait. A host without MCP Apps ignores
all of it. Add a view for another tool the same way: a fixed page, never
markup built from a record or a model.
**M12. The viewer shows what the tool was allowed to read, and nothing has an
address** (owner, 2026-12-01: "a universal document viewer … authenticated,
profile-specific … Do not expose permanent public URLs"). Photos and IDs; a
PDF ONE PAGE AT A TIME (`pdfPageForModel`, `server/document-image.ts`: pdf.js
on a native canvas, outside the bundle with trace hints in `api/ai.js`, its
fonts copied beside the chunks by `script/build-vercel.ts`; without them the
page is "not available", never a blank sheet). **A PDF is somebody else's
program, so it is never drawn in the server's own process**: the page is
drawn by a separate `node` process (`PDF_CHILD`, handed the bytes on stdin and
NONE of the server's environment) that the server kills past
`PDF_RENDER_TIMEOUT_MS` or `PDF_RENDER_MEMORY_LIMIT`, one page at a time per
instance. (Independent verification, 2026-12-01, before release: a 663-byte
PDF whose drawing calls itself held the server's event loop for ten minutes —
no timer could fire to stop it — and an 11 KB one inflated to gigabytes.)
What comes back is checked like any file (a JPEG by its first bytes), and a
page whose image was left out for its size says so (`incomplete`). Never move
pdf.js, or any other parser of a stored file that can loop, back in-process; several documents (`documentIds`, or `max` with a query;
at most `DOCUMENT_VIEW_MAX`, pictures smaller when they share an answer, an id
that is no document NAMED in `notFoundIds`); each document's name, kind and
its own dates (`documentViewInfo`, `server/document-view.ts`: the date rules,
plus its other dated fields — never a person's date of birth); Full screen
only where the host offers it (`ui/request-display-mode`); "Open in Portol"
built by the page from Portol's origin and the document's id, opened by the
HOST (`ui/open-link`) — the app then asks the person to sign in. Another page,
or a document at full size, is the view asking the HOST to call the SAME tool:
every picture it ever shows passed the connection's grant. A profile-limited
connection may use the tool (`MCP_PROFILE_SCOPED_TOOLS`): the list it picks
from is already filtered to its profiles, so another person's document is not
found by words, by id or in a list. NO URL to a file is ever returned — not a
signed one, not a short-lived one.
**A document is not the truth about today** (owner, same day: "Do not
automatically change my saved address based on the driver's license. Document
information may be outdated."): `DOCUMENT_CAUTION` rides in the connection's
instructions, the tool's description and every document answer — say what
differs, change a saved field only when the person asks for that change.
*Guards:* `tests/mcp-document-picture.test.ts`. *Simulated host (Chromium, a
sandboxed frame under the spec's default policy — NOT Claude):*
`npx tsx tests/mcp-document-view-browser-check.ts`. *Live (API):*
`tests/live-mcp-check.ts`, `tests/live-mcp-profiles-check.ts`,
`tests/live-mcp-hostile-pdf-check.ts` (the deployed function stops a PDF that
never finishes drawing, and keeps answering other requests meanwhile).
The PDF runtime reaches the function because the build PLACES it
(`api/chunks/pdf-runtime`, `script/build-vercel.ts`): trace hints alone left
it out on the first deploy ("PDF previews are not available on this server").
*Not verified (2026-12-01):* in Claude itself, or any other real client — it
needs the owner's signed-in app. What a client does with `structuredContent`,
`ui/request-display-mode` and a view's own `tools/call` is the client's.
*Not built (2026-12-01):* zoom and pan inside the view; text selection or
search in a PDF; password-protected PDFs; Word, spreadsheet and HEIC-only
files as pictures where the decoder lacks them; more than six documents in one
answer; uploading through MCP.
*Not built (2026-11-30):* Client ID Metadata Documents and confidential
clients; MCP resources and prompts; server-sent notifications; file upload;
profile limits for account-wide data; Claude, ChatGPT, Cursor and VS Code were
not run against it (they need signed-in accounts or a desktop).

## Bank sync rules (Claude copies the bank's rows; Portol computes everything derived)

Owner, 2026-12-05: "somewhere on the finance page … there should be a button
… it will change all the financial calculations", with the plan "Portol Bank
Sync via Claude". Bank setup is an option in **Settings → Connections** and nowhere else
(owner, 2026-12-06, a screenshot of the cards filling the Finance tab: "This
should be an option in the settings. It should not show up in the finance
tab"): the connect card and the sync card sit there; the Finance page draws no
bank setup at all. There,
the **Sync from bank** card (`BankSyncCard`,
`client/src/components/finance/BankSyncCard.tsx`) opens a Claude chat with a
fixed prompt (`BANK_SYNC_PROMPT`, `claudeChatUrl`); Claude reads the bank
through the person's own bank connector and writes through three MCP tools.
Read these before touching `shared/bank-sync.ts`, `server/bank-sync.ts`, the
bank-sync tools in `server/finance-ai-tools.ts` or the card.
*Guards:* `tests/bank-sync-rules.test.ts` (the pure rules),
`tests/bank-sync-flow.test.ts` (whole syncs over the real import engine, and a
Finance-only connection), `tests/bank-sync-mcp-door.test.ts` (the tools through
`runToolDirect`), `tests/bank-sync-card.dom.test.tsx` (the card),
`tests/finance-bank-setup-in-settings.test.ts` (setup is in Settings, not on Finance).

**BS1. Three tools, outside apps only.** `finance_sync_state` (read: what is
stored and where the next pull starts), `import_accounts` (starts a sync run,
returns `sync_run_id`), `import_transactions` (at most `BANK_SYNC_MAX_ROWS` a
call; `final: true` closes the run). They are chat tools (M1) in
`MCP_CORE_TOOLS`, Finance for permissions (M4), and are filtered out of
Portol's OWN chat tool list (`BANK_SYNC_TOOL_NAMES`): its model has no bank to
read. The sync is started only by the person's tap; nothing schedules one.
**BS2. A row is stored whole or refused.** `normalizeBankTransaction` /
`normalizeBankAccount`: a row with no id, account, date or amount is rejected
BY NAME in `rejected_reasons` — never stored with a blank filled in, never
read as zero. Money is taken in dollars (`amount`) or cents (`amount_cents`)
and converted here; the model multiplies nothing. Only the last four digits of
an account number are kept, whatever was sent.
**BS3. One sign convention.** `financial_*` rows are integer cents, money INTO
the account positive, what is owed negative. The bank's connector is the
opposite (a purchase is positive): the sign is turned on the way in, the bank's
own figure is kept in `raw_metadata.bank_amount`, and a stated `direction`
wins over the sign.
**BS4. No second table.** Bank-sync rows live in the Stripe-era tables: the
provider id is stored as `claude_plaid:<id>` in the existing unique columns
(`externalKey`), so the database's own unique indexes make a re-sent row an
UPDATE. One `financial_connections` row per person
(`stripe_account_holder_id = "claude_plaid"`); the Stripe sync and disconnect
skip it. A row remembers the run that first brought it
(`raw_metadata.first_run_id`) and the last one that sent it (`last_run_id`).
**BS5. Pending then posted is one row.** On `final`, a pending row inside the
window, on an account this run covered, that this run did not send again is
deleted (`stalePendingIds`): its charge has posted under a new id, or the hold
was released. The window overlaps the last sync by `BANK_SYNC_OVERLAP_DAYS`;
the first is `BANK_SYNC_FIRST_WINDOW_DAYS`.
**BS6. The option decides whether bank rows count.** Preference
`bank_sync_settings` `{ledger}` (default on; the card's switch). On, each
page's SETTLED spending and income go into the Portol ledger through the
statement-import engine (`addToLedger` → `planImport` / `applyImport`, the
`import-uid:` identity of I14, the A5 / IS8 hooks) — so every Finance figure
reads them through the one cash-flow calculation (IS5), with no bank branch on
any screen. NOT added, and counted in the answer (`planLedgerRows`): pending
rows, transfers and card payments, refunds, loan payments (A4: principal is
not spending), a deposit the bank did not call income, another currency, a row
the person excluded, and a row that IS an entry made by hand (same amount,
within `LEDGER_MATCH_DAYS`, each used once). A charge that is a recurring
bill's payment — ONE bill named in its text, a due date Portol already counts
as paid (A7) within `BILL_MATCH_DAYS`, the amount within
`BILL_MATCH_TOLERANCE` or a variable bill — settles THAT date at the bank's
amount (`matchBillCharge`, `settleBillFromBank`) and is never a second
expense; its expense carries the charge's `import-uid:`. Off, bank rows stay in the bank
list only. A bank balance reaches net worth only for an account the person
linked to a Portol account (Link accounts; `matched_profile_id`), through
`adjustAccountBalance`.
**BS7. Undo takes back exactly one sync.** `undoLastBankSync`
(`POST /api/finance/bank-sync/undo`, two taps — Rule 8): the import batches
tagged with that run (`summary.bankSyncRunId`) are undone by the import
engine's own undo, the bank rows the run FIRST brought are deleted, and the run
is marked `undone`; a late page for it is refused. Rows an earlier sync brought
stay.
**BS8. A bank connected directly is brought up to date when the app opens**
(owner, 2026-12-06: "there's gotta be somewhere where I can connect my bank
account and have it updated automatically. Every time I open my app"). The
connect card (`FinanceConnectionCard`) is in Settings → Connections only. The app asks `POST /api/finance/refresh-on-open` ONCE per signed-in
app load (`refreshBankOnOpen`, `client/src/lib/bank-refresh.ts`; never a
literal write in a mount effect, never a retry or a loop on the answer — I9)
and the SERVER decides: nothing with no bank connected; the bank is asked at
most once per `OPEN_REFRESH_MIN_GAP_MS` (an hour, counted from the last
ATTEMPT — `openRefreshDue`); and the rows the connection has stored — from
this refresh, a manual Refresh, connecting, or the bank's own push between
visits — are added to the Portol ledger by BS6's rules through the same door
(`postConnectedRowsToLedger`, `server/bank-sync.ts`; identity
`import-uid:claude_plaid:bank:<row id>`, so a second open adds nothing). The
connection gives no category, so `storedRowFlags` decides: the person's
correction wins; money out is spending; a deposit is income only when it
reads as pay or names an active income source — any other deposit stays in
the bank list for review. A failed ledger step is `ledgerError` beside the
answer, never "nothing to add" (Rule 7). The route is a conditional write
path: an open that found nothing moves no version.
*Guards:* `tests/bank-connected-ledger.test.ts`, `tests/bank-open-refresh.test.ts`,
`tests/routes-finance-connections.test.ts`, `tests/bank-sync-rules.test.ts`.
**BS9. A recurring bank charge is one of the person's bills** (owner,
2026-12-06, a screenshot of an "Anytime Fitness" card reading "No balance set ·
No due date" after "Save as subscription": "connecting a bank account changes
where the information comes from, not how the application works"). Each charge
the bank repeats (`RecurringList`, `client/src/components/finance/RecurringCharges.tsx`)
is LINKED to a bill the person already has, ADDED as a complete bill, or set
aside — `chargeStatus` (`shared/bank-recurring.ts`),
`POST /api/finance/recurring-links` (`resolveRecurringCharge`,
`server/bank-recurring.ts`). A new bill is written by `createObligation` — the
record every screen reads — with its amount, frequency and a next date that has
not passed (`billDraftFromCharge`), filed under the account holder whatever
dashboard is open; the figures come from the bank's rows, never from the
request. Never POST a bare profile for a bill (that was the empty card).
Linking keeps the bill's own amount, date and history and fills ONLY what it
lacks (`detailsToFill`). The link is one preferences row
(`bank_recurring_links`, refused by the generic preferences route), read
strictly and written under a lock; a link to a deleted bill is no link. A
linked merchant IS that bill when its charge arrives, whatever either is
called (`matchBillCharge` `merchants`): the charge settles the bill's date and
is never a second expense — and the direct connection asks the bill too
(`bankCtx` falls back to `settleBillFromBank`, as the Claude sync did). The
shells the old button left are completed from the bank's charge the next time
the app opens (`repairDetectedBills`: only a bill that button created).
*Guards:* `tests/bank-recurring.test.ts`, `tests/bank-recurring-settle.test.ts`,
`tests/bank-recurring-list.dom.test.tsx`, `tests/routes-finance-connections.test.ts`.
**BS10. The Finance tab says what THIS person's records can support** (owner,
2026-12-06: "The finance tab should be dynamic that it knows your data and
what your link data"; "separate what's known from what's assumed, then look
forward"). `FinanceOutlook` (`client/src/components/finance/FinanceOutlook.tsx`)
draws two cards from `shared/finance-outlook.ts`, each only when its records
exist, never from a list still loading (Rule 7): **Safe to spend**
(`safeToSpend`: checking / savings / cash today − the bills timeline's rows due
before the next pay day − usual everyday spending for those days; no pay day
scheduled → `DEFAULT_HORIZON_DAYS`; under `USUAL_SPEND_MIN_DAYS` of history
nothing is subtracted and the card says so; shown once a cash account exists,
bank or no bank) and **Confirmed by your bank** (`verifiedOutlook`: this
month's money out — the period cash flow's own figure, IS5 — split into
bank-backed (`import-uid:` tag), entered by hand and assumed bills, which add
up to it; a bill assumed paid `CHARGE_GRACE_DAYS` ago with no charge is named;
shown only once a bank row has reached the ledger — never "0% confirmed" for
someone with no bank). Each card opens Breakdown / Sources / Calculation, and
every row in it opens its record. Neither computes a figure another screen
owns (Rule 1); add a card by reading lists the page already holds.
*Guards:* `tests/finance-outlook.test.ts`, `tests/finance-outlook.dom.test.tsx`.
*Not built (2026-12-05):* undoing a sync does not un-pay a bill date or pay
day a bank row confirmed; refunds and loan payments in the Portol ledger; a
net-worth snapshot row on finalize (NW1: history is rebuilt from records); the
bank's credit limit; investment holdings; a second identical charge (same day,
merchant and amount) arriving on a LATER page than its twin is treated by the
import engine as already imported. *Not verified:* a real run in Claude with a
real bank connector, and whether `claude.ai/new?q=` fills the message in each
Claude app (the card also copies the prompt).

## Data and credentials

- This repository is **public**. Never commit a password, token or real
  person's login. Live scripts sign in through `tests/helpers/live-account.ts`
  (env `LIVE_EMAIL`/`LIVE_PASSWORD`, default: the dedicated smoke account).
  *Guard:* `tests/ops-guards.test.ts`.
- Only the smoke account (`tests/smoke/fixture/account.ts`) may be written to
  by tests. Production data of real users is read-only for investigation, and
  only when the owner asks.

## Writing tests

- Prefer a test that renders the real page or drives the real route
  (`tests/helpers/route-harness.ts`) over a test of a helper.
- A negative assertion (`expect(...).toBe(false)` / "not present") must fail
  if the field it reads doesn't exist. Read response shapes through strict
  helpers, not `(x || [])`. A suite that is always red is worse than none:
  fix it or delete it.
- For a bug fix, run the new test against the old code (stash the fix) and
  confirm it fails.
