import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Loader2, UserX } from "lucide-react";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { useAuth } from "@/lib/auth";
import { useConfirmArm } from "@/hooks/useConfirmArm";
import { ACCOUNT_DELETE_CONFIRMATION } from "@shared/account-deletion";

/**
 * Delete the account itself — the sign-in and every record — for good.
 * Separate from "Delete All Data" (which keeps the account). Two taps open it
 * (Rule 8); it then asks for the password and the typed words, and the server
 * re-checks both (POST /api/account/delete). On success every cache on this
 * device is dropped and the person is signed out.
 */
export function DeleteAccountSection() {
  const { signOut } = useAuth();
  const { confirm, isArmed } = useConfirmArm();
  const [open, setOpen] = useState(false);
  const [password, setPassword] = useState("");
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ready = typed === ACCOUNT_DELETE_CONFIRMATION && !busy;

  const close = () => { setOpen(false); setPassword(""); setTyped(""); setError(null); };
  const submit = async () => {
    if (!ready) return;
    setBusy(true); setError(null);
    try {
      const res = await apiRequest("POST", "/api/account/delete", { confirmation: typed, password: password || undefined });
      const body = await res.json().catch(() => ({}));
      if (!body?.deleted) throw new Error(body?.error || "The account was not deleted.");
      queryClient.clear();
      try { localStorage.clear(); sessionStorage.clear(); } catch { /* storage unavailable */ }
      signOut();
    } catch (e: any) {
      // apiRequest throws "STATUS: message" for a refused request.
      setError(String(e?.message || e).replace(/^\d{3}:\s*/, "").replace(/^\{"error":"(.*)"\}$/, "$1"));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex items-center justify-between gap-3" data-testid="section-delete-account">
      <div>
        <Label className="text-sm font-medium text-destructive">Delete Account</Label>
        <p className="text-xs text-muted-foreground mt-0.5">Remove your sign-in and every record for good. This cannot be undone.</p>
      </div>
      <Button
        variant="destructive" size="sm" data-testid="button-delete-account"
        onClick={() => confirm("delete-account", () => setOpen(true))}
      >
        <UserX className="h-3.5 w-3.5 mr-1.5" /> {isArmed("delete-account") ? "Tap again" : "Delete account"}
      </Button>
      <Dialog open={open} onOpenChange={(o) => (o ? setOpen(true) : close())}>
        <DialogContent data-testid="dialog-delete-account">
          <DialogHeader>
            <DialogTitle className="text-destructive">Delete your account permanently</DialogTitle>
            <DialogDescription>
              Your sign-in, profiles, money, health, documents, notes and everything else are erased. Nothing can be restored. Download a backup first if you want one.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <div>
              <Label htmlFor="delete-account-password" className="text-xs">Your password (not needed for a Google account signed in just now)</Label>
              <Input id="delete-account-password" type="password" autoComplete="current-password" value={password}
                onChange={(e) => setPassword(e.target.value)} data-testid="input-delete-account-password" />
            </div>
            <div>
              <Label htmlFor="delete-account-confirm" className="text-xs">Type <span className="font-mono">{ACCOUNT_DELETE_CONFIRMATION}</span></Label>
              <Input id="delete-account-confirm" autoComplete="off" value={typed} onChange={(e) => setTyped(e.target.value)}
                className="font-mono" data-testid="input-delete-account-confirm" />
            </div>
            {error && <p className="text-xs text-destructive" role="alert" data-testid="delete-account-error">{error}</p>}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={close} disabled={busy} data-testid="button-cancel-delete-account">Cancel</Button>
            <Button variant="destructive" onClick={submit} disabled={!ready} data-testid="button-confirm-delete-account">
              {busy ? <><Loader2 className="h-3.5 w-3.5 mr-1.5 animate-spin" /> Deleting…</> : "Delete my account"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
