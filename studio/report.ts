// Run by the workflow when the worker or its setup fails: the tail of the
// log goes on the queue's status row (studio_ui_map, key "worker"), where the
// Studio artifact shows it, and any job left mid-way is marked failed.
import { readFileSync, existsSync } from "node:fs";
import { Backend } from "./backend";

(async () => {
  const file = process.argv[2] || "";
  const tail = file && existsSync(file) ? readFileSync(file, "utf8").slice(-4000) : "(no log)";
  const b = new Backend();
  await b.auth();
  const run = process.env.GITHUB_RUN_ID ? `gha-${process.env.GITHUB_RUN_ID}` : "local";
  await b.rest("POST", "/rest/v1/studio_ui_map?on_conflict=key",
    [{ key: "worker", user_id: b.userId, map: { state: "crashed", worker: run, at: new Date().toISOString(), tail }, captured_at: new Date().toISOString() }],
    { Prefer: "return=minimal,resolution=merge-duplicates" });
  const stuck = await b.rest("GET", `/rest/v1/studio_jobs?select=id,worker&status=in.(claimed,recording,narrating,rendering,uploading)`);
  for (const j of stuck || []) {
    if (String(j.worker || "").startsWith(run)) {
      await b.update(j.id, { status: "failed", error: `The worker stopped unexpectedly:\n${tail.slice(-1500)}`, finished_at: new Date().toISOString() });
    }
  }
  console.log("reported");
})().catch((e) => { console.error(e); process.exit(0); });
