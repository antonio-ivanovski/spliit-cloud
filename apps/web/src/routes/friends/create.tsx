import { createFileRoute } from '@tanstack/react-router'
import { z } from 'zod'

const friendCreateSearchSchema = z.object({
  returnTo: z.literal('/shared-expenses/new').optional().catch(undefined),
})

export const Route = createFileRoute('/friends/create')({
  validateSearch: friendCreateSearchSchema,
})
