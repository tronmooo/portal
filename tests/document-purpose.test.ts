// tests/document-purpose.test.ts
//
// OWNER, 2026-12-01, a Sunny Day Cafe receipt under review: the rail offered
// "Start tracking Subtotal / Tax / Tax Rate / Total Amount / Transaction Time"
// and no expense — "it wouldn't create a tracker for the total amount … if I
// just want to save the total amount and just have it as an expense because
// it's a receipt." Then: "Redesign the Universal Document Intelligence and
// Suggested Actions System … Do not use numeric data types alone to determine
// tracker eligibility."
//
// These tests drive the REAL planner (planExtractionActions) over that receipt
// — once with the understanding step degraded (no facts at all) and once with
// the reasoner tagging the total `financial` without saying what kind of money
// it is, which is the shape production produced — and over a pay stub, a lab
// report, a service invoice and a receipt already recorded in Finance, so the
// rule is held for the purpose, not for one document type.

import { describe, it, expect } from "vitest";
import { planExtractionActions, type EntityIndex } from "../shared/extraction-actions";
import type { ExtractionItem } from "../shared/extraction-destinations";
import { emptySemanticDocument, type SemanticDocument } from "../shared/semantic-document";
import {
  classifyDocumentPurpose, readTransaction, trackerVerdict, guessExpenseCategory,
} from "../shared/document-purpose";
import { notTrackableReason } from "../shared/trackable-values";

const row = (key: string, label: string, value: any): ExtractionItem => ({
  id: `field-${key.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")}`,
  key, label, value,
  destination: "profile",
  destinationOptions: ["profile", "note", "ignore"],
  selected: true,
  source: "field",
});

const index = (over: Partial<EntityIndex> = {}): EntityIndex => ({
  profiles: [{ id: "self-1", type: "self", name: "Robert" }],
  obligations: [], expenses: [], trackers: [], links: [],
  ...over,
});

// The owner's receipt, row for row as the review showed it.
const cafeRows = (): ExtractionItem[] => [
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
  row("cashier", "Cashier", "Alex"),
  row("register", "Register", "1"),
  row("vendorPhone", "vendor Phone", "(323) 555-0198"),
];

const plan = (items: ExtractionItem[], semantic: SemanticDocument, idx = index(), name = "recprt.png") =>
  planExtractionActions({
    semantic, items, index: idx,
    primaryProfileId: "self-1",
    documentId: "doc-cafe",
    documentName: name,
    today: "2026-12-01",
  });

// The reasoner saw money and said so, but not what kind (production's shape).
const vagueSemantic = (): SemanticDocument => ({
  documentType: "Cafe Receipt",
  primarySubject: "e-me",
  confidence: 0.7,
  summary: "A cafe receipt.",
  entities: [{ ref: "e-me", kind: "person", name: "Robert", identifiers: {}, confidence: 0.9 } as any],
  relationships: [],
  facts: [
    { id: "f-total", itemIds: ["field-totalamount"], label: "Total Amount", value: 19.16, roles: ["financial"], subject: { entityRef: "e-me", confidence: 0.9 }, volatility: "historical", confidence: 0.7 },
    { id: "f-sub", itemIds: ["field-subtotal"], label: "Subtotal", value: 17.5, roles: ["financial"], subject: { entityRef: "e-me", confidence: 0.9 }, volatility: "historical", confidence: 0.7 },
    { id: "f-tax", itemIds: ["field-taxamount"], label: "Tax", value: 1.66, roles: ["financial", "measurement"], subject: { entityRef: "e-me", confidence: 0.9 }, volatility: "historical", confidence: 0.7 },
  ] as any,
  recurrences: [],
  narrative: [],
});

