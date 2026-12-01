// An outside AI app asked for a document must be able to SEE it (owner,
// 2026-12-01: "when I asked for my drivers license it just extracted the data.
// It didn't actually pull up the photo"). Driven through the real /api/mcp
// route: the stored picture comes back as an MCP image block, sized for a
// model, and only to a connection that may read Documents.
import { describe, it, expect, afterEach } from "vitest";
import sharp from "sharp";
import { startHarness, type Harness } from "./helpers/route-harness";
import { MODEL_IMAGE_MAX_BYTES, MODEL_IMAGE_MAX_DIM, MODEL_IMAGE_MAX_PIXELS, imageForModel } from "../server/document-image";
import { readFileSync } from "node:fs";
import { join } from "node:path";

let h: Harness | null = null;
afterEach(async () => { await h?.close(); h = null; });

let rpcId = 0;
const call = (name: string, args: any = {}) => ({ jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name, arguments: args } });

/** A camera-sized photo (bigger than a model reads) with noise so it does not compress to nothing. */
async function bigPhoto(): Promise<Buffer> {
  const w = 3000, hgt = 2000;
  const raw = Buffer.alloc(w * hgt * 3);
  for (let i = 0; i < raw.length; i++) raw[i] = (i * 2654435761) >>> 24;
  return sharp(raw, { raw: { width: w, height: hgt, channels: 3 } }).jpeg({ quality: 90 }).toBuffer();
}

async function addDocument(hh: Harness, fields: Record<string, any>) {
  const r = await hh.api("POST", "/api/documents", fields);
  expect(r.status, JSON.stringify(r.data)).toBeLessThan(300);
  return r.data;
}

