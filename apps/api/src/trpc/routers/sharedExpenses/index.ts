import { createTRPCRouter } from '../../init'
import { sharedExpenseCommentsRouter } from './comments'
import { createSharedExpenseProcedure } from './create.procedure'
import { deleteSharedExpenseProcedure } from './delete.procedure'
import { deleteSharedExpenseDraftProcedure } from './deleteDraft.procedure'
import { listShareableFriendsProcedure } from './friends.procedure'
import { getSharedExpenseProcedure } from './get.procedure'
import { listSharedExpensesForFriendProcedure } from './listForFriend.procedure'
import { startSharedExpenseDraftProcedure } from './startDraft.procedure'
import { updateSharedExpenseProcedure } from './update.procedure'

export const sharedExpensesRouter = createTRPCRouter({
  friends: listShareableFriendsProcedure,
  startDraft: startSharedExpenseDraftProcedure,
  get: getSharedExpenseProcedure,
  create: createSharedExpenseProcedure,
  update: updateSharedExpenseProcedure,
  delete: deleteSharedExpenseProcedure,
  deleteDraft: deleteSharedExpenseDraftProcedure,
  listForFriend: listSharedExpensesForFriendProcedure,
  comments: sharedExpenseCommentsRouter,
})