describe("a receipt is ONE expense, never a set of trackers", () => {
  for (const [name, semantic] of [
    ["understanding degraded (no facts)", emptySemanticDocument("Cafe Receipt", "")],
    ["reasoner tagged money without a kind", vagueSemantic()],
  ] as const) {
    describe(name, () => {
      const p = plan(cafeRows(), semantic as SemanticDocument);

      it("reads the document as a purchase", () => {
        expect(p.understanding.purpose?.purpose).toBe("purchase");
        expect(p.understanding.purpose?.modules).toContain("finance");
      });

      it("proposes exactly one expense, ticked, for the printed total", () => {
        const money = p.actions.filter((a) => (a.destination === "expense" || a.destination === "income") && a.operation !== "NO_ACTION");
        expect(money).toHaveLength(1);
        const e = money[0];
        expect(e.operation).toBe("CREATE");
        expect(e.selected).toBe(true);
        expect(e.savable).toBe(true);
        expect(e.payload.amount).toBe(19.16);
        expect(e.payload.description).toBe("Sunny Day Cafe");
        expect(e.payload.vendor).toBe("Sunny Day Cafe");
        expect(e.payload.date).toBe("2024-06-02");
        expect(e.payload.category).toBe("food");
        expect(e.payload.financialStatus).toBe("paid");
        expect(e.payload.linkedProfileId).toBe("self-1");
      });

      it("carries the merchant, the parts and the purchases on that one action", () => {
        const e = p.actions.find((a) => a.destination === "expense")!;
        expect(e.payload.subtotal).toBe(17.5);
        expect(e.payload.tax).toBe(1.66);
        expect(e.payload.taxRate).toBe("9.5%");
        expect(e.payload.time).toBe("11:47 AM");
        expect(e.payload.lineItems.map((l: any) => [l.name, l.amount])).toEqual([
          ["Iced Latte", 4.75], ["Avocado Toast", 7.5], ["Blueberry Muffin", 3.25], ["Bottled Water", 2],
        ]);
        expect(e.payload.includeItems).toBe(true);
        expect(e.payload.references.map((r: any) => r.value)).toEqual(expect.arrayContaining(["0427", "Alex", "1"]));
        // Every money row, the date and the time are the expense's evidence.
        for (const id of ["field-totalamount", "field-subtotal", "field-taxamount", "field-taxrate",
          "field-transactiondate", "field-transactiontime", "field-lineitems-iced-latte-price"]) {
          expect(e.itemIds).toContain(id);
        }
      });

      it("offers no tracker for any of it", () => {
        expect(p.actions.filter((a) => a.destination === "tracker" || a.destination === "profile_tracker")).toEqual([]);
      });

      it("writes no total, subtotal or tax onto the person's profile", () => {
        const fieldWrites = p.actions.filter((a) => ["profile", "entity_field", "entity_record"].includes(a.destination));
        const keys = fieldWrites.flatMap((a) => Object.keys(a.payload.fields || {}));
        expect(keys.filter((k) => /total|tax|sub/i.test(k))).toEqual([]);
      });

      it("every row is saved with the document; none lands on the person's profile by default", () => {
        for (const it of p.items) {
          expect(it.destination).not.toBe("profile");
          // …and the person can still send any of them to a profile.
          if (it.destination === "reference") expect(it.destinationOptions).toContain("profile");
        }
        expect(p.items.find((i) => i.key === "vendorPhone")?.destination).toBe("reference");
      });

      it("schedules nothing for the date of the purchase, and still files the document", () => {
        expect(p.actions.filter((a) => a.destination === "calendar")).toEqual([]);
        expect(p.actions.find((a) => a.destination === "document_attach")?.selected).toBe(true);
      });
    });
  }
});

describe("search before suggesting: the same purchase already in Finance", () => {
  it("links the document to the existing expense instead of adding a second", () => {
    const p = plan(cafeRows(), emptySemanticDocument("Receipt", ""), index({
      expenses: [{ id: "exp-9", description: "Coffee", amount: 19.16, date: "2024-06-02" }],
    }));
    const e = p.actions.find((a) => a.destination === "expense")!;
    expect(e.operation).toBe("LINK");
    expect(e.target.id).toBe("exp-9");
    expect(e.payload.existingExpenseId).toBe("exp-9");
    expect(e.warnings.some((w) => w.code === "duplicate_record" && !w.blocking)).toBe(true);
    expect(p.actions.filter((a) => a.destination === "expense")).toHaveLength(1);
  });
});

