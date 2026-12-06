// @vitest-environment jsdom
//
// "Recurring charges from your bank" (RecurringCharges.tsx). Owner, 2026-12-06:
// the old "Save as subscription" made an Anytime Fitness bill with no amount or
// date and could not be linked to a bill already there. A charge is now linked
// to the person's own bill, added complete, or set aside; opening the list
// writes nothing (Rule 3) and a failed bills list is an error (Rule 7).
import React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { Router } from "wouter";
import { memoryLocation } from "wouter/memory-location";

vi.mock("../client/src/lib/auth", () => ({ useAuth: () => ({ getAuthHeader: () => ({}), user: { id: "u1" } }) }));

import { RecurringList } from "../client/src/components/finance/RecurringCharges";
import { queryClient } from "../client/src/lib/queryClient";
import type { RecurringGroup } from "../shared/finance-calc";

const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "Content-Type": "application/json" } });
const KEY = "anytime fitness|usd|out";
const charge: RecurringGroup = {
  key: KEY, merchantName: "Anytime Fitness", typicalAmount: 4299, currency: "usd", intervalDays: 30, cadence: "monthly",
  occurrences: 4, lastDate: "2026-11-20", nextExpectedDate: "2099-01-20", direction: "expense", transactionIds: ["a", "b", "c", "d"], confidence: 0.9,
};
const GYM = { id: "bill-gym", name: "Gym", amount: 42.99, frequency: "monthly", nextDueDate: "2099-01-18", status: "active" };
const NET = { id: "bill-net", name: "Internet", amount: 60, frequency: "monthly", nextDueDate: "2099-01-03", status: "active" };

let bills: any[] = [];
let links: any = { links: {}, excluded: [] };
let billsStatus = 200;
let writes: Array<{ path: string; body: any }> = [];

