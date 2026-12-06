// @vitest-environment jsdom
// The app shell asks for a bank refresh once per signed-in app load (BS8):
// rendering again, or the user object changing identity, asks nothing more,
// and nobody signed in asks nothing.
import { describe, it, expect, beforeEach, vi } from "vitest";
import { render, waitFor } from "@testing-library/react";

const state = vi.hoisted(() => ({ user: null as null | { id: string }, requests: [] as Array<[string, string]> }));
vi.mock("@/lib/auth", () => ({ useAuth: () => ({ user: state.user }) }));
vi.mock("@/lib/queryClient", () => ({
  apiRequest: async (method: string, url: string) => {
    state.requests.push([method, url]);
    return { json: async () => ({ status: "fresh", refreshed: false }) };
  },
  queryClient: { invalidateQueries: () => {} },
}));

import { BankOpenRefresh } from "../client/src/components/finance/BankOpenRefresh";
import { __resetBankOpenRefresh } from "../client/src/lib/bank-refresh";

beforeEach(() => { __resetBankOpenRefresh(); state.requests = []; state.user = null; });

describe("BankOpenRefresh", () => {
  it("asks nothing while nobody is signed in, and draws nothing", () => {
    const { container } = render(<BankOpenRefresh />);
    expect(container.innerHTML).toBe("");
    expect(state.requests).toEqual([]);
  });

  it("asks POST /api/finance/refresh-on-open once when the app opens signed in", async () => {
    state.user = { id: "u1" };
    const view = render(<BankOpenRefresh />);
    await waitFor(() => expect(state.requests).toEqual([["POST", "/api/finance/refresh-on-open"]]));
    state.user = { id: "u1" }; // a new object for the same person
    view.rerender(<BankOpenRefresh />);
    view.unmount();
    render(<BankOpenRefresh />);
    await new Promise((r) => setTimeout(r, 10));
    expect(state.requests).toHaveLength(1);
  });

  it("another person signing in on the same load is asked for once too", async () => {
    state.user = { id: "u1" };
    const view = render(<BankOpenRefresh />);
    await waitFor(() => expect(state.requests).toHaveLength(1));
    state.user = { id: "u2" };
    view.rerender(<BankOpenRefresh />);
    await waitFor(() => expect(state.requests).toHaveLength(2));
  });
});
