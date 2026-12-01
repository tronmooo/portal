// A stored document's picture, sized for a model to look at.
//
// Camera photos are stored at full resolution (3–6 MB). An outside AI app that
// asks to SEE a document (MCP `portol_retrieve_document`) is handed a copy no
// larger than a model reads anyway: at most 1568 px on the long side, JPEG,
// upright (the camera's EXIF rotation applied). Nothing here reads storage:
// the caller passes the bytes it was allowed to read.
//
// sharp is a native module kept outside the serverless bundle; it is loaded
// through a guarded dynamic import (as in supabase-storage's previews). With no
// sharp, a small original in a format every client reads is sent as it is, and
// anything else is reported as not available — never a broken image.

export const MODEL_IMAGE_MAX_DIM = 1568;
/** The most picture bytes one tool result carries (before base64). */
export const MODEL_IMAGE_MAX_BYTES = 900_000;
const SOURCE_LIMIT = 25_000_000;
const RESIZABLE = /^image\/(jpe?g|png|webp|heic|heif|tiff|bmp|gif|avif)$/i;
const PASSES_AS_IS = /^image\/(jpe?g|png|webp|gif)$/i;

export type ModelImage =
  | { ok: true; mimeType: string; data: string; bytes: number; resized: boolean }
  | { ok: false; reason: string };

let _sharp: any | null | undefined;
async function loadSharp(): Promise<any | null> {
  if (_sharp !== undefined) return _sharp;
  try { _sharp = (await import("sharp")).default; } catch { _sharp = null; }
  return _sharp;
}

export function isPictureMime(mimeType: string | null | undefined): boolean {
  return RESIZABLE.test(String(mimeType || ""));
}

export async function imageForModel(buffer: Buffer, mimeType: string | null | undefined): Promise<ModelImage> {
  const mime = String(mimeType || "").toLowerCase();
  if (!isPictureMime(mime)) return { ok: false, reason: `the file is ${mime || "of an unknown type"}, not a picture` };
  if (!buffer || buffer.length === 0) return { ok: false, reason: "the file is empty" };
  if (buffer.length > SOURCE_LIMIT) return { ok: false, reason: "the picture is too large to send" };
  const sharp = await loadSharp();
  if (sharp) {
    for (const [dim, quality] of [[MODEL_IMAGE_MAX_DIM, 80], [1280, 72], [1024, 65]] as const) {
      try {
        const out: Buffer = await sharp(buffer, { failOn: "none" })
          .rotate()
          .resize({ width: dim, height: dim, fit: "inside", withoutEnlargement: true })
          .flatten({ background: "#ffffff" })
          .jpeg({ quality, mozjpeg: true })
          .toBuffer();
        if (out.length <= MODEL_IMAGE_MAX_BYTES) {
          return { ok: true, mimeType: "image/jpeg", data: out.toString("base64"), bytes: out.length, resized: true };
        }
      } catch {
        break; // a file sharp cannot decode: fall through to the as-is rule
      }
    }
  }
  if (PASSES_AS_IS.test(mime) && buffer.length <= MODEL_IMAGE_MAX_BYTES) {
    return { ok: true, mimeType: mime === "image/jpg" ? "image/jpeg" : mime, data: buffer.toString("base64"), bytes: buffer.length, resized: false };
  }
  return { ok: false, reason: "the picture could not be prepared for sending" };
}
