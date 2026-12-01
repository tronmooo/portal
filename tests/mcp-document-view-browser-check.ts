// The MCP App view, in a real browser, hosted the way a client hosts it:
//   npx tsx tests/mcp-document-view-browser-check.ts
// A stand-in host page puts the view in a sandboxed frame (scripts only, the
// spec's default policy as a CSP), answers `ui/initialize`, waits for
// `ui/notifications/initialized` and then posts a real tool result — the one
// the REAL /api/mcp route returns for a photographed document. Passes when the
// photo is on screen at the size the view asked for. Touches no account.
import { chromium } from "./helpers/live-browser";
import sharp from "sharp";
import { startHarness } from "./helpers/route-harness";

const CSP = "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; media-src 'self' data:; connect-src 'none';";
let failed = 0;
const check = (ok: boolean, what: string) => { console.log(`${ok ? "PASS" : "FAIL"}  ${what}`); if (!ok) failed++; };

async function main() {
  const w = 3000, hgt = 1900, raw = Buffer.alloc(w * hgt * 3);
  for (let i = 0; i < raw.length; i++) raw[i] = (i * 2654435761) >>> 24;
  const photo = await sharp(raw, { raw: { width: w, height: hgt, channels: 3 } }).jpeg({ quality: 85 }).toBuffer();
  const h = await startHarness({ documents: [{ id: "doc-1", name: "Driver's License", type: "drivers_license", mimeType: "image/jpeg", fileData: photo.toString("base64"), extractedData: {}, linkedProfiles: [], tags: [], createdAt: new Date().toISOString() }] });
  const rpc = async (method: string, params?: any) => (await h.api("POST", "/api/mcp", { jsonrpc: "2.0", id: 1, method, ...(params ? { params } : {}) })).data.result;
  const tool = (await rpc("tools/list")).tools.find((t: any) => t.name === "portol_retrieve_document");
  const html: string = (await rpc("resources/read", { uri: tool._meta.ui.resourceUri })).contents[0].text;
  const result = await rpc("tools/call", { name: "portol_retrieve_document", arguments: { query: "drivers license" } });
  // The harness listens on http; production's link is https, the only kind the view will open.
  result.content[0].text = result.content[0].text.replace(/"openInPortol": "http:\/\/[^/"]+/, '"openInPortol": "https://portol.example');
  const noPicture = await rpc("tools/call", { name: "portol_retrieve_document", arguments: { query: "nothing like this exists zzz" } });
  await h.close();
  check(result.content.map((c: any) => c.type).join(",") === "text,image", "the route's result carries the details and the picture");

  const browser = await chromium.launch();
  for (const [label, viewport, opts] of [["phone", { width: 390, height: 800 }, { hasTouch: true, isMobile: true }], ["desktop", { width: 1100, height: 800 }, {}]] as const) {
    for (const [what, payload] of [["a photo", result], ["no match", noPicture]] as const) {
      const page = await (await browser.newContext({ viewport, ...opts })).newPage();
      const errors: string[] = [];
      page.on("pageerror", (e) => errors.push(String(e)));
      page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });
      const requests: string[] = [];
      page.on("request", (r) => { if (!r.url().startsWith("data:") && !r.url().startsWith("about:")) requests.push(r.url()); });
      await page.setContent(`<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><body style="margin:0"><iframe id="f" sandbox="allow-scripts" style="width:100%;height:0;border:0"></iframe></body>`);
      await page.evaluate(({ html, csp, payload }) => {
        const log: any[] = []; (window as any).__log = log;
        const f = document.getElementById("f") as HTMLIFrameElement;
        window.addEventListener("message", (e) => {
          const d = e.data; if (!d || d.jsonrpc !== "2.0") return;
          log.push(d.method || "response");
          if (d.method === "ui/initialize") f.contentWindow!.postMessage({ jsonrpc: "2.0", id: d.id, result: { protocolVersion: "2026-01-26", hostInfo: { name: "test-host", version: "1" }, hostCapabilities: {}, hostContext: { displayMode: "inline" } } }, "*");
          if (d.method === "ui/notifications/initialized") f.contentWindow!.postMessage({ jsonrpc: "2.0", method: "ui/notifications/tool-result", params: payload }, "*");
          if (d.method === "ui/notifications/size-changed") { (window as any).__height = d.params.height; f.style.height = d.params.height + "px"; }
          if (d.method === "ui/open-link") (window as any).__opened = d.params.url;
        });
        f.srcdoc = html.replace("<head>", `<head><meta http-equiv="Content-Security-Policy" content="${csp}">`);
      }, { html, csp: CSP, payload });
      const frame = page.frameLocator("#f");
      if (what === "a photo") {
        await frame.locator("#pic").waitFor({ state: "visible", timeout: 15000 }).catch(() => {});
        const img = await frame.locator("#pic").evaluate((el: HTMLImageElement) => ({ nw: el.naturalWidth, nh: el.naturalHeight, w: el.clientWidth, shown: el.complete && el.naturalWidth > 0 })).catch(() => null);
        check(!!img && img.shown && img.nw === 1568, `${label}: the photo is decoded and drawn (${img ? `${img.nw}×${img.nh} natural, ${img.w}px wide` : "not found"})`);
        await page.waitForFunction(() => (window as any).__height > 150, undefined, { timeout: 5000 }).catch(() => {});
        const height = await page.evaluate(() => (window as any).__height);
        check(height > 150, `${label}: the view asked for a height that fits the photo (${height}px)`);
        const box = await page.locator("#f").boundingBox();
        check(!!box && box.width <= viewport.width && !!img && img.w <= viewport.width, `${label}: it fits the width of the conversation`);
        check((await frame.locator("#name").textContent()) === "Driver's License", `${label}: it names the document`);
        await frame.locator("#open").click();
        await page.waitForFunction(() => !!(window as any).__opened, undefined, { timeout: 3000 }).catch(() => {});
        check(String(await page.evaluate(() => (window as any).__opened)).endsWith("/#/documents/doc-1"), `${label}: Open in Portol asks the host to open the document's page`);
      } else {
        await frame.locator("#status").filter({ hasText: /No matching document/ }).waitFor({ timeout: 8000 }).catch(() => {});
        check(/No matching document/.test((await frame.locator("#status").textContent()) || ""), `${label}: with no document it says so, and draws no broken image`);
        check(await frame.locator("#pic").isHidden(), `${label}: …no image element is shown`);
      }
      const log: string[] = await page.evaluate(() => (window as any).__log);
      check(log[0] === "ui/initialize" && log[1] === "ui/notifications/initialized" && log.includes("ui/notifications/size-changed"), `${label} (${what}): handshake in order (${[...new Set(log)].join(" → ")})`);
      check(errors.length === 0 && requests.length === 0, `${label} (${what}): no script error, nothing blocked by the policy, no network request (${[...errors, ...requests].join("; ") || "none"})`);
      if (what === "a photo") await page.screenshot({ path: `${process.env.SHOT_DIR || "."}/mcp-view-${label}.png` }).catch(() => {});
      await page.context().close();
    }
  }
  await browser.close();
  console.log(failed ? `\nFAILED (${failed})` : "\nALL PASS");
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
