import {
  keepPreviousData,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import { useActiveUser } from '@/lib/hooks'
import { EFFECT_BRIDGE_QUERY_DEFAULTS } from '@/lib/services/transport-integration'
import { useCurrentAccount } from '@/lib/use-current-account'
import { useOnlineStatus } from '@/lib/use-online-status'
import { trpc } from '@/trpc/client'

import type { CatalogRecord, GroupRecord } from './contract'
import { hasRevokedMarker } from './lifecycle'
import { mergeExpenseLists, type MergeableExpense } from './merge-expenses'
import { usePendingExpenses } from './pending-expenses'
import { useOfflineSession, useOptionalOfflineStorage } from './provider'
import { getDefaultOfflineQueryClient } from './query-worker'
import { offlineQueryKey, snapshotVersion } from './read-model'
import {
  OFFLINE_LOCAL_PAGE_SIZE,
  getOfflineBalances,
  getOfflineFreshnessState,
  liteGroupRecord,
  type OfflineFreshness,
  toOfflineGroupView,
  type OfflineExpenseLookup,
  type GlobalQueryInput,
  type GroupExpenseFilter,
  type GroupExpenseSortBy,
  type GroupExpenseSortDir,
  type OfflineAvailability,
  type OfflineReadMeta,
  type OfflineSource,
} from './read-model'
import type {
  buildOfflineFilterOptions,
  buildOfflineOverview,
} from './read-model'
import type { OfflineRepository } from './repository'

/**
 * Read adapters.
 *
 * Each `useOffline*` hook describes an adapter including online behavior: a
 * matching complete live network result wins; otherwise a complete local
 * snapshot renders immediately. Failed revalidation retains readable data with
 * a stale/download indicator. Network and local query keys stay disjoint (local
 * prefix `['offline', namespace, generation, version, ...]` with `storedAt +
 * commitNonce` as the version, never the server timestamp alone). Whole
 * downloaded histories are never inserted into live tRPC infinite pages; server
 * pages are never appended onto local pages.
 *
 * Errors/absence are never empty arrays: `availability` distinguishes `loading
 * | ready | missing | error` and `data` stays `undefined` when not readable.
 */

export type OfflineHookResult<T> = {
  data: T | undefined
  meta: OfflineReadMeta
}

/**
 * Worker rows are download records (`{list, detail[, group]}`); network list
 * pages carry bare list items. Shared consumers (timeline, cards) expect the
 * network list shape, so map records to their `list` item at this boundary
 * (global rows keep their `group` context). Rows that are already list items
 * pass through untouched.
 */
export function toOfflineListRow(row: unknown): unknown {
  if (!row || typeof row !== 'object' || !('list' in row)) return row
  const { list, group } = row as { list?: unknown; group?: unknown }
  if (!list || typeof list !== 'object') return row
  if (group !== undefined) {
    return { ...(list as Record<string, unknown>), group }
  }
  return list
}

export function toOfflineListRows(rows: unknown[]): unknown[] {
  return rows.map(toOfflineListRow)
}

function stableJsonEqual(a: unknown, b: unknown): boolean {
  try {
    return JSON.stringify(a) === JSON.stringify(b)
  } catch {
    return false
  }
}

/**
 * Return the previous reference when the new value is deep-equal (JSON). Used
 * to keep network-mapped views stable across renders so memoized consumers bail
 * out instead of re-rendering on every query-client update. Falls back to the
 * new reference on mismatch (never stale, only extra render).
 */
function useStableValue<T>(value: T): T {
  const ref = useRef<T>(value)
  // oxlint-disable-next-line react/refs -- intentional render-phase ref read for stability: returns the previous deep-equal reference so memoized consumers bail out. Write is idempotent and never triggers effects.
  if (value !== ref.current) {
    // oxlint-disable-next-line react/refs -- same stability read as above.
    if (stableJsonEqual(value, ref.current)) return ref.current
    // oxlint-disable-next-line react/refs -- idempotent stability write; no effect or layout impact.
    ref.current = value
  }
  // oxlint-disable-next-line react/refs -- return the stabilized reference.
  return ref.current
}

/**
 * Slice a flat merged list back into the page boundaries of a reference paging
 * (network or local). Preserves N pages instead of collapsing to 1 so
 * infinite-scroll sentinels and timeline grouping memos keep working. Reference
 * page lengths drive the split; overflow goes to trailing pages of `pageSize`.
 */
function sliceIntoPageBoundaries<T>(
  merged: T[],
  referenceLengths: number[],
  pageSize: number,
): T[][] {
  if (referenceLengths.length === 0) return merged.length > 0 ? [merged] : []
  const out: T[][] = []
  let offset = 0
  for (const length of referenceLengths) {
    if (offset >= merged.length) break
    out.push(merged.slice(offset, offset + Math.max(0, length)))
    offset += Math.max(0, length)
  }
  while (offset < merged.length) {
    out.push(merged.slice(offset, offset + pageSize))
    offset += pageSize
  }
  if (out.length === 0 && merged.length === 0) return []
  return out
}

function metaFor(args: {
  networkData: boolean
  networkError: boolean
  networkFetching: boolean
  networkPaused?: boolean
  localReady: boolean
  localMissing: boolean
  capturedAt: Date | null
  incompleteGroupCount?: number
  hasMore?: boolean
  totalCount?: number
}): {
  source: OfflineSource
  availability: OfflineAvailability
  refreshing: boolean
} & Pick<
  OfflineReadMeta,
  'capturedAt' | 'incompleteGroupCount' | 'hasMore' | 'totalCount'
> {
  const incompleteGroupCount = args.incompleteGroupCount ?? 0
  if (args.networkData) {
    return {
      source: 'network',
      availability: 'ready',
      refreshing: args.networkFetching,
      capturedAt: args.capturedAt,
      incompleteGroupCount,
      hasMore: args.hasMore,
      totalCount: args.totalCount,
    }
  }
  if (args.localReady) {
    return {
      source: 'download',
      availability: 'ready',
      // Failed revalidation retains readable data with a stale indicator:
      // `refreshing` stays true while the network retries.
      refreshing: args.networkFetching,
      capturedAt: args.capturedAt,
      incompleteGroupCount,
      hasMore: args.hasMore,
      totalCount: args.totalCount,
    }
  }
  if (args.networkError && !args.localMissing) {
    return {
      source: 'download',
      availability: 'loading',
      refreshing: true,
      capturedAt: args.capturedAt,
      incompleteGroupCount,
    }
  }
  if (args.localMissing && args.networkError) {
    return {
      source: 'download',
      availability: 'missing',
      refreshing: false,
      capturedAt: null,
      incompleteGroupCount,
    }
  }
  if (args.networkError) {
    return {
      source: 'network',
      availability: 'error',
      refreshing: false,
      capturedAt: null,
      incompleteGroupCount,
    }
  }
  // A paused network (offline-suspended query) can never resolve: report
  // missing instead of loading forever. Callers with readable local data
  // already returned above.
  const paused = args.networkPaused ?? false
  return {
    source: 'download',
    availability: paused ? 'missing' : 'loading',
    refreshing: paused ? false : args.networkFetching,
    capturedAt: args.capturedAt,
    incompleteGroupCount,
  }
}

function useOfflineRepository(): OfflineRepository | null {
  const storage = useOptionalOfflineStorage()
  const [version, setVersion] = useState(0)
  useEffect(() => {
    if (!storage) return
    const unsubscribe = storage.subscribe(() =>
      setVersion((value) => value + 1),
    )
    return unsubscribe
  }, [storage])
  void version
  try {
    return storage?.getRepository() ?? null
  } catch {
    return null
  }
}

function useOfflineCatalog(opts?: { networkReady?: boolean }): {
  catalog: CatalogRecord | null
  catalogStatus:
    | 'loading'
    | 'ready'
    | 'missing'
    | 'error'
    | 'unsupported'
    | 'corrupt'
  capturedAt: Date | null
} {
  const { namespace, generation } = useOfflineSession()
  const repository = useOfflineRepository()
  const query = useQuery({
    queryKey: offlineQueryKey(namespace ?? '', generation, 'catalog'),
    queryFn: async () => {
      if (!repository || !namespace) return { status: 'missing' as const }
      return repository.readCatalog(namespace)
    },
    enabled: !!repository && !!namespace && !(opts?.networkReady ?? false),
    // Effect-owned local bridge: TanStack retry stays OFF so service retries
    // never double with query retries (EFFECT_BRIDGE_QUERY_DEFAULTS).
    ...EFFECT_BRIDGE_QUERY_DEFAULTS,
    staleTime: 30_000,
  })
  const result = query.data
  if (!namespace || !repository) {
    return { catalog: null, catalogStatus: 'loading', capturedAt: null }
  }
  if (query.isLoading || !result) {
    return { catalog: null, catalogStatus: 'loading', capturedAt: null }
  }
  if (result.status === 'ready') {
    return {
      catalog: result.record,
      catalogStatus: 'ready',
      capturedAt: result.record.capturedAt,
    }
  }
  if (result.status === 'missing') {
    return { catalog: null, catalogStatus: 'missing', capturedAt: null }
  }
  return { catalog: null, catalogStatus: result.status, capturedAt: null }
}

function useOfflineGroupRecord(groupId: string): {
  record: GroupRecord | null
  status: 'loading' | 'ready' | 'missing' | 'error' | 'unsupported'
  version: string | null
  lastConfirmedAt: Date | null
} {
  const { namespace, generation, account } = useOfflineSession()
  const repository = useOfflineRepository()
  const groupQueryKey = useMemo(
    () => offlineQueryKey(namespace ?? '', generation, 'group', groupId),
    [namespace, generation, groupId],
  )
  const groupInvalidateKeys = useMemo(() => [groupQueryKey], [groupQueryKey])
  useInvalidateOnCommit(groupInvalidateKeys)
  const query = useQuery({
    queryKey: groupQueryKey,
    queryFn: async () => {
      if (!repository || !namespace) return { status: 'missing' as const }
      const accountId = account?.id ?? ''
      const [meta, data] = await Promise.all([
        repository.readGroupMeta(namespace, groupId),
        repository.readGroupData(namespace, groupId),
      ])
      if (meta.status === 'unsupported')
        return {
          status: 'unsupported' as const,
          schemaVersion: meta.schemaVersion,
        }
      if (meta.status !== 'ready' || data.status !== 'ready')
        return { status: 'missing' as const }
      // Lightweight assembly (metadata + blobs, no expense rows): home and
      // detail views read directly instead of copying histories on the main
      // thread. Corrupt entries evict to missing (repository layer owns
      // eviction on next sync). Never synthesize readiness.
      return {
        status: 'ready' as const,
        record: liteGroupRecord(meta.record, data.record, accountId),
        lastConfirmedAt: meta.record.lastConfirmedAt,
      }
    },
    enabled: !!repository && !!namespace && !!groupId,
    // Effect-owned local bridge: TanStack retry stays OFF so service retries
    // never double with query retries (EFFECT_BRIDGE_QUERY_DEFAULTS).
    ...EFFECT_BRIDGE_QUERY_DEFAULTS,
    staleTime: 30_000,
  })
  if (query.isLoading || !query.data) {
    return {
      record: null,
      status: 'loading',
      version: null,
      lastConfirmedAt: null,
    }
  }
  if (query.data.status === 'ready') {
    const record = query.data.record
    return {
      record,
      status: 'ready',
      version: snapshotVersion(record),
      lastConfirmedAt: query.data.lastConfirmedAt,
    }
  }
  if (query.data.status === 'unsupported') {
    return {
      record: null,
      status: 'unsupported',
      version: null,
      lastConfirmedAt: null,
    }
  }
  return {
    record: null,
    status: 'missing',
    version: null,
    lastConfirmedAt: null,
  }
}

function useInvalidateOnCommit(keys: unknown[][]): void {
  const queryClient = useQueryClient()
  useEffect(() => {
    const shouldInvalidate = (type?: string) =>
      type === 'committed' ||
      type === 'catalog-changed' ||
      type === 'dirty' ||
      type === 'cleared'
    const handler = (event: StorageEvent) => {
      if (event.key !== 'spliit:offline:event' || !event.newValue) return
      try {
        const parsed = JSON.parse(event.newValue) as { type?: string }
        if (shouldInvalidate(parsed.type)) {
          for (const key of keys) {
            void queryClient.invalidateQueries({ queryKey: key as string[] })
          }
        }
      } catch {
        // Ignore malformed fallback events.
      }
    }
    const localHandler = (event: Event) => {
      const type = (event as CustomEvent).detail?.type as string | undefined
      if (shouldInvalidate(type)) {
        for (const key of keys) {
          void queryClient.invalidateQueries({ queryKey: key as string[] })
        }
      }
    }
    window.addEventListener('storage', handler)
    window.addEventListener('spliit:offline:event-local', localHandler)
    return () => {
      window.removeEventListener('storage', handler)
      window.removeEventListener('spliit:offline:event-local', localHandler)
    }
  }, [queryClient, keys])
}

// --- Overview ---------------------------------------------------------------

export function useOfflineOverview(): OfflineHookResult<{
  groups: ReturnType<typeof buildOfflineOverview>['groups']
  stats: { balanceSummaries: unknown; peopleBalances: unknown }
  totalsAvailable: boolean
  totalsFreshness: OfflineFreshness
  oldestCapturedAt: Date | null
  dirtyGroupCount: number
}> {
  const network = trpc.overview.get.useQuery(undefined, {
    retry: false,
    placeholderData: keepPreviousData,
  })
  const { namespace, generation } = useOfflineSession()
  const repository = useOfflineRepository()
  const networkReady = !!network.data && !network.error
  // Warm back-nav: when the network is fresh, skip the catalog + worker reads
  // entirely (mirrors useOfflineExpense `!networkReady`).
  const { catalog } = useOfflineCatalog({ networkReady })
  const overviewQueryKey = useMemo(
    () => offlineQueryKey(namespace ?? '', generation, 'overview'),
    [namespace, generation],
  )
  const overviewInvalidateKeys = useMemo(
    () => [overviewQueryKey],
    [overviewQueryKey],
  )
  const local = useQuery({
    queryKey: overviewQueryKey,
    queryFn: async () => {
      if (!repository || !namespace || !catalog) return null
      // The worker reads the catalog and lightweight records itself; only
      // query args cross the boundary.
      const client = getDefaultOfflineQueryClient()
      const result = (await client.query({
        generation,
        namespace,
        kind: 'overview',
      })) as ReturnType<typeof buildOfflineOverview> & {
        revisionDigest: string
        totalsFreshness: OfflineFreshness
      }
      return result
    },
    enabled: !!repository && !!namespace && !!catalog && !networkReady,
    // Effect-owned local bridge: TanStack retry stays OFF so service retries
    // never double with query retries (EFFECT_BRIDGE_QUERY_DEFAULTS).
    ...EFFECT_BRIDGE_QUERY_DEFAULTS,
    staleTime: 30_000,
  })
  useInvalidateOnCommit(overviewInvalidateKeys)

  const localOverview = local.data ?? null
  // Stable network-wins mapping: reuse the previous groups array when content
  // is equal so memoized cards bail out instead of re-rendering on every
  // query-client update. `placeholderData: keepPreviousData` above keeps stale
  // rows mounted across refetches.
  const networkMappedGroups = useMemo(() => {
    if (!network.data) return null
    return (
      network.data.groups as unknown as ReturnType<
        typeof buildOfflineOverview
      >['groups']
    ).map((group) => ({
      ...group,
      availability: 'ready' as const,
      capturedAt: null,
      dirtySince: null,
    }))
  }, [network.data])
  const stableNetworkGroups = useStableValue(networkMappedGroups)
  if (networkReady) {
    return {
      data: {
        groups: stableNetworkGroups as NonNullable<typeof stableNetworkGroups>,
        stats: network.data.stats as unknown as {
          balanceSummaries: unknown
          peopleBalances: unknown
        },
        totalsAvailable: true,
        totalsFreshness: 'fresh',
        oldestCapturedAt: null,
        dirtyGroupCount: 0,
      },
      meta: {
        source: 'network',
        capturedAt: null,
        availability: 'ready',
        refreshing: network.isFetching,
        incompleteGroupCount: 0,
      },
    }
  }
  if (localOverview) {
    return {
      data: {
        groups: localOverview.groups,
        stats: {
          balanceSummaries: localOverview.balanceSummaries,
          peopleBalances: localOverview.peopleBalances,
        },
        totalsAvailable: localOverview.totalsAvailable,
        totalsFreshness: localOverview.totalsFreshness ?? 'fresh',
        oldestCapturedAt: localOverview.oldestCapturedAt,
        dirtyGroupCount: localOverview.dirtyGroupCount,
      },
      meta: {
        source: 'download',
        capturedAt: localOverview.oldestCapturedAt,
        availability: 'ready',
        refreshing: network.isFetching,
        incompleteGroupCount: localOverview.incompleteGroupCount,
      },
    }
  }
  const selection = metaFor({
    networkData: false,
    networkError: !!network.error,
    networkFetching: network.isFetching,
    networkPaused: network.isPaused ?? false,
    localReady: false,
    localMissing: !local.isLoading,
    capturedAt: null,
    incompleteGroupCount: 0,
  })
  return { data: undefined, meta: selection }
}

// --- Group ------------------------------------------------------------------

export type OfflineGroupOptions = {
  linkInviteToken?: string
  viewKey?: string
}

export function useOfflineGroup(
  groupId: string,
  opts?: OfflineGroupOptions,
): OfflineHookResult<{
  group: unknown
  displayName: string
  view: ReturnType<typeof toOfflineGroupView> | null
}> {
  const linkInviteToken = opts?.linkInviteToken
  const viewKey = opts?.viewKey
  // Snapshots are membership-only; link/view-key contexts never read them.
  const offlineEnabled = !linkInviteToken && !viewKey
  const network = trpc.groups.get.useQuery(
    { groupId, linkInviteToken, viewKey },
    {
      retry: false,
      enabled: !!groupId,
      placeholderData: keepPreviousData,
    },
  )
  const { record, status } = useOfflineGroupRecord(groupId)
  const rawView = record ? toOfflineGroupView(record) : null
  // Stable mapper: reuse the previous view reference when content is equal so
  // a network-wins swap does not churn memoized consumers.
  const view = useStableValue(rawView)
  const networkReady = !!network.data?.group && !network.error
  if (networkReady && network.data) {
    return {
      data: {
        group: network.data.group,
        displayName: network.data.displayName ?? '',
        view,
      },
      meta: {
        source: 'network',
        capturedAt: view?.capturedAt ?? null,
        availability: 'ready',
        refreshing: network.isFetching,
        incompleteGroupCount: 0,
        hasMore: view?.hasMore,
        totalCount: view?.totalCount,
      },
    }
  }
  if (offlineEnabled && view) {
    return {
      data: { group: view.group, displayName: view.overview.displayName, view },
      meta: {
        source: 'download',
        capturedAt: view.capturedAt,
        availability: 'ready',
        // Failed revalidation retains readable data; `refreshing` signals the
        // stale/download indicator while the network retries.
        refreshing: network.isFetching,
        incompleteGroupCount: 0,
        hasMore: view.hasMore,
        totalCount: view.totalCount,
      },
    }
  }
  if (status === 'unsupported') {
    return {
      data: undefined,
      meta: {
        source: 'download',
        capturedAt: null,
        availability: 'unsupported',
        refreshing: false,
        incompleteGroupCount: 0,
      },
    }
  }
  if (status === 'missing' && network.error) {
    return {
      data: undefined,
      meta: {
        source: 'download',
        capturedAt: null,
        availability: 'missing',
        refreshing: false,
        incompleteGroupCount: 1,
      },
    }
  }
  const selection = metaFor({
    networkData: false,
    networkError: !!network.error,
    networkFetching: network.isFetching,
    networkPaused: network.isPaused ?? false,
    localReady: false,
    localMissing: status === 'missing',
    capturedAt: null,
  })
  return { data: undefined, meta: selection }
}

// --- Group expenses (paginated) ----------------------------------------------

export type OfflineExpensesOptions = {
  groupId: string
  filter?: GroupExpenseFilter
  sortBy?: GroupExpenseSortBy
  sortDir?: GroupExpenseSortDir
  collapseInvolving?: boolean
  limit?: number
  enabled?: boolean
  linkInviteToken?: string
  viewKey?: string
}

export function useOfflineExpenses(
  options: OfflineExpensesOptions,
): OfflineHookResult<{
  pages: Array<{
    expenses: unknown[]
    hasMore: boolean
    nextOffset: number | null
  }>
  totalFiltered?: number
  involvingReturned?: number
  hiddenPending?: boolean
  /** Ids present in network but not in the previous local window. */
  addedIds?: string[]
  /** Ids whose content changed between local and network. */
  updatedIds?: string[]
  /** Pending offline-created ids overlaid on top (future writes). */
  pendingIds?: string[]
}> & {
  fetchNextPage: () => Promise<void>
  hasMore: boolean
  isLoading: boolean
  refetch: () => Promise<unknown>
} {
  const { groupId, filter, sortBy, sortDir, collapseInvolving, limit } = options
  const { namespace, generation, account } = useOfflineSession()
  const participantId = useActiveUser(groupId)
  const accountId = account?.id ?? null
  const isOnline = useOnlineStatus()

  // Network source: keep the existing tRPC infinite query keys disjoint from
  // local `['offline', ...]` keys. Never insert a downloaded history into a
  // live page and never append server pages onto local pages.
  const networkInput = useMemo(
    () => ({
      groupId,
      linkInviteToken: options.linkInviteToken,
      viewKey: options.viewKey,
      limit: limit ?? OFFLINE_LOCAL_PAGE_SIZE,
      filter: filter?.search,
      locale: filter?.locale,
      hideSettlements: filter?.hideSettlements,
      categories: filter?.categories,
      paidBy: filter?.paidBy,
      paidByMatch: filter?.paidByMatch,
      paidFor: filter?.paidFor,
      paidForMatch: filter?.paidForMatch,
      dateFrom: filter?.dateFrom,
      dateTo: filter?.dateTo,
      minAmount: filter?.minAmount,
      maxAmount: filter?.maxAmount,
      currencies: filter?.currencies,
      sortBy,
      sortDir,
      hideNotInvolving: collapseInvolving ? true : undefined,
    }),
    [
      groupId,
      limit,
      filter,
      sortBy,
      sortDir,
      collapseInvolving,
      options.linkInviteToken,
      options.viewKey,
    ],
  )
  const network = trpc.groups.expenses.list.useInfiniteQuery(networkInput, {
    enabled: options.enabled ?? true,
    getNextPageParam: (page) =>
      (page as unknown as { nextCursor?: number | string }).nextCursor ??
      undefined,
    retry: false,
    // Keep stale rows on screen while a filter/sort/mode switch refetches:
    // the merged selector below keeps local rows mounted, this keeps network
    // rows mounted across network-only refetches.
    placeholderData: keepPreviousData,
  })

  const {
    record,
    version,
    status: groupStatus,
  } = useOfflineGroupRecord(groupId)
  // Pagination key includes storedAt+nonce so a same-second recommit with a
  // new nonce resets pagination even when the server timestamp is unchanged.
  const filterKey = useMemo(
    () =>
      JSON.stringify({
        filter,
        sortBy,
        sortDir,
        collapseInvolving,
        limit,
        version,
      }),
    [filter, sortBy, sortDir, collapseInvolving, limit, version],
  )
  // Disjoint local pagination key (never the server timestamp alone).
  const paginationKey = useMemo(
    () =>
      offlineQueryKey(namespace ?? '', generation, version ?? 'pending', [
        filterKey,
        groupId,
      ]),
    [namespace, generation, version, filterKey, groupId],
  )
  void paginationKey
  const [localPages, setLocalPages] = useState<unknown[][]>([])
  const [localMeta, setLocalMeta] = useState<{
    nextOffset: number | null
    hasMore: boolean
  }>({
    nextOffset: null,
    hasMore: false,
  })
  const [localLoading, setLocalLoading] = useState(false)
  const [localError, setLocalError] = useState(false)
  const requestIdRef = useRef(0)
  // Published revision pin: worker results echo the server revision they were
  // computed from. A move restarts pagination instead of mixing pages across
  // publications.
  const revisionRef = useRef<string | null>(null)
  // Generation pin: identifies the filter/version window the loaded rows belong
  // to. A connectivity flip must not truncate a populated window back to the
  // first page, but a genuine filter/version change must reload even though old
  // rows are still mounted. The loader below backfills empty windows and
  // reloads on generation moves; populated windows for the same generation
  // survive offline<->online transitions without a skeleton flash.
  const localPagesRef = useRef<unknown[][]>([])
  useEffect(() => {
    localPagesRef.current = localPages
  }, [localPages])
  const activeGenerationKey = useMemo(
    () => `${namespace ?? ''}:${generation}:${filterKey}`,
    [namespace, generation, filterKey],
  )
  const loadedGenerationKeyRef = useRef<string | null>(null)

  // Bump the generation so in-flight loads for the previous filter/version are
  // discarded. Never clear `localPages` synchronously here: the old window stays
  // mounted until the first page of the new generation resolves (mirrors
  // useOfflineGlobalExpenses which never clears). Clearing here deadlocks with
  // the `localPagesRef` guard below: the loader sees the stale non-empty ref
  // and skips, then the cleared state never backfills (stuck empty).
  useEffect(() => {
    requestIdRef.current += 1
    setLocalError(false)
  }, [filterKey, version, namespace, generation])

  // Cancel obsolete loads on account/source/filter changes.
  useEffect(() => {
    const requestId = (requestIdRef.current += 1)
    const activeNamespace = namespace
    const activeRecord = record
    const activeGeneration = activeGenerationKey
    if (!activeRecord || !activeNamespace) return
    let cancelled = false
    const loadFirstPage = async () => {
      // While the network has a complete first page, it wins; otherwise use
      // the local snapshot immediately (cold direct routes included).
      if (isOnline && !network.error && network.data?.pages?.length) return
      // Same-generation populated windows stay mounted (e.g. connectivity flip
      // re-running this effect). A new generation (filter/version change) always
      // reloads even though old rows are still on screen; the old rows stay
      // until this load resolves.
      if (
        localPagesRef.current.length > 0 &&
        loadedGenerationKeyRef.current === activeGeneration
      )
        return
      setLocalLoading(true)
      setLocalError(false)
      try {
        const client = getDefaultOfflineQueryClient()
        // Forward the already-loaded publication header so the worker can skip
        // its own groupMeta read when the record is present (avoids the double
        // Dexie meta read on the expenses path). The worker echoes
        // `serverRevision` for pagination pinning; extra fields are ignored by
        // older workers.
        const recordRevision =
          (activeRecord.payload as { revision?: string }).revision ?? null
        const workerRequest = {
          generation,
          namespace: activeNamespace,
          kind: 'group-expenses',
          groupId,
          filter,
          sortBy,
          sortDir,
          offset: 0,
          limit: limit ?? OFFLINE_LOCAL_PAGE_SIZE,
          collapseInvolving,
          participantId,
          accountId,
          serverRevisionHint: recordRevision,
          capturedAtHint:
            activeRecord.capturedAt instanceof Date
              ? activeRecord.capturedAt.toISOString()
              : activeRecord.capturedAt,
        } as unknown as {
          generation: number
          namespace: string
          kind: 'group-expenses'
          groupId: string
          filter?: GroupExpenseFilter
          sortBy?: GroupExpenseSortBy
          sortDir?: GroupExpenseSortDir
          offset: number
          limit: number
          collapseInvolving?: boolean
          participantId?: string | null
          accountId?: string | null
        }
        const result = (await client.query(workerRequest)) as {
          rows: unknown[]
          nextOffset: number | null
          hasMore: boolean
          serverRevision: string | null
        }
        if (cancelled || requestId !== requestIdRef.current) return
        revisionRef.current = result.serverRevision ?? recordRevision
        loadedGenerationKeyRef.current = activeGeneration
        setLocalPages([toOfflineListRows(result.rows)])
        setLocalMeta({ nextOffset: result.nextOffset, hasMore: result.hasMore })
        setLocalError(false)
      } catch {
        if (!cancelled && requestId === requestIdRef.current) {
          // Worker is mandatory: a rejection (missing worker or unreadable
          // snapshot) surfaces an honest error state. Never synthesize a
          // ready-empty page from a failure.
          setLocalPages([])
          setLocalMeta({ nextOffset: null, hasMore: false })
          setLocalError(true)
        }
      } finally {
        if (!cancelled && requestId === requestIdRef.current)
          setLocalLoading(false)
      }
    }
    void loadFirstPage()
    return () => {
      cancelled = true
    }
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- depend on the serialized `filterKey` (plus record/version identity), never on the raw `filter`/`sortBy`/`sortDir`/`collapseInvolving`/`limit` values: callers pass inline objects, and depending on their identity re-fires this effect every render. Each run bumps the request id and posts a worker query, so identity deps spin an infinite query loop offline (state update -> new filter identity -> rerun).
  }, [
    record,
    namespace,
    generation,
    filterKey,
    activeGenerationKey,
    groupId,
    network.data?.pages?.length,
    isOnline,
    network.error,
    participantId,
    accountId,
  ])

  const fetchNextPage = useCallback(async (): Promise<void> => {
    if (isOnline && !network.error && network.data?.pages?.length) {
      await network.fetchNextPage()
      return
    }
    if (!record || !namespace || localMeta.nextOffset == null) return
    const requestId = requestIdRef.current
    try {
      const client = getDefaultOfflineQueryClient()
      const recordRevision =
        (record.payload as { revision?: string }).revision ?? null
      const workerRequest = {
        generation,
        namespace,
        kind: 'group-expenses',
        groupId,
        filter,
        sortBy,
        sortDir,
        offset: localMeta.nextOffset ?? 0,
        limit: limit ?? OFFLINE_LOCAL_PAGE_SIZE,
        collapseInvolving,
        participantId,
        accountId,
        serverRevisionHint: recordRevision,
        capturedAtHint:
          record.capturedAt instanceof Date
            ? record.capturedAt.toISOString()
            : record.capturedAt,
      } as unknown as {
        generation: number
        namespace: string
        kind: 'group-expenses'
        groupId: string
        filter?: GroupExpenseFilter
        sortBy?: GroupExpenseSortBy
        sortDir?: GroupExpenseSortDir
        offset: number
        limit: number
        collapseInvolving?: boolean
        participantId?: string | null
        accountId?: string | null
      }
      const result = (await client.query(workerRequest)) as {
        rows: unknown[]
        nextOffset: number | null
        hasMore: boolean
        serverRevision: string | null
      }
      if (requestId !== requestIdRef.current) return
      if (
        revisionRef.current !== null &&
        result.serverRevision !== revisionRef.current
      ) {
        // Publication moved mid-pagination: restart from this page instead
        // of appending rows from another revision.
        revisionRef.current = result.serverRevision
        setLocalPages([toOfflineListRows(result.rows)])
      } else {
        revisionRef.current = result.serverRevision
        setLocalPages((pages) => [...pages, toOfflineListRows(result.rows)])
      }
      setLocalMeta({ nextOffset: result.nextOffset, hasMore: result.hasMore })
    } catch {
      // Ignore page failures; the current pages stay readable.
    }
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- depend on network data/error identity (structurally shared, stable when unchanged), never the whole query object: its identity churns every render and would defeat the callback memo.
  }, [
    isOnline,
    network.data,
    network.error,
    record,
    namespace,
    localMeta.nextOffset,
    generation,
    groupId,
    filterKey,
    limit,
    participantId,
    accountId,
  ])

  const networkReady =
    isOnline && !!network.data?.pages?.length && !network.error

  // Merged offline-first view: local rows stay mounted while network rows
  // merge in place. Pending offline-created rows overlay both and are never
  // dropped by network absence (future offline writes; empty today).
  const pending = usePendingExpenses(groupId)
  const localFlat = useMemo(
    () => localPages.flat() as MergeableExpense[],
    [localPages],
  )
  const networkFlat = useMemo(() => {
    if (!network.data?.pages?.length) return null
    return network.data.pages.flatMap(
      (page) => (page as unknown as { expenses: unknown[] }).expenses,
    ) as MergeableExpense[]
  }, [network.data])
  const merged = useMemo(() => {
    if (localFlat.length === 0 && networkFlat === null) return null
    const lastNetworkPage = network.data?.pages.at(-1) as unknown as
      | { hasMore?: boolean }
      | undefined
    return mergeExpenseLists({
      local: localFlat,
      network: networkFlat,
      pending,
      sortBy,
      sortDir,
      // Only a complete window (no further pages) proves a local-only row
      // is a deletion; partial windows retain it (unloaded page boundary).
      networkComplete:
        networkFlat !== null && (lastNetworkPage?.hasMore ?? false) === false,
    })
  }, [localFlat, networkFlat, pending, sortBy, sortDir, network.data])

  // Stable page containers: the branches below must not mint fresh arrays per
  // render or the timeline/grouping memos never bail out.
  const networkHasMore = useMemo(() => {
    const lastPage = network.data?.pages.at(-1) as unknown as
      | { hasMore?: boolean }
      | undefined
    return lastPage?.hasMore ?? false
  }, [network.data])
  const pageSize = limit ?? OFFLINE_LOCAL_PAGE_SIZE
  const mergedViewPages = useMemo(() => {
    if (!merged) return null
    // Network-driven termination: once the network window is authoritative,
    // a stale local `hasMore` must not keep the infinite-scroll sentinel
    // alive after the network paginates to exhaustion (its own pages drain
    // via `fetchNextPage`, which prefers network whenever it has data).
    // Preserve page boundaries: slice the flat merged list back into the
    // network page lengths instead of collapsing N pages to 1. Overflow
    // (retained local-only rows while the network window is partial) goes to
    // trailing pages of `pageSize`.
    if (!network.data?.pages?.length) {
      return [
        {
          expenses: merged.expenses as unknown[],
          hasMore: networkHasMore,
          nextOffset: null,
        },
      ]
    }
    const referenceLengths = network.data.pages.map(
      (page) => (page as unknown as { expenses: unknown[] }).expenses.length,
    )
    const chunks = sliceIntoPageBoundaries(
      merged.expenses,
      referenceLengths,
      pageSize,
    )
    return chunks.map((expenses, index) => ({
      expenses: expenses as unknown[],
      // Intermediate pages always have a successor; the last page follows the
      // network source so the sentinel terminates with the network.
      hasMore: index === chunks.length - 1 ? networkHasMore : true,
      nextOffset: null,
    }))
  }, [merged, networkHasMore, network.data, pageSize])
  const stableMergedViewPages = useStableValue(mergedViewPages)
  const localViewPages = useMemo(() => {
    if (!merged) return null
    if (localPages.length === 0) return null
    // Preserve local page boundaries (N pages stay N pages). The merged list
    // already includes pending sorted in; slicing by the loaded page lengths
    // keeps scroll position and grouping memos stable.
    const referenceLengths = localPages.map((page) => page.length)
    const chunks = sliceIntoPageBoundaries(
      merged.expenses,
      referenceLengths,
      pageSize,
    )
    return chunks.map((expenses, index) => ({
      expenses: expenses as unknown[],
      hasMore: index === chunks.length - 1 ? localMeta.hasMore : true,
      nextOffset: index === chunks.length - 1 ? localMeta.nextOffset : null,
    }))
  }, [merged, localMeta, localPages, pageSize])
  const stableLocalViewPages = useStableValue(localViewPages)

  // Network-only fallback containers (no local snapshot): memoized for the
  // same reason — fresh wrappers per render would churn the consumer memo.
  const networkOnlyPages = useMemo(() => {
    if (!network.data?.pages?.length) return null
    return network.data.pages.map((page) => ({
      expenses: (page as unknown as { expenses: unknown[] }).expenses,
      hasMore: (page as unknown as { hasMore: boolean }).hasMore,
      nextOffset: null,
    }))
  }, [network.data])
  const networkOnlyResolvedPages = useMemo(() => {
    if (!networkOnlyPages) return null
    if (pending.length === 0) return networkOnlyPages
    // Preserve page boundaries with pending overlaid on the first page instead
    // of collapsing N pages to 1.
    return networkOnlyPages.map((page, index) => ({
      expenses:
        index === 0
          ? [...(pending as unknown[]), ...page.expenses]
          : page.expenses,
      hasMore: page.hasMore,
      nextOffset: null,
    }))
  }, [networkOnlyPages, pending])
  const stableNetworkOnlyResolvedPages = useStableValue(
    networkOnlyResolvedPages,
  )

  // Keep network pages mounted while the merged view stabilizes: if the network
  // is ready but the merged containers are not yet computed, fall back to the
  // network-only pages instead of flashing a skeleton.
  if (networkReady && network.data && stableNetworkOnlyResolvedPages) {
    const useMergedView =
      localFlat.length > 0 && !!merged && !!stableMergedViewPages
    const resolvedPages = !useMergedView
      ? stableNetworkOnlyResolvedPages
      : (stableMergedViewPages as NonNullable<typeof stableMergedViewPages>)
    // When both sources are loaded the merged list wins: added rows insert,
    // unchanged rows reuse the on-screen (local) reference so memoized cards
    // bail out instead of re-rendering the whole timeline.
    // Pending overlay when only network is loaded (no local snapshot):
    // merge already includes pending in the merged branch; for the
    // network-only branch overlay pending explicitly.
    const resolvedAddedIds = useMergedView ? merged.addedIds : []
    const resolvedUpdatedIds = useMergedView ? merged.updatedIds : []
    const resolvedPendingIds = useMergedView
      ? merged.pendingIds
      : pending.map((row) => row.id)
    return {
      data: {
        pages: resolvedPages,
        addedIds: resolvedAddedIds,
        updatedIds: resolvedUpdatedIds,
        pendingIds: resolvedPendingIds,
      },
      meta: {
        source: 'network',
        capturedAt: record?.capturedAt ?? null,
        availability: 'ready',
        refreshing: network.isFetching,
        incompleteGroupCount: 0,
        hasMore: networkHasMore,
        totalCount: record?.payload.totalCount,
      },
      fetchNextPage,
      hasMore: networkHasMore,
      isLoading: false,
      refetch: async () => {
        await network.refetch()
      },
    }
  }
  if (record && localError && localPages.length === 0) {
    return {
      data: undefined,
      meta: {
        source: 'download',
        capturedAt: record.capturedAt,
        availability: 'error',
        refreshing: network.isFetching || localLoading,
        incompleteGroupCount: 0,
      },
      fetchNextPage,
      hasMore: false,
      isLoading: localLoading,
      refetch: async () => {
        await network.refetch()
      },
    }
  }
  if (record && localPages.length > 0 && stableLocalViewPages) {
    // Local-first with pending overlay. `merged` already includes pending and
    // reuses on-screen references. Page boundaries are preserved (N pages stay
    // N pages); `hasMore` follows the local pagination source so the sentinel
    // does not switch sources mid-pagination.
    const pages = stableLocalViewPages
    return {
      data: {
        pages,
        addedIds: merged?.addedIds ?? [],
        updatedIds: merged?.updatedIds ?? [],
        pendingIds: merged?.pendingIds ?? pending.map((row) => row.id),
      },
      meta: {
        source: 'download',
        capturedAt: record.capturedAt,
        availability: 'ready',
        refreshing: network.isFetching || (isOnline && localLoading),
        incompleteGroupCount: 0,
        hasMore: record.payload.hasMore,
        totalCount: record.payload.totalCount,
      },
      fetchNextPage,
      hasMore: localMeta.hasMore,
      isLoading: localLoading,
      refetch: async () => {
        await network.refetch()
      },
    }
  }
  if (!record && groupStatus === 'unsupported') {
    return {
      data: undefined,
      meta: {
        source: 'download',
        capturedAt: null,
        availability: 'unsupported',
        refreshing: false,
        incompleteGroupCount: 0,
      },
      fetchNextPage,
      hasMore: false,
      isLoading: false,
      refetch: async () => {
        await network.refetch()
      },
    }
  }
  if (!record && network.error) {
    return {
      data: undefined,
      meta: {
        source: 'download',
        capturedAt: null,
        availability: 'missing',
        refreshing: false,
        incompleteGroupCount: 1,
      },
      fetchNextPage,
      hasMore: false,
      isLoading: network.isLoading || localLoading,
      refetch: async () => {
        await network.refetch()
      },
    }
  }
  const networkStalled = network.isPaused ?? false
  return {
    data: undefined,
    meta: {
      source: 'download',
      capturedAt: null,
      availability: network.error
        ? 'error'
        : networkStalled
          ? 'missing'
          : 'loading',
      refreshing: networkStalled ? false : network.isFetching || localLoading,
      incompleteGroupCount: 0,
    },
    fetchNextPage,
    hasMore: false,
    isLoading: !networkStalled,
    refetch: async () => {
      await network.refetch()
    },
  }
}

// --- Expense detail ----------------------------------------------------------

export function useOfflineExpense(
  groupId: string,
  expenseId: string,
): OfflineHookResult<{
  expense: unknown
  list?: unknown
  previousExpenseId?: string | null
  nextExpenseId?: string | null
  previousAvailable?: boolean
  nextAvailable?: boolean
}> {
  const network = trpc.groups.expenses.get.useQuery(
    { groupId, expenseId },
    { retry: false, placeholderData: keepPreviousData },
  )
  const { record, status: expenseGroupStatus } = useOfflineGroupRecord(groupId)
  const networkReady = !!network.data?.expense && !network.error
  const { namespace, generation } = useOfflineSession()
  const repository = useOfflineRepository()
  const lookupQueryKey = useMemo(
    () =>
      offlineQueryKey(
        namespace ?? '',
        generation,
        'expense',
        groupId,
        expenseId,
      ),
    [namespace, generation, groupId, expenseId],
  )
  const lookupInvalidateKeys = useMemo(() => [lookupQueryKey], [lookupQueryKey])
  useInvalidateOnCommit(lookupInvalidateKeys)
  const local = useQuery({
    queryKey: lookupQueryKey,
    queryFn: async () => {
      if (!repository || !namespace) return null
      // Indexed key reads in the worker: the main thread never copies
      // histories for a single detail view.
      const client = getDefaultOfflineQueryClient()
      const result = (await client.query({
        generation,
        namespace,
        kind: 'expense-detail',
        groupId,
        expenseId,
      })) as OfflineExpenseLookup
      return result.status === 'found' ? result : null
    },
    enabled: !!repository && !!namespace && !networkReady,
    // Effect-owned local bridge: TanStack retry stays OFF so service retries
    // never double with query retries (EFFECT_BRIDGE_QUERY_DEFAULTS).
    ...EFFECT_BRIDGE_QUERY_DEFAULTS,
    staleTime: 30_000,
  })
  if (networkReady && network.data) {
    return {
      data: { expense: network.data.expense },
      meta: {
        source: 'network',
        capturedAt: record?.capturedAt ?? null,
        availability: 'ready',
        refreshing: network.isFetching,
        incompleteGroupCount: 0,
      },
    }
  }
  if (expenseGroupStatus === 'unsupported') {
    return {
      data: undefined,
      meta: {
        source: 'download',
        capturedAt: null,
        availability: 'unsupported',
        refreshing: false,
        incompleteGroupCount: 0,
      },
    }
  }
  const lookup = local.data ?? null
  if (record && lookup) {
    if (lookup.status === 'found') {
      // Attachment-metadata variant: stored detail carries id/fileName/
      // contentType/width/height without a URL. Consumers render filename +
      // "Connect to view attachments" and never issue empty-src requests.
      return {
        data: {
          expense: lookup.detail,
          list: lookup.list,
          previousExpenseId: lookup.previousExpenseId,
          nextExpenseId: lookup.nextExpenseId,
          previousAvailable: lookup.previousAvailable,
          nextAvailable: lookup.nextAvailable,
        },
        meta: {
          source: 'download',
          capturedAt: record.capturedAt,
          availability: 'ready',
          refreshing: network.isFetching,
          incompleteGroupCount: 0,
        },
      }
    }
    return {
      data: undefined,
      meta: {
        source: 'download',
        capturedAt: record.capturedAt,
        availability: 'missing',
        refreshing: network.isFetching,
        incompleteGroupCount: 0,
        hasMore: record.payload.hasMore,
        totalCount: record.payload.totalCount,
      },
    }
  }
  const selection = metaFor({
    networkData: false,
    networkError: !!network.error,
    networkFetching: network.isFetching,
    networkPaused: network.isPaused ?? false,
    localReady: false,
    localMissing: true,
    capturedAt: null,
  })
  return { data: undefined, meta: selection }
}

// --- Balances ----------------------------------------------------------------

export type OfflineBalancesOptions = {
  linkInviteToken?: string
  viewKey?: string
}

export function useOfflineBalances(
  groupId: string,
  opts?: OfflineBalancesOptions,
): OfflineHookResult<{
  balances: unknown
  participants?: unknown
  dirtySince: Date | null
}> {
  const linkInviteToken = opts?.linkInviteToken
  const viewKey = opts?.viewKey
  // Snapshots are membership-only; link/view-key contexts never read them.
  const offlineEnabled = !linkInviteToken && !viewKey
  const network = trpc.groups.balances.list.useQuery(
    { groupId, linkInviteToken, viewKey },
    { retry: false, placeholderData: keepPreviousData },
  )
  const {
    record,
    status: balancesGroupStatus,
    lastConfirmedAt: balancesConfirmedAt,
  } = useOfflineGroupRecord(groupId)
  const networkReady = !!network.data && !network.error
  const stableNetworkBalances = useStableValue(network.data ?? null)
  const rawBalancesView = record ? getOfflineBalances(record) : null
  const stableBalancesView = useStableValue(rawBalancesView)
  if (networkReady) {
    return {
      data: {
        balances: stableNetworkBalances,
        dirtySince: record?.dirtySince ?? null,
      },
      meta: {
        source: 'network',
        capturedAt: record?.capturedAt ?? null,
        availability: 'ready',
        refreshing: network.isFetching,
        incompleteGroupCount: 0,
      },
    }
  }
  if (balancesGroupStatus === 'unsupported') {
    return {
      data: undefined,
      meta: {
        source: 'download',
        capturedAt: null,
        availability: 'unsupported',
        refreshing: false,
        incompleteGroupCount: 0,
      },
    }
  }
  if (offlineEnabled && record && stableBalancesView) {
    // Stored server response (full-ledger correct, not capped). Totals are
    // never inferred from filtered/list pages. Dirty or aged confirmations
    // warn through `freshness` instead of passing as current.
    // Stable mapper above reuses the previous view when content is equal.
    const view = stableBalancesView
    return {
      data: { balances: view.balances, dirtySince: view.dirtySince },
      meta: {
        source: 'download',
        capturedAt: view.capturedAt,
        availability: 'ready',
        refreshing: network.isFetching,
        incompleteGroupCount: 0,
        freshness: getOfflineFreshnessState({
          dirtySince: view.dirtySince,
          lastConfirmedAt: balancesConfirmedAt,
          capturedAt: view.capturedAt,
        }),
        lastConfirmedAt: balancesConfirmedAt,
      },
    }
  }
  const selection = metaFor({
    networkData: false,
    networkError: !!network.error,
    networkFetching: network.isFetching,
    networkPaused: network.isPaused ?? false,
    localReady: false,
    localMissing: true,
    capturedAt: null,
  })
  return { data: undefined, meta: selection }
}

// --- Subgroups ---------------------------------------------------------------

export type OfflineSubgroupsOptions = {
  groupId: string
  linkInviteToken?: string
  viewKey?: string
}

export function useOfflineSubgroups(
  options: OfflineSubgroupsOptions,
): OfflineHookResult<{
  enabled: boolean
  subgroups: Array<{ id: string; name: string; participantIds: string[] }>
  dirtySince: Date | null
}> {
  const { groupId, linkInviteToken, viewKey } = options
  // Snapshots are membership-only; link/view-key contexts never read them.
  const offlineEnabled = !linkInviteToken && !viewKey
  const network = trpc.groups.subgroups.list.useQuery(
    { groupId, linkInviteToken, viewKey },
    { retry: false },
  )
  const { record, status: subgroupsGroupStatus } =
    useOfflineGroupRecord(groupId)
  const networkReady = !!network.data && !network.error
  if (networkReady) {
    return {
      data: {
        enabled: network.data.enabled,
        subgroups: network.data.subgroups,
        dirtySince: record?.dirtySince ?? null,
      },
      meta: {
        source: 'network',
        capturedAt: record?.capturedAt ?? null,
        availability: 'ready',
        refreshing: network.isFetching,
        incompleteGroupCount: 0,
      },
    }
  }
  if (subgroupsGroupStatus === 'unsupported') {
    return {
      data: undefined,
      meta: {
        source: 'download',
        capturedAt: null,
        availability: 'unsupported',
        refreshing: false,
        incompleteGroupCount: 0,
      },
    }
  }
  if (offlineEnabled && record) {
    // Exact stored definitions (names + member ids + enabled flag), not the
    // settlement plan. Management stays connection-required.
    return {
      data: {
        enabled: record.payload.subgroups.enabled,
        subgroups: record.payload.subgroups.subgroups,
        dirtySince: record.dirtySince,
      },
      meta: {
        source: 'download',
        capturedAt: record.capturedAt,
        availability: 'ready',
        refreshing: network.isFetching,
        incompleteGroupCount: 0,
      },
    }
  }
  const selection = metaFor({
    networkData: false,
    networkError: !!network.error,
    networkFetching: network.isFetching,
    networkPaused: network.isPaused ?? false,
    localReady: false,
    localMissing: true,
    capturedAt: null,
  })
  return { data: undefined, meta: selection }
}

// --- Split presets -----------------------------------------------------------

export function useOfflineSplitPresets(groupId: string): OfflineHookResult<{
  presets: unknown
  canManageShared: boolean
  canManagePersonal: boolean
  groupDefaults: unknown
  personalDefaults: unknown
  effectiveDefaults: unknown
  dirtySince: Date | null
}> {
  const network = trpc.groups.splitPresets.list.useQuery(
    { groupId },
    { retry: false },
  )
  const { record, status: presetsGroupStatus } = useOfflineGroupRecord(groupId)
  const networkReady = !!network.data && !network.error
  if (networkReady) {
    return {
      data: {
        presets: network.data.presets,
        canManageShared: network.data.canManageShared,
        canManagePersonal: network.data.canManagePersonal,
        groupDefaults: network.data.groupDefaults,
        personalDefaults: network.data.personalDefaults,
        effectiveDefaults: network.data.effectiveDefaults,
        dirtySince: record?.dirtySince ?? null,
      },
      meta: {
        source: 'network',
        capturedAt: record?.capturedAt ?? null,
        availability: 'ready',
        refreshing: network.isFetching,
        incompleteGroupCount: 0,
      },
    }
  }
  if (presetsGroupStatus === 'unsupported') {
    return {
      data: undefined,
      meta: {
        source: 'download',
        capturedAt: null,
        availability: 'unsupported',
        refreshing: false,
        incompleteGroupCount: 0,
      },
    }
  }
  if (record) {
    // Viewer-scoped stored presets (shared + the viewer's personal presets).
    // Captured management flags never grant offline writes.
    const stored = record.payload.splitPresets
    return {
      data: {
        presets: stored.presets,
        canManageShared: stored.canManageShared,
        canManagePersonal: stored.canManagePersonal,
        groupDefaults: stored.groupDefaults,
        personalDefaults: stored.personalDefaults,
        effectiveDefaults: stored.effectiveDefaults,
        dirtySince: record.dirtySince,
      },
      meta: {
        source: 'download',
        capturedAt: record.capturedAt,
        availability: 'ready',
        refreshing: network.isFetching,
        incompleteGroupCount: 0,
      },
    }
  }
  const selection = metaFor({
    networkData: false,
    networkError: !!network.error,
    networkFetching: network.isFetching,
    networkPaused: network.isPaused ?? false,
    localReady: false,
    localMissing: true,
    capturedAt: null,
  })
  return { data: undefined, meta: selection }
}

// --- Budgets -----------------------------------------------------------------

export type OfflineBudgetsOptions = {
  groupId: string
  includeArchived?: boolean
  linkInviteToken?: string
  viewKey?: string
}

export function useOfflineBudgets(
  options: OfflineBudgetsOptions,
): OfflineHookResult<{
  budgets: unknown[]
  dirtySince: Date | null
}> {
  const { groupId, linkInviteToken, viewKey } = options
  const includeArchived = options?.includeArchived ?? false
  // Snapshots are membership-only; link/view-key contexts never read them.
  const offlineEnabled = !linkInviteToken && !viewKey
  const network = trpc.groups.budgets.list.useQuery(
    { groupId, includeArchived, linkInviteToken, viewKey },
    { retry: false },
  )
  const { record, status: budgetsGroupStatus } = useOfflineGroupRecord(groupId)
  const networkReady = !!network.data && !network.error
  if (networkReady) {
    return {
      data: {
        budgets: network.data.budgets as unknown[],
        dirtySince: record?.dirtySince ?? null,
      },
      meta: {
        source: 'network',
        capturedAt: record?.capturedAt ?? null,
        availability: 'ready',
        refreshing: network.isFetching,
        incompleteGroupCount: 0,
      },
    }
  }
  if (budgetsGroupStatus === 'unsupported') {
    return {
      data: undefined,
      meta: {
        source: 'download',
        capturedAt: null,
        availability: 'unsupported',
        refreshing: false,
        incompleteGroupCount: 0,
      },
    }
  }
  if (offlineEnabled && record) {
    // Stored budgets with server-computed summaries. Same archive filtering
    // as the live list; dirty snapshots warn instead of passing as current.
    const stored = (
      record.payload.budgets as Array<{ archived?: boolean }>
    ).filter((budget) => includeArchived || !budget.archived)
    return {
      data: { budgets: stored, dirtySince: record.dirtySince },
      meta: {
        source: 'download',
        capturedAt: record.capturedAt,
        availability: 'ready',
        refreshing: network.isFetching,
        incompleteGroupCount: 0,
      },
    }
  }
  const selection = metaFor({
    networkData: false,
    networkError: !!network.error,
    networkFetching: network.isFetching,
    networkPaused: network.isPaused ?? false,
    localReady: false,
    localMissing: true,
    capturedAt: null,
  })
  return { data: undefined, meta: selection }
}

export type OfflineBudgetOptions = {
  groupId: string
  budgetId: string
  linkInviteToken?: string
  viewKey?: string
}

export function useOfflineBudget(
  options: OfflineBudgetOptions,
): OfflineHookResult<{
  budget: unknown
  dirtySince: Date | null
}> {
  const { groupId, budgetId, linkInviteToken, viewKey } = options
  // Snapshots are membership-only; link/view-key contexts never read them.
  const offlineEnabled = !linkInviteToken && !viewKey
  const network = trpc.groups.budgets.get.useQuery(
    { groupId, budgetId, linkInviteToken, viewKey },
    { retry: false, enabled: !!budgetId },
  )
  const { record, status: budgetGroupStatus } = useOfflineGroupRecord(groupId)
  const networkReady = !!network.data && !network.error
  if (networkReady) {
    return {
      data: {
        budget: (network.data as { budget?: unknown }).budget,
        dirtySince: record?.dirtySince ?? null,
      },
      meta: {
        source: 'network',
        capturedAt: record?.capturedAt ?? null,
        availability: 'ready',
        refreshing: network.isFetching,
        incompleteGroupCount: 0,
      },
    }
  }
  if (budgetGroupStatus === 'unsupported') {
    return {
      data: undefined,
      meta: {
        source: 'download',
        capturedAt: null,
        availability: 'unsupported',
        refreshing: false,
        incompleteGroupCount: 0,
      },
    }
  }
  if (offlineEnabled && record) {
    const stored = (record.payload.budgets as Array<{ id?: string }>).find(
      (budget) => budget.id === budgetId,
    )
    if (stored) {
      return {
        data: { budget: stored, dirtySince: record.dirtySince },
        meta: {
          source: 'download',
          capturedAt: record.capturedAt,
          availability: 'ready',
          refreshing: network.isFetching,
          incompleteGroupCount: 0,
        },
      }
    }
    return {
      data: undefined,
      meta: {
        source: 'download',
        capturedAt: record.capturedAt,
        availability: 'missing',
        refreshing: network.isFetching,
        incompleteGroupCount: 0,
      },
    }
  }
  const selection = metaFor({
    networkData: false,
    networkError: !!network.error,
    networkFetching: network.isFetching,
    networkPaused: network.isPaused ?? false,
    localReady: false,
    localMissing: true,
    capturedAt: null,
  })
  return { data: undefined, meta: selection }
}

// --- Expense comments ----------------------------------------------------------

export function useOfflineExpenseComments(
  groupId: string,
  expenseId: string,
): OfflineHookResult<{
  comments: unknown[]
}> {
  const detail = useOfflineExpense(groupId, expenseId)
  if (
    detail.meta.source === 'download' &&
    detail.meta.availability === 'ready'
  ) {
    const comments = (
      detail.data as { expense?: { comments?: unknown[] } } | undefined
    )?.expense?.comments
    if (Array.isArray(comments)) {
      return { data: { comments }, meta: detail.meta }
    }
  }
  return { data: undefined, meta: detail.meta }
}

// --- Shared expenses -----------------------------------------------------------

/**
 * Server access denial for shared-expense endpoints: 403/404 HTTP shapes and
 * tRPC FORBIDDEN/NOT_FOUND codes (including nested causes). Callers must not
 * serve cached network data or downloaded snapshots on a denial.
 */
export function isSharedExpenseAccessDeniedError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const record = error as {
    data?: { code?: unknown; httpStatus?: unknown } | null
    status?: unknown
    statusCode?: unknown
    cause?: unknown
  }
  if (isSharedExpenseAccessDeniedError(record.cause)) return true
  if (record.data?.code === 'NOT_FOUND' || record.data?.code === 'FORBIDDEN') {
    return true
  }
  for (const status of [
    record.status,
    record.statusCode,
    record.data?.httpStatus,
  ]) {
    if (status === 403 || status === 404) return true
  }
  return false
}

