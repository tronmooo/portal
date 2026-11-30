// @vitest-environment jsdom
//
// AI Reflection inside a journal entry (owner request 2026-11-30). Renders the
// real Journal workspace.
//  - Optional: opening an entry asks the AI nothing and shows no reflection;
//    the button is the only way in, and needs something written first.
//  - A tap on an entry with no reflection SAVES the entry, then asks for one,
//    and opens the panel with every section, "What You Might Need to Hear"
//    included. The panel expands and closes at any time.
//  - Revisited: an entry with a saved reflection shows it on the tap without
//    asking the AI again; a changed entry says so and offers "Reflect again".
//  - Delete takes two taps. A failed read is "Couldn't load", never "none".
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

const TEXT = "Work was a lot again today. My manager moved the deadline up and I said yes even though I'm stretched. I snapped at Sam.";
const reflection = (entryId: string, text = TEXT) => ({
  entryId, fingerprint: entryFingerprint(text), createdAt: "2026-11-30T20:00:00Z", entriesRead: 2, safety: null,
  boundary: "A reflection companion, not a therapist.",
  reflection: {
    reading: "You took on more than you had room for, and it landed on Sam.",
    emotions: [{ name: "Guilt", note: "You keep coming back to Sam.", quote: "I snapped at Sam" }],
    perspectives: ["The yes at work and the snap at home may be one story."],
    patterns: [{ text: "Deadlines and short evenings come together.", days: ["2026-11-20"] }],
    suggestions: ["Tell Sam what the day was like."],
    needToHear: "Snapping at someone you love doesn't cancel out that you love them.",
  },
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
      else if (method === "POST") { saved[id] = reflection(id); data = { reflection: saved[id] }; }
      else if (method === "DELETE") { delete saved[id]; data = { deleted: true }; }
    } else if (method === "GET" && url.startsWith("/api/journal")) data = entries;
    else if (method === "POST" && url === "/api/journal") data = { id: "j-new", ...body };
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
  calls.length = 0; entries = []; saved = {}; reflectionReadFails = false; reflectionUnavailable = false;
});
afterEach(cleanup);

