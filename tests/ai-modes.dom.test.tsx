// @vitest-environment jsdom
//
// Custom AI Modes, rendered (owner request 2026-11-27). The real builder page
// and the real mode page, clicked.
//
// What is pinned:
//  - Describe → Generate is a PROPOSAL: nothing is saved until Save; the
//    journal is offered ("Suggested"), never switched on for the person.
//  - A mode opens as its own app with its own tabs plus Settings. Walking
//    through every tab writes nothing (Rule 3); an analysis runs on a TAP
//    (WA3); a suggested conversation goes to the Chat tab and is sent.
//  - Changing it by talking shows what would change; only Apply writes.
//  - Delete takes two taps (Rule 8). A failed list is an error with a retry,
//    never "no modes" (Rule 7).
import React from "react";
import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MODE_TEMPLATES, modeFromTemplate, type AiMode } from "../shared/ai-modes";

type Call = { method: string; url: string; body: any };
const calls: Call[] = [];
let modes: AiMode[] = [];
let listFails = false;
let answers: Record<string, any> = {};
let trackers: any[] = [];
let tasks: any[] = [];
let library: any[] = [];

vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));
const navigated: string[] = [];
vi.mock("@/lib/hashNavigate", () => ({ hashNavigate: (to: string) => { navigated.push(to); } }));
// The cards read the same lists every screen reads; here they load nothing.
vi.mock("@/components/wellness/WellnessCustomize", () => ({ WellnessWidgetCardBody: ({ widget, range }: any) => <p data-testid={`graph-body-${widget.id}`}>{widget.source?.kind}:{range}</p> }));
vi.mock("@/components/dashboard/ExecWidgetBody", () => ({ ExecWidgetBody: ({ widget }: any) => <p data-testid={`card-body-${widget.id}`}>{widget.source}</p> }));
vi.mock("@/lib/queryClient", () => ({
  BROWSER_TIMEZONE: "America/Los_Angeles",
  apiRequest: vi.fn(async (method: string, url: string, body?: any) => {
    calls.push({ method, url, body });
    let data: any = {};
    if (url === "/api/workspace/modes" && method === "GET") { if (listFails) throw new Error("500: boom"); data = { modes }; }
    else if (url in answers) data = typeof answers[url] === "function" ? answers[url](body) : answers[url];
    else if (url === "/api/workspace/modes" && method === "POST") { const m = { ...body.mode, id: "saved-mode" }; modes = [...modes, m]; data = { mode: m, modes }; }
    else if (method === "PATCH" && url.startsWith("/api/workspace/modes/")) {
      const id = url.split("/").pop();
      modes = modes.map((m) => (m.id === id ? { ...m, ...body.patch } : m));
      data = { mode: modes.find((m) => m.id === id), modes };
    } else if (method === "DELETE" && url.startsWith("/api/workspace/modes/")) { const id = url.split("/").pop(); modes = modes.filter((m) => m.id !== id); data = { modes }; }
    else if (url.startsWith("/api/workspace/memory/")) data = { memories: [], turns: [], lastTalked: null, remember: true, name: "Sam" };
    else if (url === "/api/trackers" && method === "GET") data = trackers;
    else if (url === "/api/trackers" && method === "POST") { const t = { id: `t${trackers.length + 1}`, ...body, entries: [], linkedProfiles: [] }; trackers = [...trackers, t]; data = t; }
    else if (/^\/api\/trackers\/[^/]+\/entries$/.test(url)) { const t = trackers.find((x) => x.id === url.split("/")[3]); t.entries = [...t.entries, { id: `e${t.entries.length}`, timestamp: new Date().toISOString(), values: body.values }]; data = {}; }
    else if (url === "/api/profiles/lite") data = [{ id: "self-1", name: "Sam", type: "self" }];
    else if (url === "/api/tasks" && method === "GET") data = tasks;
    else if (url === "/api/tasks" && method === "POST") { const t = { id: `task${tasks.length + 1}`, status: "todo", ...body }; tasks = [...tasks, t]; data = t; }
    else if (url.startsWith("/api/tasks/") && method === "DELETE") { tasks = tasks.filter((t) => t.id !== url.split("/").pop()); data = {}; }
    else if (/\/digest$/.test(url)) data = { runs: {} };
    else if (url.startsWith("/api/workspace/modes/library") && method === "GET") data = { items: library };
    return { ok: true, json: async () => data };
  }),
}));

import ModesWorkspacePage from "../client/src/pages/workspace-modes";
import ModeWorkspacePage from "../client/src/pages/workspace-mode";

