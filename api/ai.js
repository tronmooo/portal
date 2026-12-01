let handlerReady = null;

async function loadHandler() {
  if (!handlerReady) {
    handlerReady = import("./_bundle.mjs").then(() => globalThis.__PORTOL_HANDLER);
  }
  return handlerReady;
}

export default async function(req, res) {
  try {
    const handler = await loadHandler();
    if (typeof handler === "function") {
      return handler(req, res);
    }
    res.statusCode = 500;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ error: "Handler not loaded" }));
  } catch(e) {
    res.statusCode = 500;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ error: "Load failed: " + e.message }));
  }
}

// Dependency-trace hint, never called at runtime: sharp is external to the
// esbuild bundle (native binaries) and its only real import sits in a
// code-split chunk that Vercel's tracer doesn't analyze (chunks ship via
// includeFiles). This literal import makes the tracer package
// node_modules/sharp with the function. If it's still absent at runtime,
// loadSharp() in supabase-storage degrades gracefully to serving originals.
export async function __traceSharp() { return import("sharp"); }

// Chat SSE streaming (routes.ts /api/chat?stream=1) requires response streaming.
export const config = { supportsResponseStreaming: true };

// Dependency-trace hints, never called at runtime (AI function only: it serves /api/mcp).
// PDF page previews load pdf.js and a native canvas through guarded dynamic
// imports inside a code-split chunk the tracer does not analyze; these literal
// imports make it package both. If either is absent at runtime the preview is
// reported as not available (server/document-image.ts).
export async function __tracePdfPreview() { return [import("pdfjs-dist/legacy/build/pdf.mjs"), import("pdfjs-dist/legacy/build/pdf.worker.mjs"), import("@napi-rs/canvas")]; }

// Cold-start head start (AI lambda only): begin parsing the ai-engine chunk
// graph the moment the base bundle is up, in parallel with the first request,
// instead of serialized inside its processMessage call.
loadHandler().then(() => { try { globalThis.__PORTOL_WARM_AI?.(); } catch {} }).catch(() => {});
