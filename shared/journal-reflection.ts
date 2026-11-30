// AI Reflection on one journal entry (owner requests 2026-11-30). It is
// OPTIONAL: an entry stays a personal entry unless the person taps AI
// Reflection ("A journal entry should remain a personal entry unless the user
// chooses to attach an AI reflection"). What is attached is ONE short
// paragraph, about 40–70 words, specific to the entry, saved beside it (table
// journal_reflections); the entry itself is never changed.
//
// This module is the pure half: the shape, and the clean-up that keeps the
// voice honest —
//  - only the FIRST paragraph is kept, cut back at a sentence past
//    REFLECTION_WORDS.max;
//  - a sentence that hands the person a diagnosis or a clinical label the
//    entry never used is dropped (WA5: a companion, not a therapist);
//  - stock motivational lines ("You've got this", "Everything happens for a
//    reason") are dropped: the owner asked for no forced positivity.
// What is left under REFLECTION_WORDS.min is unusable and is asked for again,
// never padded.
//
// Pure. Pinned by tests/journal-reflection.test.ts.
import { parseModelJson } from "./workspace-intel";

export const REFLECTION_NEED_TO_HEAR = "What You Might Need to Hear";

/**
 * The reflection attached to an entry: ONE short paragraph (owner,
 * 2026-11-30: "Only the first summary paragraph should be attached … limit the
 * reflection summary to approximately 40–70 words. Make it meaningful,
 * specific, and insightful without unnecessary repetition").
 */
export interface JournalReflection { summary: string }

/** The words a summary aims for; a longer answer is cut back at a sentence. */
export const REFLECTION_WORDS = { min: 25, target: 60, max: 75 } as const;

/** A saved reflection, as the server answers it. */
export interface SavedJournalReflection {
  entryId: string;
  reflection: JournalReflection;
  /** `entryFingerprint` of the text that was reflected on. */
  fingerprint: string;
  createdAt: string;
  /** Other entries the reflection read (0 when past entries are switched off). */
  entriesRead: number;
  /** Shown with every reflection (WA5). */
  boundary: string;
  /** Set when the entry speaks of harming oneself: a fixed line, not the model's. */
  safety: string | null;
}

/**
 * The entry's text as it was reflected on, as a short hash: the panel says
 * "your entry has changed since" when the open text hashes differently.
 * Whitespace at the ends does not count. FNV-1a, 32-bit, hex.
 */
export function entryFingerprint(text: string): string {
  const s = String(text ?? "").trim();
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return `${s.length.toString(36)}-${h.toString(16).padStart(8, "0")}`;
}

/** The fewest words an entry needs before a reflection means anything. */
export const REFLECTION_MIN_WORDS = 6;
export const wordCount = (text: string) => String(text ?? "").trim().split(/\s+/).filter(Boolean).length;

/**
 * Words that say the writer may be thinking of harming themselves. When they
 * are in the entry the panel leads with REFLECTION_SAFETY — a fixed line, so
 * it never depends on what the model chose to say.
 */
