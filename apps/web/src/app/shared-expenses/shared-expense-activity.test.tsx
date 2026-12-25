import { describe, expect, it, vi } from 'vitest'

import { render, screen } from '@/test/test-utils'

vi.mock('@tanstack/react-router', () => ({
  Link: ({
    children,
    ...props
  }: {
    children?: React.ReactNode
    [key: string]: unknown
  }) => <a {...props}>{children}</a>,
}))

import type { Activity } from '@/app/groups/[groupId]/activity/activity-item'
import { getCurrency } from '@/lib/currency'

import { SharedExpenseActivityList } from './shared-expense-activity'

function makeActivity(
  overrides: Partial<Activity> & Pick<Activity, 'type'>,
): Activity {
  return {
    id: 'act-1',
    ledgerId: 'ledger-shared',
    time: new Date('2026-06-15T12:00:00Z'),
    actorType: 'ACCOUNT',
    actorId: 'account-alice',
    subjectType: 'EXPENSE',
    subjectId: 'expense-1',
    actorName: 'Alice',
    expense: null,
    ...overrides,
  } as Activity
}

describe('SharedExpenseActivityList', () => {
  it('renders create/comment activities without a group activity link', () => {
    render(
      <SharedExpenseActivityList
        sharedExpenseId="shared-1"
        currency={getCurrency('USD')!}
        viewerParticipantId="lp-alice"
        activities={[
          makeActivity({
            id: 'act-created',
            type: 'EXPENSE_CREATED',
            data: { kind: 'expense', title: 'Dinner' },
            expense: {
              id: 'expense-1',
              title: 'Dinner',
              amount: 1500,
              expenseDate: new Date('2026-06-15T12:00:00Z'),
              categoryId: 'general',
              splitMode: 'EVENLY',
              paidBySplitMode: 'BY_AMOUNT',
              originalAmount: null,
              originalCurrency: null,
              conversionRate: null,
              conversionSource: null,
              paidByList: [],
              paidFor: [],
            },
          }),
          makeActivity({
            id: 'act-comment',
            type: 'EXPENSE_COMMENTED',
            data: {
              kind: 'expense_comment',
              commentId: 'comment-1',
              expenseTitle: 'Dinner',
              authorName: 'Alice',
              excerpt: 'Bring the receipt.',
            },
          }),
        ]}
      />,
    )

    expect(screen.getByTestId('shared-expense-activity')).toBeInTheDocument()
    expect(
      screen.getByRole('heading', { name: 'Activity' }),
    ).toBeInTheDocument()
    expect(screen.getByText(/Alice created expense Dinner/)).toBeInTheDocument()
    expect(
      screen.getByText(/Alice commented on Dinner: “Bring the receipt\.”/),
    ).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'Open expense' })).toBeNull()
  })

  it('renders nothing when there are no activities', () => {
    const { container } = render(
      <SharedExpenseActivityList
        sharedExpenseId="shared-1"
        currency={null}
        activities={[]}
      />,
    )
    expect(container).toBeEmptyDOMElement()
  })
})
