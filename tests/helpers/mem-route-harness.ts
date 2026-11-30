// tests/helpers/mem-route-harness.ts
//
// Boots the REAL Express app (`registerRoutes`, every handler) over the REAL
// in-memory storage (`MemStorage`, server/storage.ts) and speaks HTTP to it.
//
// route-harness.ts answers an unknown storage method with `[]`, which suits a
// test of one route; it cannot tell "the route stored the right thing" from
// "the double invented a row". Here the rules are the storage's own (owner
// resolution, bill occurrences, tracker entries, documents), and a test
// replaces only the methods MemStorage does not have — the link tables, the
// Supabase client — through `configure`.
import express from "express";
import { createServer, type Server } from "http";
import type { AddressInfo } from "net";
import { requestStorageContext, MemStorage } from "../../server/storage";
import { registerRoutes } from "../../server/routes";

export interface MemHarness {
  /** The storage the routes wrote to. Read rows back from it. */
  mem: any;
  userId: string;
  api: (method: string, path: string, body?: any, headers?: Record<string, string>) =>
    Promise<{ status: number; data: any; headers: Record<string, string> }>;
  close: () => Promise<void>;
}

let seq = 0;

export async function startMemHarness(configure?: (mem: any) => void | Promise<void>): Promise<MemHarness> {
  const mem: any = new MemStorage();
  mem._timezone = "America/Los_Angeles";
  if (configure) await configure(mem);
  const app = express();
  app.use(express.json());
  // A distinct user per harness: the routes' response cache and rate limiters
  // are module-level and keyed by user.
  const userId = `mem-user-${process.pid}-${++seq}`;
  app.use((req, _res, next) => { (req as any).userId = userId; requestStorageContext.run(mem, () => next()); });
  const server: Server = createServer(app);
  await registerRoutes(server, app);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const api: MemHarness["api"] = async (method, path, body, headers = {}) => {
    const r = await fetch(`${base}${path}`, {
      method,
      headers: { "Content-Type": "application/json", "X-Timezone": "America/Los_Angeles", ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await r.text();
    let data: any = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = text; }
    const out: Record<string, string> = {};
    r.headers.forEach((v, k) => { out[k] = v; });
    return { status: r.status, data, headers: out };
  };
  return { mem, userId, api, close: () => new Promise<void>((r) => server.close(() => r())) };
}
