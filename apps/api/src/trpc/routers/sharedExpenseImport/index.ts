import { createTRPCRouter } from '../../init'
import {
  importSharedExpenseFileProcedure,
  previewSharedExpenseImportDuplicatesProcedure,
} from './import.procedure'

export const sharedExpenseImportRouter = createTRPCRouter({
  previewDuplicates: previewSharedExpenseImportDuplicatesProcedure,
  importCsv: importSharedExpenseFileProcedure,
})
