import type * as TanStackReactRouter from '@tanstack/react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { render, screen } from '@/test/test-utils'

const mocks = vi.hoisted(() => ({
  useCurrentGroup: vi.fn(),
}))

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const original = await importOriginal<typeof TanStackReactRouter>()
  return {
    ...original,
    getRouteApi: () => ({
      useSearch: () => ({ actShowAll: undefined }),
    }),
    useNavigate: () => vi.fn(),
  }
})

vi.mock('@/app/groups/[groupId]/current-group-context', () => ({
  useCurrentGroup: mocks.useCurrentGroup,
}))

vi.mock('@/app/groups/[groupId]/use-group-access-search', () => ({
  useGroupAccessSearch: () => ({
    linkInviteToken: undefined,
    viewKey: undefined,
  }),
}))

vi.mock('react-intersection-observer', () => ({
  useInView: () => ({ ref: vi.fn(), inView: false }),
}))

vi.mock('@/components/account-preferences-sync', () => ({
  useSyncedAccountPreferences: () => null,
}))

vi.mock('@/lib/use-current-account', () => ({
  useCurrentAccount: () => ({ data: null }),
}))

vi.mock('@/lib/hooks', () => ({
  useActiveUser: () => null,
}))

vi.mock('@/lib/offline/read-hooks', () => ({
  useOfflineActivities: () => ({
    data: undefined,
    meta: { availability: 'missing' },
    hasMore: false,
    isLoading: false,
    fetchNextPage: vi.fn(),
  }),
}))

vi.mock('@/lib/use-online-status', () => ({
  useOfflineWithoutData: () => false,
  useServerUnreachableWithoutData: () => false,
}))

vi.mock('@/lib/expense-edit-scroll', () => ({
  useRestoreExpenseEditScroll: () => undefined,
}))

vi.mock('@/trpc/client', () => ({
  trpc: {
    groups: {
      activities: {
        list: {
          useInfiniteQuery: () => ({
            data: { pages: [{ activities: [], hasMore: false }] },
            isLoading: false,
            fetchNextPage: vi.fn(),
            refetch: vi.fn(),
          }),
        },
      },
    },
  },
}))

import { ActivityList } from '@/app/groups/[groupId]/activity/activity-list'

function setGroupType(groupType: 'GROUP' | 'FRIEND') {
  mocks.useCurrentGroup.mockReturnValue({
    isLoading: false,
    groupId: 'group-1',
    group: {
      id: 'group-1',
      groupType,
      currency: '$',
      currencyCode: 'USD',
    },
    displayName: 'Test',
    currentLedgerParticipantId: null,
    currentMember: null,
    currentInvitation: null,
    linkInviteState: null,
  })
}

describe('ActivityList empty state copy', () => {
  beforeEach(() => {
    setGroupType('GROUP')
  })

  it('uses regular group copy for GROUP ledgers', () => {
    render(<ActivityList />)

    expect(
      screen.getByText('There is not yet any activity in your group.'),
    ).toBeInTheDocument()
  })

  it('uses friend-ledger copy for FRIEND ledgers', () => {
    setGroupType('FRIEND')
    render(<ActivityList />)

    expect(
      screen.getByText('There is not yet any activity in this friend ledger.'),
    ).toBeInTheDocument()
    expect(
      screen.queryByText('There is not yet any activity in your group.'),
    ).not.toBeInTheDocument()
  })
})
