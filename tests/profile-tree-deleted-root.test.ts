import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { buildProfileTree, PROFILE_TREE_MAX_DEPTH, type TreeProfile } from "../server/profile-tree";

// Isolated CI, 2026-11-30 (Integrity run 46441131222, ui-gaps-b.connected-bank-edit,
// phone): "500 GET /api/profiles/<id>/tree". The route read the root with
// getProfile, then every profile with getProfiles, and walked the list with
// `profileById.get(root)!`: a profile deleted between the two reads crashed
// the walk with a TypeError (500). A profile that is gone is a 404.

const P = (id: string, parentProfileId?: string, extra: Partial<TreeProfile> = {}): TreeProfile =>
  ({ id, name: id.toUpperCase(), type: "asset", fields: {}, parentProfileId, ...extra });

describe("profile tree", () => {
  it("returns null (404) when the root is no longer in the list, instead of throwing", () => {
    expect(() => buildProfileTree("gone", [P("a"), P("b", "a")])).not.toThrow();
    expect(buildProfileTree("gone", [P("a"), P("b", "a")])).toBeNull();
  });

  it("returns null for a root the list carries as deleted", () => {
    expect(buildProfileTree("a", [P("a", undefined, { deletedAt: "2026-11-30T00:00:00Z" })])).toBeNull();
  });

  it("builds the descendants depth-first and leaves deleted children out", () => {
    const tree = buildProfileTree("a", [
      P("a"), P("b", "a"), P("c", "b"), P("d", "a", { deletedAt: "2026-11-30T00:00:00Z" }), P("x"),
    ])!;
    expect(tree.id).toBe("a");
    expect(tree.children.map((c) => c.id)).toEqual(["b"]);
    expect(tree.children[0].children.map((c) => c.id)).toEqual(["c"]);
  });

  it("cuts a cycle instead of recursing forever", () => {
    const tree = buildProfileTree("a", [P("a", "b"), P("b", "a")])!;
    expect(tree.children.map((c) => c.id)).toEqual(["b"]);
    expect(tree.children[0].children).toEqual([]);
  });

  it("caps the depth", () => {
    const list: TreeProfile[] = [P("n0")];
    for (let i = 1; i <= PROFILE_TREE_MAX_DEPTH + 10; i++) list.push(P(`n${i}`, `n${i - 1}`));
    let node = buildProfileTree("n0", list)!;
    let depth = 0;
    while (node.children.length) { node = node.children[0]; depth++; }
    expect(depth).toBe(PROFILE_TREE_MAX_DEPTH);
  });

  it("the route answers a vanished root with 404 through the builder (no non-null walk in routes.ts)", () => {
    const src = readFileSync(new URL("../server/routes.ts", import.meta.url), "utf8");
    const start = src.indexOf('app.get("/api/profiles/:id/tree"');
    expect(start).toBeGreaterThan(-1);
    const body = src.slice(start, src.indexOf("}));", start));
    expect(body).toContain("buildProfileTree(");
    expect(body).toMatch(/if \(!tree\) return res\.status\(404\)/);
    expect(body).not.toMatch(/profileById\.get\([^)]*\)!/);
  });
});
