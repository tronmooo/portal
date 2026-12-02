// The one way chat links a liability to an asset (shared/asset-relationships):
// `link_liability_asset`, and `create_liability` / `create_obligation` called
// with `forAsset` ("insurance on my motorcycle", "a loan financing it").
//
// The relationship is the caller's when it names one, else the person's words
// when they say ("it's an operating cost"), else what the liability IS
// (insurance → operating, a loan → financing). A liability already linked to
// the asset is UPDATED to the asked relationship, never linked twice (the
// table is unique on the pair) and never reported as a failure.
//
// The asset is looked up by name. In one model round the asset's own
// create_profile can run beside this call (different interference families),
// so a name that is not on file yet is waited for briefly before anything else
// happens; only then is it created, as the old tool did, so a concurrent create
// never ends with two motorcycles.
import type { IStorage } from "./storage";
import { nameLooselyMatches } from "@shared/name-match";
import { isAssetTabProfile } from "@shared/asset-value";
import {
  inferLiabilityLinkKind, linkKindFromWords, roleForLinkKind, relationshipKindForLink,
  RELATIONSHIP_LABELS, type LiabilityLinkKind,
} from "@shared/asset-relationships";

const NOT_AN_ASSET = new Set(["liability", "loan", "person", "self", "pet", "subscription"]);

export function isLinkableAsset(p: any): boolean {
  if (!p || p.deletedAt) return false;
  if (isAssetTabProfile(p)) return true;
  return !NOT_AN_ASSET.has(String(p.type || "").toLowerCase()) && String(p.type || "").toLowerCase() !== "account";
}

export function findAssetByName(profiles: any[], name: string): any | undefined {
  const want = String(name || "").trim().toLowerCase();
  if (!want) return undefined;
  const assets = profiles.filter(isLinkableAsset);
  return assets.find((p) => String(p.name || "").toLowerCase() === want)
    || assets.find((p) => nameLooselyMatches(p.name, want));
}

/** Wait (bounded) for an asset a concurrent call in the same round is creating. */
export async function awaitAssetByName(storage: IStorage, name: string, opts: { waitMs?: number; stepMs?: number } = {}): Promise<any | undefined> {
  const waitMs = opts.waitMs ?? 4000;
  const stepMs = opts.stepMs ?? 250;
  const started = Date.now();
  for (;;) {
    const hit = findAssetByName(await storage.getProfiles() as any[], name);
    if (hit) return hit;
    if (Date.now() - started >= waitMs) return undefined;
    await new Promise((r) => setTimeout(r, stepMs));
  }
}

export interface AssetLinkOutcome {
  ok: boolean;
  error?: string;
  link?: any;
  asset?: { id: string; name: string };
  kind?: LiabilityLinkKind;
  /** "created" | "updated" (an existing link took the asked relationship) | "unchanged". */
  change?: "created" | "updated" | "unchanged";
  assetCreated?: boolean;
  message?: string;
}

function guessAssetType(name: string): string {
  const looksLikeAddress = /\d/.test(name) && /(street|st|avenue|ave|road|rd|drive|dr|lane|ln|blvd|boulevard|way|ct|court|place|pl|circle|cir|highway|hwy|parkway|pkwy)\b/i.test(name);
  if (looksLikeAddress) return "property";
  if (/(motorcycle|motorbike|harley|ducati|kawasaki|yamaha|suzuki|triumph|scooter|car\b|truck|suv|van\b|tesla|honda|toyota|ford|chevy|chevrolet|jeep|nissan|mazda|bmw|mercedes|audi|hyundai|kia|volvo|subaru|lexus|acura|porsche|civic|corolla|camry|accord|f-?150|silverado|model [sxy3]|boat|rv\b|trailer)/i.test(name)) return "vehicle";
  return "asset";
}

export async function linkLiabilityToAsset(storage: IStorage, input: {
  liability: any;
  assetName?: string | null;
  assetId?: string | null;
  /** "financing" | "operating", or a legacy role; null → inferred. */
  relationship?: string | null;
  /** The person's words, for a relationship they state. */
  words?: string | null;
  ownershipPercentage?: number | null;
  /** Create the asset when it is not on file (after waiting for a concurrent create). */
  createMissing?: boolean;
}): Promise<AssetLinkOutcome> {
  const liability = input.liability;
  if (!liability?.id) return { ok: false, error: "Liability not found." };
  let asset: any;
  let assetCreated = false;
  if (input.assetId) {
    asset = await storage.getProfile(input.assetId);
    if (!asset || !isLinkableAsset(asset)) return { ok: false, error: `No asset with id ${input.assetId}.` };
  } else {
    const name = String(input.assetName || "").trim();
    if (!name) return { ok: false, error: "Name the asset to link." };
    asset = await awaitAssetByName(storage, name);
    if (!asset && input.createMissing) {
      const type = guessAssetType(name);
      asset = await storage.createProfile({ name, type, fields: type === "property" ? { address: name } : {}, tags: [], notes: null } as any);
      assetCreated = true;
    }
    if (!asset) return { ok: false, error: `No asset named "${name}" is on file.` };
  }
  if (asset.id === liability.id) return { ok: false, error: "A liability cannot be linked to itself." };

  const asked = String(input.relationship || "").toLowerCase().trim();
  const kind: LiabilityLinkKind = asked === "operating" || asked === "financing"
    ? asked
    : asked
      ? relationshipKindForLink({ role: asked }, liability)
      : linkKindFromWords(input.words) ?? inferLiabilityLinkKind(liability, input.words);
  const role = roleForLinkKind(kind);

  const existing = (await storage.getLiabilityAssetLinks(liability.id)).find((l: any) => l.assetProfileId === asset.id);
  let link: any;
  let change: AssetLinkOutcome["change"];
  if (existing) {
    if (relationshipKindForLink(existing, liability) === kind && String(existing.role || "") === role) {
      link = existing;
      change = "unchanged";
    } else {
      link = await storage.updateLiabilityAssetLink(existing.id, { role } as any);
      change = "updated";
    }
  } else {
    link = await storage.createLiabilityAssetLink({
      liabilityProfileId: liability.id,
      assetProfileId: asset.id,
      ownershipPercentage: input.ownershipPercentage != null && Number.isFinite(Number(input.ownershipPercentage))
        ? Math.max(0, Math.min(100, Number(input.ownershipPercentage))) : 100,
      role,
    } as any);
    change = "created";
  }
  const label = RELATIONSHIP_LABELS[kind].label.toLowerCase();
  return {
    ok: true,
    link,
    asset: { id: asset.id, name: asset.name },
    kind,
    change,
    assetCreated,
    message: `${liability.name} is linked to ${asset.name} as ${kind === "financing" ? "financing debt (its balance reduces the asset's equity)" : `an ${label} (counts in cash flow and cost of ownership, not against equity)`}.`,
  };
}
