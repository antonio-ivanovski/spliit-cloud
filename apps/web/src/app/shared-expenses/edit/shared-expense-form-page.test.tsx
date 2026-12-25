import type * as TanstackQuery from '@tanstack/react-query'
import { act, fireEvent } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import {
  OfflineWriteError,
  resetOfflineWriteBlockedToastForTests,
} from '@/lib/offline/write-guard'
import { render, screen, waitFor } from '@/test/test-utils'

import {
  clearSharedExpenseDuplicateDraft,
  readSharedExpenseDuplicateDraft,
  writeSharedExpenseDuplicateDraft,
} from '../shared-expense-duplicate'

type BlockerState =
  | {
      status: 'idle'
      current: undefined
      next: undefined
      action: undefined
      proceed: undefined
      reset: undefined
    }
  | {
      status: 'blocked'
      current: { pathname: string }
      next: { pathname: string }
      action: string
      proceed: () => void
      reset: () => void
    }

const mocks = vi.hoisted(() => {
  const listeners = new Set<() => void>()
  const idle = {
    status: 'idle',
    current: undefined,
    next: undefined,
    action: undefined,
    proceed: undefined,
    reset: undefined,
  } as BlockerState
  return {
    getQuery: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    deleteDraft: vi.fn(),
    navigate: vi.fn(),
    refetch: vi.fn(),
    toast: vi.fn(),
    online: vi.fn(() => true),
    account: vi.fn(() => ({ data: { id: 'me' } })),
    search: {} as Record<string, unknown>,
    formMounts: 0,
    formProps: null as null | Record<string, unknown>,
    updateOnError: null as
      | null
      | ((error: { message: string; data?: { code?: string } | null }) => void),
    blocker: idle,
    listeners,
    notify: () => {
      listeners.forEach((listener) => listener())
    },
    shouldBlockFn: null as
      | null
      | ((args: unknown) => boolean | Promise<boolean>),
    requestLeave: (_pathname: string) => {},
    getRemoveQueries: vi.fn(),
    getInvalidate: vi.fn(),
    listInvalidate: vi.fn(),
    listForFriendInvalidate: vi.fn(),
    friendsInvalidate: vi.fn(),
    invalidateAll: vi.fn(),
  }
})

vi.mock('@tanstack/react-query', async (importOriginal) => {
  const actual = await importOriginal<typeof TanstackQuery>()
  return {
    ...actual,
    useQueryClient: () => ({ removeQueries: mocks.getRemoveQueries }),
  }
})

vi.mock('@tanstack/react-router', async () => {
  const React = await import('react')
  return {
    Link: ({
      to,
      children,
      ...props
    }: {
      to: string
      children: React.ReactNode
      [key: string]: unknown
    }) => (
      <a href={String(to)} {...props}>
        {children}
      </a>
    ),
    useNavigate: () => mocks.navigate,
    useLocation: () => ({
      pathname: '/shared-expenses/shared-1/edit',
      search: mocks.search,
    }),
    useBlocker: (opts: {
      shouldBlockFn: (args: unknown) => boolean | Promise<boolean>
    }) => {
      mocks.shouldBlockFn = opts.shouldBlockFn
      return React.useSyncExternalStore(
        (listener: () => void) => {
          mocks.listeners.add(listener)
          return () => mocks.listeners.delete(listener)
        },
        () => mocks.blocker,
        () => mocks.blocker,
      )
    },
  }
})

