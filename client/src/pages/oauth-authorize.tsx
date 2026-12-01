/**
 * Connect to Portol — the OAuth authorization screen (/oauth/authorize).
 *
 * An outside AI app sends the person here (server/mcp-oauth.ts). The person,
 * signed in to Portol, sees WHICH app is asking and WHERE they will be sent
 * back, chooses what the app may do (shared/mcp-permissions.ts), and allows or
 * cancels.
 *
 * - Opening the screen only reads (Rule 3): nothing is granted until Allow.
 * - The default is the least access: read only.
 * - An app's name is whatever the app said. The address it returns to is
 *   shown, because that is where access goes.
 * - A request that is not valid never sends the person anywhere they did not
 *   come from: the server decides whether there is an app to go back to.
 */
import { useEffect, useMemo, useState } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { Loader2, ShieldCheck, TriangleAlert } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { apiRequest } from "@/lib/queryClient";
import { useAuth } from "@/lib/auth";
import { GrantEditor } from "@/components/settings/GrantEditor";
import { describeGrant, grantIsEmpty, uniformGrant, type McpGrant } from "@shared/mcp-permissions";

export const OAUTH_AUTHORIZE_PATH = "/oauth/authorize";
const PARAMS = ["client_id", "redirect_uri", "response_type", "code_challenge", "code_challenge_method", "state", "scope", "resource"] as const;

interface Info {
  client: { name: string; returnsTo: string; returnsToKind: "web" | "device" | "app" };
  deny: string;
}

function readParams(search: string): Record<string, string> {
  const q = new URLSearchParams(search);
  const out: Record<string, string> = {};
  for (const k of PARAMS) { const v = q.get(k); if (v !== null) out[k] = v; }
  return out;
}

/** Leave for the app. A custom scheme or a local address leaves this tab open, so the screen says what happened. */
function leaveFor(url: string) { window.location.assign(url); }

export default function OAuthAuthorizePage() {
  const { user } = useAuth();
  const params = useMemo(() => {
    const here = readParams(window.location.search);
    if (here.client_id) return here;
    // A sign-in on the way here can drop the query; the request was kept (App.tsx).
    try {
      const kept = sessionStorage.getItem("portol_oauth_return") || "";
      const q = kept.indexOf("?");
      if (kept.startsWith(OAUTH_AUTHORIZE_PATH) && q >= 0) return readParams(kept.slice(q));
    } catch { /* storage unavailable */ }
    return here;
  }, []);
  const [grant, setGrant] = useState<McpGrant>(() => uniformGrant("read"));
  const [done, setDone] = useState<null | "allowed" | "cancelled">(null);
  useEffect(() => { document.title = "Connect to Portol"; }, []);

  const info = useQuery<Info, Error & { redirect?: string | null }>({
    queryKey: ["/api/oauth/authorize-info", params],
    queryFn: async () => (await apiRequest("GET", `/api/oauth/authorize-info?${new URLSearchParams(params).toString()}`)).json(),
    retry: false,
    staleTime: Infinity,
  });

  const allow = useMutation({
    mutationFn: async () => (await (await apiRequest("POST", "/api/oauth/approve", { ...params, grant })).json()) as { redirect: string },
    onSuccess: (data) => { setDone("allowed"); leaveFor(data.redirect); },
  });

  const shell = (children: React.ReactNode) => (
    <div className="min-h-dvh bg-background overflow-y-auto p-4 md:p-8" data-testid="oauth-authorize">
      <div className="max-w-xl mx-auto">{children}</div>
    </div>
  );

  if (done) {
    return shell(
      <Card><CardHeader>
        <CardTitle className="text-lg">{done === "allowed" ? "Connected" : "Cancelled"}</CardTitle>
        <CardDescription data-testid="oauth-done">
          {done === "allowed"
            ? "Go back to the app to continue. You can close this window. Manage or revoke this connection any time in Portol → Settings → Connected apps."
            : "Nothing was shared. You can close this window."}
        </CardDescription>
      </CardHeader></Card>,
    );
  }

  if (info.isLoading) {
    return shell(<div className="flex items-center gap-2 text-sm text-muted-foreground" data-testid="oauth-loading"><Loader2 className="h-4 w-4 animate-spin" /> Checking the request…</div>);
  }

  if (info.isError || !info.data) {
    // apiRequest reports "<status>: <the server's own sentence>".
    const said = String(info.error?.message || "").replace(/^\d+:\s*/, "").trim();
    const message = said && said.length < 300 ? said : "This connection request is not valid. Start again from the app.";
    return shell(
      <Card><CardHeader>
        <div className="flex items-center gap-2"><TriangleAlert className="h-4 w-4 text-destructive" /><CardTitle className="text-lg">Can't connect</CardTitle></div>
        <CardDescription data-testid="oauth-error">{message}</CardDescription>
      </CardHeader>
      <CardContent><Button type="button" variant="outline" onClick={() => info.refetch()}>Try again</Button></CardContent></Card>,
    );
  }

  const { client, deny } = info.data;
  const where = client.returnsToKind === "web" ? client.returnsTo
    : client.returnsToKind === "device" ? "an app on this device"
    : `an app on this device (${client.returnsTo})`;

  return shell(
    <Card>
      <CardHeader>
        <div className="flex items-center gap-2"><ShieldCheck className="h-5 w-5 text-primary" /><CardTitle className="text-lg">Connect to Portol</CardTitle></div>
        <CardDescription>
          <strong className="text-foreground [overflow-wrap:anywhere]" data-testid="oauth-client-name">{client.name}</strong> wants to connect to your Portol account
          {user?.email ? <> (<span className="[overflow-wrap:anywhere]">{user.email}</span>)</> : null}.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="rounded-md border p-3 text-sm space-y-1">
          <p>After you allow, access is handed to: <strong className="[overflow-wrap:anywhere]" data-testid="oauth-returns-to">{where}</strong></p>
          <p className="text-xs text-muted-foreground">
            The name above is what the app calls itself. Only continue if you started this from that app just now.
          </p>
        </div>

        <div className="space-y-2">
          <p className="text-sm font-medium">What may it do?</p>
          <GrantEditor value={grant} onChange={setGrant} idPrefix="oauth" />
        </div>

        <p className="text-xs text-muted-foreground" data-testid="oauth-summary">
          You are granting: {describeGrant(grant)}. Everything the app reads or changes is listed in Settings → Connected apps, where you can change or revoke this at any time.
        </p>

        {allow.isError && <p className="text-sm text-destructive" data-testid="oauth-allow-error">Couldn't complete the connection. Nothing was granted. Try again.</p>}

        <div className="flex gap-2 flex-wrap">
          <Button type="button" disabled={allow.isPending || grantIsEmpty(grant)} onClick={() => allow.mutate()} data-testid="oauth-allow">
            {allow.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
            <span className={allow.isPending ? "ml-1" : ""}>Allow</span>
          </Button>
          <Button type="button" variant="outline" disabled={allow.isPending} onClick={() => { setDone("cancelled"); leaveFor(deny); }} data-testid="oauth-cancel">
            Cancel
          </Button>
        </div>
      </CardContent>
    </Card>,
  );
}