function mount(page: React.ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, queryFn: async ({ queryKey }) => {
    const key = String(queryKey[0]);
    if (key.startsWith("/api/workspace/memory/")) return { memories: [], turns: [], lastTalked: null, remember: true, name: "Sam" };
    return [];
  } } } });
  return render(<QueryClientProvider client={client}>{page}</QueryClientProvider>);
}
const writes = () => calls.filter((c) => c.method !== "GET" && !["/api/workspace/modes/generate", "/api/workspace/modes/revise", "/api/workspace/modes/insights", "/api/workspace/modes/chat"].includes(c.url) && !c.url.endsWith("/install"));
const fitness = () => modeFromTemplate(MODE_TEMPLATES.find((t) => t.key === "fitness")!, [], new Date());

beforeEach(() => { calls.length = 0; navigated.length = 0; modes = []; listFails = false; answers = {}; trackers = []; tasks = []; library = []; window.location.hash = ""; try { localStorage.clear(); } catch { /* */ } });
afterEach(() => cleanup());

describe("the builder", () => {
  it("describe → a proposal to review; nothing is saved until Save; the journal is only suggested", async () => {
    const reflection = modeFromTemplate(MODE_TEMPLATES.find((t) => t.key === "reflection")!, [], new Date());
    answers["/api/workspace/modes/generate"] = { mode: reflection, suggestJournal: true, by: "ai" };
    mount(<ModesWorkspacePage />);
    fireEvent.click(await screen.findByTestId("workspace-tab-create"));
    fireEvent.click(screen.getAllByTestId("mode-idea")[0]);
    await screen.findByTestId("mode-review");
    expect(calls.find((c) => c.url === "/api/workspace/modes/generate")!.body).toEqual({ description: "An AI that helps me understand myself emotionally" });
    expect(writes()).toEqual([]);
    expect(screen.getByTestId("mode-journal-suggested")).toBeTruthy();
    expect(screen.getByTestId("mode-access-journal").getAttribute("aria-checked")).toBe("false");
    // Every part is editable before saving.
    fireEvent.change(screen.getByTestId("mode-name"), { target: { value: "My Mirror" } });
    fireEvent.click(screen.getByTestId("mode-access-journal"));
    fireEvent.click(screen.getByTestId("mode-review-save"));
    await waitFor(() => expect(navigated).toEqual(["/workspace/mode/saved-mode"]));
    const saved = writes();
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({ method: "POST", url: "/api/workspace/modes" });
    expect(saved[0].body.mode).toMatchObject({ name: "My Mirror" });
    expect(saved[0].body.mode.access).toContain("journal");
  });

  it("a list that failed to load is an error with a retry, never 'no modes'", async () => {
    listFails = true;
    mount(<ModesWorkspacePage />);
    expect((await screen.findByTestId("modes-error")).textContent).toContain("Couldn't load");
    expect(screen.queryByTestId("modes-empty")).toBeNull();
  });

  it("pin and delete: pin is one write; delete takes two taps", async () => {
    modes = [fitness()];
    mount(<ModesWorkspacePage />);
    fireEvent.click(await screen.findByTestId("mode-pin-fitness-coach"));
    await waitFor(() => expect(writes()).toEqual([{ method: "PATCH", url: "/api/workspace/modes/fitness-coach", body: { patch: { pinned: true } } }]));
    fireEvent.click(screen.getByTestId("mode-delete-fitness-coach"));
    expect(writes()).toHaveLength(1);
    expect(screen.getByTestId("mode-delete-fitness-coach").textContent).toMatch(/Tap again/);
    fireEvent.click(screen.getByTestId("mode-delete-fitness-coach"));
    await waitFor(() => expect(writes().map((c) => c.method)).toEqual(["PATCH", "DELETE"]));
  });
});

