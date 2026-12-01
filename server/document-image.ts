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
  return RESIZABLE.test(String(mimeType || "").split(";")[0].trim());
}

/** The most pixels decoded: a camera photo is 12–50 MP; a "16383×16383" file is a memory bomb. */
export const MODEL_IMAGE_MAX_PIXELS = 60_000_000;

/** What the bytes themselves say they are (never the stored MIME string). */
function sniffedImage(buffer: Buffer): string | null {
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return "image/jpeg";
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (buffer.length >= 6 && /^GIF8[79]a$/.test(buffer.subarray(0, 6).toString("latin1"))) return "image/gif";
  if (buffer.length >= 12 && buffer.subarray(0, 4).toString("latin1") === "RIFF" && buffer.subarray(8, 12).toString("latin1") === "WEBP") return "image/webp";
  return null;
}

export async function imageForModel(buffer: Buffer, mimeType: string | null | undefined): Promise<ModelImage> {
  // "IMAGE/JPEG; charset=x" is image/jpeg.
  const mime = String(mimeType || "").split(";")[0].trim().toLowerCase();
  if (!isPictureMime(mime)) return { ok: false, reason: `the file is ${mime || "of an unknown type"}, not a picture` };
  if (!buffer || buffer.length === 0) return { ok: false, reason: "the file is empty" };
  if (buffer.length > SOURCE_LIMIT) return { ok: false, reason: "the picture is too large to send" };
  const sharp = await loadSharp();
  if (sharp) {
    // With a decoder at hand, only what it decodes is a picture: bytes that are
    // not an image (HTML, a PDF, SVG markup under an image/png label) are
    // refused, never forwarded as an "image" (verifier, 2026-12-01).
    const open = () => sharp(buffer, { failOn: "none", limitInputPixels: MODEL_IMAGE_MAX_PIXELS, sequentialRead: true });
    let meta: any;
    try { meta = await open().metadata(); } catch { return { ok: false, reason: "the file is not a picture that can be read" }; }
    const pixels = (Number(meta?.width) || 0) * (Number(meta?.height) || 0);
    if (!pixels) return { ok: false, reason: "the file is not a picture that can be read" };
    if (pixels > MODEL_IMAGE_MAX_PIXELS) return { ok: false, reason: "the picture's dimensions are too large to send" };
    if (meta.format === "svg") return { ok: false, reason: "the file is a drawing (SVG), not a photo or scan" };
    for (const [dim, quality] of [[MODEL_IMAGE_MAX_DIM, 80], [1280, 72], [1024, 65]] as const) {
      let out: Buffer;
      try {
        out = await open()
          .rotate()
          .resize({ width: dim, height: dim, fit: "inside", withoutEnlargement: true })
          .flatten({ background: "#ffffff" })
          .jpeg({ quality, mozjpeg: true })
          .toBuffer();
      } catch {
        return { ok: false, reason: "the file is not a picture that can be read" };
      }
      if (out.length <= MODEL_IMAGE_MAX_BYTES) {
        return { ok: true, mimeType: "image/jpeg", data: out.toString("base64"), bytes: out.length, resized: true };
      }
    }
    return { ok: false, reason: "the picture could not be made small enough to send" };
  }
  // No decoder on this machine: a small file whose own first bytes say it is a
  // format every client reads goes as it is; anything else is not sent.
  const sniffed = sniffedImage(buffer);
  if (sniffed && PASSES_AS_IS.test(sniffed) && buffer.length <= MODEL_IMAGE_MAX_BYTES) {
    return { ok: true, mimeType: sniffed, data: buffer.toString("base64"), bytes: buffer.length, resized: false };
  }
  return { ok: false, reason: "the picture could not be prepared for sending" };
}
