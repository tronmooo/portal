// Linking a liability to an asset does not by itself make it debt against the
// asset (owner, 2026-12-02: the motorcycle's insurance). shared/asset-relationships
// is the one module that says how each link counts; shared/asset-financials
// carries it to every screen and to chat's get_asset_financials.
import { describe, it, expect } from "vitest";
import {
  addAssetPositions, computeAssetPosition, expensesWithLinkedLiabilities, inferLiabilityLinkKind,
  linkedLiabilityFigures, linkKindFromWords, relationshipKindForLink, roleForLinkKind,
} from "../shared/asset-relationships";
import { computeAssetFinancials } from "../shared/asset-financials";
import { computeDerivedMetrics } from "../shared/overview-compose";

const LOAN = { id: "loan", name: "Motorcycle Loan", type: "liability", type_key: "auto_loan", fields: { balance: 9000, interestRate: 7, _interestRateUnit: "percent", monthlyPayment: 180 } };
const INSURANCE = { id: "ins", name: "Motorcycle Insurance", type: "liability", type_key: "insurance", fields: { amount: 90, frequency: "monthly" } };
// A bill saved with no subtype: what chat often files.
const PLAN = { id: "plan", name: "Harley maintenance plan", type: "liability", type_key: "bill", fields: { amount: 240, monthlyAmount: 240, frequency: "yearly" } };
const byId = new Map([LOAN, INSURANCE, PLAN].map((l) => [l.id, l]));

describe("which relationship a link has", () => {
  it("reads what the liability IS when the link does not say", () => {
    expect(inferLiabilityLinkKind(LOAN)).toBe("financing");
    expect(inferLiabilityLinkKind(INSURANCE)).toBe("operating");
    expect(inferLiabilityLinkKind(PLAN)).toBe("operating");
    expect(inferLiabilityLinkKind({ name: "Boat insurance", type: "liability", fields: {} })).toBe("operating");
    expect(inferLiabilityLinkKind({ name: "Boat loan", type: "liability", fields: {} })).toBe("financing");
    expect(inferLiabilityLinkKind({ name: "Something", type: "liability", fields: { balance: 500 } })).toBe("financing");
  });

  it("the old roles on insurance (production: 'secured_by') are an operating cost; a loan stays financing", () => {
    for (const role of ["collateral", "secured_by", "financed", "improvement", ""]) {
      expect(relationshipKindForLink({ role }, INSURANCE)).toBe("operating");
      expect(relationshipKindForLink({ role }, LOAN)).toBe("financing");
    }
  });

  it("a legacy 'collateral' link on insurance is an operating cost; an explicit role stands", () => {
    expect(relationshipKindForLink({ role: "collateral" }, INSURANCE)).toBe("operating");
    expect(relationshipKindForLink({ role: "collateral" }, LOAN)).toBe("financing");
    expect(relationshipKindForLink({ role: null }, LOAN)).toBe("financing");
    expect(relationshipKindForLink({ role: "operating" }, LOAN)).toBe("operating");
    expect(relationshipKindForLink({ role: "financing" }, INSURANCE)).toBe("financing");
    expect(roleForLinkKind("operating")).toBe("operating");
    expect(roleForLinkKind("financing")).toBe("financing");
  });

  it("reads a relationship the person states, and nothing else", () => {
    expect(linkKindFromWords("treat the warranty as an operating cost")).toBe("operating");
    expect(linkKindFromWords("it's not a debt, it doesn't reduce equity")).toBe("operating");
    expect(linkKindFromWords("the loan is secured by the house")).toBe("financing");
    expect(linkKindFromWords("add insurance for the boat")).toBeNull();
  });

  it("a yearly bill is converted to a month; a loan splits interest from principal", () => {
    expect(linkedLiabilityFigures(PLAN, "operating")).toEqual({ balance: 0, monthlyPayment: 20, monthlyInterest: 0, monthlyPrincipal: 0 });
    const loan = linkedLiabilityFigures(LOAN, "financing");
    expect(loan.balance).toBe(9000);
    expect(loan.monthlyPayment).toBe(180);
    expect(loan.monthlyInterest).toBe(52.5); // 9000 × 7% / 12
    expect(loan.monthlyPrincipal).toBe(127.5);
  });
});

