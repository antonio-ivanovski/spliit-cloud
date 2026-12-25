import { beforeEach, describe, expect, it, vi } from 'vitest'

import { render, screen, waitFor, within } from '@/test/test-utils'

import { ManageParticipantsDialog } from './manage-participants-dialog'
import type {
  ManagerState,
  PrepareParticipantsResult,
  PreviewParticipant,
} from './manage-participants-types'

const mocks = vi.hoisted(() => ({
  getQuery: vi.fn(),
  prepare: vi.fn(),
  confirm: vi.fn(),
  toast: vi.fn(),
  online: vi.fn(() => true),
  account: vi.fn(() => ({ data: { id: 'me' } })),
  invalidateGet: vi.fn(),
  invalidateList: vi.fn(),
  invalidateListForFriend: vi.fn(),
  invalidateFriends: vi.fn(),
  invalidateGroups: vi.fn(),
  invalidateAccountGroups: vi.fn(),
  invalidateOverview: vi.fn(),
  invalidateAll: vi.fn(),
  notifyMutationSuccess: vi.fn(),
}))

vi.mock('@/trpc/client', () => ({
  trpc: {
    useUtils: () => ({
      sharedExpenses: {
        get: { invalidate: mocks.invalidateGet },
        list: { invalidate: mocks.invalidateList },
        listForFriend: { invalidate: mocks.invalidateListForFriend },
        friends: { invalidate: mocks.invalidateFriends },
      },
      groups: { invalidate: mocks.invalidateGroups },
      account: { groups: { invalidate: mocks.invalidateAccountGroups } },
      overview: { get: { invalidate: mocks.invalidateOverview } },
      invalidate: mocks.invalidateAll,
    }),
    sharedExpenses: {
      participants: {
        get: { useQuery: mocks.getQuery },
        prepare: {
          useMutation: () => ({
            mutateAsync: mocks.prepare,
            isPending: false,
          }),
        },
        confirm: {
          useMutation: () => ({
            mutateAsync: mocks.confirm,
            isPending: false,
          }),
        },
      },
    },
  },
}))

vi.mock('@/lib/offline/provider', () => ({
  useNotifyOfflineMutation: () => ({
    notifyMutationSuccess: mocks.notifyMutationSuccess,
  }),
}))

vi.mock('@/lib/use-online-status', () => ({
  useOnlineStatus: mocks.online,
}))

vi.mock('@/lib/use-current-account', () => ({
  useCurrentAccount: mocks.account,
}))

vi.mock('@/components/ui/use-toast', () => ({
  useToast: () => ({ toast: mocks.toast }),
}))

function managerState(overrides: Partial<ManagerState> = {}): ManagerState {
  return {
    sharedExpenseId: 'shared-1',
    isDraft: false,
    version: 2,
    currency: '$',
    currencyCode: 'USD',
    participants: [
      {
        id: 'lp-me',
        accountId: 'me',
        name: 'Alex',
        image: null,
        pending: false,
        friendGroupId: null,
        requiresPaidByReallocation: false,
        requiresPaidForReallocation: false,
        balance: { paidMinor: 0, owedMinor: 0, netMinor: 0 },
      },
      {
        id: 'lp-sam',
        accountId: 'sam',
        name: 'Sam',
        image: null,
        pending: false,
        friendGroupId: null,
        requiresPaidByReallocation: true,
        requiresPaidForReallocation: true,
        balance: { paidMinor: 3000, owedMinor: 1500, netMinor: 1500 },
      },
      {
        id: 'lp-jo',
        accountId: 'jo',
        name: 'Jo',
        image: null,
        pending: false,
        friendGroupId: null,
        requiresPaidByReallocation: false,
        requiresPaidForReallocation: false,
        balance: { paidMinor: 0, owedMinor: 1500, netMinor: -1500 },
      },
    ],
    availableFriends: [
      {
        friendGroupId: 'group-dana',
        accountId: 'dana',
        name: 'Dana',
        image: null,
        currency: '$',
        currencyCode: 'USD',
        pending: false,
        alreadyParticipant: false,
      },
      {
        friendGroupId: 'group-pat',
        accountId: null,
        name: 'Pending Pat',
        image: null,
        currency: '$',
        currencyCode: 'USD',
        pending: true,
        alreadyParticipant: false,
      },
      {
        friendGroupId: 'group-jo',
        accountId: 'jo',
        name: 'Jo',
        image: null,
        currency: '$',
        currencyCode: 'USD',
        pending: false,
        alreadyParticipant: true,
      },
    ],
    ...overrides,
  }
}

