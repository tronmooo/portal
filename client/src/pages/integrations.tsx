/**
 * Portol integrations — the public page (/integrations, no sign-in).
 *
 * How to connect an AI app to Portol through MCP, what a connected app can
 * do, and what each permission means. The categories and levels are read from
 * shared/mcp-permissions.ts, the one place the server enforces them from, so
 * this page cannot describe a permission that does not exist.
 */
import { useEffect } from "react";
import { MCP_CATEGORIES, MCP_CATEGORY_INFO, MCP_LEVELS, MCP_LEVEL_INFO } from "@shared/mcp-permissions";

const SERVER_URL = "https://portol.me/api/mcp";

function Code({ children }: { children: string }) {
  return <pre className="rounded-md bg-muted p-3 text-xs font-mono overflow-x-auto" data-swipe-ignore><code>{children}</code></pre>;
}
function Section({ id, title, children }: { id: string; title: string; children: React.ReactNode }) {
  return (
    <section id={id} className="space-y-3">
      <h2 className="text-foreground text-lg font-semibold">{title}</h2>
      {children}
    </section>
  );
}

export default function IntegrationsPage() {
  useEffect(() => { document.title = "Integrations — Portol"; }, []);
  return (
    <div className="min-h-dvh bg-background overflow-y-auto p-4 md:p-8" data-testid="integrations-page">
      <div className="max-w-3xl mx-auto space-y-8 text-sm text-muted-foreground">
        <header className="space-y-2">
          <a href="/" className="text-xs underline">Portol</a>
          <h1 className="text-2xl font-bold text-foreground">Connect an AI app to Portol</h1>
          <p>
            Portol has an MCP server (Model Context Protocol). An AI app that supports MCP — Claude, ChatGPT, Cursor, VS Code and others — can
            look things up in your Portol and, if you allow it, add and change records. You decide what each app may reach, see everything it
            does, and can disconnect it at any time.
          </p>
          <div className="rounded-md border p-3">
            <p className="text-xs">Server address</p>
            <p className="font-mono text-foreground [overflow-wrap:anywhere]" data-testid="integrations-url">{SERVER_URL}</p>
          </div>
        </header>

        <Section id="connect" title="How to connect">
          <ol className="list-decimal pl-5 space-y-2">
            <li>In the AI app, add a custom connector / MCP server and paste the server address above.</li>
            <li>The app opens <strong className="text-foreground">Connect to Portol</strong>. Sign in to Portol if asked.</li>
            <li>Check the app's name and where it will send you back, choose what it may do, and press <strong className="text-foreground">Allow</strong>.</li>
            <li>You return to the app, connected. No password or key is ever given to the app.</li>
          </ol>
          <p>
            This is OAuth 2.1 with PKCE and dynamic client registration, the sign-in MCP specifies. An app that supports remote MCP servers with
            OAuth needs only the address.
          </p>

          <h3 className="text-foreground font-medium pt-2">Apps that connect with OAuth</h3>
          <ul className="list-disc pl-5 space-y-1">
            <li><strong className="text-foreground">Claude</strong> (claude.ai, desktop, mobile): Settings → Connectors → Add custom connector → paste the address.</li>
            <li><strong className="text-foreground">ChatGPT</strong>: Settings → Connectors (developer mode) → add an MCP server with the address, authentication OAuth.</li>
            <li><strong className="text-foreground">Claude Code</strong>:</li>
          </ul>
          <Code>{`claude mcp add --transport http portol ${SERVER_URL}`}</Code>
          <ul className="list-disc pl-5 space-y-1">
            <li><strong className="text-foreground">Cursor, VS Code, Windsurf</strong> and other editors with an <code>mcp.json</code>:</li>
          </ul>
          <Code>{`{
  "mcpServers": {
    "portol": { "url": "${SERVER_URL}" }
  }
}`}</Code>
          <ul className="list-disc pl-5 space-y-1">
            <li>An app that only runs local (stdio) servers can bridge with <code>mcp-remote</code>, which opens Connect to Portol in your browser:</li>
          </ul>
          <Code>{`{
  "mcpServers": {
    "portol": { "command": "npx", "args": ["-y", "mcp-remote", "${SERVER_URL}"] }
  }
}`}</Code>
          <p>Menus move between app versions. What every app needs is the address; what it must support is a remote (HTTP) MCP server.</p>
        </Section>

        <Section id="api-keys" title="Personal API keys (for developers)">
          <p>
            For your own scripts, agents and tools that cannot open a sign-in screen, make a personal API key in Portol → Settings → Connected apps.
            A key is shown once, carries the permissions you give it, never expires and can be revoked. Send it in the <code>Authorization</code> header:
          </p>
          <Code>{`curl -s ${SERVER_URL} \\
  -H "Authorization: Bearer $PORTOL_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'`}</Code>
          <Code>{`{
  "mcpServers": {
    "portol": {
      "url": "${SERVER_URL}",
      "headers": { "Authorization": "Bearer <your key>" }
    }
  }
}`}</Code>
          <p>
            A key is accepted only in that header. Portol refuses a key placed in an address or a query string, so a key does not end up in
            browser history, server logs or shared links.
          </p>
        </Section>

        <Section id="permissions" title="Permissions">
          <p>Each connection has its own permissions. For every kind of data you choose one level:</p>
          <ul className="list-disc pl-5 space-y-1" data-testid="integrations-levels">
            {MCP_LEVELS.map((l) => (
              <li key={l}><strong className="text-foreground">{MCP_LEVEL_INFO[l].label}</strong> — {MCP_LEVEL_INFO[l].hint}</li>
            ))}
          </ul>
          <div className="overflow-x-auto" data-swipe-ignore>
            <table className="w-full text-left text-sm" data-testid="integrations-categories">
              <thead><tr className="border-b"><th className="py-2 pr-3 text-foreground">Kind of data</th><th className="py-2 text-foreground">What it covers</th></tr></thead>
              <tbody>
                {MCP_CATEGORIES.map((c) => (
                  <tr key={c} className="border-b align-top">
                    <td className="py-2 pr-3 text-foreground whitespace-nowrap">{MCP_CATEGORY_INFO[c].label}</td>
                    <td className="py-2">{MCP_CATEGORY_INFO[c].covers}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <ul className="list-disc pl-5 space-y-1">
            <li>A tool runs only when every kind of data it touches is allowed at the level it needs. Otherwise it is refused and nothing changes.</li>
            <li>Tools that reach across everything (searching your whole account's memory, undo, bulk changes, merging or deleting a profile) need that level on every kind of data.</li>
            <li>Search and the calendar return only the kinds of record the connection may read.</li>
            <li>
              <strong className="text-foreground">By profile:</strong> a connection can be limited to some of the people in your account. It then sees and changes only their
              records (and what they own), and works with tasks, calendar, expenses, trackers, habits, notes and documents. Account-wide figures
              (budgets, net worth, bank data) are not offered to a limited connection.
            </li>
            <li>The default on the Connect screen is read only.</li>
          </ul>
        </Section>

        <Section id="capabilities" title="What a connected app can do">
          <ul className="list-disc pl-5 space-y-1">
            <li>Look up and search tasks, events, expenses, income, bills, loans, accounts, assets, trackers, habits, goals, journal entries, notes and documents.</li>
            <li>With write access: add and update those records — a task, an expense, a tracker entry, a journal entry, a payment on a loan, an event.</li>
            <li>With full access: delete records and undo its last change.</li>
            <li>It works through the same tools as Portol's own assistant, so the same rules apply: one record per debt, amounts read back from what was stored, your screens update when an app changes something.</li>
            <li>About sixty everyday tools are listed to the app; the rest are found with <code>portol_find_tools</code> and run with <code>portol_run_tool</code>. Adding <code>?tools=all</code> to the address lists every tool.</li>
          </ul>
          <p>Not available through MCP: uploading files, Portol's own screens and notifications, and its assistant's private memory.</p>
        </Section>

        <Section id="safety" title="Security and your control">
          <ul className="list-disc pl-5 space-y-1">
            <li><strong className="text-foreground">Connected apps</strong> (Portol → Settings) lists every app and key: its permissions, when it connected, its last activity and its request history. Change its permissions or revoke it there; a revoked app is cut off within seconds.</li>
            <li><strong className="text-foreground">Activity log:</strong> every request an app makes is recorded — what it read, created, changed or deleted, and what was refused. Apps cannot edit or remove entries.</li>
            <li><strong className="text-foreground">Retries are safe:</strong> if an app sends the same change twice (a timeout, a dropped connection), Portol answers the second with the first result instead of writing again. Developers can also pass an <code>idempotency_key</code> with any change.</li>
            <li>Access tokens last one hour and are renewed by the app; Portol stores only hashes of tokens and keys.</li>
            <li>An app's name on the Connect screen is what the app calls itself. Allow a connection only when you started it from that app.</li>
            <li>What you share with an AI app is then handled under that app's own terms and privacy policy.</li>
          </ul>
        </Section>

        <Section id="developers" title="For developers">
          <ul className="list-disc pl-5 space-y-1">
            <li>Transport: Streamable HTTP, stateless, JSON responses. <code>POST</code> only; <code>GET</code> and <code>DELETE</code> answer 405.</li>
            <li>Protocol versions: 2025-11-25, 2025-06-18, 2025-03-26, 2024-11-05.</li>
            <li>Discovery: <code>/.well-known/oauth-protected-resource</code> and <code>/.well-known/oauth-authorization-server</code>. Public clients, PKCE S256 required, refresh tokens rotate.</li>
            <li>Tools only (no resources or prompts). Tool results are JSON text; an error or a refused call is a tool result with <code>isError</code>.</li>
            <li>Limit: 120 requests a minute per connection.</li>
          </ul>
        </Section>

        <footer className="border-t pt-4 text-xs flex gap-4 flex-wrap">
          <a className="underline" href="/">Open Portol</a>
          <a className="underline" href="/#/privacy">Privacy</a>
          <a className="underline" href="/#/terms">Terms</a>
        </footer>
      </div>
    </div>
  );
}
