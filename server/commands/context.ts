import type { IStorage } from "../storage";

/**
 * Who is acting, said out loud (architectural mandate, requirement 8: "explicit
 * ownership, timezone and account context"). A command reads nothing ambient:
 * not the dashboard scope, not `storage._timezone`, not the request.
 *
 * The door builds this. It is the door's job to turn what it knows — the
 * signed-in user, the request's zone, the scope a form is showing — into these
 * fields; the command's job is to behave the same whichever door called.
 */
export type CommandSource =
  | "form"      // a screen, through the REST API
  | "chat"      // the AI chat's tools
  | "mcp"       // an outside app, through chat's tools
  | "document"  // a reviewed document's actions
  | "import"    // a statement or CSV import
  | "restore"   // a backup being restored (its payment tags are re-pointed afterwards)
  | "system";   // the app's own pipelines (payments, Auto Pay, purchases)

export interface CommandContext {
  storage: IStorage;
  /** IANA zone of the person: "today" is THEIR day. Required — there is no default. */
  timezone: string;
  source: CommandSource;
  /** Names this submission: the same key is the same write (I14). */
  idempotencyKey?: string | null;
}

/** A refusal a door can show as it is: the status a REST door answers with, and words for a person. */
export interface CommandRefusal {
  ok: false;
  status: 400 | 404 | 409;
  error: string;
  issues?: unknown;
}
