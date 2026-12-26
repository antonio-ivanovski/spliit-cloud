# Spliit Cloud Assistant MCP App

Streamable HTTP MCP server for raw clients, ChatGPT, Claude and other hosts. It authenticates against
Spliit Cloud's Better Auth OAuth 2.1 provider, forwards the user's access token
to the scoped assistant tRPC router, and renders a non-editable expense preview.

For production deployment, ChatGPT publication, and Claude publication, see
[`docs/mcp-publishing.md`](../../docs/mcp-publishing.md).

## Expense workflow

The model-facing workflow is intentionally short:

1. `get-expense-context` returns the complete authorized context needed to
   prepare an expense: the connected Spliit Cloud account name, groups, eligible
   participants, caller participant IDs, currencies, disambiguation labels,
   and valid category catalog.
2. Resolve group and participant names case-insensitively from that response.
   Use `get-group-summary` only for balances, recent expenses, or deeper group
   context.
3. `prepare-expense` validates the request and returns a sealed preview. It does not write anything.
4. `create-expense` commits that exact preview once. To change any field, start a fresh preview.

Approval depends on the capabilities declared on each request:

- **MCP Apps:** advertise `io.modelcontextprotocol/ui` with `mimeTypes: ["text/html;profile=mcp-app"]` under `clientCapabilities.extensions`. The card reads `confirmationToken` from result `_meta` and calls `create-expense` when pressed.
- **Form elicitation without a card:** pass `structuredContent.confirmationToken` to `create-expense`. With `elicitation.form: {}` the server responds with `resultType: "input_required"`. Show the returned form and retry the same call with `params.inputResponses` keyed by the returned request ID. Only `{"action":"accept","content":{"confirm":true}}` commits.
- **Plain clients:** show `structuredContent.preview` and obtain explicit user approval before passing `structuredContent.confirmationToken` to `create-expense`. The client enforces human approval. The server cannot verify a conversation or trust capability declarations as proof of a click. The same preview payload, including `confirmationToken`, is serialized into the text content for hosts that do not forward `structuredContent` to the model, such as Gemini Connected Apps.

Keep capabilities consistent across requests. Treat the token as sensitive: never print it in chat or logs. Clients without Apps support can expose it to their model. Grant `spliit:expenses:write` only to trusted hosts.

The assistant should call `get-expense-context` and `prepare-expense` in the
same turn whenever the request is unambiguous. It selects the closest valid category when
the description clearly indicates one and otherwise uses General. Omitted
payer, split, date, category, and currency use Spliit Cloud defaults. A
different supported ISO expense currency is converted to the group currency
with Spliit Cloud's server-side rate for the expense date. The resolved rate is sealed
into the 15-minute confirmation so creation persists exactly what was previewed.
A bare `$` means the group currency when it is a dollar currency; otherwise it
means USD.

If separate groups have the same display name, `get-expense-context` returns a
`disambiguationLabel` containing the group type and a short stable ID. Exact
duplicate rows are removed. The assistant should ask a short clarification only
when multiple distinct group IDs remain plausible.

## Itemized receipts

ChatGPT or Claude may inspect a receipt image in the conversation and pass
structured `items` to `prepare-expense`. Each item has a title, unit price,
quantity, and an optional EVENLY, BY_SHARES, BY_PERCENTAGE, or BY_AMOUNT split.
For example, “Alex had 2 beers and Alice had 3” maps naturally to shares 2 and
3 for the beer line.

The assistant must ask one focused question when the receipt total, currency,
or line items are unreadable or contradictory; it must not invent values.
Unassigned items use the saved group split when valid, otherwise an even split.
Tax, tip, or another remainder can have an explicit split, or Spliit Cloud allocates
it proportionally to exact item subtotals. The preview shows every item,
allocation, remainder, and aggregate participant total before creation.

Receipt image bytes are not accepted or stored by this MCP app. Image
interpretation remains in the host assistant, which keeps the flow portable
between ChatGPT and Claude.

## Configuration

- `MCP_PUBLIC_URL`: public origin of this service, for example `https://mcp.example.com`
- `MCP_API_URL`: public Spliit Cloud API origin used for OAuth issuer and authorization metadata. It must match `BETTER_AUTH_URL`.
- `MCP_API_INTERNAL_URL`: optional private API origin used for server-to-server requests, readiness probes, and JWKS fetching. Defaults to `MCP_API_URL`. The bundled Dokploy Compose sets it to `http://api:3001` so the public origin can stay behind a Cloudflare challenge.
- `MCP_WEB_URL`: public Spliit Cloud web origin used by expense links
- `MCP_BROWSER_ORIGINS`: optional comma-separated origins for additional browser clients. Origin checks use hostnames, independent of port. Localhost, the configured web and MCP hosts, `chatgpt.com` and `claude.ai` are allowed by default. Server-to-server requests without an `Origin` header need no entry.
- `OPENAI_APPS_CHALLENGE`: OpenAI plugin domain-verification token (optional).
  The Platform dashboard issues a fresh token per submission; set it before
  submitting and redeploy. When empty, the previous submission's token is
  served.

