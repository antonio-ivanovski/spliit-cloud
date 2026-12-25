import { beforeEach, describe, expect, it, vi } from 'vitest'

import { render, screen, waitFor } from '@/test/test-utils'

import type { SharedExpenseRecurrenceSeriesView } from '../recurrence/shared-expense-recurrence'

const mocks = vi.hoisted(() => ({
  getQuery: vi.fn(),
  setMutation: vi.fn(),
  pauseMutation: vi.fn(),
  resumeMutation: vi.fn(),
  cancelMutation: vi.fn(),
  invalidateRecurrence: vi.fn(),
  invalidateGet: vi.fn(),
  invalidateList: vi.fn(),
  invalidateListForFriend: vi.fn(),
  online: vi.fn(() => true),
}))

vi.mock('@/lib/use-online-status', () => ({
  useOnlineStatus: mocks.online,
}))

vi.mock('@/trpc/client', () => ({
  trpc: {
    useUtils: () => ({
      sharedExpenses: {
        recurrence: { get: { invalidate: mocks.invalidateRecurrence } },
        get: { invalidate: mocks.invalidateGet },
        list: { invalidate: mocks.invalidateList },
        listForFriend: { invalidate: mocks.invalidateListForFriend },
      },
    }),
    sharedExpenses: {
      recurrence: {
        get: { useQuery: mocks.getQuery },
        set: { useMutation: () => ({ mutateAsync: mocks.setMutation }) },
        pause: { useMutation: () => ({ mutateAsync: mocks.pauseMutation }) },
        resume: { useMutation: () => ({ mutateAsync: mocks.resumeMutation }) },
        cancel: { useMutation: () => ({ mutateAsync: mocks.cancelMutation }) },
      },
    },
  },
}))

import { SharedExpenseRecurrenceSection } from './shared-expense-recurrence-section'

function activeRecurrence(
  overrides: Partial<SharedExpenseRecurrenceSeriesView> = {},
): SharedExpenseRecurrenceSeriesView {
  return {
    id: 'series-1',
    status: 'ACTIVE',
    config: {
      frequency: 'WEEKLY',
      interval: 1,
      end: { type: 'INDEFINITE' },
    },
    timeZone: 'UTC',
    anchorDate: new Date('2026-01-03T00:00:00.000Z'),
    nextOccurrenceDate: new Date('2026-01-10T00:00:00.000Z'),
    occurrencesCreated: 2,
    canManage: true,
    canPause: true,
    canResume: false,
    canCancel: true,
    ...overrides,
  }
}

type RecurrenceState = {
  sharedExpenseId: string
  canManage: boolean
  recurrence: SharedExpenseRecurrenceSeriesView | null
}

