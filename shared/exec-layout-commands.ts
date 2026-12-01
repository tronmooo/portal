// shared/exec-layout-commands.ts — "make Money large", "move Tasks to the top",
// "hide Habits", said to the Executive AI Builder.
//
// Owner, 2026-12-01: "you should be able to say large medium small and you
// should be able to move it around." A sentence about the cards the user
// ALREADY has is read by fixed rules — never a model — into layout actions
// that the Customize dialog applies to its DRAFT (nothing is written until
// Save, Rule 3). What the rules do not recognise is left over (`rest`) for the
// card builder. A phrase that names no existing card is never guessed: the
// clause stays in `rest`.
//
// Pure. Pinned by tests/exec-layout-commands.test.ts.

import {
  EXEC_CARD_IDS, execCardTitle, isExecCardVisible, moveExecCardAmong, orderedExecCards,
  setExecCardSize, setExecCardVisible, widgetCardId,
  type BuiltInCardId, type ExecCardId, type ExecCardPrefs, type ExecCardSize,
} from "./exec-card-prefs";

export type LayoutAction =
  | { kind: "size"; card: ExecCardId; size: ExecCardSize }
  | { kind: "move"; card: ExecCardId; to: "top" | "bottom" | -1 | 1 }
  | { kind: "show"; card: ExecCardId }
  | { kind: "hide"; card: ExecCardId };

/** What each built-in card answers to, as a WHOLE phrase. */
const BUILTIN_NAMES: Record<BuiltInCardId, RegExp> = {
  attention: /^(?:needs? attention|attention|alerts?)$/,
  tasks: /^(?:tasks?|to-?dos?|to-?do list)$/,
  schedule: /^(?:timeline|schedule|calendar|upcoming|events?)$/,
  money: /^(?:money|finances?|net worth|cash ?flow|assets?(?: and debts?)?|debts?|finance)$/,
  habits: /^(?:habits?)$/,
  documents: /^(?:documents?|docs|files)$/,
  wellness: /^(?:wellness|health|vitals)$/,
  activity: /^(?:recent activity|activity)$/,
};

const SIZE_WORDS: Array<[RegExp, ExecCardSize]> = [
  [/^(?:large|big|bigger|biggest|huge|full(?:[- ]width)?|wide|wider|full row)$/, "large"],
  [/^(?:medium|normal|regular|half(?:[- ]width)?|mid)$/, "medium"],
  [/^(?:small|smaller|smallest|tiny|compact|little|mini)$/, "small"],
];
const SIZE_WORD = "large|big|bigger|biggest|huge|full[- ]width|full row|full|wide|wider|medium|normal|regular|half[- ]width|half|mid|small|smaller|smallest|tiny|compact|little|mini";

function sizeOf(word: string): ExecCardSize | null {
  const w = word.toLowerCase().trim();
  return SIZE_WORDS.find(([re]) => re.test(w))?.[1] ?? null;
}

/** A size word anywhere in a request for a NEW card ("a large card of my pets"). */
export function sizeWordIn(text: string): ExecCardSize | null {
  const m = String(text ?? "").match(new RegExp(`\\b(${SIZE_WORD})\\b(?=\\s+(?:card|widget|tile|bubble|one|box)\\b)|\\b(?:make it|size|as a)\\s+(${SIZE_WORD})\\b`, "i"));
  return m ? sizeOf(m[1] || m[2]) : null;
}

