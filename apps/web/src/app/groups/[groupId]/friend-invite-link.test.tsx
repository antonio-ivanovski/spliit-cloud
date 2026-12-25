import { beforeEach, describe, expect, it, vi } from 'vitest'

import { render, screen, waitFor } from '@/test/test-utils'

import {
  FriendInviteLinkCard,
  FriendInvitePendingCallout,
} from './friend-invite-link'

const mocks = vi.hoisted(() => ({
  useCurrentGroup: vi.fn(),
  useCurrentGroupOrNull: vi.fn(),
  useOnlineStatus: vi.fn(() => true),
  regenerateMutate: vi.fn(),
  invalidateGroupGet: vi.fn(),
  invalidateGroupDetails: vi.fn(),
  invalidateInvitationsList: vi.fn(),
}))

vi.mock('@/app/groups/[groupId]/current-group-context', () => ({
  useCurrentGroup: mocks.useCurrentGroup,
  useCurrentGroupOrNull: mocks.useCurrentGroupOrNull,
}))

vi.mock('@/lib/use-online-status', () => ({
  useOnlineStatus: mocks.useOnlineStatus,
}))

vi.mock(import('@/lib/hooks'), async (importActual) => {
  const actual = await importActual()
  return { ...actual, useMediaQuery: () => true }
})

vi.mock('@/trpc/client', () => ({
  trpc: {
    useUtils: () => ({
      groups: {
        get: { invalidate: mocks.invalidateGroupGet },
        getDetails: { invalidate: mocks.invalidateGroupDetails },
      },
      invitations: {
        list: { invalidate: mocks.invalidateInvitationsList },
      },
    }),
    invitations: {
      regenerateLink: {
        useMutation: (opts?: { onSuccess?: (result: unknown) => unknown }) => ({
          mutateAsync: async (input: { invitationId: string }) => {
            const result = await mocks.regenerateMutate(input)
            await opts?.onSuccess?.(result)
            return result
          },
          isPending: false,
        }),
      },
    },
  },
}))

function makeInvitation(
  overrides: Partial<{
    id: string
    type: 'EMAIL' | 'LINK'
    status: 'PENDING' | 'ACCEPTED'
    expiresAt: Date | string | null
  }> = {},
) {
  return {
    id: 'inv-1',
    type: 'LINK',
    status: 'PENDING',
    expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
    temporaryName: 'Alex',
    ...overrides,
  }
}

function makeContext(
  overrides: Partial<{
    groupType: 'GROUP' | 'FRIEND'
    friendPairKey: string | null
    invitations: ReturnType<typeof makeInvitation>[]
    memberRole: 'ADMIN' | 'MEMBER' | null
    archived: boolean
  }> = {},
) {
  const group = {
    id: 'group-1',
    name: 'random-group-id',
    groupType: overrides.groupType ?? 'FRIEND',
    archived: overrides.archived ?? false,
    scheduledDeletionAt: null,
    friendPairKey: overrides.friendPairKey ?? null,
    invitations: overrides.invitations ?? [makeInvitation()],
  }
  const role =
    overrides.memberRole === undefined ? 'ADMIN' : overrides.memberRole
  return {
    isLoading: false,
    groupId: 'group-1',
    group,
    displayName: 'Alex',
    currentLedgerParticipantId: 'lp-1',
    currentMember: role ? { id: 'member-1', role, status: 'ACTIVE' } : null,
    currentInvitation: null,
    linkInviteState: null,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.useOnlineStatus.mockReturnValue(true)
  const context = makeContext()
  mocks.useCurrentGroup.mockReturnValue(context)
  mocks.useCurrentGroupOrNull.mockReturnValue(context)
  mocks.regenerateMutate.mockResolvedValue({
    inviteUrl: 'http://localhost:3000/groups/group-1?invite=freshtoken',
    invitation: {
      ...makeInvitation(),
      expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
    },
  })
})

