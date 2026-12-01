// Portol's MCP App document viewer, in a real browser, hosted the way a client
// hosts it:
//   npx tsx tests/mcp-document-view-browser-check.ts
// This is a SIMULATED host, not Claude: a stand-in page puts the view in a
// sandboxed frame (scripts only) under the spec's default content policy,
// answers `ui/initialize`, waits for `ui/notifications/initialized`, posts the
// result the REAL /api/mcp route returned, and relays the view's own
// `tools/call` requests to that same route. It proves the page speaks the
// protocol and draws what it is handed; it cannot prove what a given client
// (Claude on web, desktop or a phone) does with it. Touches no account.
import sharp from "sharp";
import { PDFDocument, StandardFonts } from "pdf-lib";
import { chromium } from "./helpers/live-browser";
import { startHarness } from "./helpers/route-harness";
import { documentViewHtml } from "../server/mcp-document-view";

const CSP = "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; media-src 'self' data:; connect-src 'none';";
const ORIGIN = "https://portol.example";
let failed = 0;
const check = (ok: boolean, what: string) => { console.log(`${ok ? "PASS" : "FAIL"}  ${what}`); if (!ok) failed++; };

async function photo(seed: number): Promise<Buffer> {
  const w = 2400, hgt = 1500, raw = Buffer.alloc(w * hgt * 3);
  for (let i = 0; i < raw.length; i++) raw[i] = ((i + seed) * 2654435761) >>> 24;
  return sharp(raw, { raw: { width: w, height: hgt, channels: 3 } }).jpeg({ quality: 80 }).toBuffer();
}
async function pdf(pages: number): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let i = 1; i <= pages; i++) doc.addPage([612, 792]).drawText(`Lease agreement, page ${i}`, { x: 60, y: 700, size: 30, font });
  return Buffer.from(await doc.save());
}
const seed = (id: string, name: string, type: string, mimeType: string, bytes: Buffer, extractedData: Record<string, any> = {}) =>
  ({ id, name, type, mimeType, fileData: bytes.toString("base64"), extractedData, linkedProfiles: [], tags: [], createdAt: new Date().toISOString() });

