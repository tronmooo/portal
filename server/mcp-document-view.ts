// The picture of a document, DRAWN in the conversation of an app that can host
// an MCP App (the `io.modelcontextprotocol/ui` extension, spec 2026-01-26).
//
// Owner, 2026-12-01, with a screenshot of Claude on a phone: the connector
// returned the driver's-license photo (the model read the address off it) and
// the chat showed only text — "it's not showing the actual photo". A tool's
// `image` block reaches the model; whether the PERSON sees it is the client's,
// and Claude does not draw it in the chat. What a client does draw is a view
// the server supplies: the tool names a `ui://` resource, the client loads this
// page into a sandboxed frame and posts the tool's result to it.
//
// The page holds NO data and asks the network for nothing (the host's default
// policy allows inline script and `data:` images, nothing else): it shows the
// image block of the result it is handed. It is one fixed string — nothing
// from a record, a model or a request is ever written into its markup.

export const DOCUMENT_VIEW_URI = "ui://portol/document-picture";
export const MCP_APP_MIME = "text/html;profile=mcp-app";
export const MCP_UI_EXTENSION = "io.modelcontextprotocol/ui";
/** The tool the view may call again when the host handed it a result without the picture. */
export const DOCUMENT_VIEW_TOOL = "portol_retrieve_document";

/** `_meta` for a tool whose result this view draws (both spellings: the current key and the one older hosts read). */
export const documentViewToolMeta = () => ({ ui: { resourceUri: DOCUMENT_VIEW_URI }, "ui/resourceUri": DOCUMENT_VIEW_URI });

export const DOCUMENT_VIEW_HTML = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>Portol document</title>
<style>
  html,body{margin:0;padding:0;background:transparent}
  body{font:14px/1.4 system-ui,-apple-system,"Segoe UI",sans-serif;color:CanvasText;padding:8px}
  #name{font-weight:600;margin:0 0 6px;overflow-wrap:anywhere}
  #pic{display:none;width:100%;height:auto;border-radius:10px}
  #status{margin:0;opacity:.75}
  #open{display:none;margin:8px 0 0;padding:8px 12px;border-radius:8px;border:1px solid color-mix(in srgb,CanvasText 25%,transparent);background:transparent;color:inherit;font:inherit}
</style></head>
<body>
<p id="name"></p>
<img id="pic" alt="">
<p id="status">Loading the picture…</p>
<button id="open" type="button">Open in Portol</button>
<script>
(function () {
  var host = window.parent, nextId = 1, waiting = {}, asked = false, link = "", ready = false;
  var $ = function (id) { return document.getElementById(id); };
  function note(method, params) { host.postMessage({ jsonrpc: "2.0", method: method, params: params || {} }, "*"); }
  function request(method, params) {
    var id = nextId++;
    host.postMessage({ jsonrpc: "2.0", id: id, method: method, params: params || {} }, "*");
    return new Promise(function (resolve, reject) { waiting[id] = { resolve: resolve, reject: reject }; });
  }
  function resize() {
    if (!ready) return;
    var el = document.documentElement;
    note("ui/notifications/size-changed", { width: Math.ceil(el.scrollWidth), height: Math.ceil(document.body.scrollHeight + 16) });
  }
  function say(text) { $("status").textContent = text; $("status").style.display = text ? "block" : "none"; resize(); }
  function details(result) {
    var blocks = (result && result.content) || [];
    for (var i = 0; i < blocks.length; i++) {
      if (blocks[i] && blocks[i].type === "text") { try { return JSON.parse(blocks[i].text); } catch (e) { /* cut or not JSON */ } }
    }
    return null;
  }
  function picture(result) {
    var blocks = (result && result.content) || [];
    for (var i = 0; i < blocks.length; i++) {
      var b = blocks[i];
      if (b && b.type === "image" && /^image\\/(jpeg|png|webp|gif)$/.test(String(b.mimeType)) && /^[A-Za-z0-9+\\/=]+$/.test(String(b.data))) return b;
    }
    return null;
  }
  function show(result) {
    var info = details(result) || {};
    var doc = info.document || {};
    if (typeof doc.name === "string") $("name").textContent = doc.name;
    if (typeof info.openInPortol === "string" && /^https:\\/\\//.test(info.openInPortol)) { link = info.openInPortol; $("open").style.display = "inline-block"; }
    var img = picture(result);
    if (img) {
      var el = $("pic");
      el.onload = function () { say(""); };
      el.onerror = function () { el.style.display = "none"; say("The picture could not be drawn here."); };
      el.alt = typeof doc.name === "string" ? doc.name : "Document";
      el.style.display = "block";
      el.src = "data:" + img.mimeType + ";base64," + img.data;
      say("");
      return;
    }
    // The host handed over the details without the picture (some cut a large
    // result): ask for this one document again, once.
    var attached = info.picture && info.picture.attached === true;
    if (attached && !asked && typeof doc.id === "string") {
      asked = true;
      request("tools/call", { name: "${DOCUMENT_VIEW_TOOL}", arguments: { query: String(doc.name || "document"), documentId: doc.id } })
        .then(function (again) { if (picture(again)) show(again); else say("The picture is in Portol."); })
        .catch(function () { say("The picture is in Portol."); });
      return;
    }
    var why = info.picture && typeof info.picture.reason === "string" ? info.picture.reason : "";
    say(info.found === false ? "No matching document." : why ? "No picture to show: " + why + "." : "No picture to show.");
  }
  window.addEventListener("message", function (event) {
    var d = event.data;
    if (!d || d.jsonrpc !== "2.0") return;
    if (d.id != null && !d.method) {
      var w = waiting[d.id]; if (!w) return; delete waiting[d.id];
      if (d.error) w.reject(d.error); else w.resolve(d.result);
      return;
    }
    if (d.method === "ui/notifications/tool-result") show(d.params);
    else if (d.method === "ui/notifications/tool-cancelled") say("Cancelled.");
    else if (d.method === "ui/resource-teardown" && d.id != null) host.postMessage({ jsonrpc: "2.0", id: d.id, result: {} }, "*");
    else if (d.method === "ping" && d.id != null) host.postMessage({ jsonrpc: "2.0", id: d.id, result: {} }, "*");
  });
  $("open").addEventListener("click", function () { if (link) request("ui/open-link", { url: link }).catch(function () {}); });
  // Nothing is said to the host before it has answered the handshake.
  function begin() {
    if (ready) return; ready = true;
    note("ui/notifications/initialized");
    resize();
    if (typeof ResizeObserver === "function") new ResizeObserver(resize).observe(document.body);
  }
  request("ui/initialize", { appInfo: { name: "Portol document", version: "1.0.0" }, appCapabilities: {}, protocolVersion: "2026-01-26" })
    .then(begin, begin);
})();
</script>
</body></html>`;

/** The `resources/read` answer for the view (null: not a resource this server has). */
export function readMcpResource(uri: unknown) {
  if (uri !== DOCUMENT_VIEW_URI) return null;
  return { contents: [{ uri: DOCUMENT_VIEW_URI, mimeType: MCP_APP_MIME, text: DOCUMENT_VIEW_HTML, _meta: { ui: { prefersBorder: true } } }] };
}
export const listedMcpResources = () => [{ uri: DOCUMENT_VIEW_URI, name: "Portol document picture", description: "Shows the picture of the document portol_retrieve_document returned.", mimeType: MCP_APP_MIME }];
