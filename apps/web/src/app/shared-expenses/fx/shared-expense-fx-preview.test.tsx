import { beforeEach, describe, expect, it, vi } from 'vitest'

import type * as HooksModule from '@/lib/hooks'
import { fireEvent, render, screen, waitFor, within } from '@/test/test-utils'

import { SharedExpenseFxPreview } from './shared-expense-fx-preview'
import type {
  SharedExpenseFxCurrency,
  SharedExpenseFxManualRate,
  SharedExpenseFxObligation,
  SharedExpenseFxParticipant,
  SharedExpenseFxPreviewData,
  SharedExpenseFxPreviewState,
  SharedExpenseFxSnapshot,
} from './types'

const mocks = vi.hoisted(() => ({
  previewFx: vi.fn(),
  friends: vi.fn(),
  online: vi.fn(() => true),
}))

vi.mock('@/trpc/client', () => ({
  trpc: {
    sharedExpenses: {
      previewFx: { useQuery: mocks.previewFx },
      friends: { useQuery: mocks.friends },
    },
  },
}))

vi.mock('@/lib/use-online-status', () => ({
  useOnlineStatus: mocks.online,
}))

vi.mock('@/lib/hooks', async (importOriginal) => {
  const actual = await importOriginal<typeof HooksModule>()
  return { ...actual, useMediaQuery: () => true }
})

const usd: SharedExpenseFxCurrency = { currency: '$', currencyCode: 'USD' }
const eur: SharedExpenseFxCurrency = { currency: '€', currencyCode: 'EUR' }
const gbp: SharedExpenseFxCurrency = { currency: '£', currencyCode: 'GBP' }

const participants: SharedExpenseFxParticipant[] = [
  { id: 'alex', name: 'Alex' },
  { id: 'sam', name: 'Sam' },
  { id: 'jo', name: 'Jo' },
]

const pendingParticipants: SharedExpenseFxParticipant[] = [
  ...participants,
  { id: 'mira', name: 'Mira', pending: true },
]

type PreviewQueryInput = {
  sharedExpenseId: string
  expenseDate: Date
  originalCurrencyCode: string
  obligations: SharedExpenseFxObligation[]
  manualRates?: SharedExpenseFxManualRate[]
}

type QueryCall = {
  input: PreviewQueryInput
  enabled: boolean
}

