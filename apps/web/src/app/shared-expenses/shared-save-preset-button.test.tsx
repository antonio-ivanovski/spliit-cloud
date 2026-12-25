import { beforeEach, describe, expect, it, vi } from 'vitest'

import { render, screen, waitFor, within } from '@/test/test-utils'
import { getCurrencyFromGroup } from '@spliit/domain'

import { buildSharedExpenseGroup } from './shared-expense-group'
import type { SharedExpenseDetails } from './shared-expense-group'
import { SharedSavePresetButton } from './shared-save-preset-button'
import { readSharedSplitPresets } from './shared-split-presets'

const usd = getCurrencyFromGroup({ currency: '$', currencyCode: 'USD' })

function sharedExpense(): SharedExpenseDetails {
  return {
    id: 'shared-1',
    ledgerId: 'ledger-1',
    expenseId: null,
    currency: '$',
    currencyCode: 'USD',
    createdByAccountId: 'acct-alex',
    isDraft: true,
    canEdit: true,
    canDelete: true,
    fxSnapshots: [],
    participants: [
      {
        id: 'lp-alex',
        accountId: 'acct-alex',
        name: 'Alex',
        image: null,
        removed: false,
        pending: false,
      },
      {
        id: 'lp-sam',
        accountId: 'acct-sam',
        name: 'Sam',
        image: null,
        removed: false,
        pending: false,
      },
    ],
    expense: null,
    activities: [],
  }
}

beforeEach(() => {
  window.localStorage.clear()
})

describe('SharedSavePresetButton', () => {
  it('saves a personal shared preset with stable identities and notifies the form', async () => {
    const group = buildSharedExpenseGroup(sharedExpense())
    const onRecordsChanged = vi.fn()
    const onSaved = vi.fn()
    const { user } = render(
      <SharedSavePresetButton
        group={group}
        groupCurrency={usd}
        target="PAID_FOR"
        splitMode="BY_PERCENTAGE"
        paidFor={[
          { participant: 'lp-alex', shares: 60 },
          { participant: 'lp-sam', shares: 40 },
        ]}
        persistence={{ accountId: 'acct-alex', onRecordsChanged }}
        onSaved={onSaved}
      />,
    )

    await user.click(screen.getByRole('button', { name: 'Save as preset' }))
    const dialog = await screen.findByRole('dialog')
    await user.type(within(dialog).getByRole('textbox'), 'Trips')
    await user.click(
      within(dialog).getByRole('button', { name: 'Save as preset' }),
    )

    await waitFor(() => expect(onRecordsChanged).toHaveBeenCalledTimes(1))
    expect(onSaved).toHaveBeenCalled()
    expect(readSharedSplitPresets('acct-alex')).toEqual([
      expect.objectContaining({
        ownerAccountId: 'acct-alex',
        name: 'Trips',
        target: 'PAID_FOR',
        splitMode: 'BY_PERCENTAGE',
        participants: [
          { identity: 'account:acct-alex', name: 'Alex', shares: 6000 },
          { identity: 'account:acct-sam', name: 'Sam', shares: 4000 },
        ],
      }),
    ])
  })
})
