import { createLazyFileRoute, getRouteApi } from '@tanstack/react-router'

import { SharedExpenseFormPage } from '@/app/shared-expenses/edit/shared-expense-form-page'
import { PageShell } from '@/components/layout/page-shell'
import { RequireAuth } from '@/components/require-auth'
import { Skeleton } from '@/components/ui/skeleton'
import { useEffectiveRuntimeFeatureFlags } from '@/lib/effective-runtime-feature-flags'

const sharedExpenseEditRouteApi = getRouteApi(
  '/shared-expenses/$sharedExpenseId/edit',
)

function SharedExpenseEditRoute() {
  const { sharedExpenseId } = sharedExpenseEditRouteApi.useParams()
  const { flags, isLoading } = useEffectiveRuntimeFeatureFlags()
  return (
    <RequireAuth>
      <PageShell className="flex-col gap-3 overflow-x-hidden py-4 sm:gap-6 sm:py-6">
        <div className="flex w-full flex-col gap-6">
          {isLoading ? (
            <div className="flex flex-col gap-4" aria-busy="true">
              <Skeleton className="h-12 w-full" />
              <Skeleton className="h-48 w-full" />
            </div>
          ) : (
            <SharedExpenseFormPage
              sharedExpenseId={sharedExpenseId}
              runtimeFeatureFlags={flags}
            />
          )}
        </div>
      </PageShell>
    </RequireAuth>
  )
}

export const Route = createLazyFileRoute(
  '/shared-expenses/$sharedExpenseId/edit',
)({
  component: SharedExpenseEditRoute,
})
