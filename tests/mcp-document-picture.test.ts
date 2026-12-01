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
    expect(details.picture.reason).toMatch(/application\/pdf/);
    expect(details.openInPortol).toContain(pdf.id);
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
    expect(tool._meta.ui.resourceUri).toBe("ui://portol/document-picture");
    expect(tool._meta["ui/resourceUri"]).toBe("ui://portol/document-picture");
    // Only that tool: no other tool's result is handed to a view.
    expect(tools.filter((t) => t._meta).map((t) => t.name)).toEqual(["portol_retrieve_document"]);

    const res = await h.api("POST", "/api/mcp", { jsonrpc: "2.0", id: 3, method: "resources/list" });
    expect(res.data.result.resources.map((r: any) => r.uri)).toEqual(["ui://portol/document-picture"]);
    const read = await h.api("POST", "/api/mcp", { jsonrpc: "2.0", id: 4, method: "resources/read", params: { uri: "ui://portol/document-picture" } });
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
