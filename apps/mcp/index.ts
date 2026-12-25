import { createHash, randomUUID } from 'node:crypto'

import { createTRPCProxyClient, httpLink, TRPCClientError } from '@trpc/client'
import { MCPServer, acceptedContent, inputRequired, isBuilding } from 'mcp-use'
import { createJwtVerifier } from 'mcp-use/oauth'
import {
  oauthBetterAuthProvider,
  type BetterAuthOAuthUser,
} from 'mcp-use/oauth/better-auth'
import superjson from 'superjson'
import { z } from 'zod'

import { DEFAULT_CATEGORIES, isValidMajorQuantity } from '@spliit/domain'

import { parseMcpEnv } from './config'
import { createOpenAiAppsChallengeResponse } from './domain-verification'
import { createExpensePreviewResult } from './expense-preview-response'
import { createReadinessChecker } from './readiness'
import {
  beneficiarySplitSchema,
  createExpenseOutputSchema,
  createSharedExpenseOutputSchema,
  deleteSharedExpenseOutputSchema,
  expenseContextOutputSchema,
  groupSummaryOutputSchema,
  listSharedExpensesOutputSchema,
  prepareDeleteSharedExpenseOutputSchema,
  prepareExpenseOutputSchema,
  prepareSharedExpenseOutputSchema,
  previewSchema,
  sharedExpenseContextOutputSchema,
  sharedExpenseDeletePreviewSchema,
  sharedExpenseDetailsOutputSchema,
  sharedExpensePreviewSchema,
  updateSharedExpenseOutputSchema,
  type ExpenseContextOutput,
  type GroupSummaryOutput,
  type SharedExpenseContextOutput,
  type SharedExpenseDeletePreview,
  type SharedExpenseDetailsOutput,
  type SharedExpensePreview,
} from './schemas'
import {
  createSharedExpenseDeletePreviewResult,
  createSharedExpensePreviewResult,
} from './shared-expense-preview-response'

// The CLI imports the entry to discover views, before deployment URLs exist.
const mcpEnv = parseMcpEnv(
  isBuilding()
    ? {
        MCP_API_URL: 'https://api-build.invalid',
        MCP_PUBLIC_URL: 'https://mcp-build.invalid',
        MCP_WEB_URL: 'https://web-build.invalid',
      }
    : process.env,
)
const { apiUrl, apiInternalUrl, mcpUrl, webUrl, openaiAppsChallenge } = mcpEnv
process.env.MCP_URL = mcpUrl
const readScope = 'spliit:groups:read'
const writeScope = 'spliit:expenses:write'
const sharedReadScope = 'spliit:shared-expenses:read'
const sharedManageScope = 'spliit:shared-expenses:manage'
const sharedDeleteScope = 'spliit:shared-expenses:delete'
const oauth = oauthBetterAuthProvider({
  authURL: `${apiUrl}/auth`,
  resource: `${mcpUrl}/mcp`,
  scopesSupported: [
    readScope,
    writeScope,
    sharedReadScope,
    sharedManageScope,
    sharedDeleteScope,
    'offline_access',
  ],
})
const approvalInstructions =
  'prepare-expense never writes. If a card is available ask the user to review it and press Create expense. Otherwise show the preview including payer and split. Use create-expense with the unchanged confirmationToken only after explicit user approval in chat or through the host confirmation form. Never print the token. For changes prepare a new preview. Only report success after creation succeeds.'
const server = new MCPServer<
  BetterAuthOAuthUser,
  { Variables: { timezoneOffsetMinutes?: number } }