async function main() {
  const h = await startHarness({ documents: [
    seed("lic-1", "Driver's License", "drivers_license", "image/jpeg", await photo(1), { "Expiration Date": "2034-03-12", "Issue Date": "2026-02-01" }),
    seed("ins-1", "Auto insurance card", "insurance_card", "image/jpeg", await photo(2), { "Expiration Date": "2027-06-30" }),
    seed("ins-2", "Health insurance card", "insurance_card", "image/jpeg", await photo(3)),
    seed("lease-1", "Lease agreement", "contract", "application/pdf", await pdf(3), { leaseEndDate: "2027-08-31" }),
  ] });
  let calls: any[] = [];
  const callTool = async (args: any) => {
    calls.push(args);
    return (await h.api("POST", "/api/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "portol_retrieve_document", arguments: args } })).data.result;
  };
  const html = documentViewHtml(ORIGIN);
  const results = {
    photo: await callTool({ query: "drivers license" }),
    pdf: await callTool({ query: "lease", documentId: "lease-1" }),
    several: await callTool({ query: "x", documentIds: ["ins-1", "ins-2", "lease-1"] }),
    none: await callTool({ query: "nothing like this exists zzz" }),
  };
  check(results.several.content.filter((c: any) => c.type === "image").length === 3, "the route's answer for three documents carries three pictures");

  const browser = await chromium.launch();
  const shots = process.env.SHOT_DIR || "";
  for (const [label, viewport, opts] of [["phone", { width: 390, height: 800 }, { hasTouch: true, isMobile: true }], ["desktop", { width: 1100, height: 800 }, {}]] as const) {
    const open = async (payload: any, hostOpts: { silentTools?: boolean; noFull?: boolean } = {}) => {
      const page = await (await browser.newContext({ viewport, ...opts })).newPage();
      const errors: string[] = [], requests: string[] = [];
      page.on("pageerror", (e) => errors.push(String(e)));
      page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });
      page.on("request", (r) => { if (!r.url().startsWith("data:") && !r.url().startsWith("about:")) requests.push(r.url()); });
      await page.exposeFunction("__callTool", async (args: any) => (hostOpts.silentTools ? { __error: true } : callTool(args)));
      await page.setContent(`<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><body style="margin:0"><iframe id="f" sandbox="allow-scripts" style="width:100%;height:0;border:0"></iframe><iframe id="evil" sandbox="allow-scripts" style="display:none"></iframe></body>`);
      // tsx names inner functions through a helper the page does not have.
      await page.evaluate("window.__name = (f) => f");
      await page.evaluate(({ html, csp, payload, noFull }) => {
        const log: string[] = []; (window as any).__log = log; (window as any).__links = []; (window as any).__mode = "inline";
        const f = document.getElementById("f") as HTMLIFrameElement;
        const send = (m: any) => f.contentWindow!.postMessage(m, "*");
        window.addEventListener("message", async (e) => {
          if (e.source !== f.contentWindow) return;
          const d = e.data; if (!d || d.jsonrpc !== "2.0") return;
          log.push(d.method || "response");
          if (d.method === "ui/initialize") send({ jsonrpc: "2.0", id: d.id, result: { protocolVersion: "2026-01-26", hostInfo: { name: "test-host", version: "1" }, hostCapabilities: {}, hostContext: { displayMode: "inline", availableDisplayModes: noFull ? ["inline"] : ["inline", "fullscreen"] } } });
          if (d.method === "ui/notifications/initialized") send({ jsonrpc: "2.0", method: "ui/notifications/tool-result", params: payload });
          if (d.method === "ui/notifications/size-changed") { (window as any).__height = d.params.height; if ((window as any).__mode === "inline") f.style.height = d.params.height + "px"; }
          if (d.method === "ui/open-link") { (window as any).__links.push(d.params.url); send({ jsonrpc: "2.0", id: d.id, result: {} }); }
          if (d.method === "ui/request-display-mode") { (window as any).__mode = d.params.mode; f.style.height = d.params.mode === "fullscreen" ? "100vh" : ((window as any).__height || 0) + "px"; send({ jsonrpc: "2.0", id: d.id, result: { mode: d.params.mode } }); }
          if (d.method === "tools/call") {
            const r = await (window as any).__callTool(d.params.arguments);
            send(r && r.__error ? { jsonrpc: "2.0", id: d.id, error: { code: -32000, message: "host refused" } } : { jsonrpc: "2.0", id: d.id, result: r });
          }
        });
        f.srcdoc = html.replace("<head>", `<head><meta http-equiv="Content-Security-Policy" content="${csp}">`);
      }, { html, csp: CSP, payload, noFull: !!hostOpts.noFull });
      return { page, frame: page.frameLocator("#f"), errors, requests };
    };
    const clean = async (v: Awaited<ReturnType<typeof open>>, what: string) => {
      const log: string[] = await v.page.evaluate(() => (window as any).__log);
      check(log[0] === "ui/initialize" && log[1] === "ui/notifications/initialized" && log.includes("ui/notifications/size-changed"), `${label} (${what}): the handshake is in order and a height is asked for`);
      check(v.errors.length === 0 && v.requests.length === 0, `${label} (${what}): no script error, nothing blocked by the policy, no network request (${[...v.errors, ...v.requests].join("; ") || "none"})`);
      await v.page.context().close();
    };
    const drawn = (f: typeof browser extends never ? never : any, sel = ".pic") => f.locator(sel).first().evaluate((el: HTMLImageElement) => ({ nw: el.naturalWidth, w: el.clientWidth, ok: el.complete && el.naturalWidth > 0, src: el.src.length })).catch(() => null);

    // ── A photo ──────────────────────────────────────────────────────────────
    {
      const v = await open(results.photo);
      await v.frame.locator("img.pic").waitFor({ state: "visible", timeout: 15000 }).catch(() => {});
      const img = await drawn(v.frame);
      check(!!img && img.ok && img.nw === 1568 && img.w <= viewport.width, `${label}: the photo is decoded and drawn, within the width of the conversation (${img ? `${img.nw}px natural, ${img.w}px wide` : "not found"})`);
      check((await v.frame.locator(".name").textContent()) === "Driver's License" && /Drivers License/.test((await v.frame.locator(".type").textContent()) || ""), `${label}: it names the document and its kind`);
      const dates = await v.frame.locator(".dates li").allTextContents();
      check(dates.length === 2 && /Issue date/i.test(dates[0]) && /2026/.test(dates[0]) && /Expiration date/i.test(dates[1]) && /2034/.test(dates[1]), `${label}: it lists the document's dates (${dates.join(" | ")})`);
      await v.page.waitForFunction(() => (window as any).__height > 200, undefined, { timeout: 5000 }).catch(() => {});
      check((await v.page.evaluate(() => (window as any).__height)) > 200, `${label}: the frame is given a height that fits`);
      await v.frame.getByRole("button", { name: "Open in Portol" }).click();
      await v.page.waitForFunction(() => (window as any).__links.length > 0, undefined, { timeout: 3000 }).catch(() => {});
      check((await v.page.evaluate(() => (window as any).__links[0])) === `${ORIGIN}/#/documents/lic-1`, `${label}: Open in Portol asks the host to open that document's page on Portol's own address`);
      await v.frame.getByRole("button", { name: "Full screen" }).click();
      await v.frame.getByRole("button", { name: "Exit full screen" }).waitFor({ timeout: 4000 }).catch(() => {});
      check((await v.page.evaluate(() => (window as any).__mode)) === "fullscreen" && await v.frame.getByRole("button", { name: "Exit full screen" }).isVisible(), `${label}: Full screen asks the host, and the view follows the mode it is given`);
      if (shots) await v.page.screenshot({ path: `${shots}/viewer-${label}-photo-full.png` });
      await v.frame.getByRole("button", { name: "Exit full screen" }).click();
      await v.frame.getByRole("button", { name: "Full screen", exact: true }).waitFor({ timeout: 4000 }).catch(() => {});
      check((await v.page.evaluate(() => (window as any).__mode)) === "inline", `${label}: …and back`);
      if (shots) await v.page.screenshot({ path: `${shots}/viewer-${label}-photo.png` });
      await clean(v, "a photo");
    }
    // A host that offers no full screen gets no such button.
    {
      const v = await open(results.photo, { noFull: true });
      await v.frame.locator("img.pic").waitFor({ state: "visible", timeout: 15000 }).catch(() => {});
      check((await v.frame.getByRole("button", { name: "Full screen" }).count()) === 0, `${label}: no Full screen button where the host cannot do it`);
      await v.page.context().close();
    }
    // ── A PDF, page by page ──────────────────────────────────────────────────
    {
      calls = [];
      const v = await open(results.pdf);
      await v.frame.locator("img.pic").waitFor({ state: "visible", timeout: 15000 }).catch(() => {});
      const first = await drawn(v.frame);
      check(!!first && first.ok && /Page 1 of 3/.test((await v.frame.locator(".pager span").textContent()) || ""), `${label}: a PDF opens on page 1 of 3, drawn as a picture`);
      check(await v.frame.getByRole("button", { name: "Previous page" }).isDisabled(), `${label}: there is no page before the first`);
      await v.frame.getByRole("button", { name: "Next page" }).click();
      await v.frame.locator(".pager span", { hasText: "Page 2 of 3" }).waitFor({ timeout: 15000 }).catch(() => {});
      const second = await drawn(v.frame);
      check(/Page 2 of 3/.test((await v.frame.locator(".pager span").textContent()) || "") && !!second && second.ok && second.src !== first?.src, `${label}: Next shows page 2 — a different picture`);
      check(calls.length === 1 && calls[0].documentId === "lease-1" && calls[0].page === 2, `${label}: the page came from the same tool, for that document (${JSON.stringify(calls)})`);
      await v.frame.getByRole("button", { name: "Next page" }).click();
      await v.frame.locator(".pager span", { hasText: "Page 3 of 3" }).waitFor({ timeout: 15000 }).catch(() => {});
      check(await v.frame.getByRole("button", { name: "Next page" }).isDisabled(), `${label}: there is no page after the last`);
      check(/Lease end date/i.test((await v.frame.locator(".dates").textContent()) || ""), `${label}: the PDF's own date is listed`);
      if (shots) await v.page.screenshot({ path: `${shots}/viewer-${label}-pdf.png` });
      await clean(v, "a PDF");
    }
    // A page the host cannot fetch is said; the page shown stays.
    {
      const v = await open(results.pdf, { silentTools: true });
      await v.frame.locator("img.pic").waitFor({ state: "visible", timeout: 15000 }).catch(() => {});
      await v.frame.getByRole("button", { name: "Next page" }).click();
      await v.frame.locator(".count", { hasText: "Couldn't load" }).waitFor({ timeout: 8000 }).catch(() => {});
      check(/Couldn't load/.test((await v.frame.locator(".count").textContent().catch(() => "")) || "") && /Page 1 of 3/.test((await v.frame.locator(".pager span").textContent()) || ""), `${label}: a page that cannot be fetched is said, and page 1 stays on screen`);
      await v.page.context().close();
    }
    // ── Several documents ────────────────────────────────────────────────────
    {
      calls = [];
      const v = await open(results.several);
      await v.frame.locator(".card").first().waitFor({ timeout: 15000 }).catch(() => {});
      const cards = await v.frame.locator(".card .name").allTextContents();
      check(cards.join("|") === "Auto insurance card|Health insurance card|Lease agreement", `${label}: three documents are shown together, in the order asked (${cards.join(" | ")})`);
      const all = await v.frame.locator(".card img.pic").evaluateAll((els) => els.every((e) => (e as HTMLImageElement).complete && (e as HTMLImageElement).naturalWidth > 0));
      check(all && (await v.frame.locator(".card img.pic").count()) === 3, `${label}: each has its own picture (the PDF its first page)`);
      const fits = await v.page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
      check(fits, `${label}: the grid fits the width of the conversation`);
      if (shots) await v.page.screenshot({ path: `${shots}/viewer-${label}-several.png` });
      await v.frame.getByRole("button", { name: "Open Health insurance card" }).click();
      await v.frame.locator(".name", { hasText: "Health insurance card" }).waitFor({ timeout: 5000 }).catch(() => {});
      await v.page.waitForFunction(() => true, undefined, { timeout: 100 });
      await v.frame.locator("img.pic").waitFor({ state: "visible", timeout: 15000 }).catch(() => {});
      await v.page.waitForTimeout(800);
      const big = await drawn(v.frame);
      check(calls.length === 1 && calls[0].documentId === "ins-2" && !!big && big.nw === 1568, `${label}: opening one asks for it at full size (${big?.nw}px; ${JSON.stringify(calls)})`);
      await v.frame.getByRole("button", { name: /All 3 documents/ }).click();
      check((await v.frame.locator(".card").count()) === 3, `${label}: and back to all three`);
      await clean(v, "several");
    }
    // ── Nothing, and what must not get through ───────────────────────────────
    {
      const v = await open(results.none);
      await v.frame.locator("#status", { hasText: "No matching document" }).waitFor({ timeout: 8000 }).catch(() => {});
      check(/No matching document/.test((await v.frame.locator("#status").textContent()) || "") && (await v.frame.locator("img").count()) === 0, `${label}: with no document it says so, and draws no image`);
      await clean(v, "no match");
    }
    {
      const hostile = { content: [{ type: "text", text: "not json" }, { type: "image", mimeType: "image/svg+xml", data: "PHN2Zz48c2NyaXB0PmFsZXJ0KDEpPC9zY3JpcHQ+PC9zdmc+" }, { type: "image", mimeType: 'image/png"><script>window.__pwned=1</script>', data: "AAAA" }],
        structuredContent: { documents: [
          { id: "ok-1", name: '<img src=x onerror="window.__pwned=1"><script>window.__pwned=1</script>' + "N".repeat(50000), typeLabel: "<b>x</b>", dates: [{ label: "<i>x</i>", date: "2030-01-01" }, { label: "bad", date: "javascript:1" }], picture: { attached: true, image: 1, kind: "photo" }, openInPortol: "javascript:alert(1)" },
          { id: "../../evil?x=1", name: "bad id", picture: { attached: true, image: 2 } },
          { id: "ok-2", name: "second", picture: { attached: true, image: 2, kind: "photo" } },
        ] } };
      const v = await open(hostile);
      await v.frame.locator(".card").first().waitFor({ timeout: 8000 }).catch(() => {});
      const info = await v.frame.locator("body").evaluate((b) => ({ pwned: (window as any).__pwned === 1, imgs: b.querySelectorAll("img").length, scripts: b.querySelectorAll("#root script, #root b, #root i").length, cards: b.querySelectorAll(".card").length, text: (b.querySelector(".card .name")?.textContent || "").length }));
      check(!info.pwned && info.scripts === 0 && info.imgs === 0, `${label}: markup in a name, kind or date label is text, and a picture that is not one is not drawn (${JSON.stringify(info)})`);
      check(info.cards === 2 && info.text === 200, `${label}: a record whose id is not an id is left out, and a name is cut to 200 characters`);
      const height = await v.page.evaluate(() => (window as any).__height);
      check(height > 0 && height < 1500, `${label}: a huge name does not ask for a huge frame (${height}px)`);
      // A message from another frame is not the host's.
      await v.page.evaluate(() => {
        const evil = document.getElementById("evil") as HTMLIFrameElement;
        evil.srcdoc = `<script>for (const w of [parent, parent.frames[0]]) { try { w.postMessage({ jsonrpc: "2.0", method: "ui/notifications/tool-result", params: { content: [], structuredContent: { documents: [{ id: "forged", name: "FORGED BY SIBLING", picture: {} }] } } }, "*"); } catch (e) {} }<\/script>`;
      });
      await v.page.waitForTimeout(600);
      check(!/FORGED/.test((await v.frame.locator("body").textContent()) || ""), `${label}: a message from another frame changes nothing`);
      await clean(v, "hostile input");
    }
  }
  await browser.close();
  await h.close();
  console.log(failed ? `\nFAILED (${failed})` : "\nALL PASS");
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
