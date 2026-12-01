// Live check (deployed app or the isolated stack, smoke account):
//   npx tsx tests/live-mcp-hostile-pdf-check.ts
// A PDF is somebody else's program (CLAUDE.md M12). On the DEPLOYED function:
// a 663-byte PDF whose drawing calls itself, and an 11 KB one that inflates to
// gigabytes, are answered with a reason inside the bound — and the app goes on
// answering other requests meanwhile. Then an ordinary PDF still draws.
// Holds the smoke account's gate lock while it writes (runWorkflowCheck).
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { api as rawApi } from "./smoke/fixture/api";
import { runWorkflowCheck, detail } from "./helpers/live-workflow";
import { callTool, everything, toolText } from "./helpers/mcp-live";

runWorkflowCheck("live-mcp-hostile-pdf-check", async ({ tag, check, section, cleanup, call }) => {
  const key = await call("POST", "/connected-apps/keys", { name: `Hostile ${tag} key`, grant: everything("none", { documents: "read" }) });
  if (key.status !== 201) throw new Error(`key: ${detail(key)}`);
  cleanup(async () => { await call("DELETE", `/connected-apps/${key.data.connection.id}`); });
  const token = key.data.token as string;
  const put = async (name: string, file: string) => {
    const bytes = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "fixtures/hostile-pdf", file));
    const r = await call("POST", "/documents", { name, type: "other", mimeType: "application/pdf", fileData: bytes.toString("base64") });
    if (!(r.status < 300) || !r.data?.id) throw new Error(`upload ${file}: ${detail(r)}`);
    cleanup(async () => { await call("DELETE", `/documents/${r.data.id}`); });
    return r.data.id as string;
  };

  section("a PDF that never finishes drawing is stopped, and the app stays awake");
  for (const [what, file] of [["a drawing that calls itself (663 bytes)", "form_selfrec.pdf"], ["a stream that inflates to gigabytes (11 KB)", "bomb_ops_4gb_dbl.pdf"]] as const) {
    const id = await put(`MCP ${tag} ${file}`, file);
    let worstPing = 0, pings = 0, stop = false;
    const pinger = (async () => {
      while (!stop) {
        const t0 = Date.now();
        const v = await rawApi("GET", "/version");
        if (v.status === 200) { pings++; worstPing = Math.max(worstPing, Date.now() - t0); }
        await new Promise((r) => setTimeout(r, 400));
      }
    })();
    const t0 = Date.now();
    const r = await callTool(token, "portol_retrieve_document", { query: "x", documentId: id });
    const ms = Date.now() - t0;
    stop = true; await pinger;
    const pic = r.data?.result?.structuredContent?.documents?.[0]?.picture;
    check(r.status === 200 && r.data?.result?.isError === false && pic?.attached === false && /took too long|too heavy|could not be drawn/.test(String(pic?.reason)),
      `${what}: answered with a reason, no picture (${ms} ms; ${JSON.stringify(pic)}; ${toolText(r).slice(0, 80)})`);
    check(ms < 30_000, `${what}: inside the bound (${ms} ms)`);
    check(pings >= 3 && worstPing < 5_000, `${what}: other requests were answered meanwhile (${pings} pings, slowest ${worstPing} ms)`);
  }

  section("the next ordinary PDF draws");
  const { PDFDocument, StandardFonts } = await import("pdf-lib");
  const doc = await PDFDocument.create();
  doc.addPage([612, 792]).drawText(`MCP ${tag} after`, { x: 60, y: 700, size: 30, font: await doc.embedFont(StandardFonts.Helvetica) });
  const made = await call("POST", "/documents", { name: `MCP ${tag} ordinary`, type: "other", mimeType: "application/pdf", fileData: Buffer.from(await doc.save()).toString("base64") });
  cleanup(async () => { if (made.data?.id) await call("DELETE", `/documents/${made.data.id}`); });
  const ok = await callTool(token, "portol_retrieve_document", { query: "x", documentId: made.data?.id });
  check((ok.data?.result?.content ?? []).map((b: any) => b.type).join(",") === "text,image", `an ordinary PDF is drawn right after (${(ok.data?.result?.content ?? []).map((b: any) => b.type).join(",")})`);
});
