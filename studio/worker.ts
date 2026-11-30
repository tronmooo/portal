// Tutorial Studio worker. Runs on GitHub Actions (.github/workflows/tutorial-studio.yml):
// claims queued jobs one at a time and stays up for STUDIO_IDLE_MINUTES after
// the last one, so a job queued from the artifact starts within seconds while
// a run is alive and within one schedule tick otherwise.
//
//   npx tsx studio/worker.ts            # serve the queue
//   npx tsx studio/worker.ts --map      # refresh the UI map only
//   STUDIO_TTS=silent STUDIO_KEEP_WORK=1 npx tsx studio/worker.ts --once   # local development
import { hostname } from "node:os";
import { tmpdir } from "node:os";
import path from "node:path";
import { Backend } from "./backend";
import { Narrator } from "./tts";
import { runJob } from "./job";
import { captureUiMap } from "./ui-map";

const idleMs = Number(process.env.STUDIO_IDLE_MINUTES || 18) * 60_000;
const maxMs = Number(process.env.STUDIO_MAX_MINUTES || 300) * 60_000;
const pollMs = Number(process.env.STUDIO_POLL_SECONDS || 10) * 1000;
const MAP_MAX_AGE_MS = 6 * 3_600_000;

async function main() {
  const args = new Set(process.argv.slice(2));
  const backend = new Backend();
  await backend.auth();
  const worker = `${process.env.GITHUB_RUN_ID ? `gha-${process.env.GITHUB_RUN_ID}` : hostname()}:${process.pid}`;
  const status = (state: string, extra: Record<string, unknown> = {}) =>
    backend.rest("POST", "/rest/v1/studio_ui_map?on_conflict=key",
      [{ key: "worker", user_id: backend.userId, map: { state, worker, at: new Date().toISOString(), ...extra }, captured_at: new Date().toISOString() }],
      { Prefer: "return=minimal,resolution=merge-duplicates" }).catch(() => undefined);

  if (args.has("--map") || (await backend.uiMapAge().catch(() => Infinity)) > MAP_MAX_AGE_MS) {
    console.log("[studio] capturing the UI map");
    try {
      const map = await captureUiMap();
      await backend.saveUiMap(map);
      console.log(`[studio] UI map saved: ${Object.keys(map.routes).length} routes`);
    } catch (e) {
      console.error(`[studio] UI map failed: ${String(e).slice(0, 300)}`);
    }
    if (args.has("--map")) return;
  }

  const narrator = new Narrator();
  const started = Date.now();
  let lastWork = Date.now();
  await status("polling");
  try {
    for (;;) {
      if (Date.now() - started > maxMs) break;
      const job = await backend.claim(worker).catch((e) => { console.error(String(e)); return null; });
      if (job) {
        await status("working", { job: job.id });
        await runJob(job, { backend, narrator, workRoot: path.join(process.env.RUNNER_TEMP || tmpdir(), "studio"), worker });
        lastWork = Date.now();
        await status("polling");
        if (args.has("--once")) break;
        continue;
      }
      if (args.has("--once") || Date.now() - lastWork > idleMs) break;
      await new Promise((r) => setTimeout(r, pollMs));
    }
  } finally {
    narrator.stop();
    await status("stopped");
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