These three origin variables (`MCP_PUBLIC_URL`, `MCP_API_URL`, and
`MCP_WEB_URL`) are required by the MCP process. `MCP_API_INTERNAL_URL` is
optional. The server validates them before constructing the server or binding
its port, so `dev:mcp` and production `start` exit immediately when a required
value is absent or malformed. The Docker Compose service also uses
required-variable checks and will not create the MCP container when one is
missing.

The previous `MCP_URL`, `SPLIIT_API_URL`, and `SPLIIT_WEB_URL` names are no
longer read. Rename them in local `.env` files and deployment secrets before
starting the updated server.

The API must use the same `MCP_PUBLIC_URL` as the OAuth audience. The API separately
configures `BETTER_AUTH_URL`, `WEB_ORIGINS`, and a dedicated
`ASSISTANT_CONFIRMATION_SECRET` of at least 32 bytes. The confirmation secret
is API-only; it is deliberately not passed to the MCP service.

The MCP Apps view uses `MCP_PUBLIC_URL` at runtime for its domain and assets.

For a remote assistant host, these origins must be public HTTPS URLs:

- MCP endpoint: `MCP_PUBLIC_URL` (`MCP_PUBLIC_URL/mcp` is the connector URL)
- API/OAuth: `MCP_API_URL` and `BETTER_AUTH_URL` (the same origin)
- MCP server-to-API calls: `MCP_API_INTERNAL_URL` (optional; defaults to
  `MCP_API_URL`, or use a private endpoint so server requests bypass any public
  bot challenge)
- Web/OAuth UI: `MCP_WEB_URL`, `WEB_ORIGINS`, and `VITE_API_URL`

Database, SMTP, storage, Better Auth secrets, and
`ASSISTANT_CONFIRMATION_SECRET` remain private local or server-side settings.

## Commands

Use Bun from the repository root:

```bash
bun install
bun --cwd apps/mcp run check-types
bun --cwd apps/mcp run build
```

For local interactive validation, start the existing API and web app separately,
then run `bun --filter @spliit/mcp dev:mcp` for `https://mcp.spliit.localhost/mcp`.
Use `PORTLESS=0` and matching localhost origins for direct access on port 3002.
Do not point a public assistant host at
localhost; use HTTPS deployments or secure development tunnels for the MCP,
API, and web origins used during OAuth.

The local Inspector is different: it runs in your browser and can use
`http://localhost:3002/mcp` with localhost API/web values. ChatGPT and Claude
run outside your machine, so they need public HTTPS origins for all three
services.

## Inspector

After starting the web app, API, and MCP server, open:

```text
http://localhost:3002/inspector
```

Connect to `http://localhost:3002/mcp`. The first unauthenticated request returns
401 by design; use the Inspector's authentication action to complete the Spliit Cloud
login and consent flow. If OAuth metadata or URLs changed, restart the MCP
server and clear the Inspector's saved connection before reconnecting.

To verify the UI:

1. List tools and confirm `prepare-expense` contains `_meta.ui.resourceUri`.
2. Call `get-expense-context`, copy one returned group ID, and call
   `prepare-expense` with `groupId`, `amount`, and `title`.
3. Confirm the card renders and the button calls `create-expense` exactly once.

If a host responds with prose instead of calling `prepare-expense`, remove and
re-add the connector after deploying the latest MCP build; ChatGPT and Claude
may cache tool descriptions and widget resource URIs from the connection.

## Public assistant hosts

ChatGPT and Claude require every URL involved in OAuth to be publicly reachable.
For tunneled development, run these in separate terminals:

```bash
cloudflared tunnel --url http://localhost:3002  # MCP
cloudflared tunnel --url http://localhost:3001  # API
cloudflared tunnel --url http://localhost:3000  # Web
```

Copy the three `https://*.trycloudflare.com` URLs printed by cloudflared into
the corresponding settings below:

```dotenv
MCP_PUBLIC_URL=https://mcp-example.trycloudflare.com
MCP_API_URL=https://api-example.trycloudflare.com
MCP_WEB_URL=https://web-example.trycloudflare.com
BETTER_AUTH_URL=https://api-example.trycloudflare.com
WEB_ORIGINS=https://web-example.trycloudflare.com
VITE_API_URL=https://api-example.trycloudflare.com
```

The connector URL is `MCP_PUBLIC_URL/mcp`. The API tunnel is needed for OAuth
discovery, JWKS, login, consent, and MCP-to-API requests. The web tunnel is
needed for the consent/login pages and links opened from previews.

Restart all services after changing these values, then configure the assistant
with `https://mcp.example.test/mcp`.

After rebuilding or changing tool/widget metadata, restart the MCP deployment
and reconnect the host so it fetches the new tool list and versioned widget
resource.
