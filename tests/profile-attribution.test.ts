// Universal profile attribution (owner, 2026-12-01): who each part of an AI
// command belongs to is read from the WORDS — "I" is the user, a name is that
// person, "she" is the one clearly identified person, "we/both" is everyone
// identified — never from which dashboard is open. shared/profile-attribution.ts
// is the one reading; these pin its rules.
import { describe, it, expect } from "vitest";
import {
  planAttribution, checkWriteAttribution, attributionDirective, missingAttribution,
  attributionReceipt, isAiAttributionPath, type AttributionProfile,
} from "@shared/profile-attribution";
import { whyNotReported } from "@shared/not-reported";

const SELF: AttributionProfile = { id: "p-self", name: "Poop Pants", type: "self" };
const JANE: AttributionProfile = { id: "p-jane", name: "Jane QA", type: "person", fields: { gender: "female" } };
const MARY: AttributionProfile = { id: "p-mary", name: "Mary", type: "person" };
const BOB: AttributionProfile = { id: "p-bob", name: "Bob", type: "person" };
const REX: AttributionProfile = { id: "p-rex", name: "Rex", type: "pet" };
const WILL: AttributionProfile = { id: "p-will", name: "Will", type: "person" };
const WIFE: AttributionProfile = { id: "p-ann", name: "Ann", type: "person", fields: { relationship: "Wife" } };
const HONDA: AttributionProfile = { id: "p-honda", name: "Honda Civic", type: "vehicle" };
const PROFILES = [SELF, JANE, BOB, REX, WILL, HONDA];

const me = { id: SELF.id, name: SELF.name, isSelf: true };
const jane = { id: JANE.id, name: JANE.name, isSelf: false };
const bob = { id: BOB.id, name: BOB.name, isSelf: false };

const OWNER_EXAMPLE = "Jane and I both ate pizza. She played golf for 30 minutes, and I ran 3 miles. We both drank a bottle of water.";

const owners = (msg: string, profiles = PROFILES, history: any[] = []) =>
  planAttribution({ message: msg, profiles, history }).clauses.map((c) => [c.text, c.ownerIds]);

describe("the owner's example, clause by clause", () => {
  it("reads who did what", () => {
    expect(owners(OWNER_EXAMPLE)).toEqual([
      ["Jane and I both ate pizza", [SELF.id, JANE.id]],
      ["She played golf for 30 minutes", [JANE.id]],
      ["I ran 3 miles", [SELF.id]],
      ["We both drank a bottle of water", [SELF.id, JANE.id]],
    ]);
  });

  it("refuses each write filed under the wrong person, and passes the right ones", () => {
    const plan = planAttribution({ message: OWNER_EXAMPLE, profiles: PROFILES });
    const chk = (input: any, who: any) => checkWriteAttribution(plan, "log_tracker_entry", input, who, PROFILES)?.code ?? null;
    expect(chk({ trackerName: "Nutrition", values: { item: "Pizza" } }, me)).toBeNull();
    expect(chk({ trackerName: "Nutrition", values: { item: "Pizza" } }, jane)).toBeNull();
    expect(chk({ trackerName: "Golf", values: { duration: 30 } }, jane)).toBeNull();
    expect(chk({ trackerName: "Golf", values: { duration: 30 } }, me)).toBe("ATTRIBUTION_MISMATCH");
    expect(chk({ trackerName: "Running", values: { distance: 3 } }, me)).toBeNull();
    expect(chk({ trackerName: "Running", values: { distance: 3 } }, jane)).toBe("ATTRIBUTION_MISMATCH");
    expect(chk({ trackerName: "Hydration", values: { ounces: 16.9 } }, me)).toBeNull();
    expect(chk({ trackerName: "Hydration", values: { ounces: 16.9 } }, jane)).toBeNull();
    // Bob is in nobody's sentence.
    expect(chk({ trackerName: "Golf", values: { duration: 30 } }, bob)).toBe("ATTRIBUTION_MISMATCH");
  });

  it("tells the model the plan, and that the open dashboard never decides", () => {
    const d = attributionDirective(planAttribution({ message: OWNER_EXAMPLE, profiles: PROFILES }))!;
    expect(d).toMatch(/NEVER decides whose record/);
    expect(d).toContain(`"Jane and I both ate pizza" → the user (no forProfile) AND Jane QA (forProfile:"Jane QA") — a SEPARATE entry for EACH person`);
    expect(d).toContain(`"She played golf for 30 minutes" → Jane QA (forProfile:"Jane QA")`);
    expect(d).toContain(`"I ran 3 miles" → the user (no forProfile)`);
    expect(d).toMatch(/say what was recorded for each person/);
  });
});

