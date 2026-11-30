// The worker's side of the job queue: Supabase REST, Storage and RPC, signed
// in as the dedicated smoke account. Row-level security limits every call to
// that account's own rows (migrations/20261130_tutorial_studio.sql).
import { SB_URL, SB_ANON, SMOKE_EMAIL, SMOKE_PASSWORD } from "../tests/smoke/fixture/account";
import { fetchWithRateLimitRetry } from "../tests/smoke/fixture/api";
import { splitChunks } from "./lib/chunks";

export const BUCKET = "tutorial-studio";

export interface StudioJob {
  id: string;
  user_id: string;
  prompt: string;
  plan: unknown;
  options: Record<string, unknown>;
  status: string;
  attempts: number;
  log: { at: string; msg: string }[];
}

export class Backend {
  private token = "";
  private tokenAt = 0;
  userId = "";

  async auth(): Promise<string> {
    if (this.token && Date.now() - this.tokenAt < 30 * 60_000) return this.token;
    const r = await fetch(`${SB_URL}/auth/v1/token?grant_type=password`, {
      method: "POST",
      headers: { apikey: SB_ANON, "Content-Type": "application/json" },
      body: JSON.stringify({ email: SMOKE_EMAIL, password: SMOKE_PASSWORD }),
    });
    const j: any = await r.json().catch(() => ({}));
    if (!r.ok || !j.access_token) throw new Error(`studio: sign-in failed (${r.status}) ${j.error_description || j.msg || ""}`);
    this.token = j.access_token;
    this.tokenAt = Date.now();
    this.userId = j.user?.id || "";
    return this.token;
  }

  async rest(method: string, path: string, body?: unknown, extra: Record<string, string> = {}): Promise<any> {
    const token = await this.auth();
    const r = await fetch(`${SB_URL}${path}`, {
      method,
      headers: { apikey: SB_ANON, Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...extra },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await r.text();
    if (!r.ok) throw new Error(`studio: ${method} ${path.split("?")[0]} → ${r.status} ${text.slice(0, 300)}`);
    try { return text ? JSON.parse(text) : null; } catch { return text; }
  }

  async claim(worker: string): Promise<StudioJob | null> {
    const rows = await this.rest("POST", "/rest/v1/rpc/studio_claim_job", { p_worker: worker });
    return Array.isArray(rows) && rows.length ? rows[0] : null;
  }

  async update(id: string, patch: Record<string, unknown>): Promise<void> {
    await this.rest("PATCH", `/rest/v1/studio_jobs?id=eq.${encodeURIComponent(id)}`, patch, { Prefer: "return=minimal" });
  }

  async status(id: string): Promise<string> {
    const rows = await this.rest("GET", `/rest/v1/studio_jobs?id=eq.${encodeURIComponent(id)}&select=status`);
    return rows?.[0]?.status ?? "missing";
  }

  async upload(path: string, bytes: Uint8Array, contentType: string): Promise<string> {
    const token = await this.auth();
    const r = await fetch(`${SB_URL}/storage/v1/object/${BUCKET}/${path}`, {
      method: "POST",
      headers: { apikey: SB_ANON, Authorization: `Bearer ${token}`, "Content-Type": contentType, "x-upsert": "true", "cache-control": "3600" },
      body: bytes,
    });
    if (!r.ok) throw new Error(`studio: upload ${path} → ${r.status} ${(await r.text()).slice(0, 200)}`);
    return `${SB_URL}/storage/v1/object/public/${BUCKET}/${path}`;
  }

  /** The MP4 as base64 rows: how the artifact (no network of its own) reads it. */
  async writeChunks(jobId: string, bytes: Uint8Array): Promise<number> {
    await this.rest("DELETE", `/rest/v1/studio_job_chunks?job_id=eq.${jobId}`, undefined, { Prefer: "return=minimal" });
    const chunks = splitChunks(Buffer.from(bytes).toString("base64"));
    for (let i = 0; i < chunks.length; i += 4) {
      const rows = chunks.slice(i, i + 4).map((data, k) => ({ job_id: jobId, idx: i + k, data, user_id: this.userId }));
      await this.rest("POST", "/rest/v1/studio_job_chunks", rows, { Prefer: "return=minimal,resolution=merge-duplicates" });
    }
    return chunks.length;
  }

  async saveUiMap(map: unknown): Promise<void> {
    await this.auth();
    await this.rest("POST", "/rest/v1/studio_ui_map?on_conflict=key",
      [{ key: "routes", user_id: this.userId, map, captured_at: new Date().toISOString() }],
      { Prefer: "return=minimal,resolution=merge-duplicates" });
  }

  async uiMapAge(): Promise<number> {
    const rows = await this.rest("GET", "/rest/v1/studio_ui_map?key=eq.routes&select=captured_at");
    const at = rows?.[0]?.captured_at ? Date.parse(rows[0].captured_at) : 0;
    return at ? Date.now() - at : Infinity;
  }

  /** The app's own API, as the smoke account (for verification reads). */
  async app(path: string): Promise<{ ok: boolean; status: number; data: any }> {
    const token = await this.auth();
    const { API_BASE } = await import("../tests/smoke/fixture/account");
    const { response } = await fetchWithRateLimitRetry(`${API_BASE}${path}`, { headers: { Authorization: `Bearer ${token}` } });
    const text = await response.text();
    let data: any = text;
    try { data = JSON.parse(text); } catch { /* text */ }
    return { ok: response.ok, status: response.status, data };
  }
}
