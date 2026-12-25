import { describe, expect, it, vi } from 'vitest'

import { SettlementViewSelector } from '@/app/groups/[groupId]/balances/settlement-view-selector'
import { render, screen } from '@/test/test-utils'

describe('SettlementViewSelector', () => {
  it('renders simplified and direct options and reports the selection', async () => {
    const onChange = vi.fn()
    const { user } = render(
      <SettlementViewSelector value="simplified" onChange={onChange} />,
    )

    expect(
      screen.getByRole('radiogroup', {
        name: 'Choose how balances are settled',
      }),
    ).toBeInTheDocument()
    expect(screen.getByRole('radio', { name: /^Simplified/ })).toBeChecked()
    expect(screen.getByRole('radio', { name: /^Direct/ })).not.toBeChecked()

    await user.click(screen.getByRole('radio', { name: /^Direct/ }))

    expect(onChange).toHaveBeenCalledWith('direct')
  })
})
