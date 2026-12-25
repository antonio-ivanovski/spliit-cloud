import { useQueryClient } from '@tanstack/react-query'
import {
  Link,
  useBlocker,
  useLocation,
  useNavigate,
} from '@tanstack/react-router'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { ExpenseForm } from '@/app/groups/[groupId]/expenses/expense-form/index'
import { ExpenseVersionConflictDialog } from '@/app/groups/[groupId]/expenses/expense-version-conflict-dialog'
import { NotFoundPage } from '@/components/not-found-page'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Skeleton } from '@/components/ui/skeleton'
import { useToast } from '@/components/ui/use-toast'
import type { ExpenseCancelLink } from '@/lib/expense-navigation'
import type { RuntimeFeatureFlags } from '@/lib/featureFlags'
import {
  isOfflineWriteError,
  notifyOfflineWriteBlocked,
  OfflineWriteError,
} from '@/lib/offline/write-guard'
import { useCurrentAccount } from '@/lib/use-current-account'
import { useIdempotentCreate } from '@/lib/use-idempotent-create'
import { useOnlineStatus } from '@/lib/use-online-status'
import { trpc } from '@/trpc/client'

import {
  clearCachedSharedExpense,
  isSharedExpenseNotFoundError,
} from '../shared-expense-cache'
import {
  clearSharedExpenseDuplicateDraft,
  readSharedExpenseDuplicateDraft,
} from '../shared-expense-duplicate'
import { buildSharedExpenseGroup } from '../shared-expense-group'

type SaveError = {
  message: string
  data?: { code?: string } | null
}

