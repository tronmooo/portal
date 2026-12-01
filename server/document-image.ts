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
// A PDF is a program somebody else wrote. A 663-byte file whose drawing calls
// itself, a 3 KB "billion laughs" of nested forms, or 400 KB that inflate to
// 200 MB of drawing commands kept pdf.js busy for minutes and took gigabytes —
// and because it ran on the server's own event loop, no timer could fire to
// stop it (independent verification, 2026-12-01: one instance dead, one killed
// for memory). So the page is drawn in a SEPARATE PROCESS that this one can
// kill: a bound on time, on the memory it may take and on what it may say
// back, one page at a time. Killing the process gives everything back.
//
// The renderer and the canvas stay OUTSIDE the serverless bundle (trace hints
// in api/ai.js); the fonts pdf.js needs for text a PDF does not embed are
// copied beside the code-split chunks by the build. If any of it is missing
// the page is reported as not available — never a blank or half-drawn page
// passed off as the document.

export const PDF_SOURCE_LIMIT = 25_000_000;
/** Wall time for one page, process start included. Past it the process is killed. */
export const PDF_RENDER_TIMEOUT_MS = 12_000;
/** Resident memory the drawing process may reach before it is killed. */
export const PDF_RENDER_MEMORY_LIMIT = 800 * 1024 * 1024;
/** pdf.js refuses to decode an embedded image larger than this many pixels (a 600-dpi scanned page is ~35 MP). */
const PDF_MAX_IMAGE_PIXELS = 36_000_000;
/** The most a drawing process may write back (a page is under 1.3 MB of base64). */
const PDF_OUTPUT_LIMIT = 3_000_000;
/** How long a page waits for the one before it (pages are drawn one at a time). */
const PDF_QUEUE_WAIT_MS = 15_000;

export type ModelPicture =
  | { ok: true; mimeType: string; data: string; bytes: number; resized: boolean; kind: "photo" | "pdf"; page?: number; pageCount?: number;
      /** Part of the page was left out (an embedded image over the size bound): shown, and said. */
      incomplete?: boolean }
  | { ok: false; reason: string; kind?: "photo" | "pdf" | "other"; pageCount?: number };

export function isPdf(buffer: Buffer | null | undefined, mimeType: string | null | undefined): boolean {
  const mime = String(mimeType || "").split(";")[0].trim().toLowerCase();
  if (mime === "application/pdf" || mime === "application/x-pdf") return true;
  // A PDF saved under a generic type: its own first bytes say what it is.
  return !!buffer && buffer.length > 5 && buffer.subarray(0, 5).toString("latin1") === "%PDF-" && !isPictureMime(mime);
}

/**
 * The program the drawing process runs (`node --input-type=module -e`). It
 * reads the PDF from stdin and its options from argv, and answers with ONE
 * line of JSON on stdout. It imports nothing of Portol's and is handed no
 * environment, so a PDF that got the better of pdf.js would find no secret,
 * no storage and no database to reach.
 */
const PDF_CHILD = String.raw`
// pdf.js says in a warning when it leaves an image out for its size; that is
// the one thing listened for (a page missing its picture must not pass as whole).
let leftOut = false;
const hear = (...a) => { try { if (/maximum allowed size|Image exceeded/i.test(a.map(String).join(" "))) leftOut = true; } catch (e) {} };
console.log = console.warn = console.error = console.info = console.debug = hear;
const say = (o) => new Promise((done) => process.stdout.write("\n@@PORTOL_PDF@@" + JSON.stringify(o) + "\n", () => done()));
const fail = async (reason, extra) => { await say(Object.assign({ ok: false, reason }, extra || {})); process.exit(0); };
try {
  const opts = JSON.parse(process.argv[process.argv.length - 1]);
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  const data = new Uint8Array(Buffer.concat(chunks));
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const canvasMod = await import("@napi-rs/canvas");
  const createCanvas = canvasMod.createCanvas || (canvasMod.default && canvasMod.default.createCanvas);
  let pdf;
  try {
    pdf = await pdfjs.getDocument({
      data, isEvalSupported: false, enableXfa: false, disableFontFace: true, useSystemFonts: false,
      standardFontDataUrl: opts.fonts, ...(opts.cmaps ? { cMapUrl: opts.cmaps, cMapPacked: true } : {}),
      maxImageSize: opts.maxImagePixels, stopAtErrors: false, verbosity: 1,
    }).promise;
  } catch (e) {
    const name = String((e && e.name) || "");
    await fail(name === "PasswordException" ? "the PDF is password-protected" : "the file is not a PDF that can be read");
  }
  const pageCount = Number(pdf.numPages) || 0;
  if (pageCount < 1) await fail("the PDF has no pages");
  const n = Math.floor(Number(opts.page));
  const page = Number.isFinite(n) ? Math.min(pageCount, Math.max(1, n)) : 1;
  const p = await pdf.getPage(page);
  const base = p.getViewport({ scale: 1 });
  const long = Math.max(base.width, base.height);
  if (!(long > 0) || !(Math.min(base.width, base.height) > 0)) await fail("the page has no size", { pageCount });
  const viewport = p.getViewport({ scale: opts.top / long });
  const width = Math.max(1, Math.min(opts.top, Math.ceil(viewport.width))), height = Math.max(1, Math.min(opts.top, Math.ceil(viewport.height)));
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#ffffff"; ctx.fillRect(0, 0, width, height);
  await p.render({ canvasContext: ctx, viewport }).promise;
  for (const quality of [82, 70, 55]) {
    const out = await canvas.encode("jpeg", quality);
    if (out.length <= opts.maxBytes) { await say({ ok: true, data: Buffer.from(out).toString("base64"), bytes: out.length, page, pageCount, leftOut }); process.exit(0); }
  }
  await fail("the page could not be made small enough to send", { pageCount });
} catch (e) {
  await fail("the page could not be drawn");
}
`;

