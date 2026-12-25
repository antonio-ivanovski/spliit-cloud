import { z } from 'zod'

const sharedExpenseImportMatchSchema = z.object({
  key: z.string().min(1),
  kind: z.enum(['EXACT_IMPORT', 'EXISTING_SHARED_EXPENSE', 'CURRENT_FILE']),
  expenseId: z.string().nullable(),
  sourceRowId: z.string().nullable(),
  title: z.string().nullable(),
  expenseDate: z.string().nullable(),
  amount: z.number().int().nullable(),
  currency: z.string().nullable(),
})

export const sharedExpenseImportDuplicatesOutputSchema = z.object({
  rows: z.array(
    z.object({
      rowId: z.string().min(1),
      rowNumber: z.number().int().positive(),
      matches: z.array(sharedExpenseImportMatchSchema),
    }),
  ),
})

export const sharedExpenseImportOutputSchema = z.object({
  importedCount: z.number().int().min(0),
  expenses: z.array(
    z.object({
      rowId: z.string().min(1),
      rowNumber: z.number().int().positive(),
      sharedExpenseId: z.string().min(1),
      expenseId: z.string().min(1),
      ledgerId: z.string().min(1),
      currency: z.string().min(1),
      currencyCode: z.string().nullable(),
      friendGroupIds: z.array(z.string().min(1)),
    }),
  ),
})
