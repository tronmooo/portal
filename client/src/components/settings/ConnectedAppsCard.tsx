/**
 * Settings → Connected apps.
 *
 * Every outside AI app that can reach the account through Portol's MCP server
 * (server/mcp-server.ts): apps connected with "Connect to Portol" (OAuth) and
 * personal API keys (shared/mcp-connections.ts). For each: its name, what it
 * may do, when it was connected, when it was last used, what it has done
 * (the MCP activity log, shared/mcp-activity.ts), and Revoke.
 *
 * - Opening the card only reads (Rule 3). A key is made on the tap; a
 *   permission change is a draft until Save.
 * - A key is shown ONCE, held in this component's state only: never in the
 *   query cache or browser storage.
 * - A failed list or log is an error with a retry, never "none" (Rule 7).
 * - Revoking takes two taps (Rule 8).
 */
import { useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Bot, Check, ChevronDown, ChevronUp, Copy, KeyRound, Link2, Loader2, Plus, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { useToast } from "@/hooks/use-toast";
import { useConfirmArm } from "@/hooks/useConfirmArm";
import { apiRequest } from "@/lib/queryClient";
import { GrantEditor } from "@/components/settings/GrantEditor";
import { MCP_NAME_MAX, type PublicConnection } from "@shared/mcp-connections";
import { describeGrant, grantIsEmpty, uniformGrant, type McpGrant } from "@shared/mcp-permissions";
import type { McpActivityEntry } from "@shared/mcp-activity";

const LIST_KEY = ["/api/connected-apps"];
const activityKey = (connectionId: string | null) => ["/api/connected-apps/activity", connectionId ?? "all"];
interface ListPayload { connections: PublicConnection[]; max: number; serverUrl?: string }
interface ActivityPayload { entries: McpActivityEntry[]; nextBefore: string | null }

/** The address an outside app connects to. Inside the native shell the page's own origin is not a web address. */
export function mcpServerUrl(origin: string = typeof window !== "undefined" ? window.location.origin : ""): string {
  return `${/^https?:\/\//.test(origin) ? origin : "https://portol.me"}/api/mcp`;
}

function when(iso: string | null): string {
  if (!iso) return "never";
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return "never";
  return new Date(t).toLocaleString(undefined, { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" });
}

function CopyRow({ label, value, testId }: { label: string; value: string; testId: string }) {
  const [copied, setCopied] = useState(false);
  const { toast } = useToast();
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      toast({ title: "Couldn't copy", description: "Select the text and copy it by hand.", variant: "destructive" });
    }
  };
  return (
    <div className="space-y-1">
      <Label className="text-xs text-muted-foreground">{label}</Label>
      <div className="flex items-start gap-2">
        <code data-testid={testId} className="flex-1 min-w-0 rounded-md bg-muted px-2 py-1.5 text-xs font-mono [overflow-wrap:anywhere] select-all">{value}</code>
        <Button type="button" variant="outline" size="sm" className="shrink-0" onClick={copy} aria-label={`Copy ${label}`} data-testid={`${testId}-copy`}>
          {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
          <span className="ml-1">{copied ? "Copied" : "Copy"}</span>
        </Button>
      </div>
    </div>
  );
}

const KIND_LABEL: Record<McpActivityEntry["kind"], string> = { read: "Read", create: "Created", modify: "Changed", delete: "Deleted", connection: "Connection" };
const STATUS_LABEL: Record<McpActivityEntry["status"], string | null> = { ok: null, replayed: "Repeat", denied: "Refused", error: "Failed" };

/** What connected apps did, newest first. `connectionId` null = every app. */
export function ActivityLog({ connectionId, showApp }: { connectionId: string | null; showApp: boolean }) {
  const [pages, setPages] = useState<McpActivityEntry[][]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [moreFailed, setMoreFailed] = useState(false);
  const first = useQuery<ActivityPayload>({
    queryKey: activityKey(connectionId),
    queryFn: async () => (await apiRequest("GET", `/api/connected-apps/activity?limit=25${connectionId ? `&connection=${encodeURIComponent(connectionId)}` : ""}`)).json(),
    retry: false,
  });
  const more = useMutation({
    mutationFn: async (before: string) =>
      (await (await apiRequest("GET", `/api/connected-apps/activity?limit=25&before=${encodeURIComponent(before)}${connectionId ? `&connection=${encodeURIComponent(connectionId)}` : ""}`)).json()) as ActivityPayload,
    onSuccess: (data) => { setPages((p) => [...p, data.entries]); setCursor(data.nextBefore); setMoreFailed(false); },
    onError: () => setMoreFailed(true),
  });
  const tid = `mcp-activity-${connectionId ?? "all"}`;
  if (first.isError) {
    return (
      <div className="flex items-center justify-between gap-2 text-sm" data-testid={`${tid}-error`}>
        <span className="text-destructive">Couldn't load the activity log.</span>
        <Button type="button" variant="outline" size="sm" onClick={() => first.refetch()}>Retry</Button>
      </div>
    );
  }
  if (!first.data) return <p className="text-sm text-muted-foreground" data-testid={`${tid}-loading`}>Loading…</p>;
  const entries = [...first.data.entries, ...pages.flat()];
  const next = pages.length ? cursor : first.data.nextBefore;
  if (entries.length === 0) return <p className="text-sm text-muted-foreground" data-testid={`${tid}-empty`}>Nothing yet. Every request an app makes will be listed here.</p>;
  return (
    <div className="space-y-2" data-testid={tid}>
      <ul className="divide-y rounded-md border">
        {entries.map((e) => (
          <li key={e.id} className="p-2 text-sm" data-testid={`mcp-activity-row-${e.id}`}>
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <div className="flex items-center gap-1.5 flex-wrap">
                  <Badge variant={e.kind === "delete" ? "destructive" : "outline"} className="text-[11px]">{KIND_LABEL[e.kind]}</Badge>
                  {STATUS_LABEL[e.status] && <Badge variant={e.status === "replayed" ? "outline" : "destructive"} className="text-[11px]">{STATUS_LABEL[e.status]}</Badge>}
                  {showApp && <span className="text-xs text-muted-foreground [overflow-wrap:anywhere]">{e.connectionName}</span>}
                </div>
                <p className="mt-0.5 [overflow-wrap:anywhere]">{e.summary}</p>
                {e.args && Object.keys(e.args).length > 0 && (
                  <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
                    {Object.entries(e.args).map(([k, v]) => `${k}: ${v}`).join(" · ")}
                  </p>
                )}
              </div>
              <time className="shrink-0 text-xs text-muted-foreground" dateTime={e.at}>{when(e.at)}</time>
            </div>
          </li>
        ))}
      </ul>
      {moreFailed && <p className="text-sm text-destructive">Couldn't load older entries.</p>}
      {next && (
        <Button type="button" variant="outline" size="sm" disabled={more.isPending} onClick={() => more.mutate(next)} data-testid={`${tid}-more`}>
          {more.isPending ? "Loading…" : moreFailed ? "Retry" : "Show older"}
        </Button>
      )}
    </div>
  );
}

function ConnectionRow({ conn, onChanged }: { conn: PublicConnection; onChanged: (payload: ListPayload) => void }) {
  const { toast } = useToast();
  const arm = useConfirmArm();
  const [open, setOpen] = useState<null | "activity" | "permissions">(null);
  const [draft, setDraft] = useState<McpGrant>(conn.grant);

  const save = useMutation({
    mutationFn: async () => (await (await apiRequest("PATCH", `/api/connected-apps/${conn.id}`, { grant: draft })).json()) as ListPayload,
    onSuccess: (data) => { onChanged(data); setOpen(null); toast({ title: "Permissions saved", description: "They apply to this app's next request (within seconds)." }); },
    onError: (e: any) => toast({ title: "Couldn't save the permissions", description: String(e?.message || "Try again."), variant: "destructive" }),
  });
  const revoke = useMutation({
    mutationFn: async () => (await (await apiRequest("DELETE", `/api/connected-apps/${conn.id}`)).json()) as ListPayload,
    onSuccess: (data) => { onChanged(data); toast({ title: "Access revoked", description: `${conn.name} can no longer reach your Portol.` }); },
    onError: (e: any) => toast({ title: "Couldn't revoke", description: String(e?.message || "Try again."), variant: "destructive" }),
  });
  const armed = arm.isArmed(conn.id);
  const Icon = conn.kind === "key" ? KeyRound : Link2;

  return (
    <li className="rounded-md border p-2 space-y-2" data-testid={`connected-app-${conn.id}`}>
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <Icon className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
            <span className="text-sm font-medium [overflow-wrap:anywhere]">{conn.name}</span>
            <Badge variant="outline" className="text-xs">{conn.kind === "key" ? "API key" : "Connected app"}</Badge>
          </div>
          <p className="text-xs mt-0.5 [overflow-wrap:anywhere]" data-testid={`connected-app-grant-${conn.id}`}>{describeGrant(conn.grant)}</p>
          <p className="text-xs text-muted-foreground mt-0.5">
            {conn.kind === "key" && conn.hint ? `…${conn.hint} · ` : ""}
            {conn.kind === "oauth" && conn.redirectHost ? `via ${conn.redirectHost} · ` : ""}
            connected {when(conn.createdAt)} · last activity {when(conn.lastUsedAt)}
          </p>
        </div>
        <Button type="button" size="sm" variant={armed ? "destructive" : "outline"} className="shrink-0" disabled={revoke.isPending}
          onClick={() => arm.confirm(conn.id, () => revoke.mutate())} data-testid={`connected-app-revoke-${conn.id}`}>
          <Trash2 className="h-3.5 w-3.5" />
          <span className="ml-1">{armed ? "Tap again to revoke" : "Revoke"}</span>
        </Button>
      </div>
      <div className="flex gap-2 flex-wrap">
        <Button type="button" variant="ghost" size="sm" onClick={() => setOpen(open === "activity" ? null : "activity")} data-testid={`connected-app-history-${conn.id}`}>
          {open === "activity" ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
          <span className="ml-1">Request history</span>
        </Button>
        <Button type="button" variant="ghost" size="sm" onClick={() => { setDraft(conn.grant); setOpen(open === "permissions" ? null : "permissions"); }} data-testid={`connected-app-permissions-${conn.id}`}>
          {open === "permissions" ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
          <span className="ml-1">Permissions</span>
        </Button>
      </div>
      {open === "activity" && <ActivityLog connectionId={conn.id} showApp={false} />}
      {open === "permissions" && (
        <div className="space-y-3">
          <GrantEditor value={draft} onChange={setDraft} idPrefix={`edit-${conn.id}`} />
          <div className="flex gap-2">
            <Button type="button" size="sm" disabled={save.isPending || grantIsEmpty(draft)} onClick={() => save.mutate()} data-testid={`connected-app-save-${conn.id}`}>
              {save.isPending ? "Saving…" : "Save permissions"}
            </Button>
            <Button type="button" size="sm" variant="outline" onClick={() => setOpen(null)}>Cancel</Button>
          </div>
        </div>
      )}
    </li>
  );
}

export function ConnectedAppsCard() {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [name, setName] = useState("");
  const [grant, setGrant] = useState<McpGrant>(() => uniformGrant("read"));
  const [making, setMaking] = useState(false);
  const [showAll, setShowAll] = useState(false);
  /** The key just made: shown once, kept nowhere else. */
  const [fresh, setFresh] = useState<{ token: string; name: string } | null>(null);

  // A failure throws (apiRequest), so the list is an error with a retry, never empty.
  const query = useQuery<ListPayload>({
    queryKey: LIST_KEY,
    queryFn: async () => (await apiRequest("GET", "/api/connected-apps")).json(),
    retry: false,
  });
  const connections = query.data?.connections;
  const max = query.data?.max ?? 20;
  const url = query.data?.serverUrl || mcpServerUrl();
  const setList = (data: ListPayload) => {
    queryClient.setQueryData<ListPayload>(LIST_KEY, (old) => ({ connections: data.connections, max: data.max, serverUrl: old?.serverUrl }));
    queryClient.invalidateQueries({ queryKey: ["/api/connected-apps/activity"] });
  };

  const create = useMutation({
    mutationFn: async () => {
      const res = await apiRequest("POST", "/api/connected-apps/keys", { name: name.trim() || "API key", grant });
      return (await res.json()) as ListPayload & { token: string; connection: PublicConnection };
    },
    onSuccess: (data) => {
      setList(data);
      setFresh({ token: data.token, name: data.connection.name });
      setName(""); setGrant(uniformGrant("read")); setMaking(false);
    },
    onError: (e: any) => toast({ title: "Couldn't make the key", description: String(e?.message || "Try again."), variant: "destructive" }),
  });
  const atLimit = !!connections && connections.length >= max;

  return (
    <Card data-testid="card-connected-apps">
      <CardHeader className="pb-3">
        <div className="flex items-center gap-2">
          <Bot className="h-4 w-4 text-muted-foreground" />
          <CardTitle className="text-base">Connected apps</CardTitle>
        </div>
        <CardDescription>
          AI apps that can reach your Portol through MCP (Model Context Protocol) — Claude, ChatGPT, Cursor and others.
          You choose what each one may see and do, and can cut it off at any time.{" "}
          <a className="underline" href="/integrations" target="_blank" rel="noreferrer">How to connect an app</a>
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <CopyRow label="Server address (paste this into the app; it will open Connect to Portol)" value={url} testId="mcp-url" />

        {fresh && (
          <div className="rounded-lg border border-primary/40 bg-primary/5 p-3 space-y-3" data-testid="mcp-fresh-key">
            <p className="text-sm font-medium">Key “{fresh.name}” — copy it now. It is shown only once.</p>
            <CopyRow label="API key (send as the header: Authorization: Bearer <key>)" value={fresh.token} testId="mcp-token" />
            <p className="text-xs text-muted-foreground">
              Anyone holding this key can use your Portol with the permissions you chose. Keep it out of addresses, chats and screenshots; revoke it here if it leaks.
            </p>
            <Button type="button" variant="outline" size="sm" onClick={() => setFresh(null)} data-testid="mcp-fresh-done">I've copied it</Button>
          </div>
        )}

        <div className="space-y-2">
          <Label className="text-xs font-medium text-muted-foreground">Apps and keys with access</Label>
          {query.isError ? (
            <div className="flex items-center justify-between gap-2 text-sm" data-testid="connected-apps-error">
              <span className="text-destructive">Couldn't load your connected apps.</span>
              <Button type="button" variant="outline" size="sm" onClick={() => query.refetch()}>Retry</Button>
            </div>
          ) : !connections ? (
            <p className="text-sm text-muted-foreground" data-testid="connected-apps-loading">Loading…</p>
          ) : connections.length === 0 ? (
            <p className="text-sm text-muted-foreground" data-testid="connected-apps-empty">Nothing is connected. No app outside Portol can reach your account.</p>
          ) : (
            <ul className="space-y-2" data-testid="connected-apps-list">
              {connections.map((c) => <ConnectionRow key={c.id} conn={c} onChanged={setList} />)}
            </ul>
          )}
        </div>

        <div className="rounded-lg border p-3 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <div>
              <p className="text-sm font-medium">Personal API key</p>
              <p className="text-xs text-muted-foreground">For your own scripts and developer tools that cannot sign in with Connect to Portol.</p>
            </div>
            {!making && (
              <Button type="button" size="sm" variant="outline" disabled={!connections || atLimit} onClick={() => setMaking(true)} data-testid="mcp-key-new">
                <Plus className="h-3.5 w-3.5" /><span className="ml-1">New key</span>
              </Button>
            )}
          </div>
          {atLimit && <p className="text-xs text-muted-foreground">You have {max} connections, the most an account can hold. Revoke one to add another.</p>}
          {making && (
            <div className="space-y-3">
              <Input value={name} maxLength={MCP_NAME_MAX} placeholder="What is it for? e.g. Home automation script"
                onChange={(e) => setName(e.target.value)} className="ws-field" data-testid="mcp-key-name" aria-label="Key name" />
              <GrantEditor value={grant} onChange={setGrant} idPrefix="newkey" />
              <div className="flex gap-2">
                <Button type="button" size="sm" disabled={create.isPending || grantIsEmpty(grant)} onClick={() => create.mutate()} data-testid="mcp-key-create">
                  {create.isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Plus className="h-3.5 w-3.5" />}
                  <span className="ml-1">Create key</span>
                </Button>
                <Button type="button" size="sm" variant="outline" onClick={() => setMaking(false)}>Cancel</Button>
              </div>
            </div>
          )}
        </div>

        <div className="space-y-2">
          <Button type="button" variant="ghost" size="sm" onClick={() => setShowAll((v) => !v)} data-testid="mcp-activity-toggle">
            {showAll ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
            <span className="ml-1">Activity log</span>
          </Button>
          <p className="text-xs text-muted-foreground">Everything connected apps have read, created, changed or deleted, and what was refused.</p>
          {showAll && <ActivityLog connectionId={null} showApp />}
        </div>
      </CardContent>
    </Card>
  );
}
