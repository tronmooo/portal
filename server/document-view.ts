// What a door with no Portol screen (MCP) is handed to SHOW documents: for each
// one its name, kind and the dates it carries, and its picture — a photo, or
// one page of a PDF. Called from inside the `retrieve_document` chat tool, so
// every read here is the tool's own read through `storage`: the connection's
// Documents permission, its profile limit and the storage guard decide what
// comes back (CLAUDE.md M4, M10–M12). Nothing here makes a URL to a file.
import { bareDateOf, rulesFromDocuments, ruleTypeLabel } from "@shared/date-rules";
import { MODEL_IMAGE_MAX_DIM, pictureForModel, type ModelPicture } from "./document-image";

/** The most documents one answer shows. */
export const DOCUMENT_VIEW_MAX = 6;
/** The most picture bytes one answer carries, all documents together. */
export const DOCUMENT_VIEW_TOTAL_BYTES = 2_600_000;

export interface DocumentViewInfo {
  id: string;
  name: string;
  type: string;
  typeLabel: string;
  mimeType: string;
  /** Dates the document itself carries (expiry, issue, renewal…), soonest first. */
  dates: Array<{ label: string; date: string }>;
}
export type DocumentPicture = { id: string } & ModelPicture;

const ACRONYMS = new Set(["id", "ssn", "dmv", "w2", "w9", "pdf", "hoa", "irs", "vin", "ein"]);
export function documentTypeLabel(type: unknown): string {
  const words = String(type || "").replace(/[_-]+/g, " ").trim().split(/\s+/).filter(Boolean);
  if (words.length === 0 || /^(other|document|file)$/i.test(words.join(" "))) return "Document";
  return words.map((w) => (ACRONYMS.has(w.toLowerCase()) ? w.toUpperCase() : w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())).join(" ").slice(0, 60);
}

const DATED_KEY = /date|issued|expir|effective|renew|valid|due|purchas|start|end\b/i;
const PERSON_DATE_KEY = /birth|\bdob\b|^dob$/i;

function prettyField(key: string): string {
  const s = String(key || "").replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[_.-]+/g, " ").trim();
  return s ? s.charAt(0).toUpperCase() + s.slice(1).toLowerCase() : "";
}

/** A document's name, kind and its own dates — from the same date rules every screen reads (Rule 5). */
export function documentViewInfo(doc: any): DocumentViewInfo {
  const dates: DocumentViewInfo["dates"] = [];
  const seen = new Set<string>();
  try {
    for (const r of rulesFromDocuments([doc])) {
      if (!/^\d{4}-\d{2}-\d{2}/.test(String(r.date))) continue;
      const label = (prettyField(r.sourceField) || ruleTypeLabel(r.ruleType)).slice(0, 60);
      const date = String(r.date).slice(0, 10);
      const key = `${label.toLowerCase()}|${date}`;
      if (seen.has(key)) continue;
      seen.add(key);
      dates.push({ label, date });
    }
  } catch { /* a document whose fields cannot be scanned simply lists no dates */ }
  // The rules above are the dates that END or recur (expiry, renewal, due).
  // A document's other dated facts — issued, effective, purchased — are shown
  // too; a person's date of birth is the person's, not the document's.
  const bag = doc && doc.extractedData && typeof doc.extractedData === "object" && !Array.isArray(doc.extractedData) ? doc.extractedData : {};
  for (const [key, value] of Object.entries(bag)) {
    if (key.startsWith("_") || !DATED_KEY.test(key) || PERSON_DATE_KEY.test(key)) continue;
    const date = typeof value === "string" || typeof value === "number" ? bareDateOf(value) : null;
    if (!date) continue;
    const label = prettyField(key).slice(0, 60);
    const k = `${label.toLowerCase()}|${date}`;
    if (!label || seen.has(k) || [...seen].some((x) => x.endsWith(`|${date}`) && x.split("|")[0].replace(/\s+/g, "") === label.toLowerCase().replace(/\s+/g, ""))) continue;
    seen.add(k);
    dates.push({ label, date });
  }
  dates.sort((a, b) => a.date.localeCompare(b.date));
  return {
    id: String(doc.id), name: String(doc.name || "Document").slice(0, 200),
    type: String(doc.type || "other"), typeLabel: documentTypeLabel(doc.type),
    mimeType: String(doc.mimeType || ""), dates: dates.slice(0, 8),
  };
}

/** One document alone is shown as large as a model reads; several share the answer. */
export function pictureSizeFor(count: number): number {
  return count <= 1 ? MODEL_IMAGE_MAX_DIM : count === 2 ? 1280 : 1024;
}

/**
 * The picture of each document, in order. A failed read is said per document
 * (never an empty file, Rule 7); an access refusal from the storage guard is
 * thrown on, so the caller answers "not allowed" rather than "no file".
 */
export async function documentPictures(
  docs: readonly any[],
  readFile: (id: string) => Promise<{ buffer: Buffer; mimeType: string } | undefined>,
  opts: { page?: unknown } = {},
): Promise<DocumentPicture[]> {
  const maxDim = pictureSizeFor(docs.length);
  const out: DocumentPicture[] = [];
  let total = 0;
  for (const doc of docs) {
    const id = String(doc.id);
    try {
      const file = await readFile(id);
      if (!file || !file.buffer || file.buffer.length === 0) {
        out.push({ id, ok: false, reason: "no file is stored with this document, only its details", kind: "other" });
        continue;
      }
      // A page number belongs to the one document that was asked for.
      const pic = await pictureForModel(file.buffer, file.mimeType || doc.mimeType, { maxDim, page: docs.length === 1 ? opts.page : 1 });
      if (pic.ok && total + pic.bytes > DOCUMENT_VIEW_TOTAL_BYTES) {
        out.push({ id, ok: false, reason: "too many pictures for one answer; ask for this document on its own", kind: pic.kind, ...(pic.pageCount ? { pageCount: pic.pageCount } : {}) });
        continue;
      }
      if (pic.ok) total += pic.bytes;
      out.push({ id, ...pic });
    } catch (e: any) {
      if (e && typeof e === "object" && /^MCP_/.test(String(e.code))) throw e;
      console.error("[document-view] file read failed:", e?.message || e);
      out.push({ id, ok: false, reason: "the file could not be read just now", kind: "other" });
    }
  }
  return out;
}
