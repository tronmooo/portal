// The app asks for a bank refresh ONCE per signed-in app load, and never loops
// on what the answer says (I9). The server decides what the request means.
import { describe, it, expect, beforeEach, vi } from "vitest";

const calls = vi.hoisted(() => ({ requests: [] as Array<[string, string]>, invalidated: [] as string[], answer: null as any, fail: false }));
vi.mock("@/lib/queryClient", () => ({
  apiRequest: async (method: string, url: string) => {
    calls.requests.push([method, url]);
    if (calls.fail) throw new Error("offline");
    return { json: async () => calls.answer };
  },
  queryClient: { invalidateQueries: ({ queryKey }: any) => { calls.invalidated.push(String(queryKey[0])); } },
}));

import { refreshBankOnOpen, openRefreshChanged, __resetBankOpenRefresh } from "../client/src/lib/bank-refresh";

beforeEach(() => {
  __resetBankOpenRefresh();
  calls.requests = []; calls.invalidated = []; calls.fail = false;
  calls.answer = { status: "not_connected", refreshed: false };
});

describe("bank refresh when the app opens", () => {
  it("asks once per user per app load, however often it is called", async () => {
    await refreshBankOnOpen("u1");
    await refreshBankOnOpen("u1");
    await refreshBankOnOpen("u1");
    expect(calls.requests).toEqual([["POST", "/api/finance/refresh-on-open"]]);
    await refreshBankOnOpen("u2");
    expect(calls.requests).toHaveLength(2);
  });

  it("asks nothing with nobody signed in", async () => {
    expect(await refreshBankOnOpen("")).toBeNull();
    expect(calls.requests).toEqual([]);
  });

  it("with no bank connected it re-reads nothing", async () => {
    await refreshBankOnOpen("u1");
    expect(calls.invalidated).toEqual([]);
  });

  it("re-reads the bank lists when the bank was asked or something was added", async () => {
    calls.answer = { status: "refreshed", refreshed: true, sync: { status: "success", transactionsInserted: 3, transactionsUpdated: 0, errorCode: null }, ledger: { expensesAdded: 2, incomesAdded: 0, confirmedExisting: 0 } };
    await refreshBankOnOpen("u1");
    expect(calls.invalidated).toContain("/api/finance/transactions");
    expect(calls.invalidated).toContain("/api/finance/connections");
  });

  it("a failed request is left alone: no retry, no loop", async () => {
    calls.fail = true;
    expect(await refreshBankOnOpen("u1")).toBeNull();
    expect(await refreshBankOnOpen("u1")).toBeNull();
    expect(calls.requests).toHaveLength(1);
  });

  it("knows whether an answer changed anything a screen draws", () => {
    expect(openRefreshChanged(null)).toBe(false);
    expect(openRefreshChanged({ status: "fresh", refreshed: false, ledger: { expensesAdded: 0, incomesAdded: 0, confirmedExisting: 0 } })).toBe(false);
    expect(openRefreshChanged({ status: "fresh", refreshed: false, ledger: { expensesAdded: 0, incomesAdded: 1, confirmedExisting: 0 } })).toBe(true);
    expect(openRefreshChanged({ status: "refreshed", refreshed: true, sync: { status: "success", transactionsInserted: 0, transactionsUpdated: 2, errorCode: null } })).toBe(true);
  });
});
