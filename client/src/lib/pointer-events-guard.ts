// Global safety net for Radix's modality style. While a modal Dialog, Menu,
// Popover or Select is open, Radix's DismissableLayer sets
// `pointer-events: none` on <body> and puts back what was there when the last
// such layer goes away. When that bookkeeping goes wrong — a layer unmounts
// without running its cleanup, a second layer saves the first one's "none" as
// the value to restore, a closing layer never finishes its exit animation —
// the style stays and EVERY tap on the app is dead until a reload, with
// nothing open on screen. (Isolated CI, 2026-12-01, phone: after the
// Calendar's "Add event" menu item opened the New Event dialog and it was
// cancelled, <body> kept "none" with no overlay open and every later tap
// timed out.)
//
// The guard clears the style ONLY when no Radix overlay is open, so a real
// modal keeps its modality. It looks:
// - shortly after <body>'s style changes, and again after the exit
//   animations have had time to finish (one check at 150 ms used to land
//   while a closing menu was still in the DOM, and nothing looked again);
// - when an overlay's portal leaves <body> (a closing overlay changes no
//   style on <body>, so watching the style alone never saw it);
// - on the first press anywhere while the style is stuck (a press must never
//   be dead for good);
// - after every route change (App.tsx);
// - once a second while the style is "none" — the last resort.

/** An element that is a Radix overlay showing right now. A closing one
 *  (data-state="closed", still animating out) and a tooltip do not count:
 *  neither makes the page modal. */
const OPEN_MODAL_SELECTOR = [
  '[role="dialog"][data-state="open"]',
  '[role="alertdialog"][data-state="open"]',
  '[role="menu"][data-state="open"]',
  '[role="listbox"][data-state="open"]',
  '[data-state="open"][data-radix-menu-content]',
  '[vaul-drawer][data-state="open"]',
].join(",");

/** Whether any overlay that can make the page modal is open. */
export function isAnyOverlayOpen(doc: Document = document): boolean {
  if (doc.querySelector(OPEN_MODAL_SELECTOR)) return true;
  // A popper (Popover, Select, a menu) is open while its content says so; a
  // wrapper whose content is closing, or that holds a tooltip, is not modal.
  for (const wrapper of Array.from(doc.querySelectorAll("[data-radix-popper-content-wrapper]"))) {
    const content = wrapper.firstElementChild as HTMLElement | null;
    if (!content) continue;
    if (content.getAttribute("role") === "tooltip" || content.querySelector('[role="tooltip"]')) continue;
    if (content.getAttribute("data-state") === "closed") continue;
    return true;
  }
  return false;
}

/** Clears a "none" left on <body> when nothing modal is open. Answers whether it cleared. */
export function clearStuckBodyPointerEvents(doc: Document = document): boolean {
  try {
    const body = doc.body;
    if (!body || body.style.pointerEvents !== "none") return false;
    if (isAnyOverlayOpen(doc)) return false;
    body.style.pointerEvents = "";
    return true;
  } catch {
    return false;
  }
}

/** When the guard looks again after something changed: soon, then after the
 *  exit animations (Radix ~200 ms, vaul 500 ms) have had time to end. */
export const GUARD_RECHECK_MS = [150, 450, 900, 1600] as const;
/** The last resort: how often a stuck style is looked at while it lasts. */
export const GUARD_POLL_MS = 1000;

/** Installs the guard on a document; answers the function that removes it. */
export function installPointerEventsGuard(doc: Document = document): () => void {
  const win = doc.defaultView;
  if (!win || !doc.body) return () => undefined;
  const timers: number[] = [];
  const schedule = () => {
    while (timers.length) win.clearTimeout(timers.pop());
    for (const ms of GUARD_RECHECK_MS) timers.push(win.setTimeout(() => clearStuckBodyPointerEvents(doc), ms));
  };
  const stuck = () => doc.body?.style.pointerEvents === "none";

  const observers: MutationObserver[] = [];
  if (typeof win.MutationObserver !== "undefined") {
    // Delayed: Radix sets the style and mounts its overlay in the same frame.
    const onStyle = new win.MutationObserver(() => schedule());
    onStyle.observe(doc.body, { attributes: true, attributeFilter: ["style"] });
    // A portal leaving <body> is how a closing overlay shows itself.
    const onPortals = new win.MutationObserver((records) => {
      if (stuck() && records.some((r) => r.removedNodes.length > 0)) schedule();
    });
    onPortals.observe(doc.body, { childList: true });
    observers.push(onStyle, onPortals);
  }

  // A press while the style is stuck and nothing is open: clear it at once,
  // so at most that one press is lost.
  const onPress = () => { if (stuck()) clearStuckBodyPointerEvents(doc); };
  doc.addEventListener("pointerdown", onPress, true);
  doc.addEventListener("touchstart", onPress, { capture: true, passive: true });

  // A cheap once-a-second check (one style read; it acts only while the style
  // is stuck and no overlay is open). It runs for the app's lifetime and is
  // removed by the returned cleanup.
  const poll = win.setInterval(() => { if (stuck()) clearStuckBodyPointerEvents(doc); }, GUARD_POLL_MS);

  return () => {
    for (const o of observers) o.disconnect();
    while (timers.length) win.clearTimeout(timers.pop());
    win.clearInterval(poll);
    doc.removeEventListener("pointerdown", onPress, true);
    doc.removeEventListener("touchstart", onPress, { capture: true } as any);
  };
}