describe("a mode is its own app", () => {
  it("its own tabs plus Settings; walking through them writes nothing; analysis runs on a tap", async () => {
    modes = [fitness()];
    answers["/api/workspace/modes/insights"] = { items: [{ title: "Consistent", detail: "Four runs a week.", sources: ["health"] }], read: ["health"] };
    mount(<ModeWorkspacePage params={{ id: "fitness-coach" }} />);
    await screen.findByTestId("workspace-tab-progress");
    const tabs = screen.getAllByRole("tab").map((t) => t.textContent?.trim());
    // Chat leads the strip and is what opens (owner, 2026-11-29: chat first).
    expect(tabs).toEqual(["Chat", "Progress", "Workouts", "Recovery", "Plans", "Memory", "Settings"]);
    expect(screen.getByTestId("workspace-tab-chat").getAttribute("aria-selected")).toBe("true");
    for (const id of ["workouts", "recovery", "plans", "chat", "__settings", "progress"]) fireEvent.click(screen.getByTestId(`workspace-tab-${id}`));
    await screen.findByTestId("mode-insights-progress");
    // Owner, 2026-11-29 (later than this test): an analysis tab is a page of
    // findings, not a question with an Analyze button — it fills itself when
    // opened (the server answers from its kept run; that is the only request).
    expect((await screen.findByTestId("mode-insights-items-progress")).textContent).toContain("Four runs a week.");
    const asked = calls.filter((c) => c.method !== "GET");
    expect(asked.every((c) => c.url === "/api/workspace/modes/insights" && c.body.force === undefined)).toBe(true);
    // One request per analysis tab that was opened — never two for the same tab.
    const analysisTabs = modes[0].tabs.filter((t) => t.kind === "insights").map((t) => t.id).sort();
    expect(asked.map((c) => c.body.tabId).sort()).toEqual(analysisTabs);
    expect(analysisTabs).toContain("progress");
    expect(writes()).toEqual([]);
  });

  it("its analysis pages are asked for as the mode opens, once each, so a page is there when its tab is tapped", async () => {
    // Owner, 2026-11-29: "Reading your records…" — on production a page took
    // 13–19 s, and only started when its tab was tapped.
    const coach = modeFromTemplate(MODE_TEMPLATES.find((t) => t.key === "life-coach")!, [], new Date());
    modes = [coach];
    answers["/api/workspace/modes/insights"] = { at: new Date().toISOString(), items: [{ kind: "win", title: "Ready", detail: "Already here.", sources: ["tasks"] }], read: ["tasks"] };
    mount(<ModeWorkspacePage params={{ id: "life-coach" }} />);
    await screen.findByTestId("workspace-tab-patterns");
    const pages = coach.tabs.filter((t) => t.kind === "insights").map((t) => t.id).sort();
    const asked = () => calls.filter((c) => c.url === "/api/workspace/modes/insights");
    // No tab has been tapped: the conversation is what shows.
    await waitFor(() => expect(asked().map((c) => c.body.tabId).sort()).toEqual(pages));
    expect(asked().every((c) => c.body.force === undefined)).toBe(true);
    fireEvent.click(screen.getByTestId("workspace-tab-patterns"));
    expect((await screen.findByTestId("mode-insights-items-patterns")).textContent).toContain("Already here.");
    // Opening the tab used the answer already asked for.
    expect(asked().map((c) => c.body.tabId).sort()).toEqual(pages);
    expect(writes()).toEqual([]);
  });

  it("a kept answer over a day old is shown at once and renewed behind it, once", async () => {
    const coach = modeFromTemplate(MODE_TEMPLATES.find((t) => t.key === "life-coach")!, [], new Date());
    modes = [coach];
    const old = new Date(Date.now() - 3 * 86_400_000).toISOString();
    answers["/api/workspace/modes/insights"] = (body: any) => (body.force
      ? { at: new Date().toISOString(), items: [{ kind: "win", title: "Today's finding", detail: "Fresh.", sources: ["tasks"] }], read: ["tasks"] }
      : { at: old, stale: true, items: [{ kind: "win", title: "Kept finding", detail: "From before.", sources: ["tasks"] }], read: ["tasks"] });
    mount(<ModeWorkspacePage params={{ id: "life-coach" }} />);
    fireEvent.click(await screen.findByTestId("workspace-tab-patterns"));
    const page = await screen.findByTestId("mode-insights-patterns");
    await waitFor(() => expect(page.textContent).toContain("Today's finding"));
    expect(page.textContent).not.toContain("Kept finding");
    const forPage = calls.filter((c) => c.url === "/api/workspace/modes/insights" && c.body.tabId === "patterns").map((c) => c.body.force);
    expect(forPage).toEqual([undefined, true]);
  });

  it("a finding can be taken into the conversation: Chat opens and it is sent", async () => {
    // (Was: "a suggested conversation on the Overview goes to Chat". The owner
    // removed stored prompts from the Overview on 2026-11-29: "a collection of
    // predefined prompts with an Analyze button … is not a fully developed AI mode".)
    const coach = modeFromTemplate(MODE_TEMPLATES.find((t) => t.key === "life-coach")!, [], new Date());
    modes = [coach];
    answers["/api/workspace/modes/insights"] = { at: new Date().toISOString(), items: [{ kind: "watch", title: "Late nights", detail: "Three nights under six hours.", sources: ["health"] }], read: ["health"] };
    answers["/api/workspace/modes/chat"] = { answer: "Let's look at it together.", note: "Read: Tasks.", remembered: [] };
    mount(<ModeWorkspacePage params={{ id: "life-coach" }} />);
    fireEvent.click(await screen.findByTestId("workspace-tab-overview"));
    await screen.findByTestId("mode-about");
    expect(screen.queryByTestId("mode-prompt")).toBeNull();
    fireEvent.click(screen.getByTestId("workspace-tab-patterns"));
    fireEvent.click(await screen.findByTestId("mode-insight-discuss"));
    expect(await screen.findByText("Let's look at it together.")).toBeTruthy();
    expect(screen.getByTestId("workspace-tab-chat").getAttribute("aria-selected")).toBe("true");
    const chat = calls.find((c) => c.url === "/api/workspace/modes/chat")!;
    expect(chat.body).toEqual({ modeId: "life-coach", messages: [{ role: "user", content: "Let's talk about this: Late nights. Three nights under six hours." }] });
    // What it may read is not something the screen sends.
    expect(chat.body.access).toBeUndefined();
  });

  it("changing it by talking shows the change; only Apply writes", async () => {
    const m = fitness();
    modes = [m];
    const revised = { ...m, tabs: [...m.tabs.slice(0, 4), { id: "sleep", title: "Sleep", kind: "insights", focus: "Compare my sleep against my workout performance" }, m.tabs[4]] };
    answers["/api/workspace/modes/revise"] = { mode: revised, by: "ai" };
    mount(<ModeWorkspacePage params={{ id: "fitness-coach" }} />);
    fireEvent.click(await screen.findByTestId("workspace-tab-__settings"));
    fireEvent.change(screen.getByTestId("mode-revise-input"), { target: { value: "Add a sleep analysis tab and compare my sleep against my workout performance" } });
    fireEvent.click(screen.getByTestId("mode-revise-run"));
    expect((await screen.findByTestId("mode-revise-proposal")).textContent).toContain("New tab: Sleep");
    expect(writes()).toEqual([]);
    fireEvent.click(screen.getByTestId("mode-revise-apply"));
    await waitFor(() => expect(writes()).toHaveLength(1));
    expect(writes()[0]).toMatchObject({ method: "PATCH", url: "/api/workspace/modes/fitness-coach" });
    expect(writes()[0].body.patch.tabs.map((t: any) => t.title)).toContain("Sleep");
    await waitFor(() => expect(screen.getAllByRole("tab").map((t) => t.textContent?.trim())).toContain("Sleep"));
  });

  it("a mode that no longer exists says so", async () => {
    modes = [];
    mount(<ModeWorkspacePage params={{ id: "gone" }} />);
    expect((await screen.findByTestId("mode-missing")).textContent).toContain("no longer exists");
  });
});

