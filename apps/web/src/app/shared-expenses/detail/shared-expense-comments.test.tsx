import { beforeEach, describe, expect, it, vi } from 'vitest'

import type * as OfflineReadHooks from '@/lib/offline/read-hooks'
import { render, screen } from '@/test/test-utils'

const mocks = vi.hoisted(() => ({
  listQuery: vi.fn(),
  createComment: vi.fn(),
  deleteComment: vi.fn(),
  invalidateComments: vi.fn(),
  invalidateGet: vi.fn(),
  online: vi.fn(() => true),
  useOfflineSharedExpenseComments: vi.fn(),
}))

vi.mock('@/lib/use-online-status', () => ({
  useOnlineStatus: mocks.online,
}))

vi.mock('@/lib/offline/read-hooks', async (importOriginal) => {
  const actual = await importOriginal<typeof OfflineReadHooks>()
  return {
    ...actual,
    useOfflineSharedExpenseComments: mocks.useOfflineSharedExpenseComments,
  }
})

vi.mock('@/components/account-preferences-sync', () => ({
  useSyncedAccountPreferences: () => ({ timeZone: 'UTC' }),
}))

vi.mock('@/trpc/client', () => ({
  trpc: {
    useUtils: () => ({
      sharedExpenses: {
        get: { invalidate: mocks.invalidateGet },
        comments: {
          list: { invalidate: mocks.invalidateComments },
        },
      },
    }),
    sharedExpenses: {
      comments: {
        list: { useQuery: mocks.listQuery },
        create: {
          useMutation: () => ({
            mutateAsync: mocks.createComment,
            isPending: false,
            isError: false,
            error: null,
            reset: vi.fn(),
          }),
        },
        delete: {
          useMutation: () => ({
            mutateAsync: mocks.deleteComment,
            isPending: false,
            isError: false,
            error: null,
            reset: vi.fn(),
          }),
        },
      },
    },
  },
}))

import { SharedExpenseComments } from '../shared-expense-comments'

describe('SharedExpenseComments offline read-only', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.online.mockReturnValue(true)
    mocks.listQuery.mockReturnValue({
      data: undefined,
      isLoading: false,
      error: null,
      refetch: vi.fn(),
    })
    mocks.useOfflineSharedExpenseComments.mockReturnValue({
      data: undefined,
      meta: {
        source: 'download',
        capturedAt: null,
        availability: 'loading',
        refreshing: false,
        incompleteGroupCount: 0,
      },
    })
  })

  it('renders downloaded comments without write controls while offline', () => {
    mocks.online.mockReturnValue(false)
    mocks.useOfflineSharedExpenseComments.mockReturnValue({
      data: {
        comments: [
          {
            id: 'shared-comment-1',
            body: 'Offline shared note',
            createdAt: new Date('2026-07-27T09:00:00.000Z'),
            author: { accountId: 'account-1', name: 'Alex', image: null },
            canDelete: true,
          },
        ],
      },
      meta: {
        source: 'download',
        capturedAt: new Date('2026-07-27T00:00:00.000Z'),
        availability: 'ready',
        refreshing: false,
        incompleteGroupCount: 0,
      },
    })

    render(<SharedExpenseComments sharedExpenseId="shared-1" />)

    expect(screen.getByText('Offline shared note')).toBeInTheDocument()
    expect(screen.getByText('Reconnect to make changes')).toBeInTheDocument()
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: 'Delete comment' }),
    ).not.toBeInTheDocument()
  })

  it('shows the reconnect message when offline without downloaded comments', () => {
    mocks.online.mockReturnValue(false)
    render(<SharedExpenseComments sharedExpenseId="shared-1" />)

    expect(screen.getByText('Reconnect to make changes')).toBeInTheDocument()
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
  })

  const cachedComments = [
    {
      id: 'shared-comment-1',
      body: 'Cached shared note',
      createdAt: new Date('2026-07-27T09:00:00.000Z'),
      author: { accountId: 'account-1', name: 'Alex', image: null },
      canDelete: true,
    },
  ]

  it.each([
    ['NOT_FOUND code', { data: { code: 'NOT_FOUND' } }],
    ['FORBIDDEN code', { data: { code: 'FORBIDDEN' } }],
    ['403 status', { status: 403 }],
    ['404 status', { status: 404 }],
    ['nested http status', { cause: { data: { httpStatus: 403 } } }],
  ])(
    'never renders cached or downloaded comments after a %s denial',
    (_label, error) => {
      mocks.listQuery.mockReturnValue({
        data: { comments: cachedComments },
        isLoading: false,
        error,
        refetch: vi.fn(),
      })
      mocks.useOfflineSharedExpenseComments.mockReturnValue({
        data: { comments: cachedComments },
        meta: {
          source: 'download',
          capturedAt: new Date('2026-07-27T00:00:00.000Z'),
          availability: 'ready',
          refreshing: false,
          incompleteGroupCount: 0,
        },
      })

      render(<SharedExpenseComments sharedExpenseId="shared-1" />)

      expect(screen.getByRole('alert')).toBeInTheDocument()
      expect(screen.queryByText('Cached shared note')).not.toBeInTheDocument()
      expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
      expect(
        screen.queryByRole('button', { name: 'Delete comment' }),
      ).not.toBeInTheDocument()
    },
  )

  it('never renders downloaded comments after an access denial while offline', () => {
    mocks.online.mockReturnValue(false)
    mocks.listQuery.mockReturnValue({
      data: { comments: cachedComments },
      isLoading: false,
      error: { data: { code: 'FORBIDDEN' } },
      refetch: vi.fn(),
    })
    mocks.useOfflineSharedExpenseComments.mockReturnValue({
      data: { comments: cachedComments },
      meta: {
        source: 'download',
        capturedAt: new Date('2026-07-27T00:00:00.000Z'),
        availability: 'ready',
        refreshing: false,
        incompleteGroupCount: 0,
      },
    })

    render(<SharedExpenseComments sharedExpenseId="shared-1" />)

    expect(screen.getByRole('alert')).toBeInTheDocument()
    expect(screen.queryByText('Cached shared note')).not.toBeInTheDocument()
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
  })
})