vi.mock('@/trpc/client', () => ({
  trpc: {
    useUtils: () => ({
      sharedExpenses: {
        get: {
          invalidate: mocks.getInvalidate,
        },
        list: { invalidate: mocks.listInvalidate },
        listForFriend: { invalidate: mocks.listForFriendInvalidate },
        friends: { invalidate: mocks.friendsInvalidate },
      },
      invalidate: mocks.invalidateAll,
    }),
    sharedExpenses: {
      get: {
        useQuery: mocks.getQuery,
        _def: () => ({ path: ['sharedExpenses', 'get'] }),
      },
      create: {
        useMutation: (opts?: {
          onSuccess?: () => void | Promise<void>
          onError?: (error: {
            message: string
            data?: { code?: string } | null
          }) => void
        }) => ({
          mutateAsync: async (input: unknown) => {
            const result = await mocks.create(input)
            await opts?.onSuccess?.()
            return result
          },
          onError: opts?.onError,
        }),
      },
      update: {
        useMutation: (opts?: {
          onSuccess?: () => void | Promise<void>
          onError?: (error: {
            message: string
            data?: { code?: string } | null
          }) => void
        }) => {
          mocks.updateOnError = opts?.onError ?? null
          return {
            mutateAsync: async (input: unknown) => {
              const result = await mocks.update(input)
              await opts?.onSuccess?.()
              return result
            },
          }
        },
      },
      deleteDraft: { useMutation: () => ({ mutateAsync: mocks.deleteDraft }) },
    },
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

vi.mock('@/app/groups/[groupId]/expenses/expense-form/index', async () => {
  const React = await import('react')
  return {
    ExpenseForm: (props: Record<string, unknown>) => {
      mocks.formProps = props
      React.useState(() => {
        mocks.formMounts += 1
        return true
      })
      return (
        <div data-testid="expense-form">
          <a
            href="/shared-expenses/new"
            aria-disabled={Boolean(props.cancelDisabled) || undefined}
            onClick={(event) => {
              event.preventDefault()
              if (props.cancelDisabled) return
              mocks.requestLeave('/shared-expenses/new')
            }}
          >
            Cancel
          </a>
        </div>
      )
    },
  }
})

import { SharedExpenseFormPage } from './shared-expense-form-page'

function sharedExpense(overrides?: Record<string, unknown>) {
  return {
    id: 'shared-1',
    ledgerId: 'ledger-1',
    expenseId: 'shared-1',
    currency: '$',
    currencyCode: 'USD',
    createdByAccountId: 'me',
    isDraft: false,
    canEdit: true,
    canDelete: true,
    participants: [
      {
        id: 'lp-1',
        accountId: 'me',
        name: 'Alex',
        image: null,
        removed: false,
      },
      {
        id: 'lp-2',
        accountId: 'peer',
        name: 'Sam',
        image: null,
        removed: false,
      },
    ],
    expense: {
      id: 'shared-1',
      version: 1,
      title: 'Dinner',
      amount: 3000,
      expenseDate: new Date('2026-06-01T12:00:00.000Z'),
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
      createdAt: new Date('2026-06-01T12:00:00.000Z'),
      notes: null,
      documents: [],
      paidByList: [{ ledgerParticipantId: 'lp-1', shares: 3000 }],
      paidFor: [
        { ledgerParticipantId: 'lp-1', shares: 1500 },
        { ledgerParticipantId: 'lp-2', shares: 1500 },
      ],
      itemizedRemainder: null,
      recurringSeriesId: null,
      recurringSeries: null,
      recurrence: null,
      previousExpenseId: null,
      nextExpenseId: null,
    },
    ...overrides,
  }
}

function setQuery(shared: ReturnType<typeof sharedExpense>) {
  mocks.getQuery.mockReturnValue({
    data: { sharedExpense: shared },
    isLoading: false,
    isPending: false,
    isPaused: false,
    fetchStatus: 'idle',
    error: null,
    refetch: mocks.refetch,
  })
}

function expectedDetailQueryKey(sharedExpenseId: string) {
  return [
    ['sharedExpenses', 'get'],
    { input: { sharedExpenseId }, type: 'query' },
  ]
}

function renderPage(sharedExpenseId = 'shared-1') {
  return render(
    <SharedExpenseFormPage
      sharedExpenseId={sharedExpenseId}
      runtimeFeatureFlags={{} as never}
    />,
  )
}

describe('SharedExpenseFormPage draft cleanup', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.blocker = {
      status: 'idle',
      current: undefined,
      next: undefined,
      action: undefined,
      proceed: undefined,
      reset: undefined,
    }
    mocks.listeners.clear()
    mocks.online.mockReturnValue(true)
    mocks.search = {}
    mocks.formMounts = 0
    mocks.formProps = null
    mocks.updateOnError = null
    mocks.navigate.mockResolvedValue(undefined)
    mocks.deleteDraft.mockResolvedValue({})
    mocks.getRemoveQueries.mockReset()
    resetOfflineWriteBlockedToastForTests()
    window.sessionStorage.clear()
    clearSharedExpenseDuplicateDraft()
    mocks.requestLeave = (pathname: string) => {
      const current = { pathname: '/shared-expenses/shared-1/edit' }
      const next = { pathname }
      const shouldBlock = mocks.shouldBlockFn?.({
        current,
        next,
        action: 'PUSH',
      })
      if (shouldBlock === true) {
        mocks.blocker = {
          status: 'blocked',
          current,
          next,
          action: 'PUSH',
          proceed: () => {
            mocks.blocker = {
              status: 'idle',
              current: undefined,
              next: undefined,
              action: undefined,
              proceed: undefined,
              reset: undefined,
            }
            mocks.notify()
            void mocks.navigate({ to: pathname })
          },
          reset: () => {
            mocks.blocker = {
              status: 'idle',
              current: undefined,
              next: undefined,
              action: undefined,
              proceed: undefined,
              reset: undefined,
            }
            mocks.notify()
          },
        }
        mocks.notify()
        return
      }
      void mocks.navigate({ to: pathname })
    }
  })

  it('discards a draft before leaving via Cancel and disables Cancel while pending', async () => {
    mocks.search = { returnTo: '/shared-expenses/new' }
    setQuery(
      sharedExpense({
        id: 'shared-draft',
        expenseId: null,
        isDraft: true,
        expense: null,
      }),
    )
    let resolveDelete: (value: unknown) => void = () => {}
    mocks.deleteDraft.mockReturnValue(
      new Promise((resolve) => {
        resolveDelete = resolve
      }),
    )
    writeSharedExpenseDuplicateDraft('me', 'shared-draft', {
      ...sharedExpense().expense,
      id: 'shared-draft',
      documents: [],
    } as never)
    const { user } = renderPage('shared-draft')

    expect(mocks.formProps?.cancelLink).toEqual({ to: '/shared-expenses/new' })
    expect(mocks.formProps?.sharedExpenseExpenseId).toBe('shared-draft')
    expect(readSharedExpenseDuplicateDraft('me', 'shared-draft')).not.toBeNull()
    await user.click(screen.getByRole('link', { name: 'Cancel' }))

    await waitFor(() =>
      expect(mocks.deleteDraft).toHaveBeenCalledWith({
        sharedExpenseId: 'shared-draft',
      }),
    )
    expect(screen.getByRole('link', { name: 'Cancel' })).toHaveAttribute(
      'aria-disabled',
      'true',
    )

    await act(async () => {
      resolveDelete({})
    })
    await waitFor(() =>
      expect(mocks.navigate).toHaveBeenCalledWith({
        to: '/shared-expenses/new',
      }),
    )
    expect(mocks.getRemoveQueries).toHaveBeenCalledTimes(1)
    expect(mocks.getRemoveQueries).toHaveBeenCalledWith({
      queryKey: expectedDetailQueryKey('shared-draft'),
      exact: true,
    })
    expect(mocks.getRemoveQueries.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.navigate.mock.invocationCallOrder[0]!,
    )
    expect(readSharedExpenseDuplicateDraft('me', 'shared-draft')).toBeNull()
  })

  it('treats NOT_FOUND during cleanup as already deleted and allows navigation', async () => {
    mocks.search = { returnTo: '/shared-expenses/new' }
    setQuery(
      sharedExpense({
        id: 'shared-draft',
        expenseId: null,
        isDraft: true,
        expense: null,
      }),
    )
    mocks.deleteDraft.mockRejectedValue(
      Object.assign(new Error('Shared expense not found'), {
        data: { code: 'NOT_FOUND' },
      }),
    )
    const { user } = renderPage('shared-draft')

    await user.click(screen.getByRole('link', { name: 'Cancel' }))

    await waitFor(() =>
      expect(mocks.navigate).toHaveBeenCalledWith({
        to: '/shared-expenses/new',
      }),
    )
    expect(mocks.getRemoveQueries).toHaveBeenCalledWith({
      queryKey: expectedDetailQueryKey('shared-draft'),
      exact: true,
    })
    expect(mocks.toast).not.toHaveBeenCalled()
  })

  it('allows leaving a draft offline without attempting deletion and clears its clone', async () => {
    mocks.online.mockReturnValue(false)
    mocks.search = { returnTo: '/shared-expenses/new' }
    setQuery(
      sharedExpense({
        id: 'shared-draft',
        expenseId: null,
        isDraft: true,
        expense: null,
      }),
    )
    writeSharedExpenseDuplicateDraft('me', 'shared-draft', {
      ...sharedExpense().expense,
      id: 'shared-draft',
      documents: [],
    } as never)
    renderPage('shared-draft')

    fireEvent.click(screen.getByRole('link', { name: 'Cancel' }))

    await waitFor(() =>
      expect(mocks.navigate).toHaveBeenCalledWith({
        to: '/shared-expenses/new',
      }),
    )
    expect(mocks.deleteDraft).not.toHaveBeenCalled()
    expect(mocks.getRemoveQueries).not.toHaveBeenCalled()
    expect(mocks.toast).not.toHaveBeenCalled()
    expect(readSharedExpenseDuplicateDraft('me', 'shared-draft')).toBeNull()
  })

  it('allows navigation when cleanup loses connectivity (OfflineWriteError)', async () => {
    mocks.search = { returnTo: '/shared-expenses/new' }
    setQuery(
      sharedExpense({
        id: 'shared-draft',
        expenseId: null,
        isDraft: true,
        expense: null,
      }),
    )
    mocks.deleteDraft.mockRejectedValue(new OfflineWriteError())
    const { user } = renderPage('shared-draft')

    await user.click(screen.getByRole('link', { name: 'Cancel' }))

    await waitFor(() =>
      expect(mocks.navigate).toHaveBeenCalledWith({
        to: '/shared-expenses/new',
      }),
    )
    expect(mocks.getRemoveQueries).not.toHaveBeenCalled()
    expect(mocks.toast).toHaveBeenCalled()
    await waitFor(() =>
      expect(screen.getByRole('link', { name: 'Cancel' })).not.toHaveAttribute(
        'aria-disabled',
        'true',
      ),
    )
  })

  it('stays on the draft form and reports discard failures', async () => {
    mocks.search = { returnTo: '/shared-expenses/new' }
    setQuery(
      sharedExpense({
        id: 'shared-draft',
        expenseId: null,
        isDraft: true,
        expense: null,
      }),
    )
    mocks.deleteDraft.mockRejectedValue(new Error('Could not discard'))
    const { user } = renderPage('shared-draft')

    await user.click(screen.getByRole('link', { name: 'Cancel' }))

    await waitFor(() =>
      expect(mocks.toast).toHaveBeenCalledWith({
        description: 'Could not discard',
        variant: 'destructive',
      }),
    )
    expect(mocks.navigate).not.toHaveBeenCalled()
    expect(mocks.getRemoveQueries).not.toHaveBeenCalled()
    await waitFor(() =>
      expect(screen.getByRole('link', { name: 'Cancel' })).not.toHaveAttribute(
        'aria-disabled',
        'true',
      ),
    )
  })

  it('reloads latest and remounts the form after a version conflict', async () => {
    setQuery(sharedExpense())
    const latest = sharedExpense({
      expense: {
        ...sharedExpense().expense,
        version: 2,
        title: 'Latest dinner',
      } as ReturnType<typeof sharedExpense>['expense'],
    })
    mocks.refetch.mockImplementation(async () => {
      setQuery(latest)
      return { data: { sharedExpense: latest }, isError: false }
    })
    const { user } = renderPage()
    expect(mocks.formMounts).toBe(1)
    expect(mocks.formProps?.sharedExpenseExpenseId).toBe('shared-1')

    act(() => {
      mocks.updateOnError?.({
        message: 'This expense changed while you were editing it',
        data: { code: 'CONFLICT' },
      })
    })

    expect(
      await screen.findByRole('button', { name: 'Reload latest' }),
    ).toBeInTheDocument()
    expect(
      screen.getByText(/Reload latest to discard your local edits/),
    ).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Reload latest' }))

    await waitFor(() => expect(mocks.refetch).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(mocks.formMounts).toBe(2))
    expect(mocks.formProps?.expense).toMatchObject({ version: 2 })
    expect(
      screen.queryByRole('button', { name: 'Reload latest' }),
    ).not.toBeInTheDocument()

    mocks.update.mockResolvedValue({ expenseId: 'shared-1', version: 3 })
    const onSubmit = mocks.formProps?.onSubmit as
      | ((expense: unknown) => Promise<unknown>)
      | undefined
    expect(onSubmit).toBeDefined()
    await act(async () => {
      if (onSubmit) await onSubmit({})
    })
    expect(mocks.update).toHaveBeenCalledWith(
      expect.objectContaining({
        expenseId: 'shared-1',
        expectedVersion: 2,
      }),
    )
  })

  it('initializes a draft form from a cloned duplicate payload and clears it after create', async () => {
    mocks.search = { returnTo: '/shared-expenses/new' }
    setQuery(
      sharedExpense({
        id: 'shared-dup',
        expenseId: null,
        isDraft: true,
        expense: null,
      }),
    )
    writeSharedExpenseDuplicateDraft('me', 'shared-dup', {
      ...sharedExpense().expense,
      id: 'shared-dup',
      title: 'Copied dinner',
      documents: [],
    } as never)
    renderPage('shared-dup')

    expect(mocks.formProps?.expense).toMatchObject({
      id: 'shared-dup',
      title: 'Copied dinner',
      documents: [],
    })
    expect(mocks.formProps?.isCopy).toBe(true)
    expect(mocks.formProps?.sharedExpenseAccountId).toBe('me')
    expect(
      readSharedExpenseDuplicateDraft('another-account', 'shared-dup'),
    ).toBeNull()

    mocks.create.mockResolvedValue({ expenseId: 'shared-dup', version: 1 })
    const onSubmit = mocks.formProps?.onSubmit as
      | ((expense: unknown) => Promise<unknown>)
      | undefined
    await act(async () => {
      if (onSubmit) await onSubmit({})
    })
    expect(mocks.create).toHaveBeenCalled()
    expect(readSharedExpenseDuplicateDraft('me', 'shared-dup')).toBeNull()
  })

  it('forwards manualRates and invalidates shared-expense lists and scoped caches after save', async () => {
    setQuery(sharedExpense())
    renderPage()
    expect(mocks.formProps?.sharedExpenseFxFallbackDestinations).toEqual([])
    const onSubmit = mocks.formProps?.onSubmit as
      | ((
          expense: unknown,
          options?: { manualRates?: unknown[] },
        ) => Promise<unknown>)
      | undefined
    expect(onSubmit).toBeDefined()
    const manualRates = [
      {
        destination: { currency: '€', currencyCode: 'EUR' },
        rate: 0.5,
      },
    ]
    mocks.update.mockResolvedValue({ expenseId: 'shared-1', version: 3 })
    await act(async () => {
      if (onSubmit) await onSubmit({ title: 'Dinner' }, { manualRates })
    })

    expect(mocks.update).toHaveBeenCalledWith(
      expect.objectContaining({
        sharedExpenseId: 'shared-1',
        expenseId: 'shared-1',
        expectedVersion: 1,
        manualRates,
      }),
    )
    expect(mocks.getInvalidate).toHaveBeenCalledWith({
      sharedExpenseId: 'shared-1',
    })
    expect(mocks.listInvalidate).toHaveBeenCalledTimes(1)
    expect(mocks.listForFriendInvalidate).toHaveBeenCalledTimes(1)
    expect(mocks.friendsInvalidate).toHaveBeenCalledTimes(1)
    expect(mocks.invalidateAll).toHaveBeenCalledTimes(1)
  })

  it('keeps local edits when choosing Keep my draft', async () => {
    setQuery(sharedExpense())
    const { user } = renderPage()

    act(() => {
      mocks.updateOnError?.({
        message: 'conflict',
        data: { code: 'CONFLICT' },
      })
    })

    await user.click(
      await screen.findByRole('button', { name: 'Keep my draft' }),
    )
    expect(mocks.refetch).not.toHaveBeenCalled()
    expect(mocks.formMounts).toBe(1)
  })
})