>({
  name: 'spliit-cloud',
  title: 'Spliit Cloud',
  version: '1.1.0',
  description:
    'Create flat or receipt-itemized Spliit Cloud expenses from one conversational request with a safe, interactive confirmation preview. Also inspect the connected account’s groups, participants, balances, and recent expenses.',
  instructions: [
    'This server is already scoped to the Spliit Cloud account identified by its OAuth bearer token. Treat every returned group, participant, balance, and expense as belonging to that connected account; never use ChatGPT or Claude identity metadata for authorization.',
    'For expense requests, act instead of merely describing a draft. Call get-expense-context when the group ID is not already known. It returns complete group, participant, currency, caller, and category context for one-shot preparation. Match group and participant names case-insensitively. If exactly one stable ID matches the user’s words or context, continue without asking. Ask one short clarification only when genuinely distinct IDs remain plausible, using disambiguationLabel.',
    'Choose the closest valid category from get-expense-context when the description clearly supports one, such as dining-out for restaurant, bar, drinks, or pizza purchases. Otherwise omit category for General. Call get-group-summary only for balances, recent expenses, or deeper group context; participant mapping no longer requires it.',
    'Always pass monetary values as decimal strings. If the user states a currency, pass its uppercase ISO code; otherwise omit currencyCode to use the group currency. Interpret a bare dollar sign as the group currency when its ISO code is a dollar currency (USD, CAD, AUD, NZD, SGD, HKD, or MXN); otherwise use USD. Never invent participant IDs, exchange rates, or category IDs.',
    'For receipt images, read only clearly supported totals, currency, merchant/title, date, category, line items, quantities, and participant assignments from the conversation. Use item shares for quantity statements such as Alex had 2 beers and Alice had 3. Ask one focused clarification if the image or assignments are unreadable, contradictory, or ambiguous; never invent receipt values. Do not send or store the receipt image.',
    'Shared expenses across friends use their own tools and explicit scopes, separate from group expenses. Call get-shared-expense-context to resolve shareable friends by friendGroupId (including pending invitations), then prepare-shared-expense to preview creating a shared expense (passing friendGroupIds, or an existing sharedExpenseId for a draft or update). Read existing shared expenses with get-shared-expense or list-shared-expenses. Commit with create-shared-expense or update-shared-expense only after explicit approval using the unchanged confirmationToken. For deletion use prepare-delete-shared-expense and delete-shared-expense after explicit approval. Never display a confirmation token.',
    approvalInstructions,
  ].join(' '),
  host: mcpEnv.nodeEnv === 'production' ? '0.0.0.0' : '127.0.0.1',
  port: mcpEnv.port,
  allowedHosts: [new URL(mcpUrl).hostname],
  allowedOrigins: [
    new URL(mcpUrl).hostname,
    new URL(webUrl).hostname,
    'chatgpt.com',
    'claude.ai',
    ...mcpEnv.browserHosts,
  ],
  cors: { origin: '*' },
  logging: { enabled: false },
  websiteUrl: webUrl,
  favicon: 'favicon.ico',
  icons: [{ src: 'icon.svg', mimeType: 'image/svg+xml', sizes: ['512x512'] }],
  publicLandingPage: false,
  oauth: {
    ...oauth,
    // The generic provider accepts a matching resource claim instead of aud.
    // Spliit issues separate API and MCP audiences; always require the latter.
    createTokenVerifier: (resource) =>
      createJwtVerifier({
        issuer: `${apiUrl}/auth`,
        jwksUrl: new URL(`${apiInternalUrl}/auth/jwks`),
        audience: resource.href,
        resource,
      }),
  },
})

server.app.get(
  '/health',
  () =>
    new Response(JSON.stringify({ status: 'ok' }), {
      headers: { 'content-type': 'application/json; charset=UTF-8' },
    }),
)

const readiness = createReadinessChecker({ apiUrl: apiInternalUrl })
server.app.get('/health/readiness', async () => {
  const result = await readiness.check()
  return new Response(JSON.stringify(result), {
    status: result.status === 'ready' ? 200 : 503,
    headers: {
      'content-type': 'application/json; charset=UTF-8',
      'cache-control': 'no-store',
    },
  })
})

server.app.get('/.well-known/openai-apps-challenge', () =>
  createOpenAiAppsChallengeResponse(openaiAppsChallenge),
)

server.use('mcp:tools/call', async (ctx, next) => {
  const offset = ctx.params._meta?.timezone_offset_minutes
  if (
    typeof offset === 'number' &&
    Number.isInteger(offset) &&
    Math.abs(offset) <= 840
  ) {
    ctx.set('timezoneOffsetMinutes', offset)
  }
  return next()
})

function object<T extends Record<string, unknown>>(structuredContent: T) {
  return {
    structuredContent,
    content: [
      { type: 'text' as const, text: JSON.stringify(structuredContent) },
    ],
  }
}
function error(text: string) {
  return { isError: true as const, content: [{ type: 'text' as const, text }] }
}

type SharedExpenseDraft = {
  id: string
  ledgerId: string
  currency: string
  currencyCode: string | null
  participants: Array<{
    id: string
    accountId: string | null
    name: string
    image: string | null
    pending?: boolean
  }>
}

type SharedExpenseConfirmationReview = {
  kind: 'create' | 'update' | 'delete'
  summary: string
}