describe("computeAssetPosition", () => {
  const links = [
    { id: "k1", liabilityProfileId: "loan", role: "financing" },
    { id: "k2", liabilityProfileId: "ins", role: "collateral" }, // legacy row
    { id: "k3", liabilityProfileId: "plan", role: "operating" },
  ];

  it("only financing reduces equity; operating costs and interest are costs; principal is neither", () => {
    const p = computeAssetPosition({ marketValue: 12000, links, liabilitiesById: byId, incomeMonthly: 0 });
    expect(p.financingDebt).toBe(9000);
    expect(p.netEquity).toBe(3000); // NOT 12000 − 9000 − insurance
    expect(p.operatingMonthly).toBe(110); // 90 insurance + 20 plan
    expect(p.financingMonthlyPayment).toBe(180);
    expect(p.monthlyCashFlow).toBe(-290); // 0 − 110 − 180
    expect(p.monthlyCostOfOwnership).toBe(162.5); // 110 + 52.50 interest, principal excluded
    expect(p.liabilities.map((l) => [l.name, l.kind, l.explicit])).toEqual([
      ["Motorcycle Loan", "financing", true],
      ["Motorcycle Insurance", "operating", false],
      ["Harley maintenance plan", "operating", true],
    ]);
  });

  it("changing the relationship moves the figure between equity and operating cost", () => {
    const asOperating = computeAssetPosition({ marketValue: 12000, links: [{ liabilityProfileId: "loan", role: "operating" }], liabilitiesById: byId });
    expect(asOperating.financingDebt).toBe(0);
    expect(asOperating.netEquity).toBe(12000);
    expect(asOperating.operatingMonthly).toBe(180);
  });

  it("income adds to cash flow", () => {
    const p = computeAssetPosition({ marketValue: 300000, links: [{ liabilityProfileId: "ins", role: "operating" }], liabilitiesById: byId, incomeMonthly: 2000 });
    expect(p.monthlyCashFlow).toBe(1910);
  });

  it("a liability split across two assets is counted by share, once in total", () => {
    const a = computeAssetPosition({ marketValue: 10000, links: [{ id: "x", liabilityProfileId: "loan", role: "financing", ownershipPercentage: 60 }], liabilitiesById: byId });
    const b = computeAssetPosition({ marketValue: 5000, links: [{ id: "y", liabilityProfileId: "loan", role: "financing", ownershipPercentage: 40 }], liabilitiesById: byId });
    expect(a.financingDebt).toBe(5400);
    expect(b.financingDebt).toBe(3600);
    const both = addAssetPositions([a, b]);
    expect(both.financingDebt).toBe(9000);
    expect(both.netEquity).toBe(6000);
  });

  it("a deleted liability or a duplicate link is not counted", () => {
    const gone = new Map(byId); gone.set("loan", { ...LOAN, deletedAt: "2026-12-01" } as any);
    const p = computeAssetPosition({ marketValue: 1000, links: [{ liabilityProfileId: "loan" }, { liabilityProfileId: "ins" }, { liabilityProfileId: "ins" }], liabilitiesById: gone });
    expect(p.financingDebt).toBe(0);
    expect(p.liabilities).toHaveLength(1);
  });
});

describe("recorded payments of linked liabilities are the asset's costs, once", () => {
  it("an expense found by its liability or its payment tag is attributed; one already on the asset is unchanged", () => {
    const map = new Map([["ins", ["moto"]], ["loan", ["moto"]]]);
    const out = expensesWithLinkedLiabilities([
      { id: "e1", linkedProfiles: ["ins"] },
      { id: "e2", linkedProfiles: ["self"], tags: ["payment-cost:pay-9"] },
      { id: "e3", linkedProfiles: ["moto", "ins"] },
      { id: "e4", linkedProfiles: ["self"] },
    ], map, new Map([["pay-9", "loan"]]));
    expect(out.map((e) => e.linkedProfiles)).toEqual([["ins", "moto"], ["self", "moto"], ["moto", "ins"], ["self"]]);
  });

  it("computeAssetFinancials carries the position and the linked costs", () => {
    const m = computeAssetFinancials({
      assets: [{ id: "moto", name: "Motorcycle", currentValue: 12000, purchasePrice: 12000 }],
      incomes: [], paychecks: [],
      expenses: [
        { id: "e1", amount: 90, date: "2026-11-15", linkedProfiles: ["self"], tags: ["payment:pay-1"] },
        { id: "e2", amount: 52.5, date: "2026-11-20", linkedProfiles: ["self"], tags: ["payment-cost:pay-2"] },
      ],
      liabilityLinks: [
        { id: "k1", liabilityProfileId: "loan", assetProfileId: "moto", role: "financing" },
        { id: "k2", liabilityProfileId: "ins", assetProfileId: "moto", role: "operating" },
      ],
      liabilities: [LOAN, INSURANCE],
      paymentToLiability: new Map([["pay-1", "ins"], ["pay-2", "loan"]]),
      today: "2026-12-02",
    });
    const f = m.get("moto")!;
    expect(f.position.netEquity).toBe(3000);
    expect(f.position.operatingMonthly).toBe(90);
    expect(f.totalPosition.monthlyCashFlow).toBe(-270);
    // The insurance payment and the loan's INTEREST are costs (A4: no principal).
    expect(f.own.costsYear).toBe(142.5);
    // …and the asset's Bills & expenses list is handed the same rows, each
    // naming the liability it came through.
    expect(f.costEntries.map((c) => [c.id, c.amount, c.viaLiabilityName])).toEqual([
      ["e2", 52.5, "Motorcycle Loan"],
      ["e1", 90, "Motorcycle Insurance"],
    ]);
  });
});

describe("the Overview's equity reads financing only", () => {
  const classification: any = { entityClass: "asset" };
  it("insurance linked to an asset is a monthly cost, never 'Estimated equity'", () => {
    const d = computeDerivedMetrics({
      related: [{ id: "ins", name: "Motorcycle Insurance", kind: "insurance", relation: "insurance", fields: { amount: 90, frequency: "monthly" } }],
    } as any, classification, { currentValue: 12000 });
    expect(d.metrics.find((m) => m.semanticKey === "equity")).toBeUndefined();
    expect(d.monthlyCarryingCost).toBe(90);
  });
  it("a financing loan still gives equity", () => {
    const d = computeDerivedMetrics({
      related: [{ id: "loan", name: "Motorcycle Loan", kind: "auto_loan", relation: "financing", fields: { balance: 9000, monthlyPayment: 180 } }],
    } as any, classification, { currentValue: 12000 });
    expect(d.metrics.find((m) => m.semanticKey === "equity")?.value).toBe(3000);
  });
});
