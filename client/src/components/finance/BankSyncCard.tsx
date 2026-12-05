/**
 * "Sync from bank" on the Finance tab (CLAUDE.md "Bank sync rules").
 *
 * The button opens a Claude chat with the sync prompt filled in. Claude reads
 * the bank through the person's own bank connector and hands the rows to
 * Portol through the Portol connector (server/bank-sync.ts). Nothing on this
 * card moves money or reads a bank itself:
 *   - opening the card, and pressing Sync, write nothing in Portol (Rule 3);
 *   - the switch is the person's choice of whether bank rows count in
 *     Portol's own figures (expenses / income), stored on the account;
 *   - Undo takes back the last sync, two taps (Rule 8);
 *   - a status that failed to load is an error with a retry, never "not
 *     synced yet" (Rule 7).
 */

import { useEffect, useRef, useState } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { Landmark, Copy, ExternalLink, Undo2, Loader2, Link2 } from "lucide-react";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { useToast } from "@/hooks/use-toast";
import { useConfirmArm } from "@/hooks/useConfirmArm";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { parseLocalDate } from "@/lib/format";
import { isAccountProfile } from "@shared/finance-accounts";
import type { FinancialAccountRecord } from "@shared/finance-connections";
import {
  BANK_SYNC_PROMPT, BANK_SYNC_BACKFILL_PROMPT, claudeChatUrl, type BankSyncSettings,
} from "@shared/bank-sync";

export const BANK_SYNC_QUERY_KEY = ["/api/finance/bank-sync"] as const;

interface BankSyncStatus {
  connected: boolean;
  lastSyncedAt: string | null;
  importedFrom: string | null;
  importedTo: string | null;
  transactionCount: number;
  accountCount: number;
  accountsNotLinked: number;
  settings: BankSyncSettings;
  lastRun: { id: string; status: string; startedAt: string; completedAt: string | null; inserted: number; updated: number; undone: boolean } | null;
}