type AssistantClient = {
  assistant: {
    listGroups: {
      query: (input?: { groupHint?: string }) => Promise<ExpenseContextOutput>
    }
    getGroupSummary: {
      query: (input: Record<string, unknown>) => Promise<GroupSummaryOutput>
    }
    prepareExpense: {
      mutate: (input: Record<string, unknown>) => Promise<{
        preview: z.infer<typeof previewSchema>
        confirmationToken: string
      }>
    }
    reviewExpense: {
      mutate: (input: {
        confirmationToken: string
      }) => Promise<{ summary: string }>
    }
    createExpense: {
      mutate: (input: { confirmationToken: string }) => Promise<{
        expenseId: string
        groupId: string
        alreadyCreated: boolean
      }>
    }
  }
  sharedExpenses: {
    friends: {
      query: () => Promise<{
        friends: SharedExpenseContextOutput['friends']
      }>
    }
    get: {
      query: (input: {
        sharedExpenseId: string
      }) => Promise<SharedExpenseDetailsOutput>
    }
    list: {
      query: (input: {
        cursor?: string
        limit: number
        query?: string
        friendGroupId?: string
        sortBy: 'expenseDate' | 'createdAt' | 'amount'
        sortDir: 'asc' | 'desc'
      }) => Promise<z.infer<typeof listSharedExpensesOutputSchema>>
    }
    startDraft: {
      mutate: (input: {
        requestId: string
        friendGroupIds: string[]
        currencyCode?: string
      }) => Promise<SharedExpenseDraft>
    }
    prepare: {
      mutate: (input: Record<string, unknown>) => Promise<{
        preview: SharedExpensePreview
        summary?: string
        confirmationToken: string
      }>
    }
    review: {
      mutate: (input: {
        confirmationToken: string
      }) => Promise<SharedExpenseConfirmationReview>
    }
    confirmCreate: {
      mutate: (input: { confirmationToken: string }) => Promise<{
        sharedExpenseId: string
        expenseId: string
        version: number
      }>
    }
    confirmUpdate: {
      mutate: (input: { confirmationToken: string }) => Promise<{
        sharedExpenseId: string
        expenseId: string
        version: number
      }>
    }
    prepareDelete: {
      mutate: (input: { sharedExpenseId: string }) => Promise<{
        preview: SharedExpenseDeletePreview
        confirmationToken: string
      }>
    }
    confirmDelete: {
      mutate: (input: { confirmationToken: string }) => Promise<{
        sharedExpenseId: string
        deleted: boolean
      }>
    }
  }
}

function apiClient(accessToken: string): AssistantClient {
  // oxlint-disable-next-line typescript/no-explicit-any -- the separately deployed API is narrowed to the facade above at this boundary.
  return createTRPCProxyClient<any>({
    links: [
      httpLink({
        url: `${apiInternalUrl}/trpc`,
        transformer: superjson,
        headers: { Authorization: `Bearer ${accessToken}` },
      }),
    ],
  }) as unknown as AssistantClient
}

function safeError(cause: unknown) {
  if (cause instanceof TRPCClientError) {
    const code =
      cause.data &&
      typeof cause.data === 'object' &&
      'code' in cause.data &&
      typeof cause.data.code === 'string'
        ? cause.data.code
        : undefined
    if (
      code &&
      [
        'BAD_REQUEST',
        'UNAUTHORIZED',
        'FORBIDDEN',
        'NOT_FOUND',
        'CONFLICT',
        'PRECONDITION_FAILED',
      ].includes(code)
    ) {
      return cause.message
    }
  }
  return 'Spliit Cloud could not complete this request. Please try again.'
}

const decimalString = z
  .string()
  .regex(/^(?:0|[1-9]\d*)(?:\.\d+)?$/)
  .describe(
    'A positive decimal string in major currency units, for example 12.50',
  )
const allocation = z.object({
  participantId: z
    .string()
    .describe('Stable participant ID from get-expense-context'),
  amount: decimalString.describe(
    'Exact amount paid by this participant, in the expense currency',
  ),
})
const expenseItem = z.object({
  title: z
    .string()
    .min(1)
    .max(120)
    .describe('Receipt line-item name as read from the image or user request'),
  unitPrice: decimalString.describe(
    'Price for one unit in the expense currency, excluding quantity',
  ),
  quantity: z
    .number()
    .refine((value) => isValidMajorQuantity(value))
    .default(1)
    .describe(
      'Positive quantity shown on the receipt: whole normally, fractional (up to 3 decimals) for weighed items',
    ),
  split: beneficiarySplitSchema
    .optional()
    .describe(
      'Who benefited from this item. Omit to split evenly across all current participants.',
    ),
})

