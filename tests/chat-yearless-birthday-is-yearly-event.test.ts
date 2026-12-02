// "Robin's birthday is on December 22" — the model called update_profile with
// birthday "December 22": saved as text, "Saved" in the reply, and no yearly
// event as the Birthday form (and create_event) make (equivalence.event on the
// preview, 2026-11-29, one run in two). Drives the REAL dispatcher with the
// call the model made, against an in-memory store.
import { describe, it, expect, beforeEach, vi } from "vitest";

const SELF = { id: "p-self", name: "Tester", type: "self", fields: {}, tags: [], notes: "" };
const db = { profiles: [] as any[], events: [] as any[], profileWrites: [] as any[] };

vi.mock("../server/storage", () => {
  const impl: Record<string, any> = {
    _timezone: "America/New_York",
    getProfiles: async () => db.profiles,
    getProfile: async (id: string) => db.profiles.find((p) => p.id === id),
    getSelfProfile: async () => SELF,
    getPreference: async () => null,
    getEvents: async () => db.events,
    wouldCreateCycle: async () => false,
    updateProfile: async (id: string, patch: any) => { db.profileWrites.push({ id, patch }); const p = db.profiles.find((x) => x.id === id); if (patch.fields) p.fields = { ...p.fields, ...patch.fields }; return p; },
    createEvent: async (d: any) => { const r = { id: `ev${db.events.length + 1}`.padEnd(8, "0") + "-0000-4000-8000-000000000000", createdAt: new Date().toISOString(), ...d }; db.events.push(r); return r; },
  };
  const storage = strictDouble(impl, { name: "chat-yearless-birthday-is-yearly-event", empty: ["getDetailDefinitions"], noop: ["linkProfileTo"] /* ignored writes, not what this file asserts: linkProfileTo is the owner junction row */ });
  return { storage };
});
vi.mock("@anthropic-ai/sdk", () => ({ default: class { messages = { create: async () => ({ content: [] }) }; } }));

let executeTool: (name: string, input: any, userId?: string) => Promise<any>;
beforeEach(async () => {
  db.profiles = [SELF, { id: "p-robin", name: "Robin K", type: "person", fields: { relationship: "friend" }, tags: [], notes: "" }];
  db.events = []; db.profileWrites = [];
  ({ executeTool } = await import("../server/ai-engine"));
});

describe("a birthday with no year, sent to update_profile", () => {
  it("becomes Robin's yearly birthday event, and no yearless text lands on the profile", async () => {
    await executeTool("update_profile", { name: "Robin K", changes: { fields: { birthday: "December 22" } }, __userMessage: "Robin K's birthday is on December 22." }, "u1");
    const ev = db.events.filter((e) => /birthday/i.test(e.title));
    expect(ev.length).toBe(1);
    expect(ev[0].date.slice(5)).toBe("12-22");
    expect(ev[0].recurrence).toBe("yearly");
    expect(ev[0].allDay).toBe(true);
    expect(ev[0].linkedProfiles).toEqual(["p-robin"]);
    expect(db.profiles.find((p) => p.id === "p-robin").fields.birthday).toBeUndefined();
  });

  it("a date of birth WITH a year stays on the profile, and makes no event", async () => {
    await executeTool("update_profile", { name: "Robin K", changes: { fields: { birthday: "1990-12-22" } }, __userMessage: "Robin K was born on December 22, 1990." }, "u1");
    expect(db.events.length).toBe(0);
    const f = db.profiles.find((p) => p.id === "p-robin").fields;
    expect(f.birthday ?? f.dateOfBirth).toBe("1990-12-22");
  });

  it("other fields in the same update are still saved", async () => {
    await executeTool("update_profile", { name: "Robin K", changes: { fields: { birthday: "Dec 22", nickname: "Robbie" } }, __userMessage: "Robin K's birthday is Dec 22 and goes by Robbie." }, "u1");
    expect(db.events.filter((e) => /birthday/i.test(e.title)).length).toBe(1);
    expect(db.profiles.find((p) => p.id === "p-robin").fields.nickname).toBe("Robbie");
  });
});

describe("both doors in one turn", () => {
  it("update_profile then create_event for the same birthday leave ONE yearly event", async () => {
    await executeTool("update_profile", { name: "Robin K", changes: { fields: { birthday: "December 22" } }, __userMessage: "Robin K's birthday is on December 22." }, "u1");
    const date = db.events[0]?.date;
    await executeTool("create_event", { title: "🎂 Robin K's Birthday", date, recurrence: "yearly", allDay: true, forProfile: "Robin K", __userMessage: "Robin K's birthday is on December 22." }, "u1");
    expect(db.events.filter((e) => /birthday/i.test(e.title)).length).toBe(1);
  });
  it("they share an interference key, so one model round runs them in turn", async () => {
    const { toolInterferenceKey } = await import("../server/ai-engine");
    const a = toolInterferenceKey({ id: "1", name: "update_profile", input: { name: "Robin K", changes: { fields: { birthday: "December 22" } } } });
    const b = toolInterferenceKey({ id: "2", name: "create_event", input: { title: "Robin K's Birthday", date: "2026-12-22" } });
    expect(a).toBe(b);
  });
});
