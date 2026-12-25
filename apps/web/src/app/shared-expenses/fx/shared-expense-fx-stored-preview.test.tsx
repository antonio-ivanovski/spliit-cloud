import { describe, expect, it } from 'vitest'

import { render, screen } from '@/test/test-utils'

import { SharedExpenseFxStoredPreview } from './shared-expense-fx-stored-preview'
import type {
  SharedExpenseFxCurrency,
  SharedExpenseFxParticipant,
  SharedExpenseFxSnapshot,
} from './types'

const usd: SharedExpenseFxCurrency = { currency: '$', currencyCode: 'USD' }
const eur: SharedExpenseFxCurrency = { currency: '€', currencyCode: 'EUR' }
const gbp: SharedExpenseFxCurrency = { currency: '£', currencyCode: 'GBP' }

const participants: SharedExpenseFxParticipant[] = [
  { id: 'alex', name: 'Alex' },
  { id: 'sam', name: 'Sam' },
]

const eurSnapshot: SharedExpenseFxSnapshot = {
  from: usd,
  to: eur,
  rate: 0.92,
  source: 'EXCHANGE',
  lookupDate: '2026-01-15',
  asOfDate: '2026-01-15',
  providerSources: [{ provider: 'frankfurter', base: 'USD', target: 'EUR' }],
}

const gbpSnapshot: SharedExpenseFxSnapshot = {
  from: usd,
  to: gbp,
  rate: 0.8,
  source: 'CUSTOM',
  lookupDate: '2026-01-15',
  asOfDate: '2026-01-15',
}

describe('SharedExpenseFxStoredPreview', () => {
  it('renders stored snapshots and converted legs read-only without live FX controls', () => {
    render(
      <SharedExpenseFxStoredPreview
        snapshots={[eurSnapshot, gbpSnapshot]}
        legs={[
          {
            from: 'sam',
            to: 'alex',
            amount: 3000,
            convertedAmount: 2760,
            destination: eur,
            snapshot: eurSnapshot,
          },
        ]}
        originalCurrency={usd}
        participants={participants}
        currentParticipantId="alex"
      />,
    )

    expect(screen.getByText('Saved exchange rates')).toBeInTheDocument()
    expect(
      screen.getByText(
        'These rates were saved with the expense. No live rate lookup runs.',
      ),
    ).toBeInTheDocument()
    expect(screen.getByText('Sam owes you $30.00')).toBeInTheDocument()
    expect(screen.getByText('€27.60')).toBeInTheDocument()
    expect(screen.getByText('1 USD = 0.92 EUR')).toBeInTheDocument()
    expect(screen.getByText('1 USD = 0.8 GBP')).toBeInTheDocument()
    expect(screen.getByText('Market rate')).toBeInTheDocument()
    expect(screen.getByText('Manual rate')).toBeInTheDocument()
    expect(
      screen.getByRole('link', { name: 'Frankfurter' }),
    ).toBeInTheDocument()
    expect(screen.getAllByText('Rate date 2026-01-15')).toHaveLength(2)
    expect(screen.queryByLabelText(/Manual rate for/)).not.toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: /Reset/ }),
    ).not.toBeInTheDocument()
  })

  it('renders snapshot rates alone and nothing when no stored FX exists', () => {
    const { container, rerender } = render(
      <SharedExpenseFxStoredPreview
        snapshots={[gbpSnapshot]}
        originalCurrency={usd}
        participants={participants}
      />,
    )

    expect(screen.getByText('1 USD = 0.8 GBP')).toBeInTheDocument()
    expect(screen.getByText('Manual rate')).toBeInTheDocument()
    expect(screen.queryByText('Sam owes you $30.00')).not.toBeInTheDocument()

    rerender(
      <SharedExpenseFxStoredPreview
        snapshots={[]}
        originalCurrency={usd}
        participants={participants}
      />,
    )
    expect(container).toBeEmptyDOMElement()
  })
})
