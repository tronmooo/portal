// client/src/components/ProfileAlertsSection.tsx
//
// The bottom of a profile's Info tab: the two things you do TO a record rather
// than to its contents — clear the alerts it is producing, or delete it.
//
// USER REPORT (2026-08-26): "there's gotta be a way that you can clear this as
// well — clear the notification — in the info tab there should be a button all
// the way down where it says delete this person."
//
// Clearing was previously only reachable per row, inside an expanded card in a
// dashboard popup. A record that keeps announcing an expired date needs one
// obvious place to say "stop telling me", next to the other decisions you make
// about the record itself.
//
// A cleared alert goes into the account's dismissed list on the SERVER — the
// same list the bell and the dashboard read (Rule 8: a dismissal has one
// store), so it is cleared on every device and can be restored from anywhere.
// It used to be a 30-day snooze kept in this browser only (a known gap until
// 2026-11-30): cleared here, still ringing on the phone. The date stays on the
// record either way. Same hook as an asset's menu (`useRecordAlerts`).

import { BellOff, Bell, Trash2 } from "lucide-react";
import { useRecordAlerts } from "@/components/asset/AssetOverviewLayout";
import { Button } from "@/components/ui/button";
import { useToast } from "@/hooks/use-toast";

/** "person" for people, otherwise the record's own noun ("vehicle", "property"). */
export function recordNoun(type: string | undefined): string {
  const t = String(type || "").replace(/_/g, " ").trim();
  if (!t || t === "self" || t === "person") return "person";
  return t;
}

export function ProfileAlertsSection({
  profileId,
  profileType,
  onDelete,
}: {
  profileId: string;
  profileType?: string;
  /** Opens the existing delete confirmation — this section never deletes directly. */
  onDelete: () => void;
}) {
  const { toast } = useToast();
  const { alerts, documentsQuery, dismiss, restore } = useRecordAlerts(profileId);
  const live = alerts.filter((x) => !x.cleared);
  const cleared = alerts.filter((x) => x.cleared);
  const busy = dismiss.isPending || restore.isPending;
  // A list that failed to load is not "no alerts" (Rule 7).
  const failed = documentsQuery.isError;

  const clearAll = () => {
    if (live.length === 0) return;
    dismiss.mutate(live.map((x) => x.id), {
      onSuccess: () => toast({
        title: `Cleared ${live.length} alert${live.length === 1 ? "" : "s"}`,
        description: "Cleared on every device. The dates stay on the records.",
      }),
      onError: () => toast({ title: "Couldn't clear the alerts", description: "Nothing was changed. Please try again.", variant: "destructive" }),
    });
  };

  const restoreAll = () => {
    if (cleared.length === 0) return;
    restore.mutate(cleared.map((x) => x.id), {
      onSuccess: () => toast({ title: "Alerts restored", description: "This record's dates are raising alerts again." }),
      onError: () => toast({ title: "Couldn't restore the alerts", description: "Nothing was changed. Please try again.", variant: "destructive" }),
    });
  };

  const noun = recordNoun(profileType);

  return (
    <div className="mt-6 bubble p-4 space-y-4" data-testid="profile-alerts-section">
      <div>
        <h3 className="micro-label text-muted-foreground">Alerts</h3>
        <p className="text-xs text-muted-foreground mt-1">
          {failed
            ? "Couldn't load this record's documents, so its alerts can't be listed right now."
            : alerts.length === 0
              ? "Nothing on this record is raising a date alert."
              : cleared.length > 0
                ? `${cleared.length} of ${alerts.length} alert${alerts.length === 1 ? "" : "s"} cleared. Dates stay on the records — only the alerts are hidden.`
                : `${alerts.length} date${alerts.length === 1 ? " is" : "s are"} raising an alert.`}
        </p>
        <div className="flex flex-wrap gap-2 mt-2.5">
          <Button
            variant="outline"
            size="sm"
            className="h-8 text-xs gap-1.5"
            onClick={clearAll}
            disabled={live.length === 0 || busy}
            data-testid="button-clear-document-alerts"
          >
            <BellOff className="h-3.5 w-3.5" />
            Clear document alerts
          </Button>
          {cleared.length > 0 && (
            <Button
              variant="ghost"
              size="sm"
              className="h-8 text-xs gap-1.5"
              onClick={restoreAll}
              disabled={busy}
              data-testid="button-restore-document-alerts"
            >
              <Bell className="h-3.5 w-3.5" />
              Restore alerts
            </Button>
          )}
        </div>
      </div>

      <div className="pt-3 border-t border-border/60">
        <h3 className="micro-label text-muted-foreground">Danger zone</h3>
        <p className="text-xs text-muted-foreground mt-1">
          Permanently removes this {noun} and everything filed under it. This cannot be undone.
        </p>
        <Button
          variant="outline"
          size="sm"
          className="h-8 text-xs gap-1.5 mt-2.5 text-destructive hover:text-destructive border-destructive/40"
          onClick={onDelete}
          data-testid="button-delete-profile-info-tab"
        >
          <Trash2 className="h-3.5 w-3.5" />
          Delete this {noun}
        </Button>
      </div>
    </div>
  );
}