describe("graphs, a log form, reminders (second round)", () => {
  it("a Log tab creates its tracker on a tap, then saves an entry to it", async () => {
    const learning = modeFromTemplate(MODE_TEMPLATES.find((t) => t.key === "learning")!, [], new Date());
    modes = [learning];
    mount(<ModeWorkspacePage params={{ id: "learning-assistant" }} />);
    fireEvent.click(await screen.findByTestId("workspace-tab-practice"));
    fireEvent.click(await screen.findByTestId("mode-log-create"));
    await waitFor(() => expect(writes()).toHaveLength(1));
    expect(writes()[0]).toMatchObject({ method: "POST", url: "/api/trackers" });
    expect(writes()[0].body).toMatchObject({ name: "Study sessions", fields: [{ name: "minutes", type: "number", unit: "min", isPrimary: true }, { name: "subject", type: "text" }] });
    fireEvent.change(await screen.findByTestId("mode-log-field-minutes"), { target: { value: "45" } });
    fireEvent.change(screen.getByTestId("mode-log-field-subject"), { target: { value: "Spanish" } });
    fireEvent.click(screen.getByTestId("mode-log-save"));
    await waitFor(() => expect(writes()).toHaveLength(2));
    expect(writes()[1]).toEqual({ method: "POST", url: "/api/trackers/t1/entries", body: { values: { minutes: 45, subject: "Spanish" } } });
  });

  it("opening a Log tab writes nothing; a tracker already there is used, never created twice", async () => {
    const learning = modeFromTemplate(MODE_TEMPLATES.find((t) => t.key === "learning")!, [], new Date());
    modes = [learning];
    trackers = [{ id: "t9", name: "Study sessions", fields: [], entries: [], linkedProfiles: [] }];
    mount(<ModeWorkspacePage params={{ id: "learning-assistant" }} />);
    fireEvent.click(await screen.findByTestId("workspace-tab-practice"));
    await screen.findByTestId("mode-log-form");
    expect(screen.queryByTestId("mode-log-create")).toBeNull();
    expect(writes()).toEqual([]);
  });

  it("a charts tab draws each graph over the picked range", async () => {
    modes = [fitness()];
    mount(<ModeWorkspacePage params={{ id: "fitness-coach" }} />);
    fireEvent.click(await screen.findByTestId("workspace-tab-workouts"));
    const graphs = await screen.findAllByTestId(/^graph-body-/);
    expect(graphs.map((g) => g.textContent)).toEqual(["workouts:30d", "metric:30d", "metric:30d"]);
    fireEvent.click(screen.getByRole("button", { name: "90 days" }));
    expect(screen.getAllByTestId(/^graph-body-/)[0].textContent).toBe("workouts:90d");
    expect(writes()).toEqual([]);
  });

  it("a reminder turned on is a recurring task; off takes two taps and deletes that task", async () => {
    const coach = modeFromTemplate(MODE_TEMPLATES.find((t) => t.key === "life-coach")!, [], new Date());
    modes = [coach];
    mount(<ModeWorkspacePage params={{ id: "life-coach" }} />);
    const r = coach.reminders[0];
    fireEvent.click(await screen.findByTestId("workspace-tab-overview"));
    fireEvent.click(await screen.findByTestId(`mode-reminder-on-${r.id}`));
    await waitFor(() => expect(writes()).toHaveLength(1));
    expect(writes()[0].body).toMatchObject({ title: r.title, tags: ["recur:weekly", `ai-mode:life-coach:${r.id}`] });
    fireEvent.click(await screen.findByTestId(`mode-reminder-off-${r.id}`));
    expect(writes()).toHaveLength(1);
    fireEvent.click(screen.getByTestId(`mode-reminder-off-${r.id}`));
    await waitFor(() => expect(writes().map((c) => c.method)).toEqual(["POST", "DELETE"]));
  });

  it("tabs and modes carry a drag handle that keeps its own drag (T1)", async () => {
    modes = [fitness()];
    mount(<ModesWorkspacePage />);
    const handle = await screen.findByTestId("mode-drag-fitness-coach");
    expect(handle.closest("[data-swipe-ignore]")).not.toBeNull();
    expect((handle as HTMLElement).style.touchAction).toBe("none");
  });
});

