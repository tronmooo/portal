// Reading the server's net-worth history (GET /api/net-worth/history) and its
// changes. Every figure is the server's (shared/net-worth-history, one
// computation); this file only reads the payload and words a change. No
// screen computes a net-worth change of its own.
import type { NetWorthChangeResult, NetWorthChanges, NetWorthPoint } from "@shared/net-worth-history";
import { breakdownParts, INSUFFICIENT_HISTORY_LABEL } from "@shared/net-worth-history";

export interface NetWorthHistoryView {
  /** Oldest → newest. */
  points: NetWorthPoint[];
  /** Null when the payload carried none (an answer cached before 2026-12-01). */
  changes: NetWorthChanges | null;
  today: string | null;
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** The payload as a view. Undefined while it has not loaded. */
export function readNetWorthHistory(data: unknown): NetWorthHistoryView | undefined {
  if (data == null) return undefined;
  const obj: any = data;
  const rawRows: any[] = Array.isArray(obj) ? obj : Array.isArray(obj?.rows) ? obj.rows : [];
  const points: NetWorthPoint[] = rawRows
    .map((r: any) => ({
      snapshotDate: String(r?.snapshotDate ?? r?.snapshot_date ?? "").slice(0, 10),
      netWorth: Number(r?.netWorth ?? r?.net_worth),
      assetsTotal: Number(r?.assetsTotal ?? r?.assets_total ?? 0),
      liabilitiesTotal: Number(r?.liabilitiesTotal ?? r?.liabilities_total ?? 0),
      assumedShare: Number(r?.assumedShare ?? 0),
      status: r?.status === "insufficient-history" ? "insufficient-history" as const : "ok" as const,
    }))
    .filter((r) => DAY.test(r.snapshotDate) && Number.isFinite(r.netWorth))
    .sort((a, b) => a.snapshotDate.localeCompare(b.snapshotDate));
  const changes = !Array.isArray(obj) && obj?.changes && typeof obj.changes === "object" ? obj.changes as NetWorthChanges : null;
  return { points, changes, today: typeof obj?.today === "string" ? obj.today : null };
}

/** The change is insufficient history (NOT a failed read — see changeFailed). */
export function isInsufficient(c: { status?: string } | null | undefined): boolean {
  return !!c && c.status === "insufficient-history";
}

/** The server could not compute the change (a read failed): "Couldn't load", never a zero (Rule 7). */
export function changeFailed(c: { status?: string } | null | undefined): boolean {
  return !!c && c.status === "error";
}

export const CHANGE_FAILED_LABEL = "Couldn't load";

const usd = (n: number) => `$${Math.abs(Math.round(n)).toLocaleString("en-US")}`;
const signed = (n: number) => `${n >= 0 ? "+" : "−"}${usd(n)}`;

/** "+$1,200 this month" / "Insufficient history". */
export function changeCaption(c: NetWorthChangeResult | { status: "error" } | null | undefined): string | null {
  if (!c) return null;
  if (changeFailed(c)) return CHANGE_FAILED_LABEL;
  if (c.status !== "ok" || (c as NetWorthChangeResult).delta == null) return INSUFFICIENT_HISTORY_LABEL;
  const ok = c as NetWorthChangeResult;
  return `${signed(ok.delta as number)} ${ok.label}`;
}

/** "Valuation +$X · Debt paid +$Y · New assets +$Z" — zeros omitted; empty when nothing moved. */
export function breakdownLine(c: NetWorthChangeResult | { status: "error" } | null | undefined): string {
  if (!c || c.status !== "ok") return "";
  return breakdownParts((c as NetWorthChangeResult).breakdown).map((p) => `${p.label} ${signed(p.amount)}`).join(" · ");
}
