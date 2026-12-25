import { createFileRoute } from '@tanstack/react-router'

import { sharedExpenseParamsSchema } from '@/router/schemas'

export const Route = createFileRoute('/shared-expenses/$sharedExpenseId/')({
  params: {
    parse: (input) => sharedExpenseParamsSchema.parse(input),
    stringify: (params) => ({
      sharedExpenseId: params.sharedExpenseId,
    }),
  },
})