describe("AI Reflection in a journal entry", () => {
  it("is optional: nothing is generated or shown until the button is pressed, and it needs words first", async () => {
    mount();
    expect(screen.queryByTestId("button-journal-reflection")).toBeNull();
    write("Short day.");
    const button = await screen.findByTestId("button-journal-reflection");
    // Never a greyed-out button with a hidden reason: a tap says what it needs, and asks nothing.
    expect((button as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(button);
    expect((await screen.findByTestId("journal-reflection-too-short")).textContent).toMatch(/more words/);
    expect(posts(/reflection$/)).toEqual([]);
    fireEvent.click(screen.getByTestId("button-journal-reflection-close"));
    write(TEXT);
    await new Promise((r) => setTimeout(r, 1900)); // the autosave lands
    expect((screen.getByTestId("button-journal-reflection") as HTMLButtonElement).disabled).toBe(false);
    expect(posts(/reflection$/)).toEqual([]);
    expect(screen.queryByTestId("journal-reflection-panel")).toBeNull();
  });

  it("a tap saves the entry, asks for a reflection, and opens a panel that expands and closes", async () => {
    mount();
    write(TEXT);
    fireEvent.click(await screen.findByTestId("button-journal-reflection"));
    await screen.findByTestId("reflection-need-to-hear");
    // The entry was saved before the reflection was asked for, and the reflection is of THAT entry.
    const createAt = calls.findIndex((c) => c.method === "POST" && c.url === "/api/journal");
    const reflectAt = calls.findIndex((c) => c.method === "POST" && c.url === "/api/workspace/journal/entries/j-new/reflection");
    expect(createAt).toBeGreaterThanOrEqual(0);
    expect(reflectAt).toBeGreaterThan(createAt);
    for (const id of ["reflection-reading", "reflection-emotions", "reflection-perspectives", "reflection-patterns", "reflection-suggestions"]) expect(screen.getByTestId(id)).toBeTruthy();
    expect(screen.getByTestId("reflection-need-to-hear").textContent).toMatch(/What You Might Need to Hear/);
    expect(screen.getByTestId("reflection-need-to-hear").textContent).toMatch(/doesn't cancel out/);
    expect(screen.getByText(/not a therapist/)).toBeTruthy();
    // No reflection writes to the entry itself.
    expect(calls.filter((c) => c.method === "PATCH" && /reflection/i.test(JSON.stringify(c.body ?? {})))).toEqual([]);

    const panel = screen.getByTestId("journal-reflection-panel");
    expect(panel.getAttribute("data-expanded")).toBe("0");
    fireEvent.click(screen.getByTestId("button-journal-reflection-expand"));
    expect(screen.getByTestId("journal-reflection-panel").getAttribute("data-expanded")).toBe("1");
    fireEvent.click(screen.getByTestId("button-journal-reflection-close"));
    expect(screen.queryByTestId("journal-reflection-panel")).toBeNull();
    // Reopened from the button: the saved one, without asking again.
    fireEvent.click(screen.getByTestId("button-journal-reflection"));
    await screen.findByTestId("reflection-need-to-hear");
    expect(posts(/reflection$/)).toHaveLength(1);
  });

  it("an entry revisited later shows its saved reflection without asking the AI, and says when the entry changed", async () => {
    entries = [{ id: "e1", date: "2026-11-29", mood: "bad", title: "Deadline", content: TEXT, tags: [], linkedProfiles: [], createdAt: "2026-11-29T20:00:00Z", updatedAt: "2026-11-29T20:00:00Z" }];
    saved.e1 = reflection("e1");
    mount();
    fireEvent.click(await screen.findByTestId("journal-row-e1"));
    await waitFor(() => expect(screen.getByTestId("journal-reflection-saved-dot")).toBeTruthy());
    expect(screen.queryByTestId("journal-reflection-panel")).toBeNull(); // not displayed on its own
    fireEvent.click(screen.getByTestId("button-journal-reflection"));
    await screen.findByTestId("reflection-need-to-hear");
    expect(posts(/reflection$/)).toEqual([]);
    expect(screen.queryByTestId("journal-reflection-stale")).toBeNull();

    write(`${TEXT} Later we talked and it was okay.`);
    await screen.findByTestId("journal-reflection-stale");

    // Delete takes two taps.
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
    await waitFor(() => expect(calls.some((c) => c.method === "GET" && c.url.endsWith("/e1/reflection"))).toBe(true));
    await new Promise((r) => setTimeout(r, 50));
    fireEvent.click(screen.getByTestId("button-journal-reflection"));
    await screen.findByTestId("journal-reflection-load-error");
    expect(posts(/reflection$/)).toEqual([]);
  });

  it("a store that is not there yet says so plainly, not that the read failed", async () => {
    entries = [{ id: "e1", date: "2026-11-29", mood: "bad", title: "", content: TEXT, tags: [], linkedProfiles: [], createdAt: "2026-11-29T20:00:00Z" }];
    reflectionUnavailable = true;
    mount();
    fireEvent.click(await screen.findByTestId("journal-row-e1"));
    await waitFor(() => expect(calls.some((c) => c.method === "GET" && c.url.endsWith("/e1/reflection"))).toBe(true));
    await new Promise((r) => setTimeout(r, 50));
    fireEvent.click(screen.getByTestId("button-journal-reflection"));
    expect((await screen.findByTestId("journal-reflection-unavailable")).textContent).toMatch(/isn't switched on/);
    expect(screen.queryByTestId("journal-reflection-load-error")).toBeNull();
    expect(calls.filter((c) => c.method === "GET" && c.url.endsWith("/e1/reflection"))).toHaveLength(1); // not retried
  });
});
