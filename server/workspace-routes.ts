// Routes for the AI boxes in the full-screen workspaces. Every one is a
// read: it returns a proposal and writes nothing (server/workspace-ai.ts).
import { answeredAiUnavailable, AI_UNAVAILABLE_HEADER } from "./ai-unavailable";
import type { Express, Request, Response } from "express";
import { isVersionKind, type VersionKind } from "@shared/content-versions";
import { isMemoryApp, isModeMemoryApp, type AiMemory, type MemoryApp } from "@shared/ai-memory";

// Loaded on first use, like the rest of the AI stack, so the model SDK stays
// out of the everyday function's cold start (script/build-vercel.ts).
const ai = () => import("./workspace-ai");
const intel = () => import("./workspace-intel");
const versions = () => import("./content-versions");
const modes = () => import("./ai-modes");

/** Paths here never write user data (listed in READONLY_POST_PATHS). */
export const WORKSPACE_AI_PATHS = [
  "/api/workspace/document/assist",
  "/api/workspace/notes/assist",
  "/api/workspace/journal/reflect",
  // The apps' own tabs (server/workspace-intel.ts): answers and proposals.
  "/api/workspace/notes/insights",
  "/api/workspace/notes/categorize",
  "/api/workspace/journal/insights",
  "/api/workspace/journal/prompts",
  "/api/workspace/document/review",
  // Custom AI Modes (server/ai-modes.ts): a proposal to review, a revised
  // proposal, an analysis. Saving a mode is its own route below.
  "/api/workspace/modes/generate",
  "/api/workspace/modes/revise",
  "/api/workspace/modes/insights",
] as const;
// The two CONVERSATIONS are not in that list: with remembering on they save
// the exchange and what was learned to the AI's own memory row
// (server/ai-memory.ts). They still change no record the person owns.

type Limiter = (key: string, max: number) => boolean;

/**
 * Answers a refusal an AI function returned. "No AI provider" is the same
 * state on every AI route (I20): 503, `code: "AI_UNAVAILABLE"`, marked with
 * X-AI-Unavailable — the client's read breaker counts an unmarked 503 as a
 * failing server. The sentence the screen shows is kept.
 */
async function refuse(res: Response, out: { status: number; error: string }) {
  if (out.status === 503 && out.error === (await ai()).NO_MODEL) {
    res.setHeader(AI_UNAVAILABLE_HEADER, "1");
    return res.status(503).json({ error: out.error, code: "AI_UNAVAILABLE" });
  }
  return res.status(out.status).json({ error: out.error });
}