const HARM_RE = /\b(kill(ing)? myself|end(ing)? (it all|my life)|suicid\w*|self[- ]?harm\w*|hurt(ing)? myself|cut(ting)? myself|want(ed)? to die|don'?t want to (be here|live|wake up)|no reason to live|better off without me|overdose)\b/i;
export const entryMentionsSelfHarm = (text: string) => HARM_RE.test(String(text ?? ""));
export const REFLECTION_SAFETY =
  "Some of what you wrote sounds like you may be thinking about hurting yourself. You deserve support right now from a real person: if you are in the US, call or text 988 (Suicide & Crisis Lifeline), or contact your local emergency number. If you can, reach out to someone you trust and tell them what you wrote here.";

// A clinical label handed to the person. What they said themselves ("you
// wrote that your doctor diagnosed…") may be echoed; the AI never concludes it.
const DIAGNOSIS_RE = /\b(disorder|diagnos\w*|clinical(ly)?|depression|depressive|bipolar|adhd|ptsd|ocd|borderline|narcissis\w*|schizo\w*|autis\w*|anorexi\w*|bulimi\w*|codependen\w*|trauma response|attachment style|gaslight\w*|manic|psychosis|psychotic)\b/i;
const ECHOED_RE = /\b(you (wrote|said|mentioned|shared|named|called)|in your words|your (doctor|therapist|psychiatrist|counsell?or))\b/i;
// Stock lines that stand in for actually responding to someone.
const STOCK_RE = /\b(you(?:'ve| have)? got this|you got this|everything happens for a reason|stay positive|keep your head up|chin up|look on the bright side|silver lining|good vibes|believe in yourself|you are stronger than you (think|know)|you('re| are) enough|it is what it is|the universe (has|is)|never give up|keep pushing|time heals( all wounds)?|just (be|think) positive|every day is a new day)\b/i;

/** Split into sentences, keeping the punctuation. */
function sentences(text: string): string[] {
  return String(text).match(/[^.!?]+[.!?]+["')\]]*|[^.!?]+$/g)?.map((s) => s.trim()).filter(Boolean) ?? [];
}

/** True when a sentence must not be shown (a diagnosis, or a stock line). */
export function isUnsupportedLine(sentence: string, entryText: string): boolean {
  if (STOCK_RE.test(sentence)) return true;
  const label = DIAGNOSIS_RE.exec(sentence);
  if (!label) return false;
  // The writer used the word themselves and the sentence says so: theirs to name.
  return !(ECHOED_RE.test(sentence) && new RegExp(`\\b${label[0].slice(0, 6)}`, "i").test(entryText));
}

/** Keep paragraphs; drop the sentences that cannot be shown. */
export function cleanReflectionText(raw: unknown, entryText: string, max = 1400): string {
  if (typeof raw !== "string") return "";
  const paras = raw.replace(/\r/g, "").split(/\n\s*\n/).map((p) =>
    sentences(p.replace(/\s+/g, " ").trim()).filter((s) => !isUnsupportedLine(s, entryText)).join(" "),
  ).filter(Boolean);
  const out = paras.join("\n\n").trim();
  return out.length > max ? `${out.slice(0, max).replace(/\s+\S*$/, "")}…` : out;
}

/**
 * The model's answer as the one paragraph that is kept: the JSON's `summary`
 * (or plain text), its FIRST paragraph, the sentences that cannot be shown
 * dropped, cut back at a sentence when it runs past REFLECTION_WORDS.max.
 * Null when what is left is too thin to mean anything (asked once more).
 */
export function parseJournalReflection(raw: string, entryText: string): JournalReflection | null {
  const json = parseModelJson(raw);
  const pick = (v: unknown) => (typeof v === "string" ? v : "");
  const text = json ? pick(json.summary) || pick(json.reflection) || pick(json.reading) : String(raw ?? "").trim().startsWith("{") ? "" : String(raw ?? "");
  const summary = firstParagraph(text, entryText);
  return summary ? { summary } : null;
}

function firstParagraph(text: string, entryText: string): string {
  const para = String(text).replace(/\r/g, "").split(/\n\s*\n/).map((p) => p.replace(/\s+/g, " ").trim()).find(Boolean) || "";
  const kept = sentences(para).filter((x) => !isUnsupportedLine(x, entryText));
  const out: string[] = [];
  let words = 0;
  for (const sentence of kept) {
    const n = wordCount(sentence);
    if (out.length > 0 && words + n > REFLECTION_WORDS.max) break;
    out.push(sentence);
    words += n;
    if (words >= REFLECTION_WORDS.target) break;
  }
  if (words < REFLECTION_WORDS.min) return "";
  return out.join(" ");
}

/**
 * A stored reflection read back. A reflection saved before 2026-11-30's short
 * form kept several sections: its "What I'm hearing" is its summary.
 */
export function readStoredReflection(v: unknown): JournalReflection | null {
  const row = v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  const s = (x: unknown) => (typeof x === "string" ? x.trim().slice(0, 1200) : "");
  const summary = s(row.summary) || s(row.reading);
  return summary ? { summary } : null;
}

/** The reflection as plain text (copy). */
export function reflectionAsText(r: JournalReflection): string {
  return r.summary;
}
