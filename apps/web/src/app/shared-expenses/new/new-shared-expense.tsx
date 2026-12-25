import { Link, useNavigate } from '@tanstack/react-router'
import { ArrowLeft, Loader2 } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { AccountAvatar } from '@/components/account-avatar'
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
import { Skeleton } from '@/components/ui/skeleton'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { useToast } from '@/components/ui/use-toast'
import {
  isOfflineWriteError,
  notifyOfflineWriteBlocked,
} from '@/lib/offline/write-guard'
import { useIdempotentCreate } from '@/lib/use-idempotent-create'
import { useOnlineStatus } from '@/lib/use-online-status'
import { cn } from '@/lib/utils'
import { trpc } from '@/trpc/client'

function groupKey(group: { currency: string; currencyCode: string | null }) {
  return `${group.currencyCode ?? ''}:${group.currency}`
}

// react-doctor-disable-next-line react-doctor/no-giant-component -- cohesive friend picker with currency tab and selection state
export function NewSharedExpense() {
  const { t } = useTranslation(undefined, { keyPrefix: 'SharedExpenses' })
  const { t: tGroups } = useTranslation(undefined, { keyPrefix: 'Groups' })
  const { t: tCommon } = useTranslation(undefined, { keyPrefix: 'Header' })
  const { t: tOffline } = useTranslation()
  const navigate = useNavigate()
  const { toast } = useToast()
  const isOnline = useOnlineStatus()
  const createAttempt = useIdempotentCreate()
  const [selected, setSelected] = useState<Set<string>>(() => new Set())
  const [currencyKey, setCurrencyKey] = useState('')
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

  const groups = friendsQuery.data?.groups ?? []
  const activeGroup =
    groups.find((group) => groupKey(group) === currencyKey) ?? groups[0]
  const activeKey = activeGroup ? groupKey(activeGroup) : ''
  const activeFriends = activeGroup?.friends ?? []

  const selectedFriendIds = activeFriends
    .filter((friend) => selected.has(friend.accountId))
    .map((friend) => friend.accountId)

  const toggleFriend = (accountId: string, checked: boolean) => {
    if (controlsDisabled) return
    setSelected((current) => {
      const next = new Set(current)
      if (checked) next.add(accountId)
      else next.delete(accountId)
      return next
    })
  }

  const handleCurrencyChange = (nextKey: string) => {
    if (controlsDisabled) return
    setCurrencyKey(nextKey)
    setSelected(new Set())
  }

  const handleClear = () => {
    if (controlsDisabled) return
    setSelected(new Set())
  }

  const handleContinue = async () => {
    if (!isOnline || isPending || selectedFriendIds.length === 0) return
    setSubmitting(true)
    try {
      const result = await createAttempt.run((requestId) =>
        startDraft.mutateAsync({
          requestId,
          friendAccountIds: selectedFriendIds,
        }),
      )
      if (!result) return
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
  const canContinue = isOnline && !isPending && selectedFriendIds.length > 0

  let body: React.ReactNode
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
  } else if (groups.length === 0 || activeFriends.length === 0) {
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
            <Button nativeButton={false} render={<Link to="/friends/create" />}>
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
          {groups.length > 1 && (
            <Tabs value={activeKey} onValueChange={handleCurrencyChange}>
              <TabsList
                aria-label={t('new.currencyLabel')}
                className="flex w-full justify-start overflow-x-auto sm:inline-flex sm:w-auto"
              >
                {groups.map((group) => {
                  const key = groupKey(group)
                  return (
                    <TabsTrigger
                      key={key}
                      value={key}
                      className="flex-1"
                      disabled={controlsDisabled}
                    >
                      {group.currencyCode ?? group.currency}
                    </TabsTrigger>
                  )
                })}
              </TabsList>
            </Tabs>
          )}

          <fieldset className="flex min-w-0 flex-col gap-2">
            <legend className="sr-only">{t('new.friendsLabel')}</legend>
            <ul className="divide-y overflow-hidden rounded-lg border">
              {activeFriends.map((friend) => {
                const inputId = `shared-friend-${friend.accountId}`
                const checked = selected.has(friend.accountId)
                return (
                  <li key={friend.accountId}>
                    <label
                      htmlFor={inputId}
                      className={cn(
                        'flex min-h-14 cursor-pointer items-center gap-3 px-3 py-2.5 transition-colors hover:bg-muted/50',
                        checked && 'bg-primary/[0.04]',
                      )}
                    >
                      <Checkbox
                        id={inputId}
                        checked={checked}
                        disabled={controlsDisabled}
                        onCheckedChange={(next) =>
                          toggleFriend(friend.accountId, next === true)
                        }
                      />
                      <span aria-hidden="true">
                        <AccountAvatar
                          account={{
                            id: friend.accountId,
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
                  </li>
                )
              })}
            </ul>
            <div className="flex items-center justify-between gap-2 text-sm">
              <span className="text-muted-foreground">
                {t('new.selectedCount', { count: selectedFriendIds.length })}
              </span>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={handleClear}
                disabled={controlsDisabled || selectedFriendIds.length === 0}
              >
                {t('new.clear')}
              </Button>
            </div>
            {selectedFriendIds.length === 0 && (
              <p className="text-xs text-muted-foreground">
                {t('new.selectAtLeastOne')}
              </p>
            )}
          </fieldset>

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
              {isPending ? t('new.creatingDraft') : t('new.continue')}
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