describe("the library", () => {
  it("installing a published mode opens it for review; nothing is saved until Save", async () => {
    const pub = { ...fitness(), id: "x", name: "Marathon Coach" };
    library = [{ id: "11111111-1111-4111-8111-111111111111", name: "Marathon Coach", tagline: "", icon: "dumbbell", color: "orange", tabs: ["Progress", "Chat"], installs: 3, publishedAt: "2026-11-27", mine: false }];
    answers["/api/workspace/modes/library/11111111-1111-4111-8111-111111111111/install"] = { mode: pub };
    mount(<ModesWorkspacePage />);
    fireEvent.click(await screen.findByTestId("workspace-tab-library"));
    fireEvent.click(await screen.findByTestId("library-install-11111111-1111-4111-8111-111111111111"));
    await screen.findByTestId("mode-review");
    expect((screen.getByTestId("mode-name") as HTMLInputElement).value).toBe("Marathon Coach");
    expect(writes()).toEqual([]);
  });

  it("reporting takes two taps", async () => {
    library = [{ id: "11111111-1111-4111-8111-111111111111", name: "Odd", tagline: "", icon: "sparkles", color: "violet", tabs: ["Chat"], installs: 0, publishedAt: "2026-11-27", mine: false }];
    mount(<ModesWorkspacePage />);
    fireEvent.click(await screen.findByTestId("workspace-tab-library"));
    const btn = await screen.findByTestId("library-report-11111111-1111-4111-8111-111111111111");
    fireEvent.click(btn);
    expect(writes()).toEqual([]);
    fireEvent.click(btn);
    await waitFor(() => expect(writes()).toEqual([{ method: "POST", url: "/api/workspace/modes/library/11111111-1111-4111-8111-111111111111/report", body: undefined }]));
  });
});

