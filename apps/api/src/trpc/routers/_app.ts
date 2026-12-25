import type { inferRouterOutputs } from '@trpc/server'

import { createTRPCRouter } from '../init'
import { accountRouter } from './account'
import { aiRouter } from './ai'
import { announcementsRouter } from './announcements'
import { assistantRouter } from './assistant'
import { currencyRouter } from './currency'
import { globalExpensesRouter } from './expenses'
import { featuresRouter } from './features'
import { friendsRouter } from './friends'
import { groupsRouter } from './groups'
import { invitationsRouter } from './invitations'
import { notificationsRouter } from './notifications'
import { overviewRouter } from './overview'
import { sharedExpenseImportRouter } from './sharedExpenseImport'
import { sharedExpensesRouter } from './sharedExpenses'
import { uploadsRouter } from './uploads'
import { webhooksRouter } from './webhooks'

export const appRouter = createTRPCRouter({
  account: accountRouter,
  announcements: announcementsRouter,
  ai: aiRouter,
  assistant: assistantRouter,
  currency: currencyRouter,
  groups: groupsRouter,
  expenses: globalExpensesRouter,
  features: featuresRouter,
  friends: friendsRouter,
  invitations: invitationsRouter,
  notifications: notificationsRouter,
  overview: overviewRouter,
  sharedExpenseImport: sharedExpenseImportRouter,
  sharedExpenses: sharedExpensesRouter,
  uploads: uploadsRouter,
  webhooks: webhooksRouter,
})

export type AppRouter = typeof appRouter
export type AppRouterOutput = inferRouterOutputs<AppRouter>
