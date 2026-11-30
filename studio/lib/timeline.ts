// The edit decision list. The recorder keeps the whole capture and notes, for
// every step, the window in which that step happened on screen. Time spent
// between steps (synthesising the next line, waiting on a slow answer) is
// cut, so the finished video is only the windows, in order, joined by a short
// crossfade wherever something was cut out. Each step's narration starts with
// its own window, so speech and action stay together however long the
// capture took.

export interface StepWindow {
  index: number;
  /** ms from the start of the capture. */
  start: number;
  end: number;
  /** Length of this step's narration clip (0 = silent). */
  narrationMs: number;
  title: string;
}

export interface EdlCard { kind: "card"; card: "intro" | "outro"; outStart: number; duration: number; audioAt: number | null; fadeIn: number }
export interface EdlClip { kind: "clip"; index: number; srcStart: number; srcEnd: number; outStart: number; duration: number; audioAt: number | null; fadeIn: number }
export type EdlItem = EdlCard | EdlClip;

export interface Edl { items: EdlItem[]; totalMs: number; chapters: { title: string; atMs: number }[] }

export const EDL = {
  fadeMs: 300,
  /** A gap shorter than this is not a cut: the windows are joined as one shot. */
  contiguousMs: 200,
  narrationLeadMs: 150,
  introMinMs: 3000,
  outroMinMs: 3500,
  cardTailMs: 700,
} as const;

export function buildEdl(windows: StepWindow[], introMs: number, outroMs: number): Edl {
  const ordered = [...windows].filter((w) => w.end > w.start).sort((a, b) => a.start - b.start);
  if (!ordered.length) throw new Error("nothing was captured");
  for (let i = 1; i < ordered.length; i++) {
    if (ordered[i].start < ordered[i - 1].end) throw new Error(`step windows ${ordered[i - 1].index} and ${ordered[i].index} overlap`);
  }
  const items: EdlItem[] = [];
  const chapters: Edl["chapters"] = [];
  const introDur = Math.max(EDL.introMinMs, introMs + EDL.narrationLeadMs + EDL.cardTailMs);
  items.push({ kind: "card", card: "intro", outStart: 0, duration: introDur, audioAt: introMs > 0 ? EDL.narrationLeadMs : null, fadeIn: 0 });
  chapters.push({ title: "Introduction", atMs: 0 });
  let cursor = introDur;
  let prevEnd: number | null = null;
  for (const w of ordered) {
    const joined = prevEnd !== null && w.start - prevEnd < EDL.contiguousMs;
    // Every cut, and the step after the title card, fades in over the last
    // frames of what came before.
    const fadeIn = joined ? 0 : EDL.fadeMs;
    const outStart = cursor - fadeIn;
    const duration = w.end - w.start;
    items.push({
      kind: "clip", index: w.index, srcStart: w.start, srcEnd: w.end, outStart, duration,
      audioAt: w.narrationMs > 0 ? outStart + fadeIn + (joined ? 0 : EDL.narrationLeadMs) : null, fadeIn,
    });
    chapters.push({ title: w.title, atMs: outStart + fadeIn });
    cursor = outStart + duration;
    prevEnd = w.end;
  }
  const outroDur = Math.max(EDL.outroMinMs, outroMs + EDL.narrationLeadMs + EDL.cardTailMs);
  const outroStart = cursor - EDL.fadeMs;
  items.push({ kind: "card", card: "outro", outStart: outroStart, duration: outroDur, audioAt: outroMs > 0 ? outroStart + EDL.fadeMs + EDL.narrationLeadMs : null, fadeIn: EDL.fadeMs });
  chapters.push({ title: "Summary", atMs: outroStart + EDL.fadeMs });
  return { items, totalMs: outroStart + outroDur, chapters };
}

/** A window must be long enough for its narration to be spoken over it. */
export function windowEnd(start: number, actionDone: number, narrationMs: number, padMs = 350): number {
  return Math.max(actionDone, start + EDL.narrationLeadMs + narrationMs + padMs);
}
