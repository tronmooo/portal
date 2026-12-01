// @vitest-environment jsdom
// <body> must never keep Radix's `pointer-events: none` once nothing modal is
// open: every tap on the app is dead until a reload. (Isolated CI,
// 2026-12-01, phone: after the Calendar's "Add event" menu item opened the New
// Event dialog and it was cancelled, <body> kept "none" with no overlay open,
// and the guard — one look 150 ms after a style change — never looked again.)
import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { render, cleanup, act } from "@testing-library/react";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import {
  installPointerEventsGuard, clearStuckBodyPointerEvents, isAnyOverlayOpen,
  GUARD_RECHECK_MS, GUARD_POLL_MS,
} from "@/lib/pointer-events-guard";

(globalThis as any).ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };

let uninstall: (() => void) | null = null;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  document.body.style.pointerEvents = "";
});
afterEach(() => {
  uninstall?.(); uninstall = null;
  cleanup();
  document.body.innerHTML = "";
  document.body.style.pointerEvents = "";
  vi.useRealTimers();
});

/** Let the MutationObserver callbacks (microtasks) run. */
const flush = async () => { await Promise.resolve(); await Promise.resolve(); };
const last = GUARD_RECHECK_MS[GUARD_RECHECK_MS.length - 1];

function portal(html: string): HTMLElement {
  const host = document.createElement("div");
  host.innerHTML = html;
  document.body.appendChild(host);
  return host;
}

describe("the guard clears a stuck style when nothing is open", () => {
  it("a style left on <body> with no overlay is cleared within the re-check window", async () => {
    uninstall = installPointerEventsGuard();
    document.body.style.pointerEvents = "none";
    await flush();
    expect(document.body.style.pointerEvents).toBe("none"); // not on the same frame: Radix may be opening
    await act(async () => { vi.advanceTimersByTime(last); });
    expect(document.body.style.pointerEvents).toBe("");
  });

  it("a menu still closing at the first look, removed later with no style change, is caught when its portal leaves", async () => {
    uninstall = installPointerEventsGuard();
    // The menu is still in the DOM (open) when the style is written…
    const menu = portal('<div data-radix-popper-content-wrapper><div role="menu" data-state="open"></div></div>');
    document.body.style.pointerEvents = "none";
    await flush();
    await act(async () => { vi.advanceTimersByTime(last + 100); });
    expect(document.body.style.pointerEvents).toBe("none"); // legitimately open: left alone
    // …and then leaves without anything touching <body>'s style.
    menu.remove();
    await flush();
    await act(async () => { vi.advanceTimersByTime(last); });
    expect(document.body.style.pointerEvents).toBe("");
  });

  it("a closing overlay that never leaves the DOM is caught by the poll", async () => {
    uninstall = installPointerEventsGuard();
    const dlg = portal('<div role="dialog" data-state="open"></div>');
    document.body.style.pointerEvents = "none";
    await flush();
    await act(async () => { vi.advanceTimersByTime(last + 100); });
    expect(document.body.style.pointerEvents).toBe("none");
    // Its exit animation never ends: it stays, marked closed. No mutation the guard watches.
    dlg.firstElementChild!.setAttribute("data-state", "closed");
    await act(async () => { vi.advanceTimersByTime(GUARD_POLL_MS + 10); });
    expect(document.body.style.pointerEvents).toBe("");
  });

  it("the first press on a stuck page clears it at once", async () => {
    uninstall = installPointerEventsGuard();
    const dlg = portal('<div role="dialog" data-state="open"></div>');
    document.body.style.pointerEvents = "none";
    await flush();
    await act(async () => { vi.advanceTimersByTime(last + 100); });
    dlg.firstElementChild!.setAttribute("data-state", "closed");
    document.documentElement.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    expect(document.body.style.pointerEvents).toBe("");
  });

  it("a tooltip, or a popper whose content is closing, does not count as open", () => {
    portal('<div data-radix-popper-content-wrapper><div data-state="delayed-open" role="tooltip"></div></div>');
    portal('<div data-radix-popper-content-wrapper><div data-state="delayed-open"><span role="tooltip">tip</span></div></div>');
    portal('<div data-radix-popper-content-wrapper><div role="menu" data-state="closed"></div></div>');
    expect(isAnyOverlayOpen()).toBe(false);
    document.body.style.pointerEvents = "none";
    expect(clearStuckBodyPointerEvents()).toBe(true);
    expect(document.body.style.pointerEvents).toBe("");
  });

  it("an open popover, select or menu counts as open", () => {
    const p = portal('<div data-radix-popper-content-wrapper><div data-state="open"></div></div>');
    expect(isAnyOverlayOpen()).toBe(true);
    p.remove();
    const l = portal('<div role="listbox" data-state="open"></div>');
    expect(isAnyOverlayOpen()).toBe(true);
    l.remove();
    expect(isAnyOverlayOpen()).toBe(false);
  });
});

describe("the guard never clears it while a real modal is open", () => {
  it("an open Radix Dialog keeps its modality through every re-check, the poll and a press", async () => {
    uninstall = installPointerEventsGuard();
    const { rerender } = render(
      <Dialog open onOpenChange={() => undefined}>
        <DialogContent aria-describedby={undefined}><DialogTitle>New Event</DialogTitle></DialogContent>
      </Dialog>,
    );
    await flush();
    expect(document.body.style.pointerEvents).toBe("none");
    await act(async () => { vi.advanceTimersByTime(last + GUARD_POLL_MS * 3); });
    document.documentElement.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    expect(document.body.style.pointerEvents).toBe("none");
    // Closed by the app: Radix puts it back itself.
    rerender(<Dialog open={false} onOpenChange={() => undefined}><DialogContent aria-describedby={undefined}><DialogTitle>New Event</DialogTitle></DialogContent></Dialog>);
    await act(async () => { vi.advanceTimersByTime(last + GUARD_POLL_MS); });
    expect(document.body.style.pointerEvents).toBe("");
  });
});
