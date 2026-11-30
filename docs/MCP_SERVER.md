# Portol MCP server

Portol speaks the [Model Context Protocol](https://modelcontextprotocol.io) so
an AI app outside Portol — Claude, ChatGPT, Cursor, VS Code, a local model's
client, your own agent code — can read and update an account.

- **Address:** `https://portol.me/api/mcp`
- **Transport:** Streamable HTTP, stateless, JSON answers (one POST, one answer;
  no sessions, no streams). `GET` and `DELETE` answer 405.
- **Auth:** a connection key made in **Settings → Connect an AI app**, sent as
  `Authorization: Bearer <key>`. For an app that only takes an address, the key
  can ride in it: `https://portol.me/api/mcp/<key>`.
- **Tools:** the app's own chat tools (`TOOL_DEFINITIONS` in
  `server/ai-engine.ts`), named `portol_<tool>`. About sixty everyday tools are
  listed; the rest are reached through `portol_find_tools` and
  `portol_run_tool`. Add `?tools=all` to the address to list every tool
  (some apps refuse or degrade past ~100 tools, which is why it is not the
  default).

## Keys and access

A key is shown once, when it is made; Portol stores only its SHA-256. Each key
has an access level, and can be revoked (apps lose access within a minute).

| Access | The app can |
|---|---|
| Read only | look things up; change nothing |
| Read and add | also add and change records; not delete |
| Full access | also delete, merge and undo |

Start with **Read only**. Anyone holding a key can use the account with that
key's access, so treat a key — and an address with a key inside — like a
password. An address with the key inside is also recorded in the hosting
provider's request logs; prefer the header where the app has a field for it.

## Connecting an app

Menus move between app versions; the two things every app needs are the
address and the key.

**Claude Code**

```bash
claude mcp add --transport http portol https://portol.me/api/mcp --header "Authorization: Bearer <key>"
```

**Cursor, VS Code, Windsurf, LM Studio and other apps with an `mcp.json`**

```json
{
  "mcpServers": {
    "portol": {
      "url": "https://portol.me/api/mcp",
      "headers": { "Authorization": "Bearer <key>" }
    }
  }
}
```

**Claude (web / desktop) and ChatGPT custom connectors** — add a custom
connector / MCP server, choose "no authentication" if asked, and paste the
address with the key inside: `https://portol.me/api/mcp/<key>`.

**OpenAI Responses API**

```json
{ "type": "mcp", "server_label": "portol", "server_url": "https://portol.me/api/mcp",
  "headers": { "Authorization": "Bearer <key>" } }
```

**Anthropic Messages API (MCP connector)**

```json
{ "type": "url", "name": "portol", "url": "https://portol.me/api/mcp", "authorization_token": "<key>" }
```

**An app that only runs local (stdio) servers**

```json
{ "mcpServers": { "portol": { "command": "npx", "args": ["-y", "mcp-remote", "https://portol.me/api/mcp", "--header", "Authorization: Bearer <key>"] } } }
```

## How it is built

| Piece | File |
|---|---|
| Key rules (format, access levels) | `shared/mcp-keys.ts` |
| Mint / list / revoke / check a key | `server/mcp-keys.ts` |
| Key check in front of `/api/mcp` | `mcpKeyAuth` in `server/auth.ts` |
| Protocol and tool catalog | `server/mcp-server.ts` |
| Routes (`/api/mcp`, `/api/mcp-keys`) | `server/mcp-routes.ts` |
| Running one chat tool outside a chat turn | `runToolDirect` in `server/ai-engine.ts` |
| Settings card | `client/src/components/settings/McpConnectCard.tsx` |

A tool call runs chat's own tool through `runToolDirect`: the input is
validated, the record is read before and after so the answer is what was
stored, the write goes in the action ledger, and the write barrier moves the
account's data version so open screens pick the change up. A request that only
reads moves nothing.

## Not built

- OAuth sign-in for connectors (a key is pasted instead).
- MCP resources and prompts (tools only).
- A check of the person's own words before a delete or a new person profile:
  chat reads the typed message for that; an outside app has none, so the key's
  access level and the app's own confirmation stand in.
- Uploading files through MCP.

## Checks

```bash
npx vitest run tests/mcp-server-routes.test.ts tests/mcp-keys-and-access.test.ts tests/mcp-official-client.test.ts tests/mcp-connect-card.dom.test.tsx
```

```bash
npx tsx tests/live-mcp-check.ts
```
