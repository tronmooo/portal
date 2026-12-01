// Arrange mode on the Executive tab (owner, 2026-12-01: "you should be able to
// move it around"). Opened from the dashboard's ⋮ menu; the tab then shows
// move and size controls on every card over a DRAFT of the layout, and only
// Save writes it (Rule 3). One tiny store, so the menu (pages/dashboard.tsx)
// and the tab (ExecutiveBriefing.tsx) need no prop path between them.
import { useSyncExternalStore } from "react";

let active = false;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());

export function startExecArrange(): void { if (!active) { active = true; emit(); } }
export function stopExecArrange(): void { if (active) { active = false; emit(); } }

export function useExecArrangeActive(): boolean {
  return useSyncExternalStore(
    (l) => { listeners.add(l); return () => { listeners.delete(l); }; },
    () => active,
    () => false,
  );
}
