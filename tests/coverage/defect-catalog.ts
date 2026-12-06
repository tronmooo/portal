// Controlled defects (owner requirement 11: "Validate the effectiveness of tests
// by deliberately introducing controlled defects into an isolated environment
// and confirming that the appropriate tests fail").
//
// Each entry is ONE realistic bug in ONE place — the kind that has shipped
// before (CLAUDE.md names each rule) — and the tests that MUST catch it.
// scripts/coverage/defect-injection.ts applies each in a scratch copy of the
// repository (never this checkout), runs the named tests, and records:
//   caught    — at least one named test failed on an assertion
//   survived  — every named test still passed: the tests do not guard this rule
//   invalid   — the find text is not in the file exactly once, or the clean
//               copy's tests already failed (nothing can be concluded)
// The sampler (`--sample N`) adds random operator mutations inside calculations
// that have unit tests, to measure what the suite misses beyond this list.
//
// To add one: name the rule, quote text that occurs ONCE in the file, write the
// broken version, and list the tests that guard the rule.

export interface ControlledDefect {
  id: string;
  /** The rule it breaks, in the owner's words where there are some. */
  rule: string;
  file: string;
  find: string;
  replace: string;
  /** The calculations it breaks (`<file>#<function>`), for the registry's mutation evidence. */
  targets: string[];
  /** Tests that must fail. */
  mustFail: string[];
}

export const DEFECT_CATALOG: ControlledDefect[] = [
  {
    id: "net-worth.debt-ignores-ownership-share",
    rule: "Rule 1 / NW1: net worth counts each debt at the scope's ownership SHARE of it, not its whole balance",
    file: "shared/net-worth.ts",
    find: "const liabilities = owed.reduce((s, r) => s + r.value, 0);",
    replace: "const liabilities = owed.reduce((s, r) => s + r.grossValue, 0);",
    targets: ["shared/net-worth.ts#computeNetWorth"],
    mustFail: ["tests/net-worth-agreement.test.ts", "tests/net-worth-ownership.test.ts", "tests/integrity-oracle-properties.test.ts"],
  },
  {
    id: "liability.reversal-still-charges-interest",
    rule: "L5: a month's interest is charged once; a reversed payment's interest does not count",
    file: "shared/liability-calc.ts",
    find: '    && p?.paymentType !== "reversal"\n',
    replace: "",
    targets: ["shared/liability-calc.ts#interestChargedInMonth"],
    mustFail: ["tests/liability-interest-once-per-month.test.ts"],
  },
  {
    id: "tasks.today-counted-overdue",
    rule: "O7: Left today = open and due today; Overdue = open and due BEFORE today",
    file: "shared/task-day.ts",
    find: 'if (d < todayISO) return "overdue";',
    replace: 'if (d <= todayISO) return "overdue";',
    targets: ["shared/task-day.ts#classifyTask"],
    mustFail: ["tests/task-day-agreement.dom.test.tsx"],
  },
  {
    id: "autopay.records-before-due-day",
    rule: "A1: Auto Pay records on the due day, never before",
    file: "shared/autopay.ts",
    find: "    if (effective > today) return null;\n",
    replace: "",
    targets: ["shared/autopay.ts#autopayDueOccurrence"],
    mustFail: ["tests/autopay-liabilities.test.ts", "tests/autopay-scenarios.test.ts"],
  },
  {
    id: "liability.rate-stored-as-fraction",
    rule: "L3: a rate is stored as a percent (6.25), beside its unit marker",
    file: "shared/liability-fields.ts",
    find: 'return { interestRate: Math.round(n * 1e6) / 1e6, [RATE_UNIT_KEY]: "percent" };',
    replace: 'return { interestRate: Math.round(n * 1e6) / 1e8, [RATE_UNIT_KEY]: "percent" };',
    targets: ["shared/liability-fields.ts#storedRateFields"],
    mustFail: ["tests/liability-rate-unit.test.ts"],
  },
  {
    id: "cash-flow.first-day-excluded",
    rule: "IS5: money counts on its day, over the period picked — the period's first day included",
    file: "shared/cash-flow-period.ts",
    find: "const inRange = (d: string | null) => !!d && d >= start && d <= last;",
    replace: "const inRange = (d: string | null) => !!d && d > start && d <= last;",
    targets: ["shared/cash-flow-period.ts#cashFlowBetween"],
    mustFail: ["tests/month-cash-flow.dom.test.tsx", "tests/asset-purchase-payment.test.ts"],
  },
  {
    id: "nutrition.two-foods-one-entry",
    rule: "11a: one food = one entry ('a banana and a doughnut' = two)",
    file: "shared/food-split.ts",
    find: "  if (parts.length < 2) return [whole];\n",
    replace: "  if (parts.length < 3) return [whole];\n",
    targets: ["shared/food-split.ts#splitSeparateFoods"],
    mustFail: ["tests/one-food-one-entry.test.ts"],
  },
];
