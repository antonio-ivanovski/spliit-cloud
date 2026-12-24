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
let server: typeof mcpServer
let token: string
let otherAudience: string
let readToken: string
beforeAll(async () => {
  vi.stubEnv('MCP_PUBLIC_URL', origin)
  vi.stubEnv('MCP_API_URL', api)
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
  vi.stubGlobal('fetch', async (url: string | URL, init: RequestInit) => {
    if (String(url) === `${api}/auth/jwks`)
      return Response.json({ keys: [jwk] })
    if (new Headers(init.headers).get('authorization') !== `Bearer ${token}`)
      return new Response(null, { status: 401 })
    if (typeof init.body !== 'string') throw new Error('Expected a JSON body')
    const body = JSON.parse(init.body).json
    const reply = (json: unknown) =>
      Response.json({ result: { data: { json } } })
    switch (String(url)) {
      case `${api}/trpc/assistant.prepareExpense`:
        preparations(body)
        return reply({ preview, confirmationToken })
      case `${api}/trpc/assistant.reviewExpense`:
        return reply({ summary: 'Dinner: 50 USD in Portugal' })
      case `${api}/trpc/assistant.createExpense`:
        commits(body)
        return reply({
          expenseId: 'dinner',
          groupId: 'group-1',
          alreadyCreated: false,
        })
      default:
        throw new Error('Unexpected API request')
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
