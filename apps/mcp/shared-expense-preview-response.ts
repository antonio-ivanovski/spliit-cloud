import type {
  SharedExpenseDeletePreview,
  SharedExpensePreview,
} from './schemas'

function money(amount: string, currency: string) {
  return `${amount} ${currency}`
}

export function createSharedExpensePreviewResult(input: {
  preview: SharedExpensePreview
  summary?: string
  confirmationToken: string
  webUrl: string
}) {
  const { preview } = input
  const currency =
    preview.expenseCurrency.code ?? preview.expenseCurrency.symbol
  const confirmationTool =
    preview.operation === 'update'
      ? 'update-shared-expense'
      : 'create-shared-expense'
  const participants = preview.split.participants
    .map((person) => person.name)
    .join(', ')
  const payers = preview.paidBy.map((person) => person.name).join(', ')
  const defaults =
    preview.defaults.length > 0
      ? ` Defaults used: ${preview.defaults
          .map(({ label, value }) => `${label}: ${value}`)
          .join('; ')}.`
      : ''
  const text = [
    `Preview only. ${input.summary ?? `${preview.operation === 'update' ? 'Update' : 'Create'} shared expense ${preview.title}: ${money(preview.amount, currency)} with ${participants}, paid by ${payers}, split ${preview.split.mode}, dated ${preview.date}.`}${defaults}`,
    `Show this preview and obtain explicit user approval before committing with ${confirmationTool}. Never display the confirmation token. To change any field, prepare a fresh preview.`,
  ].join(' ')
  const structuredContent = {
    preview,
    confirmationToken: input.confirmationToken,
  }
  const normalizedText = `${text}\n\n${JSON.stringify(structuredContent, null, 2)}`
  return {
    structuredContent,
    content: [{ type: 'text' as const, text: normalizedText }],
  }
}

export function createSharedExpenseDeletePreviewResult(input: {
  preview: SharedExpenseDeletePreview
  confirmationToken: string
}) {
  const { preview } = input
  const currency = preview.currencyCode ?? preview.currency
  const text = [
    preview.isDraft
      ? `Preview only. Delete draft shared expense with ${preview.participants.map((participant) => participant.name).join(', ')}.`
      : `Preview only. Delete shared expense ${preview.title ?? 'Untitled'}: ${preview.amount ?? '0'} ${currency} with ${preview.participants.map((participant) => participant.name).join(', ')}.`,
    'Show this summary and obtain explicit user approval before committing with delete-shared-expense. Never display the confirmation token.',
  ].join(' ')
  const structuredContent = {
    preview,
    confirmationToken: input.confirmationToken,
  }
  return {
    structuredContent,
    content: [
      {
        type: 'text' as const,
        text: `${text}\n\n${JSON.stringify(structuredContent, null, 2)}`,
      },
    ],
  }
}
