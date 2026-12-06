# Confirmed user-facing defect reports

Owner requirement 19: "For confirmed user-facing failures, record the exact
input, actions performed, expected behavior, actual behavior, affected modules,
customer impact, severity and authentic browser evidence."

One JSON file per confirmed defect, named `<YYYY-MM-DD>-<slug>.json`. The shape
is checked by `tests/coverage-ledger.test.ts` (`validateDefectReport` in
`scripts/coverage/defect-report.ts`). A report is only for a failure that was
REPRODUCED — a suspicion goes in an issue, not here.

```json
{
  "id": "2026-12-05-example-slug",
  "title": "One line, in the user's words",
  "status": "confirmed | fixed",
  "found": "2026-12-05",
  "foundBy": "integrity run seed 42 / live check / owner report / QA pass",
  "commit": "the commit the failure was reproduced on",
  "environment": "isolated | preview | production-smoke-account",
  "input": "the exact text typed, file uploaded or request sent",
  "actions": ["step 1", "step 2"],
  "expected": "what should have happened, and the rule that says so (CLAUDE.md id)",
  "actual": "what happened, quoted from the screen / stored row",
  "affectedModules": ["shared/…", "server/…", "client/src/…"],
  "customerImpact": "what a person would lose or misread",
  "severity": "critical | high | medium | low",
  "evidence": [
    { "kind": "screenshot | video | trace | db-row | api-response", "path": "docs/autonomy/evidence/… (committed) or a CI artifact URL", "capturedWith": "playwright chromium (desktop | touch)" }
  ],
  "regressionTest": "tests/<file>.test.ts — must exist and run in a vitest config",
  "regressionTestName": "the it(...) title that fails before the fix"
}
```

Rules: `evidence` must include at least one item captured by a real browser
(`capturedWith` names it) for a failure the person sees on screen; a status of
`fixed` needs a `regressionTest` that runs (requirement 14 — it then also joins
the permanent ledger, `tests/coverage/regression-ledger.json`).