export function SharedExpenseFormPage({
  sharedExpenseId,
  runtimeFeatureFlags,
}: {
  sharedExpenseId: string
  runtimeFeatureFlags: RuntimeFeatureFlags
}) {
  const { t } = useTranslation(undefined, { keyPrefix: 'SharedExpenses' })
  const { t: tGroups } = useTranslation(undefined, { keyPrefix: 'Groups' })
  const { t: tOffline } = useTranslation()
  const navigate = useNavigate()
  const location = useLocation()
  const queryClient = useQueryClient()
  const utils = trpc.useUtils()
  const { toast } = useToast()
  const { data: account } = useCurrentAccount()
  const accountId = account?.id ?? null
  const isOnline = useOnlineStatus()
  const createAttempt = useIdempotentCreate()

  const query = trpc.sharedExpenses.get.useQuery(
    { sharedExpenseId },
    { retry: false, enabled: isOnline },
  )
  const sharedExpense = query.data?.sharedExpense
  const loadedExpense = sharedExpense?.expense
  // The backend uses the shared expense id as the canonical Expense id. Fall
  // back to it for old rows/drafts that have not persisted an expense yet.
  const canonicalExpenseId = sharedExpense
    ? (sharedExpense.expenseId ?? sharedExpense.id)
    : null
  const isDraft = sharedExpense?.isDraft === true
  const duplicateDraftExpense = useMemo(
    () =>
      isDraft && !sharedExpense?.expense
        ? readSharedExpenseDuplicateDraft(accountId, sharedExpenseId)
        : null,
    [accountId, isDraft, sharedExpense?.expense, sharedExpenseId],
  )
  const formExpense = sharedExpense?.expense ?? duplicateDraftExpense

  const [baseVersion, setBaseVersion] = useState<{
    expenseId: string
    version: number
  } | null>(null)
  const [conflictOpen, setConflictOpen] = useState(false)
  const [formRevision, setFormRevision] = useState(0)
  const [deletingDraft, setDeletingDraft] = useState(false)
  const allowLeaveRef = useRef(false)
  const draftCleanupStartedRef = useRef(false)

  useEffect(() => {
    if (!canonicalExpenseId || !loadedExpense) return
    // oxlint-disable-next-line react/set-state-in-effect -- pin the first loaded version against background refreshes while editing.
    setBaseVersion((current) =>
      current?.expenseId === canonicalExpenseId
        ? current
        : { expenseId: canonicalExpenseId, version: loadedExpense.version },
    )
  }, [canonicalExpenseId, loadedExpense])

  // Draft edit screens return to the picker on mobile, including direct loads
  // after a refresh where the draft status is only known once the query loads.
  const returnTo = (location.search as Record<string, unknown> | undefined)
    ?.returnTo
  useEffect(() => {
    if (!isDraft || returnTo === '/shared-expenses/new') return
    void navigate({
      to: '/shared-expenses/$sharedExpenseId/edit',
      params: { sharedExpenseId },
      search: { returnTo: '/shared-expenses/new' },
      replace: true,
    })
  }, [isDraft, navigate, returnTo, sharedExpenseId])

  const invalidateShared = async () => {
    await Promise.all([
      utils.sharedExpenses.get.invalidate({ sharedExpenseId }),
      utils.sharedExpenses.list.invalidate(),
      utils.sharedExpenses.listForFriend.invalidate(),
      utils.sharedExpenses.friends.invalidate(),
    ])
    await utils.invalidate()
  }

  const showSaveError = useCallback(
    (error: SaveError) => {
      if (isOfflineWriteError(error)) {
        notifyOfflineWriteBlocked((message) =>
          toast({
            description: message ?? tOffline('OfflineReadOnly.reconnectToEdit'),
          }),
        )
        return
      }
      if (error.data?.code === 'CONFLICT') {
        setConflictOpen(true)
        return
      }
      toast({
        description: error.message || t('form.saveError'),
        variant: 'destructive',
      })
    },
    [t, tOffline, toast],
  )

  const createMutation = trpc.sharedExpenses.create.useMutation({
    onSuccess: () => invalidateShared(),
    onError: (error) => showSaveError(error),
  })
  const updateMutation = trpc.sharedExpenses.update.useMutation({
    onSuccess: () => invalidateShared(),
    onError: (error) => showSaveError(error),
  })
  const deleteDraftMutation = trpc.sharedExpenses.deleteDraft.useMutation()

  const shouldBlockDraftLeave = useCallback(
    ({
      current,
      next,
    }: {
      current: { pathname: string }
      next: { pathname: string }
    }) =>
      isDraft &&
      sharedExpense?.canEdit === true &&
      !allowLeaveRef.current &&
      current.pathname !== next.pathname,
    [isDraft, sharedExpense?.canEdit],
  )
  const blocker = useBlocker({
    shouldBlockFn: shouldBlockDraftLeave,
    enableBeforeUnload: false,
    withResolver: true,
  })
  const blockerStatus = blocker.status
  const blockerProceed = blocker.status === 'blocked' ? blocker.proceed : null
  const blockerReset = blocker.status === 'blocked' ? blocker.reset : null
  const deleteDraftMutateAsync = deleteDraftMutation.mutateAsync

  // Explicit Cancel/back and any other in-app leave from a draft discard it
  // online before navigating. Offline leaves are allowed without deletion so
  // Back/Cancel never traps the user, while still dropping the account-scoped
  // duplicate clone. Browser close cannot run async cleanup and is not blocked.
  useEffect(() => {
    if (blockerStatus !== 'blocked') {
      draftCleanupStartedRef.current = false
      return
    }
    if (!isDraft || draftCleanupStartedRef.current) return
    draftCleanupStartedRef.current = true
    if (!isOnline) {
      clearSharedExpenseDuplicateDraft(accountId, sharedExpenseId)
      allowLeaveRef.current = true
      blockerProceed?.()
      return
    }
    // oxlint-disable-next-line react/set-state-in-effect -- show the pending discard state while the draft deletion is in flight
    setDeletingDraft(true)
    void (async () => {
      try {
        await deleteDraftMutateAsync({ sharedExpenseId })
      } catch (error) {
        if (isSharedExpenseNotFoundError(error)) {
          // Another tab/device already deleted the draft; treat as cleaned up.
          clearSharedExpenseDuplicateDraft(accountId, sharedExpenseId)
        } else if (isOfflineWriteError(error)) {
          notifyOfflineWriteBlocked((message) =>
            toast({
              description:
                message ?? tOffline('OfflineReadOnly.reconnectToEdit'),
            }),
          )
          // Connectivity dropped after blocking started: let the navigation
          // proceed without deleting so the user is not trapped.
          clearSharedExpenseDuplicateDraft(accountId, sharedExpenseId)
          allowLeaveRef.current = true
          blockerProceed?.()
          return
        } else {
          toast({
            description:
              error instanceof Error && error.message
                ? error.message
                : t('form.discardError'),
            variant: 'destructive',
          })
          blockerReset?.()
          return
        }
      }
      clearCachedSharedExpense(queryClient, sharedExpenseId)
      clearSharedExpenseDuplicateDraft(accountId, sharedExpenseId)
      allowLeaveRef.current = true
      blockerProceed?.()
    })().finally(() => {
      setDeletingDraft(false)
    })
  }, [
    accountId,
    blockerProceed,
    blockerReset,
    blockerStatus,
    deleteDraftMutateAsync,
    isDraft,
    isOnline,
    queryClient,
    sharedExpenseId,
    t,
    tOffline,
    toast,
  ])

  const currentParticipantId = useMemo(() => {
    if (!sharedExpense || !account) return null
    return (
      sharedExpense.participants.find(
        (participant) =>
          participant.accountId === account.id && !participant.removed,
      )?.id ?? null
    )
  }, [sharedExpense, account])

  const pseudoGroup = useMemo(
    () => (sharedExpense ? buildSharedExpenseGroup(sharedExpense) : null),
    [sharedExpense],
  )

  const sharedRuntimeFeatureFlags = useMemo<RuntimeFeatureFlags>(
    () => ({
      ...runtimeFeatureFlags,
      enableReceiptExtract: false,
      enableVoiceExpense: false,
      enableCategoryExtract: false,
      enableHistorySuggest: false,
      enableDictionarySuggest: false,
    }),
    [runtimeFeatureFlags],
  )

  const reloadLatest = async () => {
    const result = await query.refetch()
    const latest = result.data?.sharedExpense
    if (result.isError || !latest?.expense) {
      toast({ description: t('detail.loadError'), variant: 'destructive' })
      return
    }
    const latestExpenseId = latest.expenseId ?? latest.id
    setBaseVersion({
      expenseId: latestExpenseId,
      version: latest.expense.version,
    })
    setConflictOpen(false)
    setFormRevision((revision) => revision + 1)
  }

  const isPausedWithoutData =
    !sharedExpense &&
    (query.isPaused === true || query.fetchStatus === 'paused')

  if ((!isOnline || isPausedWithoutData) && !sharedExpense) {
    return (
      <Card>
        <CardHeader className="hidden sm:flex">
          <CardTitle>{t('form.createTitle')}</CardTitle>
        </CardHeader>
        <CardContent spacing="standalone" className="flex flex-col gap-3">
          <p className="text-sm text-muted-foreground">
            {tOffline('OfflineReadOnly.needsConnection')}
          </p>
          <div>
            <Button
              variant="secondary"
              nativeButton={false}
              render={<Link to="/" />}
            >
              {tGroups('backToHome')}
            </Button>
          </div>
        </CardContent>
      </Card>
    )
  }

  if (!sharedExpense && (query.isLoading || query.isPending)) {
    return (
      <Card>
        <CardHeader className="hidden sm:flex">
          <CardTitle>{t('form.createTitle')}</CardTitle>
        </CardHeader>
        <CardContent spacing="standalone" className="flex flex-col gap-3">
          <Skeleton className="h-4 w-40" />
          <Skeleton className="h-20 w-full" />
        </CardContent>
      </Card>
    )
  }

  if (query.error && !sharedExpense) {
    if (query.error.data?.code === 'NOT_FOUND') {
      return (
        <NotFoundPage
          variant="card"
          title={t('detail.notFoundTitle')}
          description={t('detail.notFoundDescription')}
        />
      )
    }
    return (
      <Card>
        <CardHeader className="hidden sm:flex">
          <CardTitle>{t('form.createTitle')}</CardTitle>
        </CardHeader>
        <CardContent spacing="standalone" className="flex flex-col gap-3">
          <p className="text-sm text-destructive" role="alert">
            {t('detail.loadError')}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              variant="outline"
              onClick={() => void query.refetch()}
            >
              {t('new.retry')}
            </Button>
            <Button
              variant="ghost"
              nativeButton={false}
              render={<Link to="/" />}
            >
              {tGroups('backToHome')}
            </Button>
          </div>
        </CardContent>
      </Card>
    )
  }

  if (!sharedExpense || !pseudoGroup) {
    return (
      <Card>
        <CardHeader className="hidden sm:flex">
          <CardTitle>{t('form.createTitle')}</CardTitle>
        </CardHeader>
        <CardContent spacing="standalone" className="flex flex-col gap-3">
          <p className="text-sm text-destructive" role="alert">
            {t('detail.loadError')}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              variant="outline"
              onClick={() => void query.refetch()}
            >
              {t('new.retry')}
            </Button>
            <Button
              variant="ghost"
              nativeButton={false}
              render={<Link to="/" />}
            >
              {tGroups('backToHome')}
            </Button>
          </div>
        </CardContent>
      </Card>
    )
  }

  const cancelLink: ExpenseCancelLink = isDraft
    ? { to: '/shared-expenses/new' }
    : {
        to: '/shared-expenses/$sharedExpenseId',
        params: { sharedExpenseId },
      }
  const offlineWithData = !isOnline
  const heading = isDraft
    ? t('form.createTitle')
    : t('form.editTitle', {
        title: sharedExpense.expense?.title ?? '',
      })

  return (
    <>
      {offlineWithData && (
        <output className="mb-4 block rounded-md border border-amber-200 bg-amber-50 px-4 py-2.5 text-sm text-amber-900 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-100">
          {tOffline('OfflineReadOnly.reconnectToEdit')}
        </output>
      )}
      <fieldset disabled={offlineWithData} className="min-w-0">
        <ExpenseForm
          key={`${sharedExpense.id}:${canonicalExpenseId ?? 'draft'}:${formRevision}:${duplicateDraftExpense ? 'copy' : 'plain'}`}
          group={pseudoGroup}
          {...(formExpense ? { expense: formExpense } : {})}
          isCopy={duplicateDraftExpense != null}
          cancelLink={cancelLink}
          cancelDisabled={deletingDraft}
          currentLedgerParticipantId={currentParticipantId}
          readOnly={!sharedExpense.canEdit}
          heading={heading}
          sharedExpenseMode
          sharedExpenseExpenseId={canonicalExpenseId ?? sharedExpense.id}
          sharedExpenseAccountId={accountId}
          sharedExpenseFxFallbackDestinations={
            sharedExpense.fxSnapshots?.map((snapshot) => snapshot.to) ?? []
          }
          runtimeFeatureFlags={sharedRuntimeFeatureFlags}
          onSubmit={async (expense, options) => {
            if (!isOnline) throw new OfflineWriteError()
            const manualRates = options?.manualRates?.length
              ? options.manualRates
              : undefined
            if (isDraft) {
              const result = await createAttempt.run((requestId) =>
                createMutation.mutateAsync({
                  sharedExpenseId,
                  requestId,
                  expense,
                  ...(manualRates ? { manualRates } : {}),
                }),
              )
              if (!result) return 'deferred'
              clearSharedExpenseDuplicateDraft(accountId, sharedExpenseId)
              allowLeaveRef.current = true
              return 'saved'
            }
            const expectedVersion =
              baseVersion?.expenseId === canonicalExpenseId
                ? baseVersion.version
                : sharedExpense.expense?.version
            if (!canonicalExpenseId || !expectedVersion) {
              throw new Error('Shared expense is missing its canonical id')
            }
            await updateMutation.mutateAsync({
              sharedExpenseId,
              expenseId: canonicalExpenseId,
              expectedVersion,
              expense,
              ...(manualRates ? { manualRates } : {}),
            })
            return 'saved'
          }}
          onSaved={async () => {
            await navigate({
              to: '/shared-expenses/$sharedExpenseId',
              params: { sharedExpenseId },
              replace: true,
            })
          }}
        />
      </fieldset>
      <ExpenseVersionConflictDialog
        open={conflictOpen}
        description={t('form.conflictDescription')}
        onKeepDraft={() => setConflictOpen(false)}
        onReload={reloadLatest}
      />
    </>
  )
}