function previewParticipant(
  overrides: Partial<PreviewParticipant> & { id: string; name: string },
): PreviewParticipant {
  return {
    accountId: null,
    image: null,
    pending: false,
    friendGroupId: null,
    requiresPaidByReallocation: false,
    requiresPaidForReallocation: false,
    change: 'keep',
    before: null,
    after: null,
    ...overrides,
  }
}

function validPreview(): PrepareParticipantsResult {
  return {
    preview: {
      sharedExpenseId: 'shared-1',
      isDraft: false,
      expectedVersion: 2,
      currency: '$',
      currencyCode: 'USD',
      participants: [
        previewParticipant({
          id: 'lp-me',
          name: 'Alex',
          accountId: 'me',
          before: { paidMinor: 0, owedMinor: 0, netMinor: 0 },
          after: { paidMinor: 1500, owedMinor: 0, netMinor: 1500 },
        }),
        previewParticipant({
          id: 'lp-sam',
          name: 'Sam',
          accountId: 'sam',
          change: 'remove',
          requiresPaidByReallocation: true,
          requiresPaidForReallocation: true,
          before: { paidMinor: 3000, owedMinor: 1500, netMinor: 1500 },
          after: null,
        }),
        previewParticipant({
          id: 'lp-jo',
          name: 'Jo',
          accountId: 'jo',
          before: { paidMinor: 0, owedMinor: 1500, netMinor: -1500 },
          after: { paidMinor: 1500, owedMinor: 3000, netMinor: -1500 },
        }),
      ],
      removedParticipantIds: ['lp-sam'],
      added: [],
      allocations: {
        paidBy: [
          { participantId: 'lp-me', shares: 1500 },
          { participantId: 'lp-jo', shares: 1500 },
        ],
        paidFor: [{ participantId: 'lp-jo', shares: 1 }],
        items: [],
        itemizedRemainder: null,
      },
      obligations: {
        before: [{ from: 'lp-jo', to: 'lp-sam', amountMinor: 1500 }],
        after: [{ from: 'lp-jo', to: 'lp-me', amountMinor: 1500 }],
      },
      blockers: [],
      canSave: true,
      summary:
        'Update participants for "Dinner": remove Sam. Review the reallocated paid amounts and shares.',
    },
    confirmationToken: 'confirmation-token-1234567890',
  }
}

function blockedPreview(): PrepareParticipantsResult {
  const valid = validPreview()
  return {
    preview: {
      ...valid.preview,
      participants: valid.preview.participants.map((entry) =>
        entry.change === 'remove' ? entry : { ...entry, after: null },
      ),
      allocations: null,
      obligations: { before: valid.preview.obligations.before, after: null },
      blockers: [
        {
          code: 'paidByReallocationRequired',
          message: "Choose who takes over Sam's paid amount.",
          participantId: 'lp-sam',
          side: 'paidBy',
        },
        {
          code: 'paidForReallocationRequired',
          message: "Choose who receives Sam's assigned share.",
          participantId: 'lp-sam',
          side: 'paidFor',
        },
      ],
      canSave: false,
      summary: 'Update participants for "Dinner": remove Sam.',
    },
    confirmationToken: null,
  }
}

function setupQuery(state: ManagerState | undefined = managerState()) {
  mocks.getQuery.mockReturnValue({
    data: state,
    isLoading: false,
    error: null,
    refetch: vi.fn(),
  })
}

function renderDialog() {
  return render(
    <ManageParticipantsDialog
      sharedExpenseId="shared-1"
      open
      onOpenChange={vi.fn()}
    />,
  )
}

