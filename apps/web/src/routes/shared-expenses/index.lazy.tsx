import { createLazyFileRoute } from '@tanstack/react-router'

import { AllSharedExpensesPage } from '@/app/shared-expenses/all-shared-expenses'
import { PageShell } from '@/components/layout/page-shell'
import { RequireAuth } from '@/components/require-auth'

function AllSharedExpensesRoute() {
  return (
    <RequireAuth>
      <PageShell className="flex-col gap-4 overflow-x-hidden py-4 sm:gap-6 sm:py-6">
        <AllSharedExpensesPage />
      </PageShell>
    </RequireAuth>
  )
}

export const Route = createLazyFileRoute('/shared-expenses/')({
  component: AllSharedExpensesRoute,
})