/**
 * Shared-expense detail adapter (read-only): live `sharedExpenses.get` wins
 * when available, otherwise the authorized record downloaded into a group
 * snapshot renders by id. Namespace/generation scoping keeps account switches
 * and revocations fenced through the shared worker query path; server access
 * denials and revoked namespaces always resolve as missing.
 */
export function useOfflineSharedExpense(
  sharedExpenseId: string,
): OfflineHookResult<{
  sharedExpense: unknown
}> {
  const isOnline = useOnlineStatus()
  const network = trpc.sharedExpenses.get.useQuery(
    { sharedExpenseId },
    { retry: false, enabled: isOnline, placeholderData: keepPreviousData },
  )
  const { namespace, generation } = useOfflineSession()
  const repository = useOfflineRepository()
  const accessDenied = isSharedExpenseAccessDeniedError(network.error)
  const namespaceRevoked = namespace ? hasRevokedMarker(namespace) : false
  const networkReady =
    !accessDenied && !!network.data?.sharedExpense && !network.error
  const lookupQueryKey = useMemo(
    () =>
      offlineQueryKey(
        namespace ?? '',
        generation,
        'shared-expense',
        sharedExpenseId,
      ),
    [namespace, generation, sharedExpenseId],
  )
  const lookupInvalidateKeys = useMemo(() => [lookupQueryKey], [lookupQueryKey])
  useInvalidateOnCommit(lookupInvalidateKeys)
  const local = useQuery({
    queryKey: lookupQueryKey,
    queryFn: async () => {
      if (!repository || !namespace) return null
      // Synchronous revocation marker fences reads while IDB cleanup runs.
      if (hasRevokedMarker(namespace)) return null
      const client = getDefaultOfflineQueryClient()
      return (await client.query({
        generation,
        namespace,
        kind: 'shared-expense-detail',
        sharedExpenseId,
      })) as
        | {
            status: 'found'
            sharedExpense: unknown
            capturedAt?: Date | null
          }
        | { status: 'missing' }
    },
    enabled:
      !!repository &&
      !!namespace &&
      !!sharedExpenseId &&
      !networkReady &&
      !accessDenied &&
      !namespaceRevoked,
    // Effect-owned local bridge: TanStack retry stays OFF so service retries
    // never double with query retries (EFFECT_BRIDGE_QUERY_DEFAULTS).
    ...EFFECT_BRIDGE_QUERY_DEFAULTS,
    staleTime: 30_000,
  })
  if (accessDenied || namespaceRevoked) {
    return {
      data: undefined,
      meta: {
        source: 'download',
        capturedAt: null,
        availability: 'missing',
        refreshing: false,
        incompleteGroupCount: 0,
      },
    }
  }
  if (networkReady && network.data) {
    return {
      data: { sharedExpense: network.data.sharedExpense },
      meta: {
        source: 'network',
        capturedAt: null,
        availability: 'ready',
        refreshing: network.isFetching,
        incompleteGroupCount: 0,
      },
    }
  }
  const localResult = local.data ?? null
  if (localResult?.status === 'found') {
    return {
      data: { sharedExpense: localResult.sharedExpense },
      meta: {
        source: 'download',
        capturedAt: localResult.capturedAt ?? null,
        availability: 'ready',
        refreshing: network.isFetching,
        incompleteGroupCount: 0,
      },
    }
  }
  const localMissing =
    localResult?.status === 'missing' ||
    local.isError ||
    (!local.isLoading && !localResult)
  const selection = metaFor({
    networkData: false,
    networkError: !!network.error,
    networkFetching: network.isFetching,
    networkPaused: network.isPaused ?? false,
    localReady: false,
    localMissing,
    capturedAt: null,
  })
  return { data: undefined, meta: selection }
}

