import { Link, Navigate, useNavigate } from '@tanstack/react-router'
import { ArrowLeft } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { CategoryIcon } from '@/app/groups/[groupId]/expenses/category-icon'
import { ExpenseAttachmentsPreview } from '@/app/groups/[groupId]/expenses/expense-attachments-preview'
import {
  ExpenseItemsSummary,
  resolveExpenseItemsAmount,
  resolveExpenseItemsCurrency,
} from '@/app/groups/[groupId]/expenses/expense-items-summary'
import { toBalanceExpense } from '@/app/groups/[groupId]/expenses/expense-preview-modal'
import { expenseShareRatioLabel } from '@/app/groups/[groupId]/expenses/expense-share-ratio-label'
import { ExpenseSplitBars } from '@/app/groups/[groupId]/expenses/expense-split-bars'
import { categoryLabel } from '@/app/groups/[groupId]/stats/category-utils'
import { useSyncedAccountPreferences } from '@/components/account-preferences-sync'
import { ApiErrorEmptyState } from '@/components/api-error-empty-state'
import { DeletePopup } from '@/components/delete-popup'
import { EditButton } from '@/components/edit-button'
import { NotFoundPage } from '@/components/not-found-page'
import { OfflineEmptyState } from '@/components/offline-empty-state'
import { ParticipantAvatar } from '@/components/participant-avatar'
import { Button } from '@/components/ui/button'
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from '@/components/ui/card'
import { Skeleton } from '@/components/ui/skeleton'
import { useToast } from '@/components/ui/use-toast'
import { useLocale } from '@/i18n/react'
import { detectDeviceTimeZone } from '@/lib/account-preferences'
import { formatExpenseClosed } from '@/lib/expense-display'
import { invalidateAccountGroupLists } from '@/lib/invalidate-account-groups'
import {
  isOfflineWriteError,
  notifyOfflineWriteBlocked,
} from '@/lib/offline/write-guard'
import { useCurrentAccount } from '@/lib/use-current-account'
import {
  useOfflineWithoutData,
  useOnlineStatus,
  useServerUnreachableWithoutData,
} from '@/lib/use-online-status'
import { formatCurrency, getCurrencyFromGroup } from '@/lib/utils'
import { trpc } from '@/trpc/client'
import {
  calculatePaidByShares,
  calculateShares,
  getExpenseObligations,
  type SplitMode,
} from '@spliit/domain'

import { clearCachedSharedExpense } from '../shared-expense-cache'
import { SharedExpenseComments } from '../shared-expense-comments'
import { SharedExpenseDebtList } from '../shared-expense-debts'

