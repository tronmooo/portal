// tests/helpers/fake-postgrest.ts
//
// An in-memory PostgREST behind `fetch`, so the REAL supabase-js client — and
// therefore the real SupabaseStorage and its storage read layer
// (server/storage-data-environment.ts) — can run in a test. Requests for
// FAKE_SUPABASE_URL are answered here from plain arrays; everything else goes
// to the real fetch (the route harness's own loopback server).
//
// It models what the storage layer's reads use: eq / neq / is / in / gt / gte
// / lt / lte / like / ilike / cs, `not.` negation, order, limit, offset,
// `Prefer: count=exact`, HEAD, and a single-object Accept. `or=` and
// embedded resources are not modelled (an `or` passes every row). Writes
// (POST / PATCH / DELETE) apply to the arrays. An RPC answers null.
// `missingColumns` makes a filter on that column fail as Postgres does when
// the column is not there (42703).

export const FAKE_SUPABASE_URL = "https://fake-postgrest.test";

export interface FakePostgrest {
  tables: Record<string, any[]>;
  /** "table.column" pairs a filter on which fails with 42703. */
  missingColumns: Set<string>;
  /** Every request: method, table and the raw query string. */
  requests: Array<{ method: string; table: string; query: string }>;
  restore: () => void;
}

function parseValue(v: string): any {
  if (v === "null") return null;
  if (v === "true") return true;
  if (v === "false") return false;
  return v;
}

function cmp(a: any, b: any): number {
  if (a == null && b == null) return 0;
  if (a == null) return -1;
  if (b == null) return 1;
  const na = Number(a), nb = Number(b);
  if (typeof a !== "boolean" && a !== "" && b !== "" && Number.isFinite(na) && Number.isFinite(nb)) return na - nb;
  return String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0;
}

function test(row: any, column: string, expr: string): boolean {
  let negate = false;
  if (expr.startsWith("not.")) { negate = true; expr = expr.slice(4); }
  const dot = expr.indexOf(".");
  const op = expr.slice(0, dot);
  const raw = expr.slice(dot + 1);
  const val = row[column];
  let ok: boolean;
  switch (op) {
    case "eq": ok = val != null && String(val) === raw; break;
    case "neq": ok = val != null && String(val) !== raw; break;
    case "is": ok = raw === "null" ? val == null : val === parseValue(raw); break;
    case "in": {
      const items = raw.replace(/^\(|\)$/g, "").split(",").map((x) => x.replace(/^"|"$/g, ""));
      ok = val != null && items.includes(String(val));
      break;
    }
    case "gt": ok = val != null && cmp(val, raw) > 0; break;
    case "gte": ok = val != null && cmp(val, raw) >= 0; break;
    case "lt": ok = val != null && cmp(val, raw) < 0; break;
    case "lte": ok = val != null && cmp(val, raw) <= 0; break;
    case "like": case "ilike": {
      const re = new RegExp(`^${raw.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/[*%]/g, ".*")}$`, op === "ilike" ? "i" : "");
      ok = val != null && re.test(String(val));
      break;
    }
    case "cs": {
      let want: any[] = [];
      try { want = JSON.parse(raw); } catch { want = raw.replace(/^\{|\}$/g, "").split(",").filter(Boolean).map((x) => x.replace(/^"|"$/g, "")); }
      const have = Array.isArray(val) ? val.map(String) : [];
      ok = Array.isArray(want) ? want.every((w) => have.includes(String(w))) : true;
      break;
    }
    default: ok = true; // not modelled: passes
  }
  return negate ? !ok : ok;
}

const RESERVED = new Set(["select", "order", "limit", "offset", "or", "and", "on_conflict", "columns"]);

export function installFakePostgrest(seed: Record<string, any[]> = {}): FakePostgrest {
  const real = globalThis.fetch;
  const state: FakePostgrest = {
    tables: Object.fromEntries(Object.entries(seed).map(([k, v]) => [k, v.map((r) => ({ ...r }))])),
    missingColumns: new Set(),
    requests: [],
    restore: () => { globalThis.fetch = real; },
  };
  const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
    new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });

  globalThis.fetch = (async (input: any, init?: any) => {
    const url = new URL(String(typeof input === "string" || input instanceof URL ? input : input?.url));
    if (url.origin !== FAKE_SUPABASE_URL) return real(input, init);
    const method = String(init?.method || "GET").toUpperCase();
    const m = /^\/rest\/v1\/(.+)$/.exec(url.pathname);
    if (!m) return json({ message: "not served by the fake" }, 404);
    if (m[1].startsWith("rpc/")) return json(null);
    const table = m[1];
    state.requests.push({ method, table, query: url.search });
    const rows = (state.tables[table] ||= []);
    const headers = new Headers(init?.headers || {});
    const filters: Array<[string, string]> = [];
    for (const [k, v] of url.searchParams.entries()) if (!RESERVED.has(k)) filters.push([k, v]);
    for (const [k] of filters) {
      if (state.missingColumns.has(`${table}.${k}`)) {
        return json({ code: "42703", message: `column ${table}.${k} does not exist`, details: null, hint: null }, 400);
      }
    }
    const match = (r: any) => filters.every(([k, v]) => test(r, k, v));
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    let out: any[];
    if (method === "POST") {
      const list = (Array.isArray(body) ? body : [body]).map((r: any) => ({ ...r }));
      for (const r of list) {
        const at = r.id != null ? rows.findIndex((x) => x.id === r.id) : -1;
        if (at >= 0) rows[at] = { ...rows[at], ...r }; else rows.push(r);
      }
      out = list;
    } else if (method === "PATCH") {
      out = rows.filter(match);
      for (const r of out) Object.assign(r, body);
    } else if (method === "DELETE") {
      out = rows.filter(match);
      state.tables[table] = rows.filter((r) => !match(r));
    } else {
      out = rows.filter(match);
      const order = url.searchParams.get("order");
      if (order) {
        const keys = order.split(",").map((o) => { const [col, dir] = o.split("."); return { col, desc: dir === "desc" }; });
        out = [...out].sort((a, b) => { for (const k of keys) { const c = cmp(a[k.col], b[k.col]); if (c) return k.desc ? -c : c; } return 0; });
      }
    }
    out = out.map((r) => ({ ...r }));
    const total = out.length;
    const offset = Number(url.searchParams.get("offset") || 0);
    const limit = url.searchParams.get("limit");
    if (offset) out = out.slice(offset);
    if (limit != null) out = out.slice(0, Number(limit));
    const extra: Record<string, string> = {};
    if (/count=exact/.test(headers.get("Prefer") || "")) extra["Content-Range"] = `0-${Math.max(0, out.length - 1)}/${total}`;
    if (method === "HEAD") return new Response(null, { status: 200, headers: extra });
    if (/vnd\.pgrst\.object/.test(headers.get("Accept") || "")) {
      if (out.length !== 1) return json({ code: "PGRST116", message: "JSON object requested, multiple (or no) rows returned", details: `The result contains ${out.length} rows` }, 406);
      return json(out[0], 200, extra);
    }
    return json(out, method === "POST" ? 201 : 200, extra);
  }) as typeof fetch;
  return state;
}