describe('SharedExpenseRecurrenceSection', () => {
  let state: RecurrenceState

  beforeEach(() => {
    vi.clearAllMocks()
    mocks.online.mockReturnValue(true)
    state = {
      sharedExpenseId: 'shared-1',
      canManage: true,
      recurrence: null,
    }
    mocks.getQuery.mockImplementation(
      (
        _input: { sharedExpenseId: string },
        options?: { enabled?: boolean },
      ) => {
        const enabled = options?.enabled === true
        return {
          data: enabled ? state : undefined,
          isLoading: false,
          isPending: !enabled,
          isFetching: false,
          isError: false,
          error: null,
          refetch: vi.fn(),
        }
      },
    )
    mocks.setMutation.mockResolvedValue(undefined)
    mocks.pauseMutation.mockResolvedValue(undefined)
    mocks.resumeMutation.mockResolvedValue(undefined)
    mocks.cancelMutation.mockResolvedValue(undefined)
    mocks.invalidateRecurrence.mockResolvedValue(undefined)
    mocks.invalidateGet.mockResolvedValue(undefined)
    mocks.invalidateList.mockResolvedValue(undefined)
    mocks.invalidateListForFriend.mockResolvedValue(undefined)
  })

  it('loads the schedule lazily and lets the creator start repeating with cache updates', async () => {
    const { user } = render(
      <SharedExpenseRecurrenceSection sharedExpenseId="shared-1" />,
    )

    expect(mocks.getQuery).toHaveBeenCalledWith(
      { sharedExpenseId: 'shared-1' },
      expect.objectContaining({ enabled: false }),
    )
    expect(
      screen.queryByRole('button', { name: 'Start repeating' }),
    ).not.toBeInTheDocument()
    expect(screen.queryByText('Not scheduled')).not.toBeInTheDocument()
    expect(
      screen.getByTestId('shared-expense-recurrence-summary'),
    ).toHaveTextContent('Set up or manage how this expense repeats.')

    await user.click(
      screen.getByRole('button', { name: /repeating schedule/i }),
    )

    expect(mocks.getQuery.mock.calls.at(-1)?.[1]).toMatchObject({
      enabled: true,
    })
    expect(
      await screen.findByRole('button', { name: 'Start repeating' }),
    ).toBeInTheDocument()
    expect(
      screen.getByTestId('shared-expense-recurrence-summary'),
    ).toHaveTextContent('Not scheduled')

    await user.click(screen.getByRole('button', { name: 'Start repeating' }))

    await waitFor(() =>
      expect(mocks.setMutation).toHaveBeenCalledWith({
        sharedExpenseId: 'shared-1',
        recurrence: {
          frequency: 'WEEKLY',
          interval: 1,
          end: { type: 'INDEFINITE' },
        },
      }),
    )
    await waitFor(() =>
      expect(mocks.invalidateRecurrence).toHaveBeenCalledWith({
        sharedExpenseId: 'shared-1',
      }),
    )
    expect(mocks.invalidateGet).toHaveBeenCalledWith({
      sharedExpenseId: 'shared-1',
    })
    expect(mocks.invalidateList).toHaveBeenCalled()
    expect(mocks.invalidateListForFriend).toHaveBeenCalled()
  })

  it('shows an accurate read-only summary without controls for non-creators', async () => {
    state = {
      sharedExpenseId: 'shared-1',
      canManage: false,
      recurrence: activeRecurrence({
        canManage: false,
        canPause: false,
        canResume: false,
        canCancel: false,
      }),
    }
    const { user } = render(
      <SharedExpenseRecurrenceSection sharedExpenseId="shared-1" />,
    )

    await user.click(
      screen.getByRole('button', { name: /repeating schedule/i }),
    )

    expect(
      await screen.findByText(
        'Only the creator can manage the repeating schedule.',
      ),
    ).toBeInTheDocument()
    expect(
      screen.getByTestId('shared-expense-recurrence-summary'),
    ).toHaveTextContent('Active · Every 1 week')
    expect(screen.getByText('Active')).toBeInTheDocument()
    expect(screen.getByText('Created: 2')).toBeInTheDocument()
    expect(
      screen.getByText('Next occurrence: Jan 10, 2026'),
    ).toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: 'Pause' }),
    ).not.toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: 'Resume' }),
    ).not.toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: 'Edit schedule' }),
    ).not.toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: 'Cancel schedule' }),
    ).not.toBeInTheDocument()
    expect(screen.queryByLabelText('Repeat every')).not.toBeInTheDocument()
  })

  it.each([
    {
      action: 'pause' as const,
      label: 'Pause',
      recurrence: activeRecurrence(),
      mutation: mocks.pauseMutation,
    },
    {
      action: 'resume' as const,
      label: 'Resume',
      recurrence: activeRecurrence({
        status: 'PAUSED',
        canPause: false,
        canResume: true,
      }),
      mutation: mocks.resumeMutation,
    },
    {
      action: 'cancel' as const,
      label: 'Cancel schedule',
      recurrence: activeRecurrence(),
      mutation: mocks.cancelMutation,
    },
  ])(
    'wires the creator $action action to the recurrence mutation and refreshes caches',
    async ({ action, label, recurrence, mutation }) => {
      state = {
        sharedExpenseId: 'shared-1',
        canManage: true,
        recurrence,
      }
      const { user } = render(
        <SharedExpenseRecurrenceSection sharedExpenseId="shared-1" />,
      )

      await user.click(
        screen.getByRole('button', { name: /repeating schedule/i }),
      )
      await user.click(await screen.findByRole('button', { name: label }))
      if (action === 'cancel') {
        await user.click(
          await screen.findByRole('button', {
            name: 'Cancel future occurrences',
          }),
        )
      }

      await waitFor(() =>
        expect(mutation).toHaveBeenCalledWith({
          sharedExpenseId: 'shared-1',
        }),
      )
      await waitFor(() =>
        expect(mocks.invalidateRecurrence).toHaveBeenCalledWith({
          sharedExpenseId: 'shared-1',
        }),
      )
      expect(mocks.invalidateList).toHaveBeenCalled()
    },
  )

  it.each([
    { label: 'offline', online: false, enabled: true },
    { label: 'offline snapshot', online: true, enabled: false },
  ])('hides schedule controls for $label detail', ({ online, enabled }) => {
    mocks.online.mockReturnValue(online)
    state = {
      sharedExpenseId: 'shared-1',
      canManage: true,
      recurrence: activeRecurrence(),
    }
    const { container } = render(
      <SharedExpenseRecurrenceSection
        sharedExpenseId="shared-1"
        enabled={enabled}
      />,
    )

    expect(container).toBeEmptyDOMElement()
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
    expect(mocks.getQuery).toHaveBeenCalledWith(
      { sharedExpenseId: 'shared-1' },
      expect.objectContaining({ enabled: false }),
    )
  })
})
