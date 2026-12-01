// Portol's document viewer, DRAWN in the conversation of an app that can host
// an MCP App (the `io.modelcontextprotocol/ui` extension, spec 2026-01-26).
//
// Owner, 2026-12-01, with a screenshot of Claude on a phone: the connector
// returned the driver's-license photo (the model read the address off it) and
// the chat showed only text — "it's not showing the actual photo". A tool's
// `image` block reaches the model; whether the PERSON sees it is the client's,
// and Claude does not draw it in the chat. What a client does draw is a view
// the server supplies: the tool names a `ui://` resource, the client loads this
// page into a sandboxed frame and posts the tool's result to it. Later the
// same day: "a universal document viewer" — photos and IDs, PDF pages with
// navigation, names / types / dates, full screen, Open in Portol, several
// documents.
//
// The page holds NO data and asks the network for nothing (the host's default
// policy allows inline script and `data:` images, nothing else). Everything it
// shows comes from the tool result it is handed, or from a call it asks the
// HOST to make to the same tool (another page, a document at full size) — so
// every picture it ever shows was authorized by the connection's own grant.
// Nothing from a record, a model or a request is written into its markup:
// names and dates go in as text, pictures as `data:` sources checked to be
// base64 of a known picture type. The only values set when the page is served
// are this deployment's own origin and the tool's name.

export const DOCUMENT_VIEW_URI = "ui://portol/document-viewer";
export const MCP_APP_MIME = "text/html;profile=mcp-app";
export const MCP_UI_EXTENSION = "io.modelcontextprotocol/ui";
/** The tool whose result the view draws, and the only tool it asks the host to call. */
export const DOCUMENT_VIEW_TOOL = "portol_retrieve_document";

/** `_meta` for a tool whose result this view draws (both spellings: the current key and the one older hosts read). */
export const documentViewToolMeta = () => ({ ui: { resourceUri: DOCUMENT_VIEW_URI }, "ui/resourceUri": DOCUMENT_VIEW_URI });

