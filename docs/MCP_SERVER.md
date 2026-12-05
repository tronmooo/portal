# Portol MCP server

Portol speaks the [Model Context Protocol](https://modelcontextprotocol.io) so
an AI app outside Portol — Claude, ChatGPT, Cursor, VS Code, a local model's
client, your own agent code — can read and update an account. The public page
for people connecting an app is `https://portol.me/integrations`
(`client/src/pages/integrations.tsx`); this file is for whoever works on it.

- **Address:** `https://portol.me/api/mcp`
- **Transport:** Streamable HTTP, stateless, JSON answers (one POST, one
  answer; no server-to-client stream). `GET` and `DELETE` answer 405. The
  server names a session id at `initialize` (`Mcp-Session-Id`) only so a retry
  of a request can be recognised; nothing is kept for it.
- **Auth:** OAuth 2.1 ("Connect to Portol") for apps, personal API keys for
  developers. A credential is accepted **only** in `Authorization: Bearer …`:
  there is no `/api/mcp/<key>` route, and a credential in a query string is
  refused.
- **Tools:** the app's own chat tools (`TOOL_DEFINITIONS`,
  `server/ai-engine.ts`), named `portol_<tool>`. About sixty everyday tools are
  listed; the rest are reached through `portol_find_tools` and
  `portol_run_tool`, or all at once with `?tools=all`.

## Connecting

**OAuth (apps).** An MCP client that supports remote servers with OAuth needs
only the address:

1. `POST /api/mcp` without a credential answers 401 with
   `WWW-Authenticate: Bearer resource_metadata="…/.well-known/oauth-protected-resource/api/mcp"`.
2. The client reads that (RFC 9728), then
   `/.well-known/oauth-authorization-server` (RFC 8414).
3. It registers itself: `POST /api/oauth/register` (RFC 7591). Registration is
   open and **stateless**: the `client_id` carries the registered name and
   redirect URIs, nothing is stored. Public clients only
   (`token_endpoint_auth_method: "none"`).
4. It sends the person to `/oauth/authorize?…` with PKCE (S256, required). That
   is the **Connect to Portol** screen: the person signs in, sees the app's name
   and where access will be handed, picks permissions, presses Allow.
5. It exchanges the code at `POST /api/oauth/token` and refreshes there.
   Access tokens last one hour; refresh tokens rotate (the replaced one works
   60 seconds longer for a lost answer; used after that, the connection is
   closed). `POST /api/oauth/revoke` (RFC 7009) lets an app disconnect itself.

**Personal API keys (developers).** Portol → Settings → Connected apps → New
key. Shown once, no expiry, revocable, with its own permissions:

