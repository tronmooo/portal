// Finding the control a step names when Playwright's own locators (role and
// name, label, placeholder, text, test id) find nothing visible: the page's
// visible controls are listed and scored against what the plan said. A weak
// match is refused, never clicked: a wrong click records a wrong tutorial.
import type { StepTarget } from "./plan";

export interface InventoryItem {
  idx: number;
  role: string;
  name: string;
  testId?: string;
  placeholder?: string;
}

export const MIN_MATCH = 0.6;

export function norm(s: string): string {
  return s.toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9]+/g, " ").trim();
}

function tokens(s: string): string[] {
  return norm(s).split(" ").filter(Boolean);
}

/** 0..1: exact 1, containment by length ratio, else token overlap (Dice). */
export function similarity(a: string, b: string): number {
  const x = norm(a), y = norm(b);
  if (!x || !y) return 0;
  if (x === y) return 1;
  if (x.includes(y) || y.includes(x)) return 0.7 + 0.3 * (Math.min(x.length, y.length) / Math.max(x.length, y.length));
  const tx = tokens(a), ty = new Set(tokens(b));
  const shared = tx.filter((t) => ty.has(t)).length;
  return (2 * shared) / (tx.length + ty.size);
}

export function bestInventoryMatch(target: StepTarget, items: InventoryItem[]): { item: InventoryItem; score: number } | null {
  const wanted = [target.name, target.label, target.text, target.placeholder].filter((s): s is string => !!s);
  let best: { item: InventoryItem; score: number } | null = null;
  for (const it of items) {
    let score = 0;
    if (target.testId && it.testId === target.testId) score = 1;
    for (const w of wanted) {
      score = Math.max(score, similarity(w, it.name), it.placeholder ? similarity(w, it.placeholder) : 0);
    }
    if (target.role && it.role === target.role) score = Math.min(1, score + 0.05);
    else if (target.role && score < 1) score -= 0.05;
    if (!best || score > best.score) best = { item: it, score };
  }
  return best && best.score >= MIN_MATCH ? best : null;
}