describe('ManageParticipantsDialog', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    mocks.online.mockReturnValue(true)
    mocks.account.mockReturnValue({ data: { id: 'me' } })
    mocks.invalidateGet.mockResolvedValue(undefined)
    mocks.invalidateList.mockResolvedValue(undefined)
    mocks.invalidateListForFriend.mockResolvedValue(undefined)
    mocks.invalidateFriends.mockResolvedValue(undefined)
    mocks.invalidateGroups.mockResolvedValue(undefined)
    mocks.invalidateAccountGroups.mockResolvedValue(undefined)
    mocks.invalidateOverview.mockResolvedValue(undefined)
    mocks.invalidateAll.mockResolvedValue(undefined)
    mocks.confirm.mockResolvedValue({
      sharedExpenseId: 'shared-1',
      expenseId: 'shared-1',
      version: 3,
    })
    setupQuery()
  })

  it('shows blockers from a stale draft preview and saves only after explicit reallocation and a valid preview', async () => {
    mocks.prepare
      .mockResolvedValueOnce(blockedPreview())
      .mockResolvedValueOnce(validPreview())
    const onOpenChange = vi.fn()
    const { user } = render(
      <ManageParticipantsDialog
        sharedExpenseId="shared-1"
        open
        onOpenChange={onOpenChange}
      />,
    )

    expect(screen.getByText('Paid $30.00 · Share $15.00')).toBeInTheDocument()
    expect(screen.getByText('Paid $0.00 · Share $15.00')).toBeInTheDocument()
    const saveButton = screen.getByRole('button', { name: 'Save changes' })
    expect(saveButton).toBeDisabled()

    await user.click(screen.getByRole('checkbox', { name: /Remove\s+Sam/ }))
    expect(screen.getByText("Redistribute Sam's amounts")).toBeInTheDocument()
    expect(screen.getByText('Paid $30.00')).toBeInTheDocument()
    expect(screen.getByText('Share $15.00')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Preview changes' }))
    expect(mocks.prepare).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        sharedExpenseId: 'shared-1',
        expectedVersion: 2,
        addFriendGroupIds: [],
        removeParticipantIds: ['lp-sam'],
        reallocation: {
          paidBy: [],
          paidFor: [],
          includeAddedInPaidFor: false,
        },
      }),
    )
    expect(
      await screen.findByText("Choose who takes over Sam's paid amount."),
    ).toBeInTheDocument()
    expect(
      screen.getByText("Choose who receives Sam's assigned share."),
    ).toBeInTheDocument()
    expect(saveButton).toBeDisabled()

    const paidByGroup = screen.getByRole('group', { name: 'Paid $30.00' })
    await user.click(
      within(paidByGroup).getByRole('checkbox', { name: /Alex/ }),
    )
    await user.click(within(paidByGroup).getByRole('checkbox', { name: /Jo/ }))
    const paidForGroup = screen.getByRole('group', { name: 'Share $15.00' })
    await user.click(within(paidForGroup).getByRole('checkbox', { name: /Jo/ }))

    await user.click(screen.getByRole('button', { name: 'Preview changes' }))
    expect(mocks.prepare).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        removeParticipantIds: ['lp-sam'],
        reallocation: {
          paidBy: [
            {
              fromParticipantId: 'lp-sam',
              to: [
                { kind: 'participant', id: 'lp-me' },
                { kind: 'participant', id: 'lp-jo' },
              ],
            },
          ],
          paidFor: [
            {
              fromParticipantId: 'lp-sam',
              to: [{ kind: 'participant', id: 'lp-jo' }],
            },
          ],
          includeAddedInPaidFor: false,
        },
      }),
    )
    expect(
      await screen.findByText('Shares are ready to save.'),
    ).toBeInTheDocument()
    expect(
      screen.getByText('After: Paid $15.00 · Share $0.00'),
    ).toBeInTheDocument()
    expect(
      screen.getByText('After: Paid $15.00 · Share $30.00'),
    ).toBeInTheDocument()
    expect(saveButton).toBeEnabled()

    await user.click(saveButton)
    await waitFor(() => {
      expect(mocks.confirm).toHaveBeenCalledWith({
        confirmationToken: 'confirmation-token-1234567890',
      })
    })
    await waitFor(() => {
      expect(mocks.invalidateGet).toHaveBeenCalledWith({
        sharedExpenseId: 'shared-1',
      })
      expect(mocks.invalidateList).toHaveBeenCalled()
      expect(mocks.invalidateListForFriend).toHaveBeenCalled()
      expect(mocks.invalidateFriends).toHaveBeenCalled()
      expect(mocks.invalidateGroups).toHaveBeenCalled()
      expect(mocks.invalidateAccountGroups).toHaveBeenCalled()
      expect(mocks.invalidateOverview).toHaveBeenCalled()
      expect(mocks.invalidateAll).toHaveBeenCalled()
      expect(mocks.notifyMutationSuccess).toHaveBeenCalled()
      expect(onOpenChange).toHaveBeenCalledWith(false)
      expect(mocks.toast).toHaveBeenCalledWith(
        expect.objectContaining({
          description: 'Participants updated.',
          variant: 'success',
        }),
      )
    })
  })

  it('adds friends and sends the explicit include-in-split choice with the preview request', async () => {
    mocks.prepare.mockResolvedValue(previewResponseWithAddedFriend())
    const { user } = renderDialog()

    await user.click(screen.getByRole('checkbox', { name: /Add Dana/ }))
    expect(screen.getByText('Adding')).toBeInTheDocument()
    const includeCheckbox = screen.getByRole('checkbox', {
      name: /Include new people in the split/i,
    })
    expect(includeCheckbox).toBeChecked()
    await user.click(includeCheckbox)
    expect(includeCheckbox).not.toBeChecked()

    await user.click(screen.getByRole('button', { name: 'Preview changes' }))
    expect(mocks.prepare).toHaveBeenCalledWith(
      expect.objectContaining({
        expectedVersion: 2,
        addFriendGroupIds: ['group-dana'],
        removeParticipantIds: [],
        reallocation: {
          paidBy: [],
          paidFor: [],
          includeAddedInPaidFor: false,
        },
      }),
    )
    expect(
      await screen.findByText('Shares are ready to save.'),
    ).toBeInTheDocument()
  })

  it('disables mutations and explains offline state', () => {
    mocks.online.mockReturnValue(false)
    setupQuery(undefined)
    mocks.getQuery.mockReturnValue({
      data: undefined,
      isLoading: false,
      error: null,
      refetch: vi.fn(),
    })
    renderDialog()

    expect(screen.getByText('Reconnect to make changes')).toBeInTheDocument()
    expect(
      screen.getByRole('button', { name: 'Preview changes' }),
    ).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeDisabled()
    expect(mocks.getQuery).toHaveBeenCalledWith(
      { sharedExpenseId: 'shared-1' },
      { enabled: false, retry: false },
    )
  })

  it('shows a conflict message when saving races with another edit', async () => {
    setupQuery()
    mocks.prepare.mockResolvedValue(validPreview())
    mocks.confirm.mockRejectedValueOnce({
      message: 'This expense changed while you were editing it',
      data: { code: 'CONFLICT' },
    })
    const { user } = renderDialog()

    await user.click(screen.getByRole('checkbox', { name: /Remove\s+Sam/ }))
    const paidByGroup = screen.getByRole('group', { name: 'Paid $30.00' })
    await user.click(
      within(paidByGroup).getByRole('checkbox', { name: /Alex/ }),
    )
    const paidForGroup = screen.getByRole('group', { name: 'Share $15.00' })
    await user.click(within(paidForGroup).getByRole('checkbox', { name: /Jo/ }))
    await user.click(screen.getByRole('button', { name: 'Preview changes' }))
    await screen.findByText('Shares are ready to save.')
    await user.click(screen.getByRole('button', { name: 'Save changes' }))

    expect(
      await screen.findByText(
        'This shared expense changed while you were editing it. Close and reopen to load the latest.',
      ),
    ).toBeInTheDocument()
    expect(mocks.invalidateGet).not.toHaveBeenCalled()
  })
})

function previewResponseWithAddedFriend(): PrepareParticipantsResult {
  return {
    preview: {
      ...validPreview().preview,
      participants: [
        ...validPreview().preview.participants,
        previewParticipant({
          id: 'lp-dana-new',
          name: 'Dana',
          accountId: 'dana',
          change: 'add',
          friendGroupId: 'group-dana',
          before: null,
          after: { paidMinor: 0, owedMinor: 500, netMinor: -500 },
        }),
      ],
      removedParticipantIds: [],
      added: [
        {
          friendGroupId: 'group-dana',
          participantId: 'lp-dana-new',
          name: 'Dana',
          pending: false,
        },
      ],
    },
    confirmationToken: 'confirmation-token-1234567890',
  }
}