export const getExpenseContext = server.tool(
  {
    name: 'get-expense-context',
    securitySchemes: [{ type: 'oauth2', scopes: [readScope] }],
    title: 'Get Spliit Cloud expense context',
    description:
      "Start here for one-shot expense preparation. Lists only the OAuth-connected Spliit Cloud account's active, visible, non-archived groups. Each group includes stable IDs, currency, caller participant ID, every eligible participant with name/status/disambiguation label, and the response includes the complete valid category catalog. Exact duplicate rows are removed. Resolve unique group and participant names here, continue immediately, and ask only when multiple stable IDs remain plausible. Responses are capped; when truncated is true, pass a case-insensitive groupHint (part of the group name) to narrow the list.",
    inputSchema: z.object({
      groupHint: z
        .string()
        .max(120)
        .optional()
        .describe(
          'Case-insensitive part of a group name to narrow a truncated list',
        ),
    }),
    outputSchema: expenseContextOutputSchema,
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false,
    },
  },
  async (input, ctx) => {
    try {
      const result = await apiClient(
        ctx.auth.accessToken,
      ).assistant.listGroups.query(
        input.groupHint ? { groupHint: input.groupHint } : undefined,
      )
      return object(expenseContextOutputSchema.parse(result))
    } catch (cause) {
      return error(safeError(cause))
    }
  },
)

export const getGroupSummary = server.tool(
  {
    name: 'get-group-summary',
    securitySchemes: [{ type: 'oauth2', scopes: [readScope] }],
    title: 'Get group summary',
    description:
      "Get one authorized group's balances and recent expenses plus participant context. Use for group insights or deeper context; get-expense-context already provides the participant IDs needed for one-shot expense preparation.",
    inputSchema: z.object({
      groupId: z
        .string()
        .describe('Exact stable group ID returned by get-expense-context'),
      recentExpenseLimit: z
        .number()
        .int()
        .min(1)
        .max(50)
        .default(10)
        .describe('Number of recent expenses to return, from 1 to 50'),
    }),
    outputSchema: groupSummaryOutputSchema,
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false,
    },
  },
  async (input, ctx) => {
    try {
      return object(
        groupSummaryOutputSchema.parse(
          await apiClient(ctx.auth.accessToken).assistant.getGroupSummary.query(
            input,
          ),
        ),
      )
    } catch (cause) {
      return error(safeError(cause))
    }
  },
)

export const prepareExpense = server.tool(
  {
    name: 'prepare-expense',
    securitySchemes: [{ type: 'oauth2', scopes: [writeScope] }],
    title: 'Preview a Spliit Cloud expense',
    description:
      "Required preview step for every conversational expense request. Call it in the same turn as soon as group, amount, and title are known; it validates the authenticated account's access and returns a sealed preview for approval. Supports flat splits and receipt-itemized expenses with a different split per item. Omit payer, flat split, item splits, date, category, and currency only when the corresponding Spliit Cloud defaults should apply. A different supported ISO currency uses Spliit Cloud's date-based exchange rate while preserving entered item and total values.",
    inputSchema: z.object({
      groupId: z
        .string()
        .describe('Exact stable group ID returned by get-expense-context'),
      amount: decimalString.describe(
        'Expense amount in the stated expense currency, e.g. "15" or "15.50"',
      ),
      title: z
        .string()
        .min(2)
        .max(120)
        .describe('Short expense title taken from the user request'),
      date: z.iso
        .date()
        .optional()
        .describe('Expense date as YYYY-MM-DD; omit for caller-local today'),
      category: z
        .string()
        .optional()
        .describe('Spliit Cloud category ID; omit for General'),
      notes: z
        .string()
        .max(10_000)
        .optional()
        .describe('Optional private expense notes supplied by the user'),
      currencyCode: z
        .string()
        .min(3)
        .max(4)
        .optional()
        .describe(
          "ISO 4217 or crypto expense currency. Omit for the group's currency; a different supported code is converted using Spliit Cloud's authoritative rate.",
        ),
      paidBy: z
        .array(allocation)
        .min(1)
        .optional()
        .describe('Exact payer allocation; omit to use the authenticated user'),
      split: beneficiarySplitSchema.optional(),
      items: z
        .array(expenseItem)
        .min(1)
        .max(100)
        .optional()
        .describe(
          'Clearly readable receipt items. Supplying items creates an ITEMIZED expense and cannot be combined with the flat split field.',
        ),
      remainderSplit: beneficiarySplitSchema
        .optional()
        .describe(
          'How to split tax, tip, or the gap between item subtotals and the expense total. Omit to allocate it proportionally to item subtotals.',
        ),
    }),
    outputSchema: prepareExpenseOutputSchema,
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false,
    },
    view: {
      name: 'expense-preview',
      domain: mcpUrl,
      description: 'Review the expense details and confirm creation.',
      prefersBorder: false,
    },
  },
  async (input, ctx) => {
    try {
      const prepared = await apiClient(
        ctx.auth.accessToken,
      ).assistant.prepareExpense.mutate({
        ...input,
        timezoneOffsetMinutes: ctx.get('timezoneOffsetMinutes'),
      })
      return createExpensePreviewResult({
        preview: previewSchema.parse(prepared.preview),
        confirmationToken: prepared.confirmationToken,
        supportsViews: ctx.client.supportsViews(),
        webUrl,
      })
    } catch (cause) {
      return error(safeError(cause))
    }
  },
)

