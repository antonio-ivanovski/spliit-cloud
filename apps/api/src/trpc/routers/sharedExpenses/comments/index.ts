import { createTRPCRouter } from '../../../init'
import { createSharedExpenseCommentProcedure } from './create.procedure'
import { deleteSharedExpenseCommentProcedure } from './delete.procedure'
import { listSharedExpenseCommentsProcedure } from './list.procedure'

export const sharedExpenseCommentsRouter = createTRPCRouter({
  list: listSharedExpenseCommentsProcedure,
  create: createSharedExpenseCommentProcedure,
  delete: deleteSharedExpenseCommentProcedure,
})
