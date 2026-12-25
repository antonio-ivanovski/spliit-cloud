import { beforeEach, describe, expect, it, vi } from 'vitest'

import { render, screen, waitFor } from '@/test/test-utils'

const csv = `"Date","Description","Category","Currency","Cost","Original cost","Original currency","Conversion rate","Is Reimbursement","Split mode","Alex","Bob"
"2026-01-12","Dinner","Dining Out","USD","30.00",,,,"No","Evenly",15.00,-15.00`

type PreviewMatch = {
  key: string
  kind: string
  expenseId: string | null
  sourceRowId: string | null
  title: string | null
  expenseDate: string | null
  amount: number | null
  currency: string | null
}

type PreviewInput = {
  participants?: Array<Record<string, unknown>>
  rows: Array<{ rowId: string; rowNumber: number }>
}

type PreviewResult = {
  rows: Array<{
    rowId: string
    rowNumber: number
    matches: PreviewMatch[]
  }>
}

const state = vi.hoisted(() => {
  const previewMutate = vi.fn(
    async (input: PreviewInput): Promise<PreviewResult> => ({
      rows: input.rows.map((row) => ({
        rowId: row.rowId,
        rowNumber: row.rowNumber,
        matches: [],
      })),
    }),
  )
  const importMutate = vi.fn(
    async (input: {
      rows: unknown[]
      requestId?: string
      participants?: unknown[]
    }) => ({
      importedCount: input.rows.length,
      expenses: [],
    }),
  )
  return {
    previewMutate,
    importMutate,
    previewState: {
      mutateAsync: previewMutate,
      isPending: false,
      error: null,
      reset: vi.fn(),
    },
    importState: {
      mutateAsync: importMutate,
      isPending: false,
      error: null,
      reset: vi.fn(),
    },
    friendsQuery: vi.fn(),
    listInvalidate: vi.fn(),
    listForFriendInvalidate: vi.fn(),
    friendsInvalidate: vi.fn(),
    groupsInvalidate: vi.fn(),
    accountGroupsInvalidate: vi.fn(),
    overviewGetInvalidate: vi.fn(),
    toast: vi.fn(),
    online: vi.fn(() => true),
  }
})

vi.mock('@/trpc/client', () => ({
  trpc: {
    useUtils: () => ({
      sharedExpenses: {
        list: { invalidate: state.listInvalidate },
        listForFriend: { invalidate: state.listForFriendInvalidate },
        friends: { invalidate: state.friendsInvalidate },
      },
      groups: { invalidate: state.groupsInvalidate },
      account: { groups: { invalidate: state.accountGroupsInvalidate } },
      overview: { get: { invalidate: state.overviewGetInvalidate } },
    }),
    sharedExpenses: {
      friends: {
        useQuery: state.friendsQuery,
      },
    },
    sharedExpenseImport: {
      previewDuplicates: {
        useMutation: () => state.previewState,
      },
      importCsv: {
        useMutation: () => state.importState,
      },
    },
  },
}))

vi.mock('@/lib/use-current-account', () => ({
  useCurrentAccount: () => ({ data: { name: 'Alex' } }),
}))

vi.mock('@/lib/use-online-status', () => ({
  useOnlineStatus: state.online,
}))

vi.mock('@/components/ui/use-toast', () => ({
  useToast: () => ({ toast: state.toast }),
}))

import { SharedExpenseImportButton } from './shared-expense-import-dialog'

function mockDesktopMediaQuery() {
  vi.spyOn(window, 'matchMedia').mockImplementation((query: string) => ({
    matches: true,
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(() => false),
  }))
}

function makeFile(name = 'export.csv') {
  const file = new File([csv], name, { type: 'text/csv' })
  Object.defineProperty(file, 'text', {
    value: async () => csv,
  })
  return file
}

async function uploadFile(user: ReturnType<typeof render>['user']) {
  await user.upload(screen.getByLabelText('Export file'), makeFile())
}

function expectImportCachesInvalidated() {
  expect(state.listInvalidate).toHaveBeenCalledTimes(1)
  expect(state.listForFriendInvalidate).toHaveBeenCalledTimes(1)
  expect(state.friendsInvalidate).toHaveBeenCalledTimes(1)
  expect(state.groupsInvalidate).toHaveBeenCalledTimes(1)
  expect(state.accountGroupsInvalidate).toHaveBeenCalledTimes(1)
  expect(state.overviewGetInvalidate).toHaveBeenCalledTimes(1)
}