describe("connected to the rest of the app", () => {
  it("a mode's reply can hand the question to Portol's main chat, which does the saving", async () => {
    const coach = modeFromTemplate(MODE_TEMPLATES.find((t) => t.key === "life-coach")!, [], new Date());
    modes = [coach];
    answers["/api/workspace/modes/chat"] = { answer: "Sounds good — tap below to add it.", note: "", remembered: [] };
    mount(<ModeWorkspacePage params={{ id: "life-coach" }} />);
    fireEvent.click(await screen.findByTestId("workspace-tab-chat"));
    fireEvent.change(await screen.findByTestId("mode-chat-input"), { target: { value: "Add a task to call the dentist tomorrow" } });
    fireEvent.click(screen.getByTestId("mode-chat-send"));
    fireEvent.click(await screen.findByTestId("mode-chat-handoff"));
    expect(sessionStorage.getItem("portol_chat_prefill")).toBe("Add a task to call the dentist tomorrow");
    expect(navigated).toEqual(["/chat"]);
    expect(writes()).toEqual([]); // the mode itself wrote nothing
  });

  it("words handed over from the main chat are built into a proposal at once — still nothing saved", async () => {
    const reflection = modeFromTemplate(MODE_TEMPLATES.find((t) => t.key === "reflection")!, [], new Date());
    answers["/api/workspace/modes/generate"] = { mode: reflection, suggestJournal: true, by: "ai" };
    window.location.hash = `#/workspace/modes?new=1&describe=${encodeURIComponent("An AI that helps me with my moods")}`;
    mount(<ModesWorkspacePage />);
    await screen.findByTestId("mode-review");
    expect(calls.find((c) => c.url === "/api/workspace/modes/generate")!.body).toEqual({ description: "An AI that helps me with my moods" });
    expect(writes()).toEqual([]);
  });
});

describe("a mode wears its look (owner, 2026-11-29)", () => {
  it("the header is the mode's scene with its name; a mode stored without a look still opens", async () => {
    const m = fitness();
    const { theme: _t, ...old } = m;
    modes = [m, { ...(old as any), id: "old-one", name: "Old One" }];
    const first = mount(<ModeWorkspacePage params={{ id: m.id }} />);
    expect((await screen.findByTestId("mode-hero-name")).textContent).toBe("Fitness Coach");
    const header = screen.getByTestId("workspace-header");
    expect(header.getAttribute("data-scene")).toBe("peaks");
    expect(header.querySelector('[data-testid="mode-scene"]')).toBeTruthy();
    expect(screen.getByTestId("button-workspace-close")).toBeTruthy();
    expect(writes()).toEqual([]);
    first.unmount();
    mount(<ModeWorkspacePage params={{ id: "old-one" }} />);
    expect((await screen.findByTestId("mode-hero-name")).textContent).toBe("Old One");
    expect(screen.getByTestId("workspace-header").getAttribute("data-scene")).toBe("aurora");
  });

  it("picking a background in Settings shows at once and is written only by Save", async () => {
    const m = fitness();
    modes = [m];
    mount(<ModeWorkspacePage params={{ id: m.id }} />);
    fireEvent.click(await screen.findByTestId("workspace-tab-__settings"));
    fireEvent.click(await screen.findByTestId("mode-scene-ember"));
    expect(screen.getByTestId("workspace-header").getAttribute("data-scene")).toBe("ember");
    expect(writes()).toEqual([]);
    fireEvent.click(screen.getByTestId("mode-settings-save"));
    await waitFor(() => expect(writes().length).toBe(1));
    expect(writes()[0].method).toBe("PATCH");
    expect(writes()[0].body.patch.theme.scene).toBe("ember");
  });

  it("the strip hops to a pinned mode, to the list and to a new one — never with a write", async () => {
    const m = fitness();
    modes = [m, { ...m, id: "pinned-one", name: "Money", pinned: true }, { ...m, id: "not-pinned", name: "Hidden" }];
    mount(<ModeWorkspacePage params={{ id: m.id }} />);
    expect((await screen.findByTestId(`mode-strip-${m.id}`)).getAttribute("aria-current")).toBe("true");
    expect(screen.queryByTestId("mode-strip-not-pinned")).toBeNull();
    fireEvent.click(screen.getByTestId("mode-strip-pinned-one"));
    await waitFor(() => expect(navigated).toContain("/workspace/mode/pinned-one"));
    fireEvent.click(screen.getByTestId("mode-strip-all"));
    await waitFor(() => expect(navigated).toContain("/workspace/modes"));
    fireEvent.click(screen.getByTestId("mode-strip-new"));
    await waitFor(() => expect(navigated).toContain("/workspace/modes?new=1"));
    expect(writes()).toEqual([]);
  });
});

