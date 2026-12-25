import { Link, useNavigate } from '@tanstack/react-router'
import { ArrowLeft, Loader2, Search, UserPlus, X } from 'lucide-react'
import { useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'

import { AccountAvatar } from '@/components/account-avatar'
import { CurrencyIcon } from '@/components/currency-icon'
import { CurrencySelector } from '@/components/currency-selector'
import { OfflineEmptyState } from '@/components/offline-empty-state'
import { Button } from '@/components/ui/button'
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { Skeleton } from '@/components/ui/skeleton'
import { useToast } from '@/components/ui/use-toast'
import { useCurrencies } from '@/lib/currency'
import {
  isOfflineWriteError,
  notifyOfflineWriteBlocked,
} from '@/lib/offline/write-guard'
import { useCurrentAccount } from '@/lib/use-current-account'
import { useIdempotentCreate } from '@/lib/use-idempotent-create'
import { useOnlineStatus } from '@/lib/use-online-status'
import { cn } from '@/lib/utils'
import { trpc } from '@/trpc/client'
import type { AppRouterOutput } from '@spliit/api/router'

import {
  readPickerSelection,
  readRecentCombinations,
  rememberRecentCombination,
  writePickerSelection,
} from './picker-storage'

type ShareableFriend =
  AppRouterOutput['sharedExpenses']['friends']['friends'][number]

function combinationLabel(
  friendGroupIds: string[],
  friendsById: Map<string, ShareableFriend>,
) {
  return friendGroupIds
    .map((friendGroupId) => friendsById.get(friendGroupId)?.name)
    .filter((name): name is string => Boolean(name))
    .sort((a, b) => a.localeCompare(b))
    .join(' + ')
}

// react-doctor-disable-next-line react-doctor/no-giant-component -- cohesive friend picker with search, selection, currency and recent-combination state
export function NewSharedExpense() {
  const { t } = useTranslation(undefined, { keyPrefix: 'SharedExpenses' })
  const { t: tGroups } = useTranslation(undefined, { keyPrefix: 'Groups' })
  const { t: tCommon } = useTranslation(undefined, { keyPrefix: 'Header' })
  const { t: tOffline } = useTranslation()
  const navigate = useNavigate()
  const { toast } = useToast()
  const { data: account } = useCurrentAccount()
  const accountId = account?.id
  const currencies = useCurrencies('')
  const supportedCurrencyCodes = new Set(
    currencies.map((currency) => currency.code),
  )
  const isOnline = useOnlineStatus()
  const createAttempt = useIdempotentCreate()
  const [initialSelection] = useState(() => readPickerSelection(accountId))
  const [selected, setSelected] = useState<Set<string>>(
    () => new Set(initialSelection.friendGroupIds),
  )
  const [currencyCode, setCurrencyCode] = useState(
    initialSelection.currencyCode,
  )
  const [searchQuery, setSearchQuery] = useState('')
  const [recentCombinations, setRecentCombinations] = useState<string[][]>(() =>
    readRecentCombinations(accountId),
  )
  const [submitting, setSubmitting] = useState(false)

  const friendsQuery = trpc.sharedExpenses.friends.useQuery(undefined, {
    retry: false,
    enabled: isOnline,
  })
  const startDraft = trpc.sharedExpenses.startDraft.useMutation()
  const isPending = submitting || startDraft.isPending
  // Offline blocks selection/Continue, but Back/Home must stay navigable so
  // the picker never traps the user.
  const controlsDisabled = isPending || !isOnline
  const backNavigationDisabled = isPending

  const friends = friendsQuery.data?.friends ?? []
  const friendsById = new Map(
    friends.map((friend) => [friend.friendGroupId, friend]),
  )
  const selectedFriends = friends.filter((friend) =>
    selected.has(friend.friendGroupId),
  )
  const selectedCount = selectedFriends.length
  const fallbackCurrencyCode =
    selectedFriends.find(
      (friend) =>
        friend.currencyCode != null &&
        supportedCurrencyCodes.has(friend.currencyCode),
    )?.currencyCode ?? 'USD'
  const activeCurrencyCode = supportedCurrencyCodes.has(currencyCode)
    ? currencyCode
    : fallbackCurrencyCode

  const normalizedQuery = searchQuery.trim().toLocaleLowerCase()
  const visibleFriends = normalizedQuery
    ? friends.filter((friend) =>
        `${friend.name} ${friend.currencyCode ?? ''} ${friend.currency}`
          .toLocaleLowerCase()
          .includes(normalizedQuery),
      )
    : friends
  const visibleRecentCombinations = recentCombinations
    .map((friendGroupIds) =>
      friendGroupIds.filter((friendGroupId) => friendsById.has(friendGroupId)),
    )
    .filter((friendGroupIds) => friendGroupIds.length >= 2)

  const persistSelection = (next: Set<string>, nextCurrencyCode: string) => {
    writePickerSelection(accountId, {
      friendGroupIds: friends
        .filter((friend) => next.has(friend.friendGroupId))
        .map((friend) => friend.friendGroupId),
      currencyCode: nextCurrencyCode,
    })
  }

  const updateSelection = (next: Set<string>, nextCurrencyCode: string) => {
    setSelected(next)
    persistSelection(next, nextCurrencyCode)
  }

  const toggleFriend = (friendGroupId: string, checked: boolean) => {
    if (controlsDisabled) return
    const next = new Set(selected)
    if (checked) next.add(friendGroupId)
    else next.delete(friendGroupId)
    updateSelection(next, currencyCode)
  }

  const handleClear = () => {
    if (controlsDisabled) return
    updateSelection(new Set(), currencyCode)
  }

  const handleCurrencyChange = (nextCurrencyCode: string) => {
    if (controlsDisabled) return
    setCurrencyCode(nextCurrencyCode)
    persistSelection(selected, nextCurrencyCode)
  }

  const applyRecentCombination = (friendGroupIds: string[]) => {
    if (controlsDisabled) return
    const validIds = friendGroupIds.filter((friendGroupId) =>
      friendsById.has(friendGroupId),
    )
    if (validIds.length < 2) return
    setSearchQuery('')
    updateSelection(new Set(validIds), currencyCode)
  }

  const handleContinue = async () => {
    if (!isOnline || isPending || selectedFriends.length === 0) return
    setSubmitting(true)
    try {
      if (selectedFriends.length === 1) {
        const friend = selectedFriends[0]!
        await navigate({
          to: '/groups/$groupId/expenses/create',
          params: { groupId: friend.friendGroupId },
        })
        return
      }

      const friendGroupIds = selectedFriends.map(
        (friend) => friend.friendGroupId,
      )
      const result = await createAttempt.run((requestId) =>
        startDraft.mutateAsync({
          requestId,
          friendGroupIds,
          currencyCode: activeCurrencyCode,
        }),
      )
      if (!result) return
      setRecentCombinations(
        rememberRecentCombination(accountId, friendGroupIds),
      )
      await navigate({
        to: '/shared-expenses/$sharedExpenseId/edit',
        params: { sharedExpenseId: result.id },
        search: { returnTo: '/shared-expenses/new' },
      })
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
            : t('new.draftError'),
        variant: 'destructive',
      })
    } finally {
      setSubmitting(false)
    }
  }

  const offlineDisabledReason = tOffline('OfflineReadOnly.reconnectToEdit')
  const canContinue = isOnline && !isPending && selectedCount > 0

  let body: ReactNode
  if (!isOnline && !friendsQuery.data) {
    body = (
      <div className="flex flex-col gap-3">
        <OfflineEmptyState variant="card" />
        <div className="flex justify-center">
          <Button variant="ghost" nativeButton={false} render={<Link to="/" />}>
            {tGroups('backToHome')}
          </Button>
        </div>
      </div>
    )
  } else if (friendsQuery.isLoading) {
    body = (
      <Card>
        <CardHeader className="hidden sm:flex">
          <CardTitle>{t('new.title')}</CardTitle>
          <CardDescription>{t('new.description')}</CardDescription>
        </CardHeader>
        <CardContent spacing="standalone" className="flex flex-col gap-3">
          <Skeleton className="h-10 w-full" />
          <Skeleton className="h-14 w-full" />
          <Skeleton className="h-14 w-full" />
        </CardContent>
      </Card>
    )
  } else if (friendsQuery.error && !friendsQuery.data) {
    body = (
      <Card>
        <CardHeader className="hidden sm:flex">
          <CardTitle>{t('new.title')}</CardTitle>
        </CardHeader>
        <CardContent spacing="standalone" className="flex flex-col gap-3">
          <p className="text-sm text-destructive" role="alert">
            {t('new.loadError')}
          </p>
          <div>
            <Button
              type="button"
              variant="outline"
              onClick={() => void friendsQuery.refetch()}
            >
              {t('new.retry')}
            </Button>
          </div>
        </CardContent>
      </Card>
    )
  } else if (friends.length === 0) {
    body = (
      <Card>
        <CardHeader className="hidden sm:flex">
          <CardTitle>{t('new.noFriendsTitle')}</CardTitle>
          <CardDescription>{t('new.noFriendsDescription')}</CardDescription>
        </CardHeader>
        <CardContent spacing="standalone" className="flex flex-col gap-4">
          <p className="text-sm text-muted-foreground sm:hidden">
            {t('new.noFriendsDescription')}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button
              nativeButton={false}
              disabled={controlsDisabled}
              title={!isOnline ? offlineDisabledReason : undefined}
              render={
                <Link
                  to="/friends/create"
                  search={{ returnTo: '/shared-expenses/new' }}
                />
              }
            >
              {t('new.createFriend')}
            </Button>
            <Button
              variant="ghost"
              nativeButton={false}
              disabled={backNavigationDisabled}
              render={<Link to="/" />}
            >
              {tGroups('backToHome')}
            </Button>
          </div>
        </CardContent>
      </Card>
    )
  } else {
    body = (
      <Card>
        <CardHeader className="hidden sm:flex">
          <CardTitle>{t('new.title')}</CardTitle>
          <CardDescription>{t('new.description')}</CardDescription>
        </CardHeader>
        <CardContent spacing="standalone" className="flex flex-col gap-4">
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
            <div className="relative min-w-0 flex-1">
              <Search
                className="pointer-events-none absolute start-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground"
                aria-hidden="true"
              />
              <Input
                type="search"
                value={searchQuery}
                onChange={(event) => setSearchQuery(event.target.value)}
                disabled={isPending}
                placeholder={t('new.searchPlaceholder')}
                aria-label={t('new.searchLabel')}
                className="ps-9 pe-9"
              />
              {searchQuery ? (
                <button
                  type="button"
                  className="absolute inset-y-0 end-0 flex w-9 touch-manipulation items-center justify-center rounded-e-md text-muted-foreground hover:text-foreground disabled:opacity-50"
                  aria-label={t('new.clearSearch')}
                  disabled={isPending}
                  onClick={() => setSearchQuery('')}
                >
                  <X className="h-4 w-4" aria-hidden="true" />
                </button>
              ) : null}
            </div>
            <Button
              variant="outline"
              nativeButton={false}
              className="w-full shrink-0 sm:w-auto"
              disabled={controlsDisabled}
              title={!isOnline ? offlineDisabledReason : undefined}
              render={
                <Link
                  to="/friends/create"
                  search={{ returnTo: '/shared-expenses/new' }}
                />
              }
            >
              <UserPlus className="me-2 h-4 w-4" aria-hidden="true" />
              {t('new.addFriend')}
            </Button>
          </div>

          {visibleRecentCombinations.length > 0 ? (
            <div className="flex flex-col gap-1.5">
              <span className="text-xs font-medium tracking-wide text-muted-foreground uppercase">
                {t('new.recentTitle')}
              </span>
              <div className="flex flex-wrap gap-2">
                {visibleRecentCombinations.map((friendGroupIds) => {
                  const isActive =
                    friendGroupIds.length === selectedCount &&
                    friendGroupIds.every((friendGroupId) =>
                      selected.has(friendGroupId),
                    )
                  return (
                    <Button
                      key={friendGroupIds.join(':')}
                      type="button"
                      variant={isActive ? 'secondary' : 'outline'}
                      size="sm"
                      className="h-8 rounded-full px-3 text-xs"
                      aria-pressed={isActive}
                      disabled={controlsDisabled}
                      onClick={() => applyRecentCombination(friendGroupIds)}
                    >
                      {combinationLabel(friendGroupIds, friendsById)}
                    </Button>
                  )
                })}
              </div>
            </div>
          ) : null}

          <fieldset className="flex min-w-0 flex-col gap-2">
            <legend className="sr-only">{t('new.friendsLabel')}</legend>
            {visibleFriends.length === 0 ? (
              <div className="flex flex-col items-center gap-3 rounded-lg border border-dashed px-4 py-8 text-center">
                <p className="text-sm text-muted-foreground">
                  {t('new.noSearchResults', { query: searchQuery.trim() })}
                </p>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={isPending}
                  onClick={() => setSearchQuery('')}
                >
                  {t('new.showAllFriends')}
                </Button>
              </div>
            ) : (
              <ul className="divide-y overflow-hidden rounded-lg border">
                {visibleFriends.map((friend) => {
                  const inputId = `shared-friend-${friend.friendGroupId}`
                  const detailsId = `${inputId}-details`
                  const checked = selected.has(friend.friendGroupId)
                  const currencyLabel =
                    friend.currencyCode ?? (friend.currency || '—')
                  return (
                    <li key={friend.friendGroupId}>
                      <div
                        className={cn(
                          'flex min-h-16 items-center gap-3 px-3 py-2.5 transition-colors',
                          controlsDisabled
                            ? 'cursor-not-allowed opacity-60'
                            : 'hover:bg-muted/50',
                          checked && !controlsDisabled && 'bg-primary/[0.04]',
                        )}
                      >
                        <Checkbox
                          id={inputId}
                          checked={checked}
                          disabled={controlsDisabled}
                          aria-describedby={detailsId}
                          onCheckedChange={(next) =>
                            toggleFriend(friend.friendGroupId, next === true)
                          }
                        />
                        <label
                          htmlFor={inputId}
                          className={cn(
                            'flex min-w-0 flex-1 items-center gap-3',
                            !controlsDisabled && 'cursor-pointer',
                          )}
                        >
                          <span aria-hidden="true">
                            <AccountAvatar
                              account={{
                                id: friend.accountId ?? friend.friendGroupId,
                                name: friend.name,
                                image: friend.image,
                              }}
                              size="lg"
                            />
                          </span>
                          <span className="min-w-0 flex-1 truncate font-medium">
                            {friend.name}
                          </span>
                        </label>
                        <span
                          id={detailsId}
                          className="flex shrink-0 items-center gap-2"
                        >
                          {friend.pending ? (
                            <span className="inline-flex shrink-0 items-center rounded-full border border-amber-300 bg-amber-50 px-2 py-0.5 text-[11px] leading-none font-medium text-amber-800 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-100">
                              {t('new.invited')}
                            </span>
                          ) : null}
                          <span
                            className="flex shrink-0 items-center gap-1.5 rounded-full border bg-muted/40 px-2 py-1 text-xs font-medium text-muted-foreground"
                            title={currencyLabel}
                          >
                            {friend.currencyCode ? (
                              <CurrencyIcon code={friend.currencyCode} />
                            ) : null}
                            <span>{currencyLabel}</span>
                          </span>
                        </span>
                      </div>
                    </li>
                  )
                })}
              </ul>
            )}
            <div
              className="flex items-center justify-between gap-2 text-sm"
              aria-live="polite"
            >
              <span className="text-muted-foreground">
                {t('new.selectedCount', { count: selectedCount })}
              </span>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={handleClear}
                disabled={controlsDisabled || selectedCount === 0}
              >
                {t('new.clear')}
              </Button>
            </div>
            {selectedCount === 0 ? (
              <p className="text-xs text-muted-foreground">
                {t('new.selectAtLeastOne')}
              </p>
            ) : null}
            {selectedCount === 1 ? (
              <p className="text-xs text-muted-foreground">
                {t('new.directLedgerHint', {
                  name: selectedFriends[0]!.name,
                })}
              </p>
            ) : null}
          </fieldset>

          {selectedCount > 1 ? (
            <div className="flex flex-col gap-2 rounded-lg border bg-muted/30 p-3 sm:flex-row sm:items-center sm:justify-between">
              <label
                htmlFor="shared-expense-currency"
                className="text-sm font-medium"
              >
                {t('new.expenseCurrencyLabel')}
              </label>
              <div className="w-full sm:w-64">
                <CurrencySelector
                  id="shared-expense-currency"
                  currencies={currencies}
                  defaultValue={activeCurrencyCode}
                  onValueChange={handleCurrencyChange}
                  isLoading={false}
                  disabled={controlsDisabled}
                  pinnedCurrencyCode={activeCurrencyCode}
                />
              </div>
            </div>
          ) : null}

          <div className="flex flex-wrap items-center justify-between gap-2">
            <Button
              variant="ghost"
              nativeButton={false}
              disabled={backNavigationDisabled}
              render={<Link to="/" />}
            >
              {tGroups('backToHome')}
            </Button>
            <Button
              type="button"
              onClick={() => void handleContinue()}
              disabled={!canContinue}
              title={!isOnline ? offlineDisabledReason : undefined}
            >
              {isPending && (
                <Loader2 className="me-2 h-4 w-4 animate-spin" aria-hidden />
              )}
              {isPending && selectedCount > 1
                ? t('new.creatingDraft')
                : t('new.continue')}
            </Button>
          </div>
        </CardContent>
      </Card>
    )
  }

  return (
    <>
      <h1 className="hidden items-center gap-2 text-2xl font-semibold sm:flex">
        <Button
          variant="ghost"
          size="icon"
          className="-ms-2"
          nativeButton={false}
          disabled={backNavigationDisabled}
          render={<Link to="/" />}
          title={tCommon('back')}
          aria-label={tCommon('back')}
        >
          <ArrowLeft className="h-5 w-5 rtl:rotate-180" />
        </Button>
        {t('new.title')}
      </h1>
      {body}
    </>
  )
}
