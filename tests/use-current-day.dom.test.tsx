// @vitest-environment jsdom
//
// The Tasks page's "today" moves at midnight with the page left open (owner,
// 2026-12-02: "make sure the reoccurring tasks get reset and open up when it
// needs to open up"). Before, today was computed once at render, so a daily
// task ticked last night stayed "Completed" and today's row stayed hidden
// until something else re-rendered the page.
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, act, cleanup } from "@testing-library/react";
import { useCurrentDay } from "../client/src/hooks/useCurrentDay";

function Probe({ onNewDay }: { onNewDay: (d: string) => void }) {
  const day = useCurrentDay("UTC", onNewDay);
  return <span data-testid="day">{day}</span>;
}

afterEach(() => { cleanup(); vi.useRealTimers(); });

describe("useCurrentDay", () => {
  it("turns over at midnight, at most a minute late, and says so once", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-02T23:58:30Z"));
    const onNewDay = vi.fn();
    render(<Probe onNewDay={onNewDay} />);
    expect(screen.getByTestId("day").textContent).toBe("2026-12-02");
    await act(async () => { vi.advanceTimersByTime(60_000); });
    expect(screen.getByTestId("day").textContent).toBe("2026-12-02");
    expect(onNewDay).not.toHaveBeenCalled();
    await act(async () => { vi.advanceTimersByTime(60_000); await Promise.resolve(); });
    expect(screen.getByTestId("day").textContent).toBe("2026-12-03");
    expect(onNewDay).toHaveBeenCalledTimes(1);
    expect(onNewDay).toHaveBeenCalledWith("2026-12-03");
    await act(async () => { vi.advanceTimersByTime(5 * 60_000); await Promise.resolve(); });
    expect(onNewDay).toHaveBeenCalledTimes(1);
  });

  it("catches up when a phone wakes the tab after the timers slept", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-02T22:00:00Z"));
    const onNewDay = vi.fn();
    render(<Probe onNewDay={onNewDay} />);
    // The clock jumps (screen off), no timer has fired yet.
    vi.setSystemTime(new Date("2026-12-03T07:00:00Z"));
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); await Promise.resolve(); });
    expect(screen.getByTestId("day").textContent).toBe("2026-12-03");
    expect(onNewDay).toHaveBeenCalledWith("2026-12-03");
  });
});