/**
 * Downloaded comment history for a shared expense. Returns comments only when
 * the shared-expense detail came from the local download; live comment lists
 * stay authoritative online.
 */
export function useOfflineSharedExpenseComments(
  sharedExpenseId: string,
): OfflineHookResult<{
  comments: unknown[]
}> {
  const detail = useOfflineSharedExpense(sharedExpenseId)
  if (
    detail.meta.source === 'download' &&
    detail.meta.availability === 'ready'
  ) {
    const comments = (
      detail.data as { sharedExpense?: { comments?: unknown[] } } | undefined
    )?.sharedExpense?.comments
    if (Array.isArray(comments)) {
      return { data: { comments }, meta: detail.meta }
    }
  }
  return { data: undefined, meta: detail.meta }
}

export type OfflineSharedExpensesOptions = {
  /**
   * Exact downloaded group snapshot to read; takes precedence over account
   * scope.
   */
  friendGroupId?: string
  friendAccountId?: string
  enabled?: boolean
}

/**
 * Reusable shared-expenses list adapter for list/timeline consumers. Scoped to
 * an exact `friendGroupId`, it reads only that downloaded group's snapshot
 * (including pending invitees) and scopes BEFORE cross-group dedupe; scoped to
 * a `friendAccountId`, live `listForFriend` wins; otherwise downloaded
 * snapshots are merged and ordered like the live list. Account-scoped and
 * invalidated by the same offline commit lifecycle.
 */
