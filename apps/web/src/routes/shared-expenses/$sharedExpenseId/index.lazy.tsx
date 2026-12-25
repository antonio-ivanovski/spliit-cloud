import { createLazyFileRoute, getRouteApi } from '@tanstack/react-router'

import { SharedExpenseDetail } from '@/app/shared-expenses/detail/shared-expense-detail'
import { PageShell } from '@/components/layout/page-shell'
import { RequireAuth } from '@/components/require-auth'

const sharedExpenseRouteApi = getRouteApi('/shared-expenses/$sharedExpenseId/')

function SharedExpenseDetailRoute() {
  const { sharedExpenseId } = sharedExpenseRouteApi.useParams()
  return (
    <RequireAuth>
      <PageShell className="flex-col gap-3 overflow-x-hidden py-4 sm:gap-6 sm:py-6">
        <div className="flex w-full flex-col gap-6">
          <SharedExpenseDetail sharedExpenseId={sharedExpenseId} />
        </div>
      </PageShell>
    </RequireAuth>
  )
}

export const Route = createLazyFileRoute('/shared-expenses/$sharedExpenseId/')({
  component: SharedExpenseDetailRoute,
})
