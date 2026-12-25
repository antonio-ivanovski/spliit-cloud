import { createTRPCRouter } from '../../init'
import { sharedExpenseCommentsRouter } from './comments'
import {
  confirmSharedExpenseProcedure,
  createSharedExpenseProcedure,
} from './create.procedure'
import {
  confirmDeleteSharedExpenseProcedure,
  deleteSharedExpenseProcedure,
} from './delete.procedure'
import { deleteSharedExpenseDraftProcedure } from './deleteDraft.procedure'
import { listShareableFriendsProcedure } from './friends.procedure'
import { getSharedExpenseProcedure } from './get.procedure'
import { listSharedExpensesProcedure } from './list.procedure'
import { listSharedExpensesForFriendProcedure } from './listForFriend.procedure'
import { sharedExpenseParticipantsRouter } from './participants'
import {
  prepareDeleteSharedExpenseProcedure,
  prepareSharedExpenseProcedure,
  reviewSharedExpenseProcedure,
} from './prepare.procedure'
import { previewSharedExpenseFxProcedure } from './previewFx.procedure'
import { sharedExpenseRecurrenceRouter } from './recurrence'
import { settlementAwarenessProcedure } from './settlementAwareness.procedure'
import { startSharedExpenseDraftProcedure } from './startDraft.procedure'
import {
  confirmUpdateSharedExpenseProcedure,
  updateSharedExpenseProcedure,
} from './update.procedure'

export const sharedExpensesRouter = createTRPCRouter({
  friends: listShareableFriendsProcedure,
  startDraft: startSharedExpenseDraftProcedure,
  get: getSharedExpenseProcedure,
  create: createSharedExpenseProcedure,
  update: updateSharedExpenseProcedure,
  delete: deleteSharedExpenseProcedure,
  deleteDraft: deleteSharedExpenseDraftProcedure,
  list: listSharedExpensesProcedure,
  listForFriend: listSharedExpensesForFriendProcedure,
  prepare: prepareSharedExpenseProcedure,
  previewFx: previewSharedExpenseFxProcedure,
  prepareDelete: prepareDeleteSharedExpenseProcedure,
  review: reviewSharedExpenseProcedure,
  confirmCreate: confirmSharedExpenseProcedure,
  confirmUpdate: confirmUpdateSharedExpenseProcedure,
  confirmDelete: confirmDeleteSharedExpenseProcedure,
  comments: sharedExpenseCommentsRouter,
  participants: sharedExpenseParticipantsRouter,
  recurrence: sharedExpenseRecurrenceRouter,
  settlementAwareness: settlementAwarenessProcedure,
})
