// ─── Is this the task that is already on the list? ──────────────────────────
//
// Remediation register F61 (second half). Four rules used to answer this, one
// per door, and they disagreed (validated in source 2026-12-03):
//
//   form      shared/domain/dedup: title similarity 0.75, an owner unknown on
//             either side was "do not block" — so the same undated task made
//             twice with no owner on the request was created twice;
//   chat      its own normalised-title / 0.8 token match, an owner missing on
//             either side matched anyone, a dated task was "the same" as an
//             undated one of that title;
//   documents exact title + date over EVERY task: another person's task, or
//             one finished long ago, stopped a new one from being created;
//   storage   the same title and day within a few minutes (a retry).
//
// This is the one rule. Only open tasks are compared. A task with no owner is
// the account holder's (as the storage layer files it), so two owners are
// compared as they will be stored. The command (server/commands/task.ts) is
// its only caller; the storage layer's recent-twin check stays as protection
// against the same REQUEST arriving twice, not as a second opinion.
import { normalizeText, tokenSimilarity, tokensOf } from "./domain/dedup";

/** How alike two titles must be to be the same title / a similar one. */
export const SAME_TITLE = 0.8;
export const SIMILAR_TITLE = 0.5;

export type TaskDuplicateTier =
  /** Same title, same owner, same day (or neither has a day): one task. */
  | "same"
  /** Same title and owner, but only one of them has a day: the person may be dating the task they have. */
  | "unclear"
  /** Looks alike (a similar title that day, or the same title a day apart): two tasks, worth a word. */
  | "similar"
  | "none";

export interface TaskForDuplicate {
  id?: string;
  title?: string | null;
  dueDate?: string | null;
  linkedProfiles?: readonly string[] | null;
  status?: string | null;
  deletedAt?: unknown;
}

export interface TaskDuplicateVerdict<T> { tier: TaskDuplicateTier; existing: T | null }

const RANK: Record<TaskDuplicateTier, number> = { same: 3, unclear: 2, similar: 1, none: 0 };
const dayOf = (v: unknown): string => (typeof v === "string" && /^\d{4}-\d{2}-\d{2}/.test(v) ? v.slice(0, 10) : "");

function daysBetween(a: string, b: string): number {
  const at = (d: string) => Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10));
  return Math.abs(at(a) - at(b)) / 86_400_000;
}

/** 1 for the same title, down to 0. Titles made only of filler words are compared as written. */
export function titleLikeness(a: unknown, b: unknown): number {
  if (tokensOf(a).length === 0 || tokensOf(b).length === 0) return normalizeText(a) === normalizeText(b) && normalizeText(a) !== "" ? 1 : 0;
  return tokenSimilarity(a, b);
}

function owners(list: readonly string[] | null | undefined, selfId: string | null): string[] {
  const ids = (list || []).filter((x): x is string => typeof x === "string" && !!x);
  return ids.length === 0 && selfId ? [selfId] : ids;
}

/**
 * The open task `candidate` would repeat, if any, and how sure that is.
 * `selfId` is the account holder's profile: the owner of a task that names none.
 */
export function findTaskDuplicate<T extends TaskForDuplicate>(
  candidate: { title: string; dueDate?: string | null; linkedProfiles?: readonly string[] | null },
  tasks: readonly T[],
  opts: { selfId: string | null },
): TaskDuplicateVerdict<T> {
  const mine = owners(candidate.linkedProfiles, opts.selfId);
  const day = dayOf(candidate.dueDate);
  let best: TaskDuplicateVerdict<T> = { tier: "none", existing: null };
  for (const t of tasks) {
    if (!t || t.deletedAt || String(t.status || "") === "done") continue;
    const theirs = owners(t.linkedProfiles, opts.selfId);
    // With no account holder known, an owner missing on one side cannot be compared: it does not separate them.
    if (mine.length > 0 && theirs.length > 0 && !mine.some((id) => theirs.includes(id))) continue;
    const likeness = titleLikeness(candidate.title, t.title);
    if (likeness < SIMILAR_TITLE) continue;
    const theirDay = dayOf(t.dueDate);
    const sameDay = day === theirDay; // both undated counts
    let tier: TaskDuplicateTier = "none";
    if (likeness >= SAME_TITLE) {
      if (sameDay) tier = "same";
      else if (!day || !theirDay) tier = "unclear";
      else if (daysBetween(day, theirDay) <= 1) tier = "similar";
    } else if (sameDay) tier = "similar";
    if (RANK[tier] > RANK[best.tier]) best = { tier, existing: t };
    if (best.tier === "same") break;
  }
  return best;
}
