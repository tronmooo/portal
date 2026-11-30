// The migration pipeline's safety rules (scripts/db/migration-safety.ts):
// which migrations the pipeline may apply on its own, which wait for the
// owner's approval, and which it refuses. Owner, 2026-11-30: "Preserve
// approval requirements for destructive SQL, irreversible changes, changes to
// existing customer data, and security-sensitive operations."
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  classifyMigration,
  isPipelineMigration,
  ledgerNamesFor,
  migrationVersion,
  sortMigrations,
  splitStatements,
} from "../scripts/db/migration-safety";

const lane = (sql: string) => classifyMigration(sql).lane;
const rules = (sql: string) => classifyMigration(sql).reasons.map((r) => r.rule);
const migration = (f: string) => fs.readFileSync(path.join(__dirname, "..", "migrations", f), "utf8");

describe("which files are the pipeline's", () => {
  it("takes files dated from the cutoff on, never the hand-applied history", () => {
    expect(isPipelineMigration("20261130_journal_reflections.sql")).toBe(true);
    expect(isPipelineMigration("20261201093000_add_thing.sql")).toBe(true);
    expect(isPipelineMigration("20261127_ai_mode_library.sql")).toBe(false);
    expect(isPipelineMigration("20260701_drop_obligations.sql")).toBe(false);
    expect(isPipelineMigration("011_fk_covering_indexes.sql")).toBe(false);
    expect(isPipelineMigration("notes.md")).toBe(false);
  });
  it("orders by version, then name", () => {
    expect(sortMigrations(["20261201_b.sql", "20261130_z.sql", "20261130_a.sql", "20261130120000_m.sql"]))
      .toEqual(["20261130_a.sql", "20261130_z.sql", "20261130120000_m.sql", "20261201_b.sql"]);
    expect(migrationVersion("20261130_a.sql")).toBe("20261130000000");
  });
  it("recognises a file the Supabase dashboard recorded without its date", () => {
    expect(ledgerNamesFor("20261130_journal_reflections.sql")).toEqual(["20261130_journal_reflections", "journal_reflections"]);
  });
});

describe("splitting", () => {
  it("does not split inside a function body, a string or a comment", () => {
    const s = splitStatements(`
      -- a comment; with a semicolon
      create function f() returns int language sql as $$ select 1; $$;
      insert into t values ('a;b');
      /* block; comment */ select 2;`);
    expect(s.map((x) => x.code.split(" ")[0])).toEqual(["CREATE", "INSERT", "SELECT"]);
    expect(s[0].bodies[0]).toContain("select 1;");
  });
});

describe("routine: applied without asking", () => {
  it("a new table with row-level security and own-row policies", () => {
    expect(lane(`
      create table if not exists public.things (id uuid primary key, user_id uuid not null);
      alter table public.things enable row level security;
      drop policy if exists "own" on public.things;
      create policy "own" on public.things for select using ((select auth.uid()) = user_id);
      create index if not exists things_user_idx on public.things (user_id);
      revoke all on public.things from anon;`)).toBe("routine");
  });
  it("a nullable column, a constraint, an index and a comment on an existing table", () => {
    expect(lane(`
      alter table public.tasks add column if not exists snoozed_until timestamptz;
      alter table public.tasks add constraint tasks_x_chk check (priority >= 0) not valid;
      create unique index if not exists artifacts_share_token_uq on public.artifacts ((metadata->>'shareToken')) where metadata->>'shareToken' is not null;
      comment on column public.tasks.snoozed_until is 'until when';`)).toBe("routine");
  });
  it("an invoker trigger function replaced with its trigger", () => {
    expect(lane(`
      create or replace function public.touch() returns trigger language plpgsql set search_path = public as $$ begin new.updated_at := now(); return new; end $$;
      drop trigger if exists t_touch on public.notes;
      create trigger t_touch before update on public.notes for each row execute function public.touch();`)).toBe("routine");
  });
  it("a DO block that only checks a precondition", () => {
    expect(lane(`do $$ begin if not exists (select 1 from pg_tables where tablename = 'x') then raise exception 'missing'; end if; end $$;`)).toBe("routine");
  });
  it("the AI Reflection migration (one new table, nothing existing touched)", () => {
    expect(lane(migration("20261130_journal_reflections.sql"))).toBe("routine");
  });
});

