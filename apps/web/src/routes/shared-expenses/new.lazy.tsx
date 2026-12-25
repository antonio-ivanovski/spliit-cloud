import { createLazyFileRoute } from '@tanstack/react-router'

import { NewSharedExpense } from '@/app/shared-expenses/new/new-shared-expense'
import { PageShell } from '@/components/layout/page-shell'
import { RequireAuth } from '@/components/require-auth'

function NewSharedExpenseRoute() {
  return (
    <RequireAuth>
      <PageShell className="flex-col gap-3 overflow-x-hidden py-4 sm:gap-6 sm:py-6">
        <div className="flex w-full flex-col gap-6">
          <NewSharedExpense />
        </div>
      </PageShell>
    </RequireAuth>
  )
}

export const Route = createLazyFileRoute('/shared-expenses/new')({
  component: NewSharedExpenseRoute,
})
