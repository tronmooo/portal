// ─── Expense: the one way an expense a person reports is created ────────────
//
// Remediation register F62 (docs/architecture). An expense a person reports
// used to be built in five places (the form's route, chat's create_expense,
// the document action executor, chat's confirm-extraction and the upload's
// auto-expense), each validating and shaping the row itself:
//
//   - only the form's route cleaned unsafe markup out of the description and
//     vendor, and only it told the person when it had;
//   - only the form's route dropped a `payment:` tag that named no payment
//     (D282: only the payment pipeline may mark an expense as a bill payment);
//   - the document doors skipped the insert schema altogether;
//   - "today" for an expense with no date came from four different places.
//
// `createExpense` holds what does not depend on the door: the amount is a
// positive number under the ceiling, in whole cents; the text is cleaned; the
// category is canonical; the date is a real day and defaults to TODAY in the
// person's zone; a payment tag is only kept when its payment exists; the
// insert schema is the last word; the submission's key makes a retry the same
// row. It reads nothing ambient (server/commands/context.ts).
//
// What is still the DOOR's, on purpose, until the owner rules on it:
//   - how a category is CHOSEN when none was given (the form asks a model, chat
//     matches keywords and the owner's type, a document uses what it extracted);
//   - who owns it (a form's scope, chat's reading of the words, a document's
//     target). The door resolves ids and passes them; it never passes a name.
import { insertExpenseSchema, toCents, type Expense } from "@shared/schema";
import { validateTransactionAmount } from "@shared/quick-add";
import { canonicalExpenseCategory } from "@shared/category-canon";
import { getUserToday } from "@shared/timezone";
import { sanitize, wasSanitized } from "../text-sanitize";
import { stripDanglingPaymentTags } from "../liability-payments";
import type { CommandContext, CommandRefusal } from "./context";

export interface CreateExpenseInput {
  amount: unknown;
  description: unknown;
  category?: unknown;
  vendor?: unknown;
  /** YYYY-MM-DD (or anything Date can read). Omitted: today in ctx.timezone. */
  date?: unknown;
  tags?: unknown;
  /** Owner ids, already resolved by the door. Empty: the storage layer's owner rule applies. */
  linkedProfiles?: string[];
  isRecurring?: boolean;
  /** Where the row says it came from ("manual", "chat", …). */
  recordSource?: string;
}

export type CreateExpenseResult =
  | { ok: true; expense: Expense; /** The same submission was already stored: this is that row. */ replayed: boolean; /** Unsafe markup was removed from the text. */ sanitized: boolean }
  | CommandRefusal;

const refuse = (error: string, issues?: unknown): CommandRefusal => ({ ok: false, status: 400, error, ...(issues ? { issues } : {}) });

export async function createExpense(ctx: CommandContext, input: CreateExpenseInput): Promise<CreateExpenseResult> {
  if (!ctx.timezone) throw new Error("createExpense: the context has no timezone");

  // Amount: a number, positive, under the ceiling, stored in whole cents.
  if (typeof input.amount !== "number" || !Number.isFinite(input.amount) || input.amount <= 0) return refuse("Positive amount required");
  const amountError = validateTransactionAmount(input.amount);
  if (amountError) return refuse(amountError);
  const amount = toCents(input.amount);

  // Text: required, and cleaned the same way for every door.
  if (typeof input.description !== "string" || !input.description.trim()) return refuse("Description required");
  const rawVendor = typeof input.vendor === "string" && input.vendor.trim() ? input.vendor : undefined;
  const sanitized = wasSanitized(input.description) || (!!rawVendor && wasSanitized(rawVendor));
  const description = sanitize(input.description);
  if (!description) return refuse("Description required");
  const vendor = rawVendor ? sanitize(rawVendor) || undefined : undefined;

  // Date: a real day, or today for the person.
  let date: string;
  if (input.date === undefined || input.date === null || input.date === "") {
    date = getUserToday(ctx.timezone);
  } else {
    if (typeof input.date !== "string" || isNaN(new Date(input.date).getTime())) return refuse("Date must be a valid date");
    date = input.date;
  }

  const candidate: Record<string, unknown> = {
    amount, description, date,
    category: canonicalExpenseCategory(input.category === undefined || input.category === null || input.category === "" ? "general" : input.category),
    ...(vendor ? { vendor } : {}),
    // What was sent is validated, never dropped: a `tags` that is not a list is refused by the schema.
    tags: input.tags ?? [],
    ...(input.linkedProfiles !== undefined && input.linkedProfiles !== null ? { linkedProfiles: input.linkedProfiles } : {}),
    ...(input.isRecurring ? { isRecurring: true } : {}),
  };
  const parsed = insertExpenseSchema.safeParse(candidate);
  if (!parsed.success) return refuse(parsed.error.issues[0]?.message || "Validation failed", parsed.error.issues);
  const data: any = parsed.data;
  // The schema keeps only an expense's own fields; where the row says it came from rides beside them.
  if (input.recordSource) data.source = input.recordSource;

  // Only the payment pipeline may mark an expense as a bill payment (D282): a
  // tag naming a payment that does not exist is dropped. The app's own
  // pipelines write those tags for payments they are creating, so they pass.
  // A restore keeps them too: it re-points each tag at the restored payment
  // once the payments are back.
  if (ctx.source !== "system" && ctx.source !== "restore" && Array.isArray(data.tags)) data.tags = await stripDanglingPaymentTags(ctx.storage, data.tags);

  const row: any = await ctx.storage.createExpense(ctx.idempotencyKey ? { ...data, __requestId: ctx.idempotencyKey } : data);
  const replayed = row?.__replayed === true;
  if (row && "__replayed" in row) delete row.__replayed;
  return { ok: true, expense: row as Expense, replayed, sanitized };
}