export const createExpense = server.tool(
  {
    name: 'create-expense',
    securitySchemes: [{ type: 'oauth2', scopes: [writeScope] }],
    title: 'Confirm previewed expense',
    description:
      'Commit exactly the sealed preview after explicit user approval. Use the preview button when available. Without a card, obtain approval in chat or via the host confirmation form.',
    inputSchema: z.strictObject({ confirmationToken: z.string().min(20) }),
    outputSchema: createExpenseOutputSchema,
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: false,
    },
  },
  async (input, ctx) => {
    try {
      const { assistant } = apiClient(ctx.auth.accessToken)
      if (
        !ctx.client.supportsViews() &&
        ctx.client.capabilities().elicitation?.form
      ) {
        // Correlate the answer with this exact sealed preview across stateless retries.
        const key =
          'confirm_' +
          createHash('sha256')
            .update(input.confirmationToken)
            .digest('hex')
            .slice(0, 32)
        const schema = z.object({
          confirm: z.boolean().describe('Create this expense'),
        })
        if (!ctx.inputResponses) {
          const { summary } = await assistant.reviewExpense.mutate(input)
          return inputRequired({
            inputRequests: {
              [key]: inputRequired.elicit({
                message: `Create this expense?\n${summary}`,
                requestedSchema: schema,
              }),
            },
          })
        }
        if (
          acceptedContent(ctx.inputResponses, key, schema)?.confirm !== true
        ) {
          return error('Expense creation cancelled. No expense was created.')
        }
      }
      const result = await assistant.createExpense.mutate(input)
      return object(
        createExpenseOutputSchema.parse({
          ...result,
          expenseUrl: `${webUrl}/groups/${result.groupId}/expenses/${result.expenseId}`,
        }),
      )
    } catch (cause) {
      return error(safeError(cause))
    }
  },
)

const sharedExpensePrepareInput = z
  .object({
    sharedExpenseId: z
      .string()
      .min(1)
      .optional()
      .describe(
        'Existing draft or shared expense ID to preview. Omit together with friendGroupIds to start a new draft.',
      ),
    friendGroupIds: z
      .array(z.string().min(1))
      .min(1)
      .optional()
      .describe(
        'Friend ledger group IDs from get-shared-expense-context. Starts a new draft shared expense.',
      ),
    currencyCode: z
      .string()
      .min(3)
      .max(4)
      .optional()
      .describe(
        'Expense currency when selecting friends with different ledgers; omit to use the first friend ledger currency.',
      ),
    amount: decimalString.describe(
      'Expense amount in the shared expense currency, e.g. "15" or "15.50"',
    ),
    title: z
      .string()
      .min(2)
      .max(120)
      .describe('Short expense title taken from the user request'),
    date: z.iso
      .date()
      .optional()
      .describe('Expense date as YYYY-MM-DD; omit for caller-local today'),
    category: z
      .string()
      .optional()
      .describe('Spliit Cloud category ID; omit for General'),
    notes: z
      .string()
      .max(10_000)
      .optional()
      .describe('Optional private expense notes supplied by the user'),
    paidBy: z
      .array(allocation)
      .min(1)
      .optional()
      .describe('Exact payer allocation; omit to use the authenticated user'),
    split: beneficiarySplitSchema.optional(),
    items: z
      .array(expenseItem)
      .min(1)
      .max(100)
      .optional()
      .describe(
        'Receipt items. Supplying items creates an ITEMIZED expense and cannot be combined with a flat split.',
      ),
    remainderSplit: beneficiarySplitSchema
      .optional()
      .describe(
        'How to split tax, tip, or the gap between item subtotals and the expense total.',
      ),
  })
  .superRefine((input, ctx) => {
    if (Boolean(input.sharedExpenseId) === Boolean(input.friendGroupIds)) {
      ctx.addIssue({
        code: 'custom',
        message: 'Provide exactly one of sharedExpenseId or friendGroupIds',
        path: ['sharedExpenseId'],
      })
    }
    if (input.currencyCode && !input.friendGroupIds) {
      ctx.addIssue({
        code: 'custom',
        message: 'currencyCode is only valid with friendGroupIds',
        path: ['currencyCode'],
      })
    }
    if (input.items && input.split) {
      ctx.addIssue({
        code: 'custom',
        message:
          'Use item splits instead of a flat split for itemized expenses',
        path: ['split'],
      })
    }
    if (!input.items && input.remainderSplit) {
      ctx.addIssue({
        code: 'custom',
        message: 'A remainder split requires itemized expense items',
        path: ['remainderSplit'],
      })
    }
  })

