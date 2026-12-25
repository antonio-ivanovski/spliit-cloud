import { createFileRoute } from '@tanstack/react-router'
import { z } from 'zod'

const sharedExpensesSearchSchema = z.object({
  q: z.string().optional().catch(undefined),
})

export const Route = createFileRoute('/shared-expenses/')({
  validateSearch: sharedExpensesSearchSchema,
})
