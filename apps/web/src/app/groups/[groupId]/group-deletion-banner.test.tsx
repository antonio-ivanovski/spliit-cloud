import { beforeEach, describe, expect, it, vi } from 'vitest'

import { render, screen } from '@/test/test-utils'

const mocks = vi.hoisted(() => ({
  useCurrentGroup: vi.fn(),
  online: { value: true },
  cancelMutate: vi.fn(),
  toast: vi.fn(),
  invalidateAccountGroupLists: vi.fn(async () => undefined),
  invalidateGroupGet: vi.fn(async () => undefined),
  invalidateGroupDetails: vi.fn(async () => undefined),
  mutationOptions: undefined as
    | {
        onSuccess?: (
          data: { cancelled: true },
          variables: { groupId: string },
        ) => unknown
      }
    | undefined,
}))

vi.mock('@/app/groups/[groupId]/current-group-context', () => ({
  useCurrentGroup: mocks.useCurrentGroup,
}))

vi.mock('@/lib/use-online-status', () => ({
  useOnlineStatus: () => mocks.online.value,
}))

vi.mock('@/components/ui/use-toast', () => ({
  useToast: () => ({ toast: mocks.toast }),
}))

vi.mock('@/lib/invalidate-account-groups', () => ({
  invalidateAccountGroupLists: mocks.invalidateAccountGroupLists,
}))

vi.mock('@/trpc/client', () => ({
  trpc: {
    useUtils: () => ({
      groups: {
        get: { invalidate: mocks.invalidateGroupGet },
        getDetails: { invalidate: mocks.invalidateGroupDetails },
      },
    }),
    groups: {
      cancelDeletion: {
        useMutation: (options: typeof mocks.mutationOptions) => {
          mocks.mutationOptions = options
          return { mutate: mocks.cancelMutate, isPending: false }
        },
      },
    },
  },
}))

import { GroupDeletionBanner } from './group-deletion-banner'

function setGroup(
  role: 'ADMIN' | 'MEMBER' = 'ADMIN',
  scheduledDeletionAt = new Date('2099-12-31T12:00:00.000Z'),
  groupType: 'GROUP' | 'FRIEND' = 'GROUP',
  archived = false,
) {
  mocks.useCurrentGroup.mockReturnValue({
    isLoading: false,
    groupId: 'group-1',
    group: {
      id: 'group-1',
      groupType,
      archived,
      scheduledDeletionAt,
      deletionRequestedById: 'acct-admin',
      members: [
        {
          id: 'member-1',
          accountId: 'acct-admin',
          role: 'ADMIN',
          account: { id: 'acct-admin', name: 'Alice', image: null },
        },
      ],
    },
    displayName: 'Trip',
    currentLedgerParticipantId: 'lp-1',
    currentMember: { id: 'member-1', role, status: 'ACTIVE' },
    currentInvitation: null,
    linkInviteState: null,
  })
}

describe('GroupDeletionBanner', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.online.value = true
    setGroup('ADMIN')
  })

  it('shows the scheduled date and requester, and lets an admin cancel', async () => {
    const { user } = render(<GroupDeletionBanner />)

    expect(
      screen.getByText('This group is scheduled for deletion'),
    ).toBeVisible()
    const description = screen.getByText(/scheduled this group for deletion/i)
    expect(description).toHaveTextContent(
      'Alice scheduled this group for deletion',
    )

    await user.click(screen.getByRole('button', { name: 'Cancel deletion' }))
    expect(mocks.cancelMutate).toHaveBeenCalledWith({ groupId: 'group-1' })

    await mocks.mutationOptions?.onSuccess?.(
      { cancelled: true },
      { groupId: 'group-1' },
    )
    expect(mocks.toast).toHaveBeenCalledWith({
      description: 'Scheduled deletion canceled.',
    })
    expect(mocks.invalidateAccountGroupLists).toHaveBeenCalled()
    expect(mocks.invalidateGroupGet).toHaveBeenCalledWith({
      groupId: 'group-1',
    })
    expect(mocks.invalidateGroupDetails).toHaveBeenCalledWith({
      groupId: 'group-1',
    })
  })

  it('uses friend-ledger copy for a scheduled friend ledger deletion', () => {
    setGroup('ADMIN', new Date('2099-12-31T12:00:00.000Z'), 'FRIEND')
    render(<GroupDeletionBanner />)

    expect(
      screen.getByText('This friend ledger is scheduled for deletion'),
    ).toBeVisible()
    const description = screen.getByText(
      /scheduled this friend ledger for deletion/i,
    )
    expect(description).toHaveTextContent(
      'Alice scheduled this friend ledger for deletion',
    )
    expect(
      screen.getByRole('button', { name: 'Cancel deletion' }),
    ).toBeVisible()
  })

  it('uses archive copy, neutral styling, and archival cancellation for pending archival', async () => {
    setGroup('ADMIN', new Date('2099-12-31T12:00:00.000Z'), 'FRIEND', true)
    const { user } = render(<GroupDeletionBanner />)

    const banner = screen.getByTestId('group-deletion-banner')
    expect(banner).toBeVisible()
    expect(banner).not.toHaveClass('text-destructive')
    expect(screen.getByText('Archive friend ledger')).toBeVisible()
    expect(
      screen.getByText(
        'This friend ledger has settled shared-expense history. It becomes read-only for seven days and is then archived instead of permanently deleted, preserving its history and settlements. Either of you can cancel during that time.',
      ),
    ).toBeVisible()
    const time = banner.querySelector('time')
    expect(time).toHaveTextContent(/2099/)
    expect(time).toHaveAttribute('dateTime', '2099-12-31T12:00:00.000Z')
    expect(
      screen.queryByText(/scheduled for deletion/i),
    ).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(mocks.cancelMutate).toHaveBeenCalledWith({ groupId: 'group-1' })

    await mocks.mutationOptions?.onSuccess?.(
      { cancelled: true },
      { groupId: 'group-1' },
    )
    expect(mocks.toast).toHaveBeenCalledWith({
      description:
        'Archiving was cancelled. Your friend ledger is active again.',
    })
  })

  it('does not show cancel to a non-admin member', () => {
    setGroup('MEMBER')
    render(<GroupDeletionBanner />)

    expect(
      screen.getByText('This group is scheduled for deletion'),
    ).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Cancel deletion' })).toBeNull()
  })

  it('disables cancellation offline and explains the connection requirement', () => {
    mocks.online.value = false
    render(<GroupDeletionBanner />)

    expect(
      screen.getByRole('button', { name: 'Cancel deletion' }),
    ).toBeDisabled()
    expect(screen.getByText('Reconnect to make changes')).toBeVisible()
  })

  it('does not offer cancellation after the deadline has passed', () => {
    setGroup('ADMIN', new Date('2020-01-01T00:00:00.000Z'))
    render(<GroupDeletionBanner />)

    expect(
      screen.getByText('This group is scheduled for deletion'),
    ).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Cancel deletion' })).toBeNull()
  })
})