export function useOfflineSharedExpenses(
  options?: OfflineSharedExpensesOptions,
): OfflineHookResult<{
  sharedExpenses: unknown[]
}> {
  const friendGroupId = options?.friendGroupId
  const friendAccountId = options?.friendAccountId
  const enabled = options?.enabled ?? true
  const network = trpc.sharedExpenses.listForFriend.useQuery(
    { friendAccountId: friendAccountId ?? '' },
    {
      retry: false,
      enabled: !!friendAccountId && !friendGroupId && enabled,
    },
  )
  const { namespace, generation } = useOfflineSession()
  const repository = useOfflineRepository()
  const accessDenied =
    !friendGroupId && isSharedExpenseAccessDeniedError(network.error)
  const namespaceRevoked = namespace ? hasRevokedMarker(namespace) : false
  const networkReady =
    !friendGroupId &&
    !accessDenied &&
    !network.isPlaceholderData &&
    !!network.data?.sharedExpenses &&
    !network.error
  const listQueryKey = useMemo(
    () =>
      offlineQueryKey(
        namespace ?? '',
        generation,
        'shared-expenses',
        friendGroupId ? 'group' : 'account',
        friendGroupId ?? friendAccountId ?? 'all',
      ),
    [namespace, generation, friendGroupId, friendAccountId],
  )
  const listInvalidateKeys = useMemo(() => [listQueryKey], [listQueryKey])
  useInvalidateOnCommit(listInvalidateKeys)
  const local = useQuery({
    queryKey: listQueryKey,
    queryFn: async () => {
      if (!repository || !namespace) return null
      if (hasRevokedMarker(namespace)) return null
      const client = getDefaultOfflineQueryClient()
      return (await client.query({
        generation,
        namespace,
        kind: 'shared-expenses',
        ...(friendGroupId ? { friendGroupId } : {}),
        ...(friendAccountId ? { friendAccountId } : {}),
      })) as { sharedExpenses: unknown[] }
    },
    enabled:
      !!repository &&
      !!namespace &&
      enabled &&
      !networkReady &&
      !accessDenied &&
      !namespaceRevoked,
    // Effect-owned local bridge: TanStack retry stays OFF so service retries
    // never double with query retries (EFFECT_BRIDGE_QUERY_DEFAULTS).
    ...EFFECT_BRIDGE_QUERY_DEFAULTS,
    staleTime: 30_000,
  })
  if (accessDenied || namespaceRevoked) {
    return {
      data: undefined,
      meta: {
        source: 'download',
        capturedAt: null,
        availability: 'missing',
        refreshing: false,
        incompleteGroupCount: 0,
      },
    }
  }
  if (networkReady && network.data) {
    return {
      data: { sharedExpenses: network.data.sharedExpenses as unknown[] },
      meta: {
        source: 'network',
        capturedAt: null,
        availability: 'ready',
        refreshing: network.isFetching,
        incompleteGroupCount: 0,
      },
    }
  }
  if (local.data) {
    return {
      data: { sharedExpenses: local.data.sharedExpenses },
      meta: {
        source: 'download',
        capturedAt: null,
        availability: 'ready',
        refreshing: network.isFetching,
        incompleteGroupCount: 0,
      },
    }
  }
  const selection = metaFor({
    networkData: false,
    networkError: !!network.error,
    networkFetching: network.isFetching,
    networkPaused: network.isPaused ?? false,
    localReady: false,
    localMissing: local.isError || (!local.isLoading && !local.data),
    capturedAt: null,
  })
  return { data: undefined, meta: selection }
}

