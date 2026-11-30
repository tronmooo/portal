// @vitest-environment jsdom
//
// The Journal workspace's entries and AI Reflection (owner, 2026-11-30).
// Renders the real Journal workspace.
//  - + New and the New Entry tab open a blank entry AT ONCE; the entry that
//    was open is saved in the background and never overwritten, so a day
//    holds several entries.
//  - AI Reflection is OPTIONAL: nothing is generated on saving or opening;
//    only a tap asks. The tap saves the entry, then asks in the background,
//    and the one short paragraph is shown UNDER the entry in a section that
//    folds away.
//  - Revisited: the saved reflection is shown without asking the AI again; a
//    changed entry says so and Refresh REPLACES it.
//  - Remove takes two taps. A failed read is "Couldn't load", never "none".
import React from "react";
import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { entryFingerprint } from "../shared/journal-reflection";

type Call = { method: string; url: string; body: any };
const calls: Call[] = [];
let entries: any[] = [];
let saved: Record<string, any> = {};
let reflectionReadFails = false;
let reflectionUnavailable = false;
let nextId = 0;
let reflectGate: Promise<void> | null = null;

const TEXT = "Work was a lot again today. My manager moved the deadline up and I said yes even though I'm stretched. I snapped at Sam.";
const SUMMARY = "Saying yes to the deadline and snapping at Sam may be the same tiredness showing up in two places. Snapping at someone you love doesn't cancel out that you love them; telling Sam what the day held might matter more than the apology itself.";
const reflection = (entryId: string, text = TEXT, summary = SUMMARY) => ({
  entryId, fingerprint: entryFingerprint(text), createdAt: "2026-11-30T20:00:00Z", entriesRead: 2, safety: null,
  boundary: "A reflection companion, not a therapist.",
  reflection: { summary },
});

vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock("@/lib/cache-bus", () => ({ invalidateDomain: vi.fn(async () => {}) }));
vi.mock("@/lib/document-preview", () => ({ useDocumentBlobUrl: () => ({ url: null, blob: null, loading: false, error: false }) }));
vi.mock("@/pages/journal", () => {
  const Icon = () => null;
  const mk = (label: string) => ({ icon: Icon, label, color: "#888", bg: "bg-muted" });
  return { MOOD_CONFIG: { amazing: mk("Amazing"), great: mk("Great"), good: mk("Good"), okay: mk("Okay"), neutral: mk("Neutral"), bad: mk("Bad"), awful: mk("Awful"), terrible: mk("Terrible") } };
});
vi.mock("@/hooks/useProfileScope", () => ({ useProfileScope: () => ({ mode: "everyone", selectedIds: [], selectedNames: [], isFiltered: false }) }));
vi.mock("@/lib/profileFilter", () => ({ scopeLabel: (n: string[]) => n.join(", "), setFilterEveryone: () => {} }));
vi.mock("@/lib/hashNavigate", () => ({ hashNavigate: () => {} }));
vi.mock("@/lib/queryClient", () => ({
  BROWSER_TIMEZONE: "America/Los_Angeles",
  apiRequest: vi.fn(async (method: string, url: string, body?: any) => {
    calls.push({ method, url, body });
    let data: any = {};
    const m = /^\/api\/workspace\/journal\/entries\/([^/]+)\/reflection$/.exec(url);
    if (m) {
      const id = m[1];
      if (method === "GET") { if (reflectionUnavailable) throw new Error("503: AI Reflection isn't available yet."); if (reflectionReadFails) throw new Error("500: boom"); data = { reflection: saved[id] ?? null }; }
      else if (method === "POST") {
        if (reflectGate) await reflectGate;
        const entry = entries.find((e) => e.id === id);
        saved[id] = reflection(id, entry?.content ?? TEXT, saved[id] ? `Refreshed. ${SUMMARY}` : SUMMARY); data = { reflection: saved[id] };
      }
      else if (method === "DELETE") { delete saved[id]; data = { deleted: true }; }
    } else if (method === "GET" && url.startsWith("/api/journal")) data = entries;
    else if (method === "POST" && url === "/api/journal") { data = { id: `j-${++nextId}`, ...body }; entries = [...entries, { ...data, date: body.entryDate, createdAt: new Date().toISOString() }]; }
    else if (method === "PATCH" && url.startsWith("/api/journal/")) { const id = url.split("/").pop(); entries = entries.map((e) => (e.id === id ? { ...e, ...body } : e)); data = entries.find((e) => e.id === id) ?? {}; }
    return { ok: true, json: async () => data };
  }),
}));

import JournalWorkspacePage from "../client/src/pages/workspace-journal";

function mount() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, queryFn: async ({ queryKey }) => (queryKey[0] === "/api/profiles" ? [{ id: "p1", name: "Tron", type: "self" }] : []) } },
  });
  return render(<QueryClientProvider client={client}><JournalWorkspacePage /></QueryClientProvider>);
}
const write = (text: string) => fireEvent.change(screen.getByTestId("input-journal-free-text"), { target: { value: text } });
const posts = (re: RegExp) => calls.filter((c) => c.method === "POST" && re.test(c.url));