describe("chat first, and changed by talking (owner, 2026-11-29)", () => {
  const coach = () => modeFromTemplate(MODE_TEMPLATES.find((t) => t.key === "life-coach")!, [], new Date());

  it("a mode opens on its conversation: its own greeting as its first message, and no shortcut buttons", async () => {
    const m = coach();
    modes = [m];
    mount(<ModeWorkspacePage params={{ id: m.id }} />);
    const opening = await screen.findByTestId("mode-chat-opening");
    expect(opening.textContent).toContain(m.greeting);
    expect(m.greeting.length).toBeGreaterThan(20);
    expect(screen.queryAllByTestId("mode-chat-suggestion")).toEqual([]);
    expect(screen.queryByTestId("mode-prompt")).toBeNull();
    expect(screen.getByTestId("mode-chat-input")).toBeTruthy();
    expect(writes()).toEqual([]);
  });

  it("'Be more direct with me' comes back as a change to review; only Apply writes it to the mode", async () => {
    const m = coach();
    modes = [m];
    const changed = { ...m, personality: "Be more direct; Warm" };
    answers["/api/workspace/modes/chat"] = { answer: "Understood. Tap Apply and I'll stay this direct.", note: "", remembered: [], proposal: { mode: changed, changes: ["ignored: the screen works the differences out itself"] } };
    mount(<ModeWorkspacePage params={{ id: m.id }} />);
    fireEvent.change(await screen.findByTestId("mode-chat-input"), { target: { value: "Be more direct with me" } });
    fireEvent.click(screen.getByTestId("mode-chat-send"));
    const card = await screen.findByTestId("mode-chat-change");
    expect(card.textContent).toContain("Personality: Be more direct; Warm");
    expect(writes()).toEqual([]);
    fireEvent.click(screen.getByTestId("mode-chat-change-apply"));
    await waitFor(() => expect(writes().length).toBe(1));
    expect(writes()[0].method).toBe("PATCH");
    expect(writes()[0].url).toBe(`/api/workspace/modes/${m.id}`);
    expect(writes()[0].body.patch.personality).toBe("Be more direct; Warm");
    // The pin and the id are not something a change made by talking may touch.
    expect("pinned" in writes()[0].body.patch).toBe(false);
    expect("id" in writes()[0].body.patch).toBe(false);
    await waitFor(() => expect(screen.getByTestId("mode-chat-change").textContent).toContain("Saved to this mode"));
  });

  it("'Not now' writes nothing, and a reply with no proposal shows no card", async () => {
    const m = coach();
    modes = [m];
    answers["/api/workspace/modes/chat"] = (body: any) => body.messages.length === 1
      ? { answer: "Sure.", note: "", remembered: [], proposal: { mode: { ...m, personality: "Blunt" }, changes: [] } }
      : { answer: "Tell me about your day.", note: "", remembered: [] };
    mount(<ModeWorkspacePage params={{ id: m.id }} />);
    fireEvent.change(await screen.findByTestId("mode-chat-input"), { target: { value: "Be more blunt" } });
    fireEvent.click(screen.getByTestId("mode-chat-send"));
    fireEvent.click(await screen.findByTestId("mode-chat-change-discard"));
    expect(await screen.findByTestId("mode-chat-change-discarded")).toBeTruthy();
    fireEvent.change(screen.getByTestId("mode-chat-input"), { target: { value: "I had a rough morning" } });
    fireEvent.click(screen.getByTestId("mode-chat-send"));
    expect(await screen.findByText("Tell me about your day.")).toBeTruthy();
    expect(screen.queryByTestId("mode-chat-change")).toBeNull();
    expect(writes()).toEqual([]);
  });
});