describe("portol_retrieve_document hands over the picture", () => {
  it("is listed, and returns the details as text plus the photo as an image block", async () => {
    const photo = await bigPhoto();
    expect(photo.length).toBeGreaterThan(MODEL_IMAGE_MAX_BYTES);
    // Seeded straight into storage: a camera photo is larger than the harness's request-body cap.
    const doc = { id: "doc-license-1", name: "Driver's License", type: "drivers_license", mimeType: "image/jpeg", fileData: photo.toString("base64"), extractedData: { "License Number": "D1234567" }, linkedProfiles: [], tags: [], createdAt: new Date().toISOString() };
    h = await startHarness({ documents: [doc] });

    const list = await h.api("POST", "/api/mcp", { jsonrpc: "2.0", id: ++rpcId, method: "tools/list" });
    const tool = list.data.result.tools.find((t: any) => t.name === "portol_retrieve_document");
    expect(tool, "the tool is in the listed set").toBeTruthy();
    expect(tool.description).toMatch(/picture itself as an image/);

    const r = await h.api("POST", "/api/mcp", call("portol_retrieve_document", { query: "drivers license" }));
    expect(r.status).toBe(200);
    const content = r.data.result.content;
    expect(r.data.result.isError).toBe(false);
    expect(content.map((c: any) => c.type)).toEqual(["text", "image"]);
    const details = JSON.parse(content[0].text);
    expect(details.document.id).toBe(doc.id);
    expect(details.document.extractedData["License Number"]).toBe("D1234567");
    expect(details.picture.attached).toBe(true);
    expect(details.openInPortol).toMatch(new RegExp(`/#/documents/${doc.id}$`));
    // The picture is never inside the text, and no private key leaks.
    expect(content[0].text).not.toContain("__file");
    expect(content[0].text.length).toBeLessThan(5000);

    const image = content[1];
    expect(image.mimeType).toBe("image/jpeg");
    const bytes = Buffer.from(image.data, "base64");
    expect(bytes.length).toBeLessThanOrEqual(MODEL_IMAGE_MAX_BYTES);
    const meta = await sharp(bytes).metadata();
    expect(meta.format).toBe("jpeg");
    expect(Math.max(meta.width || 0, meta.height || 0)).toBeLessThanOrEqual(MODEL_IMAGE_MAX_DIM);
    expect(Math.max(meta.width || 0, meta.height || 0)).toBeGreaterThan(900);
  });

  it("takes the exact document by its id", async () => {
    h = await startHarness();
    const png = await sharp({ create: { width: 40, height: 30, channels: 3, background: "#cc3300" } }).png().toBuffer();
    await addDocument(h, { name: "Insurance card", type: "insurance_card", mimeType: "image/png", fileData: png.toString("base64") });
    const second = await addDocument(h, { name: "Insurance card (old)", type: "insurance_card", mimeType: "image/png", fileData: png.toString("base64") });
    const r = await h.api("POST", "/api/mcp", call("portol_retrieve_document", { query: "insurance", documentId: second.id }));
    expect(JSON.parse(r.data.result.content[0].text).document.id).toBe(second.id);
    expect(r.data.result.content[1].type).toBe("image");
    const none = await h.api("POST", "/api/mcp", call("portol_retrieve_document", { query: "insurance", documentId: "no-such-id" }));
    expect(none.data.result.content).toHaveLength(1);
    expect(JSON.parse(none.data.result.content[0].text).found).toBe(false);
  });

  it("says so, with the link, when the file is not a picture or there is no file", async () => {
    h = await startHarness();
    const pdf = await addDocument(h, { name: "Lease agreement", type: "contract", mimeType: "application/pdf", fileData: Buffer.from("%PDF-1.4 not really").toString("base64") });
    const r = await h.api("POST", "/api/mcp", call("portol_retrieve_document", { query: "lease agreement" }));
    expect(r.data.result.content).toHaveLength(1);
    const details = JSON.parse(r.data.result.content[0].text);
    expect(details.picture.attached).toBe(false);
    expect(details.picture.reason).toMatch(/not a PDF that can be read/);
    expect(details.openInPortol).toContain(pdf.id);
    // A file that is neither a picture nor a PDF is named for what it is.
    const sheet = await addDocument(h, { name: "Budget sheet", type: "other", mimeType: "text/csv", fileData: Buffer.from("a,b\n1,2").toString("base64") });
    const r2 = await h.api("POST", "/api/mcp", call("portol_retrieve_document", { query: "budget sheet", documentId: sheet.id }));
    expect(r2.data.result.content).toHaveLength(1);
    expect(JSON.parse(r2.data.result.content[0].text).picture.reason).toMatch(/text\/csv, not a picture/);
  });

  it("only the server-side option adds the file: no JSON a caller or a model sends can", () => {
    const engine = readFileSync(join(__dirname, "../server/ai-engine.ts"), "utf8");
    // The mark is a Symbol (JSON has no symbol keys), set in exactly one place…
    expect(engine).toMatch(/const INCLUDE_DOCUMENT_FILE = Symbol\(/);
    expect(engine.match(/\[INCLUDE_DOCUMENT_FILE\] = true/g) || []).toHaveLength(1);
    expect(engine).toMatch(/if \(extras\?\.includeDocumentFile && name === "retrieve_document"\) \(input as any\)\[INCLUDE_DOCUMENT_FILE\] = true;/);
    // …and no string key stands in for it.
    expect(engine).not.toMatch(/__includeFile/);
    expect(readFileSync(join(__dirname, "../server/mcp-routes.ts"), "utf8")).toMatch(/includeDocumentFile: true/);
  });

  it("an argument named like the private keys changes nothing", async () => {
    h = await startHarness();
    const png = await sharp({ create: { width: 20, height: 20, channels: 3, background: "#0033cc" } }).png().toBuffer();
    await addDocument(h, { name: "Passport", type: "passport", mimeType: "image/png", fileData: png.toString("base64") });
    const r = await h.api("POST", "/api/mcp", call("portol_retrieve_document", { query: "passport", __includeFile: false, __file: { ok: true, data: "AAAA", mimeType: "image/png" } }));
    const blocks = r.data.result.content;
    expect(blocks.map((c: any) => c.type)).toEqual(["text", "image"]);
    expect(blocks[1].data).not.toBe("AAAA");
    expect(blocks[0].text).not.toContain("__file");
  });

  it("an id that is not an id names no document (never 'the best match instead')", async () => {
    h = await startHarness();
    const png = await sharp({ create: { width: 20, height: 20, channels: 3, background: "#0033cc" } }).png().toBuffer();
    await addDocument(h, { name: "Older doc", type: "other", mimeType: "image/png", fileData: png.toString("base64") });
    await addDocument(h, { name: "Newer doc", type: "other", mimeType: "image/png", fileData: png.toString("base64") });
    for (const bad of [12345, { id: "x" }, ["x"], "", "   "]) {
      const r = await h.api("POST", "/api/mcp", call("portol_retrieve_document", { query: "doc", documentId: bad }));
      expect(r.data.result.content, JSON.stringify(bad)).toHaveLength(1);
      expect(JSON.parse(r.data.result.content[0].text).found, JSON.stringify(bad)).toBe(false);
    }
    // And with nothing to go by at all, nothing is picked.
    const empty = await h.api("POST", "/api/mcp", call("portol_retrieve_document", { query: "" }));
    expect(empty.data.result.content).toHaveLength(1);
    expect(empty.data.result.content[0].text).not.toMatch(/"found": true/);
  });

  it("bytes that are not a picture are never sent as one, whatever the stored type says", async () => {
    h = await startHarness();
    const cases: Array<[string, string, Buffer]> = [
      ["Fake html", "image/jpeg", Buffer.from("<html><script>alert(1)</script>SECRET-TEXT-PAYLOAD</html>")],
      ["Fake pdf", "image/jpeg", Buffer.from("%PDF-1.4 fake")],
      ["Fake svg", "image/png", Buffer.from('<!DOCTYPE svg><svg xmlns="http://www.w3.org/2000/svg"><script>x</script>')],
      ["One byte", "image/png", Buffer.from("x")],
    ];
    for (const [name, mimeType, bytes] of cases) {
      const d = await addDocument(h, { name, type: "other", mimeType, fileData: bytes.toString("base64") });
      const r = await h.api("POST", "/api/mcp", call("portol_retrieve_document", { query: name, documentId: d.id }));
      expect(r.data.result.content.map((c: any) => c.type), name).toEqual(["text"]);
      const info = JSON.parse(r.data.result.content[0].text);
      expect(info.picture.attached, name).toBe(false);
      expect(r.data.result.content[0].text).not.toContain("SECRET-TEXT-PAYLOAD");
    }
  });
});

describe("imageForModel", () => {
  it("refuses what is not a picture and never returns an empty image", async () => {
    expect((await imageForModel(Buffer.from("x"), "application/pdf")).ok).toBe(false);
    expect((await imageForModel(Buffer.alloc(0), "image/png")).ok).toBe(false);
    const broken = await imageForModel(Buffer.from("not an image at all"), "image/heic");
    expect(broken.ok).toBe(false);
  });

  it("refuses a picture whose dimensions are a memory bomb, quickly, without decoding it", async () => {
    // 16383 × 16383 one-colour PNG: a few KB on disk, 268 MP to decode.
    const bomb = await sharp({ create: { width: 16383, height: 16383, channels: 3, background: "#000000" } }).png({ compressionLevel: 9 }).toBuffer();
    expect(bomb.length).toBeLessThan(2_000_000);
    const t0 = Date.now();
    const r = await imageForModel(bomb, "image/png");
    expect(r.ok).toBe(false);
    expect((r as any).reason).toMatch(/too large|cannot be read|can be read/);
    expect(Date.now() - t0).toBeLessThan(1500);
    expect(16383 * 16383).toBeGreaterThan(MODEL_IMAGE_MAX_PIXELS);
  }, 60_000);

  it("reads a type written with parameters or capitals, and turns a GIF into a still JPEG", async () => {
    const png = await sharp({ create: { width: 64, height: 48, channels: 3, background: "#22aa55" } }).png().toBuffer();
    const r = await imageForModel(png, "IMAGE/PNG; charset=x");
    expect(r.ok).toBe(true);
    const gif = await sharp({ create: { width: 30, height: 30, channels: 3, background: "#aa2255" } }).gif().toBuffer();
    const g = await imageForModel(gif, "image/gif");
    expect(g.ok && g.mimeType).toBe("image/jpeg");
  });
});

describe("the activity log holds a call whatever its arguments carry", () => {
  it("a NUL or a lone surrogate in an argument is dropped from the entry, not the entry from the log", async () => {
    const { summarizeArgs, loggableText } = await import("../shared/mcp-activity");
    const out = summarizeArgs({ profileName: "x\u0000y", ["k\u0000"]: "\ud800tail", nested: { a: "b\u0000" } });
    const json = JSON.stringify(out);
    expect(json).not.toMatch(/\\u0000/);
    expect(out.profileName).toBe("xy");
    expect(Object.keys(out)).toContain("k");
    expect(loggableText("a\u0000b\u0007c\nd")).toBe("abc\nd");
    // A cut through an emoji leaves no half pair behind.
    const cut = summarizeArgs({ zz: "x" + "😀".repeat(400) }).zz;
    expect((cut as any).isWellFormed()).toBe(true);
  });

  it("the call is in the connection's activity", async () => {
    h = await startHarness();
    const png = await sharp({ create: { width: 20, height: 20, channels: 3, background: "#0033cc" } }).png().toBuffer();
    const d = await addDocument(h, { name: "Logged doc", type: "other", mimeType: "image/png", fileData: png.toString("base64") });
    const r = await h.api("POST", "/api/mcp", call("portol_retrieve_document", { query: "logged", documentId: d.id, profileName: "x\u0000y" }));
    expect(r.data.result.isError).toBe(false);
    const rows = (h.db as any).auditLog as any[];
    expect(Array.isArray(rows)).toBe(true);
    const mine = rows.filter((x) => x.source === "mcp" && x.details?.tool === "portol_retrieve_document");
    expect(mine).toHaveLength(1);
    expect(JSON.stringify(mine[0])).not.toMatch(/\\u0000/);
  });
});

describe("a connection's last-used time is written before the request is answered", () => {
  it("is awaited, and takes the lock in one try (a frozen function must not hold it)", () => {
    const src = readFileSync(join(__dirname, "../server/mcp-connections.ts"), "utf8");
    expect(src).toMatch(/await touchLastUsed\(store, match\.id, now\)/);
    expect(src).not.toMatch(/void touchLastUsed/);
    const touch = src.slice(src.indexOf("async function touchLastUsed"));
    expect(touch.slice(0, touch.indexOf("\n}\n"))).not.toMatch(/withRowLock/);
  });

  it("a key's first use is on record by the time its request has answered, and Settings can change it at once", async () => {
    h = await startHarness();
    const made = await h.api("POST", "/api/connected-apps/keys", { name: "First use", grant: { categories: { tasks: "read" }, profiles: "all" } });
    expect(made.status).toBe(201);
    const r = await h.api("POST", "/api/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list" }, { authorization: `Bearer ${made.data.token}` });
    expect(r.status).toBe(200);
    const listed = await h.api("GET", "/api/connected-apps");
    const rows = Array.isArray(listed.data) ? listed.data : listed.data.connections;
    expect(rows.find((c: any) => c.id === made.data.connection.id).lastUsedAt).toBeTruthy();
    const patched = await h.api("PATCH", `/api/connected-apps/${made.data.connection.id}`, { name: "Renamed" });
    expect(patched.status).toBe(200);
  });
});

