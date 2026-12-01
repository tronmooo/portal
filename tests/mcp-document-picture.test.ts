// An outside AI app asked for a document must be able to SEE it (owner,
// 2026-12-01: "when I asked for my drivers license it just extracted the data.
// It didn't actually pull up the photo"). Driven through the real /api/mcp
// route: the stored picture comes back as an MCP image block, sized for a
// model, and only to a connection that may read Documents.
import { describe, it, expect, afterEach } from "vitest";
import sharp from "sharp";
import { startHarness, type Harness } from "./helpers/route-harness";
import { MODEL_IMAGE_MAX_BYTES, MODEL_IMAGE_MAX_DIM, imageForModel } from "../server/document-image";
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

  it("only the server-side option adds the file: a caller's argument cannot, and chat never asks", () => {
    const engine = readFileSync(join(__dirname, "../server/ai-engine.ts"), "utf8");
    // Set in exactly one place, from the option runToolDirect's caller passes…
    expect(engine.match(/__includeFile = true/g) || []).toHaveLength(1);
    expect(engine).toMatch(/if \(extras\?\.includeDocumentFile && name === "retrieve_document"\) \(input as any\)\.__includeFile = true;/);
    // …after the caller's own `__` keys were dropped.
    const direct = engine.slice(engine.indexOf("export async function runToolDirect"), engine.indexOf("async function executeToolInner"));
    expect(direct.indexOf('if (!k.startsWith("__")) cleaned[k] = v;')).toBeGreaterThan(-1);
    expect(direct.indexOf('if (!k.startsWith("__")) cleaned[k] = v;')).toBeLessThan(direct.indexOf("__includeFile = true"));
    // The MCP door is the one that passes it.
    expect(readFileSync(join(__dirname, "../server/mcp-routes.ts"), "utf8")).toMatch(/includeDocumentFile: true/);
  });
});

describe("imageForModel", () => {
  it("refuses what is not a picture and never returns an empty image", async () => {
    expect((await imageForModel(Buffer.from("x"), "application/pdf")).ok).toBe(false);
    expect((await imageForModel(Buffer.alloc(0), "image/png")).ok).toBe(false);
    const broken = await imageForModel(Buffer.from("not an image at all"), "image/heic");
    expect(broken.ok).toBe(false);
  });
});