describe("an unpaid bill is shown, never booked", () => {
  it("is understood as one amount owed, not savable as an expense", () => {
    const rows = [
      row("billerName", "Biller", "City Water"),
      row("amountDue", "Amount Due", "84.20"),
      row("dueDate", "Due Date", "2026-12-20"),
      row("accountNumber", "Account Number", "88213-44"),
    ];
    const p = plan(rows, emptySemanticDocument("Water Bill", ""), index(), "water.pdf");
    expect(p.understanding.purpose?.purpose).toBe("bill");
    const e = p.actions.find((a) => a.destination === "expense")!;
    expect(e.payload.amount).toBe(84.2);
    expect(e.savable).toBe(false);
    expect(e.selected).toBe(false);
    expect(p.actions.filter((a) => a.destination === "tracker")).toEqual([]);
  });
});

describe("a pay stub is ONE income record", () => {
  const rows = [
    row("employerName", "Employer", "Acme Corp"),
    row("grossPay", "Gross Pay", "3,200.00"),
    row("federalTax", "Federal Tax", "410.00"),
    row("socialSecurity", "Social Security", "198.40"),
    row("netPay", "Net Pay", "2,591.60"),
    row("payDate", "Pay Date", "2026-11-28"),
    row("payPeriodStart", "Pay Period Start", "2026-11-10"),
    row("payPeriodEnd", "Pay Period End", "2026-11-23"),
    row("ytdGross", "YTD Gross", "61,000.00"),
  ];
  const p = plan(rows, emptySemanticDocument("Pay Stub", ""), index(), "paystub.pdf");

  it("records the net pay as one income entry with the gross and the period", () => {
    expect(p.understanding.purpose?.purpose).toBe("income");
    const money = p.actions.filter((a) => (a.destination === "income" || a.destination === "expense") && a.operation !== "NO_ACTION");
    expect(money).toHaveLength(1);
    expect(money[0].destination).toBe("income");
    expect(money[0].payload.amount).toBe(2591.6);
    expect(money[0].payload.gross).toBe(3200);
    expect(money[0].payload.name).toBe("Acme Corp");
    expect(money[0].payload.date).toBe("2026-11-28");
    expect(money[0].payload.periodStart).toBe("2026-11-10");
  });

  it("charts none of its figures", () => {
    expect(p.actions.filter((a) => a.destination === "tracker")).toEqual([]);
  });
});

describe("measurements are still offered — as proposals", () => {
  it("a lab report's readings become trackers, every new one unticked", () => {
    const rows = [
      row("weight", "Weight", "185 lb"),
      row("ldl", "LDL Cholesterol", "128 mg/dL"),
      row("reportDate", "Report Date", "2026-11-01"),
      row("accessionNumber", "Accession Number", "AC-99812"),
    ];
    const p = plan(rows, emptySemanticDocument("Lab Results", ""), index(), "labs.pdf");
    expect(p.understanding.purpose?.purpose).toBe("measurement");
    const trackers = p.actions.filter((a) => a.destination === "tracker");
    expect(trackers.length).toBeGreaterThanOrEqual(2);
    expect(trackers.every((a) => a.operation === "CREATE" && a.selected === false)).toBe(true);
    expect(trackers.flatMap((a) => a.itemIds)).not.toContain("field-accessionnumber");
  });

  it("an existing tracker is appended to, ticked", () => {
    const p = plan([row("weight", "Weight", "185 lb")], emptySemanticDocument("Lab Results", ""),
      index({ trackers: [{ id: "trk-w", name: "Weight", unit: "lb", linkedProfiles: ["self-1"] }] }));
    const t = p.actions.find((a) => a.destination === "tracker")!;
    expect(t.operation).toBe("APPEND");
    expect(t.selected).toBe(true);
  });

  it("an odometer on a service invoice is still offered beside the expense", () => {
    const rows = [
      row("shopName", "Shop", "Valley Auto"),
      row("odometer", "Odometer", "43,120 mi"),
      row("totalAmount", "Total", "212.40"),
      row("serviceDate", "Service Date", "2026-11-15"),
    ];
    const p = plan(rows, emptySemanticDocument("Auto Service Receipt", ""), index(), "service.pdf");
    expect(p.actions.find((a) => a.destination === "expense")?.payload.amount).toBe(212.4);
    const t = p.actions.filter((a) => a.destination === "tracker");
    expect(t.map((a) => a.payload.trackerName)).toEqual(["Odometer"]);
    expect(t[0].selected).toBe(false);
  });

  it("money outside a transaction only joins a tracker already kept", () => {
    const rows = [row("currentBalance", "Current Balance", "$4,210.55")];
    const bare = plan(rows, emptySemanticDocument("Account Statement", ""), index(), "stmt.pdf");
    expect(bare.actions.filter((a) => a.destination === "tracker")).toEqual([]);
    const kept = plan(rows, emptySemanticDocument("Account Statement", ""),
      index({ trackers: [{ id: "trk-b", name: "Current Balance", unit: "$", linkedProfiles: ["self-1"] }] }), "stmt.pdf");
    expect(kept.actions.find((a) => a.destination === "tracker")?.operation).toBe("APPEND");
  });
});

