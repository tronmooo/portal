import { useEffect, useState } from "react";
import { useIsMutating } from "@tanstack/react-query";
import { useUnsavedWarning } from "@/components/workspace/WorkspaceShell";

/**
 * A save still on its way — or paused because the device is offline (React
 * Query holds a mutation until the connection returns) — exists only in this
 * tab. Closing or reloading the tab then would drop it without a word, while
 * the list already shows the row. So the browser warns first, the same
 * warning the workspaces give (W2). (Integrity run 2026-11-28,
 * resilience.offline-save: a task saved offline was listed like any other,
 * and closing the tab before reconnecting lost it silently.)
 */
export function PendingWritesGuard() {
  const pending = useIsMutating();
  useUnsavedWarning(pending > 0);
  return null;
}

/** navigator.onLine, kept current. */
export function useOnline(): boolean {
  const [online, setOnline] = useState(() => (typeof navigator === "undefined" ? true : navigator.onLine !== false));
  useEffect(() => {
    const up = () => setOnline(true);
    const down = () => setOnline(false);
    window.addEventListener("online", up);
    window.addEventListener("offline", down);
    return () => { window.removeEventListener("online", up); window.removeEventListener("offline", down); };
  }, []);
  return online;
}