// react-doctor-disable-next-line react-doctor/no-giant-component -- cohesive shared expense detail with split, debts, receipts and comments
export function SharedExpenseDetail({
  sharedExpenseId,
}: {
  sharedExpenseId: string
}) {
  const { t } = useTranslation(undefined, { keyPrefix: 'SharedExpenses' })
  const { t: tPreview } = useTranslation(undefined, {
    keyPrefix: 'ExpensePreview',
  })
  const { t: tForm } = useTranslation(undefined, { keyPrefix: 'ExpenseForm' })
  const { t: tCategories } = useTranslation(undefined, {
    keyPrefix: 'Categories',
  })
  const { t: tOffline } = useTranslation()
  const locale = useLocale()
  const accountPreferences = useSyncedAccountPreferences()
  const accountTimeZone =
    accountPreferences?.timeZone ?? detectDeviceTimeZone() ?? 'UTC'
  const { data: account } = useCurrentAccount()
  const isOnline = useOnlineStatus()
  const navigate = useNavigate()
  const utils = trpc.useUtils()
  const { toast } = useToast()

  const query = trpc.sharedExpenses.get.useQuery(
    { sharedExpenseId },
    { retry: false, enabled: isOnline },
  )
  const deleteMutation = trpc.sharedExpenses.delete.useMutation()
  const sharedExpense = query.data?.sharedExpense
  const showOfflineEmpty = useOfflineWithoutData(!!sharedExpense)
  const showServerEmpty = useServerUnreachableWithoutData(!!sharedExpense)
  const queryPaused =
    !sharedExpense &&
    (query.isPaused === true || query.fetchStatus === 'paused')
  const refetchSharedExpense = () => {
    void query.refetch()
  }

  if (!sharedExpense && showServerEmpty) {
    return (
      <SharedExpenseUnavailableCard
        variant="unreachable"
        onRetry={refetchSharedExpense}
      />
    )
  }

  if (!sharedExpense && (showOfflineEmpty || queryPaused || !isOnline)) {
    return (
      <SharedExpenseUnavailableCard
        variant="offline"
        onRetry={refetchSharedExpense}
      />
    )
  }

  if (!sharedExpense && (query.isLoading || query.isPending)) {
    return (
      <Card>
        <CardHeader className="hidden sm:flex">
          <CardTitle>{t('new.title')}</CardTitle>
        </CardHeader>
        <CardContent spacing="standalone" className="flex flex-col gap-3">
          <Skeleton className="h-8 w-48" />
          <Skeleton className="h-4 w-full" />
          <Skeleton className="h-24 w-full" />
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
          <CardTitle>{t('new.title')}</CardTitle>
        </CardHeader>
        <CardContent spacing="standalone" className="flex flex-col gap-3">
          <p className="text-sm text-destructive" role="alert">
            {t('detail.loadError')}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              variant="outline"
              onClick={refetchSharedExpense}
            >
              {t('new.retry')}
            </Button>
            <Button
              variant="ghost"
              nativeButton={false}
              render={<Link to="/" />}
            >
              {t('detail.backHome')}
            </Button>
          </div>
        </CardContent>
      </Card>
    )
  }

  if (!sharedExpense) {
    return (
      <Card>
        <CardHeader className="hidden sm:flex">
          <CardTitle>{t('new.title')}</CardTitle>
        </CardHeader>
        <CardContent spacing="standalone" className="flex flex-col gap-3">
          <p className="text-sm text-destructive" role="alert">
            {t('detail.loadError')}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              variant="outline"
              onClick={refetchSharedExpense}
            >
              {t('new.retry')}
            </Button>
            <Button
              variant="ghost"
              nativeButton={false}
              render={<Link to="/" />}
            >
              {t('detail.backHome')}
            </Button>
          </div>
        </CardContent>
      </Card>
    )
  }

  if (sharedExpense.isDraft) {
    return (
      <Navigate
        to="/shared-expenses/$sharedExpenseId/edit"
        params={{ sharedExpenseId }}
        search={{ returnTo: '/shared-expenses/new' }}
        replace
      />
    )
  }

  const expense = sharedExpense.expense
  if (!expense) {
    return (
      <NotFoundPage
        variant="card"
        title={t('detail.notFoundTitle')}
        description={t('detail.notFoundDescription')}
      />
    )
  }

  const participants = sharedExpense.participants
  const currency = getCurrencyFromGroup(sharedExpense)
  const currentParticipantId =
    (account
      ? participants.find(
          (participant) =>
            participant.accountId === account.id && !participant.removed,
        )?.id
      : null) ?? null
  const balanceExpense = toBalanceExpense(
    expense,
    participants.map((participant) => ({
      id: participant.id,
      name: participant.name,
    })),
  )
  let obligations: ReturnType<typeof getExpenseObligations> = []
  try {
    obligations = getExpenseObligations(balanceExpense)
  } catch {
    obligations = []
  }
  const paidForShares = calculateShares(balanceExpense)
  const paidByShares = calculatePaidByShares(balanceExpense)
  const unknownMember = t('debts.unknownParticipant')

  const splitModeLabel = (
    side: 'paidBy' | 'paidFor',
    mode: SplitMode,
  ): string => {
    if (side === 'paidBy') {
      switch (mode) {
        case 'EVENLY':
          return tForm('paidByOptionEvenly')
        case 'BY_SHARES':
          return tForm('paidByOptionByShares')
        case 'BY_PERCENTAGE':
          return tForm('paidByOptionByPercentage')
        case 'BY_AMOUNT':
          return tForm('paidByOptionByAmount')
        case 'ITEMIZED':
          return tForm('paidForOptionItemized')
      }
    }
    switch (mode) {
      case 'EVENLY':
        return tForm('paidForOptionEvenly')
      case 'BY_SHARES':
        return tForm('paidForOptionByShares')
      case 'BY_PERCENTAGE':
        return tForm('paidForOptionByPercentage')
      case 'BY_AMOUNT':
        return tForm('paidForOptionByAmount')
      case 'ITEMIZED':
        return tForm('paidForOptionItemized')
    }
  }

  const splitRows = (
    shares: Record<string, number>,
    sourceRows: Array<{ ledgerParticipantId: string; shares: number }>,
    mode: SplitMode,
  ) => {
    return Object.entries(shares).map(([id, amount]) => {
      const participant = participants.find((item) => item.id === id)
      return {
        id,
        name: participant?.name || unknownMember,
        amount,
        value: expenseShareRatioLabel(mode, sourceRows, id, locale),
        participant: participant
          ? {
              id: participant.id,
              name: participant.name || unknownMember,
              account: participant.accountId
                ? {
                    id: participant.accountId,
                    name: participant.name,
                    image: participant.image,
                  }
                : null,
            }
          : undefined,
      }
    })
  }

  const paidByRows = splitRows(
    paidByShares,
    expense.paidByList,
    expense.paidBySplitMode,
  )
  const paidForRows = splitRows(
    paidForShares,
    expense.paidFor,
    expense.splitMode,
  )
  const closed = formatExpenseClosed(
    expense,
    locale,
    accountTimeZone,
    tForm('dateTimePicker.yourTime' as never),
  )

  const handleDelete = async () => {
    if (!isOnline) return
    try {
      await deleteMutation.mutateAsync({ sharedExpenseId })
      clearCachedSharedExpense(utils, sharedExpenseId)
      await Promise.all([
        utils.sharedExpenses.listForFriend.invalidate(),
        utils.sharedExpenses.friends.invalidate(),
        utils.groups.invalidate(),
        invalidateAccountGroupLists(utils),
      ])
      clearCachedSharedExpense(utils, sharedExpenseId)
      toast({ description: t('detail.deleted'), variant: 'success' })
      await navigate({ to: '/', replace: true })
    } catch (error) {
      if (isOfflineWriteError(error)) {
        notifyOfflineWriteBlocked((message) =>
          toast({
            description: message ?? tOffline('OfflineReadOnly.reconnectToEdit'),
          }),
        )
        return
      }
      toast({
        description:
          error instanceof Error && error.message
            ? error.message
            : t('detail.deleteError'),
        variant: 'destructive',
      })
    }
  }

  return (
    <div className="flex w-full flex-col gap-4">
      <h1 className="hidden items-center gap-2 text-2xl font-semibold sm:flex">
        <Button
          variant="ghost"
          size="icon"
          className="-ms-2"
          nativeButton={false}
          render={<Link to="/" />}
          title={t('detail.backHome')}
          aria-label={t('detail.backHome')}
        >
          <ArrowLeft className="h-5 w-5 rtl:rotate-180" />
        </Button>
        <span className="min-w-0 flex-1 truncate">{expense.title}</span>
      </h1>

      <Card>
        <CardHeader>
          <CardTitle className="flex min-w-0 items-center gap-2">
            <CategoryIcon
              category={expense.category}
              className="h-5 w-5 shrink-0 text-muted-foreground"
            />
            <span className="min-w-0 flex-1 break-words">{expense.title}</span>
          </CardTitle>
          <CardDescription>
            {categoryLabel(tCategories, expense.categoryId)}
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-5">
          <div>
            <div className="text-3xl font-bold tracking-tight tabular-nums">
              {formatCurrency(currency, expense.amount, locale)}
            </div>
            <div
              className="mt-1 text-sm text-muted-foreground"
              title={closed.tooltip}
            >
              {tPreview('date')}:{' '}
              <span className="text-foreground">{closed.text}</span>
            </div>
          </div>

          <section className="space-y-4 border-t pt-4">
            <div className="space-y-2">
              <h2 className="text-xs font-medium tracking-wide text-muted-foreground uppercase">
                {t('detail.participants')}
              </h2>
              <ul className="flex flex-wrap gap-2">
                {participants.map((participant) => (
                  <li
                    key={participant.id}
                    className="inline-flex items-center gap-1.5 rounded-full border bg-muted/30 py-1 ps-1 pe-2 text-xs"
                  >
                    <ParticipantAvatar
                      participant={{
                        id: participant.accountId ?? participant.id,
                        name: participant.name,
                        account: participant.accountId
                          ? {
                              id: participant.accountId,
                              name: participant.name,
                              image: participant.image,
                            }
                          : null,
                      }}
                      size="sm"
                    />
                    <span className="max-w-40 truncate">
                      {participant.name}
                    </span>
                    {participant.removed && (
                      <span className="text-muted-foreground">
                        ({t('detail.removed')})
                      </span>
                    )}
                  </li>
                ))}
              </ul>
            </div>
            <ExpenseSplitBars
              label={tPreview('paidBy')}
              modeLabel={splitModeLabel('paidBy', expense.paidBySplitMode)}
              rows={paidByRows}
              currency={currency}
              locale={locale}
            />
            <ExpenseSplitBars
              label={tPreview('paidFor')}
              modeLabel={splitModeLabel('paidFor', expense.splitMode)}
              rows={paidForRows}
              currency={currency}
              locale={locale}
            />
          </section>

          <SharedExpenseDebtList
            obligations={obligations}
            participants={participants}
            currentParticipantId={currentParticipantId}
            currency={currency}
            className="border-t pt-4"
          />

          {expense.notes?.trim() && (
            <section className="space-y-1 border-t pt-4">
              <h2 className="text-xs font-medium tracking-wide text-muted-foreground uppercase">
                {tPreview('notes')}
              </h2>
              <p className="text-sm break-words whitespace-pre-wrap text-muted-foreground">
                {expense.notes.trim()}
              </p>
            </section>
          )}

          <ExpenseItemsSummary
            items={expense.items}
            currency={resolveExpenseItemsCurrency(
              expense.originalCurrency,
              currency,
            )}
            locale={locale}
            participants={participants}
            itemizedRemainder={expense.itemizedRemainder}
            expenseAmount={resolveExpenseItemsAmount(
              expense.originalAmount,
              expense.amount,
            )}
            otherLabel={tForm('items.other')}
            proportionalText={tForm('items.remainderAllocationProportional')}
            expenseSplitMode={expense.splitMode}
          />

          <ExpenseAttachmentsPreview documents={expense.documents} />

          <SharedExpenseComments
            sharedExpenseId={sharedExpenseId}
            readOnly={!sharedExpense.canEdit}
          />
        </CardContent>
        {(!isOnline || sharedExpense.canDelete || sharedExpense.canEdit) && (
          <CardFooter className="flex flex-wrap items-center gap-2 border-t pt-4">
            {!isOnline && (
              <output className="block w-full text-sm text-muted-foreground">
                {tOffline('OfflineReadOnly.reconnectToEdit')}
              </output>
            )}
            {isOnline && sharedExpense.canDelete && (
              <DeletePopup
                onDelete={handleDelete}
                confirmationTarget={expense.title}
                className="me-auto shrink-0 px-3 sm:px-4"
              />
            )}
            {isOnline && sharedExpense.canEdit && (
              <EditButton
                label={tPreview('edit')}
                className="ms-auto min-w-0 px-3 sm:px-4"
                nativeButton={false}
                render={
                  <Link
                    to="/shared-expenses/$sharedExpenseId/edit"
                    params={{ sharedExpenseId }}
                  />
                }
              />
            )}
          </CardFooter>
        )}
      </Card>
    </div>
  )
}

/**
 * Explicit no-data state for shared-expense detail. Cold offline and
 * unreachable navigation previously fell through to a blank page because a
 * paused Query v5 request is pending without `isLoading` or an error.
 */
function SharedExpenseUnavailableCard({
  variant,
  onRetry,
}: {
  variant: 'offline' | 'unreachable'
  onRetry: () => void
}) {
  const { t } = useTranslation(undefined, { keyPrefix: 'SharedExpenses' })
  return (
    <div className="flex flex-col gap-3">
      {variant === 'offline' ? (
        <OfflineEmptyState variant="card" onRetry={onRetry} />
      ) : (
        <ApiErrorEmptyState variant="card" onRetry={onRetry} />
      )}
      <div className="flex justify-center">
        <Button variant="ghost" nativeButton={false} render={<Link to="/" />}>
          {t('detail.backHome')}
        </Button>
      </div>
    </div>
  )
}
