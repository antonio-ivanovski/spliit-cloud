import { beforeEach, describe, expect, it, vi } from 'vitest'

import { render, screen, waitFor } from '@/test/test-utils'

import { DuplicateSharedExpense } from './duplicate-shared-expense'
import { readSharedExpenseDuplicateDraft } from './shared-expense-duplicate'
import type { SharedExpenseDetails } from './shared-expense-group'

const mocks = vi.hoisted(() => ({
  startDraft: vi.fn(),
  deleteDraft: vi.fn(),
  getFetch: vi.fn(),
  navigate: vi.fn(),
  toast: vi.fn(),
  online: vi.fn(() => true),
  account: vi.fn(() => ({ data: { id: 'acct-me' } })),
}))

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => mocks.navigate,
}))

vi.mock('@/trpc/client', () => ({
  trpc: {
    sharedExpenses: {
      startDraft: { useMutation: () => ({ mutateAsync: mocks.startDraft }) },
      deleteDraft: { useMutation: () => ({ mutateAsync: mocks.deleteDraft }) },
    },
    useUtils: () => ({
      sharedExpenses: { get: { fetch: mocks.getFetch } },
    }),
  },
}))

vi.mock('@/lib/use-current-account', () => ({
  useCurrentAccount: mocks.account,
}))
vi.mock('@/lib/use-online-status', () => ({
  useOnlineStatus: mocks.online,
}))
vi.mock('@/components/ui/use-toast', () => ({
  useToast: () => ({ toast: mocks.toast }),
}))

function sourceSharedExpense(
  participants: SharedExpenseDetails['participants'],
): SharedExpenseDetails {
  return {
    id: 'shared-source',
    ledgerId: 'ledger-source',
    expenseId: 'shared-source',
    currency: '$',
    currencyCode: 'USD',
    createdByAccountId: 'acct-me',
    isDraft: false,
    canEdit: true,
    canDelete: true,
    fxSnapshots: [],
    participants,
    expense: {
      id: 'shared-source',
      version: 2,
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
      title: 'Dinner',
      amount: 3000,
      expenseDate: new Date('2026-01-02T12:00:00.000Z'),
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
      permissions: {
        canEdit: true,
        canDelete: true,
        canManageRecurrence: false,
      },
      notes: 'Keep note',
      documents: [
        {
          id: 'doc-1',
          url: 'https://example.com/receipt.jpg',
          fileName: 'receipt.jpg',
          contentType: 'image/jpeg',
          width: 100,
          height: 100,
        },
      ],
      paidByList: [{ ledgerParticipantId: 'lp-me', shares: 3000 }],
      paidFor: participants
        .filter((participant) => !participant.removed)
        .map((participant) => ({
          ledgerParticipantId: participant.id,
          shares: 1,
        })),
      items: [],
      itemizedRemainder: null,
      recurringSeriesId: null,
      recurringSeries: null,
      recurrence: null,
      previousExpenseId: null,
      nextExpenseId: null,
    } as unknown as NonNullable<SharedExpenseDetails['expense']>,
    activities: [],
  }
}

const accountBackedParticipants: SharedExpenseDetails['participants'] = [
  {
    id: 'lp-me',
    accountId: 'acct-me',
    name: 'Alex',
    image: null,
    removed: false,
    pending: false,
  },
  {
    id: 'lp-peer',
    accountId: 'acct-peer',
    name: 'Sam',
    image: null,
    removed: false,
    pending: false,
  },
]

beforeEach(() => {
  vi.clearAllMocks()
  window.sessionStorage.clear()
  mocks.online.mockReturnValue(true)
  mocks.account.mockReturnValue({ data: { id: 'acct-me' } })
  mocks.navigate.mockResolvedValue(undefined)
  mocks.deleteDraft.mockResolvedValue({})
  mocks.getFetch.mockReset()
})

