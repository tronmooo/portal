// ── Net-worth change: small date helpers ─────────────────────────────────────
// The change in net worth itself — this month, every graph range, the dollar
// and percent figures, "Insufficient history" — is computed in ONE place:
// shared/net-worth-history.ts (`change`, `rangeChanges`), from the records,
// by the server (financeSnapshot.netWorthChange, GET /api/net-worth/history).
//
// What used to live here compared stored snapshot rows (corrected for items
// entered after the row). A row is what was ENTERED that day, so that
// comparison mixed real changes with bookkeeping: re-entered records read
// "▼75.0% this month" (2026-11-30), a long-owned house entered today read as
// growth. It is gone; only these helpers remain.

import { addDays } from "./timezone";

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

const ACQUISITION_KEYS = ["purchaseDate", "purchase_date", "acquiredDate", "acquired_date", "acquisitionDate", "acquisition_date", "dateAcquired", "date_acquired", "closingDate", "closing_date"];

/** The day an asset was actually acquired, from the usual field spellings (top level or nested). */
export function acquisitionDateOf(fields: any): string | null {
  if (!fields || typeof fields !== "object") return null;
  const groups = [fields, fields.vehicle, fields.vehicles, fields.housing, fields.other, fields.finance, fields.investment];
  for (const g of groups) {
    if (!g || typeof g !== "object") continue;
    for (const k of ACQUISITION_KEYS) {
      const d = String(g[k] ?? "").slice(0, 10);
      if (DAY_RE.test(d)) return d;
    }
  }
  return null;
}

/** The 1st of the month `todayISO` falls in. */
export function monthStartOf(todayISO: string): string {
  return `${todayISO.slice(0, 7)}-01`;
}

/** The last day of the month before `todayISO`'s — the monthly baseline's day. */
export function previousMonthEnd(todayISO: string): string {
  return addDays(monthStartOf(todayISO), -1);
}
