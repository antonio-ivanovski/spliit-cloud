import { keepPreviousData } from '@tanstack/react-query'
import { getRouteApi, Link, useNavigate } from '@tanstack/react-router'
import { ArrowLeft, HandCoins, Loader2, Plus, Search, X } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useInView } from 'react-intersection-observer'
import { useDebounce } from 'use-debounce'

import {
  ExpenseTimeline,
  ExpensesLoading,
} from '@/app/groups/[groupId]/expenses/expense-timeline'
import { SharedExpenseImportButton } from '@/app/shared-expense-import/shared-expense-import-dialog'
import { useSyncedAccountPreferences } from '@/components/account-preferences-sync'
import { ApiErrorEmptyState } from '@/components/api-error-empty-state'
import { PageInset } from '@/components/layout/page-shell'
import { ScanSurface } from '@/components/layout/scan-surface'
import { OfflineEmptyState } from '@/components/offline-empty-state'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { detectDeviceTimeZone } from '@/lib/account-preferences'
import {
  isSharedExpenseAccessDeniedError,
  useOfflineSharedExpenses,
} from '@/lib/offline/read-hooks'
import { useCurrentAccount } from '@/lib/use-current-account'
import {
  useOfflineWithoutData,
  useOnlineStatus,
  useServerUnreachableWithoutData,
} from '@/lib/use-online-status'
import { trpc } from '@/trpc/client'

import {
  SHARED_EXPENSES_PAGE_SIZE,
  compareSharedTimelineKeys,
  normalizeOfflineSharedExpenses,
  searchOfflineSharedExpenses,
} from './friend-ledger-shared-expenses'
import { SharedExpenseListCard } from './shared-expense-list-card'

const routeApi = getRouteApi('/shared-expenses/')

