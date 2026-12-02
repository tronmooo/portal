// The cash paid when this asset was bought, on its Financials tab (owner,
// 2026-12-02: "I put $2000 down on the motorcycle … there's no expense for
// $2000"). It reads GET /api/assets/:id/purchase-payment: the purchase price,
// what its loans financed, the difference as the suggested down payment, and
// whether one is already recorded. Recording writes ONE expense (POST, server/
// asset-purchase) that counts as spending on its day. Opening writes nothing
// (Rule 3); a failed read says so with a retry (Rule 7).
import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Wallet } from "lucide-react";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { localTodayISO } from "@/lib/dates";
import { formatMoney, formatFullDate } from "@/lib/format";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

interface PurchaseInfo {
  purchasePrice: number | null;
  financed: number;
  suggested: number | null;
  recorded: { id: string; amount: number; date: string; description: string } | null;
  purchaseDate: string | null;
}

export function AssetPurchasePayment({ assetId, assetName }: { assetId: string; assetName: string }) {
  const { toast } = useToast();
  const q = useQuery<PurchaseInfo>({
    queryKey: ["/api/assets", assetId, "purchase-payment"],
    queryFn: () => apiRequest("GET", `/api/assets/${assetId}/purchase-payment`).then((r) => r.json()),
  });
  const [open, setOpen] = useState(false);
  const [amount, setAmount] = useState("");
  const [date, setDate] = useState("");
  const [kind, setKind] = useState<"down_payment" | "cash_purchase">("down_payment");
  const save = useMutation({
    mutationFn: async () => (await apiRequest("POST", `/api/assets/${assetId}/purchase-payment`, {
      amount: Number(amount), date: date || undefined, kind,
    })).json(),
    onSuccess: () => {
      for (const k of [["/api/assets", assetId, "purchase-payment"], ["/api/expenses"], ["/api/dashboard-enhanced"], ["/api/assets/financials"]]) {
        queryClient.invalidateQueries({ queryKey: k });
      }
      setOpen(false);
      toast({ title: "Recorded as spending" });
    },
    onError: (e: Error) => toast({ title: "Couldn't record it", description: e.message, variant: "destructive" }),
  });

  if (q.isError) {
    return (
      <div className="rounded-xl border border-destructive/40 p-3 text-xs" data-testid="asset-purchase-payment">
        Couldn't load what was paid for {assetName}.{" "}
        <Button size="sm" variant="outline" className="h-6 ml-1" onClick={() => q.refetch()}>Retry</Button>
      </div>
    );
  }
  if (!q.data) return null;
  const d = q.data;
  const startForm = () => {
    setAmount(d.suggested != null ? String(d.suggested) : d.financed > 0 ? "" : d.purchasePrice != null ? String(d.purchasePrice) : "");
    setKind(d.financed > 0 ? "down_payment" : "cash_purchase");
    setDate(d.purchaseDate && d.purchaseDate <= localTodayISO() ? d.purchaseDate : localTodayISO());
    setOpen(true);
  };

  return (
    <section className="rounded-xl border border-border/40 p-3 text-xs space-y-2" data-testid="asset-purchase-payment">
      <div className="flex items-center gap-1.5">
        <Wallet className="h-3.5 w-3.5 text-muted-foreground" />
        <p className="micro-label text-muted-foreground">Paid at purchase</p>
      </div>
      {d.recorded ? (
        <p data-testid="asset-purchase-recorded">
          {d.recorded.description}: <span className="font-semibold tabular-nums">{formatMoney(d.recorded.amount)}</span> on {formatFullDate(d.recorded.date)} — counted as spending that day.
        </p>
      ) : (
        <>
          <p className="text-muted-foreground" data-testid="asset-purchase-missing">
            {d.suggested != null
              ? <>Bought for {formatMoney(d.purchasePrice!)}, {formatMoney(d.financed)} financed — the <span className="font-semibold text-foreground">{formatMoney(d.suggested)}</span> paid at purchase isn't recorded as spending.</>
              : "The money paid when this was bought isn't recorded as spending."}
          </p>
          {!open ? (
            <Button size="sm" variant="outline" className="h-7 text-xs" onClick={startForm} data-testid="asset-purchase-start">
              {d.suggested != null ? `Record the ${formatMoney(d.suggested)} down payment` : "Record what was paid"}
            </Button>
          ) : (
            <div className="flex flex-wrap items-end gap-2">
              <select className="h-8 rounded-md border bg-background px-2 text-xs" value={kind} onChange={(e) => setKind(e.target.value as any)} aria-label="What it was">
                <option value="down_payment">Down payment</option>
                <option value="cash_purchase">Paid in full</option>
              </select>
              <Input className="h-8 w-28" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} aria-label="Amount paid" data-testid="asset-purchase-amount" />
              <Input className="h-8 w-36" type="date" value={date} max={localTodayISO()} onChange={(e) => setDate(e.target.value)} aria-label="Day it was paid" />
              <Button size="sm" className="h-8" disabled={save.isPending || !(Number(amount) > 0) || !/^\d{4}-\d{2}-\d{2}$/.test(date)}
                onClick={() => save.mutate()} data-testid="asset-purchase-save">Record</Button>
              <Button size="sm" variant="ghost" className="h-8" onClick={() => setOpen(false)}>Cancel</Button>
            </div>
          )}
        </>
      )}
    </section>
  );
}