describe("approval: waits for the owner", () => {
  it.each([
    ["drop table public.old_things;", "destructive"],
    ["alter table public.tasks drop column notes;", "destructive"],
    ["alter table public.tasks rename column notes to body;", "rename"],
    ["alter table public.tasks alter column priority type bigint;", "column-type"],
    ["truncate public.tasks;", "destructive"],
    ["delete from public.tasks where done;", "destructive"],
    ["update public.tasks set done = true where id = '1';", "data-change"],
    ["insert into public.profile_type_definitions (key) values ('x');", "data-change"],
    ["do $$ begin update public.tasks set done = true; end $$;", "data-change"],
    ["do $$ begin execute 'drop table x'; end $$;", "dynamic-sql"],
    ["create or replace function public.f() returns int language sql security definer set search_path = public as $$ select 1 $$;", "security-definer"],
    ["grant select on public.tasks to anon;", "grant"],
    ["create policy p on public.tasks for select using ((select auth.uid()) = user_id);", "policy-existing-table"],
    ["alter table public.tasks disable row level security;", "rls-off"],
    ["create view public.v as select * from public.tasks;", "view-bypasses-rls"],
    ["create extension if not exists pg_net;", "security-sensitive"],
    ["insert into storage.buckets (id, name, public) values ('b', 'b', true);", "managed-schema"],
    ["create policy p on storage.objects for select to authenticated using (bucket_id = 'b');", "managed-schema"],
    ["alter table auth.users add column x int;", "managed-schema"],
    ["select cron.schedule('x', '* * * * *', 'select 1');", "select-call"],
    ["listen something;", "unrecognised"],
  ])("%s", (sql, rule) => {
    expect(lane(sql)).toBe("approval");
    expect(rules(sql)).toContain(rule);
  });
  it("a wide-open policy, even on a table the file creates", () => {
    const sql = `create table public.t (id int primary key); alter table public.t enable row level security;
      create policy p on public.t for select to anon using (true);`;
    expect(lane(sql)).toBe("approval");
    expect(rules(sql)).toContain("open-policy");
  });
  it("a file that asks to allow a security finding", () => {
    expect(lane(`-- pipeline-allow: public_bucket:x\ncreate index if not exists i on public.tasks (id);`)).toBe("approval");
  });
  it("the tracker trigger (SECURITY DEFINER) and the orphan cleanup (changes rows)", () => {
    expect(rules(migration("20261130_tracker_soft_delete_cascade.sql"))).toEqual(["security-definer"]);
    expect(rules(migration("20261130_tracker_orphans_retire.sql"))).toEqual(["data-change"]);
  });
  it("a file shaped like Tutorial Studio's (storage bucket, storage policies, definer, an allowed public bucket)", () => {
    const studio = classifyMigration(`-- pipeline-allow: public_bucket:tutorial-studio
      insert into storage.buckets (id, name, public) values ('tutorial-studio', 'tutorial-studio', true) on conflict (id) do nothing;
      create policy studio_read on storage.objects for select to authenticated using (bucket_id = 'tutorial-studio');
      create or replace function public.studio_enqueue() returns uuid language plpgsql security definer set search_path = public as $$ begin return null; end $$;`);
    expect(studio.lane).toBe("approval");
    expect(studio.allow).toEqual(["public_bucket:tutorial-studio"]);
    expect(studio.reasons.map((r) => r.rule)).toEqual(expect.arrayContaining(["security-definer", "managed-schema"]));
  });
  it("the July migration that dropped the obligations tables would have waited", () => {
    expect(lane(migration("20260701_drop_obligations.sql"))).toBe("approval");
  });
});

describe("refused: never applied by the pipeline", () => {
  it.each([
    ["create table public.t (id int primary key);", "table-without-rls"],
    ["begin; create index i on public.tasks (id); commit;", "transaction-control"],
    ["create index concurrently i on public.tasks (id);", "non-transactional"],
    ["vacuum public.tasks;", "non-transactional"],
    ["set role postgres;", "role-switch"],
    ["create function public.f() returns int language sql security definer as $$ select 1 $$;", "definer-without-search-path"],
    ["-- only a comment", "empty"],
  ])("%s", (sql, rule) => {
    expect(lane(sql)).toBe("refused");
    expect(rules(sql)).toContain(rule);
  });
});

describe("every pipeline migration in the repository", () => {
  const files = fs.readdirSync(path.join(__dirname, "..", "migrations")).filter(isPipelineMigration);
  it("exists, and none is refused", () => {
    expect(files.length).toBeGreaterThan(0);
    for (const f of files) expect([f, lane(migration(f))]).not.toEqual([f, "refused"]);
  });
});
