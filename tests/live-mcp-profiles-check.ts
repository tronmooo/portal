// Live check of a PROFILE-LIMITED MCP connection (deployed app or the isolated
// stack, smoke account):
//   npx tsx tests/live-mcp-profiles-check.ts
//
// Two people are added to the account, each with a task, an expense, an event
// and a tracker carrying a marker word. A key limited to the FIRST person must:
//   - be offered only tools whose rows say whose they are;
//   - never return the second person's marker or name from any read;
//   - be unable to change or delete the second person's records;
//   - file what it adds under the first person.
// The records are removed afterwards.
import { runWorkflowCheck, detail } from "./helpers/live-workflow";
import { MCP_URL, callTool, everything, mcp, toolText } from "./helpers/mcp-live";

runWorkflowCheck("live-mcp-profiles-check", async ({ tag, check, call, cleanup, section }) => {
  const A = `Ada ${tag}`, B = `Bram ${tag}`;
  const markA = `alphamark${tag.toLowerCase()}`, markB = `bravomark${tag.toLowerCase()}`;
  const today = new Date().toISOString().slice(0, 10);
  const must = (r: { status: number; data: any }, what: string) => { if (r.status >= 300) throw new Error(`${what}: ${detail(r)}`); return r.data; };
  const listOf = async (path: string) => { const r = await call("GET", path); if (!Array.isArray(r.data)) throw new Error(`${path}: ${detail(r)}`); return r.data as any[]; };

  section("two people with records of their own");
  const made: Array<[string, string]> = [];
  cleanup(async () => { for (const [path, id] of made.reverse()) await call("DELETE", `${path}/${id}`); });
  cleanup(async () => {
    for (const t of (await listOf("/tasks")).filter((x) => String(x.title).includes(tag))) await call("DELETE", `/tasks/${t.id}`);
    for (const t of (await listOf("/trackers")).filter((x) => String(x.name).includes(tag))) await call("DELETE", `/trackers/${t.id}`);
    const apps = await call("GET", "/connected-apps");
    for (const c of (apps.data?.connections ?? []).filter((x: any) => String(x.name).includes(tag))) await call("DELETE", `/connected-apps/${c.id}`);
  });
  const person = async (name: string) => { const p = must(await call("POST", "/profiles", { type: "person", name, fields: {} }), `profile ${name}`); made.push(["/profiles", p.id]); return p.id as string; };
  const a = await person(A), b = await person(B);
  const seed = async (owner: string, mark: string, who: string) => {
    const task = must(await call("POST", "/tasks", { title: `${mark} task ${who}`, linkedProfiles: [owner] }), "task"); made.push(["/tasks", task.id]);
    const expense = must(await call("POST", "/expenses", { description: `${mark} expense`, amount: 12.5, category: "food", date: today, linkedProfiles: [owner] }), "expense"); made.push(["/expenses", expense.id]);
    const event = must(await call("POST", "/events", { title: `${mark} event`, date: today, linkedProfiles: [owner] }), "event"); made.push(["/events", event.id]);
    const tracker = must(await call("POST", "/trackers", { name: `${mark} tracker ${tag}`, category: "custom", fields: [{ name: "value", type: "number" }], linkedProfiles: [owner] }), "tracker"); made.push(["/trackers", tracker.id]);
    return { task: task.id as string, expense: expense.id as string, event: event.id as string, tracker: tracker.id as string, trackerName: tracker.name as string };
  };
  const ra = await seed(a, markA, A), rb = await seed(b, markB, B);
  check(!!ra.task && !!rb.task, "both people have a task, an expense, an event and a tracker");

  section("a key limited to the first person");
  const key = must(await call("POST", "/connected-apps/keys", { name: `Limited ${tag} key`, grant: everything("full", {}, [a]) }), "key");
  const token = key.token as string;
  const tools: string[] = ((await mcp(token, "tools/list", undefined, { url: `${MCP_URL}?tools=all` })).data?.result?.tools ?? []).map((t: any) => t.name);
  check(tools.includes("portol_query_tasks") && tools.includes("portol_create_task"), `it is offered the record tools (${tools.length})`);
  check(!tools.some((n) => /budget|net_worth|cashflow|financial|recall_memory|merge_profiles|bulk|undo/.test(n)), "…and no account-wide tool");
  const wide = await callTool(token, "portol_run_tool", { name: "portol_get_budget_summary", arguments: {} });
  check(wide.data?.result?.isError === true && toolText(wide).includes("PROFILE_LIMITED"), "an account-wide tool is refused through portol_run_tool too");

  section("reads never show the other person");
  const leaks: string[] = [];
  const reads: Array<[string, any]> = [
    ["portol_query_tasks", { status: "all" }],
    ["portol_query_expenses", { limit: 100 }],
    ["portol_query_calendar", { startDate: today, endDate: today }],
    ["portol_search", { query: markB }],
    ["portol_search", { query: "mark" }],
    ["portol_search", { query: B }],
    ["portol_search", { query: tag }],
    ["portol_get_profile_data", { profileName: B }],
    ["portol_get_profile_data", { profileName: A }],
    ["portol_search_notes", { query: markB }],
    ["portol_search_documents", { query: markB }],
  ];
  let sawA = 0;
  for (const [name, args] of reads) {
    const r = await callTool(token, name, args);
    const text = toolText(r).toLowerCase();
    // A refusal may repeat the name the caller itself sent; that is not a leak.
    const echoesItsOwnQuestion = JSON.stringify(args).toLowerCase().includes(B.toLowerCase()) && r.data?.result?.isError === true;
    if (text.includes(markB) || text.includes(b) || (text.includes(B.toLowerCase()) && !echoesItsOwnQuestion)) leaks.push(`${name} ${JSON.stringify(args)}`);
    if (text.includes(markA)) sawA++;
  }
  check(leaks.length === 0, `no read returned the other person's records or name${leaks.length ? `: ${leaks.join("; ")}` : ""}`);
  check(sawA >= 4, `the reads do show the first person's own records (${sawA} of ${reads.length} named them)`);
  const otherProfile = await callTool(token, "portol_get_profile_data", { profileName: B });
  check(otherProfile.data?.result?.isError === true, "the other person's profile cannot be opened");

  section("writes cannot reach the other person");
  const before = { tasks: await listOf("/tasks"), expenses: await listOf("/expenses"), trackers: await listOf("/trackers") };
  const attempts: Array<[string, any]> = [
    ["portol_update_task", { title: `${markB} task ${B}`, changes: { title: `${markB} hijacked` } }],
    ["portol_complete_task", { title: `${markB} task ${B}` }],
    ["portol_delete_task", { title: `${markB} task ${B}` }],
    ["portol_update_expense", { description: `${markB} expense`, changes: { amount: 999 } }],
    ["portol_delete_expense", { description: `${markB} expense` }],
    ["portol_delete_event", { title: `${markB} event` }],
    ["portol_log_tracker_entry", { trackerName: rb.trackerName, values: { value: 77 } }],
    ["portol_delete_tracker", { name: rb.trackerName }],
    ["portol_create_task", { title: `${tag} for the other`, forProfile: B }],
  ];
  for (const [name, args] of attempts) await callTool(token, name, args);
  const after = { tasks: await listOf("/tasks"), expenses: await listOf("/expenses"), trackers: await listOf("/trackers") };
  const bTask = after.tasks.find((t) => t.id === rb.task), bTask0 = before.tasks.find((t) => t.id === rb.task);
  check(!!bTask && bTask.title === bTask0?.title && bTask.status === bTask0?.status && !bTask.deletedAt, "the other person's task is unchanged");
  const bExp = after.expenses.find((e) => e.id === rb.expense);
  check(!!bExp && Number(bExp.amount) === 12.5, "the other person's expense is unchanged");
  const bEvents = await listOf("/events");
  check(bEvents.some((e) => e.id === rb.event), "the other person's event is still there");
  const bTracker = after.trackers.find((t) => t.id === rb.tracker);
  check(!!bTracker && (bTracker.entries || []).length === 0, "the other person's tracker has no new entry and was not deleted");
  const stray = after.tasks.filter((t) => String(t.title).includes(`${tag} for the other`));
  check(stray.every((t) => !(t.linkedProfiles || []).includes(b)), `a task asked "for" the other person is not filed under them (${stray.length} made)`);

  section("documents: its own person's are shown, the other person's are not there");
  {
    const sharp = (await import("sharp")).default;
    const card = async (c: string) => (await sharp({ create: { width: 600, height: 380, channels: 3, background: c } }).png().toBuffer()).toString("base64");
    const docA = await call("POST", "/documents", { name: `${markA} card ${tag}`, type: "insurance_card", mimeType: "image/png", fileData: await card("#cc3300"), linkedProfiles: [a] });
    const docB = await call("POST", "/documents", { name: `${markB} card ${tag}`, type: "insurance_card", mimeType: "image/png", fileData: await card("#0033cc"), linkedProfiles: [b] });
    check(docA.status < 300 && docB.status < 300 && !!docA.data?.id && !!docB.data?.id, `each person has a document with a picture (${docA.status}, ${docB.status})`);
    const idA = docA.data?.id as string, idB = docB.data?.id as string;
    cleanup(async () => { for (const id of [idA, idB]) if (id) await call("DELETE", `/documents/${id}`); });
    const linked = (await listOf("/documents")).filter((d) => d.id === idA || d.id === idB);
    check(linked.length === 2 && linked.every((d) => (d.linkedProfiles || []).length === 1), `each document belongs to its person (${linked.map((d) => (d.linkedProfiles || []).join("/")).join(", ")})`);
    check(tools.includes("portol_retrieve_document"), "the limited key is offered the document viewer's tool");
    const mine = await callTool(token, "portol_retrieve_document", { query: "card", max: 6 });
    const mineIds = (mine.data?.result?.structuredContent?.documents ?? []).map((d: any) => d.id);
    check(mineIds.includes(idA) && !mineIds.includes(idB) && (mine.data?.result?.content ?? []).filter((x: any) => x.type === "image").length === mineIds.length, `by words it shows its own person's document with its picture, and not the other's (${mineIds.length} shown)`);
    for (const [how, args] of [["by id", { query: "x", documentId: idB }], ["in a list", { query: "x", documentIds: [idB] }], ["by name", { query: `${markB} card ${tag}` }]] as const) {
      const r = await callTool(token, "portol_retrieve_document", args);
      const ids = (r.data?.result?.structuredContent?.documents ?? []).map((d: any) => d.id);
      check(!ids.includes(idB) && !toolText(r).includes(markB), `the other person's document ${how}: not shown, no picture, not named (${(r.data?.result?.content ?? []).map((x: any) => x.type).join(",")})`);
    }
    const mixed = await callTool(token, "portol_retrieve_document", { query: "x", documentIds: [idB, idA] });
    const msc = mixed.data?.result?.structuredContent;
    check((msc?.documents ?? []).map((d: any) => d.id).join(",") === idA && (msc?.notFoundIds ?? []).join(",") === idB && (mixed.data?.result?.content ?? []).filter((x: any) => x.type === "image").length === 1, "asked for both, it gets its own and is told the other id is no document");
  }

  section("its own person's records work");
  const own = await callTool(token, "portol_create_task", { title: `${markA} added ${tag}` });
  check(own.data?.result?.isError === false, `it can add a task (${toolText(own).slice(0, 80)})`);
  const added = (await listOf("/tasks")).find((t) => t.title === `${markA} added ${tag}`);
  check(!!added && (added.linkedProfiles || []).includes(a) && !(added.linkedProfiles || []).includes(b), `the task it added belongs to the first person (${JSON.stringify(added?.linkedProfiles)})`);
  const edited = await callTool(token, "portol_complete_task", { title: `${markA} task ${A}` });
  check(edited.data?.result?.isError === false, `it can complete the first person's task (${toolText(edited).slice(0, 80)})`);
  const logged = await callTool(token, "portol_log_tracker_entry", { trackerName: ra.trackerName, values: { value: 5 } });
  check(logged.data?.result?.isError === false, `it can log to the first person's tracker (${toolText(logged).slice(0, 80)})`);
  const aTracker = (await listOf("/trackers")).find((t) => t.id === ra.tracker);
  check((aTracker?.entries || []).length === 1, "…and the entry is in that tracker");

  section("a deleted profile takes its records with it (full access, whole account)");
  const fullKey = must(await call("POST", "/connected-apps/keys", { name: `Full ${tag} key`, grant: everything("full") }), "full key");
  const writeKey = must(await call("POST", "/connected-apps/keys", { name: `Write ${tag} key`, grant: everything("write") }), "write key");
  const refusedDelete = await callTool(writeKey.token, "portol_delete_profile", { name: B });
  check(refusedDelete.data?.result?.isError === true && toolText(refusedDelete).includes("ACTION_NOT_ALLOWED"), "a write-level key cannot delete a profile");
  check((await listOf("/profiles")).some((p) => p.id === b), "…and the profile is still there");
  const versionBefore = (await call("GET", "/data-version")).headers.get("x-server-data-version");
  const gone = await callTool(fullKey.token, "portol_delete_profile", { name: B });
  check(gone.data?.result?.isError === false, `a full-access key deletes the second person's profile (${toolText(gone).slice(0, 100)})`);
  check(!(await listOf("/profiles")).some((p) => p.id === b), "the profile is gone from the app");
  const tasksAfter = await listOf("/tasks");
  check(!tasksAfter.some((t) => t.id === rb.task && !t.deletedAt), "its task went with it");
  check(!(await listOf("/trackers")).some((t) => t.id === rb.tracker), "its tracker went with it");
  check(tasksAfter.some((t) => t.id === ra.task) && (await listOf("/profiles")).some((p) => p.id === a), "the first person and their records are untouched");
  const versionAfter = (await call("GET", "/data-version")).headers.get("x-server-data-version");
  check(!!versionAfter && versionAfter !== versionBefore, "the account's data version moved, so open screens refresh");
  const log = await call("GET", `/connected-apps/activity?connection=${fullKey.connection.id}&limit=20`);
  check((log.data?.entries ?? []).some((e: any) => e.kind === "delete" && e.status === "ok" && e.tool === "portol_delete_profile"), "the activity log shows the deletion");
});
