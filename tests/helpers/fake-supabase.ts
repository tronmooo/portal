// tests/helpers/fake-supabase.ts
//
// A small in-memory stand-in for the Supabase (PostgREST) client: the query
// builder calls the server makes against a handful of tables — select / insert
// / update / delete, the equality and range filters, order, limit, range,
// single / maybeSingle — over plain arrays a test can seed and read back.
//
// It refuses what it does not model: an unknown builder method throws, so a
// query this double cannot evaluate fails the test instead of quietly
// matching every row.

export interface FakeSupabase {
  /** Rows by table name. Seed them; read them back after a write. */
  tables: Record<string, any[]>;
  /** A table named here answers every query with this error. */
  fail: Record<string, { message: string; code?: string }>;
  /** Every query that ran: table and operation. */
  log: Array<{ table: string; op: "select" | "insert" | "update" | "delete" }>;
  /** Tables whose inserted rows get an `id` when they carry none (as a uuid default
   *  column would). Empty by default, so a test reading rows back sees what was sent. */
  autoId: Set<string>;
  from: (table: string) => any;
}

export function makeFakeSupabase(seed: Record<string, any[]> = {}): FakeSupabase {
  const db: FakeSupabase = { tables: {}, fail: {}, log: [], autoId: new Set(), from: () => undefined };
  let nextId = 0;
  for (const [k, v] of Object.entries(seed)) db.tables[k] = v.map((r) => ({ ...r }));

  db.from = (table: string) => {
    const rows = () => (db.tables[table] ||= []);
    let op: "select" | "insert" | "update" | "delete" = "select";
    let payload: any = null;
    let wantCount = false;
    let mode: "many" | "single" | "maybeSingle" = "many";
    let limit: number | null = null;
    let range: [number, number] | null = null;
    const filters: Array<(r: any) => boolean> = [];
    const orders: Array<{ col: string; asc: boolean }> = [];

    const run = () => {
      db.log.push({ table, op });
      if (db.fail[table]) return { data: null, error: db.fail[table], count: null };
      const match = (r: any) => filters.every((f) => f(r));
      let out: any[];
      if (op === "insert") {
        out = (Array.isArray(payload) ? payload : [payload]).map((r) => ({ ...r }));
        if (db.autoId.has(table)) for (const r of out) if (r.id == null) r.id = `${table}-${++nextId}`;
        rows().push(...out);
      } else if (op === "update") {
        out = rows().filter(match);
        for (const r of out) Object.assign(r, payload);
      } else if (op === "delete") {
        out = rows().filter(match);
        db.tables[table] = rows().filter((r) => !match(r));
      } else {
        out = rows().filter(match);
      }
      out = out.map((r) => ({ ...r }));
      for (const o of [...orders].reverse()) {
        out.sort((a, b) => {
          const x = a[o.col], y = b[o.col];
          const c = x === y ? 0 : (x == null ? -1 : y == null ? 1 : x < y ? -1 : 1);
          return o.asc ? c : -c;
        });
      }
      const count = out.length;
      if (range) out = out.slice(range[0], range[1] + 1);
      if (limit != null) out = out.slice(0, limit);
      if (mode === "single") {
        if (out.length !== 1) return { data: null, error: { message: "JSON object requested, multiple (or no) rows returned", code: "PGRST116" }, count: null };
        return { data: out[0], error: null, count: null };
      }
      if (mode === "maybeSingle") {
        if (out.length > 1) return { data: null, error: { message: "JSON object requested, multiple rows returned", code: "PGRST116" }, count: null };
        return { data: out[0] ?? null, error: null, count: null };
      }
      return { data: out, error: null, count: wantCount ? count : null };
    };

    const q: any = {
      select: (_cols?: string, opts?: { count?: string }) => { if (opts?.count) wantCount = true; return q; },
      insert: (v: any) => { op = "insert"; payload = v; return q; },
      // A real upsert on the named conflict columns: a row that matches all of
      // them is updated in place (keeping its id), any other row is inserted.
      upsert: (v: any, opts?: { onConflict?: string }) => {
        const cols = String(opts?.onConflict || "id").split(",").map((c) => c.trim()).filter(Boolean);
        const fresh: any[] = [];
        for (const r of (Array.isArray(v) ? v : [v])) {
          const hit = rows().find((x) => cols.every((c) => x[c] === r[c]));
          if (hit) Object.assign(hit, r); else fresh.push(r);
        }
        op = "insert"; payload = fresh; return q;
      },
      update: (v: any) => { op = "update"; payload = v; return q; },
      delete: () => { op = "delete"; return q; },
      eq: (c: string, v: any) => { filters.push((r) => r[c] === v); return q; },
      neq: (c: string, v: any) => { filters.push((r) => r[c] !== v); return q; },
      in: (c: string, vs: any[]) => { filters.push((r) => vs.includes(r[c])); return q; },
      gte: (c: string, v: any) => { filters.push((r) => r[c] >= v); return q; },
      lte: (c: string, v: any) => { filters.push((r) => r[c] <= v); return q; },
      gt: (c: string, v: any) => { filters.push((r) => r[c] > v); return q; },
      lt: (c: string, v: any) => { filters.push((r) => r[c] < v); return q; },
      is: (c: string, v: any) => { filters.push((r) => (r[c] ?? null) === v); return q; },
      order: (c: string, o?: { ascending?: boolean }) => { orders.push({ col: c, asc: o?.ascending !== false }); return q; },
      limit: (n: number) => { limit = n; return q; },
      range: (a: number, b: number) => { range = [a, b]; return q; },
      single: () => { mode = "single"; return q; },
      maybeSingle: () => { mode = "maybeSingle"; return q; },
      then: (resolve: (v: any) => any, reject?: (e: any) => any) => {
        try { return Promise.resolve(run()).then(resolve, reject); } catch (e) { return reject ? reject(e) : Promise.reject(e); }
      },
    };
    return new Proxy(q, {
      get(target, prop: string | symbol) {
        if (typeof prop === "symbol" || prop in target) return target[prop as any];
        throw new Error(`fake-supabase: .${String(prop)}() is not modelled (table "${table}")`);
      },
    });
  };
  return db;
}
