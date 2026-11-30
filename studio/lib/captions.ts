// Captions from WhisperX's word timings: words grouped into short cues that
// break at sentence ends, pauses and a line length a viewer can read.
// When WhisperX is not available the cues are made from the narration script
// and the known start and length of every clip (captionsFromScript), and the
// result says which source was used.

export interface Word { word: string; start: number; end: number }
export interface Cue { start: number; end: number; text: string }

export const CUE = { maxChars: 42, maxMs: 3200, pauseMs: 550, minMs: 700 } as const;

export function cuesFromWords(words: Word[]): Cue[] {
  const ws = words
    .filter((w) => w && typeof w.word === "string" && w.word.trim() && Number.isFinite(w.start) && Number.isFinite(w.end))
    .map((w) => ({ word: w.word.trim(), start: Math.max(0, w.start), end: Math.max(w.start, w.end) }))
    .sort((a, b) => a.start - b.start);
  const cues: Cue[] = [];
  let cur: Word[] = [];
  const flush = () => {
    if (!cur.length) return;
    cues.push({ start: cur[0].start, end: cur[cur.length - 1].end, text: cur.map((w) => w.word).join(" ") });
    cur = [];
  };
  for (const w of ws) {
    if (cur.length) {
      const text = `${cur.map((x) => x.word).join(" ")} ${w.word}`;
      const last = cur[cur.length - 1];
      if (text.length > CUE.maxChars || w.end - cur[0].start > CUE.maxMs || w.start - last.end > CUE.pauseMs || /[.!?]$/.test(last.word)) flush();
    }
    cur.push(w);
  }
  flush();
  return settle(cues);
}

/** Cue spans: at least minMs long, never overlapping the next cue. */
function settle(cues: Cue[]): Cue[] {
  return cues.map((c, i) => {
    const next = cues[i + 1];
    let end = Math.max(c.end, c.start + CUE.minMs);
    if (next && end > next.start - 20) end = Math.max(c.start + 100, next.start - 20);
    return { ...c, end };
  });
}

/** Script fallback: each line spread over its clip in proportion to word length. */
export function captionsFromScript(lines: { text: string; start: number; duration: number }[]): Cue[] {
  const words: Word[] = [];
  for (const l of lines) {
    const toks = l.text.split(/\s+/).filter(Boolean);
    if (!toks.length || l.duration <= 0) continue;
    const weight = toks.reduce((n, t) => n + t.length + 1, 0);
    let t = l.start;
    for (const tok of toks) {
      const d = (l.duration * (tok.length + 1)) / weight;
      words.push({ word: tok, start: t, end: t + d });
      t += d;
    }
  }
  return cuesFromWords(words);
}

function stamp(ms: number, sep: "." | ","): string {
  const total = Math.max(0, Math.round(ms));
  const h = Math.floor(total / 3_600_000);
  const m = Math.floor((total % 3_600_000) / 60_000);
  const s = Math.floor((total % 60_000) / 1000);
  const f = total % 1000;
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  return `${p(h)}:${p(m)}:${p(s)}${sep}${p(f, 3)}`;
}

/** WebVTT and SRT are text formats: a cue's text never carries markup. */
const plain = (t: string) => t.replace(/-->/g, "→").replace(/[<>]/g, "").replace(/\r?\n/g, " ");

export function toVtt(cues: Cue[]): string {
  return `WEBVTT\n\n${cues.map((c) => `${stamp(c.start, ".")} --> ${stamp(c.end, ".")}\n${plain(c.text)}\n`).join("\n")}`;
}

export function toSrt(cues: Cue[]): string {
  return cues.map((c, i) => `${i + 1}\n${stamp(c.start, ",")} --> ${stamp(c.end, ",")}\n${plain(c.text)}\n`).join("\n");
}