describe("nobody named: the user, whatever dashboard is open", () => {
  it('"Log Yoga" is the user\'s, and filing it under Jane is refused', () => {
    const plan = planAttribution({ message: "Log Yoga", profiles: PROFILES });
    expect(plan.involvesOthers).toBe(false);
    expect(plan.clauses[0].ownerIds).toEqual([SELF.id]);
    expect(attributionDirective(plan)).toBeNull();
    const v = checkWriteAttribution(plan, "log_tracker_entry", { trackerName: "Yoga" }, jane, PROFILES);
    expect(v?.code).toBe("ATTRIBUTION_MISMATCH");
    expect(v?.error).toMatch(/NO forProfile/);
    // A write that matches no clause at all, for a person nobody named.
    const t = checkWriteAttribution(plan, "create_task", { title: "Something else" }, jane, PROFILES);
    expect(t?.code).toBe("ATTRIBUTION_NOT_NAMED");
    expect(checkWriteAttribution(plan, "log_tracker_entry", { trackerName: "Yoga" }, me, PROFILES)).toBeNull();
  });

  it("a thing as the owner (an expense on the car) is not this check's business", () => {
    const plan = planAttribution({ message: "$40 oil change", profiles: PROFILES });
    expect(checkWriteAttribution(plan, "create_expense", { description: "oil change", forProfile: "Honda Civic" }, null, PROFILES)).toBeNull();
  });
});

describe("explicitly naming someone", () => {
  it('"Log yoga for Jane" and "Add Jane\'s weight" target Jane', () => {
    expect(owners("Log yoga for Jane")).toEqual([["Log yoga for Jane", [JANE.id]]]);
    expect(owners("Add Jane's weight 130")).toEqual([["Add Jane's weight 130", [JANE.id]]]);
  });

  it("a named subject owns its clause; the user's clause stays the user's", () => {
    expect(owners("Bob ran 2 miles and I walked the dog")).toEqual([
      ["Bob ran 2 miles", [BOB.id]],
      ["I walked the dog", [SELF.id]],
    ]);
  });

  it("a known relation is an unambiguous reference; an unknown one is nobody here", () => {
    expect(owners("My wife ran 3 miles", [...PROFILES, WIFE])).toEqual([["My wife ran 3 miles", [WIFE.id]]]);
    const plan = planAttribution({ message: "my wife ran 3 miles", profiles: PROFILES });
    expect(plan.clauses[0].subject).toBe("unprofiled");
    expect(plan.clauses[0].ownerIds).toEqual([]);
  });

  it('a name that is also a word counts only when written as a name ("I will run")', () => {
    expect(owners("I will run tomorrow")).toEqual([["I will run tomorrow", [SELF.id]]]);
    expect(owners("Will ran 2 miles")).toEqual([["Will ran 2 miles", [WILL.id]]]);
  });

  it("an object mention may own a record of it (a pet's pill) without becoming the subject", () => {
    const plan = planAttribution({ message: "I gave Rex his pill", profiles: PROFILES });
    expect(plan.clauses[0].ownerIds).toEqual([SELF.id]);
    expect(plan.clauses[0].mentionedIds).toContain(REX.id);
    expect(checkWriteAttribution(plan, "log_medication_dose", { medicationName: "pill", forProfile: "Rex" }, { id: REX.id, name: "Rex", isSelf: false }, PROFILES)).toBeNull();
  });
});

