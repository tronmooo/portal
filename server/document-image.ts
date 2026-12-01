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

export async function imageForModel(buffer: Buffer, mimeType: string | null | undefined, opts: { maxDim?: number } = {}): Promise<ModelImage> {
  const top = Math.max(256, Math.min(MODEL_IMAGE_MAX_DIM, Math.floor(opts.maxDim || MODEL_IMAGE_MAX_DIM)));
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
    for (const [dim, quality] of [[top, 80], [Math.min(top, 1280), 72], [Math.min(top, 1024), 65]] as const) {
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

// ── A PDF's page as a picture ────────────────────────────────────────────────
// An app with no Portol screen cannot open a PDF, and the inline view has no
// network to load a PDF reader with: the server draws ONE page at a time
// (pdf.js on a native canvas) and the view asks for the next page.
//
// Both libraries stay OUTSIDE the serverless bundle (script/build-vercel.ts
// externals, with trace hints in the function stubs) and are loaded through
// guarded dynamic imports; the fonts pdf.js needs for text a PDF does not embed
// are copied beside the code-split chunks by the build. If any of it is
// missing at runtime the page is reported as not available — never a blank or
// half-drawn page passed off as the document.

export const PDF_SOURCE_LIMIT = 25_000_000;
/** A PDF whose page count is past this is still previewed; this only bounds the page number asked for. */
export const PDF_RENDER_TIMEOUT_MS = 20_000;
/** pdf.js refuses to decode an embedded image larger than this many pixels (a memory bomb inside a PDF). */
const PDF_MAX_IMAGE_PIXELS = 40_000_000;

export type ModelPicture =
  | { ok: true; mimeType: string; data: string; bytes: number; resized: boolean; kind: "photo" | "pdf"; page?: number; pageCount?: number }
  | { ok: false; reason: string; kind?: "photo" | "pdf" | "other"; pageCount?: number };

export function isPdf(buffer: Buffer | null | undefined, mimeType: string | null | undefined): boolean {
  const mime = String(mimeType || "").split(";")[0].trim().toLowerCase();
  if (mime === "application/pdf" || mime === "application/x-pdf") return true;
  // A PDF saved under a generic type: its own first bytes say what it is.
  return !!buffer && buffer.length > 5 && buffer.subarray(0, 5).toString("latin1") === "%PDF-" && !isPictureMime(mime);
}

let _pdf: { pdfjs: any; canvas: any; fonts: string | null; cmaps: string | null } | null | undefined;
async function loadPdfRenderer() {
  if (_pdf !== undefined) return _pdf;
  try {
    // Names held in variables: the bundler must not try to inline either.
    const pdfName = "pdfjs-dist/legacy/build/pdf.mjs", canvasName = "@napi-rs/canvas";
    const [pdfjs, canvas, fs, path, url, mod] = await Promise.all([
      import(/* @vite-ignore */ pdfName), import(/* @vite-ignore */ canvasName),
      import("node:fs"), import("node:path"), import("node:url"), import("node:module"),
    ]);
    const here = path.dirname(url.fileURLToPath(import.meta.url));
    let pkgDir: string | null = null;
    try { pkgDir = path.dirname(mod.createRequire(import.meta.url).resolve("pdfjs-dist/package.json")); } catch { pkgDir = null; }
    const firstDir = (...dirs: Array<string | null>) => {
      for (const d of dirs) { if (d && fs.existsSync(d)) return d.endsWith(path.sep) ? d : d + path.sep; }
      return null;
    };
    _pdf = {
      pdfjs, canvas: (canvas as any).default?.createCanvas ? (canvas as any).default : canvas,
      // Beside the chunks in the deployed function; in the package everywhere else.
      fonts: firstDir(path.join(here, "pdf-fonts"), path.join(here, "chunks", "pdf-fonts"), pkgDir && path.join(pkgDir, "standard_fonts"), path.join(process.cwd(), "node_modules/pdfjs-dist/standard_fonts")),
      cmaps: firstDir(path.join(here, "pdf-cmaps"), path.join(here, "chunks", "pdf-cmaps"), pkgDir && path.join(pkgDir, "cmaps"), path.join(process.cwd(), "node_modules/pdfjs-dist/cmaps")),
    };
  } catch (e: any) {
    console.error("[document-image] PDF renderer unavailable:", e?.message || e);
    _pdf = null;
  }
  return _pdf;
}

/** Whether this machine can draw PDF pages (diagnostics and tests). */
export async function pdfPreviewAvailable(): Promise<boolean> {
  const r = await loadPdfRenderer();
  return !!r && !!r.fonts;
}

export async function pdfPageForModel(buffer: Buffer, wantedPage: unknown, opts: { maxDim?: number } = {}): Promise<ModelPicture> {
  if (!buffer || buffer.length === 0) return { ok: false, reason: "the file is empty", kind: "pdf" };
  if (buffer.length > PDF_SOURCE_LIMIT) return { ok: false, reason: "the PDF is too large to preview", kind: "pdf" };
  const r = await loadPdfRenderer();
  // Without the fonts, text a PDF does not embed would be left out of the page.
  if (!r || !r.fonts) return { ok: false, reason: "PDF previews are not available on this server", kind: "pdf" };
  const top = Math.max(256, Math.min(MODEL_IMAGE_MAX_DIM, Math.floor(opts.maxDim || MODEL_IMAGE_MAX_DIM)));
  let task: any = null, pdf: any = null, timer: ReturnType<typeof setTimeout> | undefined;
  const work = (async (): Promise<ModelPicture> => {
    task = r.pdfjs.getDocument({
      data: new Uint8Array(buffer), // a copy: pdf.js takes ownership of what it is handed
      isEvalSupported: false, enableXfa: false, disableFontFace: true, useSystemFonts: false,
      standardFontDataUrl: r.fonts, ...(r.cmaps ? { cMapUrl: r.cmaps, cMapPacked: true } : {}),
      maxImageSize: PDF_MAX_IMAGE_PIXELS, stopAtErrors: false, verbosity: 0,
    });
    pdf = await task.promise;
    const pageCount = Number(pdf.numPages) || 0;
    if (pageCount < 1) return { ok: false, reason: "the PDF has no pages", kind: "pdf" };
    const n = Math.floor(Number(wantedPage));
    const page = Number.isFinite(n) ? Math.min(pageCount, Math.max(1, n)) : 1;
    const p = await pdf.getPage(page);
    const base = p.getViewport({ scale: 1 });
    const long = Math.max(base.width, base.height);
    if (!(long > 0) || !(Math.min(base.width, base.height) > 0)) return { ok: false, reason: "the page has no size", kind: "pdf", pageCount };
    const viewport = p.getViewport({ scale: top / long });
    const width = Math.max(1, Math.min(top, Math.ceil(viewport.width))), height = Math.max(1, Math.min(top, Math.ceil(viewport.height)));
    const canvas = r.canvas.createCanvas(width, height);
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#ffffff"; ctx.fillRect(0, 0, width, height);
    await p.render({ canvasContext: ctx, viewport }).promise;
    for (const quality of [82, 70, 55]) {
      const out: Buffer = await canvas.encode("jpeg", quality);
      if (out.length <= MODEL_IMAGE_MAX_BYTES) {
        return { ok: true, mimeType: "image/jpeg", data: out.toString("base64"), bytes: out.length, resized: true, kind: "pdf", page, pageCount };
      }
    }
    return { ok: false, reason: "the page could not be made small enough to send", kind: "pdf", pageCount };
  })();
  const stopped = new Promise<ModelPicture>((resolve) => {
    timer = setTimeout(() => resolve({ ok: false, reason: "the page took too long to draw", kind: "pdf" }), PDF_RENDER_TIMEOUT_MS);
    (timer as any).unref?.();
  });
  try {
    return await Promise.race([work, stopped]);
  } catch (e: any) {
    const name = String(e?.name || "");
    if (name === "PasswordException") return { ok: false, reason: "the PDF is password-protected", kind: "pdf" };
    if (name === "InvalidPDFException" || name === "MissingPDFException" || name === "FormatError") return { ok: false, reason: "the file is not a PDF that can be read", kind: "pdf" };
    console.error("[document-image] PDF page failed:", e?.message || e);
    return { ok: false, reason: "the page could not be drawn", kind: "pdf" };
  } finally {
    if (timer) clearTimeout(timer);
    work.catch(() => {});
    try { await Promise.race([Promise.resolve(pdf?.destroy?.() ?? task?.destroy?.()), new Promise((res) => setTimeout(res, 500))]); } catch { /* already gone */ }
  }
}

/** A stored file as something to look at: a photo, or one page of a PDF. */
export async function pictureForModel(buffer: Buffer, mimeType: string | null | undefined, opts: { page?: unknown; maxDim?: number } = {}): Promise<ModelPicture> {
  if (isPdf(buffer, mimeType)) return pdfPageForModel(buffer, opts.page, opts);
  const img = await imageForModel(buffer, mimeType, opts);
  return img.ok ? { ...img, kind: "photo" } : { ...img, kind: isPictureMime(mimeType) ? "photo" : "other" };
}
