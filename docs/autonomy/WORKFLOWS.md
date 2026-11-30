# Generated user workflows

Realistic workflows the audits invent and run (docs/autonomy/README.md, "Deep
integrity audit"). One line each: id · domains · steps · last result (date,
commit) · scenario file if kept. Newest first.

- chat.fresh-after-edit-task · Tasks, AI Chat · task created, due date moved on its screen's request, chat asked; deleted, asked; restored, asked · pass 2026-11-30 (0bd1bd8): chat answered 2026-12-23, NONE, 2026-12-23 · tests/integrity/scenarios/audit-freshness.ts
- chat.fresh-after-edit-expense · Finance, AI Chat · expense 41.25 edited to 67.80, chat asked; deleted, asked; restored, asked · pass 2026-11-30 (0bd1bd8): $67.80, NONE, $67.80 · tests/integrity/scenarios/audit-freshness.ts
- re-run of issue 87's failures on production, desktop + phone (browser.written-elsewhere, ui-records.note, ui-profiles.asset-delete, equivalence.event, chat.create-edit-delete, sync.other-device-reload-and-open, ui-chat.send-message, browser.habit-and-journal) · 2026-11-30 (0bd1bd8, seed 20787): 7 pass, 1 fail (ui-profiles.asset-delete, phone: net worth fell by 81,500 for a 2,525 asset); the same scenario passed on an immediate re-run · OPEN_ISSUES.md 7
