/**
 * A chat capture whose owner profile does not exist is kept, unowned.
 *
 * Production, 2026-11-23..30: 14 captures were dropped on
 * `captures_owner_profile_id_fkey` — the classifier named an owner that was
 * made up or that the same turn deleted. The user's words must not be lost.
 */
import { describe, it, expect } from "vitest";
import { SupabaseStorage, isCaptureOwnerFkError } from "../server/supabase-storage";

const FK = {
  code: "23503",
  message: 'insert or update on table "captures" violates foreign key constraint "captures_owner_profile_id_fkey"',
};

function storageOver(respond: (payload: any) => { data: any; error: any }) {
  const inserts: any[] = [];
  const supabase = {
    from(table: string) {
      if (table !== "captures") throw new Error(`unexpected table ${table}`);
      return {
        insert(payload: any) {
          inserts.push(payload);
          const answer = respond(payload);
          return { select: () => ({ single: async () => answer }) };
        },
      };
    },
  };
  const s: any = Object.create(SupabaseStorage.prototype);
  s.userId = "22222222-2222-4222-8222-222222222222";
  s.supabase = supabase;
  s._captures = new Map();
  s._capturesTableMissing = false;
  return { s, inserts };
}

describe("createCapture with an owner that does not exist", () => {
  it("retries without the owner and returns the stored row", async () => {
    const { s, inserts } = storageOver((p) => p.owner_profile_id ? { data: null, error: FK } : { data: p, error: null });
    const cap = await s.createCapture({ type: "note", title: "t", rawInput: "delete Bob", ownerProfileId: "gone-profile" });
    expect(inserts).toHaveLength(2);
    expect(inserts[1].owner_profile_id).toBeNull();
    expect(inserts[1].raw_input).toBe("delete Bob");
    expect(inserts[1].metadata.ownerProfileIdNotFound).toBe("gone-profile");
    expect(cap.rawInput).toBe("delete Bob");
    expect(cap.ownerProfileId).toBeNull();
    expect((cap as any).ephemeral).toBeUndefined();
  });

  it("an existing owner is stored as sent, in one insert", async () => {
    const { s, inserts } = storageOver((p) => ({ data: p, error: null }));
    const cap = await s.createCapture({ type: "note", title: "t", rawInput: "hi", ownerProfileId: "p1" });
    expect(inserts).toHaveLength(1);
    expect(cap.ownerProfileId).toBe("p1");
  });

  it("any other insert error still throws (it is not swallowed)", async () => {
    const other = { code: "23503", message: 'violates foreign key constraint "captures_user_id_fkey"' };
    const { s, inserts } = storageOver(() => ({ data: null, error: other }));
    await expect(s.createCapture({ type: "note", title: "t", rawInput: "hi", ownerProfileId: "p1" })).rejects.toBe(other);
    expect(inserts).toHaveLength(1);
  });

  it("recognises only the owner constraint", () => {
    expect(isCaptureOwnerFkError(FK)).toBe(true);
    expect(isCaptureOwnerFkError({ code: "23505", message: "duplicate key" })).toBe(false);
    expect(isCaptureOwnerFkError(null)).toBe(false);
  });
});
