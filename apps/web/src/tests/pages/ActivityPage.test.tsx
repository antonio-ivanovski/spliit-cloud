import type * as TanStackReactRouter from '@tanstack/react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { render, screen } from '@/test/test-utils'

const mocks = vi.hoisted(() => ({
  useCurrentGroup: vi.fn(),
}))

vi.mock('@/app/groups/[groupId]/current-group-context', () => ({
  useCurrentGroup: mocks.useCurrentGroup,
}))

vi.mock('@/app/groups/[groupId]/activity/activity-list', () => ({
  ActivityList: () => <div data-testid="activity-list" />,
}))

vi.mock('@/app/groups/[groupId]/expenses/expense-preview-modal', () => ({
  ExpensePreviewModal: () => <div data-testid="expense-preview-modal" />,
}))

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const actual = await importOriginal<typeof TanStackReactRouter>()
  return {
    ...actual,
    getRouteApi: () => ({
      useParams: () => ({ groupId: 'group-1' }),
      useSearch: () => ({ expenseId: undefined }),
    }),
    useNavigate: () => vi.fn(),
  }
})

import { ActivityPageClient } from '@/app/groups/[groupId]/activity/page.client'

function setGroupType(groupType: 'GROUP' | 'FRIEND') {
  mocks.useCurrentGroup.mockReturnValue({
    isLoading: false,
    groupId: 'group-1',
    group: { id: 'group-1', groupType },
  })
}

describe('ActivityPageClient', () => {
  beforeEach(() => {
    setGroupType('GROUP')
  })

  it('uses a continuous mobile scan surface with desktop card restoration', () => {
    render(<ActivityPageClient />)
    const surface = screen
      .getByTestId('activity-list')
      .closest('[data-scan-surface]')

    expect(surface).toBeInTheDocument()
    expect(surface).toHaveClass('mb-4')
    expect(surface).toHaveClass('-mx-1', 'sm:mx-0')
    expect(surface).not.toHaveClass('rounded-lg', 'border', 'bg-card')
    expect(surface).toHaveClass(
      'sm:rounded-lg',
      'sm:border',
      'sm:bg-card',
      'sm:shadow-xs',
    )
    expect(surface?.querySelector('[class~="sm:p-0"]')).toBeInTheDocument()
    expect(screen.getByTestId('activity-list')).toBeInTheDocument()
  })

  it('uses regular group copy for GROUP ledgers', () => {
    render(<ActivityPageClient />)

    expect(
      screen.getByText('Overview of all activity in this group.'),
    ).toBeInTheDocument()
  })

  it('uses friend-ledger copy for FRIEND ledgers', () => {
    setGroupType('FRIEND')
    render(<ActivityPageClient />)

    expect(
      screen.getByText('Overview of all activity in this friend ledger.'),
    ).toBeInTheDocument()
  })
})
