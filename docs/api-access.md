# Programmatic API access

Scripts and agents reach the API with an OAuth 2.1 access token instead of a
browser session. The authorization server runs on the API itself, so nothing
extra needs to be deployed: no MCP server, no feature flag.

The interactive reference is at [`/docs`](https://api.spliit.cloud/docs) and the
machine-readable document at
[`/openapi.json`](https://api.spliit.cloud/openapi.json). Both list the scope
each operation accepts.

## Scopes

Access is granted per resource and per verb.

| Scope                       | Covers                                                     |
| --------------------------- | ---------------------------------------------------------- |
| `spliit:groups:read`        | groups, balances, statistics, activity                     |
| `spliit:groups:manage`      | create and edit groups, add participants                   |
| `spliit:groups:delete`      | delete or archive a group, remove participants             |
| `spliit:expenses:read`      | expenses and recurring series                              |
| `spliit:expenses:manage`    | create and edit expenses, stop a recurrence                |
| `spliit:expenses:delete`    | delete an expense, and edits that drop data                |
| `spliit:budgets:read`       | budgets and their progress                                 |
| `spliit:budgets:manage`     | create, edit and archive budgets                           |
| `spliit:budgets:delete`     | delete a budget                                            |
| `spliit:invitations:manage` | create, list, copy, regenerate and revoke invite links     |
| `spliit:invitations:accept` | join through an invite link, accept or decline invitations |
| `spliit:uploads:write`      | upload expense documents                                   |
| `spliit:ai:scan`            | extract an expense from a receipt or a voice note          |

A client that registers without naming scopes receives the two read scopes
only. **Write and delete scopes are never granted by default** and must be
requested explicitly, so an agent cannot change or destroy anything unless you
decided it should be able to. When a read-only token attempts a write, the API
answers with an `insufficient_scope` challenge naming the exact scope to
request (see [Calling the API](#calling-the-api)).

Managing or deleting implies reading the same resource, so a token holding
`spliit:expenses:manage` can read expenses without also holding
`spliit:expenses:read`, and the same holds for budgets. Nothing implies a
write, and nothing crosses between resources.

`spliit:expenses:delete` covers more than the delete procedure. Shortening a
recurring series with a `THIS_AND_FUTURE` edit drops the occurrences that no
longer fit and their stored documents, so that edit needs the delete scope even
though it goes through `groups.expenses.update`.

Two group-removal operations can create settlement expenses: force-archiving a
group with open balances and removing a participant with `settleBalances=true`.
OAuth callers need both `spliit:groups:delete` and
`spliit:expenses:manage` for those combined operations.

`groups.delete` schedules permanent deletion seven days later and returns
`scheduledDeletionAt` instead of `deleted: true`. During that window members
can still read and export the group, but cannot change its expenses or settle
balances. An active admin can call `groups.cancelDeletion` with the same
`groupId` and `spliit:groups:delete` scope before the deadline. Both people
are admins for one-to-one expenses. Deletion never settles a debt.

There is one older scope, `spliit:expenses:write`. It predates direct access and
belongs to the assistant, where creating an expense means calling
`assistant.prepareExpense` for a preview and then `assistant.createExpense` with
the token that preview returns. It grants no direct access at all, and is never
part of a default grant.

Scopes bound what a token may attempt, not who the caller is. Group role rules
still apply on top: a token acting for a non-admin member can only delete
expenses that member created.

## Invitations, uploads and AI

`spliit:invitations:manage` covers invite links and QR sessions only. An invite
link lets whoever holds it join the group, so this scope can grant group
access to other people, and the consent screen says so. A group's email
invitations stay out of reach of tokens: `invitations.create` and
`invitations.updatePending` answer `401` (a token must not send email on the
account's behalf), `invitations.list` leaves email rows out (they carry the
invitee's address and profile), and `invitations.revoke` and
`invitations.revokePreview` answer `404` for them. Revoking an invite link with
`settleBalances=true` creates settlement expenses, so that call also needs
`spliit:expenses:manage`.

`spliit:invitations:accept` covers joining through an invite link, and
listing, accepting or declining the email invitations sent to the account
itself. It is kept apart from `manage` because joining a group and inviting
other people are different levels of trust.

`spliit:uploads:write` covers the expense-document presign
(`uploads.presign`). Profile images and import documents stay session-only.

`spliit:ai:scan` covers receipt and voice extraction. Each call spends the
account's own AI quota, which tokens and browser sessions share, and the
instance flags (`PUBLIC_ENABLE_RECEIPT_EXTRACT`,
`PUBLIC_ENABLE_VOICE_EXPENSE`) still apply.

## What a token cannot reach

Everything else stays session-only for now and answers `401` to a token,
whatever scopes it holds (email invitations behave as described above):

- subgroups, saved views
- expense comments, category memory, common currencies
- imports and exports
- sending, editing, listing or revoking a group's email invitations (see
  above), member roles, leaving a group
- account preferences and profile

This is a deliberate starting surface rather than an oversight. Say so if your
integration needs one of them, so the list can grow with a reason attached.

## Discovering OAuth

An agent only needs the API URL. Calling an OAuth-enabled procedure without a
token returns a `WWW-Authenticate` challenge whose `resource_metadata` value
points to the standard RFC 9728 document:

```text
https://api.spliit.cloud/.well-known/oauth-protected-resource
```

That document identifies the API resource, its basic scope set — the two read
scopes only — and the OAuth authorization server. The agent can then follow
RFC 8414 discovery to learn the dynamic-registration, authorization and token
endpoints. No Spliit Cloud-specific skill or hard-coded OAuth route list is required.
Write and delete scopes are deliberately not advertised there: each challenge
and the OpenAPI document name the scope an operation actually needs, so an
agent that falls back to requesting everything in `scopes_supported` ends up
with a safe read-only grant.

The authorization-server metadata also carries an `agent_auth` block naming the
agent registration surface: `skill` (the step-by-step guide at
[`/auth.md`](https://spliit.cloud/auth.md)), `register_uri` (the
dynamic-registration endpoint used below), and `revocation_uri`.
`identity_types_supported: ["service_auth"]` means the account holder approves
the grant in the browser. There is no ID-JAG or anonymous credential issuance,
so those flows are deliberately not advertised.

## Registering a client

Dynamic client registration is open, so a client can enrol itself:

```bash
curl -X POST https://api.spliit.cloud/auth/oauth2/register \
  -H 'Content-Type: application/json' \
  -d '{
    "client_name": "My agent",
    "redirect_uris": ["http://127.0.0.1:52123/callback"],
    "token_endpoint_auth_method": "none",
    "grant_types": ["authorization_code", "refresh_token"],
    "response_types": ["code"]
  }'
```

The response returns the `client_id` to use below.

Add a `scope` field to request a manage or delete scope. Registration records
what the client _may_ request, not what the user authorized: asking for more
later just takes the same authorization flow a second time, and the account
holder approves the wider set on a fresh consent screen. There is no need to
register again.

An explicit `scope` value replaces the read-only defaults; it does not add to
them. Send the complete, space-separated set the client needs, including
`openid` and `offline_access` when it needs identity claims and refresh
tokens. The example below adds expense writes and deletion.

```bash
  -d '{
    "client_name": "My agent",
    ...
    "scope": "openid offline_access spliit:expenses:read spliit:expenses:manage spliit:expenses:delete"
  }'
```

## Getting a token

The authorization code flow with PKCE, which needs a browser once:

1. Send the account holder to `/auth/oauth2/authorize` with `response_type=code`,
   your `client_id`, `redirect_uri`, `scope`, `state`, `code_challenge` and
   `code_challenge_method=S256`.
2. They sign in and approve the scopes.
3. Exchange the returned `code` at `/auth/oauth2/token` as form data:

```bash
curl -X POST https://api.spliit.cloud/auth/oauth2/token \
  -H 'Content-Type: application/x-www-form-urlencoded' \
  --data-urlencode 'grant_type=authorization_code' \
  --data-urlencode 'client_id=<client_id>' \
  --data-urlencode 'code=<authorization_code>' \
  --data-urlencode 'redirect_uri=http://127.0.0.1:52123/callback' \
  --data-urlencode 'code_verifier=<pkce_code_verifier>'
```

When `resource` is omitted, Spliit Cloud binds the authorization to
`https://api.spliit.cloud` by default and issues an API JWT. A client may pass
`resource=https://api.spliit.cloud` explicitly on the authorization request;
the token exchange and later refreshes inherit that resource.

Tokens issued for the MCP resource (`${MCP_PUBLIC_URL}/mcp`) keep verifying
while that variable is configured, but only for the assistant surface that
backs the MCP server. The direct API requires a token whose audience is the
API itself and answers anything else with `401` and `error="invalid_token"`.
The reverse holds too: the assistant surface requires a token minted for the
MCP resource, so a token minted for one resource is not a credential for the
other in either direction (RFC 8707). On the first refresh after upgrading
from Better Auth 1.6, an existing token
family is bound to the valid resource requested by the client (or to the API
default when omitted); later refreshes can only retain or narrow that binding.
Existing MCP clients therefore keep working without reauthorizing.

Call the API with `Authorization: Bearer <access_token>`. Browser apps on any
origin may call the API this way; cookie sessions stay limited to the Spliit Cloud
web origins.

Access tokens last at most one hour and stop working on the API and the
assistant surface as soon as the app is disconnected. Two protocol endpoints
reflect JWT validity rather than the disconnect state: `userinfo` and token
introspection keep answering for a disconnected token until it expires (at
most an hour), because the OAuth provider validates those JWTs on its own.
Refresh at the same form-encoded endpoint; refresh
tokens last 30 days and a fresh one is issued on every renewal, so a client
calling at least once a month keeps working indefinitely.

```bash
curl -X POST https://api.spliit.cloud/auth/oauth2/token \
  -H 'Content-Type: application/x-www-form-urlencoded' \
  --data-urlencode 'grant_type=refresh_token' \
  --data-urlencode 'client_id=<client_id>' \
  --data-urlencode 'refresh_token=<refresh_token>'
```

Two things to know about refreshing. A refresh token can only be used once: if
your client refreshes but fails to persist the new token, replaying the old one
invalidates the whole family and the account holder has to authorize again.
And a refresh cannot widen a grant, so adding a scope means running the
authorization flow a second time.

## Calling the API

The API is tRPC, so paths are dotted procedure names under `/trpc` and responses
are wrapped in an envelope. Queries take input as a JSON query parameter,
mutations as a JSON body.

```bash
# Query
curl -G 'https://api.spliit.cloud/trpc/groups.list' \
  -H "Authorization: Bearer $TOKEN" \
  --data-urlencode 'input={"json":{}}'

# Mutation
curl -X POST 'https://api.spliit.cloud/trpc/groups.expenses.create' \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"json":{"groupId":"...","requestId":"<uuid>","expense":{ ... }}}'
```

Authentication and authorization failures return machine-actionable
`WWW-Authenticate` challenges (RFC 6750):

- No token on an OAuth-enabled procedure: `401` with
  `Bearer scope="<required scopes>", resource_metadata="…"` — register and
  authorize with the scope named in the challenge.
- Expired, malformed or wrong-audience token: `401` with
  `error="invalid_token"` — refresh, or reauthorize if refreshing fails.
- Token valid but missing the operation's scope: `403` with
  `error="insufficient_scope", scope="<missing scopes>"` and a body of
  `Missing required scope: <scope>` — register and authorize with the wider
  scope set (step-up). Batched calls advertise the union of the missing
  scopes.

Send a `User-Agent` identifying your client. Spliit Cloud sits behind
Cloudflare, which answers default HTTP-library agents with a challenge page
rather than reaching the API.

## Reviewing and revoking

Account settings list every app that has been authorized, with the effective
scopes it still holds — including older grants that remain valid after a
narrower re-authorization. Disconnecting invalidates pending authorization
codes, revokes the client’s refresh tokens, and rejects already-issued access
tokens on their next use, so it cannot exchange or renew credentials. An
authorization request that was already in progress is blocked as well; the
app must start again and receive a new explicit consent before it can reconnect.

Two tiers, deliberately: calling `/oauth2/revoke` yourself ends that token at
the provider, while disconnecting in account settings (or via the API revoke
endpoint) ends the whole grant immediately on every surface. If you only ever
revoke single tokens, sibling access tokens from the same grant stay valid
until they expire — at most an hour.