let _pdfEnv: { cwd: string; fonts: string; cmaps: string | null } | null | undefined;
/** Where the renderer, the canvas and the fonts are, or null when this machine cannot draw PDFs. */
async function pdfEnvironment() {
  if (_pdfEnv !== undefined) return _pdfEnv;
  try {
    const [fs, path, url, mod] = await Promise.all([import("node:fs"), import("node:path"), import("node:url"), import("node:module")]);
    const here = path.dirname(url.fileURLToPath(import.meta.url));
    const req = mod.createRequire(import.meta.url);
    // 1. The folder the build places beside the function's chunks (and one a
    //    test or an operator may name). 2. Wherever this code's own
    //    node_modules has the package (development, the test stack).
    const usable = (root: string | null) => !!root
      && fs.existsSync(path.join(root, "node_modules/pdfjs-dist/legacy/build/pdf.mjs"))
      && fs.existsSync(path.join(root, "node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs"))
      && fs.existsSync(path.join(root, "node_modules/@napi-rs/canvas"));
    let resolved: string | null = null;
    for (const from of [undefined, process.cwd()]) {
      try { resolved = path.resolve(path.dirname(from ? mod.createRequire(path.join(from, "package.json")).resolve("pdfjs-dist/package.json") : req.resolve("pdfjs-dist/package.json")), "..", ".."); break; } catch { resolved = null; }
    }
    const tried = [process.env.PORTOL_PDF_RUNTIME || null, path.join(here, "pdf-runtime"), path.join(here, "chunks", "pdf-runtime"), resolved];
    // The folder that HOLDS node_modules: the drawing process resolves both packages from there.
    const cwd = tried.find(usable) || null;
    if (!cwd) throw new Error(`no PDF runtime (looked in ${tried.filter(Boolean).join(", ")})`);
    const pkgDir = path.join(cwd, "node_modules/pdfjs-dist");
    const firstDir = (...dirs: Array<string | null>) => {
      for (const d of dirs) { if (d && fs.existsSync(d)) return d.endsWith(path.sep) ? d : d + path.sep; }
      return null;
    };
    // Beside the chunks in the deployed function; in the package everywhere else.
    const fonts = firstDir(path.join(here, "pdf-fonts"), path.join(here, "chunks", "pdf-fonts"), path.join(pkgDir, "standard_fonts"), resolved && path.join(resolved, "node_modules/pdfjs-dist/standard_fonts"));
    // Without the fonts, text a PDF does not embed would be left out of the page.
    if (!fonts) throw new Error("the PDF fonts are missing");
    _pdfEnv = { cwd, fonts, cmaps: firstDir(path.join(here, "pdf-cmaps"), path.join(here, "chunks", "pdf-cmaps"), path.join(pkgDir, "cmaps"), resolved && path.join(resolved, "node_modules/pdfjs-dist/cmaps")) };
  } catch (e: any) {
    console.error("[document-image] PDF previews unavailable:", e?.message || e);
    _pdfEnv = null;
  }
  return _pdfEnv;
}

/** Whether this machine can draw PDF pages (diagnostics and tests). */
export async function pdfPreviewAvailable(): Promise<boolean> {
  return !!(await pdfEnvironment());
}

// Pages are drawn one at a time per instance: eight at once could each reach
// the memory bound.
let pdfQueue: Promise<unknown> = Promise.resolve();

export async function pdfPageForModel(buffer: Buffer, wantedPage: unknown, opts: { maxDim?: number } = {}): Promise<ModelPicture> {
  if (!buffer || buffer.length === 0) return { ok: false, reason: "the file is empty", kind: "pdf" };
  if (buffer.length > PDF_SOURCE_LIMIT) return { ok: false, reason: "the PDF is too large to preview", kind: "pdf" };
  const env = await pdfEnvironment();
  if (!env) return { ok: false, reason: "PDF previews are not available on this server", kind: "pdf" };
  const top = Math.max(256, Math.min(MODEL_IMAGE_MAX_DIM, Math.floor(opts.maxDim || MODEL_IMAGE_MAX_DIM)));
  const n = Math.floor(Number(wantedPage));
  const job = () => drawPdfPage(buffer, env, { page: Number.isFinite(n) ? n : 1, top });
  const waited = Date.now();
  const turn = pdfQueue.then(async () => (Date.now() - waited > PDF_QUEUE_WAIT_MS
    ? ({ ok: false, reason: "the server is busy drawing other pages; try again in a moment", kind: "pdf" } as ModelPicture)
    : job()));
  pdfQueue = turn.catch(() => undefined);
  return turn;
}