beforeEach(() => {
  queryClient.clear();
  bills = [GYM, NET]; links = { links: {}, excluded: [] }; billsStatus = 200; writes = [];
  vi.stubGlobal("fetch", vi.fn(async (input: any, init?: any) => {
    const path = String(input).replace(/^https?:\/\/[^/]+/, "").split("?")[0];
    const method = String(init?.method || "GET").toUpperCase();
    if (method !== "GET") {
      const body = init?.body ? JSON.parse(init.body) : null;
      writes.push({ path, body });
      if (body.action === "link") links = { links: { [body.key]: { billId: body.billId, merchant: "Anytime Fitness" } }, excluded: [] };
      if (body.action === "exclude") links = { links: {}, excluded: [body.key] };
      if (body.action === "reopen") links = { links: {}, excluded: [] };
      if (body.action === "create") {
        const made = { id: "bill-new", name: "Anytime Fitness", amount: 42.99, frequency: "monthly", nextDueDate: "2099-01-20", status: "active" };
        bills = [...bills, made];
        links = { links: { [body.key]: { billId: made.id, merchant: "Anytime Fitness" } }, excluded: [] };
        return json({ ok: true, links, bill: made, created: true, filled: [] });
      }
      return json({ ok: true, links, bill: bills.find((b) => b.id === body.billId) ?? null, created: false, filled: body.billId === "bill-shell" ? ["amount", "nextDueDate"] : [] });
    }
    if (path === "/api/finance/recurring-links") return json(links);
    if (path === "/api/obligations") return json(billsStatus === 200 ? bills : { message: "boom" }, billsStatus);
    return json([]);
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const draw = () => render(
  <Router hook={memoryLocation({ path: "/finance" }).hook}>
    <QueryClientProvider client={queryClient}><RecurringList groups={[charge]} testId="spend-recurring" /></QueryClientProvider>
  </Router>,
);

describe("recurring charges from the bank", () => {
  it("opening the list and the choice dialog writes nothing; the old one-tap save is gone", async () => {
    draw();
    fireEvent.click(await screen.findByTestId(`btn-recurring-choose-${KEY}`));
    await screen.findByTestId("recurring-choice-dialog");
    expect(writes).toEqual([]);
    expect(screen.queryByText(/Save as subscription/)).toBeNull();
  });

  it("offers the person's own bills, the likely one first, and links with ONE write naming that bill", async () => {
    draw();
    fireEvent.click(await screen.findByTestId(`btn-recurring-choose-${KEY}`));
    const dialog = await screen.findByTestId("recurring-choice-dialog");
    const offered = Array.from(dialog.querySelectorAll('[data-testid^="recurring-link-bill-"]')).map((el) => el.getAttribute("data-testid"));
    expect(offered).toEqual(["recurring-link-bill-bill-gym", "recurring-link-bill-bill-net"]);
    expect(screen.getByTestId("recurring-link-bill-bill-gym").textContent).toMatch(/Likely match/);
    fireEvent.click(screen.getByTestId("recurring-link-bill-bill-gym"));
    await waitFor(() => expect(writes).toEqual([{ path: "/api/finance/recurring-links", body: { key: KEY, action: "link", billId: "bill-gym" } }]));
    const linked = await screen.findByTestId(`recurring-linked-${KEY}`);
    expect(linked.textContent).toMatch(/Linked to Gym/);
    expect(linked.querySelector("a")?.getAttribute("href")).toBe("/profiles/bill-gym");
  });

  it("adding shows what the bill will hold before it is saved: amount, frequency and next date", async () => {
    draw();
    fireEvent.click(await screen.findByTestId(`btn-recurring-choose-${KEY}`));
    const add = await screen.findByTestId("recurring-create-bill");
    expect(add.textContent).toMatch(/Anytime Fitness/);
    expect(add.textContent).toMatch(/\$42\.99 · monthly · next Jan 20/);
    fireEvent.click(add);
    await waitFor(() => expect(writes).toEqual([{ path: "/api/finance/recurring-links", body: { key: KEY, action: "create" } }]));
    expect((await screen.findByTestId(`recurring-linked-${KEY}`)).textContent).toMatch(/Anytime Fitness/);
  });

  it("a bill already carrying the payee's name is shown as the person's bill, with nothing to press", async () => {
    bills = [{ ...GYM, id: "bill-af", name: "Anytime Fitness" }, NET];
    draw();
    expect((await screen.findByTestId(`recurring-linked-${KEY}`)).textContent).toMatch(/Your bill: Anytime Fitness/);
    expect(screen.getByTestId(`btn-recurring-choose-${KEY}`).textContent).toBe("Change");
    expect(writes).toEqual([]);
  });

  it("the empty shell the old button left is offered its amount and date in one tap", async () => {
    bills = [{ id: "bill-shell", name: "Anytime Fitness", amount: 0, frequency: "monthly", nextDueDate: null, status: "active" }];
    draw();
    fireEvent.click(await screen.findByTestId(`btn-recurring-fill-${KEY}`));
    await waitFor(() => expect(writes).toEqual([{ path: "/api/finance/recurring-links", body: { key: KEY, action: "link", billId: "bill-shell" } }]));
  });

  it("'Not a bill' sets it aside, and it can be brought back", async () => {
    draw();
    fireEvent.click(await screen.findByTestId(`btn-recurring-choose-${KEY}`));
    fireEvent.click(await screen.findByTestId("recurring-exclude"));
    expect((await screen.findByTestId(`recurring-excluded-${KEY}`)).textContent).toBe("Not a bill");
    fireEvent.click(screen.getByTestId(`btn-recurring-choose-${KEY}`));
    fireEvent.click(await screen.findByTestId("recurring-reopen"));
    await waitFor(() => expect(writes.map((w) => w.body.action)).toEqual(["exclude", "reopen"]));
    await waitFor(() => expect(screen.queryByTestId(`recurring-excluded-${KEY}`)).toBeNull());
  });

  it("a bills list that failed to load is an error with a retry — never 'no bills', and no choice is offered on a guess", async () => {
    billsStatus = 500;
    draw();
    expect((await screen.findByTestId("recurring-load-error", undefined, { timeout: 12000 })).textContent).toMatch(/Couldn't load your bills/);
    expect(screen.queryByTestId(`btn-recurring-choose-${KEY}`)).toBeNull();
    expect(screen.queryByTestId(`recurring-linked-${KEY}`)).toBeNull();
    billsStatus = 200;
    fireEvent.click(screen.getByText("Retry"));
    expect(await screen.findByTestId(`btn-recurring-choose-${KEY}`)).toBeTruthy();
  }, 20000);
});