describe("the picture is drawn in the conversation by a host that renders MCP Apps (M11)", () => {
  it("the tool names its view, the server says it has resources, and the view is served as an MCP App", async () => {
    h = await startHarness();
    const init = await h.api("POST", "/api/mcp", { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } } } } });
    expect(init.data.result.capabilities.resources).toBeTruthy();
    const list = await h.api("POST", "/api/mcp", { jsonrpc: "2.0", id: 2, method: "tools/list" });
    const tools = list.data.result.tools as any[];
    const tool = tools.find((t) => t.name === "portol_retrieve_document");
    expect(tool._meta.ui.resourceUri).toBe("ui://portol/document-viewer");
    expect(tool._meta["ui/resourceUri"]).toBe("ui://portol/document-viewer");
    // Only that tool: no other tool's result is handed to a view.
    expect(tools.filter((t) => t._meta).map((t) => t.name)).toEqual(["portol_retrieve_document"]);

    const res = await h.api("POST", "/api/mcp", { jsonrpc: "2.0", id: 3, method: "resources/list" });
    expect(res.data.result.resources.map((r: any) => r.uri)).toEqual(["ui://portol/document-viewer"]);
    const read = await h.api("POST", "/api/mcp", { jsonrpc: "2.0", id: 4, method: "resources/read", params: { uri: "ui://portol/document-viewer" } });
    const item = read.data.result.contents[0];
    expect(item.mimeType).toBe("text/html;profile=mcp-app");
    expect(item.text).toMatch(/^<!DOCTYPE html>/);
    const missing = await h.api("POST", "/api/mcp", { jsonrpc: "2.0", id: 5, method: "resources/read", params: { uri: "ui://portol/other" } });
    expect(missing.data.error.code).toBe(-32002);
  });

  it("the view is one fixed page: it loads nothing from the network and carries no data", async () => {
    const { DOCUMENT_VIEW_HTML } = await import("../server/mcp-document-view");
    // No address of any kind in the markup (the default policy is connect-src 'none').
    expect(DOCUMENT_VIEW_HTML).not.toMatch(/https?:\/\/(?!\/)[a-z0-9]/i);
    expect(DOCUMENT_VIEW_HTML).not.toMatch(/<script[^>]+src=|<link\b|@import|fetch\(|XMLHttpRequest|innerHTML|document\.write|eval\(/);
    // It speaks the handshake a host waits for, and asks for a height (a frame with none is invisible).
    for (const needle of ["ui/initialize", "ui/notifications/initialized", "ui/notifications/tool-result", "ui/notifications/size-changed"]) {
      expect(DOCUMENT_VIEW_HTML).toContain(needle);
    }
  });
});

