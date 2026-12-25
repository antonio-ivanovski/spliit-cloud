import { createTRPCRouter } from '../../../init'
import { cancelSharedExpenseRecurrenceProcedure } from './cancel.procedure'
import { getSharedExpenseRecurrenceProcedure } from './get.procedure'
import { pauseSharedExpenseRecurrenceProcedure } from './pause.procedure'
import { resumeSharedExpenseRecurrenceProcedure } from './resume.procedure'
import { setSharedExpenseRecurrenceProcedure } from './set.procedure'

export const sharedExpenseRecurrenceRouter = createTRPCRouter({
  get: getSharedExpenseRecurrenceProcedure,
  set: setSharedExpenseRecurrenceProcedure,
  pause: pauseSharedExpenseRecurrenceProcedure,
  resume: resumeSharedExpenseRecurrenceProcedure,
  cancel: cancelSharedExpenseRecurrenceProcedure,
})