```bash
curl -s https://portol.me/api/mcp -H "Authorization: Bearer $PORTOL_API_KEY" -H "Content-Type: application/json" -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

## Permissions

A connection holds a grant (`shared/mcp-permissions.ts`): for each **category**
(tasks, calendar, finance, assets, health & trackers, journal, documents &
notes, people & profiles) one **level** — none / read / write (add
and change) / full (also delete) — and which **profiles** it may see (everyone,
or a list).

The grant is held in two places, because a tool's name says what it is for and
not everything it touches on the way:

1. **Before the tool runs** (`server/mcp-server.ts`): every category the call
   names must allow the action (`grantAllowsTool`), else it is refused and
   logged. Cross-category tools (`MCP_CROSS_CATEGORY_TOOLS`: memory search,
   undo, bulk actions, merging or deleting a profile, diagnostics…) need the
   level on every category. A profile tool is placed by the STORED type of the
   profile (a car is Assets, a loan is Finance, a person is People; a type
   nobody stores needs all three). `portol_search` and `portol_query_calendar`
   run with any readable category and return only rows of readable categories.
2. **At the storage layer** (`server/mcp-access.ts`, inside the `storage`
   proxy): each write is placed by what is actually written
   (`categoryForWriteNoun`; a profile by its stored type, a tracker by its
   kind) and refused when the grant does not allow it; rows of a category the
   grant may not read are not returned (`categoryForReadMethod`). A call that
   may only read cannot write at all. So a Tasks-only connection cannot check
   in a habit through `complete_task`, a People-only one cannot change a loan
   by naming it loosely, and an Assets-only one cannot read a debt.

- **A row cannot be changed into another category.** A write is held to what
  the row is AND what the write would leave: re-typing a person as a loan, or
  giving a workout tracker a medication's fields, needs both categories.
- **Health & trackers is ONE category**: trackers and their entries,
  medications and doses, habits, goals. Medications are trackers in Portol
  (the same table, tools and de-duplication by name), and three rounds of
  independent verification each found a way across a line drawn between them
  — through an update that re-categorised a tracker, through a create that
  answered with the existing tracker of that name, through a habit linked to
  one. Splitting them needs the storage separated first.
- A create that answers with a row that already existed returns it only when
  the grant could read it; a record can be filed only under profiles the grant
  can read; a debt's figures (`balance`, `interestRate`…) on any profile are a
  Finance write.
- An update that sets a status of trash / deleted / archived, a full refund
  and un-completing a habit need **full** (delete) access.
- The account holder's own profile row stays readable under any grant (records
  find their owner through it); a tool that would show its details is a People
  tool.
- **Profile-limited** connections use `MCP_PROFILE_SCOPED_TOOLS` only (tasks,
  calendar, expenses, trackers, habits, notes, documents, search, a profile's
  page). Reads are filtered with the app's own profile filter, a write to
  another profile's row is refused, and what cannot be checked is refused.
- The Connect screen and the key form default to read only.
- A write refused part-way through a tool that writes several things (a habit
  check-in that also logs to a tracker of a category that is not granted) stops
  there and is reported as refused; what was written before it stays.

## What is recorded

- **Activity log** (`server/mcp-activity.ts`, table `audit_log`, source `mcp`):
  one row per tool call — read / create / modify / delete, with status ok /
  replayed / denied / error, the connection, the tool, shortened arguments and
  the record touched — and one per connection event (connected, key created,
  permissions changed, revoked). A connected app cannot write, change or
  delete these rows (it holds no database session), the app's own
  `POST /api/audit-log` refuses the source, and the table's policies let no
  client update or delete a row. (The account holder, with their own database
  session, could still insert a row into their own log; the log is a record of
  what APPS did, kept for the person, not a tamper-proof ledger against them.)
  Shown in Settings → Connected apps, per connection and for all.
- **Action ledger** (`ai_action_log`, source `mcp`): every successful write, so
  `portol_undo_last_action` works and a retried request is recognised.

## Retries (idempotency)

A write is named by `idempotency_key` (an optional argument on every write
tool) or, failing that, by the session id and JSON-RPC id of the request. The
same name with the same tool and arguments is answered from the ledger row the
first run left (`replayed: true`); two copies arriving together take turns on a
per-account lock. A different key is always another write, however alike the
arguments (I14). Without a session or a key nothing is assumed.

## Client compatibility

Verified means the client itself was run against this server (the isolated
stack, and production where noted), not that its documentation was read.

| Client | Version | How | Result |
|---|---|---|---|
| `mcp-remote` (the stdio bridge used with Claude Desktop and others) | 0.17.2 | Full OAuth: discovery, registration, the Connect screen in a real browser, code exchange; then `initialize`, `tools/list`, `tools/call` | **Verified** |
| Claude Code CLI | 2.1.332 | `--mcp-config` with `type: "http"` and an `Authorization` header (API key); the model called `portol_create_task` and `portol_query_tasks` | **Verified** (API key) |
| MCP Inspector CLI | 2.17.0 | `--transport http --header "Authorization: Bearer …"`, `tools/list` and `tools/call` | **Verified** (API key). Without a key it reports that OAuth is required; its interactive OAuth needs a terminal and was not run. |
| Official TypeScript client library (`@modelcontextprotocol/client`) | 2.x | `tests/mcp-official-client.test.ts` | **Verified** (no auth, API key, wrong key) |
| Claude (claude.ai, desktop, mobile) custom connectors | — | Not run: needs a signed-in Claude account. Uses OAuth with dynamic registration, which this server implements. | Not verified |
| ChatGPT connectors (developer mode) | — | Not run: needs a signed-in ChatGPT account. | Not verified |
| Cursor, VS Code, Windsurf | — | Not run: desktop apps. | Not verified |
| Claude Code OAuth (`/mcp` → Authenticate) | 2.1.332 | Not run: interactive. | Not verified |
| OpenAI Responses API / Anthropic Messages API MCP connectors | — | Not run: need provider API keys this project's test environment does not hold. | Not verified |

Known limits that affect clients:

- **Tools only.** No MCP resources or prompts (`resources/list` and
  `prompts/list` answer empty).
- **About sixty tools are listed by default.** A client whose model does not
  call `portol_find_tools` should use `?tools=all` (some clients refuse or
  degrade past ~100 tools; with full access there are about 130).
- **No server-initiated messages** (no SSE stream, no `listChanged`
  notifications): a client learns of a permission change at its next request.
- **Public clients only**: a client that insists on a client secret cannot
  register. Client ID Metadata Documents are not supported; dynamic
  registration is.
- **Client ids are long** (they carry the registration, a few hundred
  characters).
- A browser-based client must be allowed to open
  `https://portol.me/oauth/authorize` in a tab (the screen cannot be framed).