// ── The universal viewer (M12) ───────────────────────────────────────────────
async function makePdf(pages: number, title = "Lease"): Promise<Buffer> {
  const { PDFDocument, StandardFonts } = await import("pdf-lib");
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let i = 1; i <= pages; i++) doc.addPage([612, 792]).drawText(`${title} page ${i}`, { x: 60, y: 700, size: 30, font });
  return Buffer.from(await doc.save());
}
const seedDoc = (id: string, name: string, type: string, mimeType: string, bytes: Buffer, extra: Record<string, any> = {}) =>
  ({ id, name, type, mimeType, fileData: bytes.toString("base64"), extractedData: {}, linkedProfiles: [], tags: [], createdAt: new Date().toISOString(), ...extra });

describe("a PDF is shown one page at a time (M12)", () => {
  it("answers with the page asked for as a picture, its number and the page count; a page past the end is the last", async () => {
    const pdf = await makePdf(3);
    h = await startHarness({ documents: [seedDoc("pdf-1", "Lease agreement", "contract", "application/pdf", pdf)] });
    const { pdfPreviewAvailable } = await import("../server/document-image");
    expect(await pdfPreviewAvailable()).toBe(true);
    const page = async (n?: number) => {
      const r = await h!.api("POST", "/api/mcp", call("portol_retrieve_document", { query: "lease", documentId: "pdf-1", ...(n === undefined ? {} : { page: n }) }));
      expect(r.data.result.content.map((c: any) => c.type)).toEqual(["text", "image"]);
      return { info: JSON.parse(r.data.result.content[0].text), image: Buffer.from(r.data.result.content[1].data, "base64"), sc: r.data.result.structuredContent };
    };
    const one = await page();
    expect(one.info.picture).toMatchObject({ attached: true, kind: "pdf", page: 1, pageCount: 3 });
    expect(one.info.note).toMatch(/one page at a time/);
    const meta = await sharp(one.image).metadata();
    expect(meta.format).toBe("jpeg");
    expect(Math.max(meta.width || 0, meta.height || 0)).toBe(MODEL_IMAGE_MAX_DIM);
    // The page is DRAWN (text included), not a blank sheet: it is not one flat colour.
    const stats = await sharp(one.image).stats();
    expect(stats.channels[0].min).toBeLessThan(120);
    const two = await page(2);
    expect(two.info.picture.page).toBe(2);
    expect(two.image.equals(one.image)).toBe(false);
    expect((await page(99)).info.picture.page).toBe(3);
    expect((await page(-4)).info.picture.page).toBe(1);
    expect(two.sc.documents[0].picture).toMatchObject({ kind: "pdf", page: 2, pageCount: 3, image: 1 });
  }, 60_000);

  it("a PDF saved under a generic type is still a PDF; one that cannot be opened says why and sends no picture", async () => {
    const pdf = await makePdf(1);
    h = await startHarness({ documents: [
      seedDoc("pdf-generic", "Scan from the bank", "other", "application/octet-stream", pdf),
      seedDoc("pdf-broken", "Broken upload", "other", "application/pdf", Buffer.from("%PDF-1.7\n%%EOF garbage")),
    ] });
    const ok = await h.api("POST", "/api/mcp", call("portol_retrieve_document", { query: "x", documentId: "pdf-generic" }));
    expect(ok.data.result.content.map((c: any) => c.type)).toEqual(["text", "image"]);
    const bad = await h.api("POST", "/api/mcp", call("portol_retrieve_document", { query: "x", documentId: "pdf-broken" }));
    expect(bad.data.result.content.map((c: any) => c.type)).toEqual(["text"]);
    expect(JSON.parse(bad.data.result.content[0].text).picture).toMatchObject({ attached: false, kind: "pdf" });
  }, 60_000);
});

