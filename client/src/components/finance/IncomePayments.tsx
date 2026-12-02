// One income payment, as the ledger reads it (shared/income-ledger), with its
// own actions — confirm, record a different amount, skip, unskip, reopen —
// none of which touches the source's schedule (owner, 2026-12-01). Used on
// the income source page and in every income breakdown, so "which payments
// made this total" is the same list wherever it is asked.
import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { CheckCircle2, CircleDashed, AlertCircle, SkipForward, CircleDot } from "lucide-react";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { useConfirmArm } from "@/hooks/useConfirmArm";
import { formatFullDate, formatMoney } from "@/lib/format";
import { localTodayISO } from "@/lib/dates";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { INCOME_STATUS_LABELS, type IncomePayment } from "@shared/income-ledger";

const TONE: Record<IncomePayment["status"], string> = {
  received: "text-emerald-600 dark:text-emerald-400",
  partial: "text-amber-600",
  assumed: "text-amber-600 dark:text-amber-400",
  expected: "text-muted-foreground",
  skipped: "text-muted-foreground line-through",
};

function StatusIcon({ status }: { status: IncomePayment["status"] }) {
  if (status === "received") return <CheckCircle2 className="h-3.5 w-3.5 text-emerald-500 shrink-0" />;
  if (status === "partial") return <CircleDot className="h-3.5 w-3.5 text-amber-500 shrink-0" />;
  if (status === "assumed") return <AlertCircle className="h-3.5 w-3.5 text-amber-500 shrink-0" />;
  if (status === "skipped") return <SkipForward className="h-3.5 w-3.5 text-muted-foreground shrink-0" />;
  return <CircleDashed className="h-3.5 w-3.5 text-muted-foreground shrink-0" />;
}

