import { beforeEach, describe, expect, it, vi } from 'vitest'

import type {
  GroupShape,
  LoadedExpense,
} from '@/app/groups/[groupId]/expenses/expense-form/default-values'
import { ExpenseForm } from '@/app/groups/[groupId]/expenses/expense-form/index'
import type * as AccountPreferencesSyncModule from '@/components/account-preferences-sync'
import type { RuntimeFeatureFlags } from '@/lib/featureFlags'
import type * as HooksModule from '@/lib/hooks'
import { fireEvent, render, screen, waitFor, within } from '@/test/test-utils'

import type {
  SharedExpenseFxCurrency,
  SharedExpenseFxManualRate,
  SharedExpenseFxObligation,
  SharedExpenseFxPreviewData,
} from './types'

type PreviewInput = {
  sharedExpenseId: string
  expenseDate: Date
  originalCurrencyCode: string
  obligations: SharedExpenseFxObligation[]
  manualRates?: SharedExpenseFxManualRate[]
}

const mocks = vi.hoisted(() => {
  const idle = () => ({
    data: undefined,
    error: null,
    isLoading: false,
    isSuccess: false,
    isError: false,
    refetch: vi.fn(),
  })
  const splitPresets = {
    data: {
      presets: [],
      canManage: false,
      canManagePersonal: false,
      effectiveDefaults: { paidByPresetId: null, paidForPresetId: null },
      personalDefaults: {
        paidBy: { mode: 'NONE' },
        paidFor: { mode: 'NONE' },
      },
    },
    error: null,
    isLoading: false,
    isSuccess: true,
    isError: false,
    refetch: vi.fn(),
  }
  return {
    previewFx: vi.fn(),
    friends: vi.fn(() => ({ data: undefined })),
    idle,
    splitPresets,
  }
})

vi.mock('@trpc/react-query', () => ({
  createTRPCReact: () => {},
}))

vi.mock('@/components/account-preferences-sync', async (importOriginal) => ({
  ...(await importOriginal<typeof AccountPreferencesSyncModule>()),
  useSyncedAccountPreferences: () => ({
    defaultCurrencyCode: 'USD',
    timeZone: 'UTC',
    locale: 'en-US',
    theme: 'system',
  }),
  useStartupTimeZoneCheck: () => ({ checked: true, promptActive: false }),
}))

vi.mock('@/trpc/client', () => ({
  trpc: {
    currency: {
      getRate: { useQuery: mocks.idle },
    },
    groups: {
      splitPresets: {
        list: { useQuery: () => mocks.splitPresets },
        create: {
          useMutation: () => ({ mutateAsync: vi.fn(), isPending: false }),
        },
        update: {
          useMutation: () => ({ mutateAsync: vi.fn(), isPending: false }),
        },
      },
      expenses: {
        commonCurrencies: { useQuery: mocks.idle },
        categoryMemory: {
          useQuery: () => ({
            data: { expenses: [] },
            error: null,
            isLoading: false,
            isSuccess: true,
            isError: false,
            refetch: vi.fn(),
          }),
        },
        suggestCategory: {
          useMutation: () => ({
            mutateAsync: vi.fn().mockResolvedValue({
              categoryId: null,
              candidates: [],
            }),
            reset: vi.fn(),
            isPending: false,
          }),
        },
      },
    },
    sharedExpenses: {
      previewFx: { useQuery: mocks.previewFx },
      friends: { useQuery: mocks.friends },
    },
    useUtils: () => ({
      groups: {
        splitPresets: {
          list: { invalidate: vi.fn() },
        },
      },
    }),
  },
}))

vi.mock('@tanstack/react-router', () => ({
  Link: ({
    to,
    children,
    ...props
  }: {
    to: string
    children: React.ReactNode
    [key: string]: unknown
  }) => (
    <a href={to} {...props}>
      {children}
    </a>
  ),
}))

vi.mock('@/app/groups/[groupId]/use-group-access-search', () => ({
  useGroupAccessSearch: () => ({}),
}))

vi.mock('@/app/groups/[groupId]/current-group-context', () => ({
  useCurrentGroup: vi.fn(),
  useCurrentGroupOrNull: vi.fn().mockReturnValue(null),
}))

vi.mock('@/lib/hooks', async (importOriginal) => {
  const actual = await importOriginal<typeof HooksModule>()
  return { ...actual, useMediaQuery: () => true }
})

const usd: SharedExpenseFxCurrency = { currency: '$', currencyCode: 'USD' }
const eur: SharedExpenseFxCurrency = { currency: '€', currencyCode: 'EUR' }

