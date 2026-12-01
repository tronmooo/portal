// @vitest-environment jsdom
//
// OWNER, 2026-12-01: a Sunny Day Cafe receipt under review offered five
// "Start tracking" charts and no expense. The design that replaced it: every
// value is "Saved with Document" by default; the right-hand panel is one card
// per module — "Add Expense" open and ticked with Amount, Merchant, Date,
// Category and "Include itemized purchases (4)", "Add to Calendar" and
// "Create or Update Tracker" closed and unticked — then Clear All Selections,
// Save Selected Actions and Save Document Only.
//
// This drives the REAL review page over a plan the REAL planner built from that
// receipt, and reads what reaches the confirm payload — the exact body the
// confirm route executes.

import React from "react";
import { describe, it, expect, afterEach, vi } from "vitest";
import { render, screen, cleanup, fireEvent, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

vi.mock("@/lib/queryClient", () => ({
  apiRequest: vi.fn(async () => ({ json: async () => [] })),
  BROWSER_TIMEZONE: "America/Los_Angeles",
}));
vi.mock("@/lib/document-preview", () => ({
  useDocumentBlobUrl: () => ({ url: null, blob: null, loading: false, error: null }),
  classifyDocument: () => "image",
  prefetchDocumentBlob: () => {},
}));
vi.mock("@/lib/chat-sync", () => ({ applyChatMutations: vi.fn(async () => {}) }));

import { DocumentReviewScreen } from "../client/src/pages/document-review";
import { planExtractionActions } from "../shared/extraction-actions";
import { emptySemanticDocument } from "../shared/semantic-document";
import type { ExtractionItem } from "../shared/extraction-destinations";

const DOC = "doc-cafe";
const row = (key: string, label: string, value: any): ExtractionItem => ({
  id: `field-${key.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")}`,
  key, label, value,
  destination: "profile", destinationOptions: ["profile", "note", "ignore"],
  selected: true, source: "field",
});

function extraction() {
  const items = [
    row("merchant", "Merchant", "Sunny Day Cafe"),
    row("lineItems Iced Latte price", "line Items Iced Latte price", "4.75"),
    row("lineItems Avocado Toast price", "line Items Avocado Toast price", "7.5"),
    row("lineItems Blueberry Muffin price", "line Items Blueberry Muffin price", "3.25"),
    row("lineItems Bottled Water price", "line Items Bottled Water price", "2"),
    row("subtotal", "subtotal", "17.5"),
    row("taxAmount", "Tax Amount", "1.66"),
    row("taxRate", "Tax Rate", "9.5%"),
    row("totalAmount", "total Amount", "19.16"),
    row("transactionDate", "transaction Date", "2024-06-02"),
    row("transactionTime", "Transaction Time", "11:47 AM"),
    row("orderNumber", "Order #", "0427"),
    row("vendorPhone", "vendor Phone", "(323) 555-0198"),
  ];
  const plan = planExtractionActions({
    semantic: emptySemanticDocument("Cafe Receipt", ""),
    items,
    index: { profiles: [{ id: "self-1", type: "self", name: "Robert" }], obligations: [], expenses: [], trackers: [], links: [] },
    primaryProfileId: "self-1",
    documentId: DOC,
    documentName: "recprt.png",
    today: "2026-12-01",
  });
  return {
    extractionId: DOC,
    fileName: "recprt.png",
    documentType: "receipt",
    label: "Sunny Day Cafe Purchase Receipt",
    extractedFields: [],
    items: plan.items,
    actionPlan: plan,
    semantic: emptySemanticDocument("Cafe Receipt", ""),
    trackerEntries: [],
    calendarDates: [],
    documentName: "recprt.png",
    // The upload's own expense proposal — the second door this design closes.
    pendingFinancial: { expense: { description: "Sunny Day Cafe - food", amount: 19.16, category: "food", date: "2024-06-02", create: true } },
  } as any;
}

function renderPage() {
  const onConfirm = vi.fn(async () => true);
  const onDone = vi.fn();
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <DocumentReviewScreen documentId={DOC} extraction={extraction()} onConfirm={onConfirm} onDone={onDone} />
    </QueryClientProvider>,
  );
  return { onConfirm, onDone };
}
const sent = (onConfirm: any) => onConfirm.mock.calls.at(-1)?.[0];

