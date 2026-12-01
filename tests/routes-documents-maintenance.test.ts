// Document, chat-artifact and capture routes that no test drove
// (docs/WORKFLOW_MATRIX.md):
//
//   POST   /api/documents/:id/reextract        POST /api/documents/reextract-all
//   POST   /api/documents/repair-orphaned-events
//   POST   /api/documents/:id/send-email
//   GET    /api/chat-artifacts                 DELETE /api/chat-artifacts/:id
//   GET    /api/captures
//
// The real routes over the real in-memory storage. The model SDK and the
// e-mail provider are stood in at their boundary; nothing reaches a network.
//
// ORDER MATTERS in this file: the "no AI provider" tests run first, because
// the server keeps the model client it built for as long as the process lives.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { startMemHarness, type MemHarness } from "./helpers/mem-route-harness";
import { makeFakeSupabase, type FakeSupabase } from "./helpers/fake-supabase";

const model = vi.hoisted(() => ({ reply: "" as string | Error, calls: [] as any[] }));
vi.mock("@anthropic-ai/sdk", () => ({
  default: class {
    messages = { create: async (req: any) => {
      model.calls.push(req);
      if (model.reply instanceof Error) throw model.reply;
      return { content: [{ type: "text", text: model.reply }], stop_reason: "end_turn" };
    } };
  },
}));

let h: MemHarness;
let outbound: Array<{ url: string; init: any }>;
let mail: { status: number; body: any };
const realFetch = globalThis.fetch;
const saved = { key: process.env.ANTHROPIC_API_KEY, resend: process.env.RESEND_API_KEY };
let quiet: Array<ReturnType<typeof vi.spyOn>>;

