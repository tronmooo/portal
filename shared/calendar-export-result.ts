/**
 * Did the calendar tool say the event was created?
 *
 * The export used to mark an event "exported" whatever came back: output that
 * was not JSON became `{}`, and an answer carrying an error was passed along
 * beside `exported: true` (found 2026-11-30). The tool's answer is accepted
 * only when it is a JSON object that reports no failure. Returns why not, or
 * null when it succeeded.
 */
export function calendarExportFailure(stdout: unknown): { reason: string } | null {
  let parsed: unknown;
  try { parsed = JSON.parse(String(stdout ?? "")); } catch { return { reason: "the calendar service gave an unreadable answer" }; }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { reason: "the calendar service gave an unreadable answer" };
  const r = parsed as Record<string, unknown>;
  const said = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim().slice(0, 200) : "");
  if (r.error) return { reason: said(r.error) || said((r.error as any)?.message) || "the calendar service reported an error" };
  if (Array.isArray(r.errors) && r.errors.length > 0) return { reason: said(r.errors[0]) || said((r.errors[0] as any)?.message) || "the calendar service reported an error" };
  if (r.ok === false || r.success === false) return { reason: said(r.message) || "the calendar service reported a failure" };
  if (typeof r.status === "string" && /^(error|failed|failure)$/i.test(r.status)) return { reason: said(r.message) || "the calendar service reported a failure" };
  if (r.isError === true) return { reason: said(r.message) || "the calendar service reported an error" };
  return null;
}
