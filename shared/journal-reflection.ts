// AI Reflection on one journal entry (owner request 2026-11-30): an optional
// button inside an entry that, once the person has written, gives back a
// personal, emotionally intelligent reading of what they wrote — what seems to
// be underneath it, other ways to see it, patterns across their own entries,
// what they might try, and "What You Might Need to Hear".
//
// Nothing is generated or shown on its own: only the person's tap asks for
// one. The reflection is saved beside the entry (table journal_reflections)
// and never changes it.
//
// This module is the pure half: the shape, the parser that GROUNDS what the
// model says (WA4) and the clean-up that keeps the voice honest —
//  - a pattern must name days that have OTHER entries (one entry is not a
//    pattern), and those days must be ones that were sent;
//  - a quote the model attributes to the entry must be in the entry;
//  - a sentence that hands the person a diagnosis or a clinical label the
//    entry never used is dropped (WA5: a companion, not a therapist);
//  - stock motivational lines ("You've got this", "Everything happens for a
//    reason") are dropped: the owner asked for no forced positivity.
// A reflection without its reading or its "What You Might Need to Hear" is
// unusable and is asked for again, never padded.
//
// Pure. Pinned by tests/journal-reflection.test.ts.
import { parseModelJson } from "./workspace-intel";

export const REFLECTION_NEED_TO_HEAR = "What You Might Need to Hear";

export interface ReflectionEmotion { name: string; note: string; quote: string }
export interface ReflectionPattern { text: string; days: string[] }
export interface JournalReflection {
  /** What I'm hearing: the entry read back, in plain words. */
  reading: string;
  /** What seems to sit underneath, each with why it reads that way. */
  emotions: ReflectionEmotion[];
  /** Other ways to look at it. */
  perspectives: string[];
  /** Across their own entries, each naming the days. */
  patterns: ReflectionPattern[];
  /** Small, concrete things they might try. */
  suggestions: string[];
  /** What You Might Need to Hear. */
  needToHear: string;
}

/** The sections in the order the panel shows them. */
export const REFLECTION_SECTIONS = [
  { key: "reading", label: "What I'm hearing" },
  { key: "emotions", label: "What might be underneath" },
  { key: "perspectives", label: "Another way to look at it" },
  { key: "patterns", label: "Patterns across your entries" },
  { key: "suggestions", label: "Something you might try" },
  { key: "needToHear", label: REFLECTION_NEED_TO_HEAR },
] as const;

export const REFLECTION_MAX = { emotions: 4, perspectives: 3, patterns: 3, suggestions: 3 } as const;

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
export const REFLECTION_MIN_WORDS = 12;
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

const squash = (s: string) => s.toLowerCase().replace(/[^a-z0-9']+/g, " ").replace(/\s+/g, " ").trim();
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const rec = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const short = (v: unknown, max: number) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, max) : "");

/**
 * Null when the reply is not usable: not the JSON asked for, or without its
 * reading or "What You Might Need to Hear" once cleaned.
 *
 * `otherEntryDays` are the days of the OTHER entries that were sent; a
 * pattern must cite at least one of them.
 */
export function parseJournalReflection(raw: string, entryText: string, otherEntryDays: Iterable<string>): JournalReflection | null {
  const json = parseModelJson(raw);
  if (!json) return null;
  const known = new Set(otherEntryDays);
  const entry = squash(entryText);
  const reading = cleanReflectionText(json.reading, entryText, 1200);
  const needToHear = cleanReflectionText(json.needToHear ?? json.need_to_hear, entryText, 1400);
  if (!reading || !needToHear) return null;

  const emotions: ReflectionEmotion[] = [];
  for (const r of arr(json.emotions)) {
    const row = rec(r);
    const name = short(row.name, 40).replace(/[.!]+$/, "");
    const note = cleanReflectionText(row.note ?? row.why, entryText, 320).replace(/\n+/g, " ");
    if (!name || !note || isUnsupportedLine(name, entryText)) continue;
    if (emotions.some((e) => e.name.toLowerCase() === name.toLowerCase())) continue;
    // A quote is shown only when it is the writer's own words.
    const quote = short(row.quote, 160).replace(/^["“']|["”']$/g, "");
    emotions.push({ name, note, quote: quote && entry.includes(squash(quote)) ? quote : "" });
    if (emotions.length >= REFLECTION_MAX.emotions) break;
  }

  const lines = (v: unknown, max: number): string[] => {
    const out: string[] = [];
    for (const x of arr(v)) {
      const text = cleanReflectionText(x, entryText, 400).replace(/\n+/g, " ");
      if (!text || out.some((o) => squash(o) === squash(text))) continue;
      out.push(text);
      if (out.length >= max) break;
    }
    return out;
  };

  const patterns: ReflectionPattern[] = [];
  for (const r of arr(json.patterns)) {
    const row = rec(r);
    const text = cleanReflectionText(row.text ?? row.detail, entryText, 400).replace(/\n+/g, " ");
    const days = [...new Set(arr(row.days).map((d) => String(d).slice(0, 10)).filter((d) => known.has(d)))].sort();
    if (!text || days.length === 0) continue;
    patterns.push({ text, days });
    if (patterns.length >= REFLECTION_MAX.patterns) break;
  }

  return {
    reading, emotions, needToHear, patterns,
    perspectives: lines(json.perspectives, REFLECTION_MAX.perspectives),
    suggestions: lines(json.suggestions, REFLECTION_MAX.suggestions),
  };
}

/** A stored reflection read back: the same checks as a fresh one, minus grounding (it was grounded when made). */
export function readStoredReflection(v: unknown): JournalReflection | null {
  const row = rec(v);
  const s = (x: unknown, max: number) => (typeof x === "string" ? x.trim().slice(0, max) : "");
  const reading = s(row.reading, 2000);
  const needToHear = s(row.needToHear, 2000);
  if (!reading || !needToHear) return null;
  return {
    reading, needToHear,
    emotions: arr(row.emotions).map(rec).map((e) => ({ name: s(e.name, 40), note: s(e.note, 400), quote: s(e.quote, 200) })).filter((e) => e.name && e.note).slice(0, REFLECTION_MAX.emotions),
    perspectives: arr(row.perspectives).map((x) => s(x, 500)).filter(Boolean).slice(0, REFLECTION_MAX.perspectives),
    patterns: arr(row.patterns).map(rec).map((p) => ({ text: s(p.text, 500), days: arr(p.days).map((d) => String(d).slice(0, 10)).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)) }))
      .filter((p) => p.text && p.days.length > 0).slice(0, REFLECTION_MAX.patterns),
    suggestions: arr(row.suggestions).map((x) => s(x, 500)).filter(Boolean).slice(0, REFLECTION_MAX.suggestions),
  };
}

/** The reflection as plain text (copy / save as an entry). */
export function reflectionAsText(r: JournalReflection): string {
  const parts: string[] = [`What I'm hearing\n${r.reading}`];
  if (r.emotions.length) parts.push(`What might be underneath\n${r.emotions.map((e) => `- ${e.name}: ${e.note}`).join("\n")}`);
  if (r.perspectives.length) parts.push(`Another way to look at it\n${r.perspectives.map((p) => `- ${p}`).join("\n")}`);
  if (r.patterns.length) parts.push(`Patterns across your entries\n${r.patterns.map((p) => `- ${p.text}`).join("\n")}`);
  if (r.suggestions.length) parts.push(`Something you might try\n${r.suggestions.map((p) => `- ${p}`).join("\n")}`);
  parts.push(`${REFLECTION_NEED_TO_HEAR}\n${r.needToHear}`);
  return parts.join("\n\n");
}