export function AllSharedExpensesPage() {
  const { t } = useTranslation(undefined, { keyPrefix: 'SharedExpenses' })
  const search = routeApi.useSearch()
  const urlQuery = typeof search.q === 'string' ? search.q : ''
  const navigate = useNavigate({ from: '/shared-expenses/' })
  const [input, setInput] = useState(urlQuery)
  const [debouncedInput] = useDebounce(input, 300)
  const searchInputRef = useRef<HTMLInputElement>(null)
  const { ref: loadingRef, inView } = useInView()
  const isOnline = useOnlineStatus()
  const { data: account } = useCurrentAccount()
  const accountPreferences = useSyncedAccountPreferences()
  const accountTimeZone =
    accountPreferences?.timeZone ?? detectDeviceTimeZone() ?? 'UTC'

  useEffect(() => {
    if (
      document.activeElement !== searchInputRef.current &&
      urlQuery !== input
    ) {
      setInput(urlQuery)
    }
  }, [input, urlQuery])

  const trimmedQuery = debouncedInput.trim()
  useEffect(() => {
    if (trimmedQuery !== urlQuery) {
      void navigate({
        to: '/shared-expenses',
        search: trimmedQuery ? { q: trimmedQuery } : {},
        replace: true,
      })
    }
  }, [navigate, trimmedQuery, urlQuery])

  const listQuery = trpc.sharedExpenses.list.useInfiniteQuery(
    {
      limit: SHARED_EXPENSES_PAGE_SIZE,
      ...(trimmedQuery ? { query: trimmedQuery } : {}),
    },
    {
      enabled: isOnline,
      getNextPageParam: (page) => page.nextCursor ?? undefined,
      retry: false,
      placeholderData: keepPreviousData,
    },
  )
  const liveAccessDenied = isSharedExpenseAccessDeniedError(listQuery.error)
  const offline = useOfflineSharedExpenses({
    enabled: !isOnline && !liveAccessDenied,
  })

  const liveExpenses = useMemo(() => {
    if (liveAccessDenied) return []
    const pages = listQuery.data?.pages
    if (!pages) return []
    const seen = new Set<string>()
    return pages.flatMap((page) =>
      page.sharedExpenses.filter((expense) => {
        if (seen.has(expense.id)) return false
        seen.add(expense.id)
        return true
      }),
    )
  }, [liveAccessDenied, listQuery.data])
  const offlineExpenses = useMemo(() => {
    if (isOnline || liveAccessDenied || !offline.data) return []
    const normalized = normalizeOfflineSharedExpenses(
      offline.data.sharedExpenses,
      account?.id ?? null,
    )
    return searchOfflineSharedExpenses(normalized, trimmedQuery).sort((a, b) =>
      compareSharedTimelineKeys(a, b, 'expenseDate', 'desc'),
    )
  }, [account?.id, isOnline, liveAccessDenied, offline.data, trimmedQuery])
  const expenses = isOnline ? liveExpenses : offlineExpenses

  const hasData =
    !liveAccessDenied &&
    (isOnline ? !!listQuery.data : offline.data !== undefined)
  const offlineLoading =
    !isOnline &&
    !liveAccessDenied &&
    offline.data === undefined &&
    offline.meta.availability === 'loading'
  const hasMore =
    isOnline && !liveAccessDenied && (listQuery.hasNextPage ?? false)
  const isFetching = isOnline && !liveAccessDenied && listQuery.isFetching
  const fetchNextPage = listQuery.fetchNextPage
  const showOffline = useOfflineWithoutData(hasData) && !offlineLoading
  const showServerEmpty =
    useServerUnreachableWithoutData(hasData) && !offlineLoading
  const showLoading =
    (isOnline && !liveAccessDenied && listQuery.isLoading && !hasData) ||
    offlineLoading
  const showGenericError =
    isOnline &&
    (listQuery.isError || liveAccessDenied) &&
    !hasData &&
    !showServerEmpty

  useEffect(() => {
    if (!isOnline || liveAccessDenied || !inView || !hasMore || isFetching)
      return
    void fetchNextPage()
  }, [fetchNextPage, hasMore, inView, isFetching, isOnline, liveAccessDenied])

  const clearSearch = () => {
    setInput('')
  }

  return (
    <>
      <PageInset className="flex flex-wrap items-start justify-between gap-3">
        <div className="hidden min-w-0 items-start gap-2 sm:flex">
          <Button
            variant="ghost"
            size="icon"
            className="-ms-2 shrink-0"
            nativeButton={false}
            render={<Link to="/" />}
            title={t('detail.backHome')}
            aria-label={t('detail.backHome')}
          >
            <ArrowLeft className="h-5 w-5 rtl:rotate-180" />
          </Button>
          <div className="min-w-0">
            <h1 className="text-2xl font-semibold tracking-tight">
              {t('all.title')}
            </h1>
            <p className="mt-0.5 text-sm text-muted-foreground">
              {t('all.description')}
            </p>
          </div>
        </div>
        <div className="ms-auto flex flex-wrap justify-end gap-2">
          {isOnline ? <SharedExpenseImportButton /> : null}
          <Button
            nativeButton={false}
            disabled={!isOnline}
            render={<Link to="/shared-expenses/new" />}
          >
            <Plus className="me-2 h-4 w-4" aria-hidden="true" />
            {t('new.title')}
          </Button>
        </div>
      </PageInset>

      <ScanSurface className="flex flex-col">
        <div className="mx-4 flex items-center gap-2 py-3 sm:mx-6">
          <div className="relative min-w-0 flex-1">
            <Search
              className="pointer-events-none absolute start-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground"
              aria-hidden="true"
            />
            <Input
              ref={searchInputRef}
              type="search"
              value={input}
              onChange={(event) => setInput(event.target.value)}
              placeholder={t('all.searchPlaceholder')}
              aria-label={t('all.searchLabel')}
              className="h-11 border-none bg-muted ps-9 pe-10 sm:h-9"
            />
            {isFetching && !showLoading ? (
              <Loader2
                className="absolute end-3 top-1/2 h-4 w-4 -translate-y-1/2 animate-spin text-muted-foreground"
                aria-hidden="true"
              />
            ) : input ? (
              <button
                type="button"
                onClick={clearSearch}
                className="absolute inset-y-0 end-0 flex w-10 touch-manipulation items-center justify-center rounded-e-md text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-hidden"
                aria-label={t('all.clearSearch')}
              >
                <X className="h-4 w-4" aria-hidden="true" />
              </button>
            ) : null}
          </div>
        </div>

        {showServerEmpty ? (
          <div className="px-4 pb-4 sm:px-6">
            <ApiErrorEmptyState
              variant="plain"
              onRetry={() => void listQuery.refetch()}
            />
          </div>
        ) : showOffline ? (
          <div className="px-4 pb-4 sm:px-6">
            <OfflineEmptyState
              variant="plain"
              onRetry={
                typeof navigator !== 'undefined' && navigator.onLine
                  ? () => void listQuery.refetch()
                  : undefined
              }
            />
          </div>
        ) : showLoading ? (
          <ExpensesLoading />
        ) : showGenericError ? (
          <div className="flex flex-col items-center gap-3 px-4 py-10 text-center sm:px-6">
            <p className="text-sm text-muted-foreground">
              {t('all.loadError')}
            </p>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void listQuery.refetch()}
            >
              {t('all.retry')}
            </Button>
          </div>
        ) : expenses.length === 0 ? (
          <div className="flex flex-col items-center gap-3 px-4 py-12 text-center sm:px-6">
            <span className="flex size-12 items-center justify-center rounded-full bg-muted text-muted-foreground">
              <HandCoins className="size-6" aria-hidden="true" />
            </span>
            {trimmedQuery ? (
              <>
                <p className="font-medium">{t('all.emptyFiltered')}</p>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={clearSearch}
                >
                  {t('all.clearSearch')}
                </Button>
              </>
            ) : (
              <>
                <div>
                  <p className="font-medium">{t('all.empty')}</p>
                  <p className="mt-1 text-sm text-muted-foreground">
                    {t('all.emptyDescription')}
                  </p>
                </div>
                <Button
                  nativeButton={false}
                  disabled={!isOnline}
                  render={<Link to="/shared-expenses/new" />}
                >
                  {t('new.title')}
                </Button>
              </>
            )}
          </div>
        ) : (
          <div aria-busy={isFetching}>
            <ExpenseTimeline
              expenses={expenses}
              sortBy="expenseDate"
              timeZone={accountTimeZone}
              hasMore={hasMore}
              loadingRef={loadingRef}
              renderExpense={(expense) => (
                <SharedExpenseListCard
                  key={`shared:${expense.id}`}
                  expense={expense}
                  accountTimeZone={accountTimeZone}
                  showSharedBadge={false}
                />
              )}
            />
          </div>
        )}
      </ScanSurface>
    </>
  )
}