export function registerWorkspaceRoutes(app: Express, rateLimit: Limiter): void {
  const guard = (fn: (req: Request, res: Response) => Promise<any>) => async (req: Request, res: Response) => {
    const uid = (req as any).userId || req.ip || "anonymous";
    if (rateLimit(`workspace-ai:${uid}`, 12)) return res.status(429).json({ error: "Too many AI requests. Please wait a moment." });
    try {
      const out = await fn(req, res);
      if (out && out.ok === false) return await refuse(res, out);
      res.json(out);
    } catch (err: any) {
      if (answeredAiUnavailable(err, res)) return;
      console.error("[workspace-ai]", err?.message || err);
      res.status(500).json({ error: "The AI request failed. Nothing was changed." });
    }
  };
  const str = (v: unknown, max: number) => (typeof v === "string" ? v.slice(0, max) : "");

  app.post(WORKSPACE_AI_PATHS[0], guard(async (req) => (await ai()).assistDocument({
    instruction: str(req.body?.instruction, 5000), html: str(req.body?.html, 200_000), title: str(req.body?.title, 200),
  })));
  app.post(WORKSPACE_AI_PATHS[1], guard(async (req) => (await ai()).assistNote({
    instruction: str(req.body?.instruction, 2000), content: str(req.body?.content, 60_000),
  })));
  app.post(WORKSPACE_AI_PATHS[2], guard(async (req) => (await ai()).reflectOnJournal({
    instruction: str(req.body?.instruction, 2000), draft: str(req.body?.draft, 10_000),
  })));

  app.post("/api/workspace/notes/chat", guard(async (req) => (await intel()).notesChat({
    messages: req.body?.messages,
    openNote: { id: str(req.body?.openNote?.id, 80) || null, title: str(req.body?.openNote?.title, 200), content: str(req.body?.openNote?.content, 60_000) },
  })));
  app.post("/api/workspace/journal/coach", guard(async (req) => (await intel()).journalCoach({ messages: req.body?.messages, draft: str(req.body?.draft, 10_000) })));
  // ── AI Reflection on one entry (server/journal-reflection.ts) ─────────────
  // Generated only by the person's tap (POST, rate limited like every AI
  // call); kept beside the entry; the entry itself is never changed.
  const reflection = () => import("./journal-reflection");
  const reflectSafe = (fn: (req: Request, uid: string) => Promise<any>) => async (req: Request, res: Response) => {
    try {
      const out = await fn(req, String((req as any).userId || ""));
      if (out && out.ok === false) return await refuse(res, out);
      const { ok: _ok, ...body } = out;
      res.json(body);
    } catch (err: any) {
      if (answeredAiUnavailable(err, res)) return;
      console.error("[journal-reflection]", err?.message || err);
      res.status(500).json({ error: "Couldn't reach AI Reflection. Nothing was changed." });
    }
  };
  app.get("/api/workspace/journal/entries/:id/reflection", reflectSafe(async (req, uid) => (await reflection()).readReflection(uid, String(req.params.id))));
  app.post("/api/workspace/journal/entries/:id/reflection", (req, res, next) => {
    const uid = (req as any).userId || req.ip || "anonymous";
    if (rateLimit(`workspace-ai:${uid}`, 12)) return res.status(429).json({ error: "Too many AI requests. Please wait a moment." });
    next();
  }, reflectSafe(async (req, uid) => (await reflection()).createReflection(uid, String(req.params.id))));
  app.delete("/api/workspace/journal/entries/:id/reflection", reflectSafe(async (req, uid) => (await reflection()).deleteReflection(uid, String(req.params.id))));

  app.post("/api/workspace/notes/insights",guard(async () => (await intel()).notesInsights()));
  app.post("/api/workspace/notes/categorize", guard(async () => (await intel()).notesCategorize()));
  app.post("/api/workspace/journal/insights", guard(async (req) => (await intel()).journalInsights({ focus: req.body?.focus })));
  app.post("/api/workspace/journal/prompts", guard(async () => (await intel()).journalPrompts()));
  app.post("/api/workspace/document/review", guard(async (req) => (await intel()).reviewDocument({ html: str(req.body?.html, 200_000), title: str(req.body?.title, 200) })));

  // ── Custom AI Modes (shared/ai-modes.ts) ─────────────────────────────────
  // Building and revising answer with a proposal; the mode's chat keeps its
  // own conversation; insights only read. What a mode may read is the STORED
  // mode's access, never anything the client sends.
  app.post(WORKSPACE_AI_PATHS[8], guard(async (req) => (await modes()).generateMode(str(req.body?.description, 2000))));
  app.post(WORKSPACE_AI_PATHS[9], guard(async (req) => (await modes()).reviseMode(str(req.body?.modeId, 40), str(req.body?.instruction, 2000))));
  app.post(WORKSPACE_AI_PATHS[10], guard(async (req) => (await modes()).modeInsights({ modeId: req.body?.modeId, tabId: req.body?.tabId, force: req.body?.force === true })));
  app.post("/api/workspace/modes/chat", guard(async (req) => (await modes()).modeChat({ modeId: req.body?.modeId, messages: req.body?.messages })));

  // The list itself: every change is applied to the stored row (Rule 6).
  const modeSafe = (fn: (req: Request) => Promise<any>, status = 200) => async (req: Request, res: Response) => {
    try {
      const out = await fn(req);
      if (out && out.ok === false) return res.status(out.status).json({ error: out.error });
      res.status(status).json({ mode: out.value ?? undefined, modes: out.modes });
    } catch (err: any) {
      if (answeredAiUnavailable(err, res)) return;
      console.error("[ai-modes]", err?.message || err);
      res.status(500).json({ error: "Couldn't save your AI modes. Nothing was changed." });
    }
  };
  app.get("/api/workspace/modes", async (_req, res) => {
    try { res.json({ modes: await (await modes()).readModes() }); }
    catch (err: any) { console.error("[ai-modes]", err?.message || err); res.status(500).json({ error: "Couldn't load your AI modes." }); }
  });
  // ── The library: modes people published (server/ai-mode-library.ts) ──────
  const library = () => import("./ai-mode-library");
  const libSafe = (fn: (req: Request, uid: string) => Promise<any>, status = 200) => async (req: Request, res: Response) => {
    const uid = String((req as any).userId || "");
    if (!uid) return res.status(401).json({ error: "Sign in to use the mode library." });
    try {
      const out = await fn(req, uid);
      if (out && out.ok === false) return res.status(out.status).json({ error: out.error });
      const { ok: _ok, ...body } = out;
      res.status(status).json(body);
    } catch (err: any) {
      if (answeredAiUnavailable(err, res)) return;
      console.error("[ai-mode-library]", err?.message || err);
      res.status(500).json({ error: "Couldn't reach the mode library." });
    }
  };
  app.get("/api/workspace/modes/library", libSafe(async (req, uid) => (await library()).listLibrary(uid, {
    q: String(req.query.q || ""), sort: String(req.query.sort || ""), mine: req.query.mine === "1",
  })));
  app.post("/api/workspace/modes/library", libSafe(async (req, uid) => (await library()).publishMode(uid, str(req.body?.modeId, 40)), 201));
  app.delete("/api/workspace/modes/library/:id", libSafe(async (req, uid) => (await library()).unpublishMode(uid, String(req.params.id))));
  app.post("/api/workspace/modes/library/:id/install", libSafe(async (req, uid) => (await library()).installMode(uid, String(req.params.id))));
  app.post("/api/workspace/modes/library/:id/report", libSafe(async (req, uid) => (await library()).reportMode(uid, String(req.params.id))));

  app.get("/api/workspace/modes/:id/digest", async (req, res) => {
    try { res.json(await (await modes()).readDigest(String(req.params.id))); }
    catch (err: any) { console.error("[ai-modes]", err?.message || err); res.status(500).json({ error: "Couldn't load this mode's check-ins." }); }
  });
  app.post("/api/workspace/modes", modeSafe(async (req) => (await modes()).createMode(req.body?.mode), 201));
  app.post("/api/workspace/modes/order", modeSafe(async (req) => (await modes()).orderModes(req.body?.ids)));
  app.patch("/api/workspace/modes/:id", modeSafe(async (req) => (await modes()).updateMode(String(req.params.id), req.body?.patch)));
  app.post("/api/workspace/modes/:id/duplicate", modeSafe(async (req) => (await modes()).copyMode(String(req.params.id)), 201));
  app.delete("/api/workspace/modes/:id", modeSafe(async (req) => (await modes()).deleteMode(String(req.params.id))));

  // ── What an AI remembers (server/ai-memory.ts) ────────────────────────────
  // The person sees all of it and is in charge of it: add, remove one, clear
  // the conversation, forget everything.
  const memory = () => import("./ai-memory");
  const memSafe = (fn: (req: Request, res: Response, app: MemoryApp) => Promise<any>) => async (req: Request, res: Response) => {
    if (!isMemoryApp(req.params.app)) return res.status(400).json({ error: "Unknown assistant." });
    try { await fn(req, res, req.params.app); } catch (err: any) {
      if (answeredAiUnavailable(err, res)) return;
      console.error("[ai-memory]", err?.message || err);
      res.status(500).json({ error: "Couldn't reach what the AI remembers. Nothing was changed." });
    }
  };
  const view = async (m: AiMemory, app: MemoryApp) => {
    // A custom mode's switch is on the mode itself (shared/ai-modes.ts).
    const access = isModeMemoryApp(app)
      ? { memory: !!(await (await modes()).readModes()).find((x) => `mode-${x.id}` === app)?.remember }
      : (await (await intel()).readAiAccess())[app];
    const self = (((await (await import("./storage")).storage.getProfiles()) || []) as any[]).find((p) => p.type === "self");
    const { clearedAt: _internal, ...shown } = m;
    return { ...shown, remember: access.memory, name: String(self?.name || "").trim().split(/\s+/)[0] || "" };
  };
  app.get("/api/workspace/memory/:app", memSafe(async (_req, res, app) => res.json(await view(await (await memory()).readAiMemory(app), app))));
  app.post("/api/workspace/memory/:app/remember", memSafe(async (req, res, app) => {
    const text = str(req.body?.text, 400).trim();
    if (text.length < 4) return res.status(400).json({ error: "Say what to remember." });
    const out = await (await memory()).addOwnMemory(app, text);
    if (out.added.length === 0) return res.status(409).json({ error: "That is already remembered." });
    res.status(201).json(await view(out.memory, app));
  }));
  app.delete("/api/workspace/memory/:app/items/:id", memSafe(async (req, res, app) => res.json(await view(await (await memory()).forgetMemoryItem(app, String(req.params.id)), app))));
  app.delete("/api/workspace/memory/:app/conversation", memSafe(async (_req, res, app) => res.json(await view(await (await memory()).clearConversation(app), app))));
  app.delete("/api/workspace/memory/:app", memSafe(async (_req, res, app) => res.json(await view(await (await memory()).forgetEverything(app), app))));

  // ── Version history (server/content-versions.ts) ──────────────────────────
  // Reads list what was kept; restore is the one write, and it keeps what it
  // replaces first.
  const safe = (fn: (req: Request, res: Response) => Promise<any>) => async (req: Request, res: Response) => {
    try { await fn(req, res); } catch (err: any) {
      if (answeredAiUnavailable(err, res)) return;
      console.error("[versions]", err?.message || err);
      res.status(500).json({ error: "Couldn't read the version history. Nothing was changed." });
    }
  };
  const kindOf = (req: Request, res: Response): VersionKind | null => {
    if (isVersionKind(req.params.kind)) return req.params.kind;
    res.status(400).json({ error: "Unknown kind of record." });
    return null;
  };
  app.get("/api/workspace/versions/:kind/:id", safe(async (req, res) => {
    const kind = kindOf(req, res);
    if (!kind) return;
    const v = await versions();
    if (!(await v.readRecordText(kind, String(req.params.id)))) return res.status(404).json({ error: "Not found" });
    res.json({ versions: await v.listVersions(kind, String(req.params.id)) });
  }));
  app.get("/api/workspace/versions/:kind/:id/:versionId", safe(async (req, res) => {
    const kind = kindOf(req, res);
    if (!kind) return;
    const version = await (await versions()).getVersion(kind, String(req.params.id), String(req.params.versionId));
    if (!version) return res.status(404).json({ error: "That version is no longer kept." });
    res.json(version);
  }));
  app.post("/api/workspace/versions/:kind/:id/restore", safe(async (req, res) => {
    const kind = kindOf(req, res);
    if (!kind) return;
    const versionId = str(req.body?.versionId, 80);
    if (!versionId) return res.status(400).json({ error: "Say which version to restore." });
    const out = await (await versions()).restoreVersion(kind, String(req.params.id), versionId);
    if (!out.ok) return res.status(out.status).json({ error: out.error });
    res.json({ record: out.record, restoredFrom: out.restoredFrom });
  }));
}
