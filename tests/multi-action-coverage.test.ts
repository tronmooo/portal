// "Add my motorcycle, the loan, the insurance and an oil change every 3
// months" is four parts, each checked against what completed (owner,
// 2026-12-02: only the asset was created and the reply called it done).
import { describe, it, expect } from "vitest";
import { missingAssetParts, missingAssetPartsInstruction, missingAssetPartsReply, requestedAssetParts, type CoverageCall } from "../shared/multi-action-coverage";
import { detectRecurrenceFreq, parseRecurrence, advance } from "../shared/recurrence";

const MSG = "I bought a 2024 Harley motorcycle for $14,000. I financed $10,000 at 6.9% for 48 months, the insurance is $95 a month, and remind me to change the oil every 3 months.";

const asset: CoverageCall = { tool: "create_profile", input: { name: "2024 Harley Motorcycle", type: "vehicle" }, result: { id: "m", name: "2024 Harley Motorcycle", type: "vehicle" } };
const loan: CoverageCall = { tool: "create_liability", input: { name: "Harley Loan", subtype: "auto_loan", linkAssetName: "Harley" }, result: { id: "l", name: "Harley Loan", linkedAsset: { name: "2024 Harley Motorcycle", relationship: "financing" } } };
const insurance: CoverageCall = { tool: "create_obligation", input: { name: "Motorcycle Insurance", amount: 95, frequency: "monthly", category: "insurance", forAsset: "Harley" }, result: { id: "i", name: "Motorcycle Insurance", linkedAsset: { name: "2024 Harley Motorcycle", relationship: "operating" } } };
const oil: CoverageCall = { tool: "create_task", input: { title: "Change the oil", recurrence: "quarterly", forProfile: "Harley" }, result: { id: "t", title: "Change the oil", tags: ["recur:every-3-months"] } };

describe("requestedAssetParts", () => {
  it("reads the owner's four-part message", () => {
    expect(requestedAssetParts(MSG).map((p) => p.kind)).toEqual(["asset", "financing", "insurance", "recurring_task"]);
  });
  it("a single request is not a bundle; a question is not a request", () => {
    expect(requestedAssetParts("I bought a new car")).toEqual([]);
    expect(requestedAssetParts("What is my car worth?")).toEqual([]);
    expect(requestedAssetParts("Log a $40 lunch")).toEqual([]);
  });
  it("insurance for an existing asset still asks for the link", () => {
    const parts = requestedAssetParts("Add $120/month insurance for my boat and a winterize task every year");
    expect(parts.map((p) => p.kind)).toEqual(["asset", "insurance", "recurring_task"]);
  });
});

describe("missingAssetParts", () => {
  const parts = requestedAssetParts(MSG);
  it("only the asset created → the loan, the insurance and the task are missing", () => {
    const gaps = missingAssetParts(parts, [asset]);
    expect(gaps.map((g) => `${g.part.kind}:${g.reason}`)).toEqual(["financing:not_done", "insurance:not_done", "recurring_task:not_done"]);
    const text = missingAssetPartsInstruction(gaps);
    expect(text).toMatch(/create_liability/);
    expect(text).toMatch(/forAsset/);
    expect(text).toMatch(/quarterly/);
    expect(missingAssetPartsReply(gaps)).toMatch(/^Not done yet: the financing \(loan\) was not set up; the insurance was not set up; the recurring task \(change the oil\) was not set up/);
  });
  it("a bill saved but not linked to the asset is a gap (the screenshot's insurance)", () => {
    const unlinked: CoverageCall = { ...insurance, input: { ...insurance.input, forAsset: undefined }, result: { id: "i", name: "Motorcycle Insurance" } };
    const gaps = missingAssetParts(parts, [asset, loan, unlinked, oil]);
    expect(gaps.map((g) => `${g.part.kind}:${g.reason}`)).toEqual(["insurance:not_linked"]);
    expect(missingAssetPartsInstruction(gaps)).toMatch(/link_liability_asset\(relationship:'operating'\)/);
  });
  it("a link made afterwards closes the gap", () => {
    const unlinked: CoverageCall = { ...insurance, result: { id: "i", name: "Motorcycle Insurance" } };
    const link: CoverageCall = { tool: "link_liability_asset", input: { liabilityName: "Motorcycle Insurance", assetName: "Harley", relationship: "operating" }, result: { result: { liabilityName: "Motorcycle Insurance", relationship: "operating" } } };
    expect(missingAssetParts(parts, [asset, loan, unlinked, oil, link])).toEqual([]);
  });
  it("a call that errored is not a completion", () => {
    const failed: CoverageCall = { ...loan, result: { error: "boom" } };
    expect(missingAssetParts(parts, [asset, failed, insurance, oil]).map((g) => g.part.kind)).toEqual(["financing"]);
  });
  it("everything done → nothing missing", () => {
    expect(missingAssetParts(parts, [asset, loan, insurance, oil])).toEqual([]);
  });
});

describe("a task can repeat every N months", () => {
  it("'every 3 months' and 'quarterly' are a three-month series", () => {
    expect(detectRecurrenceFreq("Change the oil every 3 months")).toBe("every-3-months");
    expect(detectRecurrenceFreq("quarterly Change the oil")).toBe("every-3-months");
    expect(detectRecurrenceFreq("every-6-months Service")).toBe("every-6-months");
    expect(detectRecurrenceFreq("every 12 months")).toBe("yearly");
    const rule = parseRecurrence(["recur:every-3-months"]);
    expect(advance("2026-12-15", rule)).toBe("2027-03-15");
  });
});
