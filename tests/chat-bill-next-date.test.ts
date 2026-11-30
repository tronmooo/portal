/**
 * Chat reads a bill the way every screen does (A7): its NEXT date, never the
 * stored date left behind when occurrences elapsed. Until 2026-11-30 chat's
 * bill table said "due July 25" beside a Bills screen saying November 25, and
 * "I paid Netflix" settled the old month.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { billDueForChat } from "../server/ai-engine";
import { shownOccurrenceToPay } from "../shared/bills-timeline";

const netflix = { name: "Netflix", amount: 15.99, frequency: "monthly", status: "active", nextDueDate: "2026-07-25" };

describe("the date chat says for a bill", () => {
  it("a monthly bill whose stored date elapsed reads its next date", () => {
    expect(billDueForChat(netflix, "2026-11-30")).toBe("2026-12-25");
    expect(billDueForChat(netflix, "2026-11-20")).toBe("2026-11-25");
  });
  it("a date that is ahead, a missing date and a one-time bill are left as they are", () => {
    expect(billDueForChat({ ...netflix, nextDueDate: "2026-12-25" }, "2026-11-30")).toBe("2026-12-25");
    expect(billDueForChat({ ...netflix, nextDueDate: "" }, "2026-11-30")).toBe("");
    expect(billDueForChat({ ...netflix, frequency: "once", nextDueDate: "2026-07-25" }, "2026-11-30")).toBe("2026-07-25");
  });
  it("is the same date a plain Pay settles", () => {
    expect(shownOccurrenceToPay(netflix as any, "2026-11-30")).toBe(billDueForChat(netflix, "2026-11-30"));
  });
});

describe("chat's bill doors use it", () => {
  const src = readFileSync(new URL("../server/ai-engine.ts", import.meta.url), "utf8");
  it("no chat listing prints the stored nextDueDate", () => {
    expect(src).not.toMatch(/nextDue: o\.nextDueDate\b/);
    expect(src).not.toMatch(/nextDueDate:o\.nextDueDate\|\|""/);
    expect(src.match(/billDueForChat\(o, getUserToday\(aiUserTimezone\(\)\)\)/g)?.length).toBe(3);
  });
  it("pay_obligation with no date pays the occurrence the lists show", () => {
    const i = src.indexOf('case "pay_obligation"');
    const body = src.slice(i, i + 4000);
    expect(body).toMatch(/shownOccurrenceToPay\(ob as any, getUserToday\(aiUserTimezone\(\)\)\)/);
  });
});