function ago(iso: string | null): string {
  if (!iso) return "";
  const mins = Math.floor((Date.now() - Date.parse(iso)) / 60_000);
  if (!Number.isFinite(mins)) return "";
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

function shortDay(day: string | null): string {
  if (!day) return "";
  const d = parseLocalDate(day);
  return !d ? day : d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
}

/** Every bank-table query on the Finance tab (they are not in the write journal: this card re-reads them). */
function rereadBankQueries(): void {
  queryClient.invalidateQueries({ predicate: (q) => typeof q.queryKey[0] === "string" && (q.queryKey[0] as string).startsWith("/api/finance/") });
}

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

export function BankSyncCard() {
  const { toast } = useToast();
  const { confirm, isArmed } = useConfirmArm();
  const [linking, setLinking] = useState(false);

  const statusQ = useQuery<BankSyncStatus>({
    queryKey: BANK_SYNC_QUERY_KEY,
    queryFn: () => apiRequest("GET", "/api/finance/bank-sync").then((r) => r.json()),
    // The sync happens in another app: coming back to this tab is when it may have landed.
    refetchOnWindowFocus: true,
    staleTime: 0,
  });
  const status = statusQ.data;

  // A sync that finished (or was undone) since this card last looked: the
  // bank lists on this page are read again. A read, never a write.
  const seenRun = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    if (!status) return;
    const mark = status.lastRun ? `${status.lastRun.id}:${status.lastRun.status}:${status.lastRun.completedAt ?? ""}` : null;
    if (seenRun.current !== undefined && seenRun.current !== mark) rereadBankQueries();
    seenRun.current = mark;
  }, [status]);

  const settingsMut = useMutation({
    mutationFn: async (ledger: boolean) => (await apiRequest("PUT", "/api/finance/bank-sync/settings", { ledger })).json(),
    onSuccess: (r: { settings: BankSyncSettings }) => {
      queryClient.setQueryData<BankSyncStatus>(BANK_SYNC_QUERY_KEY, (old) => (old ? { ...old, settings: r.settings } : old));
    },
    onError: () => toast({ title: "Couldn't save that", description: "The setting was not changed. Try again.", variant: "destructive" }),
  });

  const undoMut = useMutation({
    mutationFn: async () => (await apiRequest("POST", "/api/finance/bank-sync/undo", {})).json(),
    onSuccess: (r: { undone: boolean; bankRowsRemoved: number; ledgerRowsRemoved: number }) => {
      queryClient.invalidateQueries({ queryKey: BANK_SYNC_QUERY_KEY });
      rereadBankQueries();
      toast(r.undone
        ? { title: "Last sync undone", description: `${r.bankRowsRemoved} bank transaction${r.bankRowsRemoved === 1 ? "" : "s"} and ${r.ledgerRowsRemoved} Portol entr${r.ledgerRowsRemoved === 1 ? "y" : "ies"} removed.` }
        : { title: "Nothing to undo" });
    },
    onError: () => toast({ title: "Couldn't undo the sync", description: "Nothing was confirmed removed. Try again.", variant: "destructive" }),
  });

  const open = async (prompt: string) => {
    // The prompt is also put on the clipboard: if the Claude app opens without
    // it filled in, it can be pasted.
    const copied = await copyText(prompt);
    window.open(claudeChatUrl(prompt), "_blank", "noopener,noreferrer");
    toast({
      title: "Opening Claude",
      description: copied
        ? "Send the message there. If it isn't filled in, paste it: it is on your clipboard. Come back here when Claude says it is done."
        : "Send the message there, then come back here when Claude says it is done.",
    });
  };

  const copyPrompt = async () => {
    const ok = await copyText(BANK_SYNC_PROMPT);
    toast(ok
      ? { title: "Prompt copied", description: "Paste it into a Claude chat that has your bank and Portol connectors." }
      : { title: "Couldn't copy", description: "Your browser blocked the clipboard. Use Sync from bank instead.", variant: "destructive" });
  };

  const ledgerOn = status?.settings?.ledger ?? true;
  const canUndo = !!status?.lastRun && !status.lastRun.undone && status.lastRun.status !== "failed";

  return (
    <Card data-testid="bank-sync-card">
      <CardContent className="p-4 space-y-3">
        <div className="flex flex-wrap items-start gap-3">
          <div className="flex items-start gap-2.5 min-w-0 flex-1">
            <Landmark className="h-4 w-4 mt-0.5 shrink-0 text-muted-foreground" />
            <div className="min-w-0">
              <p className="text-sm font-medium">Sync from bank</p>
              <p className="text-xs text-muted-foreground" data-testid="bank-sync-status">
                {statusQ.isLoading ? "Loading…"
                  : statusQ.isError ? "Couldn't load the sync status."
                    : !status?.lastSyncedAt ? "Not synced yet. Claude reads your bank through your bank connector and sends it to Portol."
                      : <>Last synced {ago(status.lastSyncedAt)} · {status.transactionCount.toLocaleString("en-US")} transaction{status.transactionCount === 1 ? "" : "s"}
                        {status.importedFrom && status.importedTo ? <> · {shortDay(status.importedFrom)} – {shortDay(status.importedTo)}</> : null}
                        {" "}· {status.accountCount} account{status.accountCount === 1 ? "" : "s"}</>}
              </p>
              {statusQ.isError && (
                <button type="button" className="underline text-xs" onClick={() => statusQ.refetch()} data-testid="bank-sync-retry">Try again</button>
              )}
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" className="h-8 text-xs gap-1.5" onClick={() => open(BANK_SYNC_PROMPT)} data-testid="btn-bank-sync">
              <ExternalLink className="h-3 w-3" /> Sync from bank
            </Button>
            <Button size="sm" variant="outline" className="h-8 text-xs gap-1.5" onClick={copyPrompt} data-testid="btn-bank-sync-copy" title="Copy the sync prompt to paste into Claude yourself">
              <Copy className="h-3 w-3" /> Copy prompt
            </Button>
          </div>
        </div>

        <label className="flex items-start gap-3 rounded-lg bg-muted/40 px-3 py-2.5 cursor-pointer">
          <Switch
            checked={ledgerOn}
            disabled={!status || settingsMut.isPending}
            onCheckedChange={(v) => settingsMut.mutate(v)}
            data-testid="switch-bank-sync-ledger"
            aria-label="Count bank transactions in my Portol figures"
          />
          <span className="min-w-0">
            <span className="block text-xs font-medium">Count bank transactions in my Portol figures</span>
            <span className="block text-[11px] text-muted-foreground" data-testid="bank-sync-ledger-hint">
              {ledgerOn
                ? "Each sync adds the bank's settled spending and income to your expenses and income, so spending, cash flow, budgets and every other Finance figure include them. An entry you made by hand for the same money is not added twice. Applies from the next sync."
                : "Synced transactions stay in the bank list below only. Your Portol figures are not changed by a sync."}
            </span>
          </span>
        </label>

        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-muted-foreground">
          <span>Needs Claude with your bank (Plaid) connector and the Portol connector. <a className="underline" href="#/integrations">Connect Portol</a></span>
          {status?.connected && (
            <button type="button" className="underline" onClick={() => open(BANK_SYNC_BACKFILL_PROMPT)} data-testid="btn-bank-sync-backfill">
              Backfill older history
            </button>
          )}
          {status?.connected && (
            <button type="button" className="underline inline-flex items-center gap-1" onClick={() => setLinking((v) => !v)} data-testid="btn-bank-sync-link">
              <Link2 className="h-3 w-3" />
              {linking ? "Hide account links" : status.accountsNotLinked > 0 ? `Link accounts (${status.accountsNotLinked} not in net worth)` : "Account links"}
            </button>
          )}
          {canUndo && (
            <button
              type="button"
              className={isArmed("undo") ? "underline text-destructive font-medium inline-flex items-center gap-1" : "underline inline-flex items-center gap-1"}
              onClick={() => confirm("undo", () => undoMut.mutate())}
              disabled={undoMut.isPending}
              data-testid="btn-bank-sync-undo"
            >
              {undoMut.isPending ? <Loader2 className="h-3 w-3 animate-spin" /> : <Undo2 className="h-3 w-3" />}
              {isArmed("undo") ? "Tap again to undo the last sync" : "Undo last sync"}
            </button>
          )}
        </div>

        {linking && <BankAccountLinks />}
      </CardContent>
    </Card>
  );
}

