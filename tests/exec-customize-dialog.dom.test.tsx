// @vitest-environment jsdom
//
// Customize Executive — the dialog behind the ⋮ menu. Owner's design,
// 2026-12-01: the SAME layout as Customize Wellness — a box to describe a card
// in your own words, the dashboards, Visible Sections (drag, switch, chevron),
// Available Sections (tap to add), Build Your Own (offers from your own
// records, Widget Ideas, a manual builder) and Display Options (Quiet Mode).
// Everything edits a draft: opening writes nothing, Save writes it all, Cancel
// drops it.
import React from "react";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render, screen, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { Router } from "wouter";
import { activeExecPrefs, parseExecDashboards } from "../shared/exec-dashboards";

vi.mock("../client/src/lib/auth", () => ({ useAuth: () => ({ getAuthHeader: () => ({}) }) }));

let stored: string | null;
let writes: string[];
let suggest: (prompt: string) => { status: number; body: any };
const today = () => new Date().toLocaleDateString("en-CA");

beforeEach(() => {
  stored = null; writes = [];
  suggest = (prompt) => ({ status: 200, body: { by: "ai", widget: { id: "widget", title: "Work Journal", icon: "book", source: "journal", match: "work", limit: 3 } } });
  vi.stubGlobal("fetch", vi.fn(async (url: any, opts?: any) => {
    const u = String(url); const method = String(opts?.method || "GET");
    const json = (b: any, status = 200) => new Response(JSON.stringify(b), { status, headers: { "Content-Type": "application/json" } });
    if (u.includes("/api/preferences/exec_card_prefs")) {
      if (method === "PUT") { stored = JSON.parse(opts.body).value; writes.push(stored!); return json({ success: true }); }
      return json({ value: stored });
    }
    if (u.includes("/api/exec-widgets/suggest")) {
      const r = suggest(decodeURIComponent(u.split("prompt=")[1] || ""));
      return json(r.body, r.status);
    }
    if (method !== "GET") { writes.push(`${method} ${u}`); return json({}); }
    if (u.includes("/api/journal")) return json([
      { id: "j1", date: today(), title: "Work was rough", content: "", mood: "ok", tags: [], createdAt: new Date().toISOString() },
      { id: "j2", date: today(), title: "Lake day", content: "", mood: "great", tags: [], createdAt: new Date().toISOString() },
    ]);
    return json([]);
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

async function open(onClose: () => void = () => {}) {
  const { ExecCustomizeDialog } = await import("../client/src/components/dashboard/ExecCustomize");
  const { queryClient } = await import("../client/src/lib/queryClient");
  queryClient.clear();
  render(
    <QueryClientProvider client={queryClient}>
      <Router hook={() => ["/dashboard", () => {}] as any}>
        <ExecCustomizeDialog open onClose={onClose} />
      </Router>
    </QueryClientProvider>,
  );
  await screen.findByTestId("exec-customize-list");
}
const rowIds = (list = "exec-customize-list") => within(screen.getByTestId(list)).getAllByTestId(/^exec-customize-row-/)
  .map((n) => n.getAttribute("data-testid")!.replace("exec-customize-row-", ""));
/** The dashboard that is showing, as saved (the row now holds every dashboard). */
const saved = () => activeExecPrefs(parseExecDashboards(stored));
const savedBoards = () => parseExecDashboards(stored);

describe("the dialog matches the owner's design (the Wellness layout, for Executive)", () => {
  it("has the header, the words box, dashboards, Visible and Available Sections, Build Your Own, Display Options and the footer — in that order, with no tabs", async () => {
    await open();
    const dlg = screen.getByTestId("exec-customize");
    expect(dlg.textContent).toContain("Customize Executive");
    expect(dlg.textContent).toContain("Choose what to show, reorder sections, and build your own.");
    expect(screen.queryByTestId("exec-customize-tabs")).toBeNull();
    // Document order of the panels = the Wellness dialog's order.
    const panels = ["exec-customize-panel-ai", "exec-customize-boards", "exec-customize-visible-panel", "exec-customize-available-panel", "exec-customize-build-panel", "exec-customize-options-panel"]
      .map((id) => screen.getByTestId(id));
    panels.slice(1).forEach((el, i) => expect(panels[i].compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING, `panel ${i + 1} follows panel ${i}`).toBeTruthy());
    expect(screen.getByTestId("exec-customize-panel-ai").textContent).toContain("Create a widget in your own words");
    const visible = screen.getByTestId("exec-customize-visible-panel");
    expect(visible.textContent).toContain("Visible Sections");
    expect(visible.textContent).toContain("drag to reorder");
    const available = screen.getByTestId("exec-customize-available-panel");
    expect(available.textContent).toContain("Available Sections");
    expect(available.textContent).toContain("tap to add");
    expect(screen.getByTestId("exec-customize-build-panel").textContent).toContain("Build Your Own");
    expect(screen.getByTestId("exec-customize-build-panel").textContent).toContain("0 of 20");
    const options = screen.getByTestId("exec-customize-options-panel");
    expect(options.textContent).toContain("Display Options");
    expect(options.textContent).toContain("Quiet Mode");
    expect(options.textContent).toContain("Show only your essentials (Needs Attention, Timeline, Money, Tasks).");
    // Quiet mode is the default: its four cards are Visible, the other four are Available.
    expect(rowIds()).toEqual(["attention", "tasks", "schedule", "money"]);
    expect(rowIds("exec-customize-available")).toEqual(["habits", "documents", "wellness", "activity"]);
    // A visible row: drag handle, switch, chevron. An available one: switch and a plus — no handle.
    for (const part of ["drag", "show", "more"]) expect(screen.getByTestId(`exec-customize-${part}-money`), part).toBeTruthy();
    for (const part of ["show", "add"]) expect(screen.getByTestId(`exec-customize-${part}-habits`), part).toBeTruthy();
    expect(screen.queryByTestId("exec-customize-drag-habits")).toBeNull();
    // An available row says what it is; a visible one does not repeat it.
    expect(within(screen.getByTestId("exec-customize-row-habits")).getByText("Today's habits and check-ins")).toBeTruthy();
    expect(screen.getByTestId("exec-customize-row-money").textContent).not.toContain("Assets, debt, net worth");
    expect(within(screen.getByTestId("exec-customize-ideas")).getAllByRole("button").map((b) => b.textContent!.trim()))
      .toEqual(["Vehicle Overview", "Fitness Summary", "Pet Care Tracker", "Home & Property", "Spending This Month", "Recent Journal"]);
    for (const id of ["exec-customize-reset", "exec-customize-cancel", "exec-customize-save"]) expect(screen.getByTestId(id), id).toBeTruthy();
    expect(screen.getByTestId("exec-customize-reset").textContent).toContain("Reset to Default");
    expect(screen.getByTestId("exec-customize-save").textContent).toBe("Save Changes");
  });
});

describe("a draft until Save", () => {
  it("opening and editing write nothing; Cancel drops the edits", async () => {
    const onClose = vi.fn();
    await open(onClose);
    expect((screen.getByTestId("exec-customize-save") as HTMLButtonElement).disabled).toBe(true); // nothing to save yet
    fireEvent.click(screen.getByTestId("exec-customize-quiet"));
    fireEvent.click(screen.getByTestId("exec-customize-show-money"));
    expect((screen.getByTestId("exec-customize-save") as HTMLButtonElement).disabled).toBe(false);
    expect(writes).toEqual([]);
    fireEvent.click(screen.getByTestId("exec-customize-cancel"));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(writes).toEqual([]);
    expect(stored).toBeNull();
  });

  it("Save Changes writes the whole choice once and closes", async () => {
    const onClose = vi.fn();
    await open(onClose);
    fireEvent.click(screen.getByTestId("exec-customize-quiet"));            // quiet off → all eight
    fireEvent.click(screen.getByTestId("exec-customize-more-tasks"));       // a size is in the row's details
    fireEvent.change(screen.getByTestId("exec-customize-size-tasks"), { target: { value: "large" } });
    fireEvent.click(screen.getByTestId("exec-customize-save"));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(writes).toHaveLength(1);
    expect(saved()).toEqual({ quiet: false, hidden: [], order: [], sizes: { tasks: "large" }, widgets: [] });
  });

  it("a failed save says so and keeps the dialog open", async () => {
    (globalThis.fetch as any).mockImplementation(async (url: any, opts?: any) =>
      new Response(JSON.stringify(opts?.method === "PUT" ? { error: "down" } : String(url).includes("exec_card_prefs") ? { value: null } : []),
        { status: opts?.method === "PUT" ? 500 : 200, headers: { "Content-Type": "application/json" } }));
    const onClose = vi.fn();
    await open(onClose);
    fireEvent.click(screen.getByTestId("exec-customize-quiet"));
    fireEvent.click(screen.getByTestId("exec-customize-save"));
    await new Promise((r) => setTimeout(r, 400));
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByTestId("exec-customize-list")).toBeTruthy();
  });
});

describe("cards: show, hide, reorder, size", () => {
  it("reorders with the handle (arrow keys), within the cards that are listed", async () => {
    await open();
    const handle = screen.getByTestId("exec-customize-drag-money");
    fireEvent.keyDown(handle, { key: "ArrowUp" });
    expect(rowIds()).toEqual(["attention", "tasks", "money", "schedule"]);
    fireEvent.keyDown(screen.getByTestId("exec-customize-drag-money"), { key: "ArrowUp" });
    fireEvent.keyDown(screen.getByTestId("exec-customize-drag-money"), { key: "ArrowUp" });
    fireEvent.keyDown(screen.getByTestId("exec-customize-drag-money"), { key: "ArrowUp" }); // already first: no-op
    expect(rowIds()).toEqual(["money", "attention", "tasks", "schedule"]);
    fireEvent.click(screen.getByTestId("exec-customize-save"));
    await waitFor(() => expect(writes).toHaveLength(1));
    expect(saved().order.slice(0, 4)).toEqual(["money", "attention", "tasks", "schedule"]);
  });

  it("a card switched off moves to Available Sections; an available one is added with its switch or its plus", async () => {
    await open();
    fireEvent.click(screen.getByTestId("exec-customize-show-money"));
    expect(rowIds()).toEqual(["attention", "tasks", "schedule"]);
    expect(rowIds("exec-customize-available")).toEqual(["money", "habits", "documents", "wellness", "activity"]);
    expect(within(screen.getByTestId("exec-customize-available")).getByTestId("exec-customize-show-money").getAttribute("aria-checked")).toBe("false");
    fireEvent.click(screen.getByTestId("exec-customize-add-habits"));            // the plus
    fireEvent.click(screen.getByTestId("exec-customize-show-documents"));        // the switch
    expect(rowIds()).toEqual(["attention", "tasks", "schedule", "habits", "documents"]);
    expect(rowIds("exec-customize-available")).toEqual(["money", "wellness", "activity"]);
    fireEvent.click(screen.getByTestId("exec-customize-save"));
    await waitFor(() => expect(writes).toHaveLength(1));
    // Touching single cards leaves quiet mode; exactly those cards changed.
    expect(saved().quiet).toBe(false);
    expect([...saved().hidden].sort()).toEqual(["activity", "money", "wellness"]);
  });

  it("with every section on there is no Available Sections panel", async () => {
    stored = JSON.stringify({ quiet: false, hidden: [], order: [], sizes: {}, widgets: [] });
    await open();
    await waitFor(() => expect(rowIds()).toHaveLength(8));
    expect(screen.queryByTestId("exec-customize-available-panel")).toBeNull();
  });

  it("the chevron opens a row's details", async () => {
    await open();
    expect(screen.queryByTestId("exec-customize-details-money")).toBeNull();
    fireEvent.click(screen.getByTestId("exec-customize-more-money"));
    expect(screen.getByTestId("exec-customize-details-money").textContent).toContain("Large: takes the full row.");
    expect(screen.getByTestId("exec-customize-details-money").textContent).toContain("Quiet Mode essentials");
  });

  it("a row's details hold its size (Large / Medium / Small) and say what it means", async () => {
    await open();
    fireEvent.click(screen.getByTestId("exec-customize-more-money"));
    expect((screen.getByTestId("exec-customize-size-money") as HTMLSelectElement).value).toBe("large");
    fireEvent.click(screen.getByTestId("exec-customize-more-tasks"));          // one row's details open at a time
    expect(screen.queryByTestId("exec-customize-size-money")).toBeNull();
    expect((screen.getByTestId("exec-customize-size-tasks") as HTMLSelectElement).value).toBe("medium");
    expect(within(screen.getByTestId("exec-customize-size-tasks")).getAllByRole("option").map((o) => o.textContent)).toEqual(["Large", "Medium", "Small"]);
    fireEvent.change(screen.getByTestId("exec-customize-size-tasks"), { target: { value: "small" } });
    expect(screen.getByTestId("exec-customize-details-tasks").textContent).toContain("Small: a compact tile");
  });
});

describe("cards you build", () => {
  it("a Widget Idea becomes a card in one tap, and is saved with the rest", async () => {
    await open();
    fireEvent.click(screen.getByTestId("exec-customize-idea-journal"));
    expect(rowIds()).toEqual(["attention", "tasks", "schedule", "money", "w:recent-journal"]);
    expect((screen.getByTestId("exec-customize-idea-journal") as HTMLButtonElement).disabled).toBe(true); // not twice
    expect(writes).toEqual([]);
    // The card is a Visible Section like any other, and says what it shows.
    expect(screen.getByTestId("exec-customize-row-w:recent-journal").textContent).toContain("Your latest journal entries (up to 3).");
    expect(screen.getByTestId("exec-customize-build-panel").textContent).toContain("1 of 20");
    fireEvent.click(screen.getByTestId("exec-customize-save"));
    await waitFor(() => expect(writes).toHaveLength(1));
    expect(saved().widgets).toEqual([{ id: "recent-journal", title: "Recent Journal", icon: "book", source: "journal", limit: 3 }]);
  });

  it("the AI Builder turns a sentence into a card, previews it from the user's records, and adds it", async () => {
    let asked = "";
    suggest = (prompt) => { asked = prompt; return { status: 200, body: { by: "ai", widget: { id: "widget", title: "Work Journal", icon: "book", source: "journal", match: "work", limit: 3 } } }; };
    await open();
    fireEvent.change(screen.getByTestId("exec-customize-ai-input"), { target: { value: "journal entries about work" } });
    fireEvent.click(screen.getByTestId("exec-customize-ai-build"));
    const proposal = await screen.findByTestId("exec-customize-ai-proposal");
    expect(asked).toBe("journal entries about work");
    expect((screen.getByTestId("exec-customize-ai-title") as HTMLInputElement).value).toBe("Work Journal");
    expect(screen.getByTestId("exec-customize-ai-description").textContent).toBe("Your latest journal entries matching “work” (up to 3).");
    // The preview is the user's own data, filtered: one of the two entries.
    await waitFor(() => expect(proposal.textContent).toContain("Work was rough"));
    expect(proposal.textContent).not.toContain("Lake day");
    expect(writes).toEqual([]);
    fireEvent.click(screen.getByTestId("exec-customize-ai-add"));
    await screen.findByTestId("exec-customize-list");
    expect(rowIds().slice(-1)).toEqual(["w:work-journal"]);
    fireEvent.click(screen.getByTestId("exec-customize-save"));
    await waitFor(() => expect(writes).toHaveLength(1));
    expect(saved().widgets).toEqual([{ id: "work-journal", title: "Work Journal", icon: "book", source: "journal", match: "work", limit: 3 }]);
  });

  it("a reply the app cannot draw is refused, not added", async () => {
    suggest = () => ({ status: 200, body: { by: "ai", widget: { id: "x", title: "Secrets", source: "passwords" } } });
    await open();
    fireEvent.change(screen.getByTestId("exec-customize-ai-input"), { target: { value: "show my passwords" } });
    fireEvent.click(screen.getByTestId("exec-customize-ai-build"));
    await screen.findByTestId("exec-customize-ai-error");
    expect(screen.queryByTestId("exec-customize-ai-proposal")).toBeNull();
  });

  it("removing a card you built takes two taps, and Reset to Default keeps your cards", async () => {
    stored = JSON.stringify({ quiet: false, hidden: ["money"], order: ["tasks"], sizes: {}, widgets: [{ id: "recent-journal", title: "Recent Journal", icon: "book", source: "journal", limit: 3 }] });
    await open();
    await waitFor(() => expect(rowIds()).toContain("w:recent-journal"));
    fireEvent.click(screen.getByTestId("exec-customize-reset"));
    fireEvent.click(screen.getByTestId("exec-customize-more-w:recent-journal"));
    const remove = screen.getByTestId("exec-customize-remove-recent-journal");
    fireEvent.click(remove);
    expect(remove.textContent).toContain("Tap again to remove");
    expect(rowIds()).toContain("w:recent-journal");
    fireEvent.click(screen.getByTestId("exec-customize-save"));
    await waitFor(() => expect(writes).toHaveLength(1));
    // Reset: built-in layout and quiet mode; the card the user built is kept.
    expect(saved()).toEqual({ quiet: true, hidden: [], order: [], sizes: {}, widgets: [{ id: "recent-journal", title: "Recent Journal", icon: "book", source: "journal", limit: 3 }] });
  });

  it("the second tap removes it", async () => {
    stored = JSON.stringify({ quiet: false, hidden: [], order: [], sizes: {}, widgets: [{ id: "recent-journal", title: "Recent Journal", icon: "book", source: "journal", limit: 3 }] });
    await open();
    await waitFor(() => expect(rowIds()).toContain("w:recent-journal"));
    fireEvent.click(screen.getByTestId("exec-customize-more-w:recent-journal"));
    fireEvent.click(screen.getByTestId("exec-customize-remove-recent-journal"));
    fireEvent.click(screen.getByTestId("exec-customize-remove-recent-journal"));
    expect(rowIds()).not.toContain("w:recent-journal");
    fireEvent.click(screen.getByTestId("exec-customize-save"));
    await waitFor(() => expect(writes).toHaveLength(1));
    expect(saved().widgets).toEqual([]);
  });
});

describe("where it opens from", () => {
  it("the ⋮ menu's Customize opens this dialog, and the tab has no Customize control of its own", async () => {
    const { readFileSync } = await import("fs");
    const { join } = await import("path");
    // (Paths, not file URLs: under jsdom `URL` is the browser's, which fs rejects.)
    const page = readFileSync(join(process.cwd(), "client/src/pages/dashboard.tsx"), "utf8");
    expect(page).toContain('<DropdownMenuItem onClick={() => setCustomizeOpen(true)} data-testid="btn-customize">');
    expect(page).toContain("<ExecCustomizeDialog open={customizeOpen} onClose={() => setCustomizeOpen(false)}");
    expect(page).not.toContain("<CustomizeDialog open={customizeOpen}");
    const tab = readFileSync(join(process.cwd(), "client/src/components/dashboard/ExecutiveBriefing.tsx"), "utf8");
    expect(tab).not.toContain("exec-customize-toggle");
    expect(tab).not.toContain("<ExecCustomizeDialog");
  });
});


// ── 2026-11-22 (owner): "different customizations for different types of
// executive dashboards … fully customizable … but obviously have the ones that
// are standard." ─────────────────────────────────────────────────────────────
describe("several dashboards, each its own", () => {
  const boardIds = () => within(screen.getByTestId("exec-customize-boards")).getAllByTestId(/^exec-customize-board-(?!new|name|delete|form|template)/)
    .map((n) => n.getAttribute("data-testid")!.replace("exec-customize-board-", ""));

  it("starts with one dashboard, Main, holding the standard cards", async () => {
    await open();
    expect(boardIds()).toEqual(["main"]);
    expect((screen.getByTestId("exec-customize-board-name") as HTMLInputElement).value).toBe("Main");
    expect(screen.queryByTestId("exec-customize-board-delete")).toBeNull(); // the last one cannot be deleted
  });

  it("creates a dashboard from a starting point, with its own cards, and leaves the first one as it was", async () => {
    await open();
    fireEvent.click(screen.getByTestId("exec-customize-board-new"));
    fireEvent.click(screen.getByTestId("exec-customize-board-template-money"));
    fireEvent.change(screen.getByTestId("exec-customize-board-form-name"), { target: { value: "Finances" } });
    fireEvent.click(screen.getByTestId("exec-customize-board-form-create"));
    expect(boardIds()).toEqual(["main", "finances"]);
    // The new dashboard is the one being edited: the Money template's cards.
    expect(rowIds()).toEqual(["money", "attention", "w:spending-this-month", "w:upcoming-bills", "w:accounts-investments"]);
    expect(writes).toEqual([]);
    fireEvent.click(screen.getByTestId("exec-customize-save"));
    await waitFor(() => expect(writes).toHaveLength(1));
    const b = savedBoards();
    expect(b.active).toBe("finances");
    expect(b.dashboards.map((d) => d.name)).toEqual(["Main", "Finances"]);
    expect(b.widgets.map((w) => w.title)).toEqual(["Spending This Month", "Upcoming Bills", "Accounts & Investments"]);
    // Main is untouched: quiet mode, and none of the new cards on it.
    const main = b.dashboards[0];
    expect(main.quiet).toBe(true);
    expect([...main.hidden].sort()).toEqual(["w:accounts-investments", "w:spending-this-month", "w:upcoming-bills"]);
  });

  it("each dashboard keeps its own switches, order and sizes", async () => {
    await open();
    fireEvent.click(screen.getByTestId("exec-customize-board-new"));
    fireEvent.click(screen.getByTestId("exec-customize-board-template-everything"));
    fireEvent.click(screen.getByTestId("exec-customize-board-form-create"));
    fireEvent.click(screen.getByTestId("exec-customize-show-money"));
    fireEvent.click(screen.getByTestId("exec-customize-more-tasks"));
    fireEvent.change(screen.getByTestId("exec-customize-size-tasks"), { target: { value: "large" } });
    // Back to Main: its list is its own.
    fireEvent.click(screen.getByTestId("exec-customize-board-main"));
    expect(rowIds()).toEqual(["attention", "tasks", "schedule", "money"]);
    expect(screen.getByTestId("exec-customize-show-money").getAttribute("aria-checked")).toBe("true");
    fireEvent.click(screen.getByTestId("exec-customize-more-tasks"));
    expect((screen.getByTestId("exec-customize-size-tasks") as HTMLSelectElement).value).toBe("medium");
    fireEvent.click(screen.getByTestId("exec-customize-save"));
    await waitFor(() => expect(writes).toHaveLength(1));
    const [main, all] = savedBoards().dashboards;
    expect(main.hidden).toEqual([]);
    expect(main.sizes).toEqual({});
    expect(all.hidden).toEqual(["money"]);
    expect(all.sizes).toEqual({ tasks: "large" });
  });

  it("renames a dashboard, and deleting one takes two taps and keeps the cards", async () => {
    await open();
    fireEvent.click(screen.getByTestId("exec-customize-board-new"));
    fireEvent.click(screen.getByTestId("exec-customize-board-template-home"));
    fireEvent.click(screen.getByTestId("exec-customize-board-form-create"));
    fireEvent.change(screen.getByTestId("exec-customize-board-name"), { target: { value: "Household" } });
    expect(screen.getByTestId("exec-customize-board-home-family").textContent).toBe("Household");
    const del = screen.getByTestId("exec-customize-board-delete");
    fireEvent.click(del);
    expect(boardIds()).toEqual(["main", "home-family"]);
    expect(del.textContent).toContain("Tap again to delete");
    fireEvent.click(screen.getByTestId("exec-customize-board-delete"));
    expect(boardIds()).toEqual(["main"]);
    fireEvent.click(screen.getByTestId("exec-customize-save"));
    await waitFor(() => expect(writes).toHaveLength(1));
    // The cards the template created are still the user's, hidden on Main.
    expect(savedBoards().widgets.map((w) => w.title)).toEqual(["Family", "Pet Care Tracker", "Vehicle Overview", "Home & Property"]);
    expect(savedBoards().dashboards).toHaveLength(1);
  });
});

describe("every part of a custom card can be changed", () => {
  it("build it yourself: choose what it reads, filter it, size the list, and add it", async () => {
    await open();
    expect(screen.queryByTestId("exec-customize-builder")).toBeNull();       // closed until asked for
    fireEvent.click(screen.getByTestId("exec-customize-builder-toggle"));
    fireEvent.change(screen.getByTestId("exec-customize-builder-title"), { target: { value: "Dining out" } });
    fireEvent.change(screen.getByTestId("widget-editor-source-preview"), { target: { value: "expenses" } });
    fireEvent.change(screen.getByTestId("widget-editor-match-preview"), { target: { value: "dining" } });
    fireEvent.change(screen.getByTestId("widget-editor-days-preview"), { target: { value: "90" } });
    fireEvent.change(screen.getByTestId("widget-editor-limit-preview"), { target: { value: "6" } });
    fireEvent.click(screen.getByTestId("widget-editor-icon-preview-wallet"));
    expect(screen.getByTestId("exec-customize-builder-description").textContent).toBe("What you spent matching “dining” in the last 90 days, with the total.");
    expect(writes).toEqual([]);
    fireEvent.click(screen.getByTestId("exec-customize-builder-add"));
    expect(screen.queryByTestId("exec-customize-builder")).toBeNull();       // closes once it is added
    expect(rowIds().slice(-1)).toEqual(["w:dining-out"]);
    fireEvent.click(screen.getByTestId("exec-customize-save"));
    await waitFor(() => expect(writes).toHaveLength(1));
    expect(saved().widgets).toEqual([{ id: "dining-out", title: "Dining out", icon: "wallet", source: "expenses", match: "dining", days: 90, limit: 6 }]);
  });

  it("a half-typed name does not swallow a change to what the card reads, and a name already taken is refused", async () => {
    stored = JSON.stringify({ quiet: true, hidden: [], order: [], sizes: {}, widgets: [{ id: "recent-journal", title: "Recent Journal", icon: "book", source: "journal", limit: 3 }] });
    await open();
    fireEvent.click(screen.getByTestId("exec-customize-builder-toggle"));
    fireEvent.change(screen.getByTestId("exec-customize-builder-title"), { target: { value: "R" } });
    fireEvent.change(screen.getByTestId("widget-editor-source-preview"), { target: { value: "notes" } });
    expect((screen.getByTestId("widget-editor-source-preview") as HTMLSelectElement).value).toBe("notes");
    expect((screen.getByTestId("exec-customize-builder-add") as HTMLButtonElement).disabled).toBe(true);   // too short
    fireEvent.change(screen.getByTestId("exec-customize-builder-title"), { target: { value: "Recent Journal" } });
    expect((screen.getByTestId("exec-customize-builder-add") as HTMLButtonElement).disabled).toBe(true);   // taken
    expect(screen.getByTestId("exec-customize-builder-add").textContent).toContain("already have a card with this name");
  });

  it("an existing card is edited in place from its details", async () => {
    stored = JSON.stringify({ quiet: false, hidden: [], order: [], sizes: {}, widgets: [{ id: "pets", title: "Pet Care Tracker", icon: "paw", source: "profiles", types: ["pet"], limit: 4 }] });
    await open();
    await waitFor(() => expect(rowIds()).toContain("w:pets"));
    fireEvent.click(screen.getByTestId("exec-customize-more-w:pets"));
    fireEvent.change(screen.getByTestId("widget-editor-title-pets"), { target: { value: "Rex & Luna" } });
    fireEvent.click(screen.getByTestId("widget-editor-type-pets-vehicle")); // also show vehicles
    fireEvent.change(screen.getByTestId("widget-editor-limit-pets"), { target: { value: "2" } });
    // A half-typed title is not saved as the title.
    fireEvent.change(screen.getByTestId("widget-editor-title-pets"), { target: { value: "R" } });
    fireEvent.click(screen.getByTestId("exec-customize-save"));
    await waitFor(() => expect(writes).toHaveLength(1));
    expect(saved().widgets).toEqual([{ id: "pets", title: "Rex & Luna", icon: "paw", source: "profiles", types: ["pet", "vehicle"], limit: 2 }]);
  });
});

// ── Build Your Own → "From your records": offered only for what the person has ──
describe("Build Your Own offers cards from the person's own records", () => {
  it("offers a card for a list that has records, with how much there is, and none for lists that are empty", async () => {
    await open();
    const box = await screen.findByTestId("exec-customize-suggest-journal");   // the mock holds two journal entries
    expect(box.textContent).toContain("Recent Journal");
    expect(box.textContent).toContain("2 entries");
    const offered = within(screen.getByTestId("exec-customize-from-records")).getAllByTestId(/^exec-customize-suggest-/).map((n) => n.getAttribute("data-testid"));
    expect(offered).toEqual(["exec-customize-suggest-journal"]);              // no bills, vehicles, notes… to show
  });

  it("an offer is one tap, and is then no longer offered", async () => {
    await open();
    fireEvent.click(await screen.findByTestId("exec-customize-suggest-journal"));
    expect(rowIds().slice(-1)).toEqual(["w:recent-journal"]);
    expect(screen.queryByTestId("exec-customize-suggest-journal")).toBeNull();
    expect(writes).toEqual([]);
    fireEvent.click(screen.getByTestId("exec-customize-save"));
    await waitFor(() => expect(writes).toHaveLength(1));
    expect(saved().widgets.map((w) => w.title)).toEqual(["Recent Journal"]);
  });

  it("a list that cannot be read is said so, with a retry — never 'you have none' (Rule 7)", async () => {
    const impl = (globalThis.fetch as any).getMockImplementation();
    (globalThis.fetch as any).mockImplementation(async (url: any, opts?: any) =>
      String(url).includes("/api/expenses")
        ? new Response(JSON.stringify({ error: "down" }), { status: 500, headers: { "Content-Type": "application/json" } })
        : impl(url, opts));
    await open();
    await screen.findByTestId("exec-customize-suggest-journal");               // what could be read is still offered
    const note = await screen.findByTestId("exec-customize-records-partial", {}, { timeout: 9000 }); // the query retries with a back-off first
    expect(note.textContent).toContain("couldn't be read");
    expect(within(note).getByText("Retry")).toBeTruthy();
    expect(screen.queryByTestId("exec-customize-records-none")).toBeNull();    // never "nothing to build from"
  }, 20000);
});
