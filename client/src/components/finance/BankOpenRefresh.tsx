import { useEffect } from "react";
import { useAuth } from "@/lib/auth";
import { refreshBankOnOpen } from "@/lib/bank-refresh";

/**
 * A connected bank is brought up to date once each time the app is opened
 * (BS8, lib/bank-refresh.ts). The server decides whether there is anything to
 * do; this only asks, once per signed-in app load, and draws nothing.
 */
export function BankOpenRefresh() {
  const { user } = useAuth();
  const userId = user?.id;
  useEffect(() => {
    if (!userId) return;
    void refreshBankOnOpen(userId);
  }, [userId]);
  return null;
}