function sharedConfirmationKey(token: string) {
  return (
    'confirm_shared_' +
    createHash('sha256').update(token).digest('hex').slice(0, 32)
  )
}

export const getSharedExpenseContext = server.tool(
  {
    name: 'get-shared-expense-context',
    securitySchemes: [{ type: 'oauth2', scopes: [sharedReadScope] }],
    title: 'Get Spliit Cloud shared expense context',
    description:
      "Start here for shared expenses. Lists the OAuth-connected account's shareable friends (active and pending invitations) with their friendGroupId, account, name, image, ledger currency/currencyCode, and pending flag, plus the complete valid category catalog. Resolve friends by name/currency and pass friendGroupIds to prepare-shared-expense. Never invent friendGroupIds or participant IDs.",
    inputSchema: z.object({}),
    outputSchema: sharedExpenseContextOutputSchema,
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false,
    },
  },
  async (_input, ctx) => {
    try {
      const result = await apiClient(
        ctx.auth.accessToken,
      ).sharedExpenses.friends.query()
      return object(
        sharedExpenseContextOutputSchema.parse({
          connectedAccount: {
            name:
              ctx.auth.user.name || ctx.auth.user.email || 'Connected account',
          },
          categories: DEFAULT_CATEGORIES.map(({ id, grouping, name }) => ({
            id,
            grouping,
            name,
          })),
          friends: result.friends,
        }),
      )
    } catch (cause) {
      return error(safeError(cause))
    }
  },
)

export const getSharedExpense = server.tool(
  {
    name: 'get-shared-expense',
    securitySchemes: [{ type: 'oauth2', scopes: [sharedReadScope] }],
    title: 'Get shared expense',
    description:
      'Read one shared expense or draft by ID, including its participants, currency, permission flags, and canonical expense (when published). Use the expense version for context; prepare-shared-expense reloads the current version automatically.',
    inputSchema: z.object({
      sharedExpenseId: z.string().min(1).describe('Shared expense ID'),
    }),
    outputSchema: sharedExpenseDetailsOutputSchema,
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false,
    },
  },
  async (input, ctx) => {
    try {
      const result = await apiClient(
        ctx.auth.accessToken,
      ).sharedExpenses.get.query(input)
      return object(sharedExpenseDetailsOutputSchema.parse(result))
    } catch (cause) {
      return error(safeError(cause))
    }
  },
)

export const listSharedExpenses = server.tool(
  {
    name: 'list-shared-expenses',
    securitySchemes: [{ type: 'oauth2', scopes: [sharedReadScope] }],
    title: 'List shared expenses',
    description:
      'List the connected account’s published shared expenses across friends, newest first by default, with cursor pagination and optional text search or friendGroupId filtering from get-shared-expense-context (including pending friends). Drafts are only read by ID with get-shared-expense.',
    inputSchema: z.object({
      cursor: z.string().min(1).optional().describe('Opaque nextCursor'),
      limit: z
        .number()
        .int()
        .min(1)
        .max(50)
        .default(20)
        .describe('Page size, from 1 to 50'),
      query: z
        .string()
        .max(120)
        .optional()
        .describe('Case-insensitive text search over shared expense titles'),
      friendGroupId: z
        .string()
        .min(1)
        .optional()
        .describe('Only shared expenses involving this friendGroupId'),
      sortBy: z
        .enum(['expenseDate', 'createdAt', 'amount'])
        .default('expenseDate')
        .describe('Sort field'),
      sortDir: z.enum(['asc', 'desc']).default('desc').describe('Sort order'),
    }),
    outputSchema: listSharedExpensesOutputSchema,
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false,
    },
  },
  async (input, ctx) => {
    try {
      const result = await apiClient(
        ctx.auth.accessToken,
      ).sharedExpenses.list.query(input)
      return object(listSharedExpensesOutputSchema.parse(result))
    } catch (cause) {
      return error(safeError(cause))
    }
  },
)

