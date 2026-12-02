// "Today" for a screen that may stay open past midnight (owner, 2026-12-02:
// "make sure the reoccurring tasks get reset and open up when it needs to open
// up"). A page that computed today once at render kept yesterday's agenda —
// a daily task ticked last night stayed "Completed" and tomorrow's row stayed
// hidden — until something else re-rendered it. This answers the calendar day
// in the given time zone and changes it at midnight; `onNewDay` runs then
// (the Tasks page reads the list again, so the server's repeating-task repair
// runs for the new day). It also checks when the tab comes back into view,
// since a phone suspends timers while the screen is off.

import { useEffect, useRef, useState } from "react";
import { getUserToday } from "@shared/timezone";

export function useCurrentDay(timezone: string, onNewDay?: (day: string) => void): string {
  const [day, setDay] = useState(() => getUserToday(timezone));
  const cb = useRef(onNewDay);
  cb.current = onNewDay;
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const check = () => {
      const now = getUserToday(timezone);
      setDay((prev) => {
        if (prev !== now) queueMicrotask(() => cb.current?.(now));
        return now;
      });
    };
    const schedule = () => {
      // Wake a little after the next minute boundary nearest midnight: at most
      // a minute late, and never a busy loop.
      const d = new Date();
      const msToNextMinute = 60_000 - (d.getSeconds() * 1000 + d.getMilliseconds()) + 50;
      timer = setTimeout(() => { check(); schedule(); }, msToNextMinute);
    };
    schedule();
    const onVisible = () => { if (document.visibilityState === "visible") check(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      if (timer) clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [timezone]);
  return day;
}