// --- Activities ----------------------------------------------------------------

export type OfflineActivitiesOptions = {
  groupId: string
  limit?: number
  enabled?: boolean
  linkInviteToken?: string
  viewKey?: string
}

export function useOfflineActivities(
  options: OfflineActivitiesOptions,
): OfflineHookResult<{
  pages: Array<{ activities: unknown[]; hasMore: boolean }>
  activityTotalCount: number
  activityHasMore: boolean
  dirtySince?: Date | null
}> & {
  fetchNextPage: () => Promise<void>
  hasMore: boolean
  isLoading: boolean
} {
  const { groupId, limit = 20, linkInviteToken, viewKey } = options
  // Snapshots are membership-only; link/view-key contexts never read them.
  const offlineEnabled = !linkInviteToken && !viewKey
  const network = trpc.groups.activities.list.useInfiniteQuery(
    { groupId, limit, linkInviteToken, viewKey },
    {
      enabled: options.enabled ?? true,
      getNextPageParam: (page) =>
        (page as unknown as { hasMore?: boolean; nextCursor?: number }).hasMore
          ? ((page as unknown as { nextCursor?: number }).nextCursor ??
            undefined)
          : undefined,
      retry: false,
    },
  )
  const {
    record,
    status: activitiesGroupStatus,
    version,
  } = useOfflineGroupRecord(groupId)
  const [pageCount, setPageCount] = useState(1)
  // Reset pagination when the group or its snapshot version changes.
  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- reset local pagination after the source version changes.
    setPageCount(1)
  }, [groupId, version])

  const fetchNextPage = async (): Promise<void> => {
    if (network.data?.pages?.length && !network.error) {
      await network.fetchNextPage()
      return
    }
    if (!record) return
    const cached = record.payload.activities as unknown[]
    if (cached.length > pageCount * limit) {
      setPageCount((count) => count + 1)
    }
  }

  const networkReady = !!network.data?.pages?.length && !network.error
  if (networkReady && network.data) {
    const pages = network.data.pages.map((page) => ({
      activities: (page as unknown as { activities: unknown[] }).activities,
      hasMore: (page as unknown as { hasMore: boolean }).hasMore,
    }))
    const last = network.data.pages.at(-1) as unknown as
      | { hasMore?: boolean }
      | undefined
    return {
      data: {
        pages,
        activityTotalCount: 0,
        activityHasMore: false,
      },
      meta: {
        source: 'network',
        capturedAt: record?.capturedAt ?? null,
        availability: 'ready',
        refreshing: network.isFetching,
        incompleteGroupCount: 0,
      },
      fetchNextPage,
      hasMore: last?.hasMore ?? false,
      isLoading: false,
    }
  }
  if (activitiesGroupStatus === 'unsupported') {
    return {
      data: undefined,
      meta: {
        source: 'download',
        capturedAt: null,
        availability: 'unsupported',
        refreshing: false,
        incompleteGroupCount: 0,
      },
      fetchNextPage,
      hasMore: false,
      isLoading: false,
    }
  }
  if (offlineEnabled && record) {
    // Cached recent window, newest first. Older feed history stays
    // online-only; activityHasMore discloses the boundary instead of passing
    // the window off as complete. Membership-only: link/view-key contexts
    // never read the snapshot.
    const cached = record.payload.activities as unknown[]
    const visible = cached.slice(0, pageCount * limit)
    const localHasMore = visible.length < cached.length
    const pages = [
      {
        activities: visible,
        hasMore: localHasMore,
      },
    ]
    return {
      data: {
        pages,
        activityTotalCount: record.payload.activityTotalCount,
        activityHasMore: record.payload.activityHasMore,
        dirtySince: record.dirtySince,
      },
      meta: {
        source: 'download',
        capturedAt: record.capturedAt,
        availability: 'ready',
        refreshing: network.isFetching,
        incompleteGroupCount: 0,
      },
      fetchNextPage,
      hasMore: localHasMore,
      isLoading: false,
    }
  }
  if (network.error) {
    return {
      data: undefined,
      meta: {
        source: 'download',
        capturedAt: null,
        availability: 'missing',
        refreshing: false,
        incompleteGroupCount: 0,
      },
      fetchNextPage,
      hasMore: false,
      isLoading: network.isLoading,
    }
  }
  const networkStalled = network.isPaused ?? false
  return {
    data: undefined,
    meta: {
      source: 'download',
      capturedAt: null,
      availability: networkStalled ? 'missing' : 'loading',
      refreshing: networkStalled ? false : network.isFetching,
      incompleteGroupCount: 0,
    },
    fetchNextPage,
    hasMore: false,
    isLoading: !networkStalled,
  }
}

