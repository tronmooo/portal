// Drawn into the recorded page (addInitScript): a visible cursor that follows
// the real mouse events Playwright sends, a ripple on every press, and a
// highlight ring with a label around the control a step is about to use.
// Everything is pointer-events: none on the top layer, so it changes nothing
// the app does — it is only seen in the capture.

export const OVERLAY_SCRIPT = String.raw`(() => {
  if (window.__studio) return;
  const ROOT_ID = "__studio_overlay";
  const css = [
    "#__studio_overlay{position:fixed;inset:0;pointer-events:none;z-index:2147483647}",
    "#__studio_overlay .cur{position:fixed;left:0;top:0;width:28px;height:28px;transform:translate(-3px,-2px);transition:none;filter:drop-shadow(0 2px 3px rgba(0,0,0,.45))}",
    "#__studio_overlay .cur.touch{width:34px;height:34px;border-radius:50%;background:rgba(255,255,255,.55);border:2px solid rgba(20,20,20,.55);transform:translate(-17px,-17px)}",
    "#__studio_overlay .ring{position:fixed;border-radius:12px;box-shadow:0 0 0 3px #7c5cff,0 0 0 9px rgba(124,92,255,.28),0 0 26px 6px rgba(124,92,255,.45);opacity:0;transition:opacity .25s ease}",
    "#__studio_overlay .ring.on{opacity:1}",
    "#__studio_overlay .tag{position:fixed;padding:6px 11px;border-radius:999px;background:#17132b;color:#fff;font:600 14px/1.2 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;box-shadow:0 6px 18px rgba(0,0,0,.35);white-space:nowrap;opacity:0;transition:opacity .25s ease}",
    "#__studio_overlay .tag.on{opacity:1}",
    "#__studio_overlay .rip{position:fixed;width:16px;height:16px;margin:-8px 0 0 -8px;border-radius:50%;border:3px solid #7c5cff;animation:__studio_rip .55s ease-out forwards}",
    "@keyframes __studio_rip{from{transform:scale(.4);opacity:1}to{transform:scale(3.2);opacity:0}}",
  ].join("");
  const arrow = '<svg viewBox="0 0 28 28" width="28" height="28"><path d="M4 2 L4 22 L9.5 17 L13 25.5 L16.6 24 L13.2 15.8 L21 15.8 Z" fill="#fff" stroke="#111" stroke-width="1.6" stroke-linejoin="round"/></svg>';
  let root, cur, ring, tag, x = -100, y = -100;
  function mount() {
    if (document.getElementById(ROOT_ID) || !document.body) return;
    const st = document.createElement("style"); st.textContent = css; document.head.appendChild(st);
    root = document.createElement("div"); root.id = ROOT_ID;
    cur = document.createElement("div"); cur.className = "cur" + (window.__studioTouch ? " touch" : "");
    if (!window.__studioTouch) cur.innerHTML = arrow;
    ring = document.createElement("div"); ring.className = "ring";
    tag = document.createElement("div"); tag.className = "tag";
    root.append(ring, tag, cur); document.body.appendChild(root);
    place();
  }
  function place() { if (cur) { cur.style.left = x + "px"; cur.style.top = y + "px"; } }
  const keep = () => { if (!document.getElementById(ROOT_ID)) { root = null; mount(); } };
  addEventListener("mousemove", (e) => { x = e.clientX; y = e.clientY; keep(); place(); }, true);
  const press = (e) => {
    keep();
    const p = e.touches && e.touches[0] ? e.touches[0] : e;
    if (!root) return;
    const r = document.createElement("div"); r.className = "rip";
    r.style.left = p.clientX + "px"; r.style.top = p.clientY + "px";
    root.appendChild(r); setTimeout(() => r.remove(), 600);
    if (e.touches) { x = p.clientX; y = p.clientY; place(); }
  };
  addEventListener("mousedown", press, true);
  addEventListener("touchstart", press, true);
  window.__studio = {
    highlight(rect, label) {
      keep(); if (!ring) return;
      const pad = 6;
      ring.style.left = (rect.x - pad) + "px"; ring.style.top = (rect.y - pad) + "px";
      ring.style.width = (rect.width + pad * 2) + "px"; ring.style.height = (rect.height + pad * 2) + "px";
      ring.classList.add("on");
      if (label) {
        tag.textContent = label;
        const below = rect.y + rect.height + 16;
        const top = below + 34 < innerHeight ? below : Math.max(8, rect.y - 44);
        tag.style.top = top + "px";
        tag.style.left = Math.max(8, Math.min(innerWidth - 8 - Math.min(420, label.length * 8 + 30), rect.x)) + "px";
        tag.classList.add("on");
      } else tag.classList.remove("on");
    },
    clear() { if (ring) ring.classList.remove("on"); if (tag) tag.classList.remove("on"); },
    moveTo(nx, ny) { x = nx; y = ny; keep(); place(); },
  };
  if (document.readyState === "loading") addEventListener("DOMContentLoaded", mount); else mount();
})();`;
