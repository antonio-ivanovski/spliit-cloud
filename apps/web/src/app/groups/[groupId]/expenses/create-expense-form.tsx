import { getRouteApi, Link, useNavigate } from '@tanstack/react-router'
import { useRef } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card'
import { Skeleton } from '@/components/ui/skeleton'
import {
  expenseFormCancelLink,
  getGlobalExpensesSearch,
  isActivityReturnTo,
  isGlobalExpensesReturnTo,
} from '@/lib/expense-navigation'
import type { RuntimeFeatureFlags } from '@/lib/featureFlags'
import { isGroupDeletionScheduled } from '@/lib/group-deletion'
import { OfflineWriteError } from '@/lib/offline/write-guard'
import { useExpenseUpdateRecoveryIdentity } from '@/lib/use-expense-update-recovery'
import { useIdempotentCreate } from '@/lib/use-idempotent-create'
import { useOnlineStatus } from '@/lib/use-online-status'
import { trpc } from '@/trpc/client'

import { useIsReadOnlyGroupViewer } from '../current-group-context'
import { useGroupAccessSearch } from '../use-group-access-search'
import { ExpenseForm } from './expense-form/index'
import { useCreateExpenseMutation } from './expense-mutation-hooks'

const createExpenseRouteApi = getRouteApi('/groups/$groupId/expenses/create')