describe('SharedExpenseImportDialog', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockDesktopMediaQuery()
    state.online.mockReturnValue(true)
    state.friendsQuery.mockReturnValue({
      data: {
        friends: [
          {
            friendGroupId: 'fg-bob',
            accountId: 'bob',
            name: 'Bob',
            image: null,
            currency: '$',
            currencyCode: 'USD',
            pending: false,
          },
          {
            friendGroupId: 'fg-dana',
            accountId: null,
            name: 'Dana',
            image: null,
            currency: '$',
            currencyCode: 'USD',
            pending: true,
          },
        ],
      },
      error: null,
      isLoading: false,
    })
    state.previewMutate.mockImplementation(
      async (input: PreviewInput): Promise<PreviewResult> => ({
        rows: input.rows.map((row) => ({
          rowId: row.rowId,
          rowNumber: row.rowNumber,
          matches: [],
        })),
      }),
    )
    state.importMutate.mockImplementation(
      async (input: { rows: unknown[] }) => ({
        importedCount: input.rows.length,
        expenses: [],
      }),
    )
  })

  it('opens from the import UI trigger, maps participants, and imports the CSV rows', async () => {
    const { user } = render(<SharedExpenseImportButton />)
    await user.click(
      screen.getByRole('button', { name: 'Import shared expenses' }),
    )
    expect(
      screen.getByRole('heading', { name: 'Import shared expenses' }),
    ).toBeInTheDocument()

    await uploadFile(user)
    await waitFor(() => expect(state.previewMutate).toHaveBeenCalledTimes(1))

    const previewInput = state.previewMutate.mock.calls[0]![0] as unknown as {
      participants: Array<Record<string, unknown>>
      rows: Array<Record<string, unknown>>
    }
    expect(previewInput.participants).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ mode: 'SELF' }),
        expect.objectContaining({
          mode: 'FRIEND',
          friendGroupId: 'fg-bob',
        }),
      ]),
    )
    expect(previewInput.rows).toHaveLength(1)

    const importButton = await screen.findByRole('button', {
      name: /Import 1 shared expenses/,
    })
    await waitFor(() => expect(importButton).toBeEnabled())
    await user.click(importButton)

    await waitFor(() => expect(state.importMutate).toHaveBeenCalledTimes(1))
    const importInput = state.importMutate.mock.calls[0]![0] as unknown as {
      requestId: string
      participants: Array<Record<string, unknown>>
      rows: Array<Record<string, unknown>>
    }
    expect(importInput.requestId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    )
    expect(importInput.participants).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ mode: 'SELF' }),
        expect.objectContaining({ mode: 'FRIEND', friendGroupId: 'fg-bob' }),
      ]),
    )
    expect(importInput.rows[0]).toMatchObject({
      title: 'Dinner',
      amount: 3000,
      currency: 'USD',
    })
    expect(importInput.rows[0]).not.toHaveProperty('approvedDuplicateKeys')
    expect(await screen.findByText('Import complete')).toBeInTheDocument()
    expect(state.toast).toHaveBeenCalledWith({
      description: '1 shared expenses imported.',
    })
    await waitFor(expectImportCachesInvalidated)
  })

  it('requires approval before importing a flagged duplicate row', async () => {
    state.previewMutate.mockImplementation(
      async (input: PreviewInput): Promise<PreviewResult> => ({
        rows: input.rows.map((row) => ({
          rowId: row.rowId,
          rowNumber: row.rowNumber,
          matches: [
            {
              key: 'EXISTING_SHARED_EXPENSE:expense-1',
              kind: 'EXISTING_SHARED_EXPENSE',
              expenseId: 'expense-1',
              sourceRowId: null,
              title: 'Dinner',
              expenseDate: '2026-01-12',
              amount: 3000,
              currency: 'USD',
            },
          ],
        })),
      }),
    )
    const { user } = render(<SharedExpenseImportButton />)
    await user.click(
      screen.getByRole('button', { name: 'Import shared expenses' }),
    )
    await uploadFile(user)
    await waitFor(() => expect(state.previewMutate).toHaveBeenCalledTimes(1))

    const duplicateNote = await screen.findByText(
      /Possible existing expense: Dinner/,
    )
    expect(duplicateNote).toBeInTheDocument()
    expect(
      screen.getByRole('button', { name: /Import 0 shared expenses/ }),
    ).toBeDisabled()
    expect(
      screen.getByRole('checkbox', { name: 'Dinner · 2026-01-12' }),
    ).toHaveAttribute('aria-disabled', 'true')

    await user.click(screen.getByRole('button', { name: 'Import anyway' }))
    const importButton = screen.getByRole('button', {
      name: /Import 1 shared expenses/,
    })
    await waitFor(() => expect(importButton).toBeEnabled())
    await user.click(importButton)
    await waitFor(() => expect(state.importMutate).toHaveBeenCalledTimes(1))
    const importInput = state.importMutate.mock.calls[0]![0] as unknown as {
      rows: Array<{ approvedDuplicateKeys?: string[] }>
    }
    expect(importInput.rows[0]?.approvedDuplicateKeys).toEqual([
      'EXISTING_SHARED_EXPENSE:expense-1',
    ])
  })

  it('refreshes shared-expense and ledger caches after a partial import failure', async () => {
    state.importMutate.mockRejectedValueOnce(new Error('Import stopped midway'))
    const { user } = render(<SharedExpenseImportButton />)
    await user.click(
      screen.getByRole('button', { name: 'Import shared expenses' }),
    )
    await uploadFile(user)
    await waitFor(() => expect(state.previewMutate).toHaveBeenCalledTimes(1))

    const importButton = await screen.findByRole('button', {
      name: /Import 1 shared expenses/,
    })
    await waitFor(() => expect(importButton).toBeEnabled())
    await user.click(importButton)

    expect(await screen.findByText('Import stopped midway')).toBeInTheDocument()
    await waitFor(expectImportCachesInvalidated)
  })
})