describe("several documents, with what to print beside each (M12)", () => {
  async function three() {
    const png = (c: string) => sharp({ create: { width: 800, height: 500, channels: 3, background: c } }).png().toBuffer();
    return startHarness({ documents: [
      seedDoc("ins-1", "Auto insurance card", "insurance_card", "image/png", await png("#cc3300"), { extractedData: { "Expiration Date": "2027-06-30", policyNumber: "P-1" } }),
      seedDoc("ins-2", "Health insurance card", "insurance_card", "image/png", await png("#0033cc"), { extractedData: { effectiveDate: "2026-01-01" } }),
      seedDoc("ins-3", "Insurance policy", "insurance_policy", "application/pdf", await makePdf(2, "Policy")),
      seedDoc("lic-1", "Driver's License", "drivers_license", "image/png", await png("#22aa55"), { extractedData: { "Expiration Date": "2034-03-12", "Issue Date": "2026-02-01", dateOfBirth: "1990-01-01" } }),
    ] });
  }

  it("max shows that many matches, each with its own picture, in the order listed", async () => {
    h = await three();
    const r = await h.api("POST", "/api/mcp", call("portol_retrieve_document", { query: "insurance", max: 5 }));
    const blocks = r.data.result.content;
    expect(blocks.map((c: any) => c.type)).toEqual(["text", "image", "image", "image"]);
    const info = JSON.parse(blocks[0].text);
    expect(info.shown.map((d: any) => d.id).sort()).toEqual(["ins-1", "ins-2", "ins-3"]);
    expect(info.shown.map((d: any) => d.picture.image)).toEqual([1, 2, 3]);
    expect(info.documents).toHaveLength(3);
    // Shared answer: each picture is smaller than a document shown alone.
    for (const b of blocks.slice(1)) {
      const m = await sharp(Buffer.from(b.data, "base64")).metadata();
      expect(Math.max(m.width || 0, m.height || 0)).toBeLessThanOrEqual(1024);
    }
    // Without max, one document — as before.
    const one = await h.api("POST", "/api/mcp", call("portol_retrieve_document", { query: "insurance" }));
    expect(one.data.result.content.filter((c: any) => c.type === "image")).toHaveLength(1);
    expect(JSON.parse(one.data.result.content[0].text).documents).toBeUndefined();
  }, 60_000);

  it("documentIds shows exactly those, in the order asked, and names an id that is not a document", async () => {
    h = await three();
    const r = await h.api("POST", "/api/mcp", call("portol_retrieve_document", { query: "x", documentIds: ["lic-1", "nope", "ins-1"] }));
    const info = JSON.parse(r.data.result.content[0].text);
    expect(info.shown.map((d: any) => d.id)).toEqual(["lic-1", "ins-1"]);
    expect(info.notFoundIds).toEqual(["nope"]);
    expect(r.data.result.content.filter((c: any) => c.type === "image")).toHaveLength(2);
    for (const bad of [[], "lic-1", [1, 2], [""], {}]) {
      const b = await h.api("POST", "/api/mcp", call("portol_retrieve_document", { query: "x", documentIds: bad }));
      expect(JSON.parse(b.data.result.content[0].text).found, JSON.stringify(bad)).toBe(false);
    }
    const none = await h.api("POST", "/api/mcp", call("portol_retrieve_document", { query: "x", documentIds: ["a", "b"] }));
    expect(JSON.parse(none.data.result.content[0].text).found).toBe(false);
    // More than six ids: six are shown.
    const many = await h.api("POST", "/api/mcp", call("portol_retrieve_document", { query: "x", max: 50 }));
    expect(JSON.parse(many.data.result.content[0].text).shown.length).toBeLessThanOrEqual(6);
  }, 60_000);

  it("names the kind and lists the document's own dates (never a person's birthday), for the view and for the model", async () => {
    h = await three();
    const r = await h.api("POST", "/api/mcp", call("portol_retrieve_document", { query: "x", documentId: "lic-1" }));
    const doc = r.data.result.structuredContent.documents[0];
    expect(doc.typeLabel).toBe("Drivers License");
    expect(doc.dates.map((d: any) => d.date)).toEqual(["2026-02-01", "2034-03-12"]);
    expect(doc.dates.map((d: any) => d.label.toLowerCase())).toEqual(["issue date", "expiration date"]);
    expect(JSON.stringify(doc.dates)).not.toContain("1990-01-01");
    expect(doc.openInPortol).toMatch(/\/#\/documents\/lic-1$/);
    // No address of a FILE anywhere in the answer: the only link is the document's page in the app.
    const whole = JSON.stringify({ t: r.data.result.content[0].text, sc: r.data.result.structuredContent });
    expect(whole).not.toMatch(/supabase|storage\/v1|token=|signature=|X-Amz|\/api\/documents\/[^"]*\/file/i);
    const { documentTypeLabel } = await import("../server/document-view");
    expect(documentTypeLabel("w2")).toBe("W2");
    expect(documentTypeLabel("other")).toBe("Document");
    expect(documentTypeLabel("vehicle_registration")).toBe("Vehicle Registration");
  }, 60_000);

  it("every document answer says the document may be out of date and nothing is to be changed from it", async () => {
    h = await three();
    const r = await h.api("POST", "/api/mcp", call("portol_retrieve_document", { query: "x", documentId: "lic-1" }));
    expect(JSON.parse(r.data.result.content[0].text).caution).toMatch(/may be out of date[\s\S]*Never change a saved address/);
    const init = await h.api("POST", "/api/mcp", { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } });
    expect(init.data.result.instructions).toMatch(/Never change a saved address, profile field or any other record because a document/);
    const list = await h.api("POST", "/api/mcp", { jsonrpc: "2.0", id: 2, method: "tools/list" });
    expect(list.data.result.tools.find((t: any) => t.name === "portol_retrieve_document").description).toMatch(/may be out of date/);
  }, 60_000);
});

describe("a connection limited to some profiles sees only their documents (M12)", () => {
  it("another person's document is not found by words, by id or in a list — and its picture never leaves", async () => {
    const png = (c: string) => sharp({ create: { width: 300, height: 200, channels: 3, background: c } }).png().toBuffer();
    h = await startHarness({
      profiles: [
        { id: "p-self", name: "Me", type: "self", fields: {}, tags: [] },
        { id: "p-ada", name: "Ada", type: "person", fields: {}, tags: [] },
        { id: "p-bram", name: "Bram", type: "person", fields: {}, tags: [] },
      ] as any,
      documents: [
        seedDoc("d-ada", "Ada passport", "passport", "image/png", await png("#cc3300"), { linkedProfiles: ["p-ada"] }),
        seedDoc("d-bram", "Bram passport", "passport", "image/png", await png("#0033cc"), { linkedProfiles: ["p-bram"] }),
      ],
    });
    const made = await h.api("POST", "/api/connected-apps/keys", { name: "Ada only", grant: { categories: { documents: "read", people: "read" }, profiles: ["p-ada"] } });
    expect(made.status, JSON.stringify(made.data)).toBe(201);
    const auth = { authorization: `Bearer ${made.data.token}` };
    const ask = async (args: any) => (await h!.api("POST", "/api/mcp", call("portol_retrieve_document", args), auth)).data.result;

    const tools = (await h.api("POST", "/api/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list" }, auth)).data.result.tools.map((t: any) => t.name);
    expect(tools).toContain("portol_retrieve_document");

    const own = await ask({ query: "passport", max: 6 });
    expect(own.isError).toBe(false);
    expect(own.structuredContent.documents.map((d: any) => d.id)).toEqual(["d-ada"]);
    expect(own.content.filter((c: any) => c.type === "image")).toHaveLength(1);

    // Words that match both people's documents find only the one it may read.
    const byWords = await ask({ query: "Bram passport", max: 6 });
    expect(byWords.structuredContent.documents.map((d: any) => d.id)).toEqual(["d-ada"]);
    expect(JSON.stringify(byWords)).not.toMatch(/d-bram|Bram passport/);
    for (const args of [{ query: "Bram" }, { query: "x", documentId: "d-bram" }, { query: "x", documentIds: ["d-bram"] }]) {
      const r = await ask(args);
      expect(r.content.map((c: any) => c.type), JSON.stringify(args)).toEqual(["text"]);
      expect(r.content[0].text, JSON.stringify(args)).not.toMatch(/Bram/);
    }
    const mixed = await ask({ query: "x", documentIds: ["d-bram", "d-ada"] });
    expect(mixed.structuredContent.documents.map((d: any) => d.id)).toEqual(["d-ada"]);
    expect(mixed.structuredContent.notFoundIds).toEqual(["d-bram"]);
    expect(mixed.content.filter((c: any) => c.type === "image")).toHaveLength(1);

    // The same account's unlimited key sees both: the limit is the connection's.
    const both = (await h.api("POST", "/api/mcp", call("portol_retrieve_document", { query: "passport", max: 6 }))).data.result;
    expect(both.structuredContent.documents.map((d: any) => d.id).sort()).toEqual(["d-ada", "d-bram"]);
  }, 60_000);
});

describe("a PDF is somebody else's program: it is drawn in a process that can be stopped (M12)", () => {
  const fixture = (name: string) => readFileSync(join(__dirname, "fixtures/hostile-pdf", name));
  /** The longest this process's own event loop was held up while `fn` ran. */
  async function withLag<T>(fn: () => Promise<T>): Promise<{ value: T; lag: number; ms: number }> {
    let lag = 0, last = Date.now();
    const tick = setInterval(() => { const now = Date.now(); lag = Math.max(lag, now - last - 25); last = now; }, 25);
    const t0 = Date.now();
    try { return { value: await fn(), lag, ms: Date.now() - t0 }; } finally { clearInterval(tick); }
  }

  it("a drawing that calls itself, nested 'billion laughs' forms and a stream that inflates to gigabytes are stopped — the server stays awake", async () => {
    const { pdfPageForModel, PDF_RENDER_TIMEOUT_MS } = await import("../server/document-image");
    // 663 bytes that hung the whole server for ten minutes; 3 KB that took 3 GB; 11 KB that inflate to 4 GB.
    const [selfRef, laughs, bomb] = await Promise.all(["form_selfrec.pdf", "form_laughs.pdf", "bomb_ops_4gb_dbl.pdf"].map((f) =>
      withLag(() => pdfPageForModel(fixture(f), 1))));
    for (const [name, r] of [["self-calling form", selfRef], ["nested forms", laughs], ["inflating stream", bomb]] as const) {
      expect(r.value.ok, name).toBe(false);
      expect((r.value as any).reason, name).toMatch(/took too long to draw|too heavy to preview|could not be drawn|busy drawing/);
      // Queued one behind the other, each inside its own bound.
      expect(r.ms, name).toBeLessThan(3 * PDF_RENDER_TIMEOUT_MS + 6_000);
      // The event loop of THIS process was never held: a timer could always fire.
      expect(r.lag, name).toBeLessThan(1_000);
    }
    // And the next ordinary PDF is drawn as usual.
    const ok = await pdfPageForModel(await makePdf(1), 1);
    expect(ok.ok).toBe(true);
  }, 120_000);

  it("the drawing process is handed none of the server's environment", () => {
    const src = readFileSync(join(__dirname, "../server/document-image.ts"), "utf8");
    const spawnAt = src.indexOf("spawn(process.execPath");
    expect(spawnAt).toBeGreaterThan(-1);
    const call = src.slice(spawnAt, src.indexOf("windowsHide", spawnAt));
    expect(call).toMatch(/env: \{ PATH:/);
    expect(call).not.toMatch(/\.\.\.process\.env|env: process\.env/);
    // pdf.js never runs in the server's own process.
    expect(src).not.toMatch(/await import\([^)]*pdfName/);
    expect(src.slice(0, src.indexOf("const PDF_CHILD"))).not.toMatch(/pdfjs-dist\/legacy/);
  });

  it("a page whose image is too large to draw is shown with what is missing said, not passed off as whole", async () => {
    h = await startHarness({ documents: [seedDoc("pdf-big-image", "Big scan", "other", "application/pdf", fixture("img7k_gray49mp.pdf"))] });
    const r = await h.api("POST", "/api/mcp", call("portol_retrieve_document", { query: "x", documentId: "pdf-big-image" }));
    const pic = r.data.result.structuredContent.documents[0].picture;
    expect(pic.attached).toBe(true);
    expect(pic.incomplete).toBe(true);
    expect(pic.incompleteNote).toMatch(/not shown/);
  }, 60_000);
});