describe('FriendInviteLinkCard', () => {
  it('shows the pending friend link and rotates it through the dialog', async () => {
    const { user } = render(<FriendInviteLinkCard />)

    expect(screen.getByText('Share this link')).toBeInTheDocument()
    expect(
      screen.getByText(
        'Generate a shareable link your friend can use to join.',
      ),
    ).toBeInTheDocument()
    expect(screen.getByText(/Expires/)).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Generate new link' }))
    expect(
      screen.getByRole('heading', { name: 'Generate new link' }),
    ).toBeInTheDocument()

    const generateButtons = screen.getAllByRole('button', {
      name: 'Generate new link',
    })
    await user.click(generateButtons[generateButtons.length - 1]!)

    await waitFor(() => {
      expect(mocks.regenerateMutate).toHaveBeenCalledWith({
        invitationId: 'inv-1',
      })
    })
    expect(
      screen.getByRole('heading', { name: 'New link ready' }),
    ).toBeInTheDocument()
    expect(
      screen.getByDisplayValue(
        'http://localhost:3000/groups/group-1?invite=freshtoken',
      ),
    ).toBeInTheDocument()
    expect(mocks.invalidateGroupGet).toHaveBeenCalledWith({
      groupId: 'group-1',
    })
    expect(mocks.invalidateGroupDetails).toHaveBeenCalledWith({
      groupId: 'group-1',
    })
  })

  it('marks an expired friend link as expired and still allows rotation', () => {
    mocks.useCurrentGroup.mockReturnValue(
      makeContext({
        invitations: [
          makeInvitation({ expiresAt: new Date(Date.now() - 60_000) }),
        ],
      }),
    )
    render(<FriendInviteLinkCard />)

    expect(screen.getByText('Expired')).toBeInTheDocument()
    expect(
      screen.getByRole('button', { name: 'Generate new link' }),
    ).toBeInTheDocument()
  })

  it('does not render for email invitations or after the friend pair is linked', () => {
    mocks.useCurrentGroup.mockReturnValue(
      makeContext({ invitations: [makeInvitation({ type: 'EMAIL' })] }),
    )
    const { container, rerender } = render(<FriendInviteLinkCard />)
    expect(container).toBeEmptyDOMElement()

    mocks.useCurrentGroup.mockReturnValue(makeContext({ friendPairKey: 'a:b' }))
    rerender(<FriendInviteLinkCard />)
    expect(container).toBeEmptyDOMElement()
  })

  it('hides when the viewer is not an active admin or is offline', () => {
    mocks.useCurrentGroup.mockReturnValue(makeContext({ memberRole: null }))
    const { container, rerender } = render(<FriendInviteLinkCard />)
    expect(container).toBeEmptyDOMElement()

    mocks.useCurrentGroup.mockReturnValue(makeContext())
    mocks.useOnlineStatus.mockReturnValue(false)
    rerender(<FriendInviteLinkCard />)
    expect(container).toBeEmptyDOMElement()
  })
})

describe('FriendInvitePendingCallout', () => {
  it('renders the pending callout for an awaiting friend ledger', () => {
    render(<FriendInvitePendingCallout />)

    expect(
      screen.getByTestId('friend-invite-pending-callout'),
    ).toBeInTheDocument()
    expect(
      screen.getByRole('button', { name: 'Generate new link' }),
    ).toBeInTheDocument()
  })

  it('does not render without group context or for non-friend groups', () => {
    mocks.useCurrentGroupOrNull.mockReturnValue(null)
    const { container, rerender } = render(<FriendInvitePendingCallout />)
    expect(container).toBeEmptyDOMElement()

    mocks.useCurrentGroupOrNull.mockReturnValue(
      makeContext({ groupType: 'GROUP' }),
    )
    rerender(<FriendInvitePendingCallout />)
    expect(container).toBeEmptyDOMElement()
  })
})