beforeEach(() => {
  window.localStorage.clear();
  calls.length = 0; entries = []; saved = {}; reflectionReadFails = false; reflectionUnavailable = false; nextId = 0; reflectGate = null;
});
afterEach(cleanup);

const autosave = () => new Promise((r) => setTimeout(r, 1900));
const journalPosts = () => calls.filter((c) => c.method === "POST" && c.url === "/api/journal");
const patchesOf = (id: string) => calls.filter((c) => c.method === "PATCH" && c.url === `/api/journal/${id}`);

describe("New entry", () => {
  it("+ New opens a blank entry at once, and the next entry is a new row — the first is never written over", async () => {
    mount();
    write("First entry of the day, about the morning walk.");
    await autosave();
    expect(journalPosts()).toHaveLength(1);
    fireEvent.click(screen.getByTestId("button-journal-done"));
    expect((screen.getByTestId("input-journal-free-text") as HTMLTextAreaElement).value).toBe("");
    write("Second entry, the same day, about the evening.");
    await autosave();
    expect(journalPosts()).toHaveLength(2);
    expect(journalPosts()[1].body.content).toMatch(/Second entry/);
    expect(patchesOf("j-1").some((c) => /Second entry/.test(c.body?.content ?? ""))).toBe(false);
    expect(entries.map((e) => e.date)).toEqual([entries[0].date, entries[0].date]);
  });

  it("the New Entry tab does the same once something is written", async () => {
    mount();
    write("Written on the New Entry tab first.");
    await autosave();
    fireEvent.click(screen.getByRole("tab", { name: /New Entry/ }));
    expect((screen.getByTestId("input-journal-free-text") as HTMLTextAreaElement).value).toBe("");
    write("And a second one after tapping New Entry.");
    await autosave();
    expect(journalPosts().map((c) => c.body.content)).toEqual(["Written on the New Entry tab first.", "And a second one after tapping New Entry."]);
  });

  it("New while the first save is still on its way: the words written so far land in THAT entry, the new page stays blank", async () => {
    mount();
    write("Typed quickly and left before the autosave.");
    fireEvent.click(screen.getByTestId("button-journal-done")); // no wait: the flush runs in the background
    expect((screen.getByTestId("input-journal-free-text") as HTMLTextAreaElement).value).toBe("");
    write("The next entry.");
    await autosave();
    const posted = journalPosts().map((c) => c.body.content);
    expect(posted).toEqual(["Typed quickly and left before the autosave.", "The next entry."]);
    expect(patchesOf("j-1").some((c) => /The next entry/.test(c.body?.content ?? ""))).toBe(false);
  });
});

