import { z } from 'zod'

import {
  recurrenceConfigSchema,
  RecurringExpenseSeriesStatus,
  timeZoneSchema,
} from '@spliit/domain'

const sharedExpenseRecurrenceStatusSchema = z.enum([
  RecurringExpenseSeriesStatus.ACTIVE,
  RecurringExpenseSeriesStatus.PAUSED,
  RecurringExpenseSeriesStatus.COMPLETED,
  RecurringExpenseSeriesStatus.CANCELLED,
])

export const sharedExpenseRecurrenceViewSchema = z.object({
  id: z.string(),
  status: sharedExpenseRecurrenceStatusSchema,
  config: recurrenceConfigSchema,
  timeZone: timeZoneSchema,
  anchorTimeMinutes: z.number().int().min(0).max(1439),
  anchorDate: z.date(),
  anchorSequence: z.number().int().positive(),
  nextOccurrenceDate: z.date(),
  nextOccurrenceOrdinal: z.number().int().positive(),
  occurrencesCreated: z.number().int().nonnegative(),
  creatorAccountId: z.string().nullable(),
  version: z.number().int().positive(),
  templateVersion: z.number().int().positive(),
  canManage: z.boolean(),
  canPause: z.boolean(),
  canResume: z.boolean(),
  canCancel: z.boolean(),
})

export const sharedExpenseRecurrenceStateOutputSchema = z.object({
  sharedExpenseId: z.string(),
  canManage: z.boolean(),
  recurrence: sharedExpenseRecurrenceViewSchema.nullable(),
})

export const getSharedExpenseRecurrenceOutputSchema =
  sharedExpenseRecurrenceStateOutputSchema

export const setSharedExpenseRecurrenceOutputSchema =
  sharedExpenseRecurrenceStateOutputSchema

export const pauseSharedExpenseRecurrenceOutputSchema =
  sharedExpenseRecurrenceStateOutputSchema

export const resumeSharedExpenseRecurrenceOutputSchema =
  sharedExpenseRecurrenceStateOutputSchema

export const cancelSharedExpenseRecurrenceOutputSchema =
  sharedExpenseRecurrenceStateOutputSchema
