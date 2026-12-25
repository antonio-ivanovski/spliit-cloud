import { fireEvent, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { render, screen } from '@/test/test-utils'

const onlineMock = vi.hoisted(() => ({ value: true }))

vi.mock(import('@/lib/use-online-status'), async (importOriginal) => {
  const actual = await importOriginal()
  return {
    ...actual,
    useOnlineStatus: () => onlineMock.value,
  }
})

import {
  SharedExpenseRecurrence,
  type SharedExpenseRecurrenceProps,
  type SharedExpenseRecurrenceSeriesView,
} from './shared-expense-recurrence'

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

function props(
  overrides: Partial<SharedExpenseRecurrenceProps> = {},
): SharedExpenseRecurrenceProps {
  return {
    sharedExpenseId: 'shared-1',
    recurrence: null,
    canManage: true,
    onSetSchedule: vi.fn(async () => undefined),
    onPause: vi.fn(async () => undefined),
    onResume: vi.fn(async () => undefined),
    onCancel: vi.fn(async () => undefined),
    ...overrides,
  }
}

describe('SharedExpenseRecurrence', () => {
  beforeEach(() => {
    onlineMock.value = true
  })

  it('shows a creator-only notice without controls to non-creators', () => {
    render(<SharedExpenseRecurrence {...props({ canManage: false })} />)

    expect(
      screen.getByText('Only the creator can manage the repeating schedule.'),
    ).toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: /start repeating/i }),
    ).not.toBeInTheDocument()
    expect(screen.queryByLabelText('Repeat every')).not.toBeInTheDocument()
  })

  it('lets the creator configure and start a repeating schedule', async () => {
    const onSetSchedule = vi.fn(async () => undefined)
    render(<SharedExpenseRecurrence {...props({ onSetSchedule })} />)

    fireEvent.change(screen.getByLabelText('Frequency'), {
      target: { value: 'MONTHLY' },
    })
    fireEvent.change(screen.getByLabelText('Repeat every'), {
      target: { value: '2' },
    })
    fireEvent.change(screen.getByLabelText('Ends'), {
      target: { value: 'COUNT' },
    })
    fireEvent.change(screen.getByLabelText('Number of occurrences'), {
      target: { value: '3' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Start repeating' }))

    await waitFor(() =>
      expect(onSetSchedule).toHaveBeenCalledWith({
        sharedExpenseId: 'shared-1',
        recurrence: {
          frequency: 'MONTHLY',
          interval: 2,
          end: { type: 'COUNT', count: 3 },
        },
      }),
    )
  })

  it('validates the repeat interval before saving', async () => {
    const onSetSchedule = vi.fn(async () => undefined)
    render(<SharedExpenseRecurrence {...props({ onSetSchedule })} />)

    fireEvent.change(screen.getByLabelText('Repeat every'), {
      target: { value: '0' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Start repeating' }))

    expect(
      await screen.findByText('Enter a repeat interval from 1 to 99.'),
    ).toBeInTheDocument()
    expect(onSetSchedule).not.toHaveBeenCalled()
  })

  it('shows an active schedule and lets the creator pause, edit or cancel it', async () => {
    const onPause = vi.fn(async () => undefined)
    const onSetSchedule = vi.fn(async () => undefined)
    const onCancel = vi.fn(async () => undefined)
    const { rerender } = render(
      <SharedExpenseRecurrence
        {...props({
          recurrence: activeRecurrence(),
          onPause,
          onSetSchedule,
          onCancel,
        })}
      />,
    )

    expect(screen.getByText('Active')).toBeInTheDocument()
    expect(screen.getByText('Created: 2')).toBeInTheDocument()
    expect(
      screen.getByText('Next occurrence: Jan 10, 2026'),
    ).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Pause' }))
    await waitFor(() =>
      expect(onPause).toHaveBeenCalledWith({ sharedExpenseId: 'shared-1' }),
    )

    fireEvent.click(screen.getByRole('button', { name: 'Edit schedule' }))
    fireEvent.change(screen.getByLabelText('Repeat every'), {
      target: { value: '3' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Save schedule' }))
    await waitFor(() =>
      expect(onSetSchedule).toHaveBeenCalledWith({
        sharedExpenseId: 'shared-1',
        recurrence: {
          frequency: 'WEEKLY',
          interval: 3,
          end: { type: 'INDEFINITE' },
        },
      }),
    )

    rerender(
      <SharedExpenseRecurrence
        {...props({
          recurrence: activeRecurrence(),
          onPause,
          onSetSchedule,
          onCancel,
        })}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Cancel schedule' }))
    expect(
      screen.getByText('Cancel this repeating schedule?'),
    ).toBeInTheDocument()
    fireEvent.click(
      screen.getByRole('button', { name: 'Cancel future occurrences' }),
    )
    await waitFor(() =>
      expect(onCancel).toHaveBeenCalledWith({ sharedExpenseId: 'shared-1' }),
    )
  })

  it('shows resume controls for paused series and hides controls after completion', async () => {
    const onResume = vi.fn(async () => undefined)
    const { rerender } = render(
      <SharedExpenseRecurrence
        {...props({
          recurrence: activeRecurrence({
            status: 'PAUSED',
            canPause: false,
            canResume: true,
          }),
          onResume,
        })}
      />,
    )

    expect(screen.getByText('Paused')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Resume' }))
    await waitFor(() =>
      expect(onResume).toHaveBeenCalledWith({ sharedExpenseId: 'shared-1' }),
    )

    rerender(
      <SharedExpenseRecurrence
        {...props({
          recurrence: activeRecurrence({
            status: 'COMPLETED',
            canPause: false,
            canResume: false,
            canCancel: false,
          }),
        })}
      />,
    )
    expect(screen.getByText('Completed')).toBeInTheDocument()
    expect(
      screen.getByText('This repeating schedule has finished.'),
    ).toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: 'Edit schedule' }),
    ).not.toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: 'Cancel schedule' }),
    ).not.toBeInTheDocument()
  })
})
