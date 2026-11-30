/**
 * Three chat behaviours from the old PR 59, rebuilt on current main
 * (2026-11-30) after a review found them still missing:
 *  1. the grounded summary names a person's profile "profile", never "asset",
 *     and a note "note", never "record";
 *  2. "…, note that …, and his birthday is …" are separate requests;
 *  3. "Journal entry for John: …" names John as the owner even when the model
 *     does not pass forProfile.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { groundedSummary } from "../shared/ai-claim-check";
import { splitIntentClauses } from "../shared/ai-intent";
import { journalOwnerNamedInMessage } from "../shared/capture-target";

describe("grounded summary nouns", () => {
  it("a person's profile is a profile, a note is a note", () => {
    expect(groundedSummary([{ tool: "update_profile", status: "ok", raw: "John Hancock" }])).toBe('Updated profile "John Hancock".');
    expect(groundedSummary([{ tool: "create_note", status: "ok", raw: "Cilantro" }])).toBe('Created note "Cilantro".');
  });
  it("other tools keep their own noun", () => {
    expect(groundedSummary([{ tool: "create_task", status: "ok", raw: "Call John" }])).toBe('Created task "Call John".');
    expect(groundedSummary([{ tool: "revalue_asset", status: "ok", raw: "Honda CR-V" }])).toMatch(/asset "Honda CR-V"\.$/);
  });
});

describe("clause boundaries", () => {
  it('"note that" and "<his> <field> is" start their own clause', () => {
    expect(splitIntentClauses("Remind me to call John tomorrow, note that he hates cilantro, and his birthday is April 7")).toEqual([
      "Remind me to call John tomorrow", "note that he hates cilantro", "his birthday is April 7",
    ]);
  });
  it("does not cut ordinary sentences", () => {
    expect(splitIntentClauses("make a note that the gate code is 4411")).toEqual(["make a note that the gate code is 4411"]);
    expect(splitIntentClauses("I bought mac and cheese")).toEqual(["I bought mac and cheese"]);
    expect(splitIntentClauses("Robert's email is robert@example.com")).toEqual(["Robert's email is robert@example.com"]);
  });
});

describe("a journal entry's owner, read from the message", () => {
  it("names the person in a journal lead", () => {
    expect(journalOwnerNamedInMessage("Journal entry for John: he had a rough day")).toBe("John");
    expect(journalOwnerNamedInMessage("Bob's journal: tired after practice")).toBe("Bob");
    expect(journalOwnerNamedInMessage("write a journal entry for Aunt May: visited today")).toBe("Aunt May");
  });
  it("is null for the writer's own journal, a note, and a mention", () => {
    expect(journalOwnerNamedInMessage("my journal: tired")).toBeNull();
    expect(journalOwnerNamedInMessage("Journal: tired")).toBeNull();
    expect(journalOwnerNamedInMessage("Note for Bob: likes tea")).toBeNull();
    expect(journalOwnerNamedInMessage("For Bob: buy milk")).toBeNull();
    expect(journalOwnerNamedInMessage("I wrote in my journal about John today")).toBeNull();
  });
  it("the journal tool uses it only when the model named nobody, and only for a person or pet with a profile", () => {
    const src = readFileSync(new URL("../server/ai-engine.ts", import.meta.url), "utf8");
    const i = src.indexOf("journalOwnerNamedInMessage((input as any).__userMessage)");
    expect(i).toBeGreaterThan(0);
    const around = src.slice(i - 200, i + 300);
    expect(around).toMatch(/if \(!input\.forProfile\)/);
    expect(around).toMatch(/\["person", "pet"\]\.includes/);
  });
});
