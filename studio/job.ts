// One job, start to finish: plan → record (under the smoke account's gate
// lock) → narrate → render → captions → publish. Every stage writes its
// progress and a log line to the job row, which is what the Studio artifact
// shows while it waits.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { acquireGateLock, preferenceLockIo } from "../tests/smoke/fixture/gate-lock";
import { api } from "../tests/smoke/fixture/api";
import { normalizePlan, PlanError, type TutorialPlan } from "./lib/plan";
import { PLAN_SCHEMA_PROMPT } from "./lib/plan-schema";
import { buildEdl } from "./lib/timeline";
import { captionsFromScript, cuesFromWords, toSrt, toVtt, type Cue } from "./lib/captions";
import { record, StepFailed, type Recording } from "./recorder";
import { hasModel, planWithModel, repairPick } from "./model";
import type { Backend, StudioJob } from "./backend";
import type { Narrator } from "./tts";

const run = promisify(execFile);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const PY = process.env.STUDIO_PYTHON || "python3";

export interface JobContext { backend: Backend; narrator: Narrator; workRoot: string; worker: string }

export async function runJob(job: StudioJob, ctx: JobContext): Promise<void> {
  const { backend, narrator } = ctx;
  const log: { at: string; msg: string }[] = Array.isArray(job.log) ? [...job.log] : [];
  let pending: Promise<void> = Promise.resolve();
  const say = (msg: string) => {
    console.log(`[studio ${job.id.slice(0, 8)}] ${msg}`);
    log.push({ at: new Date().toISOString(), msg: msg.slice(0, 500) });
    pending = pending.then(() => backend.update(job.id, { log: log.slice(-200) }).catch(() => undefined));
  };
  const progress = async (pct: number, stage: string, status?: string) => {
    await backend.update(job.id, { progress: pct, stage, heartbeat_at: new Date().toISOString(), ...(status ? { status } : {}) });
  };
  const beat = setInterval(() => { backend.update(job.id, { heartbeat_at: new Date().toISOString() }).catch(() => undefined); }, 60_000);
  const work = path.join(ctx.workRoot, job.id);
  rmSync(work, { recursive: true, force: true });
  mkdirSync(work, { recursive: true });

  try {
    say(`claimed by ${ctx.worker} (attempt ${job.attempts})`);
    // 1. Plan.
    let plan: TutorialPlan;
    if (job.plan) {
      plan = normalizePlan(job.plan, job.prompt.slice(0, 80));
    } else if (hasModel()) {
      say("no plan attached: writing one from the request and the UI map");
      const map = (await backend.rest("GET", "/rest/v1/studio_ui_map?key=eq.routes&select=map"))?.[0]?.map ?? {};
      plan = normalizePlan(await planWithModel(job.prompt, map, PLAN_SCHEMA_PROMPT), job.prompt.slice(0, 80));
      await backend.update(job.id, { plan });
    } else {
      throw new PlanError("the job has no plan and this worker has no model key to write one");
    }
    if (process.env.CI && narrator.engine === "silent") throw new Error("refusing to render a real job without a narration voice");
    say(`plan: "${plan.title}", ${plan.steps.length} steps on ${plan.surface}${plan.verify ? `, verifying ${plan.verify.expectText.length} item(s)` : ""}`);
    await progress(8, "Starting the narrator", "recording");

    // 2. Record, holding the smoke account (the contract suite wipes it).
    const release = await acquireGateLock(preferenceLockIo((m, p, b) => api(m, p, b)), { gate: "tutorial-studio", log: (m) => say(m) });
    let rec: Recording;
    try {
      rec = await record(plan, {
        work, narrator, backend, log: say,
        progress: (pct, stage) => progress(pct, stage),
        repair: hasModel() ? repairPick : undefined,
        voice: typeof job.options?.voice === "string" ? job.options.voice : undefined,
      });
    } finally {
      await release();
    }
    say(`captured ${rec.frames.length} frames over ${(rec.windows.at(-1)!.end / 1000).toFixed(1)} s (narration: ${narrator.engine}${narrator.voice ? ` / ${narrator.voice}` : ""})`);

    // 3. Edit.
    await progress(72, "Editing: cuts, transitions and narration", "rendering");
    const n = plan.steps.length;
    const audio: Record<string, string> = {};
    for (const [k, v] of Object.entries(rec.narration)) audio[k === "verify" ? String(n) : k] = v.wav;
    const edl = buildEdl(rec.windows, rec.narration.intro?.ms ?? 0, rec.narration.outro?.ms ?? 0);
    const out = {
      edit: path.join(work, "edit.mp4"), final: path.join(work, "tutorial.mp4"), narration: path.join(work, "narration.wav"),
      thumb: path.join(work, "thumbnail.jpg"), thumbSmall: path.join(work, "thumbnail-small.jpg"), srt: path.join(work, "captions.srt"),
    };
    const outroLines = [
      ...rec.steps.filter((s) => s.ok && ["click", "fill", "select"].includes(s.action)).slice(-3).map((s) => ({ ok: true, text: s.narration.split(/(?<=[.!?])\s/)[0].slice(0, 90) })),
      ...(rec.verify?.checks ?? []).map((c) => ({ ok: c.onScreen, text: `${c.onScreen ? "Still there after reload" : "Missing after reload"}: ${c.text}` })),
    ];
    const manifest = {
      work, width: rec.width, height: rec.height, frames: rec.frames, edl, narration: audio,
      title: plan.title, summary: plan.summary, verified: !!rec.verify?.ok, outroLines,
      introFrame: rec.introFrame, outroFrame: rec.outroFrame, thumbFrame: rec.thumbFrame, out,
    };
    const manifestPath = path.join(work, "manifest.json");
    writeFileSync(manifestPath, JSON.stringify(manifest));
    await run(PY, [path.join(HERE, "py", "render.py"), "build", manifestPath], { maxBuffer: 1 << 24, timeout: 40 * 60_000 });
    say(`edited: ${(edl.totalMs / 1000).toFixed(1)} s with ${edl.items.filter((i) => i.fadeIn).length} transitions`);

    // 4. Captions from the narration actually spoken.
    await progress(84, "Captions (WhisperX)");
    let cues: Cue[] = [];
    let captionSource = "whisperx";
    try {
      const wordsPath = path.join(work, "words.json");
      await run(PY, [path.join(HERE, "py", "align.py"), out.narration, wordsPath], { maxBuffer: 1 << 24, timeout: 20 * 60_000 });
      cues = cuesFromWords(JSON.parse(readFileSync(wordsPath, "utf8")).words);
      if (!cues.length) throw new Error("no words recognised");
    } catch (e) {
      if (process.env.STUDIO_REQUIRE_WHISPERX === "1") throw e;
      captionSource = "script";
      say(`WhisperX unavailable (${String(e).slice(0, 160)}); captions timed from the script`);
      const lines = edl.items.filter((i) => i.audioAt !== null).map((i) => {
        const key = i.kind === "card" ? i.card : String(i.index);
        const entry = key === String(n) ? rec.narration.verify : rec.narration[key];
        return { text: entry?.text ?? "", start: i.audioAt!, duration: entry?.ms ?? 0 };
      });
      cues = captionsFromScript(lines);
    }
    writeFileSync(out.srt, toSrt(cues));
    const vtt = toVtt(cues);
    say(`captions: ${cues.length} cues (${captionSource})`);

    await progress(90, "Encoding the MP4");
    await run(PY, [path.join(HERE, "py", "render.py"), "finish", manifestPath], { maxBuffer: 1 << 24, timeout: 30 * 60_000 });
    const bytes = readFileSync(out.final);
    say(`encoded: ${(bytes.length / 1048576).toFixed(1)} MB`);

    // 5. Publish.
    await progress(94, "Uploading", "uploading");
    const base = `${backend.userId}/${job.id}`;
    const videoUrl = await backend.upload(`${base}/tutorial.mp4`, bytes, "video/mp4");
    const thumbUrl = await backend.upload(`${base}/thumbnail.jpg`, readFileSync(out.thumb), "image/jpeg");
    await backend.upload(`${base}/captions.vtt`, Buffer.from(vtt), "text/vtt");
    await backend.upload(`${base}/captions.srt`, readFileSync(out.srt), "application/x-subrip");
    const chunkCount = await backend.writeChunks(job.id, bytes);
    const result = {
      title: plan.title, summary: plan.summary, surface: plan.surface,
      durationMs: edl.totalMs, chapters: edl.chapters,
      steps: rec.steps, verification: rec.verify,
      narration: { engine: narrator.engine, voice: narrator.voice },
      captions: { source: captionSource, cues: cues.length },
      frames: rec.frames.length, size: { width: rec.width, height: rec.height },
      renderedAt: new Date().toISOString(), worker: ctx.worker,
      srtUrl: `${videoUrl.replace(/tutorial\.mp4$/, "captions.srt")}`,
    };
    await backend.update(job.id, {
      status: "done", progress: 100, stage: rec.verify && !rec.verify.ok ? "Done — verification found a problem" : "Done",
      result, video_url: videoUrl, thumb_url: thumbUrl, captions_vtt: vtt,
      thumbnail_b64: readFileSync(out.thumbSmall).toString("base64"),
      video_bytes: bytes.length, chunk_count: chunkCount, finished_at: new Date().toISOString(),
    });
    say(`done: ${videoUrl}`);
  } catch (e: any) {
    const visible = e instanceof StepFailed ? e.visible.slice(0, 80).map((v) => `${v.role}: ${v.name}${v.testId ? ` #${v.testId}` : ""}`) : undefined;
    say(`failed: ${String(e?.message || e).slice(0, 400)}`);
    await backend.update(job.id, {
      status: "failed", error: String(e?.message || e).slice(0, 1000), finished_at: new Date().toISOString(),
      result: visible ? { failure: { kind: "target_not_found", visible } } : { failure: { kind: e instanceof PlanError ? "plan" : "error" } },
    }).catch(() => undefined);
  } finally {
    clearInterval(beat);
    await pending;
    if (!process.env.STUDIO_KEEP_WORK) rmSync(work, { recursive: true, force: true });
  }
}

export function fileSize(p: string): number { return existsSync(p) ? statSync(p).size : 0; }