const PAGE = String.raw`<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>Portol documents</title>
<style>
  html,body{margin:0;padding:0;background:transparent}
  body{font:14px/1.4 system-ui,-apple-system,"Segoe UI",sans-serif;color:CanvasText;padding:10px;box-sizing:border-box}
  body.full{background:Canvas;min-height:100vh}
  .line{border:1px solid color-mix(in srgb,CanvasText 22%,transparent)}
  button{font:inherit;color:inherit;background:transparent;border-radius:8px;padding:7px 11px;cursor:pointer}
  button:disabled{opacity:.4;cursor:default}
  .name{font-weight:600;margin:0;overflow-wrap:anywhere;display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;overflow:hidden}
  .type{display:inline-block;font-size:12px;border-radius:999px;padding:1px 8px;margin:4px 0 0}
  .dates{margin:6px 0 0;padding:0;list-style:none;font-size:13px;opacity:.85}
  .dates li{display:flex;justify-content:space-between;gap:12px}
  .dates span:first-child{overflow-wrap:anywhere}
  .pic{display:block;width:100%;height:auto;border-radius:10px;margin:8px 0 0;background:#fff}
  body.full .pic{max-height:calc(100vh - 190px);object-fit:contain;background:transparent}
  .none{margin:8px 0 0;padding:14px;border-radius:10px;font-size:13px;opacity:.8}
  .bar{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin:8px 0 0}
  .pager{display:flex;gap:8px;align-items:center;margin:8px 0 0}
  .pager span{flex:1;text-align:center;font-size:13px}
  .grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:10px;margin:8px 0 0}
  .card{border-radius:10px;padding:8px;text-align:left;display:block;width:100%}
  .card .pic{margin:0 0 6px;aspect-ratio:4/3;object-fit:cover}
  .card .none{margin:0 0 6px;aspect-ratio:4/3;display:flex;align-items:center;justify-content:center;text-align:center;padding:6px;box-sizing:border-box}
  .card .name{font-size:13px}
  #status{margin:0;opacity:.75}
  .count{margin:0;font-size:13px;opacity:.75}
</style></head>
<body>
<p id="status">Loading…</p>
<div id="root"></div>
<script>
(function () {
  "use strict";
  var ORIGIN = "__PORTOL_ORIGIN__", TOOL = "__PORTOL_TOOL__", WAIT_MS = 25000;
  var host = window.parent, nextId = 1, waiting = {}, ready = false;
  var docs = [], total = 0, focus = -1, busy = false, canFull = false, full = false, notice = "";
  var root = document.getElementById("root"), statusEl = document.getElementById("status");

  function post(msg) { host.postMessage(msg, "*"); }
  function note(method, params) { post({ jsonrpc: "2.0", method: method, params: params || {} }); }
  function request(method, params) {
    var id = nextId++;
    post({ jsonrpc: "2.0", id: id, method: method, params: params || {} });
    return new Promise(function (resolve, reject) {
      var timer = setTimeout(function () { delete waiting[id]; reject(new Error("timeout")); }, WAIT_MS);
      waiting[id] = { resolve: function (v) { clearTimeout(timer); resolve(v); }, reject: function (e) { clearTimeout(timer); reject(e); } };
    });
  }
  function resize() {
    if (!ready) return;
    note("ui/notifications/size-changed", { width: Math.ceil(document.documentElement.scrollWidth), height: Math.min(4000, Math.ceil(document.body.scrollHeight + 4)) });
  }
  function say(text) { statusEl.textContent = text; statusEl.style.display = text ? "block" : "none"; }
  function el(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = String(text); return e; }
  function str(v, max) { return typeof v === "string" ? v.slice(0, max) : ""; }

  // ── Reading a tool result ────────────────────────────────────────────────
  function imagesOf(result) {
    var out = [], blocks = result && Array.isArray(result.content) ? result.content : [];
    for (var i = 0; i < blocks.length; i++) {
      var b = blocks[i];
      if (b && b.type === "image" && typeof b.data === "string" && typeof b.mimeType === "string" &&
          /^image\/(jpeg|png|webp|gif)$/.test(b.mimeType) && b.data.length > 0 && b.data.length < 6000000 && /^[A-Za-z0-9+\/=]+$/.test(b.data)) {
        out.push("data:" + b.mimeType + ";base64," + b.data);
      } else if (b && b.type === "image") out.push(null);
    }
    return out;
  }
  function listOf(result) {
    var sc = result && result.structuredContent;
    if (sc && Array.isArray(sc.documents)) return { list: sc.documents, total: sc.totalMatches };
    var blocks = result && Array.isArray(result.content) ? result.content : [];
    for (var i = 0; i < blocks.length; i++) {
      if (blocks[i] && blocks[i].type === "text" && typeof blocks[i].text === "string") {
        try { var j = JSON.parse(blocks[i].text); if (j && Array.isArray(j.shown)) return { list: j.shown, total: j.totalMatches, found: j.found }; if (j && j.found === false) return { list: [], found: false }; } catch (e) { /* cut, or not JSON */ }
      }
    }
    return { list: [] };
  }
  function clean(raw, images) {
    if (!raw || typeof raw !== "object") return null;
    var id = typeof raw.id === "string" ? raw.id : "";
    if (!/^[A-Za-z0-9_-]{1,80}$/.test(id)) return null;
    var p = raw.picture && typeof raw.picture === "object" ? raw.picture : {};
    var idx = Number(p.image), src = p.attached === true && idx >= 1 && idx <= images.length ? images[idx - 1] : null;
    var dates = [];
    if (Array.isArray(raw.dates)) {
      for (var i = 0; i < raw.dates.length && dates.length < 8; i++) {
        var d = raw.dates[i];
        if (d && typeof d.label === "string" && /^\d{4}-\d{2}-\d{2}$/.test(String(d.date))) dates.push({ label: d.label.slice(0, 60), date: d.date });
      }
    }
    var pages = Math.floor(Number(p.pageCount)), page = Math.floor(Number(p.page));
    return {
      id: id, name: str(raw.name, 200) || "Document", typeLabel: str(raw.typeLabel, 60), dates: dates, src: src,
      kind: p.kind === "pdf" ? "pdf" : p.kind === "photo" ? "photo" : "other",
      pages: pages >= 1 && pages <= 100000 ? pages : 0, page: page >= 1 ? page : 1,
      reason: src ? "" : str(p.reason, 160) || (p.attached === true ? "the picture did not arrive" : "no picture"),
      partial: p.incomplete === true,
      small: false,
    };
  }
  function take(result) {
    var images = imagesOf(result), got = listOf(result), out = [];
    for (var i = 0; i < got.list.length && out.length < 6; i++) { var d = clean(got.list[i], images); if (d) out.push(d); }
    return { docs: out, total: Number(got.total) || out.length, found: got.found };
  }

  // ── Asking the host for more (the same tool, the same permission) ────────
  function fetchDoc(doc, page) {
    if (busy) return;
    busy = true; notice = ""; render();
    var args = { query: doc.name, documentId: doc.id };
    if (page) args.page = page;
    request("tools/call", { name: TOOL, arguments: args }).then(function (result) {
      var got = take(result), fresh = null;
      for (var i = 0; i < got.docs.length; i++) if (got.docs[i].id === doc.id) fresh = got.docs[i];
      busy = false;
      if (fresh && fresh.src) { doc.partial = fresh.partial; doc.src = fresh.src; doc.page = fresh.page; doc.pages = fresh.pages || doc.pages; doc.kind = fresh.kind; doc.reason = ""; doc.small = false; if (fresh.dates.length) doc.dates = fresh.dates; }
      else notice = fresh && fresh.reason ? "Couldn't show that: " + fresh.reason + "." : "Couldn't load that just now.";
      render();
    }, function () { busy = false; notice = "Couldn't load that just now."; render(); });
  }
  function openInPortol(doc) {
    if (!/^https:\/\/[a-z0-9.-]+(:\d+)?$/.test(ORIGIN)) return;
    request("ui/open-link", { url: ORIGIN + "/#/documents/" + doc.id }).catch(function () {});
  }
  function toggleFull() {
    request("ui/request-display-mode", { mode: full ? "inline" : "fullscreen" }).then(function (r) {
      if (r && typeof r.mode === "string") setMode(r.mode);
    }, function () {});
  }
  function setMode(mode) { full = mode === "fullscreen"; document.body.className = full ? "full" : ""; render(); }

  // ── Drawing ──────────────────────────────────────────────────────────────
  function fmt(date) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date); if (!m) return date;
    try { return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" }); } catch (e) { return date; }
  }
  function picture(doc, onload) {
    if (!doc.src) return el("div", "none line", doc.kind === "pdf" ? "No preview: " + doc.reason + "." : "No picture: " + doc.reason + ".");
    var img = el("img", "pic line");
    img.alt = doc.name; img.onload = onload; img.onerror = function () { doc.src = null; doc.reason = "it could not be drawn here"; render(); };
    img.src = doc.src;
    return img;
  }
  function single(doc) {
    var box = el("div");
    if (docs.length > 1) { var back = el("button", "line", "‹ All " + docs.length + " documents"); back.onclick = function () { focus = -1; notice = ""; render(); }; box.appendChild(back); }
    var head = el("div"); head.style.marginTop = docs.length > 1 ? "8px" : "0";
    head.appendChild(el("p", "name", doc.name));
    if (doc.typeLabel) head.appendChild(el("span", "type line", doc.typeLabel + (doc.kind === "pdf" ? " · PDF" : "")));
    box.appendChild(head);
    box.appendChild(picture(doc, resize));
    if (doc.kind === "pdf" && doc.pages > 1) {
      var pager = el("div", "pager"), prev = el("button", "line", "‹ Previous"), next = el("button", "line", "Next ›");
      prev.disabled = busy || doc.page <= 1; next.disabled = busy || doc.page >= doc.pages;
      prev.onclick = function () { fetchDoc(doc, doc.page - 1); }; next.onclick = function () { fetchDoc(doc, doc.page + 1); };
      prev.setAttribute("aria-label", "Previous page"); next.setAttribute("aria-label", "Next page");
      pager.appendChild(prev); pager.appendChild(el("span", "", busy ? "Loading…" : "Page " + doc.page + " of " + doc.pages)); pager.appendChild(next);
      box.appendChild(pager);
    } else if (busy) box.appendChild(el("p", "count", "Loading…"));
    if (doc.partial && doc.src) box.appendChild(el("p", "count", "Part of this page is not shown here. Open it in Portol to see all of it."));
    if (notice) box.appendChild(el("p", "count", notice));
    if (doc.dates.length) {
      var ul = el("ul", "dates");
      for (var i = 0; i < doc.dates.length; i++) { var li = el("li"); li.appendChild(el("span", "", doc.dates[i].label)); li.appendChild(el("span", "", fmt(doc.dates[i].date))); ul.appendChild(li); }
      box.appendChild(ul);
    }
    var bar = el("div", "bar");
    if (canFull) { var f = el("button", "line", full ? "Exit full screen" : "Full screen"); f.onclick = toggleFull; bar.appendChild(f); }
    if (/^https:\/\//.test(ORIGIN)) { var o = el("button", "line", "Open in Portol"); o.onclick = function () { openInPortol(doc); }; bar.appendChild(o); }
    if (bar.childNodes.length) box.appendChild(bar);
    return box;
  }
  function gallery() {
    var box = el("div");
    box.appendChild(el("p", "count", docs.length + " documents" + (total > docs.length ? " of " + total + " that match" : "")));
    var grid = el("div", "grid");
    docs.forEach(function (doc, i) {
      var card = el("button", "card line");
      card.setAttribute("aria-label", "Open " + doc.name);
      card.appendChild(picture(doc, resize));
      card.appendChild(el("p", "name", doc.name));
      if (doc.typeLabel) card.appendChild(el("span", "type line", doc.typeLabel + (doc.kind === "pdf" && doc.pages > 1 ? " · " + doc.pages + " pages" : "")));
      card.onclick = function () {
        focus = i; notice = ""; render();
        // Shown small beside the others: ask for this one at full size, once.
        if (doc.small && doc.src) { doc.small = false; fetchDoc(doc, doc.kind === "pdf" ? doc.page : 0); }
      };
      grid.appendChild(card);
    });
    box.appendChild(grid);
    if (canFull) { var bar = el("div", "bar"), f = el("button", "line", full ? "Exit full screen" : "Full screen"); f.onclick = toggleFull; bar.appendChild(f); box.appendChild(bar); }
    return box;
  }
  function render() {
    while (root.firstChild) root.removeChild(root.firstChild);
    if (docs.length === 0) { resize(); return; }
    say("");
    root.appendChild(docs.length === 1 || focus >= 0 ? single(docs[focus >= 0 ? focus : 0]) : gallery());
    resize();
  }
  function show(result) {
    var got = take(result);
    docs = got.docs; total = got.total; focus = -1; busy = false; notice = "";
    if (docs.length > 1) for (var i = 0; i < docs.length; i++) docs[i].small = true;
    if (docs.length === 0) { say(got.found === false ? "No matching document." : "Nothing to show."); render(); return; }
    render();
    // The host handed over the details without the picture (some cut a large
    // result): ask for the one document again, once.
    if (docs.length === 1 && !docs[0].src && docs[0].reason === "the picture did not arrive") fetchDoc(docs[0], 0);
  }

  window.addEventListener("message", function (event) {
    if (event.source !== host) return; // only the host that framed this page
    var d = event.data;
    if (!d || typeof d !== "object" || d.jsonrpc !== "2.0") return;
    if (d.id != null && !d.method) {
      var w = waiting[d.id]; if (!w) return; delete waiting[d.id];
      if (d.error) w.reject(d.error); else w.resolve(d.result);
      return;
    }
    if (d.method === "ui/notifications/tool-result") { try { show(d.params); } catch (e) { say("Nothing to show."); } }
    else if (d.method === "ui/notifications/tool-cancelled") { say("Cancelled."); resize(); }
    else if (d.method === "ui/notifications/host-context-changed") {
      var c = d.params || {};
      if (Array.isArray(c.availableDisplayModes)) canFull = c.availableDisplayModes.indexOf("fullscreen") >= 0;
      if (typeof c.displayMode === "string") setMode(c.displayMode); else render();
    }
    else if (d.method === "ui/resource-teardown" && d.id != null) post({ jsonrpc: "2.0", id: d.id, result: {} });
    else if (d.method === "ping" && d.id != null) post({ jsonrpc: "2.0", id: d.id, result: {} });
  });

  // Nothing is said to the host before it has answered the handshake.
  function begin(answer) {
    if (ready) return; ready = true;
    var ctx = answer && answer.hostContext ? answer.hostContext : {};
    if (Array.isArray(ctx.availableDisplayModes)) canFull = ctx.availableDisplayModes.indexOf("fullscreen") >= 0;
    if (ctx.displayMode === "fullscreen") { full = true; document.body.className = "full"; }
    note("ui/notifications/initialized");
    resize();
    if (typeof ResizeObserver === "function") new ResizeObserver(resize).observe(document.body);
  }
  request("ui/initialize", { appInfo: { name: "Portol documents", version: "2.0.0" }, appCapabilities: { availableDisplayModes: ["inline", "fullscreen"] }, protocolVersion: "2026-01-26" })
    .then(begin, function () { begin(null); });
})();
</script>
</body></html>`;