export const prepareSharedExpense = server.tool(
  {
    name: 'prepare-shared-expense',
    securitySchemes: [{ type: 'oauth2', scopes: [sharedManageScope] }],
    title: 'Preview a Spliit Cloud shared expense',
    description:
      'Required preview step for creating or updating a shared expense across friends. Pass friendGroupIds (from get-shared-expense-context) to start a draft and preview a new shared expense, or pass sharedExpenseId to preview an existing draft (create) or published shared expense (update). Returns a sealed 15-minute confirmationToken and preview; no expense is published until create-shared-expense or update-shared-expense is called with that unchanged token after explicit approval. Omit payer, split, date, category, notes, and currency only when defaults should apply. Shared expenses are in one ledger currency (choose currencyCode when starting mixed-currency friend selections) and cannot be recurring or settlements.',
    inputSchema: sharedExpensePrepareInput,
    outputSchema: prepareSharedExpenseOutputSchema,
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: false,
    },
  },
  async (input, ctx) => {
    try {
      const { sharedExpenses } = apiClient(ctx.auth.accessToken)
      const {
        sharedExpenseId: requestedSharedExpenseId,
        friendGroupIds,
        currencyCode,
        ...expenseInput
      } = input
      let sharedExpenseId = requestedSharedExpenseId
      if (!sharedExpenseId) {
        const draft = await sharedExpenses.startDraft.mutate({
          requestId: randomUUID(),
          friendGroupIds: friendGroupIds!,
          ...(currencyCode ? { currencyCode } : {}),
        })
        sharedExpenseId = draft.id
      }
      const prepared = await sharedExpenses.prepare.mutate({
        sharedExpenseId,
        ...expenseInput,
        timezoneOffsetMinutes: ctx.get('timezoneOffsetMinutes'),
      })
      const preview = sharedExpensePreviewSchema.parse(prepared.preview)
      if (preview.sharedExpense.id !== sharedExpenseId) {
        throw new Error('Shared expense preview does not match the draft')
      }
      return createSharedExpensePreviewResult({
        preview,
        summary: prepared.summary,
        confirmationToken: prepared.confirmationToken,
        webUrl,
      })
    } catch (cause) {
      return error(safeError(cause))
    }
  },
)

export const createSharedExpense = server.tool(
  {
    name: 'create-shared-expense',
    securitySchemes: [{ type: 'oauth2', scopes: [sharedManageScope] }],
    title: 'Confirm previewed shared expense',
    description:
      'Publish exactly the sealed shared expense preview after explicit user approval. Pass the unchanged confirmationToken from prepare-shared-expense. Without a card, obtain approval in chat or through the host confirmation form. Never print the token.',
    inputSchema: z.strictObject({ confirmationToken: z.string().min(20) }),
    outputSchema: createSharedExpenseOutputSchema,
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: false,
    },
  },
  async (input, ctx) => {
    try {
      const { sharedExpenses } = apiClient(ctx.auth.accessToken)
      if (
        !ctx.client.supportsViews() &&
        ctx.client.capabilities().elicitation?.form
      ) {
        const key = sharedConfirmationKey(input.confirmationToken)
        const schema = z.object({
          confirm: z.boolean().describe('Create this shared expense'),
        })
        if (!ctx.inputResponses) {
          const { summary } = await sharedExpenses.review.mutate(input)
          return inputRequired({
            inputRequests: {
              [key]: inputRequired.elicit({
                message: `Create this shared expense?\n${summary}`,
                requestedSchema: schema,
              }),
            },
          })
        }
        if (
          acceptedContent(ctx.inputResponses, key, schema)?.confirm !== true
        ) {
          return error(
            'Shared expense creation cancelled. No shared expense was created.',
          )
        }
      }
      const result = await sharedExpenses.confirmCreate.mutate(input)
      return object(
        createSharedExpenseOutputSchema.parse({
          ...result,
          sharedExpenseUrl: `${webUrl}/shared-expenses/${result.sharedExpenseId}`,
        }),
      )
    } catch (cause) {
      return error(safeError(cause))
    }
  },
)

export const updateSharedExpense = server.tool(
  {
    name: 'update-shared-expense',
    securitySchemes: [{ type: 'oauth2', scopes: [sharedManageScope] }],
    title: 'Confirm previewed shared expense update',
    description:
      'Apply exactly the sealed shared expense update preview after explicit user approval. Pass the unchanged confirmationToken from prepare-shared-expense. Obtain approval in chat or through the host confirmation form. Never print the token.',
    inputSchema: z.strictObject({ confirmationToken: z.string().min(20) }),
    outputSchema: updateSharedExpenseOutputSchema,
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: false,
    },
  },
  async (input, ctx) => {
    try {
      const { sharedExpenses } = apiClient(ctx.auth.accessToken)
      if (
        !ctx.client.supportsViews() &&
        ctx.client.capabilities().elicitation?.form
      ) {
        const key = sharedConfirmationKey(input.confirmationToken)
        const schema = z.object({
          confirm: z.boolean().describe('Update this shared expense'),
        })
        if (!ctx.inputResponses) {
          const { summary } = await sharedExpenses.review.mutate(input)
          return inputRequired({
            inputRequests: {
              [key]: inputRequired.elicit({
                message: `Update this shared expense?\n${summary}`,
                requestedSchema: schema,
              }),
            },
          })
        }
        if (
          acceptedContent(ctx.inputResponses, key, schema)?.confirm !== true
        ) {
          return error('Shared expense update cancelled. No changes were made.')
        }
      }
      const result = await sharedExpenses.confirmUpdate.mutate(input)
      return object(
        updateSharedExpenseOutputSchema.parse({
          ...result,
          sharedExpenseUrl: `${webUrl}/shared-expenses/${result.sharedExpenseId}`,
        }),
      )
    } catch (cause) {
      return error(safeError(cause))
    }
  },
)