function idleResult() {
  return {
    data: undefined,
    isPending: true,
    isFetching: false,
    isError: false,
    error: null,
    refetch: vi.fn(),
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

function errorResult(error: { data: { code: string }; message: string }) {
  return {
    data: undefined,
    isPending: false,
    isFetching: false,
    isError: true,
    error,
    refetch: vi.fn(),
  }
}

function setupPreview(
  handler: (
    input: PreviewQueryInput,
  ) => ReturnType<typeof readyResult> | ReturnType<typeof errorResult>,
) {
  const calls: QueryCall[] = []
  mocks.previewFx.mockImplementation(
    (input: PreviewQueryInput, options?: { enabled?: boolean }) => {
      const enabled = options?.enabled === true
      calls.push({ input, enabled })
      if (!enabled) return idleResult()
      return handler(input)
    },
  )
  return {
    calls,
    enabledCalls: () => calls.filter((call) => call.enabled),
  }
}

function marketSnapshot(rate = 0.92): SharedExpenseFxSnapshot {
  return {
    from: usd,
    to: eur,
    rate,
    source: 'EXCHANGE',
    lookupDate: '2026-01-15',
    asOfDate: '2026-01-15',
    providerSources: [{ provider: 'frankfurter', base: 'USD', target: 'EUR' }],
  }
}

function manualSnapshot(rate: number): SharedExpenseFxSnapshot {
  return {
    from: usd,
    to: eur,
    rate,
    source: 'CUSTOM',
    lookupDate: '2026-01-15',
    asOfDate: '2026-01-15',
  }
}

function gbpSnapshot(rate = 0.8): SharedExpenseFxSnapshot {
  return {
    from: usd,
    to: gbp,
    rate,
    source: 'CUSTOM',
    lookupDate: '2026-01-14',
    asOfDate: '2026-01-14',
  }
}

function basePreview(amount = 3000): SharedExpenseFxPreviewData {
  const snapshot = marketSnapshot()
  return {
    lookupDate: '2026-01-15',
    originalCurrency: usd,
    legs: [
      {
        from: 'sam',
        to: 'alex',
        amount,
        convertedAmount: Math.round(amount * 0.92),
        destination: eur,
        snapshot,
      },
    ],
    snapshots: [snapshot],
  }
}

describe('SharedExpenseFxPreview', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.online.mockReturnValue(true)
    mocks.friends.mockReturnValue({ data: undefined })
  })

  it('debounces valid live obligations, shows converted amounts, and reports validity', async () => {
    const { enabledCalls } = setupPreview((input) =>
      readyResult(basePreview(input.obligations[0]?.amount ?? 3000)),
    )
    const states: SharedExpenseFxPreviewState[] = []
    const onChange = vi.fn((state: SharedExpenseFxPreviewState) => {
      states.push(state)
    })
    const baseProps = {
      sharedExpenseId: 'shared-1',
      expenseDate: new Date('2026-01-15T12:00:00.000Z'),
      originalCurrencyCode: 'USD',
      participants,
      currentParticipantId: 'alex',
      onChange,
    }
    const view = render(
      <SharedExpenseFxPreview
        {...baseProps}
        obligations={[{ from: 'sam', to: 'alex', amount: 3000 }]}
      />,
    )

    expect(await screen.findByText('€27.60')).toBeInTheDocument()
    expect(screen.getByText('Sam owes you $30.00')).toBeInTheDocument()
    expect(screen.getByText('1 USD = 0.92 EUR')).toBeInTheDocument()
    expect(screen.getByText('Market rate')).toBeInTheDocument()
    expect(
      screen.getByRole('link', { name: 'Frankfurter' }),
    ).toBeInTheDocument()
    expect(screen.getByText('Rate date 2026-01-15')).toBeInTheDocument()

    const initialCall = enabledCalls().find(
      (call) => call.input.obligations[0]?.amount === 3000,
    )
    expect(initialCall).toBeDefined()
    expect(initialCall!.input.sharedExpenseId).toBe('shared-1')
    expect(initialCall!.input.expenseDate).toBeInstanceOf(Date)
    expect(initialCall!.input.expenseDate.toISOString()).toBe(
      '2026-01-15T12:00:00.000Z',
    )
    expect(initialCall!.input.originalCurrencyCode).toBe('USD')
    expect(initialCall!.input.manualRates).toBeUndefined()
    await waitFor(() => {
      expect(states.at(-1)).toMatchObject({
        valid: true,
        status: 'ready',
        manualRates: [],
      })
    })

    view.rerender(
      <SharedExpenseFxPreview
        {...baseProps}
        obligations={[{ from: 'sam', to: 'alex', amount: 4000 }]}
      />,
    )

    // New obligations are not queried until the debounce interval settles.
    expect(
      enabledCalls().filter(
        (call) => call.input.obligations[0]?.amount === 4000,
      ),
    ).toHaveLength(0)
    await waitFor(() => {
      expect(states.at(-1)).toMatchObject({ valid: false, status: 'loading' })
    })

    await waitFor(
      () => {
        expect(
          enabledCalls().filter(
            (call) => call.input.obligations[0]?.amount === 4000,
          ),
        ).toHaveLength(1)
      },
      { timeout: 1500 },
    )
    expect(await screen.findByText('€36.80')).toBeInTheDocument()
    await waitFor(() => {
      expect(states.at(-1)).toMatchObject({ valid: true, status: 'ready' })
    })
  })

  it('applies the optional manual rate override, validates it, and resets to the current rate', async () => {
    const { enabledCalls } = setupPreview((input) => {
      const manualRate = input.manualRates?.[0]?.rate
      if (manualRate != null) {
        const snapshot = manualSnapshot(manualRate)
        return readyResult({
          lookupDate: '2026-01-15',
          originalCurrency: usd,
          legs: [
            {
              from: 'sam',
              to: 'alex',
              amount: 3000,
              convertedAmount: Math.round(3000 * manualRate),
              destination: eur,
              snapshot,
            },
          ],
          snapshots: [snapshot],
        })
      }
      return readyResult(basePreview())
    })
    const states: SharedExpenseFxPreviewState[] = []
    const onChange = vi.fn((state: SharedExpenseFxPreviewState) => {
      states.push(state)
    })
    render(
      <SharedExpenseFxPreview
        sharedExpenseId="shared-1"
        expenseDate={new Date('2026-01-15T12:00:00.000Z')}
        originalCurrencyCode="USD"
        obligations={[{ from: 'sam', to: 'alex', amount: 3000 }]}
        participants={participants}
        currentParticipantId="alex"
        onChange={onChange}
      />,
    )

    expect(await screen.findByText('€27.60')).toBeInTheDocument()
    const input = screen.getByLabelText('Manual rate for EUR')

    fireEvent.change(input, { target: { value: '0' } })
    expect(
      await screen.findByText('Enter a rate greater than zero.'),
    ).toBeInTheDocument()
    await waitFor(() => {
      expect(states.at(-1)).toMatchObject({
        valid: false,
        status: 'invalid',
        manualRates: [],
      })
    })
    expect(
      enabledCalls().filter((call) =>
        call.input.manualRates?.some((entry) => entry.rate === 0),
      ),
    ).toHaveLength(0)
    expect(
      screen.getByRole('button', { name: 'Reset EUR rate' }),
    ).toBeInTheDocument()

    fireEvent.change(input, { target: { value: '0.5' } })
    expect(await screen.findByText('€15.00')).toBeInTheDocument()
    expect(screen.getByText('Manual rate')).toBeInTheDocument()
    await waitFor(() => {
      expect(states.at(-1)).toMatchObject({
        valid: true,
        status: 'ready',
        manualRates: [{ destination: eur, rate: 0.5 }],
      })
    })
    expect(
      enabledCalls().some(
        (call) =>
          call.input.manualRates?.length === 1 &&
          call.input.manualRates[0]?.rate === 0.5 &&
          call.input.manualRates[0]?.destination.currencyCode === 'EUR',
      ),
    ).toBe(true)

    fireEvent.click(screen.getByRole('button', { name: 'Reset EUR rate' }))
    expect(await screen.findByText('€27.60')).toBeInTheDocument()
    await waitFor(() => {
      expect(states.at(-1)).toMatchObject({
        valid: true,
        status: 'ready',
        manualRates: [],
      })
    })
    expect(
      screen.queryByRole('button', { name: 'Reset EUR rate' }),
    ).not.toBeInTheDocument()
  })

  it('shows each destination source and date, including manual and market rates', async () => {
    setupPreview(() => {
      const eurSnapshot = marketSnapshot()
      const gbpManual = gbpSnapshot()
      return readyResult({
        lookupDate: '2026-01-15',
        originalCurrency: usd,
        legs: [
          {
            from: 'sam',
            to: 'alex',
            amount: 3000,
            convertedAmount: 2760,
            destination: eur,
            snapshot: eurSnapshot,
          },
          {
            from: 'jo',
            to: 'alex',
            amount: 1000,
            convertedAmount: 800,
            destination: gbp,
            snapshot: gbpManual,
          },
        ],
        snapshots: [eurSnapshot, gbpManual],
      })
    })
    render(
      <SharedExpenseFxPreview
        sharedExpenseId="shared-1"
        expenseDate={new Date('2026-01-15T12:00:00.000Z')}
        originalCurrencyCode="USD"
        obligations={[
          { from: 'sam', to: 'alex', amount: 3000 },
          { from: 'jo', to: 'alex', amount: 1000 },
        ]}
        participants={participants}
        currentParticipantId="alex"
      />,
    )

    expect(await screen.findByText('€27.60')).toBeInTheDocument()
    expect(screen.getByText('£8.00')).toBeInTheDocument()
    expect(screen.getByText('Market rate')).toBeInTheDocument()
    expect(screen.getByText('Manual rate')).toBeInTheDocument()
    expect(screen.getByText('Rate date 2026-01-15')).toBeInTheDocument()
    expect(screen.getByText('Rate date 2026-01-14')).toBeInTheDocument()
    expect(screen.getByText('1 USD = 0.8 GBP')).toBeInTheDocument()
  })

  it('allows manual override and reset when the rate provider is unavailable', async () => {
    setupPreview((input) => {
      const manualRate = input.manualRates?.[0]?.rate
      if (manualRate != null) {
        const snapshot = manualSnapshot(manualRate)
        return readyResult({
          lookupDate: '2026-01-15',
          originalCurrency: usd,
          legs: [
            {
              from: 'sam',
              to: 'alex',
              amount: 3000,
              convertedAmount: Math.round(3000 * manualRate),
              destination: eur,
              snapshot,
            },
          ],
          snapshots: [snapshot],
        })
      }
      return errorResult({
        data: { code: 'BAD_GATEWAY' },
        message: 'Currency rate provider unavailable',
      })
    })
    const states: SharedExpenseFxPreviewState[] = []
    const onChange = vi.fn((state: SharedExpenseFxPreviewState) => {
      states.push(state)
    })
    render(
      <SharedExpenseFxPreview
        sharedExpenseId="shared-1"
        expenseDate={new Date('2026-01-15T12:00:00.000Z')}
        originalCurrencyCode="USD"
        obligations={[{ from: 'sam', to: 'alex', amount: 3000 }]}
        participants={participants}
        currentParticipantId="alex"
        fallbackDestinations={[eur]}
        onChange={onChange}
      />,
    )

    expect(
      await screen.findByText("Couldn't load live rates"),
    ).toBeInTheDocument()
    expect(
      screen.getByText(/The exchange rate provider is unavailable/),
    ).toBeInTheDocument()
    expect(screen.getByText('Rate unavailable')).toBeInTheDocument()
    expect(
      screen.getByText('Enter a manual rate for EUR to continue.'),
    ).toBeInTheDocument()
    expect(
      screen.getByRole('button', { name: 'Try again' }),
    ).toBeInTheDocument()
    await waitFor(() => {
      expect(states.at(-1)).toMatchObject({
        valid: false,
        status: 'error',
        manualRates: [],
      })
    })

    const input = screen.getByLabelText('Manual rate for EUR')
    fireEvent.change(input, { target: { value: '0.5' } })
    expect(await screen.findByText('€15.00')).toBeInTheDocument()
    expect(screen.getByText('Manual rate')).toBeInTheDocument()
    await waitFor(() => {
      expect(states.at(-1)).toMatchObject({
        valid: true,
        status: 'ready',
        manualRates: [{ destination: eur, rate: 0.5 }],
      })
    })

    fireEvent.click(screen.getByRole('button', { name: 'Reset EUR rate' }))
    expect(
      await screen.findByText("Couldn't load live rates"),
    ).toBeInTheDocument()
    expect(screen.getByText('Rate unavailable')).toBeInTheDocument()
    expect(screen.getByLabelText('Manual rate for EUR')).toBeInTheDocument()
    await waitFor(() => {
      expect(states.at(-1)).toMatchObject({
        valid: false,
        status: 'error',
        manualRates: [],
      })
    })
  })

  it('lets a first preview enter manual rates via the destination picker when the provider is unavailable', async () => {
    const { enabledCalls } = setupPreview((input) => {
      const manualRate = input.manualRates?.[0]?.rate
      if (manualRate == null) {
        return errorResult({
          data: { code: 'BAD_GATEWAY' },
          message: 'Currency rate provider unavailable',
        })
      }
      const snapshot = manualSnapshot(manualRate)
      return readyResult({
        lookupDate: '2026-01-15',
        originalCurrency: usd,
        legs: [
          {
            from: 'sam',
            to: 'alex',
            amount: 3000,
            convertedAmount: Math.round(3000 * manualRate),
            destination: eur,
            snapshot,
          },
        ],
        snapshots: [snapshot],
      })
    })
    const states: SharedExpenseFxPreviewState[] = []
    const onChange = vi.fn((state: SharedExpenseFxPreviewState) => {
      states.push(state)
    })
    render(
      <SharedExpenseFxPreview
        sharedExpenseId="shared-1"
        expenseDate={new Date('2026-01-15T12:00:00.000Z')}
        originalCurrencyCode="USD"
        obligations={[{ from: 'sam', to: 'alex', amount: 3000 }]}
        participants={participants}
        currentParticipantId="alex"
        onChange={onChange}
      />,
    )

    expect(
      await screen.findByText("Couldn't load live rates"),
    ).toBeInTheDocument()
    expect(screen.getByText('Add destination currency')).toBeInTheDocument()
    fireEvent.click(
      screen.getByRole('combobox', { name: 'Add destination currency' }),
    )
    fireEvent.click(await screen.findByRole('option', { name: /Euro \(EUR\)/ }))

    const input = await screen.findByLabelText('Manual rate for EUR')
    fireEvent.change(input, { target: { value: '0.5' } })
    expect(await screen.findByText('€15.00')).toBeInTheDocument()
    expect(screen.getByText('Manual rate')).toBeInTheDocument()
    await waitFor(() => {
      expect(states.at(-1)).toMatchObject({
        valid: true,
        status: 'ready',
        manualRates: [{ destination: eur, rate: 0.5 }],
      })
    })
    expect(
      enabledCalls().some(
        (call) =>
          call.input.manualRates?.length === 1 &&
          call.input.manualRates[0]?.destination.currencyCode === 'EUR' &&
          call.input.manualRates[0]?.rate === 0.5,
      ),
    ).toBe(true)
  })

  it('defaults fallback destinations from relevant friend ledgers and filters unused stale rates', async () => {
    mocks.friends.mockReturnValue({
      data: {
        friends: [
          {
            friendGroupId: 'fg-sam',
            accountId: 'acct-sam',
            name: 'Sam',
            image: null,
            currency: '€',
            currencyCode: 'EUR',
            pending: false,
          },
          {
            friendGroupId: 'fg-jo',
            accountId: null,
            name: 'Jo',
            image: null,
            currency: '£',
            currencyCode: 'GBP',
            pending: true,
          },
        ],
      },
    })
    const { enabledCalls } = setupPreview((input) => {
      const eurRate = input.manualRates?.find(
        (entry) => entry.destination.currencyCode === 'EUR',
      )?.rate
      if (eurRate == null) {
        return errorResult({
          data: { code: 'BAD_GATEWAY' },
          message: 'Currency rate provider unavailable',
        })
      }
      // Simulate a recovered provider where only EUR is actually used; the GBP
      // manual rate is stale and must not survive in the parent output.
      const snapshot = manualSnapshot(eurRate)
      return readyResult({
        lookupDate: '2026-01-15',
        originalCurrency: usd,
        legs: [
          {
            from: 'sam',
            to: 'alex',
            amount: 3000,
            convertedAmount: Math.round(3000 * eurRate),
            destination: eur,
            snapshot,
          },
        ],
        snapshots: [snapshot],
      })
    })
    const friendParticipants: SharedExpenseFxParticipant[] = [
      { id: 'alex', name: 'Alex', accountId: 'acct-me' },
      { id: 'sam', name: 'Sam', accountId: 'acct-sam' },
      {
        id: 'jo',
        name: 'Jo',
        accountId: null,
        pending: true,
        pendingFriendGroupId: 'fg-jo',
      },
    ]
    const states: SharedExpenseFxPreviewState[] = []
    const onChange = vi.fn((state: SharedExpenseFxPreviewState) => {
      states.push(state)
    })
    render(
      <SharedExpenseFxPreview
        sharedExpenseId="shared-1"
        expenseDate={new Date('2026-01-15T12:00:00.000Z')}
        originalCurrencyCode="USD"
        obligations={[
          { from: 'sam', to: 'alex', amount: 3000 },
          { from: 'jo', to: 'alex', amount: 1000 },
        ]}
        participants={friendParticipants}
        currentParticipantId="alex"
        onChange={onChange}
      />,
    )

    expect(
      await screen.findByText("Couldn't load live rates"),
    ).toBeInTheDocument()
    expect(
      mocks.friends.mock.calls.some(
        ([, options]) =>
          (options as { enabled?: boolean } | undefined)?.enabled === true,
      ),
    ).toBe(true)
    const eurInput = await screen.findByLabelText('Manual rate for EUR')
    const gbpInput = await screen.findByLabelText('Manual rate for GBP')
    fireEvent.change(eurInput, { target: { value: '0.5' } })
    fireEvent.change(gbpInput, { target: { value: '0.25' } })

    expect(await screen.findByText('€15.00')).toBeInTheDocument()
    await waitFor(
      () => {
        expect(states.at(-1)).toMatchObject({
          valid: true,
          status: 'ready',
          manualRates: [{ destination: eur, rate: 0.5 }],
        })
      },
      { timeout: 2000 },
    )
    await waitFor(
      () => {
        expect(
          enabledCalls().some(
            (call) =>
              call.input.manualRates?.length === 1 &&
              call.input.manualRates[0]?.destination.currencyCode === 'EUR',
          ),
        ).toBe(true)
      },
      { timeout: 2000 },
    )
    expect(
      screen.queryByLabelText('Manual rate for GBP'),
    ).not.toBeInTheDocument()
    expect(
      states
        .at(-1)
        ?.manualRates.some((entry) => entry.destination.currencyCode === 'GBP'),
    ).toBe(false)
  })

  it('filters removed-participant obligations before querying the preview', async () => {
    const { enabledCalls } = setupPreview(() => readyResult(basePreview()))
    const removedParticipants: SharedExpenseFxParticipant[] = [
      ...participants,
      { id: 'removed', name: 'Removed', removed: true },
    ]
    render(
      <SharedExpenseFxPreview
        sharedExpenseId="shared-1"
        expenseDate={new Date('2026-01-15T12:00:00.000Z')}
        originalCurrencyCode="USD"
        obligations={[
          { from: 'sam', to: 'alex', amount: 3000 },
          { from: 'removed', to: 'alex', amount: 1000 },
        ]}
        participants={removedParticipants}
        currentParticipantId="alex"
      />,
    )

    expect(await screen.findByText('€27.60')).toBeInTheDocument()
    expect(enabledCalls().at(-1)?.input.obligations).toEqual([
      { from: 'sam', to: 'alex', amount: 3000 },
    ])
    expect(screen.queryByText(/Removed owes you/)).not.toBeInTheDocument()
  })

  it('renders nothing when the settled preview is identity-only', async () => {
    setupPreview(() =>
      readyResult({
        lookupDate: '2026-01-15',
        originalCurrency: usd,
        legs: [
          {
            from: 'sam',
            to: 'alex',
            amount: 3000,
            convertedAmount: 3000,
            destination: usd,
            snapshot: null,
          },
        ],
        snapshots: [],
      }),
    )
    const states: SharedExpenseFxPreviewState[] = []
    const onChange = vi.fn((state: SharedExpenseFxPreviewState) => {
      states.push(state)
    })
    render(
      <SharedExpenseFxPreview
        sharedExpenseId="shared-1"
        expenseDate={new Date('2026-01-15T12:00:00.000Z')}
        originalCurrencyCode="USD"
        obligations={[{ from: 'sam', to: 'alex', amount: 3000 }]}
        participants={participants}
        currentParticipantId="alex"
        onChange={onChange}
      />,
    )

    await waitFor(() => {
      expect(states.at(-1)).toMatchObject({
        valid: true,
        status: 'ready',
        manualRates: [],
      })
    })
    expect(
      screen.queryByTestId('shared-expense-fx-preview'),
    ).not.toBeInTheDocument()
  })

  it('blocks live preview queries while offline and marks the preview invalid', async () => {
    mocks.online.mockReturnValue(false)
    const { enabledCalls } = setupPreview(() => readyResult(basePreview()))
    const states: SharedExpenseFxPreviewState[] = []
    const onChange = vi.fn((state: SharedExpenseFxPreviewState) => {
      states.push(state)
    })
    render(
      <SharedExpenseFxPreview
        sharedExpenseId="shared-1"
        expenseDate={new Date('2026-01-15T12:00:00.000Z')}
        originalCurrencyCode="USD"
        obligations={[{ from: 'sam', to: 'alex', amount: 3000 }]}
        participants={participants}
        currentParticipantId="alex"
        onChange={onChange}
      />,
    )

    expect(
      screen.getByText(
        'Reconnect to preview converted debts. Rates will be checked before you can save.',
      ),
    ).toBeInTheDocument()
    expect(enabledCalls()).toHaveLength(0)
    expect(
      screen.queryByLabelText('Manual rate for EUR'),
    ).not.toBeInTheDocument()
    expect(screen.queryByText('€27.60')).not.toBeInTheDocument()
    await waitFor(() => {
      expect(states.at(-1)).toMatchObject({
        valid: false,
        status: 'offline',
        manualRates: [],
      })
    })
  })

  it('does not query invalid obligations and reports empty obligations as valid', async () => {
    const { enabledCalls } = setupPreview(() => readyResult(basePreview()))
    const states: SharedExpenseFxPreviewState[] = []
    const onChange = vi.fn((state: SharedExpenseFxPreviewState) => {
      states.push(state)
    })
    const { container } = render(
      <SharedExpenseFxPreview
        sharedExpenseId="shared-1"
        expenseDate={new Date('2026-01-15T12:00:00.000Z')}
        originalCurrencyCode="USD"
        obligations={[{ from: 'sam', to: 'sam', amount: 3000 }]}
        participants={participants}
        onChange={onChange}
      />,
    )

    expect(
      screen.getByText('Complete a valid split to preview converted debts.'),
    ).toBeInTheDocument()
    expect(enabledCalls()).toHaveLength(0)
    await waitFor(() => {
      expect(states.at(-1)).toMatchObject({ valid: false, status: 'invalid' })
    })

    container.remove()
    const emptyStates: SharedExpenseFxPreviewState[] = []
    const { container: emptyContainer } = render(
      <SharedExpenseFxPreview
        sharedExpenseId="shared-1"
        expenseDate={new Date('2026-01-15T12:00:00.000Z')}
        originalCurrencyCode="USD"
        obligations={[]}
        participants={participants}
        onChange={(state) => emptyStates.push(state)}
      />,
    )
    expect(emptyContainer).toBeEmptyDOMElement()
    await waitFor(() => {
      expect(emptyStates.at(-1)).toMatchObject({
        valid: true,
        status: 'empty',
        manualRates: [],
      })
    })
  })

  it('compares old and new conversions explicitly and flags pending legs materialized after acceptance', async () => {
    const oldSnapshot: SharedExpenseFxSnapshot = {
      ...marketSnapshot(0.9),
      lookupDate: '2026-01-14',
      asOfDate: '2026-01-14',
    }
    const newSnapshot = marketSnapshot(0.92)
    const oldPreview: SharedExpenseFxPreviewData = {
      lookupDate: '2026-01-14',
      originalCurrency: usd,
      legs: [
        {
          from: 'sam',
          to: 'alex',
          amount: 3000,
          convertedAmount: 2700,
          destination: eur,
          snapshot: oldSnapshot,
        },
      ],
      snapshots: [oldSnapshot],
    }
    const newPreview: SharedExpenseFxPreviewData = {
      lookupDate: '2026-01-15',
      originalCurrency: usd,
      legs: [
        {
          from: 'sam',
          to: 'alex',
          amount: 4000,
          convertedAmount: 3680,
          destination: eur,
          snapshot: newSnapshot,
        },
        {
          from: 'mira',
          to: 'alex',
          amount: 1000,
          convertedAmount: 1000,
          destination: null,
          snapshot: null,
        },
      ],
      snapshots: [newSnapshot],
    }
    const { enabledCalls } = setupPreview((input) => {
      if (input.expenseDate.toISOString().startsWith('2026-01-14')) {
        return readyResult(oldPreview)
      }
      return readyResult(newPreview)
    })
    render(
      <SharedExpenseFxPreview
        sharedExpenseId="shared-1"
        expenseDate={new Date('2026-01-15T12:00:00.000Z')}
        originalCurrencyCode="USD"
        obligations={[
          { from: 'sam', to: 'alex', amount: 4000 },
          { from: 'mira', to: 'alex', amount: 1000 },
        ]}
        participants={pendingParticipants}
        currentParticipantId="alex"
        editBaseline={{
          expenseDate: new Date('2026-01-14T12:00:00.000Z'),
          originalCurrencyCode: 'USD',
          obligations: [{ from: 'sam', to: 'alex', amount: 3000 }],
        }}
      />,
    )

    expect(
      await screen.findByText('Changes from saved version'),
    ).toBeInTheDocument()
    const impact = screen.getByTestId('shared-expense-fx-impact')
    expect(
      await within(impact).findByText('$30.00 → $40.00'),
    ).toBeInTheDocument()
    expect(within(impact).getByText('€27.00 → €36.80')).toBeInTheDocument()
    expect(
      within(impact).getAllByText('Changed').length,
    ).toBeGreaterThanOrEqual(2)
    expect(within(impact).getByText('Added')).toBeInTheDocument()
    expect(within(impact).getByText('Pending acceptance')).toBeInTheDocument()
    expect(
      within(impact).getByText('Only materialized after Mira accepts.'),
    ).toBeInTheDocument()
    expect(
      within(impact).getByText(
        'Saved: 1 USD = 0.9 EUR · Market rate · Rate date 2026-01-14',
      ),
    ).toBeInTheDocument()
    expect(
      within(impact).getByText(
        'New: 1 USD = 0.92 EUR · Market rate · Rate date 2026-01-15',
      ),
    ).toBeInTheDocument()

    expect(await screen.findByText('€36.80')).toBeInTheDocument()
    expect(screen.getByText('No pair ledger yet')).toBeInTheDocument()
    expect(
      screen.getAllByText('Only materialized after Mira accepts.').length,
    ).toBeGreaterThan(0)

    const oldCall = enabledCalls().find((call) =>
      call.input.expenseDate.toISOString().startsWith('2026-01-14'),
    )
    expect(oldCall).toBeDefined()
    expect(oldCall!.input.obligations).toEqual([
      { from: 'sam', to: 'alex', amount: 3000 },
    ])
    expect(oldCall!.input.manualRates).toBeUndefined()
    const newCall = enabledCalls().find((call) =>
      call.input.expenseDate.toISOString().startsWith('2026-01-15'),
    )
    expect(newCall).toBeDefined()
    expect(newCall!.input.obligations).toEqual([
      { from: 'sam', to: 'alex', amount: 4000 },
      { from: 'mira', to: 'alex', amount: 1000 },
    ])
  })
})
