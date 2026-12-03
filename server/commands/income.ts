// ─── Income: the one way an income is created ───────────────────────────────
//
// Remediation register F64 (docs/architecture), validated in source
// 2026-12-03. An income row was built in six places — the form's route, chat's
// log_income, the document action executor, the statement import (twice) and
// the backup restore — and they disagreed:
//
//   - only the form's route cleaned unsafe markup out of the name and refused
//     a pay schedule the app does not know ("every blue moon"); chat turned an
//     unknown schedule into a ONE-TIME income without a word, and the document
//     and import doors skipped the insert schema altogether;
//   - a one-time income with no date was stored as it came from the form and
//     the restore, and no total ever counted it: the ledger places a one-time
//     income on its date (shared/income-ledger.ts) and skips one without;
//   - the pay schedule was stored canonical ("biweekly") by some doors and as
//     typed by others, left to the storage layer to repair.
//
// `createIncome` holds what does not depend on the door: the amount is a
// positive number under the ceiling, in whole cents; the name is required and
// cleaned; the schedule is one the app knows, stored canonical; a one-time
// income with no date is received TODAY in the person's zone; the insert
// schema is the last word; the submission's key makes a retry the same row.
// It reads nothing ambient (server/commands/context.ts).
//
// What is still the DOOR's:
//   - pay terms and links (a yearly salary cut into payments, the account it
//     is paid into) — applied to the tags and amount before the call
//     (server/income-sources.ts);
//   - "the same recurring source stated again is updated, not added" (IS4),
//     which only chat applies today (register F64);
//   - who owns it. The door resolves ids and passes them.
import { insertIncomeSchema, toCents, type Income } from "@shared/schema";
import { validateTransactionAmount } from "@shared/quick-add";
import { canonicalIncomeFrequency } from "@shared/obligation-windows";
import { getUserToday } from "@shared/timezone";
import { sanitize, wasSanitized } from "../text-sanitize";
import type { CommandContext, CommandRefusal } from "./context";

export interface CreateIncomeInput {
  /** The source's name ("Acme salary"). */
  description: unknown;
  /** ONE payment, as a number or a number typed as text. */
  amount: unknown;
  category?: unknown;
  /** A pay schedule the app knows ("once", "biweekly", …). Omitted: monthly. */
  frequency?: unknown;
  /** The first pay day, or the day a one-time income arrived. A one-time income with none: today. */
  date?: unknown;
  tags?: unknown;
  /** Owner ids, already resolved by the door. Empty: the storage layer's owner rule applies. */
  linkedProfiles?: string[];
  /** A restore replaying a list: no recent-twin check. */
  allowDuplicate?: boolean;
}

export type CreateIncomeResult =
  | { ok: true; income: Income; /** The same submission was already stored: this is that row. */ replayed: boolean; /** Unsafe markup was removed from the name. */ sanitized: boolean }
  | CommandRefusal;

const refuse = (error: string, issues?: unknown): CommandRefusal => ({ ok: false, status: 400, error, ...(issues ? { issues } : {}) });
const blank = (v: unknown) => v === undefined || v === null || v === "";

export async function createIncome(ctx: CommandContext, input: CreateIncomeInput): Promise<CreateIncomeResult> {
  if (!ctx.timezone) throw new Error("createIncome: the context has no timezone");

  if (typeof input.description !== "string" || !input.description.trim()) return refuse("description is required");
  const sanitized = wasSanitized(input.description);
  const description = sanitize(input.description);
  if (!description) return refuse("description is required");

  // An amount is a number or a number typed as text. Number([5]) is 5 and
  // Number(true) is 1: a list or a switch is not an amount.
  if (blank(input.amount)) return refuse("amount is required");
  if (typeof input.amount !== "number" && typeof input.amount !== "string") return refuse("amount must be a number");
  const raw = typeof input.amount === "number" ? input.amount : Number(input.amount);
  const amountError = validateTransactionAmount(raw);
  if (amountError) return refuse(amountError);
  const amount = toCents(raw);

  let frequency = "monthly";
  if (input.frequency !== undefined && input.frequency !== null) {
    if (typeof input.frequency !== "string") return refuse("frequency must be a string");
    if (!input.frequency.trim()) return refuse("frequency must not be empty");
    const known = canonicalIncomeFrequency(input.frequency);
    if (!known) return refuse(`Unknown frequency "${input.frequency}" — use once, daily, weekly, biweekly, monthly, quarterly or yearly`);
    frequency = known;
  }

  // A one-time income is counted on its date; with none it would be counted nowhere.
  const date = blank(input.date) ? (frequency === "once" ? getUserToday(ctx.timezone) : undefined) : input.date;

  const candidate: Record<string, unknown> = {
    description, amount, frequency,
    category: blank(input.category) ? "salary" : input.category,
    ...(date !== undefined ? { date } : {}),
    // What was sent is validated, never dropped: a `tags` that is not a list is refused by the schema.
    tags: input.tags ?? [],
    linkedProfiles: input.linkedProfiles ?? [],
  };
  const parsed = insertIncomeSchema.safeParse(candidate);
  if (!parsed.success) return refuse(parsed.error.issues[0]?.message || "Validation failed", parsed.error.issues);

  const write: Record<string, unknown> = { ...parsed.data };
  if (ctx.idempotencyKey) write.__requestId = ctx.idempotencyKey;
  if (input.allowDuplicate === true) write.__allowDuplicate = true;
  const row: any = await ctx.storage.createIncome(write as any);
  const replayed = row?.__replayed === true;
  if (row && "__replayed" in row) delete row.__replayed;
  return { ok: true, income: row as Income, replayed, sanitized };
}