const sharedGroup = {
  id: 'shared-1',
  name: '',
  information: null,
  archived: false,
  scheduledDeletionAt: null,
  deletionRequestedById: null,
  createdAt: new Date(0),
  groupType: 'GROUP',
  emoji: null,
  color: null,
  ledgerId: 'ledger-1',
  friendPairKey: null,
  ledger: {
    id: 'ledger-1',
    currency: '$',
    currencyCode: 'USD',
    createdAt: new Date(0),
  },
  members: [],
  invitations: [],
  currency: '$',
  currencyCode: 'USD',
  defaultEntryCurrencyCode: 'USD',
  defaultSettlementView: 'SIMPLIFIED',
  participants: [
    {
      id: 'alex',
      name: 'Alex',
      account: { id: 'acct-alex', name: 'Alex', image: null },
      pending: false,
      pendingFriendGroupId: null,
      unlinked: false,
      removed: false,
      canAssign: true,
    },
    {
      id: 'sam',
      name: 'Sam',
      account: { id: 'acct-sam', name: 'Sam', image: null },
      pending: false,
      pendingFriendGroupId: null,
      unlinked: false,
      removed: false,
      canAssign: true,
    },
  ],
} as unknown as GroupShape

const sharedExpense = {
  id: 'shared-1',
  version: 1,
  title: 'Dinner',
  amount: 5000,
  expenseDate: new Date('2026-01-15T12:00:00.000Z'),
  expenseTimeZone: 'UTC',
  categoryId: 'general',
  category: { id: 'general', grouping: 'Uncategorized', name: 'General' },
  splitMode: 'EVENLY',
  paidBySplitMode: 'BY_AMOUNT',
  originalAmount: null,
  originalCurrency: null,
  conversionRate: null,
  conversionSource: null,
  originType: null,
  recurrenceSequence: null,
  items: [],
  permissions: {
    canEdit: true,
    canDelete: true,
    canManageRecurrence: false,
  },
  createdAt: new Date('2026-01-15T12:00:00.000Z'),
  notes: '',
  documents: [],
  paidByList: [{ ledgerParticipantId: 'alex', shares: 5000 }],
  paidFor: [
    { ledgerParticipantId: 'alex', shares: 2500 },
    { ledgerParticipantId: 'sam', shares: 2500 },
  ],
  itemizedRemainder: null,
  recurringSeriesId: null,
  recurringSeries: null,
  recurrence: null,
  previousExpenseId: null,
  nextExpenseId: null,
  createdByAccountId: 'acct-alex',
} as unknown as LoadedExpense

const runtimeFeatureFlags: RuntimeFeatureFlags = {
  enableExpenseDocuments: false,
  enableReceiptExtract: false,
  enableVoiceExpense: false,
  enableCategoryExtract: false,
  enableBulkCategorize: false,
  enableDictionarySuggest: false,
  enableHistorySuggest: false,
  categoryEngine: 'llm',
  categoryLocalThresholds: {
    minScore: 0.7,
    settlementMinScore: 0.95,
  },
  aiMinConfidence: 0.5,
}

function eurPreview(
  amount: number,
  rate: number,
  source: 'EXCHANGE' | 'CUSTOM',
): SharedExpenseFxPreviewData {
  const snapshot = {
    from: usd,
    to: eur,
    rate,
    source,
    lookupDate: '2026-01-15',
    asOfDate: '2026-01-15',
    ...(source === 'EXCHANGE'
      ? {
          providerSources: [
            { provider: 'frankfurter' as const, base: 'USD', target: 'EUR' },
          ],
        }
      : {}),
  }
  return {
    lookupDate: '2026-01-15',
    originalCurrency: usd,
    legs: [
      {
        from: 'sam',
        to: 'alex',
        amount,
        convertedAmount: Math.round(amount * rate),
        destination: eur,
        snapshot,
      },
    ],
    snapshots: [snapshot],
  }
}

function readyResult(data: SharedExpenseFxPreviewData) {
  return {
    data,
    isPending: false,
    isFetching: false,
    isError: false,
    error: null,
    refetch: vi.fn(),
  }
}

function enabledPreviewCalls(): PreviewInput[] {
  return mocks.previewFx.mock.calls
    .filter(
      ([, options]) =>
        (options as { enabled?: boolean } | undefined)?.enabled === true,
    )
    .map(([input]) => input as PreviewInput)
}

function submitButton(): HTMLButtonElement {
  const button = Array.from(document.querySelectorAll('button')).find(
    (candidate) =>
      candidate.getAttribute('type') === 'submit' &&
      /^(create|save)$/i.test(candidate.textContent?.trim() ?? ''),
  )
  if (!button) throw new Error('Submit button not found')
  return button
}

