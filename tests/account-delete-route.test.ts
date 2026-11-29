// Permanent account deletion (2026-11-29, owner: "Implement secure permanent
// account deletion"). Drives the REAL route over the storage double. The two
// auth calls (re-check who it is; delete the sign-in) are mocked: there is no
// auth server here. Proven on the isolated stack by accounts.delete-account.
import { describe, it, expect, afterEach, vi, beforeEach } from "vitest";
import express from "express";
import { createServer, type Server } from "http";
import type { AddressInfo } from "net";

const authCalls = { reauth: [] as any[], deleted: [] as string[] };
let reauthAnswer: any = null;
let deleteAnswer: any = { ok: true };
vi.mock("../server/auth", async (orig) => ({
  ...(await orig<any>()),
  reauthenticateForDeletion: async (token: string, password: unknown) => { authCalls.reauth.push({ token, password }); return reauthAnswer; },
  deleteAuthUser: async (uid: string) => { authCalls.deleted.push(uid); return deleteAnswer; },
}));

import { requestStorageContext } from "../server/storage";
import { registerRoutes } from "../server/routes";
import { makeFakeStorage, type FakeDb } from "./helpers/route-harness";
import { ACCOUNT_DELETE_CONFIRMATION } from "../shared/account-deletion";

let UID = "";
let n = 0;
let close: () => Promise<void>;
let api: (body: any) => Promise<{ status: number; data: any }>;
let wipes = 0;
let wipeErrors: Record<string, string> = {};

beforeEach(async () => {
  UID = `aaaaaaaa-1111-4111-8111-${String(++n).padStart(12, "0")}`; // one account per test: the route allows 3 tries an hour
  authCalls.reauth = []; authCalls.deleted = []; wipes = 0; wipeErrors = {};
  reauthAnswer = { userId: UID, email: "a@example.com" }; deleteAnswer = { ok: true };
  const db: FakeDb = { profiles: [{ id: "self", type: "self", name: "A" }], liabilityPayments: [], expenses: [], incomes: [], obligations: [], tasks: [], events: [], documents: [], getDocumentCalls: 0, bumpDataVersionCalls: 0, domainVersions: {}, lastBumpedDomains: [] } as any;
  const storage: any = makeFakeStorage(db);
  storage.deleteAllUserData = async () => { wipes++; return { deleted: { profiles: 1 }, errors: wipeErrors }; };
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { (req as any).userId = UID; requestStorageContext.run(storage, () => next()); });
  const server: Server = createServer(app);
  await registerRoutes(server, app);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  api = async (body) => {
    const r = await fetch(`${base}/api/account/delete`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer tok" }, body: JSON.stringify(body) });
    return { status: r.status, data: await r.json().catch(() => null) };
  };
  close = () => new Promise<void>((r) => server.close(() => r()));
});
afterEach(async () => { await close(); });

describe("POST /api/account/delete", () => {
  it("without the typed words: refused, nothing erased", async () => {
    const r = await api({ confirmation: "delete", password: "pw" });
    expect(r.status).toBe(400);
    expect(wipes).toBe(0);
    expect(authCalls.deleted).toEqual([]);
  });
  it("a wrong password: refused, nothing erased", async () => {
    reauthAnswer = { refused: "That password is not correct", status: 401 };
    const r = await api({ confirmation: ACCOUNT_DELETE_CONFIRMATION, password: "wrong" });
    expect(r.status).toBe(401);
    expect(wipes).toBe(0);
    expect(authCalls.deleted).toEqual([]);
  });
  it("a session for another user than the request's: refused", async () => {
    reauthAnswer = { userId: "someone-else", email: null };
    const r = await api({ confirmation: ACCOUNT_DELETE_CONFIRMATION, password: "pw" });
    expect(r.status).toBe(401);
    expect(wipes).toBe(0);
  });
  it("a wipe that fails anywhere keeps the sign-in, and says so", async () => {
    wipeErrors = { documents: "bucket offline" };
    const r = await api({ confirmation: ACCOUNT_DELETE_CONFIRMATION, password: "pw" });
    expect(r.status).toBe(500);
    expect(r.data.accountKept).toBe(true);
    expect(authCalls.deleted).toEqual([]);
  });
  it("a fourth attempt within the hour is refused before anything is checked", async () => {
    for (let i = 0; i < 3; i++) await api({ confirmation: "no", password: "pw" });
    const r = await api({ confirmation: ACCOUNT_DELETE_CONFIRMATION, password: "pw" });
    expect(r.status).toBe(429);
    expect(wipes).toBe(0);
  });
  it("all proofs given: the data is erased first, then the sign-in", async () => {
    const r = await api({ confirmation: ACCOUNT_DELETE_CONFIRMATION, password: "pw" });
    expect(r.status).toBe(200);
    expect(r.data.deleted).toBe(true);
    expect(wipes).toBe(1);
    expect(authCalls.deleted).toEqual([UID]);
    expect(authCalls.reauth[0]).toEqual({ token: "tok", password: "pw" });
  });
  it("the sign-in removal failing is reported, never claimed done", async () => {
    deleteAnswer = { ok: false, error: "auth down" };
    const r = await api({ confirmation: ACCOUNT_DELETE_CONFIRMATION, password: "pw" });
    expect(r.status).toBe(500);
    expect(r.data.deleted).toBe(false);
    expect(r.data.dataErased).toBe(true);
  });
});