/** "the Money card" → "money". */
function cleanPhrase(raw: string): string {
  return raw.toLowerCase()
    .replace(/["“”'’]/g, (c) => (c === "'" || c === "’" ? "'" : ""))
    .replace(/^(?:the|my|a|an|our)\s+/, "")
    .replace(/\s+(?:card|widget|tile|bubble|box|section|one)s?$/, "")
    .replace(/^(?:the|my)\s+/, "")
    .trim();
}

/** The card a phrase names, or null. A custom card by its title; a built-in by its name. */
export function findCard(phrase: string, prefs: ExecCardPrefs): ExecCardId | null {
  const p = cleanPhrase(phrase);
  if (p.length < 2) return null;
  const exact = prefs.widgets.find((w) => w.title.toLowerCase() === p);
  if (exact) return widgetCardId(exact.id);
  for (const id of EXEC_CARD_IDS) if (BUILTIN_NAMES[id].test(p)) return id;
  // A custom card's title containing the whole phrase ("calories" → "Calories Burned").
  if (p.length >= 4) {
    const partial = prefs.widgets.filter((w) => w.title.toLowerCase().includes(p));
    if (partial.length === 1) return widgetCardId(partial[0].id);
  }
  return null;
}

/** Between clauses: punctuation, "and", "then". Captured, so the words that
 *  stay for the builder keep their own joins ("my sleep and weight"). */
const SEP = /(\s*(?:[.;!]+|,|\band\b|\bthen\b)\s*)/i;

const SIZE_RE = new RegExp(`^(?:please\\s+)?(?:make|set|change|resize|turn)\\s+(.+?)\\s+(?:to\\s+|into\\s+)?(?:be\\s+)?(?:a\\s+|the\\s+)?(${SIZE_WORD})(?:\\s+(?:size|card|one))?$`, "i");
const MOVE_RE = /^(?:please\s+)?(?:move|put|bring|place)\s+(.+?)\s+(?:to\s+the\s+|at\s+the\s+|on\s+|to\s+)?(top|first|start|beginning|front|bottom|last|end|up|down|higher|lower|earlier|later)(?:\s+of\s+(?:the\s+)?(?:dashboard|page|screen|list|grid))?(?:\s+(?:one|a)\s+(?:spot|place))?$/i;
const HIDE_RE = /^(?:please\s+)?(?:hide|remove|take off|get rid of)\s+(.+?)(?:\s+from\s+(?:the\s+|my\s+)?(?:dashboard|page|screen))?$/i;
const SHOW_RE = /^(?:please\s+)?(?:show|unhide|display|bring back)\s+(.+?)(?:\s+on\s+(?:the\s+|my\s+)?(?:dashboard|page|screen))?(?:\s+again)?$/i;

/**
 * Read layout commands out of a sentence. Clauses the rules understand become
 * actions; everything else is `rest` (for the card builder), in order.
 */
export function parseLayoutCommands(text: string, prefs: ExecCardPrefs): { actions: LayoutAction[]; rest: string } {
  const parts = String(text ?? "").replace(/\s+/g, " ").trim().split(SEP);
  const actions: LayoutAction[] = [];
  const kept: string[] = [];
  for (let i = 0; i < parts.length; i += 2) {
    const c = parts[i].trim();
    const sep = i > 0 ? parts[i - 1] : "";
    if (!c) { if (kept.length) kept.push(sep); continue; }
    let m: RegExpMatchArray | null;
    let did = false;
    if ((m = c.match(SIZE_RE))) {
      const card = findCard(m[1], prefs);
      const size = sizeOf(m[2]);
      if (card && size) { actions.push({ kind: "size", card, size }); did = true; }
    } else if ((m = c.match(MOVE_RE))) {
      const card = findCard(m[1], prefs);
      const w = m[2].toLowerCase();
      const to = /top|first|start|beginning|front/.test(w) ? "top" as const
        : /bottom|last|end/.test(w) ? "bottom" as const
        : /up|higher|earlier/.test(w) ? -1 as const : 1 as const;
      if (card) { actions.push({ kind: "move", card, to }); did = true; }
    } else if ((m = c.match(HIDE_RE))) {
      const card = findCard(m[1], prefs);
      if (card) { actions.push({ kind: "hide", card }); did = true; }
    } else if ((m = c.match(SHOW_RE))) {
      // "show my spending on groceries" names no card: it is a card request.
      const card = findCard(m[1], prefs);
      if (card) { actions.push({ kind: "show", card }); did = true; }
    }
    if (!did) kept.push(kept.length ? sep : "", c);
  }
  const rest = kept.join("").replace(/^[\s,.;!]+|[\s,.;!]+$/g, "").replace(/^(?:and|then)\s+/i, "").replace(/\s+(?:and|then)$/i, "");
  return { actions, rest };
}

/** The cards on screen, in order — what "up", "down", "top" are counted among. */
export function shownExecCards(prefs: ExecCardPrefs): ExecCardId[] {
  return orderedExecCards(prefs).filter((id) => isExecCardVisible(prefs, id));
}

/** Apply actions to a layout; each one also says, in words, what it did. */
export function applyLayoutActions(prefs: ExecCardPrefs, actions: readonly LayoutAction[]): { prefs: ExecCardPrefs; done: string[] } {
  let next = prefs;
  const done: string[] = [];
  for (const a of actions) {
    const title = execCardTitle(next, a.card);
    if (a.kind === "size") {
      next = setExecCardSize(next, a.card, a.size);
      done.push(`${title} is now ${a.size}`);
    } else if (a.kind === "show") {
      if (!isExecCardVisible(next, a.card)) next = setExecCardVisible(next, a.card, true);
      done.push(`${title} is shown`);
    } else if (a.kind === "hide") {
      if (isExecCardVisible(next, a.card)) next = setExecCardVisible(next, a.card, false);
      done.push(`${title} is hidden (it stays under the grid, one tap away)`);
    } else {
      // A hidden card asked to move is shown first, so the move can be seen.
      if (!isExecCardVisible(next, a.card)) next = setExecCardVisible(next, a.card, true);
      next = moveExecCardAmong(next, a.card, a.to, shownExecCards(next));
      done.push(`${title} moved ${a.to === "top" ? "to the top" : a.to === "bottom" ? "to the bottom" : a.to === -1 ? "up" : "down"}`);
    }
  }
  return { prefs: next, done };
}

/**
 * Built-in cards a card REQUEST is really about: net worth, cash flow and
 * assets-and-debt are the Money card (no custom card can draw them); expiring
 * documents and alerts are Needs Attention. The builder shows those cards
 * instead of inventing a list that cannot hold the figure.
 */
export function builtinCardsMentioned(text: string): BuiltInCardId[] {
  const t = String(text ?? "").toLowerCase();
  const out: BuiltInCardId[] = [];
  if (/\bnet ?worth\b|\bcash ?flow\b|\bassets? and (?:debts?|liabilities)\b|\bwhat i own and owe\b/.test(t)) out.push("money");
  if (/\bneeds? attention\b|\bexpir(?:ing|ed|ations?)\b|\balerts?\b/.test(t)) out.push("attention");
  return out;
}
