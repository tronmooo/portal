// ─── Task: the one way a task is created ────────────────────────────────────
//
// Remediation register F61 (docs/architecture), validated in source 2026-12-03.
// A task was built in five places — the form's route, chat's create_task, the
// follow-ups of a confirmed document, the document action executor and the
// backup restore — and they disagreed:
//
//   - only the form's route cleaned unsafe markup out of the title and
//     description, and only it said when it had;
//   - the two document doors and the restore skipped the insert schema;
//   - only chat pinned a monthly or yearly series to its start day
//     (`ranchor:`), so the same repeating task made on a screen could drift
//     (Jan 31 → Feb 28 → Mar 28) where chat's would not;
//   - a clock time was normalised by chat alone, and one chat could not read
//     was dropped without a word while the form refused it.
//
// `createTask` holds what does not depend on the door: a title is required
// and cleaned; the description is cleaned; a clock time is read or refused; a
// monthly or yearly series with a start date is anchored to its day; the
// insert schema is the last word. It reads nothing ambient
// (server/commands/context.ts).
//
// Whether it repeats a task already on the list is ONE rule too
// (shared/task-duplicate.ts): the same title for the same owner on the same
// day (or with no day on either) is that task, and nothing is written — the
// answer carries the existing task, which each door words its own way (the
// form a 409, chat "already on your list", a document "already exists"). A
// task that only looks alike is created and the answer names what it looks
// like (`similarTo`). The one case a door still chooses is `ifUnclear` — the
// same title where only one of the two has a day — because the owner has not
// ruled on it (register F61): the form and documents create, chat declines.
import { insertTaskSchema, type Task } from "@shared/schema";
import { normalizeClockTime } from "@shared/timezone";
import { parseRecurrence, withAnchorDay, isRecurring } from "@shared/recurrence";
import { findTaskDuplicate, type TaskDuplicateTier } from "@shared/task-duplicate";
import { sanitize, wasSanitized } from "../text-sanitize";
import type { CommandContext, CommandRefusal } from "./context";

export interface CreateTaskInput {
  title: unknown;
  description?: unknown;
  priority?: unknown;
  status?: unknown;
  /** YYYY-MM-DD, or absent for an undated task. */
  dueDate?: unknown;
  /** A clock time in any form a person writes ("3pm", "15:30"); one that cannot be read is refused. */
  dueTime?: unknown;
  tags?: unknown;
  /** Owner ids, already resolved by the door. Empty: the storage layer's owner rule applies. */
  linkedProfiles?: string[];
  /** The person confirmed this is a second task, or the door is replaying a list (a restore): no duplicate check. */
  allowDuplicate?: boolean;
  /** The same title where only one of the two tasks has a day. Default: create it and name the other. */
  ifUnclear?: "create" | "decline";
  /** A restore only: when the task being restored was completed. */
  completedAt?: string;
}

export type ValidatedTask = { title: string; description?: string; status?: string; priority: string; dueDate?: string; dueTime?: string; tags: string[]; linkedProfiles: string[] };

export type CreateTaskResult =
  | { ok: true; task: Task; /** Unsafe markup was removed from the text. */ sanitized: boolean; /** An open task this one resembles; it was created all the same. */ similarTo?: Task }
  | (CommandRefusal & { duplicate?: false })
  /** Nothing was written: this task is already on the list. */
  | { ok: false; status: 409; error: string; duplicate: true; tier: TaskDuplicateTier; existing: Task; existingId: string };

const refuse = (error: string, issues?: unknown): CommandRefusal => ({ ok: false, status: 400, error, ...(issues ? { issues } : {}) });
const blank = (v: unknown) => v === undefined || v === null || v === "";

export async function createTask(ctx: CommandContext, input: CreateTaskInput): Promise<CreateTaskResult> {
  if (!ctx.timezone) throw new Error("createTask: the context has no timezone");

  if (typeof input.title !== "string" || !input.title.trim()) return refuse("Task title required");
  const rawDescription = typeof input.description === "string" && input.description ? input.description : undefined;
  const sanitized = wasSanitized(input.title) || (!!rawDescription && wasSanitized(rawDescription));
  const title = sanitize(input.title);
  if (!title) return refuse("Task title required");
  const description = rawDescription ? sanitize(rawDescription) : undefined;

  // A clock time is stored as HH:MM. One that cannot be read is refused: the
  // command never drops what it was sent, and never guesses midnight. (Chat
  // reads the model's word for the time itself and says when it could not.)
  const dueTime = blank(input.dueTime) ? undefined : normalizeClockTime(input.dueTime) ?? undefined;
  if (!blank(input.dueTime) && !dueTime) return refuse("Time must be a clock time like 15:30");

  // A monthly or yearly series is pinned to its start day here, the one moment
  // the start is known, so later dates clamp (Jan 31 → Feb 28 → Mar 31).
  // What was sent is validated, never dropped: a `tags` that is not a list is refused by the schema.
  let tags: unknown = Array.isArray(input.tags) ? [...input.tags] : input.tags ?? [];
  const dueDay = typeof input.dueDate === "string" ? input.dueDate.slice(0, 10) : "";
  if (Array.isArray(tags) && tags.every((t) => typeof t === "string") && isRecurring(tags as string[]) && dueDay && !(tags as string[]).some((t) => t.startsWith("ranchor:"))) {
    const anchored = withAnchorDay(parseRecurrence(tags as string[]), dueDay);
    if (anchored.anchorDay != null) (tags as string[]).push(`ranchor:${anchored.anchorDay}`);
  }

  const candidate: Record<string, unknown> = {
    title,
    ...(description ? { description } : {}),
    ...(blank(input.status) ? {} : { status: input.status }),
    priority: blank(input.priority) ? "medium" : input.priority,
    ...(blank(input.dueDate) ? {} : { dueDate: input.dueDate }),
    ...(dueTime ? { dueTime } : {}),
    tags,
    linkedProfiles: input.linkedProfiles ?? [],
  };
  const parsed = insertTaskSchema.safeParse(candidate);
  if (!parsed.success) return refuse(parsed.error.issues[0]?.message || "Validation failed", parsed.error.issues);
  const data = parsed.data as ValidatedTask;

  // The one duplicate rule. Both reads throw when they fail: a list that could
  // not be read is never "no duplicates".
  let similarTo: Task | undefined;
  if (input.allowDuplicate !== true) {
    const [tasks, self] = await Promise.all([ctx.storage.getTasks(), ctx.storage.getSelfProfile()]);
    const verdict = findTaskDuplicate(data, tasks, { selfId: self?.id ?? null });
    const found = verdict.existing as Task | null;
    if (found && (verdict.tier === "same" || (verdict.tier === "unclear" && input.ifUnclear === "decline"))) {
      const when = verdict.tier === "same" && data.dueDate ? " for that day" : "";
      return { ok: false, status: 409, error: `A task "${found.title}" already exists${when}`, duplicate: true, tier: verdict.tier, existing: found, existingId: found.id };
    }
    if (found) similarTo = found;
  }

  const write: Record<string, unknown> = { ...data };
  if (input.allowDuplicate === true) write.__allowDuplicate = true;
  if (ctx.source === "restore" && typeof input.completedAt === "string" && input.completedAt) write.completedAt = input.completedAt;
  const task = await ctx.storage.createTask(write as any);
  return { ok: true, task, sanitized, ...(similarTo ? { similarTo } : {}) };
}
