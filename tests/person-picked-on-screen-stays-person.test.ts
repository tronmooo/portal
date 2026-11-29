// A person picked on a screen is a person, whatever the name. The create
// route re-typed every "person" whose NAME did not read as a person's: a
// person called "Mercedes" became a vehicle, one with "desktop" in the name an
// asset (integrity run ui-gaps-c.person-create, isolated stack, 2026-11-28).
// The name check stays for requests that pick no people registry type (chat's
// guesses and bare calls). Real route, fake storage.
import { describe, it, expect, afterEach } from "vitest";
import { startHarness, type Harness } from "./helpers/route-harness";
import { resolveProfileTypeForCreate } from "../shared/domain/entity-types";

let h: Harness | undefined;
afterEach(async () => { await h?.close(); h = undefined; });

describe("POST /api/profiles keeps a person chosen from the people types", () => {
  it("\"Mercedes\" picked as a Person is stored as a person", async () => {
    h = await startHarness();
    const r = await h.api("POST", "/api/profiles", { type: "person", type_key: "person", name: "Mercedes", fields: { full_name: "Mercedes", relationship: "Friend" } });
    expect(r.status).toBeLessThan(300);
    expect(h.db.profiles.find((p: any) => p.name === "Mercedes")?.type).toBe("person");
  });
  it("a person-typed request that names no people registry type still gets the name check", async () => {
    h = await startHarness();
    await h.api("POST", "/api/profiles", { type: "person", name: "Mercedes" });
    expect(h.db.profiles.find((p: any) => p.name === "Mercedes")?.type).toBe("vehicle");
  });
});

describe("resolveProfileTypeForCreate", () => {
  it("an explicit people registry type wins; a mismatched one does not", () => {
    expect(resolveProfileTypeForCreate("IG1 desktop Avery", "person", "person")).toBe("person");
    expect(resolveProfileTypeForCreate("Biscuit the toaster", "pet", "pet")).toBe("pet");
    expect(resolveProfileTypeForCreate("Mercedes", "person", "vehicle")).toBe("vehicle");
    expect(resolveProfileTypeForCreate("Mercedes", "pet", "person")).toBe("vehicle");
    expect(resolveProfileTypeForCreate("Jane Doe", "person")).toBe("person");
  });
});
