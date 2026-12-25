import { beforeEach, describe, expect, it, vi } from 'vitest'

import { render, screen } from '@/test/test-utils'

const mocks = vi.hoisted(() => ({
  useCurrentGroup: vi.fn(),
}))

vi.mock('@/app/groups/[groupId]/current-group-context', () => ({
  useCurrentGroup: mocks.useCurrentGroup,
  useCurrentGroupOrNull: () => null,
}))

vi.mock('@/app/groups/[groupId]/expenses/expense-list', () => ({
  ExpenseList: () => <div data-testid="expense-list">Expense list</div>,
}))

import GroupExpensesPageClient from '@/app/groups/[groupId]/expenses/page.client'

function setGroupType(groupType: 'GROUP' | 'FRIEND') {
  mocks.useCurrentGroup.mockReturnValue({
    isLoading: false,
    groupId: 'group-1',
    group: { id: 'group-1', groupType },
  })
}

describe('GroupExpensesPageClient', () => {
  beforeEach(() => {
    setGroupType('GROUP')
  })

  it('uses the shared continuous scan surface', () => {
    render(<GroupExpensesPageClient />)

    const surface = screen
      .getByTestId('expense-list')
      .closest('[data-scan-surface]')
    expect(surface).toHaveClass('-mx-1', 'sm:mx-0', 'sm:rounded-lg')
    expect(surface).not.toHaveClass('rounded-lg', 'border', 'bg-card')
  })

  it('renders without a bulk import action (import lives in Tools)', () => {
    render(<GroupExpensesPageClient />)

    expect(screen.getByText('Expense list')).toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: /import/i }),
    ).not.toBeInTheDocument()
    expect(
      screen.queryByRole('link', { name: /import/i }),
    ).not.toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: 'Add expense' }),
    ).not.toBeInTheDocument()
  })

  it('uses regular group copy for GROUP ledgers', () => {
    render(<GroupExpensesPageClient />)

    expect(
      screen.getByText(
        'Here are the expenses that you created for your group.',
      ),
    ).toBeInTheDocument()
  })

  it('uses friend-ledger copy for FRIEND ledgers', () => {
    setGroupType('FRIEND')
    render(<GroupExpensesPageClient />)

    expect(
      screen.getByText('Here are the expenses in this friend ledger.'),
    ).toBeInTheDocument()
    expect(
      screen.queryByText(
        'Here are the expenses that you created for your group.',
      ),
    ).not.toBeInTheDocument()
  })
})
