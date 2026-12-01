// The ownership tree under one profile (GET /api/profiles/:id/tree).
//
// The route reads the root with getProfile and then every profile with
// getProfiles: two reads. A profile deleted between them (a cleanup, another
// device, a cascade) is in the first and not the second, and the walk used to
// dereference `profileById.get(root)!` — a TypeError, answered as a 500
// (isolated CI, 2026-11-30: "500 GET /api/profiles/<id>/tree" on a page left
// open while the profile went away). A profile that is gone is a 404, never a
// crash; a child that vanishes mid-walk is simply not listed.

export interface TreeProfile {
  id: string;
  name: string;
  type: string;
  fields: Record<string, any>;
  parentProfileId?: string;
  deletedAt?: string | null;
}

export interface ProfileTreeNode {
  id: string;
  name: string;
  type: string;
  fields: Record<string, any>;
  parentProfileId?: string;
  children: ProfileTreeNode[];
}

/** Hard cap: far deeper than any real ownership chain, stops runaway data. */
export const PROFILE_TREE_MAX_DEPTH = 50;

/**
 * Build the tree under `rootId` from `allProfiles` (the user's list).
 * Returns null when the root is not in the list (deleted since it was read),
 * so the caller answers 404. Cycles (A→B→A) are cut, depth is capped.
 */
export function buildProfileTree(rootId: string, allProfiles: TreeProfile[]): ProfileTreeNode | null {
  const profileById = new Map(allProfiles.map((p) => [p.id, p]));
  const root = profileById.get(rootId);
  if (!root || root.deletedAt) return null;

  // Index parent→children once so the walk is O(N), not O(N²).
  const childIndex = new Map<string, TreeProfile[]>();
  for (const p of allProfiles) {
    if (p.deletedAt) continue;
    const k = p.parentProfileId || "__root__";
    const arr = childIndex.get(k);
    if (arr) arr.push(p); else childIndex.set(k, [p]);
  }

  function walk(p: TreeProfile, visited: Set<string>, depth: number): ProfileTreeNode {
    const node: ProfileTreeNode = {
      id: p.id,
      name: p.name,
      type: p.type,
      fields: p.fields,
      parentProfileId: p.parentProfileId,
      children: [],
    };
    if (depth >= PROFILE_TREE_MAX_DEPTH) return node;
    const nextVisited = new Set(visited);
    nextVisited.add(p.id);
    for (const c of childIndex.get(p.id) || []) {
      if (nextVisited.has(c.id)) continue; // cycle: drop the edge
      node.children.push(walk(c, nextVisited, depth + 1));
    }
    return node;
  }

  return walk(root, new Set(), 0);
}