export function CreateExpenseForm({
  groupId,
  runtimeFeatureFlags,
}: {
  groupId: string
  expenseId?: string
  runtimeFeatureFlags: RuntimeFeatureFlags
}) {
  const { t } = useTranslation(undefined, { keyPrefix: 'Expenses' })
  const { t: tGroups } = useTranslation(undefined, { keyPrefix: 'Groups' })
  const { t: tExpenseForm } = useTranslation(undefined, {
    keyPrefix: 'ExpenseForm',
  })
  const access = useGroupAccessSearch()
  const { data: groupData } = trpc.groups.get.useQuery({
    groupId,
    ...access,
  })
  const group = groupData?.group
  const currentLedgerParticipantId =
    groupData?.currentLedgerParticipantId ?? null
  const isReadOnlyGroupViewer = useIsReadOnlyGroupViewer()
  const { mutateAsync: createExpenseMutateAsync } = useCreateExpenseMutation()
  const navigate = useNavigate()
  // Share-target handoff (`?fromShare=1`): the mutation result carries the
  // new expense id so `onSaved` can land directly on its preview.
  const createdExpenseIdRef = useRef<string | null>(null)
  // `ExpenseForm` is shared with the edit route, where calling
  // `useSearch` against the create route would throw.
  const searchParams = createExpenseRouteApi.useSearch()
  // `?fromExpenseId=<id>` arrives from the "Make a copy" button on
  // the edit page; we prefill the form and force today's date.
  const sourceExpenseId = searchParams.fromExpenseId ?? ''
  const updateRecovery = useExpenseUpdateRecoveryIdentity(
    `create:${groupId}:${sourceExpenseId}`,
  )
  const createAttempt = useIdempotentCreate(updateRecovery.restored?.requestId)
  const { data: sourceExpenseData, isFetching: isFetchingSource } =
    trpc.groups.expenses.get.useQuery(
      {
        groupId,
        expenseId: sourceExpenseId,
        ...access,
      },
      { enabled: !!sourceExpenseId },
    )
  const sourceExpense = sourceExpenseData?.expense
  const isOnline = useOnlineStatus()
  const offlineWithData = !isOnline && !!group

  // Cold offline create never initializes an editable form from a
  // stale snapshot. A form already open keeps in-memory values (fieldset
  // disabled, blocker active) with "not saved" status.
  if (!isOnline && !group) {
    return (
      <Card>
        <CardHeader className="hidden sm:flex">
          <CardTitle>{t('create')}</CardTitle>
          <CardDescription>{tGroups('backToExpenses')}</CardDescription>
        </CardHeader>
        <CardContent spacing="standalone" className="flex flex-col gap-3">
          <output className="block text-sm text-muted-foreground">
            This feature needs a connection
          </output>
          <div>
            <Button
              variant="secondary"
              nativeButton={false}
              render={
                <Link to="/groups/$groupId/expenses" params={{ groupId }} />
              }
            >
              {tGroups('backToExpenses')}
            </Button>
          </div>
        </CardContent>
      </Card>
    )
  }

  if (!group) return null

  if (isReadOnlyGroupViewer) {
    return (
      <Card>
        <CardHeader className="hidden sm:flex">
          <CardTitle>{tGroups('pendingInviteeExpenseTitle')}</CardTitle>
          <CardDescription>{t('create')}</CardDescription>
        </CardHeader>
        <CardContent spacing="standalone" className="flex flex-col gap-3">
          <p className="text-sm text-muted-foreground">
            {tGroups(
              isGroupDeletionScheduled(group)
                ? 'deletion.readOnlyNotice'
                : 'pendingInviteeExpenseDescription',
            )}
          </p>
          <div>
            <Button
              variant="secondary"
              nativeButton={false}
              render={
                <Link to="/groups/$groupId/expenses" params={{ groupId }} />
              }
            >
              {tGroups('backToExpenses')}
            </Button>
          </div>
        </CardContent>
      </Card>
    )
  }

  if (group.archived) {
    return (
      <Card>
        <CardHeader className="hidden sm:flex">
          <CardTitle>{tGroups('bannerArchived')}</CardTitle>
          <CardDescription>{t('create')}</CardDescription>
        </CardHeader>
        <CardContent spacing="standalone" className="flex flex-col gap-3">
          <p className="text-sm text-muted-foreground">
            {tGroups('archivedReadOnly')}
          </p>
          <div>
            <Button
              variant="secondary"
              nativeButton={false}
              render={
                <Link to="/groups/$groupId/expenses" params={{ groupId }} />
              }
            >
              {tGroups('backToExpenses')}
            </Button>
          </div>
        </CardContent>
      </Card>
    )
  }

  // Hold the form render until the source expense resolves; `useForm`
  // locks in `defaultValues` on first render.
  if (sourceExpenseId && (isFetchingSource || !sourceExpense)) {
    return (
      <Card>
        <CardHeader className="hidden sm:flex">
          <CardTitle>{t('create')}</CardTitle>
        </CardHeader>
        <CardContent spacing="standalone" className="flex flex-col gap-3">
          <Skeleton className="h-4 w-40" />
          <Skeleton className="h-20 w-full" />
        </CardContent>
      </Card>
    )
  }

  return (
    <>
      {offlineWithData && (
        <output className="mb-4 block rounded-md border border-amber-200 bg-amber-50 px-4 py-2.5 text-sm text-amber-900 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-100">
          Reconnect to make changes — your edits are kept here but not saved.
        </output>
      )}
      <fieldset disabled={offlineWithData} className="min-w-0">
        <ExpenseForm
          updateRecovery={{
            ...updateRecovery,
            metadata: { requestId: createAttempt.getRequestId() },
          }}
          group={group}
          {...(sourceExpense ? { expense: sourceExpense, isCopy: true } : {})}
          searchParams={searchParams}
          cancelLink={expenseFormCancelLink(group.id, searchParams.returnTo)}
          currentLedgerParticipantId={currentLedgerParticipantId}
          heading={
            sourceExpense
              ? tExpenseForm('Expense.createCopy', {
                  title: sourceExpense.title,
                })
              : undefined
          }
          onSubmit={async (expense) => {
            // Explicit offline entry check (fieldset is also disabled): never
            // send the create offline. The guard would also reject.
            if (!isOnline) throw new OfflineWriteError()
            // Persistence only — navigation happens in `onSaved` so a
            // navigation failure is never conflated with a save failure.
            const result = await createAttempt.run((requestId) =>
              createExpenseMutateAsync({ groupId, requestId, expense }),
            )
            if (!result) return 'deferred'
            createdExpenseIdRef.current = result.expenseId
            return 'saved'
          }}
          onSaved={async () => {
            if (searchParams.fromShare === '1' && createdExpenseIdRef.current) {
              await navigate({
                to: '/groups/$groupId/expenses/$expenseId',
                params: {
                  groupId: group.id,
                  expenseId: createdExpenseIdRef.current,
                },
                replace: true,
                resetScroll: false,
              })
              return
            }
            if (isGlobalExpensesReturnTo(searchParams.returnTo)) {
              await navigate({
                to: '/expenses',
                search: getGlobalExpensesSearch(searchParams.returnTo) as never,
                replace: true,
              })
            } else if (isActivityReturnTo(searchParams.returnTo)) {
              await navigate({
                to: '/groups/$groupId/activity',
                params: { groupId: group.id },
                replace: true,
                resetScroll: false,
              })
            } else {
              await navigate({
                to: '/groups/$groupId/expenses',
                params: { groupId: group.id },
                replace: true,
              })
            }
          }}
          runtimeFeatureFlags={runtimeFeatureFlags}
        />
      </fieldset>
    </>
  )
}