export function IncomePaymentRow({ row, showSource = false, actions = true, onOpenSource, onDeletePaycheck }: {
  row: IncomePayment;
  /** Name the source (a list of several sources' payments). */
  showSource?: boolean;
  /** Offer the payment's own actions (only for a scheduled pay day of a source). */
  actions?: boolean;
  onOpenSource?: (sourceId: string) => void;
  /** A payment that belongs to no source (an expected or received paycheck
   *  entered on its own) can be deleted from its row (two taps, Rule 8). */
  onDeletePaycheck?: (paycheckId: string) => void;
}) {
  const { toast } = useToast();
  const arm = useConfirmArm();
  const [editing, setEditing] = useState(false);
  const [amount, setAmount] = useState("");
  const [gotDay, setGotDay] = useState("");
  const act = useMutation({
    mutationFn: async (body: any) => (await apiRequest("POST", `/api/incomes/${row.sourceId}/payments/${row.day}`, body)).json(),
    onSuccess: (_r, body) => {
      queryClient.invalidateQueries({ queryKey: ["/api/incomes"] });
      queryClient.invalidateQueries({ queryKey: ["/api/paychecks"] });
      queryClient.invalidateQueries({ queryKey: ["/api/dashboard-enhanced"] });
      setEditing(false);
      toast({ title: body.action === "received" ? "Payment recorded" : body.action === "skip" ? "Payment skipped" : body.action === "unskip" ? "Payment expected again" : "Payment reopened" });
    },
    onError: (e: Error) => toast({ title: "Couldn't change the payment", description: e.message, variant: "destructive" }),
  });
  const canAct = actions && row.kind === "scheduled" && !!row.sourceId && !!row.day;
  const due = row.expected ?? 0;
  const shown = row.actual ?? row.expected ?? 0;
  const key = row.key;

  return (
    <li className="py-1.5 text-xs" data-testid={`income-payment-${key}`}>
      <div className="flex items-center justify-between gap-2">
        <span className="flex items-center gap-1.5 min-w-0">
          <StatusIcon status={row.status} />
          <span className="truncate">
            {showSource && row.sourceId && onOpenSource
              ? <button type="button" className="font-medium underline-offset-2 hover:underline" onClick={() => onOpenSource(row.sourceId!)}>{row.sourceName}</button>
              : showSource ? <span className="font-medium">{row.sourceName}</span> : null}
            {showSource ? " · " : ""}
            {row.day ? formatFullDate(row.day) : "No pay day set"}
            {" · "}<span className={TONE[row.status]} data-testid={`income-payment-status-${key}`}>{INCOME_STATUS_LABELS[row.status]}</span>
            {row.lateFor ? <span className="text-muted-foreground"> (for {formatFullDate(row.lateFor)})</span> : null}
            {row.receivedDay && row.receivedDay !== row.day ? <span className="text-muted-foreground"> · arrived {formatFullDate(row.receivedDay)}</span> : null}
          </span>
        </span>
        <span className="flex items-center gap-1 shrink-0">
          <span className="tabular-nums font-semibold">{formatMoney(shown)}</span>
          {row.actual != null && row.expected != null && Math.abs(row.actual - row.expected) >= 0.005 && (
            <span className="tabular-nums text-muted-foreground">of {formatMoney(due)}</span>
          )}
        </span>
      </div>
      {canAct && (
        <div className="mt-1 flex flex-wrap items-center gap-1 pl-5">
          {(row.status === "expected" || row.status === "assumed") && (
            <>
              <Button size="sm" variant="ghost" className="h-6 px-2 text-[11px]" disabled={act.isPending}
                onClick={() => act.mutate({ action: "received" })} data-testid={`income-payment-confirm-${key}`}>Received</Button>
              <Button size="sm" variant="ghost" className="h-6 px-2 text-[11px]" disabled={act.isPending}
                onClick={() => act.mutate({ action: "skip" })} data-testid={`income-payment-skip-${key}`}>Skip</Button>
            </>
          )}
          {row.status === "skipped" && (
            <Button size="sm" variant="ghost" className="h-6 px-2 text-[11px]" disabled={act.isPending}
              onClick={() => act.mutate({ action: "unskip" })}>Not skipped</Button>
          )}
          <Button size="sm" variant="ghost" className="h-6 px-2 text-[11px]" disabled={act.isPending}
            onClick={() => { setAmount(String(shown || "")); setGotDay(row.receivedDay || (row.day! <= localTodayISO() ? row.day! : "")); setEditing((v) => !v); }}
            data-testid={`income-payment-edit-${key}`}>{row.actual != null ? "Edit" : "Different amount"}</Button>
          {(row.status === "received" || row.status === "partial") && (
            <Button size="sm" variant="ghost" className="h-6 px-2 text-[11px] text-destructive" disabled={act.isPending}
              onClick={() => arm.confirm("reopen", () => act.mutate({ action: "reopen" }))} data-testid={`income-payment-reopen-${key}`}>
              {arm.isArmed("reopen") ? "Tap again to reopen" : "Reopen"}</Button>
          )}
        </div>
      )}
      {!canAct && !row.sourceId && row.paycheckId && onDeletePaycheck && (
        <div className="mt-1 flex items-center gap-1 pl-5">
          <span className="text-[11px] text-muted-foreground">Entered on its own, not from an income source.</span>
          <Button size="sm" variant="ghost" className="h-6 px-2 text-[11px] text-destructive"
            onClick={() => arm.confirm("delete", () => onDeletePaycheck(row.paycheckId!))} data-testid={`income-payment-delete-${key}`}>
            {arm.isArmed("delete") ? "Tap again to delete" : "Delete"}</Button>
        </div>
      )}
      {canAct && editing && (
        <div className="mt-1 flex flex-wrap items-end gap-1 pl-5">
          <Input className="h-7 w-28 text-xs" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} aria-label="Amount received" data-testid={`income-payment-amount-${key}`} />
          <Input className="h-7 w-36 text-xs" type="date" value={gotDay} onChange={(e) => setGotDay(e.target.value)} aria-label="Day it arrived" />
          <Button size="sm" className="h-7 px-2 text-[11px]" disabled={act.isPending || !(Number(amount) > 0) || (gotDay !== "" && !/^\d{4}-\d{2}-\d{2}$/.test(gotDay))}
            onClick={() => act.mutate({ action: "received", amount: Number(amount), ...(gotDay ? { receivedDay: gotDay } : {}) })}
            data-testid={`income-payment-save-${key}`}>Save</Button>
        </div>
      )}
    </li>
  );
}