describe('DuplicateSharedExpense', () => {
  it('starts a fresh draft, maps participant ids and opens the cloned draft form', async () => {
    mocks.startDraft.mockResolvedValue({
      id: 'draft-new',
      ledgerId: 'ledger-new',
      currency: '$',
      currencyCode: 'USD',
      participants: [
        {
          id: 'new-me',
          accountId: 'acct-me',
          name: 'Alex',
          image: null,
          pending: false,
        },
        {
          id: 'new-peer',
          accountId: 'acct-peer',
          name: 'Sam',
          image: null,
          pending: false,
        },
      ],
    })
    const { user } = render(
      <DuplicateSharedExpense
        sharedExpense={sourceSharedExpense(accountBackedParticipants)}
      />,
    )

    await user.click(screen.getByRole('button', { name: 'Duplicate' }))

    await waitFor(() =>
      expect(mocks.startDraft).toHaveBeenCalledWith({
        requestId: expect.any(String),
        friendAccountIds: ['acct-peer'],
        currencyCode: 'USD',
      }),
    )
    expect(mocks.getFetch).not.toHaveBeenCalled()
    const clone = readSharedExpenseDuplicateDraft('acct-me', 'draft-new')
    expect(clone).toMatchObject({
      id: 'draft-new',
      title: 'Dinner',
      documents: [],
      notes: 'Keep note',
      paidByList: [{ ledgerParticipantId: 'new-me', shares: 3000 }],
      paidFor: [
        { ledgerParticipantId: 'new-me', shares: 1 },
        { ledgerParticipantId: 'new-peer', shares: 1 },
      ],
    })
    expect(mocks.navigate).toHaveBeenCalledWith({
      to: '/shared-expenses/$sharedExpenseId/edit',
      params: { sharedExpenseId: 'draft-new' },
      search: { returnTo: '/shared-expenses/new' },
    })
  })

  it('includes non-accepted pending friends using pendingFriendGroupId', async () => {
    mocks.startDraft.mockResolvedValue({
      id: 'draft-pending',
      ledgerId: 'ledger-new',
      currency: '$',
      currencyCode: 'USD',
      participants: [
        {
          id: 'new-me',
          accountId: 'acct-me',
          name: 'Alex',
          image: null,
          pending: false,
          pendingFriendGroupId: null,
        },
        {
          id: 'new-pat',
          accountId: null,
          name: 'Pat',
          image: null,
          pending: true,
          pendingFriendGroupId: 'fg-pat',
        },
      ],
    })
    const participants: SharedExpenseDetails['participants'] = [
      {
        ...accountBackedParticipants[0]!,
        pendingFriendGroupId: null,
      },
      {
        id: 'lp-pat',
        accountId: null,
        name: 'Pat',
        image: null,
        removed: false,
        pending: true,
        pendingFriendGroupId: 'fg-pat',
      },
    ]
    const { user } = render(
      <DuplicateSharedExpense
        sharedExpense={sourceSharedExpense(participants)}
      />,
    )

    await user.click(screen.getByRole('button', { name: 'Duplicate' }))

    await waitFor(() =>
      expect(mocks.startDraft).toHaveBeenCalledWith({
        requestId: expect.any(String),
        friendGroupIds: ['fg-pat'],
        currencyCode: 'USD',
      }),
    )
    expect(mocks.getFetch).not.toHaveBeenCalled()
    expect(
      readSharedExpenseDuplicateDraft('acct-me', 'draft-pending')?.paidFor,
    ).toEqual([
      { ledgerParticipantId: 'new-me', shares: 1 },
      { ledgerParticipantId: 'new-pat', shares: 1 },
    ])
  })

  it('fetches fresh draft details when startDraft omits pendingFriendGroupId', async () => {
    mocks.startDraft.mockResolvedValue({
      id: 'draft-pending',
      ledgerId: 'ledger-new',
      currency: '$',
      currencyCode: 'USD',
      participants: [
        {
          id: 'new-me',
          accountId: 'acct-me',
          name: 'Alex',
          image: null,
          pending: false,
        },
        {
          id: 'new-pat',
          accountId: null,
          name: 'Pat',
          image: null,
          pending: true,
        },
      ],
    })
    mocks.getFetch.mockResolvedValue({
      sharedExpense: {
        id: 'draft-pending',
        participants: [
          {
            id: 'new-me',
            accountId: 'acct-me',
            name: 'Alex',
            image: null,
            removed: false,
            pending: false,
            pendingFriendGroupId: null,
          },
          {
            id: 'new-pat',
            accountId: null,
            name: 'Pat',
            image: null,
            removed: false,
            pending: true,
            pendingFriendGroupId: 'fg-pat',
          },
        ],
      },
    })
    const participants: SharedExpenseDetails['participants'] = [
      { ...accountBackedParticipants[0]!, pendingFriendGroupId: null },
      {
        id: 'lp-pat',
        accountId: null,
        name: 'Pat',
        image: null,
        removed: false,
        pending: true,
        pendingFriendGroupId: 'fg-pat',
      },
    ]
    const { user } = render(
      <DuplicateSharedExpense
        sharedExpense={sourceSharedExpense(participants)}
      />,
    )

    await user.click(screen.getByRole('button', { name: 'Duplicate' }))

    await waitFor(() =>
      expect(mocks.getFetch).toHaveBeenCalledWith({
        sharedExpenseId: 'draft-pending',
      }),
    )
    expect(
      readSharedExpenseDuplicateDraft('acct-me', 'draft-pending')?.paidFor,
    ).toEqual([
      { ledgerParticipantId: 'new-me', shares: 1 },
      { ledgerParticipantId: 'new-pat', shares: 1 },
    ])
  })

  it('maps same-named pending friends to their matching pending friend group', async () => {
    mocks.startDraft.mockResolvedValue({
      id: 'draft-same-names',
      ledgerId: 'ledger-new',
      currency: '$',
      currencyCode: 'USD',
      participants: [
        {
          id: 'new-me',
          accountId: 'acct-me',
          name: 'Alex',
          image: null,
          pending: false,
          pendingFriendGroupId: null,
        },
        {
          id: 'new-sam-2',
          accountId: null,
          name: 'Sam',
          image: null,
          pending: true,
          pendingFriendGroupId: 'fg-2',
        },
        {
          id: 'new-sam-1',
          accountId: null,
          name: 'Sam',
          image: null,
          pending: true,
          pendingFriendGroupId: 'fg-1',
        },
      ],
    })
    const participants: SharedExpenseDetails['participants'] = [
      { ...accountBackedParticipants[0]!, pendingFriendGroupId: null },
      {
        id: 'lp-sam-1',
        accountId: null,
        name: 'Sam',
        image: null,
        removed: false,
        pending: true,
        pendingFriendGroupId: 'fg-1',
      },
      {
        id: 'lp-sam-2',
        accountId: null,
        name: 'Sam',
        image: null,
        removed: false,
        pending: true,
        pendingFriendGroupId: 'fg-2',
      },
    ]
    const { user } = render(
      <DuplicateSharedExpense
        sharedExpense={sourceSharedExpense(participants)}
      />,
    )

    await user.click(screen.getByRole('button', { name: 'Duplicate' }))

    await waitFor(() =>
      expect(mocks.startDraft).toHaveBeenCalledWith({
        requestId: expect.any(String),
        friendGroupIds: ['fg-1', 'fg-2'],
        currencyCode: 'USD',
      }),
    )
    const clone = readSharedExpenseDuplicateDraft('acct-me', 'draft-same-names')
    expect(clone?.paidFor).toEqual([
      { ledgerParticipantId: 'new-me', shares: 1 },
      { ledgerParticipantId: 'new-sam-1', shares: 1 },
      { ledgerParticipantId: 'new-sam-2', shares: 1 },
    ])
  })

  it('fails closed when a pending friend has no pendingFriendGroupId', async () => {
    const participants: SharedExpenseDetails['participants'] = [
      { ...accountBackedParticipants[0]!, pendingFriendGroupId: null },
      {
        id: 'lp-pat',
        accountId: null,
        name: 'Pat',
        image: null,
        removed: false,
        pending: true,
        pendingFriendGroupId: null,
      },
    ]
    const { user } = render(
      <DuplicateSharedExpense
        sharedExpense={sourceSharedExpense(participants)}
      />,
    )

    await user.click(screen.getByRole('button', { name: 'Duplicate' }))

    await waitFor(() =>
      expect(mocks.toast).toHaveBeenCalledWith({
        description: "Couldn't duplicate this shared expense.",
        variant: 'destructive',
      }),
    )
    expect(mocks.startDraft).not.toHaveBeenCalled()
  })

  it('reports a duplicate failure without navigating', async () => {
    mocks.startDraft.mockRejectedValue(new Error('Server failed'))
    const { user } = render(
      <DuplicateSharedExpense
        sharedExpense={sourceSharedExpense(accountBackedParticipants)}
      />,
    )

    await user.click(screen.getByRole('button', { name: 'Duplicate' }))

    await waitFor(() =>
      expect(mocks.toast).toHaveBeenCalledWith({
        description: "Couldn't duplicate this shared expense.",
        variant: 'destructive',
      }),
    )
    expect(mocks.navigate).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Duplicate' })).toBeEnabled()
  })
})