describe("the workspace around the conversation (owner, 2026-11-29)", () => {
  const coach = () => modeFromTemplate(MODE_TEMPLATES.find((t) => t.key === "life-coach")!, [], new Date());

  it("Memory is a tab: what the mode has learned is listed there, and opening it writes nothing", async () => {
    const m = coach();
    modes = [m];
    answers[`/api/workspace/memory/mode-${m.id}`] = { memories: [{ id: "m1", text: "Works nights at the hospital", by: "ai", at: new Date().toISOString() }], turns: [{ role: "user", content: "hi" }, { role: "assistant", content: "hello" }], lastTalked: null, remember: true, name: "Sam" };
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, queryFn: async ({ queryKey }) => {
      const key = String(queryKey[0]);
      if (key in answers) return answers[key];
      return [];
    } } } });
    render(<QueryClientProvider client={client}><ModeWorkspacePage params={{ id: m.id }} /></QueryClientProvider>);
    const tabs = (await screen.findAllByRole("tab")).map((t) => t.textContent?.trim());
    expect(tabs.slice(-2)).toEqual(["Memory", "Settings"]);
    expect(tabs[0]).toBe("Chat");
    fireEvent.click(screen.getByTestId("workspace-tab-__memory"));
    const page = await screen.findByTestId("mode-memory");
    await waitFor(() => expect(page.textContent).toContain("Works nights at the hospital"));
    expect(page.textContent).toContain("2 messages");
    expect(screen.queryByTestId("mode-memory-off")).toBeNull();
    expect(writes()).toEqual([]);
  });

  it("a memory that could not be loaded is an error with a retry, never 'nothing remembered'", async () => {
    const m = coach();
    modes = [m];
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, queryFn: async ({ queryKey }) => {
      if (String(queryKey[0]).startsWith("/api/workspace/memory/")) throw new Error("500: boom");
      return [];
    } } } });
    render(<QueryClientProvider client={client}><ModeWorkspacePage params={{ id: m.id }} /></QueryClientProvider>);
    fireEvent.click(await screen.findByTestId("workspace-tab-__memory"));
    expect(await screen.findByTestId("mode-memory-error")).toBeTruthy();
    expect(screen.queryByTestId("memory-empty")).toBeNull();
  });

  it("with remembering off, the Memory tab says so and points at Settings", async () => {
    const m = { ...coach(), remember: false };
    modes = [m];
    mount(<ModeWorkspacePage params={{ id: m.id }} />);
    fireEvent.click(await screen.findByTestId("workspace-tab-__memory"));
    expect((await screen.findByTestId("mode-memory-off")).textContent).toContain("Remembering is off");
  });

  it("an analysis tab fills itself: findings grouped by kind, dated, with Refresh — never a blank page with an Analyze button", async () => {
    const m = coach();
    modes = [m];
    const at = new Date().toISOString();
    answers["/api/workspace/modes/insights"] = (body: any) => ({ at, items: [
      { kind: "next", title: body.force ? "Refreshed step" : "Book the dentist", detail: "It has been on the list for two weeks.", sources: ["tasks"] },
      { kind: "pattern", title: "Mornings work", detail: "Most finished tasks are before noon.", sources: ["tasks"] },
    ], read: ["tasks"] });
    mount(<ModeWorkspacePage params={{ id: m.id }} />);
    fireEvent.click(await screen.findByTestId("workspace-tab-patterns"));
    const page = await screen.findByTestId("mode-insights-patterns");
    await waitFor(() => expect(page.textContent).toContain("Most finished tasks are before noon."));
    // Patterns lead, next steps close, whatever order the model answered in.
    expect(page.textContent!.indexOf("Patterns")).toBeLessThan(page.textContent!.indexOf("Next steps"));
    expect(screen.getByTestId("mode-insights-group-patterns-pattern")).toBeTruthy();
    expect(screen.getByTestId("mode-insights-group-patterns-next")).toBeTruthy();
    expect(screen.getByTestId("mode-insights-when-patterns").textContent).toContain("Updated");
    expect(page.textContent).not.toContain("Analyze");
    // One request to fill it; looking away and back asks nothing more.
    fireEvent.click(screen.getByTestId("workspace-tab-chat"));
    fireEvent.click(screen.getByTestId("workspace-tab-patterns"));
    expect(calls.filter((c) => c.url === "/api/workspace/modes/insights" && c.body.tabId === "patterns")).toHaveLength(1);
    // Refresh asks now, and says so to the server.
    fireEvent.click(screen.getByTestId("mode-insights-run-patterns"));
    await waitFor(() => expect(page.textContent).toContain("Refreshed step"));
    expect(calls.filter((c) => c.url === "/api/workspace/modes/insights" && c.body.tabId === "patterns").map((c) => c.body.force)).toEqual([undefined, true]);
    expect(writes()).toEqual([]);
  });

  it("an analysis that cannot be worked out is an error with a retry, never an empty page", async () => {
    const m = coach();
    modes = [m];
    answers["/api/workspace/modes/insights"] = { error: "nope" };
    mount(<ModeWorkspacePage params={{ id: m.id }} />);
    fireEvent.click(await screen.findByTestId("workspace-tab-patterns"));
    expect((await screen.findByTestId("mode-insights-error-patterns")).textContent).toContain("Try again");
    expect(screen.queryByTestId("mode-insights-empty-patterns")).toBeNull();
  });
});