async function drawPdfPage(buffer: Buffer, env: { cwd: string; fonts: string; cmaps: string | null }, o: { page: number; top: number }): Promise<ModelPicture> {
  const [{ spawn }, fs] = await Promise.all([import("node:child_process"), import("node:fs")]);
  return new Promise<ModelPicture>((resolve) => {
    let settled = false, out = "", killedFor = "";
    const args = JSON.stringify({ page: o.page, top: o.top, fonts: env.fonts, cmaps: env.cmaps, maxImagePixels: PDF_MAX_IMAGE_PIXELS, maxBytes: MODEL_IMAGE_MAX_BYTES });
    let child: import("node:child_process").ChildProcess;
    try {
      child = spawn(process.execPath, ["--max-old-space-size=512", "--input-type=module", "-e", PDF_CHILD, args], {
        cwd: env.cwd,
        // Nothing of this server's environment: no keys, no database address.
        env: { PATH: process.env.PATH || "", HOME: process.env.HOME || "/tmp", TMPDIR: process.env.TMPDIR || "/tmp", ...(process.env.LD_LIBRARY_PATH ? { LD_LIBRARY_PATH: process.env.LD_LIBRARY_PATH } : {}) },
        stdio: ["pipe", "pipe", "ignore"],
        windowsHide: true,
      });
    } catch (e: any) {
      console.error("[document-image] could not start the PDF process:", e?.message || e);
      resolve({ ok: false, reason: "PDF previews are not available on this server", kind: "pdf" });
      return;
    }
    const kill = (why: string) => { if (!killedFor) killedFor = why; try { child.kill("SIGKILL"); } catch { /* already gone */ } };
    const timer = setTimeout(() => kill("the page took too long to draw"), PDF_RENDER_TIMEOUT_MS);
    // The memory the process holds, read from the kernel (Linux: production and CI).
    const watch = setInterval(() => {
      try {
        const pages = Number(fs.readFileSync(`/proc/${child.pid}/statm`, "utf8").split(" ")[1]);
        if (Number.isFinite(pages) && pages * 4096 > PDF_RENDER_MEMORY_LIMIT) kill("the PDF is too heavy to preview");
      } catch { /* no /proc here, or the process has ended */ }
    }, 50);
    const finish = (result: ModelPicture) => {
      if (settled) return; settled = true;
      clearTimeout(timer); clearInterval(watch);
      resolve(result);
    };
    child.stdout!.on("data", (chunk: Buffer) => {
      out += chunk.toString("latin1");
      if (out.length > PDF_OUTPUT_LIMIT) kill("the page could not be drawn");
    });
    child.on("error", () => finish({ ok: false, reason: "PDF previews are not available on this server", kind: "pdf" }));
    child.on("close", () => {
      if (killedFor) return finish({ ok: false, reason: killedFor, kind: "pdf" });
      const at = out.lastIndexOf("@@PORTOL_PDF@@");
      let answer: any = null;
      if (at >= 0) { try { answer = JSON.parse(out.slice(at + 14).split("\n")[0]); } catch { answer = null; } }
      const pageCount = Number(answer?.pageCount);
      const count = Number.isInteger(pageCount) && pageCount >= 1 ? { pageCount } : {};
      if (answer && answer.ok === true && typeof answer.data === "string" && /^[A-Za-z0-9+/=]+$/.test(answer.data) && answer.data.length <= Math.ceil(MODEL_IMAGE_MAX_BYTES / 3) * 4 + 8) {
        const bytes = Buffer.from(answer.data, "base64");
        // What comes back is checked like any other file: a JPEG, by its own first bytes.
        if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
          return finish({ ok: true, mimeType: "image/jpeg", data: answer.data, bytes: bytes.length, resized: true, kind: "pdf", page: Math.max(1, Math.floor(Number(answer.page)) || 1), ...count, ...(answer.leftOut === true ? { incomplete: true } : {}) });
        }
      }
      // It ended without an answer (out of memory, a crash): said, not guessed at.
      finish({ ok: false, reason: answer && typeof answer.reason === "string" ? answer.reason.slice(0, 120) : "the page could not be drawn", kind: "pdf", ...count });
    });
    child.stdin!.on("error", () => { /* the process ended before it read everything */ });
    child.stdin!.end(buffer);
  });
}

/** A stored file as something to look at: a photo, or one page of a PDF. */
export async function pictureForModel(buffer: Buffer, mimeType: string | null | undefined, opts: { page?: unknown; maxDim?: number } = {}): Promise<ModelPicture> {
  if (isPdf(buffer, mimeType)) return pdfPageForModel(buffer, opts.page, opts);
  const img = await imageForModel(buffer, mimeType, opts);
  return img.ok ? { ...img, kind: "photo" } : { ...img, kind: isPictureMime(mimeType) ? "photo" : "other" };
}