export const prepareDeleteSharedExpense = server.tool(
  {
    name: 'prepare-delete-shared-expense',
    securitySchemes: [{ type: 'oauth2', scopes: [sharedDeleteScope] }],
    title: 'Preview deleting a shared expense',
    description:
      'Preview deletion of a shared expense or draft and return a sealed 15-minute confirmationToken. Nothing is deleted until delete-shared-expense is called with that unchanged token after explicit user approval. Never print the token.',
    inputSchema: z.strictObject({
      sharedExpenseId: z.string().min(1).describe('Shared expense ID'),
    }),
    outputSchema: prepareDeleteSharedExpenseOutputSchema,
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false,
    },
  },
  async (input, ctx) => {
    try {
      const prepared = await apiClient(
        ctx.auth.accessToken,
      ).sharedExpenses.prepareDelete.mutate(input)
      return createSharedExpenseDeletePreviewResult({
        preview: sharedExpenseDeletePreviewSchema.parse(prepared.preview),
        confirmationToken: prepared.confirmationToken,
      })
    } catch (cause) {
      return error(safeError(cause))
    }
  },
)

export const deleteSharedExpense = server.tool(
  {
    name: 'delete-shared-expense',
    securitySchemes: [{ type: 'oauth2', scopes: [sharedDeleteScope] }],
    title: 'Confirm shared expense deletion',
    description:
      'Delete exactly the shared expense sealed by prepare-delete-shared-expense after explicit user approval. Pass the unchanged confirmationToken. Obtain approval in chat or through the host confirmation form. Never print the token.',
    inputSchema: z.strictObject({ confirmationToken: z.string().min(20) }),
    outputSchema: deleteSharedExpenseOutputSchema,
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: false,
    },
  },
  async (input, ctx) => {
    try {
      const { sharedExpenses } = apiClient(ctx.auth.accessToken)
      if (
        !ctx.client.supportsViews() &&
        ctx.client.capabilities().elicitation?.form
      ) {
        const key = sharedConfirmationKey(input.confirmationToken)
        const schema = z.object({
          confirm: z.boolean().describe('Delete this shared expense'),
        })
        if (!ctx.inputResponses) {
          const { summary } = await sharedExpenses.review.mutate(input)
          return inputRequired({
            inputRequests: {
              [key]: inputRequired.elicit({
                message: `Delete this shared expense?\n${summary}`,
                requestedSchema: schema,
              }),
            },
          })
        }
        if (
          acceptedContent(ctx.inputResponses, key, schema)?.confirm !== true
        ) {
          return error(
            'Shared expense deletion cancelled. No shared expense was deleted.',
          )
        }
      }
      const result = await sharedExpenses.confirmDelete.mutate(input)
      return object(deleteSharedExpenseOutputSchema.parse(result))
    } catch (cause) {
      return error(safeError(cause))
    }
  },
)

server.prompt(
  {
    name: 'add-spliit-expense',
    description:
      'Guide the assistant through the lowest-friction safe workflow for creating a Spliit Cloud expense with an interactive confirmation preview.',
    schema: z.object({
      request: z
        .string()
        .describe(
          'The user’s natural-language expense request, including any known group, amount, currency, payer, or split',
        ),
    }),
  },
  async ({ request }) => ({
    messages: [
      {
        role: 'user',
        content: {
          type: 'text',
          text: [
            `Fulfil this Spliit Cloud expense request: ${request}`,
            'Resolve the group with get-expense-context. Results are already restricted to the OAuth-connected Spliit Cloud account.',
            'Resolve unique group and participant names case-insensitively from that one response. Ask one concise clarification only for multiple distinct matching IDs.',
            'Choose the closest valid category when the title clearly supports one; otherwise use General. Treat bare $ as the group currency for dollar-currency groups and USD otherwise.',
            'If the request contains a receipt image, extract only clearly readable total, currency, merchant/title, date, category, items, quantities, and assignments. Ask one focused question for unreadable or contradictory values. Do not pass or store the image.',
            'Then call prepare-expense in the same turn; do not stop at a prose draft. Omit unspecified payer, split, date, category, and currency only where Spliit Cloud should apply its defaults.',
            approvalInstructions,
          ].join('\n'),
        },
      },
    ],
  }),
)

export default server