- 120 requests a minute per connection.

## How it is built

| Piece | File |
|---|---|
| Grant: categories, levels, profiles, tool → category | `shared/mcp-permissions.ts` |
| Connections, credential format, OAuth client ids, redirect rules | `shared/mcp-connections.ts` |
| Activity log wording | `shared/mcp-activity.ts` |
| Keys, tokens, codes: mint / check / rotate / revoke | `server/mcp-connections.ts` |
| OAuth endpoints and metadata | `server/mcp-oauth.ts` |
| Protocol, tool catalog, per-call permission check | `server/mcp-server.ts` |
| Storage-layer guard (read-only, profile limit) | `server/mcp-access.ts` |
| Activity log storage | `server/mcp-activity.ts` |
| Routes: `/api/mcp`, `/api/connected-apps`, idempotency | `server/mcp-routes.ts` |
| Credential check in front of `/api/mcp` | `mcpCredentialAuth` in `server/auth.ts` |
| Running one chat tool outside a chat turn | `runToolDirect` in `server/ai-engine.ts` |
| Connect to Portol screen | `client/src/pages/oauth-authorize.tsx` |
| Settings → Connected apps, activity log | `client/src/components/settings/ConnectedAppsCard.tsx`, `GrantEditor.tsx` |
| Public page | `client/src/pages/integrations.tsx` |

Nothing is stored in new tables: connections are one preferences row per
account (`mcp_connections`, hashes only), the activity log is `audit_log`, the
ledger is `ai_action_log`. There is no migration.

## Seeing documents

`portol_retrieve_document` is the document viewer's tool.

| Ask | Arguments |
|---|---|
| one document by words | `query` (optionally `profileName`, `documentType`) |
| that exact document | `documentId` |
| another page of a PDF | `documentId`, `page` |
| several together | `documentIds` (≤ 6, in order), or `query` + `max` (≤ 6) |

The answer:

- `content[0]` (text): the details, `shown` (each document's id, name, kind,
  dates, `openInPortol`, `picture`), `notFoundIds`, and `caution` — a document
  may be out of date; nothing saved is to be changed from it unless the person
  asks.
- `content[1…]` (images): one per document that has a picture, in the order of
  `shown` (`picture.image` is its 1-based position). A photo is an upright
  JPEG of at most 1568 px; a PDF is ONE page drawn the same way
  (`picture.page`, `picture.pageCount`); several documents share the answer at
  ≤ 1024–1280 px each.
- `structuredContent.documents`: the same list, for the inline view.

A connection needs **Documents: read**, which therefore covers the pictures
(they can show what the extracted details withhold). A connection limited to
some profiles gets only their documents. **No URL to a file is ever returned.**
`openInPortol` opens the document's page in the app, which asks for sign-in.

### The inline view (MCP App)

Whether the person SEES an `image` block is the client's choice: the model
always receives it; Claude (seen on iOS, 2026-12-01) shows only the model's
text. So the tool names an MCP App view (`io.modelcontextprotocol/ui`, spec
2026-01-26): `_meta.ui.resourceUri = ui://portol/document-viewer`, served by
`resources/read` as `text/html;profile=mcp-app`. A host that renders MCP Apps
loads the page in a sandboxed frame and posts the tool result to it. The page
shows the photo or PDF page, the name, kind and dates; Previous / Next for a
PDF and a document at full size are the page asking the host to call this same
tool; Full screen appears where the host offers it; Open in Portol asks the
host to open the link. One fixed page, no data, no network
(`server/mcp-document-view.ts`).

