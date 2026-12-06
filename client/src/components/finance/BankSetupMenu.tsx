import { useState } from "react";
import { MoreVertical } from "lucide-react";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { FinanceConnectionCard } from "@/components/finance/FinanceConnectionCard";
import { BankSyncCard } from "@/components/finance/BankSyncCard";

/**
 * Bank setup lives behind three dots in the corner of the Finance page
 * (owner, 2026-12-06: "Make this an option just a little button. It's too
 * big … three little dots in the corner and you press that menu you can set
 * it up"). The page itself carries no bank card. Nothing inside is mounted —
 * and nothing is asked of the server — until the menu is opened (Rule 3).
 */
export function BankSetupMenu() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="inline-flex items-center justify-center rounded-md w-8 h-8 text-muted-foreground hover:bg-muted hover:text-foreground transition-colors"
        aria-label="Bank connection options"
        title="Bank connection"
        data-testid="btn-finance-bank-menu"
      >
        <MoreVertical className="w-4 h-4" />
      </button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-w-lg max-h-[90dvh] overflow-y-auto" data-testid="finance-bank-setup">
          <DialogHeader>
            <DialogTitle>Bank connection</DialogTitle>
            <DialogDescription>
              Optional. Connect a bank so Portol updates itself each time you open it, or sync through Claude.
            </DialogDescription>
          </DialogHeader>
          {open && (
            <div className="space-y-4 min-w-0">
              <div data-testid="finance-connect-bank">
                <FinanceConnectionCard />
                <p className="text-[11px] text-muted-foreground mt-3" data-testid="finance-connect-bank-note">
                  A connected bank updates on its own each time you open Portol (at most once an hour) and when the bank reports new transactions.
                </p>
              </div>
              <BankSyncCard />
            </div>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}
