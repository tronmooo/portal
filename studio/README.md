# Tutorial Studio

Finished video tutorials of Portol, made from one request typed into the
**Portol Tutorial Studio** artifact. Everything in the video is real: the
worker signs in to portol.me as the smoke test account, does the steps in a real
Chromium browser, and checks after a reload that the result was saved.

```
artifact (claude.ai)                     Supabase (uvaniovwrezzzlzmizyg)              GitHub Actions
  request ─▶ planner (viewer's Claude,    studio_jobs  ◀── claim / progress / log ──  studio/worker.ts
             UI map from studio_ui_map)   studio_ui_map ◀─ UI map, worker status        ├ recorder.ts  Playwright + CDP screencast,
  studio_enqueue(...) via the ───────────▶ (queued job)                                 │              drawn cursor, highlight ring
  Supabase connector                                                                    ├ py/tts_server.py  Kokoro-82M narration
  poll ◀──────────────────────────────── status, log, result                            ├ py/render.py      MoviePy cuts, cards, crossfades
  play/download ◀─ studio_job_chunks ◀── MP4 as base64 rows                             ├ py/align.py       WhisperX word timings → captions
                   tutorial-studio bucket ◀ MP4, thumbnail, .vtt, .srt                  └ FFmpeg            burned captions, H.264, faststart
```

## Why it is built this way

- An artifact page cannot run a browser, a TTS model or FFmpeg, and its network
  is closed. It reaches Supabase only through the viewer's **Supabase
  connector** (`execute_sql`), so the queue, the status and the finished MP4
  (as base64 rows) all live in Supabase. The page stores the MP4 in its own
  asset store after the first load, so it plays and downloads without reading
  the rows again.
- The worker runs where Playwright, Kokoro, WhisperX and FFmpeg run well and the
  repository already keeps the smoke account's secret: GitHub Actions. A run
  serves the queue until it is idle for 14 minutes; the schedule (every 15
  minutes) starts the next. A job therefore starts within seconds while a run is
  alive, and within about one schedule tick plus setup otherwise. Starting a run
  the moment a job is queued would need a GitHub token in Supabase; none is set.
- Only the smoke account is used. `studio_enqueue` files every job under it and
  can only be called by the database owner (the connector); the worker works
  under row-level security as that account. Recording holds the account's gate
  lock (`tests/smoke/fixture/gate-lock.ts`), so it never overlaps the contract
  suite, which wipes the account.

## The pipeline, step by step

1. **Plan.** The artifact asks Claude for a plan (`studio/lib/plan-schema.ts`;
   the page carries the same text) from the request and the **UI map**: every
   main screen's visible controls and the contents of its "New …" forms,
   captured from the deployed app by `studio/ui-map.ts` (refreshed every 6 h).
   A plan is a description, never code: `normalizePlan` keeps only the approved
   actions (`goto click fill press select hover scroll wait verify`) and in-app
   routes. With `ANTHROPIC_API_KEY` set, the worker can also plan a job that
   arrives without one.
2. **Record.** For each step the narrator speaks its line first (so its length
   is known), the control is found (test id, role + name, label, placeholder,
   text; then the closest visible control above `MIN_MATCH`; then, with a model
   key, a model pick), and the step's on-screen window opens: the cursor glides
   to the control, the ring and label highlight it, the action runs, and the
   window stays open until the narration has been spoken. Every painted frame
   is kept with its timestamp.
3. **Verify.** The page is reloaded and every `verify.expectText` must be on
   screen again; the app's search API is asked too. The result is in the video
   (highlighted, and on the closing card) and in `result.verification`.
4. **Edit.** `buildEdl` keeps only the step windows, joined by 300 ms
   crossfades where time was cut, between a title card and a summary card;
   each line of narration starts with its own window.
5. **Captions.** WhisperX transcribes and force-aligns the narration track;
   `cuesFromWords` makes readable cues. If WhisperX fails the cues are timed
   from the script and the result says `captions.source: "script"`.
6. **Publish.** FFmpeg burns the captions in and encodes H.264 + AAC with
   faststart (kept under 18 MB so the artifact can store it). MP4, thumbnail,
   `.vtt` and `.srt` go to the public `tutorial-studio` bucket; the MP4 also
   goes to `studio_job_chunks`.

A step whose control cannot be found fails the job with the list of controls
that were visible; the artifact re-plans once from that list and queues the
corrected plan by itself.

## Running it

```bash
npx tsx studio/worker.ts             # serve the queue (what the workflow runs)
npx tsx studio/worker.ts --map       # refresh the UI map only
# Local development without the models (silent narration, script captions):
STUDIO_TTS=silent STUDIO_PYTHON=/path/to/venv/bin/python STUDIO_KEEP_WORK=1 npx tsx studio/worker.ts --once
```

Python deps: `studio/requirements.txt` (Python 3.11; torch from the CPU index).
System: `ffmpeg` with libass, `espeak-ng`, fonts.

When the worker or its setup fails, `studio/report.ts` writes the log tail to
`studio_ui_map` key `worker` (the artifact's status pill shows it) and marks the
job it was working on as failed.

Tests: `tests/studio-pipeline.test.ts`.
