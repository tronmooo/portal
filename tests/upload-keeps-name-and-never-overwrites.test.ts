// Two defects in the upload pipeline, seen on production (2026-11-28):
// 1. The extraction titled a file it could not read "Unreadable Document",
//    which replaced the name the person gave it.
// 2. An upload whose title matched an existing document's name UPDATED that
//    document — its file and extracted data replaced by a different file's.
//    Byte-identical uploads are caught earlier by the content hash, so this
//    path was only ever reached by a DIFFERENT file: two receipts titled the
//    same became one, the first lost.
import { describe, it, expect, vi, beforeEach } from "vitest";

const { state, storage } = vi.hoisted(() => {
  const state = { documents: [] as any[], created: [] as any[], updated: [] as any[] };
  const impl: any = {
    async getDocuments() { return state.documents; },
    async createDocument(data: any) {
      const row = { id: `doc-${state.created.length + 1}`, createdAt: new Date().toISOString(), linkedProfiles: [], tags: [], ...data };
      state.created.push(row); state.documents.push(row); return row;
    },
    async updateDocument(id: string, patch: any) { state.updated.push({ id, patch }); return { id, ...patch }; },
    async getProfiles() { return []; },
    async getProfile() { return undefined; },
  };
  const storage = strictDouble(impl, { name: "upload-keeps-name-and-never-overwrites", empty: ["getAssetPartyLinks", "getExpenses", "getLiabilityAssetLinks", "getObligations", "getTrackers"] });
  return { state, storage };
});
vi.mock("../server/storage", async (orig) => ({ ...(await orig<Record<string, unknown>>()), storage }));
vi.mock("@anthropic-ai/sdk", () => ({
  default: class {
    messages = {
      create: async () => ({ content: [{ type: "text", text: JSON.stringify({
        documentType: "other", category: "Other", label: "Unreadable Document", confidence: 0.9, summary: "",
        destinations: { profileFacts: false, expense: false, obligation: false, calendarEvent: false, trackerEntries: false, asset: false },
        domainHint: "", extractedData: {}, trackerEntries: [],
      }) }] }),
    };
  },
}));
process.env.ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || "test-key";

import { processFileUpload } from "../server/ai-engine";
import { uploadTitle } from "../shared/upload-title";

const b64 = (s: string) => Buffer.from(s).toString("base64");

describe("an upload keeps its own name and never overwrites another document", () => {
  beforeEach(() => { state.documents.length = 0; state.created.length = 0; state.updated.length = 0; });

  it("a file the AI cannot read is filed under the name the person gave it", async () => {
    await processFileUpload("Kitchen receipt.png", "image/png", b64("receipt one bytes"));
    expect(state.created).toHaveLength(1);
    // The real pipeline ran (not the error fallback, which also saves under the file name).
    expect(state.created[0].type).toBe("other");
    expect(state.created[0].tags).toContain("other");
    expect(state.created[0].name).toBe("Kitchen receipt.png");
  });

  it("a DIFFERENT file with the same title is a new document; the old one is untouched", async () => {
    state.documents.push({ id: "doc-old", name: "Kitchen receipt.png", linkedProfiles: [], tags: ["sha256:aaaa"], extractedData: { total: 12 } });
    await processFileUpload("Kitchen receipt.png", "image/png", b64("a different receipt"));
    expect(state.updated.filter((u) => u.id === "doc-old")).toEqual([]);
    expect(state.created).toHaveLength(1);
  });

  it("the title rule", () => {
    expect(uploadTitle("Unreadable Document", "a.png", 0.9)).toBe("a.png");
    expect(uploadTitle("Blank page", "a.png", 0.9)).toBe("a.png");
    expect(uploadTitle("Lease", "a.pdf", 0.9)).toBe("Lease");
    expect(uploadTitle("Honda Registration", "a.pdf", 0.1)).toBe("a.pdf");
  });
});