/** This deployment's own origin, as the view may use it (https, or this machine in a test). Anything else: no link. */
export function viewOrigin(baseUrl: unknown): string {
  const s = String(baseUrl || "").replace(/\/+$/, "");
  return /^https:\/\/[a-z0-9.-]+(:\d+)?$/.test(s) ? s : "";
}

/** The page as served: the fixed markup with this deployment's origin and the tool's name set. */
export function documentViewHtml(baseUrl?: unknown): string {
  return PAGE.replace("__PORTOL_ORIGIN__", viewOrigin(baseUrl)).replace("__PORTOL_TOOL__", DOCUMENT_VIEW_TOOL);
}
/** The page with no origin (no "Open in Portol"): what tests inspect. */
export const DOCUMENT_VIEW_HTML = documentViewHtml("");

/** The `resources/read` answer for the view (null: not a resource this server has). */
export function readMcpResource(uri: unknown, baseUrl?: unknown) {
  if (uri !== DOCUMENT_VIEW_URI) return null;
  return { contents: [{ uri: DOCUMENT_VIEW_URI, mimeType: MCP_APP_MIME, text: documentViewHtml(baseUrl), _meta: { ui: { prefersBorder: true } } }] };
}
export const listedMcpResources = () => [{ uri: DOCUMENT_VIEW_URI, name: "Portol document viewer", description: "Shows the documents portol_retrieve_document returned: photos, PDF pages, names and dates.", mimeType: MCP_APP_MIME }];