/**
 * Which Portol account each synced bank account IS. A link the person makes
 * here is what lets a sync carry the bank's balance onto that Portol account
 * (and so into net worth); nothing is linked by a guess.
 */
function BankAccountLinks() {
  const { toast } = useToast();
  const accountsQ = useQuery<{ accounts: FinancialAccountRecord[] }>({
    queryKey: ["/api/finance/accounts", "bank-sync-links"],
    queryFn: () => apiRequest("GET", "/api/finance/accounts?includeHidden=1").then((r) => r.json()),
  });
  const profilesQ = useQuery<any[]>({ queryKey: ["/api/profiles"] });

  const linkMut = useMutation({
    mutationFn: async (v: { accountId: string; profileId: string | null }) =>
      (await apiRequest("PATCH", `/api/finance/accounts/${v.accountId}`, { matchedProfileId: v.profileId })).json(),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/finance/accounts"] });
      queryClient.invalidateQueries({ queryKey: BANK_SYNC_QUERY_KEY });
      queryClient.invalidateQueries({ queryKey: ["/api/finance/summary"] });
    },
    onError: () => toast({ title: "Couldn't save the link", description: "The link was not changed. Try again.", variant: "destructive" }),
  });

  if (accountsQ.isLoading || profilesQ.isLoading) return <p className="text-xs text-muted-foreground">Loading…</p>;
  if (accountsQ.isError || profilesQ.isError || !accountsQ.data || !profilesQ.data) {
    return (
      <p className="text-xs text-muted-foreground" data-testid="bank-sync-links-error">
        Couldn't load your accounts.{" "}
        <button type="button" className="underline" onClick={() => { accountsQ.refetch(); profilesQ.refetch(); }}>Try again</button>
      </p>
    );
  }

  // Cash and investment accounts only: a card or loan is a liability record with its own fields.
  const bank = (accountsQ.data.accounts ?? []).filter((a) => a.accountType !== "credit" && a.accountType !== "loan");
  const portol = (profilesQ.data ?? []).filter(isAccountProfile);
  const taken = new Set(bank.map((a) => a.matchedProfileId).filter(Boolean) as string[]);

  if (bank.length === 0) return <p className="text-xs text-muted-foreground">No synced cash or investment accounts yet.</p>;

  return (
    <div className="space-y-2" data-testid="bank-sync-links">
      <p className="text-[11px] text-muted-foreground">
        Link a bank account to the Portol account it is. Each sync then sets that account's balance from the bank
        {portol.length === 0 ? ". You have no Portol accounts yet: add one under Accounts first." : "."}
      </p>
      {bank.map((a) => (
        <div key={a.id} className="flex flex-wrap items-center gap-2 text-xs" data-testid={`bank-sync-link-${a.id}`}>
          <span className="min-w-0 flex-1 truncate">
            {(a.accountDisplayName || a.accountName || "Account")}{a.lastFour ? ` ••${a.lastFour}` : ""}
            {a.institutionName ? <span className="text-muted-foreground"> · {a.institutionName}</span> : null}
          </span>
          <select
            className="h-8 rounded-md border bg-background px-2 text-xs max-w-[60%]"
            value={a.matchedProfileId ?? ""}
            disabled={linkMut.isPending}
            onChange={(e) => linkMut.mutate({ accountId: a.id, profileId: e.target.value || null })}
            aria-label={`Portol account for ${a.accountDisplayName || a.accountName || "this bank account"}`}
            data-testid={`select-bank-sync-link-${a.id}`}
          >
            <option value="">Not linked</option>
            {portol.filter((p) => p.id === a.matchedProfileId || !taken.has(p.id)).map((p) => (
              <option key={p.id} value={p.id}>{p.name}</option>
            ))}
          </select>
        </div>
      ))}
    </div>
  );
}
