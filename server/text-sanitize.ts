// The one text cleaner for what a person typed (moved out of server/routes.ts so
// the command services clean text the same way every door does).
//
// Only actual injection vectors are stripped; legitimate characters like & < >
// are kept, not encoded.

export function sanitize(input: unknown, max = 10000): string {
  // A non-string (an array or object where a title was expected) is not
  // text to clean; returning "" lets the schema reject it as empty instead
  // of `.replace` throwing halfway through the handler (a 500).
  if (typeof input !== "string") return "";
  return input
    .replace(/javascript:/gi, '')
    .replace(/on\w+\s*=/gi, '')
    .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<iframe[^>]*>[\s\S]*?<\/iframe>/gi, '')
    .replace(/<object[^>]*>[\s\S]*?<\/object>/gi, '')
    .replace(/<embed[^>]*>/gi, '')
    .replace(/<link[^>]*>/gi, '')
    .replace(/data:text\/html/gi, '')
    .replace(/vbscript:/gi, '')
    .trim()
    .slice(0, max);
}

/**
 * True when `sanitize()` would actually REMOVE something from `input` (not
 * merely trim it), so the caller can tell the person their text was altered
 * instead of changing it silently.
 */
export function wasSanitized(input: string): boolean {
  return typeof input === "string" && sanitize(input) !== input.trim().slice(0, 10000);
}

/** The one message the UI shows when input was altered for safety. */
export const SANITIZE_NOTICE = "Some unsafe formatting was removed from your text.";
