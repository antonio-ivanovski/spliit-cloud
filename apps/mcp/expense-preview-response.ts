import {
  expensePreviewMetadataSchema,
  prepareExpenseOutputSchema,
  type ExpensePreview,
} from './schemas'

export function createExpensePreviewResult(input: {
  preview: ExpensePreview
  confirmationToken: string
  supportsViews: boolean
  webUrl: string
}) {
  const props = prepareExpenseOutputSchema.parse({
    preview: input.preview,
    expenseUrlBase: `${input.webUrl}/groups/${input.preview.group.id}/expenses`,
  })
  const metadata = expensePreviewMetadataSchema.parse({
    confirmationToken: input.confirmationToken,
  })
  const payerSummary = input.preview.paidBy
    .map((payer) => payer.name)
    .join(', ')
  const defaults =
    input.preview.defaults.length > 0
      ? ` Defaults used: ${input.preview.defaults
          .map(({ label, value }) => `${label}: ${value}`)
          .join('; ')}.`
      : ''
  const itemSummary = input.preview.items.length
    ? ` It contains ${input.preview.items.length} itemized line ${input.preview.items.length === 1 ? 'item' : 'items'}${input.preview.remainder ? ' plus a proportional or explicit remainder allocation' : ''}.`
    : ''

  const instruction = input.supportsViews
    ? 'Review the card and press Create expense to confirm.'
    : 'Show this preview and obtain approval via chat or the host form before committing with create-expense. Never display the confirmation token.'
  const structuredContent = input.supportsViews
    ? props
    : { ...props, ...metadata }
  const summary = `Preview only. ${input.preview.title}: ${input.preview.amount} ${input.preview.expenseCurrency.code ?? input.preview.expenseCurrency.symbol} in ${input.preview.group.name}, paid by ${payerSummary}, split ${input.preview.split.mode} among ${input.preview.split.participants.map((p) => p.name).join(', ')}, dated ${input.preview.date}.${itemSummary}${defaults} ${instruction}`
  return {
    structuredContent,
    ...(input.supportsViews ? { _meta: metadata } : {}),
    content: [
      {
        type: 'text' as const,
        // Hosts such as Gemini Connected Apps only forward Content text and
        // currently omit structuredContent, so include the non-view payload
        // there as JSON; otherwise the model cannot read the sealed token.
        text: input.supportsViews
          ? summary
          : `${summary}\n\n${JSON.stringify(structuredContent, null, 2)}`,
      },
    ],
  }
}
