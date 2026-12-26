import { exportJWK, generateKeyPair, SignJWT } from 'jose'
import { registerViews } from 'mcp-use'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'

import type mcpServer from './index'

const preview = {
  group: {
    id: 'group-1',
    name: 'Portugal',
    currency: '$',
    currencyCode: 'USD',
    decimalDigits: 2,
  },
  expenseCurrency: {
    code: 'USD',
    symbol: '$',
    decimalDigits: 2,
  },
  title: 'Dinner',
  amountMinor: 5000,
  amount: '50',
  date: '2026-07-29',
  category: 'dining-out',
  notes: null,
  paidBy: [{ participantId: 'alice', name: 'Alice', shares: 5000 }],
  split: {
    mode: 'EVENLY' as const,
    participants: [
      { participantId: 'alice', name: 'Alice', shares: 1 },
      { participantId: 'bob', name: 'Bob', shares: 1 },
    ],
  },
  items: [],
  remainder: null,
  conversion: null,
  defaults: [],
}

const origin = 'https://mcp.example.com'
const api = 'https://api.example.com'
const internalApi = 'http://api.internal:3001'
const endpoint = `${origin}/mcp`
const version = '2026-07-28'
const confirmationToken = 'encrypted-confirmation-token'
const input = {
  groupId: preview.group.id,
  amount: preview.amount,
  title: preview.title,
}
const prepare = { name: 'prepare-expense', arguments: input }
const create = { name: 'create-expense', arguments: { confirmationToken } }
const commits = vi.fn()
const preparations = vi.fn()
const sharedPreview = {
  operation: 'create' as const,
  sharedExpense: {
    id: 'shared-1',
    ledgerId: 'ledger-shared-1',
    expenseId: null,
    isDraft: true,
    currency: '$',
    currencyCode: 'USD',
    decimalDigits: 2,
    version: null,
    participants: [
      {
        id: 'p-alice',
        accountId: 'alice',
        name: 'Alice',
        image: null,
        removed: false,
        pending: false,
      },
      {
        id: 'p-bob',
        accountId: 'bob',
        name: 'Bob',
        image: null,
        removed: false,
        pending: false,
      },
    ],
  },
  expenseCurrency: { code: 'USD', symbol: '$', decimalDigits: 2 },
  title: 'Dinner',
  amountMinor: 5000,
  amount: '50',
  date: '2026-07-29',
  category: 'Dining Out',
  notes: null,
  paidBy: [{ participantId: 'p-alice', name: 'Alice', shares: 5000 }],
  split: {
    mode: 'EVENLY' as const,
    participants: [
      { participantId: 'p-alice', name: 'Alice', shares: 1 },
      { participantId: 'p-bob', name: 'Bob', shares: 1 },
    ],
  },
  items: [],
  remainder: null,
  conversion: null,
  defaults: [],
}
const sharedDeletePreview = {
  operation: 'delete' as const,
  sharedExpenseId: 'shared-1',
  expenseId: 'shared-1',
  isDraft: false,
  title: 'Dinner',
  amount: '50.00',
  currency: '$',
  currencyCode: 'USD',
  date: '2026-07-29',
  participants: [
    { id: 'p-alice', name: 'Alice', pending: false },
    { id: 'p-bob', name: 'Bob', pending: false },
  ],
}
const sharedConfirmationToken = 'encrypted-shared-confirmation-token'
const sharedCommits = vi.fn()
const sharedPreparations = vi.fn()
const draftStarts = vi.fn()
const sharedReviews = vi.fn()
const sharedDeletePreparations = vi.fn()
const sharedDeleteCommits = vi.fn()
const sharedFriendsResponse = {
  friends: [
    {
      friendGroupId: 'fg-1',
      accountId: 'bob',
      name: 'Bob',
      image: null,
      currency: '$',
      currencyCode: 'USD',
      pending: false,
    },
    {
      friendGroupId: 'fg-2',
      accountId: null,
      name: 'Dana',
      image: null,
      currency: '€',
      currencyCode: 'EUR',
      pending: true,
    },
  ],
}
let server: typeof mcpServer
let token: string
let otherAudience: string
let readToken: string
let sharedReadToken: string
let sharedManageToken: string
let sharedDeleteToken: string
const validTokens = new Set<string>()
beforeAll(async () => {
  vi.stubEnv('MCP_PUBLIC_URL', origin)
  vi.stubEnv('MCP_API_URL', api)
  vi.stubEnv('MCP_API_INTERNAL_URL', internalApi)
  vi.stubEnv('MCP_WEB_URL', 'https://app.example.com')
  vi.stubEnv('MCP_URL', origin)
  const { publicKey, privateKey } = await generateKeyPair('ES256')
  const jwk = await exportJWK(publicKey)
  const sign = (
    audience: string,
    scope = 'spliit:groups:read spliit:expenses:write',
  ) =>
    new SignJWT({
      scope,
      client_id: 'test',
      ...(audience === api ? { resource: endpoint } : {}),
    })
      .setProtectedHeader({ alg: 'ES256' })
      .setIssuer(`${api}/auth`)
      .setSubject('alice')
      .setAudience(audience)
      .setExpirationTime('5m')
      .sign(privateKey)
  token = await sign(endpoint)
  otherAudience = await sign(api)
  readToken = await sign(endpoint, 'spliit:groups:read')
  sharedReadToken = await sign(endpoint, 'spliit:shared-expenses:read')
  sharedManageToken = await sign(endpoint, 'spliit:shared-expenses:manage')
  sharedDeleteToken = await sign(endpoint, 'spliit:shared-expenses:delete')
  for (const value of [
    token,
    readToken,
    sharedReadToken,
    sharedManageToken,
    sharedDeleteToken,
  ])
    validTokens.add(value)
  vi.stubGlobal('fetch', async (url: string | URL, init: RequestInit) => {
    const requestUrl = new URL(String(url))
    if (String(url) === `${internalApi}/auth/jwks`)
      return Response.json({ keys: [jwk] })
    const authorization = new Headers(init.headers).get('authorization')
    if (
      !authorization?.startsWith('Bearer ') ||
      !validTokens.has(authorization.slice('Bearer '.length))
    )
      return new Response(null, { status: 401 })
    const body =
      typeof init.body === 'string' ? JSON.parse(init.body).json : undefined
    const reply = (json: unknown) =>
      Response.json({ result: { data: { json } } })
    switch (requestUrl.pathname) {
      case '/trpc/assistant.prepareExpense':
        preparations(body)
        return reply({ preview, confirmationToken })
      case '/trpc/assistant.reviewExpense':
        return reply({ summary: 'Dinner: 50 USD in Portugal' })
      case '/trpc/assistant.createExpense':
        commits(body)
        return reply({
          expenseId: 'dinner',
          groupId: 'group-1',
          alreadyCreated: false,
        })
      case '/trpc/sharedExpenses.friends':
        return reply(sharedFriendsResponse)
      case '/trpc/sharedExpenses.get':
        return reply({
          sharedExpense: {
            id: 'shared-1',
            ledgerId: 'ledger-shared-1',
            expenseId: null,
            currency: '$',
            currencyCode: 'USD',
            createdByAccountId: 'alice',
            isDraft: true,
            canEdit: true,
            canDelete: true,
            participants: sharedPreview.sharedExpense.participants,
            expense: null,
          },
        })
      case '/trpc/sharedExpenses.list':
        return reply({ sharedExpenses: [], hasMore: false, nextCursor: null })
      case '/trpc/sharedExpenses.startDraft':
        draftStarts(body)
        return reply({
          id: 'shared-1',
          ledgerId: 'ledger-shared-1',
          currency: '$',
          currencyCode: 'USD',
          participants: sharedPreview.sharedExpense.participants,
        })
      case '/trpc/sharedExpenses.prepare':
        sharedPreparations(body)
        return reply({
          preview: sharedPreview,
          confirmationToken: sharedConfirmationToken,
        })
      case '/trpc/sharedExpenses.review':
        sharedReviews(body)
        return reply({
          kind: 'create',
          summary: 'Create shared expense Dinner: 50 USD with Alice, Bob',
        })
      case '/trpc/sharedExpenses.confirmCreate':
        sharedCommits(body)
        return reply({
          sharedExpenseId: 'shared-1',
          expenseId: 'shared-1',
          version: 1,
        })
      case '/trpc/sharedExpenses.confirmUpdate':
        sharedCommits(body)
        return reply({
          sharedExpenseId: 'shared-1',
          expenseId: 'shared-1',
          version: 2,
        })
      case '/trpc/sharedExpenses.prepareDelete':
        sharedDeletePreparations(body)
        return reply({
          preview: sharedDeletePreview,
          confirmationToken: sharedConfirmationToken,
        })
      case '/trpc/sharedExpenses.confirmDelete':
        sharedDeleteCommits(body)
        return reply({ sharedExpenseId: 'shared-1', deleted: true })
      default:
        throw new Error(`Unexpected API request: ${requestUrl.pathname}`)
    }
  })
  server = (await import('./index')).default
  server[registerViews]({
    'expense-preview': { kind: 'inline', js: '', css: '' },
  })
})
afterAll(async () => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  await server?.close()
})
function post(
  method: string,
  params: Record<string, unknown> = {},
  capabilities: Record<string, unknown> = {},
  bearer = token,
  methodHeader = method,
) {
  const name = params.name ?? params.uri
  return server.fetch(
    new Request(endpoint, {
      method: 'POST',
      headers: {
        host: 'mcp.example.com',
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
        'Mcp-Protocol-Version': version,
        'Mcp-Method': methodHeader,
        ...(typeof name === 'string' ? { 'Mcp-Name': name } : {}),
        ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method,
        params: {
          ...params,
          _meta: {
            'io.modelcontextprotocol/protocolVersion': version,
            'io.modelcontextprotocol/clientInfo': {
              name: 'test',
              version: '1',
            },
            'io.modelcontextprotocol/clientCapabilities': capabilities,
            timezone_offset_minutes: 120,
          },
        },
      }),
    }),
  )
}
async function rpc(...args: Parameters<typeof post>) {
  const response = await post(...args)
  const body = await response.text()
  expect(response.status, body).toBe(200)
  const message = JSON.parse(body)
  expect(message.error).toBeUndefined()
  return message.result
}
it('challenges unauthenticated requests and rejects API-audience tokens', async () => {
  const path = '/.well-known/oauth-protected-resource/mcp'
  for (const bearer of ['', otherAudience]) {
    const response = await post('server/discover', {}, {}, bearer)
    expect(response.status).toBe(401)
    expect(response.headers.get('www-authenticate')).toContain(origin + path)
  }
  const metadata = await server.fetch(
    new Request(origin + path, { headers: { host: 'mcp.example.com' } }),
  )
  expect(await metadata.json()).toMatchObject({
    resource: endpoint,
    authorization_servers: [`${api}/auth`],
    scopes_supported: [
      'spliit:groups:read',
      'spliit:expenses:write',
      'spliit:shared-expenses:read',
      'spliit:shared-expenses:manage',
      'spliit:shared-expenses:delete',
      'offline_access',
    ],
  })
})
it('rejects requests from an untrusted browser origin', async () => {
  const response = await server.fetch(
    new Request(endpoint, {
      method: 'POST',
      headers: {
        host: 'mcp.example.com',
        origin: 'https://untrusted.example.com',
      },
    }),
  )
  expect(response.status).toBe(403)
})
it('discovers tools and rejects mismatched transport headers', async () => {
  expect((await rpc('server/discover')).supportedVersions).toContain(version)
  const { tools } = await rpc('tools/list')
  expect(tools).toContainEqual(
    expect.objectContaining({
      name: 'create-expense',
      annotations: expect.objectContaining({ destructiveHint: true }),
    }),
  )
  expect(
    tools.find((tool: { name: string }) => tool.name === 'create-expense')._meta
      ?.ui?.visibility,
  ).not.toEqual(['app'])
  for (const name of [
    'get-shared-expense-context',
    'get-shared-expense',
    'list-shared-expenses',
    'prepare-shared-expense',
    'create-shared-expense',
    'update-shared-expense',
    'prepare-delete-shared-expense',
    'delete-shared-expense',
  ]) {
    expect(tools.some((tool: { name: string }) => tool.name === name)).toBe(
      true,
    )
  }
  expect(tools).toContainEqual(
    expect.objectContaining({
      name: 'delete-shared-expense',
      annotations: expect.objectContaining({ destructiveHint: true }),
    }),
  )
  expect((await post('tools/list', {}, {}, token, 'tools/call')).status).toBe(
    400,
  )
})
it('denies writes to a read-only token', async () => {
  preparations.mockClear()
  expect((await post('tools/call', prepare, {}, readToken)).status).toBe(403)
  expect(preparations).not.toHaveBeenCalled()
})
it('keeps card credentials in metadata and forwards local time', async () => {
  const capabilities = {
    extensions: {
      'io.modelcontextprotocol/ui': {
        mimeTypes: ['text/html;profile=mcp-app'],
      },
    },
  }
  const { tools } = await rpc('tools/list', {}, capabilities)
  const descriptor = tools.find(
    (tool: { name: string }) => tool.name === 'prepare-expense',
  )
  const uri = descriptor._meta.ui.resourceUri
  expect(uri).toMatch(/^ui:\/\//)
  const resource = await rpc('resources/read', { uri }, capabilities)
  expect(resource.contents[0]).toMatchObject({
    mimeType: 'text/html;profile=mcp-app',
    _meta: { ui: { domain: origin } },
  })
  const result = await rpc('tools/call', prepare, capabilities)
  expect(result._meta.confirmationToken).toBe(confirmationToken)
  expect(
    JSON.stringify([result.content, result.structuredContent]),
  ).not.toContain(confirmationToken)
  expect(preparations).toHaveBeenCalledWith({
    ...input,
    timezoneOffsetMinutes: 120,
  })
})
it('lets a plain client approve the sealed preview', async () => {
  commits.mockClear()
  const result = await rpc('tools/call', prepare)
  expect(result.structuredContent).toMatchObject({ confirmationToken, preview })
  expect(result.content[0].text).toContain(confirmationToken)
  const [, payload] = result.content[0].text.split('\n\n')
  expect(JSON.parse(payload)).toEqual(result.structuredContent)
  expect(commits).not.toHaveBeenCalled()
  expect((await rpc('tools/call', create)).structuredContent.expenseId).toBe(
    'dinner',
  )
  expect(commits).toHaveBeenCalledExactlyOnceWith({ confirmationToken })
})
it('requires explicit form approval bound to the same preview', async () => {
  commits.mockClear()
  const capabilities = { elicitation: { form: {} } }
  const ask = await rpc('tools/call', create, capabilities)
  expect(ask.resultType).toBe('input_required')
  const [key] = Object.keys(ask.inputRequests)
  expect(ask.inputRequests[key].params.message).toContain(
    'Dinner: 50 USD in Portugal',
  )
  const retry = (answer: unknown, id = key) =>
    rpc(
      'tools/call',
      { ...create, inputResponses: { [id]: answer } },
      capabilities,
    )
  const yes = { action: 'accept', content: { confirm: true } }
  for (const answer of [
    { action: 'decline' },
    { action: 'cancel' },
    { action: 'accept', content: { confirm: false } },
  ])
    expect((await retry(answer)).isError).toBe(true)
  expect((await retry(yes, 'another-preview')).isError).toBe(true)
  expect(commits).not.toHaveBeenCalled()
  expect((await retry(yes)).structuredContent.expenseId).toBe('dinner')
  expect(commits).toHaveBeenCalledExactlyOnceWith({ confirmationToken })
})
it('gates shared-expense tools behind explicit shared-expense scopes', async () => {
  const contextCall = { name: 'get-shared-expense-context', arguments: {} }
  for (const bearer of [token, readToken]) {
    expect((await post('tools/call', contextCall, {}, bearer)).status).toBe(403)
  }
  const context = await rpc('tools/call', contextCall, {}, sharedReadToken)
  expect(context.structuredContent.friends).toEqual(
    sharedFriendsResponse.friends,
  )
  expect(context.structuredContent.categories).toContainEqual(
    expect.objectContaining({ id: 'general', name: 'General' }),
  )
  const details = await rpc(
    'tools/call',
    { name: 'get-shared-expense', arguments: { sharedExpenseId: 'shared-1' } },
    {},
    sharedReadToken,
  )
  expect(details.structuredContent.sharedExpense).toMatchObject({
    id: 'shared-1',
    participants: sharedPreview.sharedExpense.participants,
  })
  const list = await rpc(
    'tools/call',
    {
      name: 'list-shared-expenses',
      arguments: { limit: 10, query: 'dinner', friendGroupId: 'fg-1' },
    },
    {},
    sharedReadToken,
  )
  expect(list.structuredContent).toEqual({
    sharedExpenses: [],
    hasMore: false,
    nextCursor: null,
  })
  for (const call of [
    {
      name: 'prepare-shared-expense',
      arguments: { sharedExpenseId: 'shared-1', amount: '50', title: 'Dinner' },
    },
    {
      name: 'create-shared-expense',
      arguments: { confirmationToken: sharedConfirmationToken },
    },
    {
      name: 'prepare-delete-shared-expense',
      arguments: { sharedExpenseId: 'shared-1' },
    },
    {
      name: 'delete-shared-expense',
      arguments: { confirmationToken: sharedConfirmationToken },
    },
  ]) {
    expect((await post('tools/call', call, {}, sharedReadToken)).status).toBe(
      403,
    )
  }
  expect(
    (
      await post(
        'tools/call',
        {
          name: 'prepare-delete-shared-expense',
          arguments: { sharedExpenseId: 'shared-1' },
        },
        {},
        sharedManageToken,
      )
    ).status,
  ).toBe(403)
})

it('starts a draft, previews and commits a shared expense with the sealed token', async () => {
  draftStarts.mockClear()
  sharedPreparations.mockClear()
  sharedCommits.mockClear()
  const prepareShared = {
    name: 'prepare-shared-expense',
    arguments: {
      friendGroupIds: ['fg-1', 'fg-2'],
      currencyCode: 'EUR',
      amount: '50',
      title: 'Dinner',
    },
  }
  const prepared = await rpc('tools/call', prepareShared, {}, sharedManageToken)
  expect(draftStarts).toHaveBeenCalledExactlyOnceWith({
    requestId: expect.any(String),
    friendGroupIds: ['fg-1', 'fg-2'],
    currencyCode: 'EUR',
  })
  expect(sharedPreparations).toHaveBeenCalledExactlyOnceWith({
    sharedExpenseId: 'shared-1',
    amount: '50',
    title: 'Dinner',
    timezoneOffsetMinutes: 120,
  })
  expect(prepared.structuredContent).toEqual({
    preview: sharedPreview,
    confirmationToken: sharedConfirmationToken,
  })
  expect(prepared.content[0].text).toContain(sharedConfirmationToken)
  const [, sharedPayload] = prepared.content[0].text.split('\n\n')
  expect(JSON.parse(sharedPayload)).toEqual(prepared.structuredContent)
  expect(sharedCommits).not.toHaveBeenCalled()
  const result = await rpc(
    'tools/call',
    {
      name: 'create-shared-expense',
      arguments: { confirmationToken: sharedConfirmationToken },
    },
    {},
    sharedManageToken,
  )
  expect(result.structuredContent).toEqual({
    sharedExpenseId: 'shared-1',
    expenseId: 'shared-1',
    version: 1,
    sharedExpenseUrl: 'https://app.example.com/shared-expenses/shared-1',
  })
  expect(sharedCommits).toHaveBeenCalledExactlyOnceWith({
    confirmationToken: sharedConfirmationToken,
  })
})

it('requires explicit form approval for shared expense updates and deletes', async () => {
  draftStarts.mockClear()
  sharedPreparations.mockClear()
  sharedReviews.mockClear()
  sharedCommits.mockClear()
  sharedDeleteCommits.mockClear()
  const prepared = await rpc(
    'tools/call',
    {
      name: 'prepare-shared-expense',
      arguments: {
        sharedExpenseId: 'shared-1',
        amount: '50',
        title: 'Dinner',
      },
    },
    {},
    sharedManageToken,
  )
  expect(draftStarts).not.toHaveBeenCalled()
  expect(sharedPreparations).toHaveBeenCalledExactlyOnceWith({
    sharedExpenseId: 'shared-1',
    amount: '50',
    title: 'Dinner',
    timezoneOffsetMinutes: 120,
  })
  expect(prepared.structuredContent.confirmationToken).toBe(
    sharedConfirmationToken,
  )

  const capabilities = { elicitation: { form: {} } }
  const updateToken = 'encrypted-shared-update-token'
  const updateCall = {
    name: 'update-shared-expense',
    arguments: { confirmationToken: updateToken },
  }
  const updateAsk = await rpc(
    'tools/call',
    updateCall,
    capabilities,
    sharedManageToken,
  )
  expect(updateAsk.resultType).toBe('input_required')
  expect(sharedReviews).toHaveBeenCalledWith({
    confirmationToken: updateToken,
  })
  const [updateKey] = Object.keys(updateAsk.inputRequests)
  expect(updateAsk.inputRequests[updateKey].params.message).toContain(
    'Update this shared expense?',
  )
  expect(sharedCommits).not.toHaveBeenCalled()
  const updated = await rpc(
    'tools/call',
    {
      ...updateCall,
      inputResponses: {
        [updateKey]: { action: 'accept', content: { confirm: true } },
      },
    },
    capabilities,
    sharedManageToken,
  )
  expect(updated.structuredContent).toMatchObject({
    sharedExpenseId: 'shared-1',
    expenseId: 'shared-1',
    version: 2,
  })
  expect(sharedCommits).toHaveBeenCalledExactlyOnceWith({
    confirmationToken: updateToken,
  })

  const prepareDelete = await rpc(
    'tools/call',
    {
      name: 'prepare-delete-shared-expense',
      arguments: { sharedExpenseId: 'shared-1' },
    },
    {},
    sharedDeleteToken,
  )
  expect(sharedDeletePreparations).toHaveBeenCalledExactlyOnceWith({
    sharedExpenseId: 'shared-1',
  })
  expect(prepareDelete.structuredContent.confirmationToken).toBe(
    sharedConfirmationToken,
  )
  expect(prepareDelete.content[0].text).toContain(sharedConfirmationToken)

  const deleteCall = {
    name: 'delete-shared-expense',
    arguments: { confirmationToken: sharedConfirmationToken },
  }
  const deleteAsk = await rpc(
    'tools/call',
    deleteCall,
    capabilities,
    sharedDeleteToken,
  )
  expect(deleteAsk.resultType).toBe('input_required')
  const [deleteKey] = Object.keys(deleteAsk.inputRequests)
  expect(deleteAsk.inputRequests[deleteKey].params.message).toContain(
    'Delete this shared expense?',
  )
  const declined = await rpc(
    'tools/call',
    {
      ...deleteCall,
      inputResponses: {
        [deleteKey]: { action: 'decline' },
      },
    },
    capabilities,
    sharedDeleteToken,
  )
  expect(declined.isError).toBe(true)
  expect(sharedDeleteCommits).not.toHaveBeenCalled()
  const deleted = await rpc(
    'tools/call',
    {
      ...deleteCall,
      inputResponses: {
        [deleteKey]: { action: 'accept', content: { confirm: true } },
      },
    },
    capabilities,
    sharedDeleteToken,
  )
  expect(deleted.structuredContent).toEqual({
    sharedExpenseId: 'shared-1',
    deleted: true,
  })
  expect(sharedDeleteCommits).toHaveBeenCalledExactlyOnceWith({
    confirmationToken: sharedConfirmationToken,
  })
})