describe('SharedExpenseFxPreview form integration', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.friends.mockReturnValue({ data: undefined })
    mocks.previewFx.mockImplementation(
      (input: PreviewInput, options?: { enabled?: boolean }) => {
        if (!options?.enabled) {
          return {
            data: undefined,
            isPending: true,
            isFetching: false,
            isError: false,
            error: null,
            refetch: vi.fn(),
          }
        }
        const manual = input.manualRates?.[0]
        const rate = manual?.rate ?? 0.9
        return readyResult(
          eurPreview(
            input.obligations[0]?.amount ?? 0,
            rate,
            manual ? 'CUSTOM' : 'EXCHANGE',
          ),
        )
      },
    )
  })

  it('renders the live converted preview, debounces manual rates, blocks stale submits, and submits manualRates', async () => {
    const onSubmit = vi.fn(
      async (_value: unknown, _options?: unknown) => 'saved' as const,
    )
    render(
      <ExpenseForm
        group={sharedGroup}
        expense={sharedExpense}
        isCopy
        sharedExpenseMode
        sharedExpenseExpenseId="shared-1"
        sharedExpenseAccountId="acct-alex"
        currentLedgerParticipantId="alex"
        runtimeFeatureFlags={runtimeFeatureFlags}
        onSubmit={onSubmit}
      />,
    )

    expect(await screen.findByText('€22.50')).toBeInTheDocument()
    expect(screen.getAllByText('Sam owes you $25.00')).toHaveLength(1)
    expect(screen.queryByTestId('shared-expense-debts')).not.toBeInTheDocument()
    await waitFor(() => expect(submitButton().disabled).toBe(false))

    const initialCall = enabledPreviewCalls().at(-1)
    expect(initialCall?.sharedExpenseId).toBe('shared-1')
    expect(initialCall?.originalCurrencyCode).toBe('USD')
    expect(initialCall?.expenseDate).toBeInstanceOf(Date)
    expect(initialCall?.obligations).toEqual([
      { from: 'sam', to: 'alex', amount: 2500 },
    ])

    const manualInput = screen.getByLabelText('Manual rate for EUR')
    fireEvent.change(manualInput, { target: { value: '0.5' } })
    await waitFor(() => expect(submitButton().disabled).toBe(true))
    expect(await screen.findByText('€12.50')).toBeInTheDocument()
    await waitFor(() => expect(submitButton().disabled).toBe(false))
    expect(
      enabledPreviewCalls().some(
        (call) =>
          call.manualRates?.length === 1 &&
          call.manualRates[0]?.destination.currencyCode === 'EUR' &&
          call.manualRates[0]?.rate === 0.5,
      ),
    ).toBe(true)

    fireEvent.click(submitButton())
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    expect(onSubmit.mock.calls[0]?.[0]).toMatchObject({
      amount: 5000,
      title: 'Dinner',
    })
    expect(onSubmit.mock.calls[0]?.[1]).toEqual({
      manualRates: [{ destination: eur, rate: 0.5 }],
    })
  })

  it('compares the saved baseline conversion while editing shared form values', async () => {
    mocks.previewFx.mockImplementation(
      (input: PreviewInput, options?: { enabled?: boolean }) => {
        if (!options?.enabled) {
          return {
            data: undefined,
            isPending: true,
            isFetching: false,
            isError: false,
            error: null,
            refetch: vi.fn(),
          }
        }
        const amount = input.obligations[0]?.amount ?? 0
        if (amount === 2500) {
          return readyResult(eurPreview(amount, 0.9, 'EXCHANGE'))
        }
        return readyResult(eurPreview(amount, 0.92, 'EXCHANGE'))
      },
    )
    const onSubmit = vi.fn(
      async (_value: unknown, _options?: unknown) => 'saved' as const,
    )
    render(
      <ExpenseForm
        group={sharedGroup}
        expense={sharedExpense}
        sharedExpenseMode
        sharedExpenseExpenseId="shared-1"
        sharedExpenseAccountId="acct-alex"
        currentLedgerParticipantId="alex"
        runtimeFeatureFlags={runtimeFeatureFlags}
        onSubmit={onSubmit}
      />,
    )

    expect(await screen.findByText('€22.50')).toBeInTheDocument()
    const amountInput = screen.getByRole('textbox', { name: /^amount$/i })
    fireEvent.change(amountInput, { target: { value: '80' } })

    expect(await screen.findByText('€36.80')).toBeInTheDocument()
    const impact = await screen.findByTestId('shared-expense-fx-impact')
    expect(
      await within(impact).findByText('$25.00 → $40.00'),
    ).toBeInTheDocument()
    expect(within(impact).getByText('€22.50 → €36.80')).toBeInTheDocument()
    expect(
      within(impact).getByText(
        'Saved: 1 USD = 0.9 EUR · Market rate · Rate date 2026-01-15',
      ),
    ).toBeInTheDocument()
    expect(
      within(impact).getByText(
        'New: 1 USD = 0.92 EUR · Market rate · Rate date 2026-01-15',
      ),
    ).toBeInTheDocument()

    const calls = enabledPreviewCalls()
    expect(calls.some((call) => call.obligations[0]?.amount === 2500)).toBe(
      true,
    )
    expect(calls.some((call) => call.obligations[0]?.amount === 4000)).toBe(
      true,
    )
  })

  it('leaves group-mode submissions unchanged and never queries shared FX', async () => {
    const onSubmit = vi.fn(
      async (_value: unknown, _options?: unknown) => 'saved' as const,
    )
    render(
      <ExpenseForm
        group={sharedGroup}
        expense={sharedExpense}
        isCopy
        runtimeFeatureFlags={runtimeFeatureFlags}
        onSubmit={onSubmit}
      />,
    )

    expect(await screen.findByText('Create')).toBeInTheDocument()
    fireEvent.click(submitButton())
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    expect(onSubmit.mock.calls[0]).toHaveLength(1)
    expect(mocks.previewFx).not.toHaveBeenCalled()
    expect(
      screen.queryByTestId('shared-expense-fx-preview'),
    ).not.toBeInTheDocument()
  })
})