describe("the receipt review, as the owner designed it", () => {
  afterEach(cleanup);

  it("says every value is saved with the document, and defaults every row there", () => {
    renderPage();
    expect(screen.getByTestId("review-saved-with-document").textContent)
      .toMatch(/saved with this document by default/i);
    const dest = screen.getByTestId("review-destination-field-totalamount") as HTMLSelectElement;
    expect(dest.value).toBe("reference");
    expect(dest.selectedOptions[0].textContent).toMatch(/Saved with document/i);
  });

  it("opens one ticked Add Expense card with the grouped, editable values", () => {
    renderPage();
    const card = screen.getByTestId("module-card-finance");
    expect(card.textContent).toContain("Add Expense");
    expect((screen.getByTestId("transaction-amount") as HTMLInputElement).value).toBe("19.16");
    expect((screen.getByTestId("transaction-merchant") as HTMLInputElement).value).toBe("Sunny Day Cafe");
    expect((screen.getByTestId("transaction-date") as HTMLInputElement).value).toBe("2024-06-02");
    expect((screen.getByTestId("transaction-category") as HTMLSelectElement).value).toBe("food");
    expect(card.textContent).toContain("Include itemized purchases (4)");
    expect(screen.getByTestId("transaction-items").textContent).toContain("Avocado Toast");
    expect(screen.getByTestId("transaction-breakdown").textContent).toMatch(/Subtotal \$17\.50 · Tax \$1\.66 \(9\.5%\)/);
    expect(screen.getByTestId("module-check-finance").getAttribute("data-state")).toBe("checked");
  });

  it("proposes no tracker; offers Calendar and Tracker closed and unticked", () => {
    renderPage();
    for (const m of ["calendar", "trackers"]) {
      const check = screen.getByTestId(`module-check-${m}`);
      expect(check.getAttribute("data-state")).toBe("unchecked");
      expect(screen.queryByTestId(`module-body-${m}`)).toBeNull();
    }
    expect(screen.queryAllByTestId(/^suggested-action-act-track/)).toHaveLength(0);
  });

  it("Save Selected sends the edited expense, and never the upload's second expense", async () => {
    const { onConfirm } = renderPage();
    fireEvent.change(screen.getByTestId("transaction-amount"), { target: { value: "20.00" } });
    fireEvent.change(screen.getByTestId("transaction-merchant"), { target: { value: "Sunny Day" } });
    fireEvent.change(screen.getByTestId("transaction-category"), { target: { value: "entertainment" } });
    fireEvent.click(screen.getByTestId("btn-save-selected"));
    await vi.waitFor(() => expect(onConfirm).toHaveBeenCalled());
    const body = sent(onConfirm);
    const expense = body.actions.find((a: any) => a.id === "act-transaction");
    expect(expense.selected).toBe(true);
    expect(expense.payload.amount).toBe(20);
    expect(expense.payload.description).toBe("Sunny Day");
    expect(expense.payload.category).toBe("entertainment");
    expect(body.createExpense).toBeUndefined();
    expect(body.actions.filter((a: any) => a.destination === "tracker")).toHaveLength(0);
  });

  it("a cleared amount blocks saving until it is fixed", () => {
    renderPage();
    fireEvent.change(screen.getByTestId("transaction-amount"), { target: { value: "" } });
    expect((screen.getByTestId("btn-save-selected") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByTestId("transaction-amount"), { target: { value: "19.16" } });
    expect((screen.getByTestId("btn-save-selected") as HTMLButtonElement).disabled).toBe(false);
  });

  it("the expense can be recorded as income instead", async () => {
    const { onConfirm } = renderPage();
    fireEvent.change(screen.getByTestId("transaction-destination-act-transaction"), { target: { value: "income" } });
    fireEvent.click(screen.getByTestId("btn-save-selected"));
    await vi.waitFor(() => expect(onConfirm).toHaveBeenCalled());
    const moved = sent(onConfirm).actions.find((a: any) => a.id === "act-transaction");
    expect(moved.destination).toBe("income");
    expect(moved.payload.name).toBe("Sunny Day Cafe");
    expect(moved.payload.profileId).toBe("self-1");
  });

  it("Clear All Selections unticks every action", () => {
    renderPage();
    fireEvent.click(screen.getByTestId("btn-clear-selections"));
    expect(screen.getByTestId("module-check-finance").getAttribute("data-state")).toBe("unchecked");
  });

  it("Save Document Only creates nothing else", async () => {
    const { onConfirm } = renderPage();
    fireEvent.click(screen.getByTestId("btn-save-document-only"));
    await vi.waitFor(() => expect(onConfirm).toHaveBeenCalled());
    const body = sent(onConfirm);
    expect(body.actions.every((a: any) => a.selected === false)).toBe(true);
    expect((body.items ?? []).every((i: any) => i.selected === false)).toBe(true);
    expect(body.createExpense).toBeUndefined();
    expect(body.createObligation).toBeUndefined();
  });

  it("a calendar event can be added by hand from a date on the document", () => {
    renderPage();
    fireEvent.click(screen.getByTestId("module-toggle-calendar"));
    const body = screen.getByTestId("module-body-calendar");
    fireEvent.change(within(body).getByTestId("manual-add-name-calendar"), { target: { value: "Cafe visit" } });
    fireEvent.click(within(body).getByTestId("manual-add-submit-calendar"));
    const check = screen.getByTestId("module-check-calendar");
    expect(check.getAttribute("data-state")).toBe("checked");
    expect(screen.getByTestId("module-card-calendar").textContent).toContain("Cafe visit");
  });
});