beforeEach(() => {
  model.reply = "{}"; model.calls.length = 0;
  outbound = [];
  mail = { status: 200, body: { id: "email-1" } };
  globalThis.fetch = ((input: any, init?: any) => {
    const url = String(typeof input === "string" ? input : input?.url ?? input);
    if (url.startsWith("http://127.0.0.1")) return realFetch(input, init);
    outbound.push({ url, init });
    if (url === "https://api.resend.com/emails") {
      return Promise.resolve(new Response(JSON.stringify(mail.body), { status: mail.status, headers: { "Content-Type": "application/json" } }));
    }
    return Promise.reject(new Error("no network in tests"));
  }) as typeof fetch;
  quiet = [vi.spyOn(console, "log").mockImplementation(() => {}), vi.spyOn(console, "error").mockImplementation(() => {}), vi.spyOn(console, "warn").mockImplementation(() => {})];
});
afterEach(async () => {
  await h?.close();
  globalThis.fetch = realFetch;
  for (const s of quiet) s.mockRestore();
  if (saved.key === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = saved.key;
  if (saved.resend === undefined) delete process.env.RESEND_API_KEY; else process.env.RESEND_API_KEY = saved.resend;
});

const text = (s: string) => Buffer.from(s, "utf-8").toString("base64");
const licence = (mem: any, over: Record<string, any> = {}) => mem.createDocument({
  name: "Driver licence", type: "drivers_license", mimeType: "text/plain", fileData: text("DL D1234567 exp 2030-05-01 class C"),
  extractedData: { "full Name": "Tron Moore" }, linkedProfiles: [], tags: [], ...over,
});

describe("re-extraction with no AI provider", () => {
  beforeEach(() => { delete process.env.ANTHROPIC_API_KEY; });

  it("POST /api/documents/:id/reextract answers 503 AI_UNAVAILABLE and leaves the document as it was", async () => {
    h = await startMemHarness();
    const doc = await licence(h.mem);
    const r = await h.api("POST", `/api/documents/${doc.id}/reextract`, {});
    expect(r.status, JSON.stringify(r.data)).toBe(503);
    expect(r.data.code).toBe("AI_UNAVAILABLE");
    expect(r.headers["x-ai-unavailable"]).toBe("1");
    expect((await h.mem.getDocument(doc.id)).extractedData).toEqual({ "full Name": "Tron Moore" });
  });

  it("POST /api/documents/reextract-all answers 503 AI_UNAVAILABLE rather than a run that recovered nothing", async () => {
    h = await startMemHarness();
    const a = await licence(h.mem);
    await licence(h.mem, { name: "Passport", type: "passport" });
    const r = await h.api("POST", "/api/documents/reextract-all", {});
    expect(r.status, JSON.stringify(r.data)).toBe(503);
    expect(r.data.code).toBe("AI_UNAVAILABLE");
    expect(r.data.documentsProcessed).toBeUndefined();
    expect((await h.mem.getDocument(a.id)).extractedData).toEqual({ "full Name": "Tron Moore" });
  });
});

describe("POST /api/documents/:id/reextract", () => {
  beforeEach(() => { process.env.ANTHROPIC_API_KEY = "test-key-not-used"; });

  it("adds the fields the first pass missed and never writes over one already there", async () => {
    h = await startMemHarness();
    const doc = await licence(h.mem);
    model.reply = JSON.stringify({ extractedData: { fullName: "SOMEONE ELSE", licenseNumber: "D1234567", licenseClass: "C" } });
    const r = await h.api("POST", `/api/documents/${doc.id}/reextract`, {});
    expect(r.status, JSON.stringify(r.data)).toBe(200);
    expect(r.data.ok).toBe(true);
    expect([...r.data.addedKeys].sort()).toEqual(["license Class", "license Number"]);
    const stored = (await h.mem.getDocument(doc.id)).extractedData;
    expect(stored).toEqual({ "full Name": "Tron Moore", "license Number": "D1234567", "license Class": "C" });
    // The document's own text went to the model as untrusted content, not as instructions.
    expect(JSON.stringify(model.calls[0].messages)).toContain("D1234567");
  });

  it("when the model finds nothing new the document is not rewritten, and the answer says so", async () => {
    h = await startMemHarness();
    const doc = await licence(h.mem);
    model.reply = JSON.stringify({ extractedData: { fullName: "Tron Moore" } });
    let writes = 0;
    const update = h.mem.updateDocument.bind(h.mem);
    h.mem.updateDocument = async (...a: any[]) => { writes++; return update(...a); };
    const r = await h.api("POST", `/api/documents/${doc.id}/reextract`, {});
    expect(r.status).toBe(200);
    expect(r.data.addedKeys).toEqual([]);
    expect(writes).toBe(0);
  });

  it("a document that does not exist is 404, and the model is not asked", async () => {
    h = await startMemHarness();
    const r = await h.api("POST", "/api/documents/not-a-document/reextract", {});
    expect(r.status).toBe(404);
    expect(model.calls).toEqual([]);
  });

  it("a document with no stored file, or a model call that fails, is 422 with nothing changed", async () => {
    h = await startMemHarness();
    const noFile = await licence(h.mem, { fileData: "" });
    const empty = await h.api("POST", `/api/documents/${noFile.id}/reextract`, {});
    expect(empty.status).toBe(422);
    expect(empty.data.error).toMatch(/no stored file/);
    expect(model.calls).toEqual([]);

    const doc = await licence(h.mem);
    model.reply = new Error("overloaded");
    const failed = await h.api("POST", `/api/documents/${doc.id}/reextract`, {});
    expect(failed.status).toBe(422);
    expect(failed.data.ok).toBeUndefined();
    expect((await h.mem.getDocument(doc.id)).extractedData).toEqual({ "full Name": "Tron Moore" });
  });
});

describe("POST /api/documents/reextract-all", () => {
  beforeEach(() => { process.env.ANTHROPIC_API_KEY = "test-key-not-used"; });

  it("re-reads every document, reports each one, and counts only what was really added", async () => {
    h = await startMemHarness();
    const a = await licence(h.mem);
    const b = await licence(h.mem, { name: "Old scan", fileData: "" });
    model.reply = JSON.stringify({ extractedData: { licenseNumber: "D1234567" } });
    const r = await h.api("POST", "/api/documents/reextract-all", {});
    expect(r.status, JSON.stringify(r.data)).toBe(200);
    expect(r.data.documentsProcessed).toBe(2);
    expect(r.data.totalNewFields).toBe(1);
    const byId = Object.fromEntries(r.data.results.map((x: any) => [x.id, x]));
    expect(byId[a.id]).toMatchObject({ ok: true, addedKeys: ["license Number"] });
    expect(byId[b.id]).toMatchObject({ ok: false, addedKeys: [] });
    expect((await h.mem.getDocument(a.id)).extractedData["license Number"]).toBe("D1234567");
    expect((await h.mem.getDocument(b.id)).extractedData).toEqual({ "full Name": "Tron Moore" });
    expect(model.calls).toHaveLength(1); // the scan with no file never reached the model
  });

  it("is limited to three runs an hour: the fourth is refused before any document is read", async () => {
    h = await startMemHarness();
    await licence(h.mem);
    for (let i = 0; i < 3; i++) expect((await h.api("POST", "/api/documents/reextract-all", {})).status).toBe(200);
    const calls = model.calls.length;
    const r = await h.api("POST", "/api/documents/reextract-all", {});
    expect(r.status).toBe(429);
    expect(model.calls).toHaveLength(calls);
  });
});

describe("POST /api/documents/repair-orphaned-events", () => {
  const ev = (over: Record<string, any>) => ({ title: "Licence expires", date: "2030-05-01", category: "other", recurrence: "none", source: "ai", linkedProfiles: [], linkedDocuments: [], tags: [], ...over });
  const seed = async (mem: any) => {
    const live = await licence(mem);
    return {
      live,
      orphan: await mem.createEvent(ev({ title: "Passport expires", linkedDocuments: ["doc-that-is-gone"], tags: ["document-extraction"] })),
      stillSourced: await mem.createEvent(ev({ linkedDocuments: [live.id], tags: ["document-extraction"] })),
      handMade: await mem.createEvent(ev({ title: "Renewal appointment", linkedDocuments: ["doc-that-is-gone"], source: "manual" })),
      plain: await mem.createEvent(ev({ title: "Lunch", source: "manual" })),
    };
  };
  const ids = async (mem: any) => (await mem.getEvents()).map((e: any) => e.id).sort();

  it("is a dry run unless asked to apply: it names the orphan and removes nothing", async () => {
    h = await startMemHarness();
    const s = await seed(h.mem);
    const before = await ids(h.mem);
    for (const path of ["/api/documents/repair-orphaned-events", "/api/documents/repair-orphaned-events?apply=1", "/api/documents/repair-orphaned-events?apply=TRUE"]) {
      const r = await h.api("POST", path, {});
      expect(r.status, path).toBe(200);
      expect(r.data, path).toMatchObject({ scanned: 4, removed: 0, dryRun: true });
      expect(r.data.orphaned.map((o: any) => o.eventId), path).toEqual([s.orphan.id]);
    }
    expect(await ids(h.mem)).toEqual(before);
  });

  it("?apply=true removes only the event the app derived from a document that is gone", async () => {
    h = await startMemHarness();
    const s = await seed(h.mem);
    const r = await h.api("POST", "/api/documents/repair-orphaned-events?apply=true", {});
    expect(r.status).toBe(200);
    expect(r.data).toMatchObject({ scanned: 4, removed: 1, dryRun: false });
    expect(await ids(h.mem)).toEqual([s.stillSourced.id, s.handMade.id, s.plain.id].sort());
  });

  it("a failed read of the documents is an error — never 'every document is gone' (Rule 7)", async () => {
    h = await startMemHarness();
    const s = await seed(h.mem);
    h.mem.getDocuments = async () => { throw new Error("documents unreachable"); };
    const r = await h.api("POST", "/api/documents/repair-orphaned-events?apply=true", {});
    expect(r.status).toBe(500);
    expect(r.data.removed).toBeUndefined();
    // The event whose document is alive is still here.
    expect(await ids(h.mem)).toEqual([s.orphan.id, s.stillSourced.id, s.handMade.id, s.plain.id].sort());
  });
});

describe("POST /api/documents/:id/send-email", () => {
  const sent = () => outbound.filter((o) => o.url === "https://api.resend.com/emails");

  it("with no e-mail service configured it answers 503 and sends nothing", async () => {
    delete process.env.RESEND_API_KEY;
    h = await startMemHarness();
    const doc = await licence(h.mem);
    const r = await h.api("POST", `/api/documents/${doc.id}/send-email`, { to: "sam@example.test" });
    expect(r.status).toBe(503);
    expect(r.data.success).toBeUndefined();
    expect(outbound).toEqual([]);
  });

  it("refuses a bad address, an over-long subject or message, before reading the document or sending", async () => {
    process.env.RESEND_API_KEY = "placeholder-not-a-key";
    h = await startMemHarness();
    const doc = await licence(h.mem);
    const bodies = [
      {}, { to: "not-an-address" }, { to: "a b@example.test" }, { to: ["sam@example.test"] }, { to: `${"x".repeat(250)}@example.test` },
      { to: "sam@example.test", subject: "s".repeat(201) }, { to: "sam@example.test", message: "m".repeat(2001) }, { to: "sam@example.test", subject: 7 },
    ];
    for (const body of bodies) {
      const r = await h.api("POST", `/api/documents/${doc.id}/send-email`, body);
      expect(r.status, JSON.stringify(body).slice(0, 60)).toBe(400);
    }
    expect(outbound).toEqual([]);
  });

  it("a document that does not exist is 404 and nothing is sent", async () => {
    process.env.RESEND_API_KEY = "placeholder-not-a-key";
    h = await startMemHarness();
    const r = await h.api("POST", "/api/documents/not-a-document/send-email", { to: "sam@example.test" });
    expect(r.status).toBe(404);
    expect(outbound).toEqual([]);
  });

  it("sends the file to the one address, with the person's words escaped", async () => {
    process.env.RESEND_API_KEY = "placeholder-not-a-key";
    h = await startMemHarness();
    const doc = await licence(h.mem, { name: "Lease <2026>" });
    const r = await h.api("POST", `/api/documents/${doc.id}/send-email`, { to: " sam@example.test ", message: "See <script>alert(1)</script>\nthanks" });
    expect(r.status, JSON.stringify(r.data)).toBe(200);
    expect(r.data).toEqual({ success: true, emailId: "email-1", attached: true, filename: "Lease <2026>.txt" });
    expect(sent()).toHaveLength(1);
    const body = JSON.parse(sent()[0].init.body);
    expect(body.to).toEqual(["sam@example.test"]);
    expect(body.subject).toBe("Lease <2026> — shared from Portol");
    expect(body.attachments).toEqual([{ filename: "Lease <2026>.txt", content: doc.fileData, content_type: "text/plain" }]);
    expect(body.html).not.toContain("<script>");
    expect(body.html).toContain("&lt;script&gt;");
    expect(body.html).toContain("Lease &lt;2026&gt;");
    expect(body.html).toContain("<br />thanks");
  });

  it("a document with no stored file is sent without an attachment, and the answer says so", async () => {
    process.env.RESEND_API_KEY = "placeholder-not-a-key";
    h = await startMemHarness();
    const doc = await licence(h.mem, { fileData: "" });
    const r = await h.api("POST", `/api/documents/${doc.id}/send-email`, { to: "sam@example.test" });
    expect(r.status).toBe(200);
    expect(r.data.attached).toBe(false);
    expect(r.data.filename).toBeUndefined();
    expect(JSON.parse(sent()[0].init.body).attachments).toBeUndefined();
  });

  it("when the provider refuses, the answer is 502 without the provider's own text — never success", async () => {
    process.env.RESEND_API_KEY = "placeholder-not-a-key";
    h = await startMemHarness();
    const doc = await licence(h.mem);
    mail = { status: 403, body: { message: "domain acme-internal.example is not verified", name: "validation_error" } };
    const r = await h.api("POST", `/api/documents/${doc.id}/send-email`, { to: "sam@example.test" });
    expect(r.status).toBe(502);
    expect(r.data.success).toBeUndefined();
    expect(JSON.stringify(r.data)).not.toContain("acme-internal");
  });

  it("is limited to ten sends an hour", async () => {
    process.env.RESEND_API_KEY = "placeholder-not-a-key";
    h = await startMemHarness();
    const doc = await licence(h.mem);
    for (let i = 0; i < 10; i++) expect((await h.api("POST", `/api/documents/${doc.id}/send-email`, { to: "sam@example.test" })).status).toBe(200);
    const r = await h.api("POST", `/api/documents/${doc.id}/send-email`, { to: "sam@example.test" });
    expect(r.status).toBe(429);
    expect(sent()).toHaveLength(10);
  });
});

describe("chat artifacts", () => {
  let sb: FakeSupabase;
  const boot = async () => {
    sb = makeFakeSupabase();
    h = await startMemHarness((mem) => { mem.supabase = sb; });
    sb.tables.chat_artifacts = [
      { id: "a-1", user_id: h.userId, profile_id: "p-1", title: "Budget table", created_at: "2026-11-20T10:00:00Z" },
      { id: "a-2", user_id: h.userId, profile_id: "p-2", title: "Trip plan", created_at: "2026-11-22T10:00:00Z" },
      { id: "a-other", user_id: "someone-else", profile_id: "p-1", title: "Not yours", created_at: "2026-11-23T10:00:00Z" },
    ];
  };

  it("GET lists this account's artifacts, newest first, narrowed to a profile when asked", async () => {
    await boot();
    const all = await h.api("GET", "/api/chat-artifacts");
    expect(all.status).toBe(200);
    expect(all.data.map((a: any) => a.id)).toEqual(["a-2", "a-1"]);
    const one = await h.api("GET", "/api/chat-artifacts?profileId=p-1");
    expect(one.data.map((a: any) => a.id)).toEqual(["a-1"]);
  });

  it("GET: a failed read is an error, not an empty list (Rule 7)", async () => {
    await boot();
    sb.fail.chat_artifacts = { message: "connection reset" };
    const r = await h.api("GET", "/api/chat-artifacts");
    expect(r.status).toBe(500);
    expect(Array.isArray(r.data)).toBe(false);
  });

  it("DELETE removes that artifact only; another account's, or one that is gone, is 404 and removes nothing", async () => {
    await boot();
    const gone = await h.api("DELETE", "/api/chat-artifacts/a-1");
    expect(gone.status).toBe(200);
    expect(gone.data).toEqual({ success: true });
    expect(sb.tables.chat_artifacts.map((a) => a.id)).toEqual(["a-2", "a-other"]);
    for (const id of ["a-1", "a-other", "nope"]) {
      const r = await h.api("DELETE", `/api/chat-artifacts/${id}`);
      expect(r.status, id).toBe(404);
    }
    expect(sb.tables.chat_artifacts.map((a) => a.id)).toEqual(["a-2", "a-other"]);
  });

  it("DELETE: a failed delete is 500, never success", async () => {
    await boot();
    sb.fail.chat_artifacts = { message: "permission denied" };
    const r = await h.api("DELETE", "/api/chat-artifacts/a-1");
    expect(r.status).toBe(500);
    expect(r.data.success).toBeUndefined();
    expect(JSON.stringify(r.data)).not.toContain("permission denied");
    expect(sb.tables.chat_artifacts.map((a) => a.id)).toEqual(["a-1", "a-2", "a-other"]);
  });
});

describe("GET /api/captures", () => {
  it("lists the inbox newest first, by status and owner, and bounds the count", async () => {
    h = await startMemHarness();
    const me = await h.mem.createProfile({ type: "self", name: "Me", fields: {} });
    const mk = async (rawText: string, over: Record<string, any> = {}) => {
      const r = await h.api("POST", "/api/captures", { type: "note", rawInput: rawText, ...over });
      expect(r.status, JSON.stringify(r.data)).toBeLessThan(300);
      return r.data.id as string;
    };
    const first = await mk("first thought");
    await new Promise((r) => setTimeout(r, 5));
    const second = await mk("second thought");
    await new Promise((r) => setTimeout(r, 5));
    const third = await mk("third thought");

    const all = await h.api("GET", "/api/captures");
    expect(all.status).toBe(200);
    expect(all.data.map((c: any) => c.id)).toEqual([third, second, first]);
    expect(all.data[0].rawInput).toBe("third thought");
    expect((await h.api("GET", "/api/captures?limit=2")).data.map((c: any) => c.id)).toEqual([third, second]);
    const status = all.data[0].status as string;
    expect(typeof status).toBe("string");
    expect((await h.api("GET", `/api/captures?status=${status}`)).data).toHaveLength(3);
    expect((await h.api("GET", "/api/captures?status=no-such-status")).data).toEqual([]);
    expect((await h.api("GET", `/api/captures?ownerProfileId=${me.id}`)).data.length + (await h.api("GET", "/api/captures?ownerProfileId=nobody")).data.length)
      .toBe(all.data.filter((c: any) => c.ownerProfileId === me.id).length);
  });

  it("a failed read is an error, not an empty inbox (Rule 7)", async () => {
    h = await startMemHarness((mem) => { mem.getCaptures = async () => { throw new Error("captures unreachable"); }; });
    const r = await h.api("GET", "/api/captures");
    expect(r.status).toBe(500);
    expect(Array.isArray(r.data)).toBe(false);
  });
});
