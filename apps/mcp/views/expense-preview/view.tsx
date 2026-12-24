import {
  Image,
  useCallTool,
  useOpenExternal,
  useToolContext,
} from 'mcp-use/react'
import { useMemo, useState } from 'react'

import {
  createExpenseOutputSchema,
  expensePreviewMetadataSchema,
  prepareExpenseOutputSchema,
} from '../../schemas'

import './styles.css'

function initials(name: string) {
  return name
    .split(/\s+/)
    .slice(0, 2)
    .map((part) => part[0])
    .join('')
    .toUpperCase()
}

function UnavailablePreview() {
  return (
    <main
      className="expense-card unavailable-card"
      aria-label="Expense preview"
    >
      <div role="alert">
        <strong>Preview unavailable</strong>
        <p>
          This expense preview could not be loaded. Ask the assistant for a
          fresh one.
        </p>
      </div>
    </main>
  )
}

export function ExpensePreview() {
  const tool = useToolContext<'prepare-expense'>()
  const createTool = useCallTool('create-expense')
  const openExternal = useOpenExternal()
  const [created, setCreated] = useState<{
    expenseId: string
    expenseUrl: string
  } | null>(null)

  const toolOutput = tool.status === 'ready' ? tool.toolOutput : undefined
  const props = useMemo(() => {
    if (toolOutput === undefined) return null
    const result = prepareExpenseOutputSchema.safeParse(toolOutput)
    return result.success ? result.data : null
  }, [toolOutput])
  const meta = tool.status === 'ready' ? tool.meta : undefined
  const confirmation = useMemo(
    () => (meta ? expensePreviewMetadataSchema.safeParse(meta) : null),
    [meta],
  )
  const confirmationToken = confirmation?.success
    ? confirmation.data.confirmationToken
    : undefined

  const preview = props?.preview
  const formatter = useMemo(() => {
    if (!preview) return null
    const code = preview.expenseCurrency.code
    return code
      ? new Intl.NumberFormat(undefined, {
          style: 'currency',
          currency: code,
        })
      : null
  }, [preview])

  const ledgerFormatter = useMemo(() => {
    const conversion = preview?.conversion
    if (!conversion?.ledgerCurrencyCode) return null
    return new Intl.NumberFormat(undefined, {
      style: 'currency',
      currency: conversion.ledgerCurrencyCode,
    })
  }, [preview?.conversion])

  const shareFormatter = useMemo(
    () =>
      new Intl.NumberFormat(undefined, {
        maximumFractionDigits: 2,
        minimumFractionDigits: 0,
        useGrouping: false,
      }),
    [],
  )

  if (tool.status === 'pending') {
    return (
      <main className="expense-card skeleton" aria-busy="true">
        <div className="skeleton-line short" />
        <div className="skeleton-line amount" />
        <div className="skeleton-line" />
      </main>
    )
  }

  if (!preview) return <UnavailablePreview />

  const displayAmount = formatter
    ? formatter.format(
        preview.amountMinor / 10 ** preview.expenseCurrency.decimalDigits,
      )
    : `${preview.amount} ${preview.expenseCurrency.symbol}`
  const formatMinor = (minor: number) =>
    formatter
      ? formatter.format(minor / 10 ** preview.expenseCurrency.decimalDigits)
      : `${minor / 10 ** preview.expenseCurrency.decimalDigits} ${preview.expenseCurrency.symbol}`
  const ledgerAmount = preview.conversion
    ? ledgerFormatter
      ? ledgerFormatter.format(
          preview.conversion.ledgerAmountMinor /
            10 ** preview.conversion.ledgerDecimalDigits,
        )
      : `${preview.conversion.ledgerAmountMinor / 10 ** preview.conversion.ledgerDecimalDigits} ${preview.conversion.ledgerCurrencySymbol}`
    : null
  const splitValue = (mode: string, shares: number) => {
    if (mode === 'BY_PERCENTAGE') return `${shares / 100}%`
    if (mode === 'BY_AMOUNT' || mode === 'ITEMIZED') {
      return formatMinor(shares)
    }
    if (mode === 'BY_SHARES') {
      // Preview transport keeps stored fixed units (100 = 1 displayed
      // share); divide only here for display.
      const display = shares / 100
      return `${shareFormatter.format(display)} ${display === 1 ? 'share' : 'shares'}`
    }
    return 'Equal'
  }
  const splitLabel = preview.split.mode
    .replace('BY_', '')
    .toLowerCase()
    .replace(/^./, (letter) => letter.toUpperCase())

  async function create() {
    if (!confirmationToken) return
    try {
      const result = await createTool.callTool({ confirmationToken })
      const parsed = createExpenseOutputSchema.safeParse(
        result.structuredContent,
      )
      if (parsed.success) {
        setCreated({
          expenseId: parsed.data.expenseId,
          expenseUrl: parsed.data.expenseUrl,
        })
      }
    } catch {
      // useCallTool exposes the failure through createTool.error.
    }
  }

  const createError = createTool.error
  const isCreating = createTool.isPending

  return (
    <main className="expense-card" aria-label="Expense preview">
      <header className="card-header">
        <div className="brand-lockup">
          <span className="logo-frame">
            <Image src="/icon.svg" alt="Spliit Cloud logo" />
          </span>
          <div className="title-lockup">
            <p className="eyebrow">Ready to add in {preview.group.name}</p>
            <h1>{preview.title}</h1>
          </div>
        </div>
        <span className="preview-badge">Preview</span>
      </header>

      <div className="amount-block">
        <div>
          <strong>{displayAmount}</strong>
          {ledgerAmount && (
            <span className="converted-amount">
              {ledgerAmount} in group currency
            </span>
          )}
        </div>
        <span className="expense-date">{preview.date}</span>
      </div>

      {preview.defaults.length > 0 && (
        <div className="defaults" aria-label="Defaults used">
          <div className="defaults-heading">
            <span className="defaults-check" aria-hidden="true">
              ✓
            </span>
            <strong>Defaults applied</strong>
          </div>
          <dl>
            {preview.defaults.map((item) => (
              <div key={item.field}>
                <dt>{item.label}</dt>
                <dd>{item.value}</dd>
              </div>
            ))}
          </dl>
        </div>
      )}

      {preview.items.length > 0 && (
        <section className="items-section" aria-labelledby="items-title">
          <div className="section-heading">
            <h2 id="items-title">Items</h2>
            <span>
              {preview.items.length}{' '}
              {preview.items.length === 1 ? 'line' : 'lines'}
            </span>
          </div>
          <div className="item-list">
            {preview.items.map((item) => (
              <article className="expense-item" key={item.lineId}>
                <div className="item-primary">
                  <div>
                    <strong>{item.title}</strong>
                    <span>
                      {item.quantity} × {formatMinor(item.unitPriceMinor)}
                    </span>
                  </div>
                  <strong>{formatMinor(item.amountMinor)}</strong>
                </div>
                <div className="item-allocations">
                  {item.split.participants.map((person) => (
                    <span key={person.participantId}>
                      {person.name}
                      <b>{splitValue(item.split.mode, person.shares)}</b>
                    </span>
                  ))}
                </div>
              </article>
            ))}
            {preview.remainder && (
              <article className="expense-item remainder-item">
                <div className="item-primary">
                  <div>
                    <strong>Tax, tip &amp; remainder</strong>
                    <span>Difference from item subtotals</span>
                  </div>
                  <strong>{formatMinor(preview.remainder.amountMinor)}</strong>
                </div>
                <div className="item-allocations">
                  {preview.remainder.split.participants.map((person) => (
                    <span key={person.participantId}>
                      {person.name}
                      <b>
                        {splitValue(
                          preview.remainder!.split.mode,
                          person.shares,
                        )}
                      </b>
                    </span>
                  ))}
                </div>
              </article>
            )}
          </div>
        </section>
      )}

      <section className="details-grid">
        <div>
          <h2>Paid by</h2>
          {preview.paidBy.map((person) => (
            <div className="person" key={person.participantId}>
              <span className="avatar" aria-hidden="true">
                {initials(person.name)}
              </span>
              <span className="person-name">{person.name}</span>
              <span className="allocation">{formatMinor(person.shares)}</span>
            </div>
          ))}
        </div>
        <div>
          <h2>Split {splitLabel}</h2>
          {preview.split.participants.map((person) => (
            <div className="person" key={person.participantId}>
              <span className="avatar secondary" aria-hidden="true">
                {initials(person.name)}
              </span>
              <span className="person-name">{person.name}</span>
              <span className="allocation">
                {splitValue(preview.split.mode, person.shares)}
              </span>
            </div>
          ))}
        </div>
      </section>

      <dl className="metadata">
        <div>
          <dt>Category</dt>
          <dd>{preview.category}</dd>
        </div>
        {preview.notes && (
          <div>
            <dt>Notes</dt>
            <dd>{preview.notes}</dd>
          </div>
        )}
      </dl>

      <footer>
        {created ? (
          <output className="success">
            <div>
              <strong>Expense created</strong>
              <span>ID {created.expenseId}</span>
            </div>
            <button
              type="button"
              className="open-link"
              onClick={() => void openExternal({ url: created.expenseUrl })}
            >
              Open in Spliit Cloud
            </button>
          </output>
        ) : (
          <>
            {!confirmationToken && (
              <p className="error" role="alert">
                This preview can no longer be confirmed. Ask the assistant for a
                fresh one.
              </p>
            )}
            {createError && (
              <p className="error" role="alert">
                {(createError instanceof Error
                  ? createError.message
                  : 'The request failed'
                )
                  .toLowerCase()
                  .includes('expired')
                  ? 'This preview expired. Ask the assistant for a fresh one.'
                  : 'The expense was not created. Your preview is unchanged; you can retry.'}
              </p>
            )}
            <button
              type="button"
              className="create-button"
              disabled={isCreating || !confirmationToken}
              onClick={() => void create()}
            >
              {isCreating ? 'Creating…' : 'Create expense'}
            </button>
            <p className="confirmation-copy">
              This creates exactly what is shown above. To make corrections, ask
              the assistant for a new preview.
            </p>
          </>
        )}
      </footer>
    </main>
  )
}

export default ExpensePreview