describe("AI Reflection in a journal entry", () => {
  it("is optional: saving an entry makes no reflection, and a short entry's tap says what it needs", async () => {
    mount();
    expect(screen.queryByTestId("button-journal-reflection")).toBeNull();
    write(TEXT);
    await autosave();
    fireEvent.click(screen.getByTestId("button-journal-done")); // finished and saved
    await new Promise((r) => setTimeout(r, 50));
    expect(posts(/reflection$/)).toEqual([]);
    write("Short day.");
    const button = await screen.findByTestId("button-journal-reflection");
    expect((button as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(button);
    expect((await screen.findByTestId("journal-reflection-too-short")).textContent).toMatch(/more words/);
    expect(posts(/reflection$/)).toEqual([]);
  });

  it("a tap saves the entry, asks in the background, and shows one short paragraph under the entry that folds away", async () => {
    let open!: () => void;
    reflectGate = new Promise((r) => { open = r; });
    mount();
    write(TEXT);
    fireEvent.click(await screen.findByTestId("button-journal-reflection"));
    await screen.findByTestId("journal-reflection-loading");
    // Not blocked: the page can be written on while the AI reads.
    write(`${TEXT} More.`);
    open();
    await screen.findByTestId("reflection-summary");
    const createAt = calls.findIndex((c) => c.method === "POST" && c.url === "/api/journal");
    const reflectAt = calls.findIndex((c) => c.method === "POST" && c.url === "/api/workspace/journal/entries/j-1/reflection");
    expect(createAt).toBeGreaterThanOrEqual(0);
    expect(reflectAt).toBeGreaterThan(createAt);
    expect(screen.getByTestId("reflection-summary").textContent).toMatch(/doesn't cancel out/);
    expect(screen.getByText(/not a therapist/)).toBeTruthy();
    // Under the entry, after the writing.
    const page = screen.getByTestId("input-journal-free-text");
    expect(page.compareDocumentPosition(screen.getByTestId("journal-reflection-panel")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // The entry itself is never written with the reflection.
    expect(calls.filter((c) => c.method === "PATCH" && /doesn't cancel out/.test(JSON.stringify(c.body ?? {})))).toEqual([]);
    // Folds away and comes back.
    fireEvent.click(screen.getByTestId("button-journal-reflection-toggle"));
    expect(screen.queryByTestId("reflection-summary")).toBeNull();
    fireEvent.click(screen.getByTestId("button-journal-reflection"));
    await screen.findByTestId("reflection-summary");
    expect(posts(/reflection$/)).toHaveLength(1);
  });

  it("a reflection still being written while the person starts another entry lands on ITS entry", async () => {
    entries = [{ id: "e1", date: "2026-11-29", mood: "bad", title: "Deadline", content: TEXT, tags: [], linkedProfiles: [], createdAt: "2026-11-29T20:00:00Z" }];
    let open!: () => void;
    reflectGate = new Promise((r) => { open = r; });
    mount();
    fireEvent.click(await screen.findByTestId("journal-row-e1"));
    await waitFor(() => expect(calls.some((c) => c.method === "GET" && c.url.endsWith("/e1/reflection"))).toBe(true));
    fireEvent.click(await screen.findByTestId("button-journal-reflection"));
    await screen.findByTestId("journal-reflection-loading");
    fireEvent.click(screen.getByTestId("button-journal-done"));
    expect(screen.queryByTestId("journal-reflection-panel")).toBeNull();
    write("A different entry, written right after.");
    open();
    await waitFor(() => expect(saved.e1).toBeTruthy());
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByTestId("reflection-summary")).toBeNull();
    // Back to the first one: its reflection is there, not asked for again.
    fireEvent.click(screen.getByTestId("journal-row-e1"));
    await screen.findByTestId("reflection-summary");
    expect(posts(/reflection$/)).toHaveLength(1);
  });

  it("an entry revisited later shows its saved reflection under it without asking the AI; an edit offers Refresh, which replaces it", async () => {
    entries = [{ id: "e1", date: "2026-11-29", mood: "bad", title: "Deadline", content: TEXT, tags: [], linkedProfiles: [], createdAt: "2026-11-29T20:00:00Z", updatedAt: "2026-11-29T20:00:00Z" }];
    saved.e1 = reflection("e1");
    mount();
    fireEvent.click(await screen.findByTestId("journal-row-e1"));
    expect((await screen.findByTestId("reflection-summary")).textContent).toMatch(/doesn't cancel out/);
    expect(posts(/reflection$/)).toEqual([]);
    expect(screen.queryByTestId("journal-reflection-stale")).toBeNull();

    write(`${TEXT} Later we talked and it was okay.`);
    await screen.findByTestId("journal-reflection-stale");
    fireEvent.click(screen.getByTestId("button-journal-reflection-again"));
    await waitFor(() => expect(screen.getByTestId("reflection-summary").textContent).toMatch(/^Refreshed/));
    // One reflection per entry: Refresh asked once, for e1, after saving the edit.
    expect(posts(/reflection$/).map((c) => c.url)).toEqual(["/api/workspace/journal/entries/e1/reflection"]);
    expect(patchesOf("e1").length).toBeGreaterThan(0);
    await waitFor(() => expect(screen.queryByTestId("journal-reflection-stale")).toBeNull());

    // Remove takes two taps.
    fireEvent.click(screen.getByTestId("button-journal-reflection-delete"));
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);
    fireEvent.click(screen.getByTestId("button-journal-reflection-delete"));
    await waitFor(() => expect(calls.some((c) => c.method === "DELETE" && c.url.endsWith("/e1/reflection"))).toBe(true));
    await waitFor(() => expect(screen.queryByTestId("journal-reflection-panel")).toBeNull());
  });

  it("a failed read says it couldn't load, never that there is none", async () => {
    entries = [{ id: "e1", date: "2026-11-29", mood: "bad", title: "", content: TEXT, tags: [], linkedProfiles: [], createdAt: "2026-11-29T20:00:00Z" }];
    reflectionReadFails = true;
    mount();
    fireEvent.click(await screen.findByTestId("journal-row-e1"));
    await screen.findByTestId("journal-reflection-load-error");
    expect(posts(/reflection$/)).toEqual([]);
  });

  it("a store that is not there yet shows nothing under the entry, and a tap says why", async () => {
    entries = [{ id: "e1", date: "2026-11-29", mood: "bad", title: "", content: TEXT, tags: [], linkedProfiles: [], createdAt: "2026-11-29T20:00:00Z" }];
    reflectionUnavailable = true;
    mount();
    fireEvent.click(await screen.findByTestId("journal-row-e1"));
    await waitFor(() => expect(calls.some((c) => c.method === "GET" && c.url.endsWith("/e1/reflection"))).toBe(true));
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByTestId("journal-reflection-panel")).toBeNull();
    expect(calls.filter((c) => c.method === "GET" && c.url.endsWith("/e1/reflection"))).toHaveLength(1); // not retried
  });
});