// --- Global expenses ----------------------------------------------------------

export type OfflineGlobalOptions = GlobalQueryInput & {
  limit?: number
  locale?: string
}

export type OfflineGlobalHookOptions = {
  networkEnabled?: boolean
}

export function useOfflineGlobalExpenses(
  input: OfflineGlobalOptions,
  opts?: OfflineGlobalHookOptions,
): OfflineHookResult<{
  pages: Array<{ expenses: unknown[]; hasMore: boolean }>
  currencyError: 'currency-required' | null
  dirtyGroupCount: number
}> & {
  fetchNextPage: () => Promise<void>
  hasMore: boolean
  isLoading: boolean
} {
  const networkEnabled = opts?.networkEnabled ?? true
  const isOnline = useOnlineStatus()
  const { namespace, generation } = useOfflineSession()
  const repository = useOfflineRepository()
  const { catalog } = useOfflineCatalog()
  const network = trpc.expenses.list.useInfiniteQuery(
    {
      limit: input.limit ?? OFFLINE_LOCAL_PAGE_SIZE,
      locale: input.locale,
      query:
        (input as { search?: string }).search ??
        (input as { query?: string }).query,
      groupIds: input.groupIds,
      includeArchived: input.includeArchived ?? false,
      categories: input.categories,
      paidBy: input.paidBy as never,
      paidByMatch: input.paidByMatch,
      paidFor: input.paidFor as never,
      paidForMatch: input.paidForMatch,
      hideSettlements: input.hideSettlements,
      dateFrom: input.dateFrom,
      dateTo: input.dateTo,
      minAmount: input.minAmount,
      maxAmount: input.maxAmount,
      currencies: input.currencies,
      sortBy: input.sortBy ?? 'expenseDate',
      sortDir: input.sortDir ?? 'desc',
    },
    {
      getNextPageParam: (page) =>
        (page as { nextCursor?: string | null }).nextCursor ?? undefined,
      retry: false,
      enabled: networkEnabled,
      placeholderData: keepPreviousData,
    },
  )
  const inputRef = useRef(input)
  useEffect(() => {
    inputRef.current = input
  }, [input])
  const [localError, setLocalError] = useState(false)
  const inputKey = useMemo(() => JSON.stringify(input), [input])
  const [localPages, setLocalPages] = useState<unknown[][]>([])
  const [localState, setLocalState] = useState<{
    nextOffset: number | null
    hasMore: boolean
    incompleteGroupCount: number
    dirtyGroupCount: number
    currencyError: 'currency-required' | null
    truncatedGroupCount: number
    truncatedTotalCount: number | null
  }>({
    nextOffset: null,
    hasMore: false,
    incompleteGroupCount: 0,
    dirtyGroupCount: 0,
    currencyError: null,
    truncatedGroupCount: 0,
    truncatedTotalCount: null,
  })
  const [localLoading, setLocalLoading] = useState(false)
  const requestIdRef = useRef(0)
  // Publication digest pin: a move restarts pagination instead of mixing
  // pages across publications.
  const digestRef = useRef<string | null>(null)
  // Recommit tick: a new commitNonce (same-second recommit included) must
  // reload global pagination even though the catalog is unchanged.
  const [commitTick, setCommitTick] = useState(0)
  useEffect(() => {
    const shouldBump = (type?: string) =>
      type === 'committed' ||
      type === 'catalog-changed' ||
      type === 'dirty' ||
      type === 'cleared'
    const handler = (event: StorageEvent) => {
      if (event.key !== 'spliit:offline:event' || !event.newValue) return
      try {
        const parsed = JSON.parse(event.newValue) as { type?: string }
        if (shouldBump(parsed.type)) {
          setCommitTick((value) => value + 1)
        }
      } catch {
        // Ignore malformed fallback events.
      }
    }
    const localHandler = (event: Event) => {
      const type = (event as CustomEvent).detail?.type as string | undefined
      if (shouldBump(type)) setCommitTick((value) => value + 1)
    }
    window.addEventListener('storage', handler)
    window.addEventListener('spliit:offline:event-local', localHandler)
    return () => {
      window.removeEventListener('storage', handler)
      window.removeEventListener('spliit:offline:event-local', localHandler)
    }
  }, [])

  useEffect(() => {
    const requestId = (requestIdRef.current += 1)
    if (!repository || !namespace || !catalog) return
    let cancelled = false
    if (
      networkEnabled &&
      isOnline &&
      !network.error &&
      network.data?.pages?.length
    )
      return
    const run = async () => {
      setLocalLoading(true)
      setLocalError(false)
      try {
        const parsed = inputRef.current
        const client = getDefaultOfflineQueryClient()
        const result = (await client.query({
          generation,
          namespace,
          kind: 'global-expenses',
          filter: parsed,
          offset: 0,
          limit: parsed.limit ?? OFFLINE_LOCAL_PAGE_SIZE,
        })) as {
          rows: unknown[]
          nextOffset: number | null
          hasMore: boolean
          incompleteGroupCount: number
          dirtyGroupCount: number
          currencyError: 'currency-required' | null
          truncatedGroupCount: number
          truncatedTotalCount: number | null
          revisionDigest: string
        }
        if (cancelled || requestId !== requestIdRef.current) return
        digestRef.current = result.revisionDigest
        setLocalPages([toOfflineListRows(result.rows)])
        setLocalState({
          nextOffset: result.nextOffset,
          hasMore: result.hasMore,
          incompleteGroupCount: result.incompleteGroupCount,
          dirtyGroupCount: result.dirtyGroupCount,
          currencyError: result.currencyError,
          truncatedGroupCount: result.truncatedGroupCount ?? 0,
          truncatedTotalCount: result.truncatedTotalCount ?? null,
        })
      } catch {
        if (!cancelled && requestId === requestIdRef.current) {
          setLocalPages([])
          setLocalError(true)
        }
      } finally {
        if (!cancelled && requestId === requestIdRef.current)
          setLocalLoading(false)
      }
    }
    void run()
    return () => {
      cancelled = true
    }
  }, [
    repository,
    namespace,
    generation,
    catalog,
    inputKey,
    commitTick,
    network.data?.pages?.length,
    isOnline,
    network.error,
    networkEnabled,
  ])

  const fetchNextPage = async (): Promise<void> => {
    if (
      networkEnabled &&
      isOnline &&
      !network.error &&
      network.data?.pages?.length
    ) {
      await network.fetchNextPage()
      return
    }
    if (!repository || !namespace || !catalog || localState.nextOffset == null)
      return
    const requestId = requestIdRef.current
    try {
      const parsed = inputRef.current
      const client = getDefaultOfflineQueryClient()
      const result = (await client.query({
        generation,
        namespace,
        kind: 'global-expenses',
        filter: parsed,
        offset: localState.nextOffset,
        limit: parsed.limit ?? OFFLINE_LOCAL_PAGE_SIZE,
      })) as {
        rows: unknown[]
        nextOffset: number | null
        hasMore: boolean
        incompleteGroupCount: number
        dirtyGroupCount: number
        currencyError: 'currency-required' | null
        truncatedGroupCount: number
        truncatedTotalCount: number | null
        revisionDigest: string
      }
      if (requestId !== requestIdRef.current) return
      if (
        digestRef.current !== null &&
        result.revisionDigest !== digestRef.current
      ) {
        digestRef.current = result.revisionDigest
        setLocalPages([toOfflineListRows(result.rows)])
      } else {
        digestRef.current = result.revisionDigest
        setLocalPages((pages) => [...pages, toOfflineListRows(result.rows)])
      }
      setLocalState({
        nextOffset: result.nextOffset,
        hasMore: result.hasMore,
        incompleteGroupCount: result.incompleteGroupCount,
        dirtyGroupCount: result.dirtyGroupCount,
        currencyError: result.currencyError,
        truncatedGroupCount: result.truncatedGroupCount ?? 0,
        truncatedTotalCount: result.truncatedTotalCount ?? null,
      })
    } catch {
      // Ignore page failures; the current pages stay readable.
    }
  }

  const networkReady =
    networkEnabled &&
    isOnline &&
    !!network.data?.pages?.length &&
    !network.error
  if (networkReady && network.data) {
    return {
      data: {
        pages: network.data.pages.map((page) => ({
          expenses: (page as unknown as { expenses: unknown[] }).expenses,
          hasMore: (page as unknown as { hasMore: boolean }).hasMore,
        })),
        currencyError: null,
        dirtyGroupCount: 0,
      },
      meta: {
        source: 'network',
        capturedAt: null,
        availability: 'ready',
        refreshing: network.isFetching,
        incompleteGroupCount: 0,
      },
      fetchNextPage,
      hasMore:
        (
          network.data.pages.at(-1) as unknown as
            | { hasMore?: boolean }
            | undefined
        )?.hasMore ?? false,
      isLoading: false,
    }
  }
  if (catalog && localPages.length > 0) {
    const truncated = localState.truncatedGroupCount > 0
    return {
      data: {
        pages: localPages.map((expenses) => ({
          expenses,
          hasMore: localState.hasMore,
        })),
        currencyError: localState.currencyError,
        dirtyGroupCount: localState.dirtyGroupCount,
      },
      meta: {
        source: 'download',
        capturedAt: catalog.capturedAt,
        availability: 'ready',
        refreshing: network.isFetching,
        incompleteGroupCount: localState.incompleteGroupCount,
        hasMore: truncated,
        totalCount: localState.truncatedTotalCount ?? undefined,
        truncatedGroupCount: localState.truncatedGroupCount,
      },
      fetchNextPage,
      hasMore: localState.hasMore,
      isLoading: localLoading,
    }
  }
  const globallyStalled = network.isPaused ?? false
  return {
    data: undefined,
    meta: {
      source: 'download',
      capturedAt: null,
      availability:
        localError || network.error
          ? 'error'
          : globallyStalled
            ? 'missing'
            : 'loading',
      refreshing: globallyStalled ? false : network.isFetching || localLoading,
      incompleteGroupCount: 0,
    },
    fetchNextPage,
    hasMore: false,
    isLoading: !globallyStalled,
  }
}

