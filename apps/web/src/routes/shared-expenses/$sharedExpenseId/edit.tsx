import { createFileRoute } from '@tanstack/react-router'
import { z } from 'zod'

import { sharedExpenseParamsSchema } from '@/router/schemas'

export const sharedExpenseEditSearchSchema = z.object({
  returnTo: z.literal('/shared-expenses/new').optional().catch(undefined),
})

export const Route = createFileRoute('/shared-expenses/$sharedExpenseId/edit')({
  validateSearch: sharedExpenseEditSearchSchema,
  params: {
    parse: (input) => sharedExpenseParamsSchema.parse(input),
    stringify: (params) => ({
      sharedExpenseId: params.sharedExpenseId,
    }),
  },
})