describe("the pure readings", () => {
  it("a time of day is never a measurement", () => {
    expect(notTrackableReason({ key: "transactionTime", label: "Transaction Time", value: "11:47 AM" })).toBe("time");
    expect(notTrackableReason({ key: "time", label: "Time", value: "11" })).toBe("time");
    // A duration is a quantity.
    expect(notTrackableReason({ key: "totalTime", label: "Total Time", value: "45 min" })).toBeNull();
  });

  it("the purpose comes from the rows when the type says nothing", () => {
    const rows = cafeRows().map((r) => ({ id: r.id, key: r.key, label: r.label, value: r.value }));
    expect(classifyDocumentPurpose({ documentType: "", rows }).purpose).toBe("purchase");
    expect(classifyDocumentPurpose({ documentType: "", rows: [] }).purpose).toBe("general");
  });

  it("a total missing from the page is added up from its parts, and says so", () => {
    const rows = cafeRows().filter((r) => r.key !== "totalAmount").map((r) => ({ id: r.id, key: r.key, label: r.label, value: r.value }));
    const t = readTransaction(rows, "purchase")!;
    expect(t.amount).toBe(19.16);
    expect(t.amountBasis).toBe("summed");
  });

  it("verdicts name why a row is not a tracker", () => {
    const rows = cafeRows().map((r) => ({ id: r.id, key: r.key, label: r.label, value: r.value }));
    const t = readTransaction(rows, "purchase");
    const v = trackerVerdict({ row: rows.find((r) => r.key === "totalAmount")!, purpose: "purchase", transaction: t, basis: "money" });
    expect(v).toEqual({ eligible: false, reason: "part of the purchase" });
  });

  it("guesses a category from the words, never a model", () => {
    expect(guessExpenseCategory("Sunny Day Cafe Iced Latte")).toBe("food");
    expect(guessExpenseCategory("Shell gas station")).toBe("vehicle");
    expect(guessExpenseCategory("Untitled")).toBe("general");
  });
});

describe("one transaction, one door", () => {
  it("the upload never writes an unreviewed expense for a transactional document", async () => {
    const { readFileSync } = await import("node:fs");
    const src = readFileSync(new URL("../server/ai-engine.ts", import.meta.url), "utf8");
    // The auto-expense condition must step aside when the review owns the money.
    expect(src).toMatch(/const autoExpenseWanted = Boolean\([\s\S]{0,200}!reviewOwnsTransaction\)/);
    const routes = readFileSync(new URL("../server/routes.ts", import.meta.url), "utf8");
    expect(routes).toMatch(/planOwnsTransaction\(req\.body\.actions\) && req\.body\.createExpense/);
  });
});