// --- Filter options -----------------------------------------------------------

export function useOfflineFilterOptions(): OfflineHookResult<
  ReturnType<typeof buildOfflineFilterOptions>
> {
  const network = trpc.expenses.filterOptions.useQuery(undefined, {
    retry: false,
    placeholderData: keepPreviousData,
  })
  const { namespace, generation } = useOfflineSession()
  const repository = useOfflineRepository()
  const networkReadyForCatalog = !!network.data && !network.error
  const { catalog } = useOfflineCatalog({
    networkReady: networkReadyForCatalog,
  })
  const filterOptionsQueryKey = useMemo(
    () => offlineQueryKey(namespace ?? '', generation, 'filter-options'),
    [namespace, generation],
  )
  const filterOptionsInvalidateKeys = useMemo(
    () => [filterOptionsQueryKey],
    [filterOptionsQueryKey],
  )
  const local = useQuery({
    queryKey: filterOptionsQueryKey,
    queryFn: async () => {
      if (!repository || !namespace || !catalog) return null
      // No remote prerequisite before offline list rendering: the worker
      // derives options from lightweight records via Dexie.
      const client = getDefaultOfflineQueryClient()
      const result = (await client.query({
        generation,
        namespace,
        kind: 'filter-options',
      })) as ReturnType<typeof buildOfflineFilterOptions> & {
        revisionDigest: string
      }
      return result
    },
    enabled: !!repository && !!namespace && !!catalog,
    // Effect-owned local bridge: TanStack retry stays OFF so service retries
    // never double with query retries (EFFECT_BRIDGE_QUERY_DEFAULTS).
    ...EFFECT_BRIDGE_QUERY_DEFAULTS,
    staleTime: 30_000,
  })
  useInvalidateOnCommit(filterOptionsInvalidateKeys)
  const networkReady = !!network.data && !network.error
  if (networkReady) {
    return {
      data: network.data as unknown as ReturnType<
        typeof buildOfflineFilterOptions
      >,
      meta: {
        source: 'network',
        capturedAt: null,
        availability: 'ready',
        refreshing: network.isFetching,
        incompleteGroupCount: 0,
      },
    }
  }
  if (local.data) {
    return {
      data: local.data,
      meta: {
        source: 'download',
        capturedAt: catalog?.capturedAt ?? null,
        availability: 'ready',
        refreshing: network.isFetching,
        incompleteGroupCount: local.data.incompleteGroupCount,
      },
    }
  }
  const selection = metaFor({
    networkData: false,
    networkError: !!network.error,
    networkFetching: network.isFetching,
    networkPaused: network.isPaused ?? false,
    localReady: false,
    localMissing: !local.isLoading,
    capturedAt: null,
  })
  return { data: undefined, meta: selection }
}

export type { OfflineReadMeta, OfflineSource, OfflineAvailability }
export { useCurrentAccount }
