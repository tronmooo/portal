/**
 * Settings → Connect an AI app.
 *
 * Portol speaks the Model Context Protocol at /api/mcp (server/mcp-server.ts),
 * so an outside AI app — Claude, ChatGPT, Cursor, a local model's client — can
 * read and update the account with a CONNECTION KEY made here
 * (shared/mcp-keys.ts).
 *
 * - Opening the card writes nothing (Rule 3); a key is made only on the tap.
 * - A key is shown ONCE, held in this component's state only: never in the
 *   query cache, never in browser storage.
 * - A failed list is an error with a retry, never "no keys" (Rule 7).
 * - Revoking takes two taps (Rule 8).
 */
import { useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Bot, Check, Copy, KeyRound, Loader2, Plus, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { useToast } from "@/hooks/use-toast";
import { useConfirmArm } from "@/hooks/useConfirmArm";
import { apiRequest } from "@/lib/queryClient";
import { cn } from "@/lib/utils";
import {
  MCP_ACCESS_LABELS, MCP_ACCESS_LEVELS, MCP_KEY_NAME_MAX, type McpAccess, type PublicMcpKey,
} from "@shared/mcp-keys";

const KEYS_QUERY_KEY = ["/api/mcp-keys"];
interface KeysPayload { keys: PublicMcpKey[]; max: number }

/** The address an outside app connects to. Inside the native shell the page's own origin is not a web address. */
export function mcpServerUrl(origin: string = typeof window !== "undefined" ? window.location.origin : ""): string {
  return `${/^https?:\/\//.test(origin) ? origin : "https://portol.me"}/api/mcp`;
}

function shortDate(iso: string | null): string {
  if (!iso) return "never";
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return "never";
  return new Date(t).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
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
        <code
          data-testid={testId}
          className="flex-1 min-w-0 rounded-md bg-muted px-2 py-1.5 text-xs font-mono [overflow-wrap:anywhere] select-all"
        >{value}</code>
        <Button type="button" variant="outline" size="sm" className="shrink-0" onClick={copy} aria-label={`Copy ${label}`} data-testid={`${testId}-copy`}>
          {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
          <span className="ml-1">{copied ? "Copied" : "Copy"}</span>
        </Button>
      </div>
    </div>
  );
}

export function McpConnectCard() {
  const { toast } = useToast();
  const arm = useConfirmArm();
  const url = mcpServerUrl();
  const [name, setName] = useState("");
  const [access, setAccess] = useState<McpAccess>("read");
  /** The key just made: shown once, kept nowhere else. */
  const [fresh, setFresh] = useState<{ token: string; name: string } | null>(null);

  const queryClient = useQueryClient();
  // A failure throws (apiRequest), so the list is an error with a retry, never empty.
  const query = useQuery<KeysPayload>({
    queryKey: KEYS_QUERY_KEY,
    queryFn: async () => (await apiRequest("GET", "/api/mcp-keys")).json(),
    retry: false,
  });
  const keys = query.data?.keys;
  const max = query.data?.max ?? 10;

  const create = useMutation({
    mutationFn: async () => {
      const res = await apiRequest("POST", "/api/mcp-keys", { name: name.trim() || "AI app", access });
      return (await res.json()) as KeysPayload & { token: string; key: PublicMcpKey };
    },
    onSuccess: (data) => {
      queryClient.setQueryData<KeysPayload>(KEYS_QUERY_KEY, { keys: data.keys, max: data.max });
      setFresh({ token: data.token, name: data.key.name });
      setName("");
    },
    onError: (e: any) => toast({ title: "Couldn't make the key", description: String(e?.message || "Try again."), variant: "destructive" }),
  });

  const revoke = useMutation({
    mutationFn: async (id: string) => {
      const res = await apiRequest("DELETE", `/api/mcp-keys/${id}`);
      return (await res.json()) as KeysPayload;
    },
    onSuccess: (data) => {
      queryClient.setQueryData<KeysPayload>(KEYS_QUERY_KEY, data);
      toast({ title: "Key revoked", description: "Apps using it lose access within a minute." });
    },
    onError: (e: any) => {
      toast({ title: "Couldn't revoke the key", description: String(e?.message || "Try again."), variant: "destructive" });
      queryClient.invalidateQueries({ queryKey: KEYS_QUERY_KEY });
    },
  });

  const atLimit = !!keys && keys.length >= max;

  return (
    <Card data-testid="card-mcp">
      <CardHeader className="pb-3">
        <div className="flex items-center gap-2">
          <Bot className="h-4 w-4 text-muted-foreground" />
          <CardTitle className="text-base">Connect an AI app</CardTitle>
        </div>
        <CardDescription>
          Let Claude, ChatGPT, Cursor or any other AI app that supports MCP (Model Context Protocol) read and update your Portol.
          Give the app the server address and a key.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <CopyRow label="Server address" value={url} testId="mcp-url" />

        {fresh && (
          <div className="rounded-lg border border-primary/40 bg-primary/5 p-3 space-y-3" data-testid="mcp-fresh-key">
            <p className="text-sm font-medium">
              Key for “{fresh.name}” — copy it now. It is shown only once.
            </p>
            <CopyRow label="Key (send as: Authorization: Bearer <key>)" value={fresh.token} testId="mcp-token" />
            <CopyRow label="For apps that only take an address (no key field)" value={`${url}/${fresh.token}`} testId="mcp-token-url" />
            <p className="text-xs text-muted-foreground">
              Anyone holding this key can use your Portol with the access you chose. Treat the address with the key inside like a password too.
            </p>
            <Button type="button" variant="outline" size="sm" onClick={() => setFresh(null)} data-testid="mcp-fresh-done">
              I've copied it
            </Button>
          </div>
        )}

        <div className="space-y-2">
          <Label className="text-xs font-medium text-muted-foreground">Your keys</Label>
          {query.isError ? (
            <div className="flex items-center justify-between gap-2 text-sm" data-testid="mcp-keys-error">
              <span className="text-destructive">Couldn't load your keys.</span>
              <Button type="button" variant="outline" size="sm" onClick={() => query.refetch()}>Retry</Button>
            </div>
          ) : !keys ? (
            <p className="text-sm text-muted-foreground" data-testid="mcp-keys-loading">Loading…</p>
          ) : keys.length === 0 ? (
            <p className="text-sm text-muted-foreground" data-testid="mcp-keys-empty">No keys yet. No app outside Portol can reach your account.</p>
          ) : (
            <ul className="space-y-2" data-testid="mcp-keys-list">
              {keys.map((k) => {
                const armed = arm.isArmed(k.id);
                return (
                  <li key={k.id} className="flex items-center justify-between gap-2 rounded-md border p-2" data-testid={`mcp-key-${k.id}`}>
                    <div className="min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <KeyRound className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                        <span className="text-sm font-medium [overflow-wrap:anywhere]">{k.name}</span>
                        <Badge variant="outline" className="text-xs">{MCP_ACCESS_LABELS[k.access].label}</Badge>
                      </div>
                      <p className="text-xs text-muted-foreground mt-0.5">
                        {k.hint ? `…${k.hint} · ` : ""}made {shortDate(k.createdAt)} · last used {shortDate(k.lastUsedAt)}
                      </p>
                    </div>
                    <Button
                      type="button" size="sm" variant={armed ? "destructive" : "outline"} className="shrink-0"
                      disabled={revoke.isPending}
                      onClick={() => arm.confirm(k.id, () => revoke.mutate(k.id))}
                      data-testid={`mcp-key-revoke-${k.id}`}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                      <span className="ml-1">{armed ? "Tap again to revoke" : "Revoke"}</span>
                    </Button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        <div className="space-y-2 rounded-lg border p-3">
          <Label htmlFor="mcp-key-name" className="text-sm font-medium">New key</Label>
          <Input
            id="mcp-key-name" value={name} maxLength={MCP_KEY_NAME_MAX} placeholder="Which app is it for? e.g. Claude"
            onChange={(e) => setName(e.target.value)} className="ws-field" data-testid="mcp-key-name"
          />
          <div className="grid gap-2 sm:grid-cols-3" role="radiogroup" aria-label="What this key may do">
            {MCP_ACCESS_LEVELS.map((level) => (
              <button
                key={level} type="button" role="radio" aria-checked={access === level}
                onClick={() => setAccess(level)} data-testid={`mcp-access-${level}`}
                className={cn(
                  "rounded-md border p-2 text-left transition-colors",
                  access === level ? "border-primary bg-primary/10" : "hover:bg-muted",
                )}
              >
                <span className="block text-sm font-medium">{MCP_ACCESS_LABELS[level].label}</span>
                <span className="block text-xs text-muted-foreground">{MCP_ACCESS_LABELS[level].hint}</span>
              </button>
            ))}
          </div>
          {atLimit && <p className="text-xs text-muted-foreground">You have {max} keys, the most an account can hold. Revoke one to make another.</p>}
          <Button type="button" size="sm" disabled={create.isPending || atLimit || !keys} onClick={() => create.mutate()} data-testid="mcp-key-create">
            {create.isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Plus className="h-3.5 w-3.5" />}
            <span className="ml-1">Create key</span>
          </Button>
        </div>

        <p className="text-xs text-muted-foreground">
          The app sees what your key allows and nothing else: it works through the same tools as Portol's own chat.
          Revoke a key at any time to cut an app off.
        </p>
      </CardContent>
    </Card>
  );
}