| Verified how | What |
|---|---|
| **Simulated host** — Chromium, sandboxed frame, the spec's default content policy, phone and desktop width (`npx tsx tests/mcp-document-view-browser-check.ts`) | handshake, photo, PDF paging, gallery, full screen, link, hostile input |
| **Production API** (smoke account, 2026-12-01, build 47d2a1f): `tests/live-mcp-check.ts`, `live-mcp-profiles-check.ts`, `live-mcp-hostile-pdf-check.ts` | the tool's answers, PDF pages drawn on the deployed function, the view resource, the profile limit, hostile PDFs stopped in ~13 s with the app responsive |
| **A real client (Claude, ChatGPT, Cursor, VS Code)** | **not verified** |

Claude's documentation says MCP Apps render on web, desktop and mobile and
that a custom connector's app is marked "Unverified". A client caches a
connector's tool list: reconnect the connector after a deploy that changes it.

## Bank sync (three tools)

The Finance tab's **Sync from bank** button opens a Claude chat with a fixed
prompt. Claude reads the bank through the person's own bank connector and
calls, in order:

| Tool | Access | What it does |
| --- | --- | --- |
| `portol_finance_sync_state` | Finance: read | What is already stored and the date to pull from (`window_start`). |
| `portol_import_accounts` | Finance: write | Stores the accounts (last four digits only) and starts a sync; returns `sync_run_id`. |
| `portol_import_transactions` | Finance: write | Up to 100 rows a call. Answers `inserted`, `updated`, `rejected`, `rejected_reasons` and what was added to the Portol ledger. `final: true` on the last page closes the sync. |

Amounts are sent as the bank gives them (dollars, a purchase positive); Portol
converts, turns the sign, classifies and totals. A row missing its id, account,
date or amount is rejected by name, never stored with a blank filled in.
Sending the same rows again inserts nothing. The rules are CLAUDE.md
"Bank sync rules" (BS1–BS7). Not verified against a real Claude client with a
real bank connector.

## Not built

- Client ID Metadata Documents; confidential clients; token introspection.
- MCP resources and prompts; server-sent notifications.
- Uploading files through MCP.
- In the viewer: zoom and pan, text selection or search in a PDF,
  password-protected PDFs, more than six documents in one answer.
- A check of the person's own words before a delete or a new person profile
  (chat reads the typed message for that; here the grant and the connecting
  app's own confirmation stand in).
- Profile limits for account-wide data (budgets, net worth, bank data, memory):
  a profile-limited connection is not offered those tools at all.
- **Separate Health and Trackers permissions** (the owner asked for them
  independently; see Permissions for why they are one).
- Known limits of category permissions, all found by the independent
  verification and left as they are: a row a connection can read may carry the
  opaque id of a profile in another category; a tool refused because a name is
  taken by a hidden record says so (it reveals that the name exists, nothing
  else); a Finance-only connection can create an account with the same name as
  an asset it cannot see; some chat tools match a name loosely
  (`complete_task`, `restore_task`), which is the same in Portol's own chat.
- An invalid `idempotency_key` (spaces, non-ASCII, over 120 characters) is an
  error, not ignored.
- The same `idempotency_key` with DIFFERENT arguments is a different request
  and runs (the key names a request together with its tool and arguments).
- `portol_schedule_medication_refills` needs Health and Calendar (it puts the
  refill dates on the calendar). A person's yearless birthday is filed as a
  calendar event (Rule 5), so saving one needs Calendar too.
- With People: read alone there is no tool that returns one person's details
  (`get_profile_data` shows everything about a profile, so it needs every
  category).
- A native app's redirect must be http on the device, a reverse-domain scheme
  (`com.example.app:/callback`), or one of a short list of known editor
  schemes (`KNOWN_APP_SCHEMES`); any other custom scheme is refused.

## Checks

```bash
npx vitest run tests/mcp-permissions.test.ts tests/mcp-connections-and-oauth.test.ts tests/mcp-access-scope.test.ts tests/mcp-server-routes.test.ts tests/mcp-official-client.test.ts tests/mcp-connected-apps.dom.test.tsx
```

Live (deployed app, smoke account; or the isolated stack with
`set -a; . tests/isolated/.run/app.env; set +a`):

```bash
npx tsx tests/live-mcp-check.ts
```

```bash
npx tsx tests/live-mcp-profiles-check.ts
```

```bash
npx tsx tests/live-mcp-oauth-ui-check.ts
```
