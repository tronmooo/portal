// Remediation register F71: a chat write is confirmed by READING the record,
// and where the envelope cannot do that the result says so.
//
//  - Every write tool is either read back (TOOL_ENTITY) or on the enumerated
//    list of tools without a read-back, each with its reason. That list may
//    only shrink.
//  - A read-back that could not run is reported as unconfirmed. It used to
//    answer like a confirmed save.
import { describe, it, expect } from "vitest";
import { finalizeToolResult, buildTurnVerifyContext, mappedToolNames, WRITE_TOOLS_WITHOUT_READ_BACK } from "../server/ai-envelope";
import { TOOL_DEFINITIONS, READ_ONLY_TOOLS } from "../server/ai-engine";

const toolNames: string[] = (TOOL_DEFINITIONS as any[]).map((t) => t.name);
const writeTools = toolNames.filter((n) => !READ_ONLY_TOOLS.has(n));
const readBack = new Set(mappedToolNames());
const none = Object.keys(WRITE_TOOLS_WITHOUT_READ_BACK);

/** The size of the no-read-back list when it was first written (2026-12-02). Lower it as tools gain a read-back; never raise it. */
const NO_READ_BACK_CEILING = 45;

describe("every chat write tool is read back, or is named as not read back", () => {
  it("no write tool is in neither list", () => {
    const unplaced = writeTools.filter((n) => !readBack.has(n) && !(n in WRITE_TOOLS_WITHOUT_READ_BACK));
    expect(unplaced, `give these a read-back in TOOL_ENTITY (server/ai-envelope.ts): ${unplaced.join(", ")}`).toEqual([]);
  });
  it("no tool is in both", () => {
    expect(none.filter((n) => readBack.has(n))).toEqual([]);
  });
  it("the no-read-back list names only real tools, each with a reason", () => {
    expect(none.filter((n) => !toolNames.includes(n))).toEqual([]);
    for (const n of none) expect(WRITE_TOOLS_WITHOUT_READ_BACK[n].trim().length, n).toBeGreaterThan(10);
  });
  it("the no-read-back list only shrinks", () => {
    expect(none.length).toBeLessThanOrEqual(NO_READ_BACK_CEILING);
  });
});

const PROFILES = [{ id: "self-1", type: "self", name: "Me" }];
const storageWith = (over: Record<string, any>): any => ({ getProfiles: async () => PROFILES, ...over });
const NOTE = { id: "n1", type: "note", title: "Gate code", content: "4471" };

describe("the note tools are read back like any artifact", () => {
  it("create_note: the stored note confirms the write", async () => {
    const env = await finalizeToolResult("create_note", "create_note", { title: "Gate code" }, { ...NOTE }, buildTurnVerifyContext(storageWith({ getArtifacts: async () => [NOTE] })));
    expect(env.success).toBe(true);
    expect(env.verification.database_record_exists).toBe(true);
    expect(env.verification.read_back).toBeUndefined();
    expect(env.unconfirmed).toBeUndefined();
  });
  it("create_note: a note that is not there on read-back is a FAILED write", async () => {
    const env = await finalizeToolResult("create_note", "create_note", { title: "Gate code" }, { ...NOTE }, buildTurnVerifyContext(storageWith({ getArtifacts: async () => [] })));
    expect(env.success).toBe(false);
    expect(env.verification.database_record_exists).toBe(false);
    expect(String(env.error)).toMatch(/could NOT be confirmed/);
  });
  it("delete_note: a note still listed after the delete is a FAILED delete", async () => {
    const env = await finalizeToolResult("delete_note", "delete_note", { title: "Gate code" }, { success: true, id: "n1", title: "Gate code" }, buildTurnVerifyContext(storageWith({ getArtifacts: async () => [NOTE] })));
    expect(env.success).toBe(false);
    expect(String(env.error)).toMatch(/still exists after the delete/);
  });
  it("update_note: a rename is compared with the NEW title, not reported as landing on another record", async () => {
    const renamed = { ...NOTE, title: "Garage code" };
    const env = await finalizeToolResult("update_note", "update_note", { title: "Gate code", newTitle: "Garage code" }, renamed, buildTurnVerifyContext(storageWith({ getArtifacts: async () => [renamed] })));
    expect(env.success).toBe(true);
    expect(env.verification.requested_name_matches).toBe(true);
  });
});

describe("a read-back that could not run is not a confirmed save", () => {
  it("says the write is unconfirmed, in the result and in words for the reply", async () => {
    const env = await finalizeToolResult("create_note", "create_note", { title: "Gate code" }, { ...NOTE },
      buildTurnVerifyContext(storageWith({ getArtifacts: async () => { throw new Error("database unreachable"); } })));
    expect(env.verification.read_back).toBe("failed");
    expect(env.unconfirmed).toBe(true);
    expect(String(env.note)).toMatch(/NOT confirmed/);
    // Not a failure either: the write most likely landed, and a failure would invite a second write.
    expect(env.success).toBe(true);
    expect(env.verification.database_record_exists).toBeUndefined();
  });
  it("a tool with no read-back says so on its result", async () => {
    const env = await finalizeToolResult("set_budget", "set_budget", { category: "food", amount: 400 }, { success: true, category: "food", amount: 400 }, buildTurnVerifyContext(storageWith({})));
    expect(env.verification.read_back).toBe("none");
    expect(env.unconfirmed).toBeUndefined();
  });
});