describe("pronouns", () => {
  it('"she" is the one person identified earlier in the message', () => {
    expect(owners("Jane went hiking. She did 5 miles.")).toEqual([
      ["Jane went hiking", [JANE.id]],
      ["She did 5 miles", [JANE.id]],
    ]);
  });

  it("a gender on record narrows a pronoun; a name never does", () => {
    const bobHe = { ...BOB, fields: { gender: "male" } };
    expect(owners("Jane and Bob went hiking. She did 5 miles.", [SELF, JANE, bobHe])[1]).toEqual(["She did 5 miles", [JANE.id]]);
    // Bob's gender is not recorded: "she" could be either of them, so ask.
    const plan = planAttribution({ message: "Jane and Bob went hiking. She did 5 miles.", profiles: [SELF, JANE, BOB] });
    expect(plan.clauses[1].ambiguous).toBeTruthy();
  });

  it('"she" with nobody in the message is the person the last message named', () => {
    const plan = planAttribution({ message: "She did 20 minutes of yoga", profiles: PROFILES, history: [{ role: "user", content: "How is Jane doing?" }, { role: "assistant", content: "Bob is fine" }] });
    expect(plan.clauses[0].ownerIds).toEqual([JANE.id]);
  });

  it('two people who could be "she": ask, and refuse to save that entry', () => {
    const profiles = [...PROFILES, MARY];
    const plan = planAttribution({ message: "Jane and Mary went out. She played golf for an hour.", profiles });
    const golf = plan.clauses[1];
    expect(golf.ambiguous?.question).toMatch(/Jane QA or Mary/);
    expect(plan.ambiguous).toHaveLength(1);
    expect(attributionDirective(plan)).toMatch(/UNCLEAR\. Do NOT save it\. Ask/);
    const v = checkWriteAttribution(plan, "log_tracker_entry", { trackerName: "Golf", values: { duration: 60 } }, jane, profiles);
    expect(v?.code).toBe("ATTRIBUTION_AMBIGUOUS");
  });

  it('"she" with nobody identified anywhere is a question', () => {
    const plan = planAttribution({ message: "She ran 2 miles", profiles: PROFILES });
    expect(plan.clauses[0].ambiguous).toBeTruthy();
    expect(plan.involvesOthers).toBe(true);
  });

  it('"we" with nobody else identified is just the user', () => {
    expect(owners("We went for a 2 mile walk")).toEqual([["We went for a 2 mile walk", [SELF.id]]]);
  });

  it('"Me and Jane" and "both of us" are groups', () => {
    expect(owners("Me and Jane played tennis for an hour")).toEqual([["Me and Jane played tennis for an hour", [SELF.id, JANE.id]]]);
    expect(owners("Jane came over. Both of us had salad.")[1]).toEqual(["Both of us had salad", [SELF.id, JANE.id]]);
  });
});

describe("coverage and the confirmation", () => {
  it("names a part whose person got nothing, once the turn recorded something", () => {
    const plan = planAttribution({ message: OWNER_EXAMPLE, profiles: PROFILES });
    const writes = [
      { tool: "log_tracker_entry", ownerId: SELF.id, descriptor: "Pizza" },
      { tool: "log_tracker_entry", ownerId: SELF.id, descriptor: "Running" },
    ];
    const gaps = missingAttribution(plan, writes, PROFILES);
    expect(gaps.map((g) => g.clause.text)).toEqual(["She played golf for 30 minutes", "We both drank a bottle of water"]);
    // The shared pizza already has one half: that is the fan-out's to fill.
    expect(gaps.some((g) => /pizza/.test(g.clause.text))).toBe(false);
    expect(missingAttribution(plan, [], PROFILES)).toEqual([]);
  });

  it("says who got what when anyone besides the user got a record", () => {
    const r = attributionReceipt("Logged everything.", [
      { ownerId: SELF.id, label: "Pizza" }, { ownerId: SELF.id, label: "Running" },
      { ownerId: JANE.id, ownerName: "Jane QA", label: "Pizza" }, { ownerId: JANE.id, ownerName: "Jane QA", label: "Golf" },
    ], { id: SELF.id, name: SELF.name });
    expect(r).toBe("Recorded for you: Pizza, Running. For Jane QA: Pizza, Golf.");
    // Only the user's own records: no names needed.
    expect(attributionReceipt("Logged.", [{ ownerId: SELF.id, label: "Yoga" }], { id: SELF.id, name: SELF.name })).toBeNull();
    // The reply already named Jane and nothing was added behind it.
    expect(attributionReceipt("Logged golf for Jane.", [{ ownerId: JANE.id, ownerName: "Jane QA", label: "Golf" }], { id: SELF.id, name: SELF.name })).toBeNull();
    // …unless the server added entries the reply never saw.
    expect(attributionReceipt("Logged golf for Jane.", [{ ownerId: JANE.id, ownerName: "Jane QA", label: "Golf" }], { id: SELF.id, name: SELF.name }, { force: true })).toBe("Recorded for Jane QA: Golf.");
  });
});

describe("the doors", () => {
  it("the chat and scanned labels are AI doors; manual forms are not", () => {
    expect(isAiAttributionPath("/api/chat")).toBe(true);
    expect(isAiAttributionPath("/api/chat?stream=1")).toBe(true);
    expect(isAiAttributionPath("/api/chat/confirm-extraction")).toBe(true);
    expect(isAiAttributionPath("/api/nutrition/log-scan")).toBe(true);
    expect(isAiAttributionPath("/api/expenses")).toBe(false);
    expect(isAiAttributionPath("/api/chatter")).toBe(false);
  });

  it('"She played golf, and I ran" is not only about someone else', () => {
    expect(whyNotReported(OWNER_EXAMPLE, { trackerName: "Running" })).toBeNull();
    // Still: a sentence wholly about someone with no profile is not the user's.
    expect(whyNotReported("My sister spent $200 on shoes", { amount: 200 })).toBe("someone_else");
  });
});
