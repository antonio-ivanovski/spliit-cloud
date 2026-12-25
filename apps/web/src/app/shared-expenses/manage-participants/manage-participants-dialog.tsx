import type { TFunction } from 'i18next'
import { CheckCircle2, Loader2, Search, Users } from 'lucide-react'
import { useCallback, useId, useMemo, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'

import { AccountAvatar } from '@/components/account-avatar'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import {
  ResponsiveDialog,
  ResponsiveDialogBody,
  ResponsiveDialogContent,
  ResponsiveDialogDescription,
  ResponsiveDialogFooter,
  ResponsiveDialogHeader,
  ResponsiveDialogTitle,
} from '@/components/ui/responsive-dialog'
import { Skeleton } from '@/components/ui/skeleton'
import { useToast } from '@/components/ui/use-toast'
import { useLocale } from '@/i18n/react'
import { invalidateAccountGroupLists } from '@/lib/invalidate-account-groups'
import { useNotifyOfflineMutation } from '@/lib/offline/provider'
import {
  isOfflineWriteError,
  notifyOfflineWriteBlocked,
} from '@/lib/offline/write-guard'
import { useCurrentAccount } from '@/lib/use-current-account'
import { useOnlineStatus } from '@/lib/use-online-status'
import { cn, formatCurrency, getCurrencyFromGroup } from '@/lib/utils'
import { trpc } from '@/trpc/client'
import type { Currency } from '@spliit/domain'

import {
  buildParticipantChangeInput,
  participantChangeKey,
  targetOptionsFor,
  type ManagerFriend,
  type ManagerParticipant,
  type PrepareParticipantsResult,
  type PreviewParticipant,
  type PreviewBlocker,
  type TargetOption,
  type TargetSelections,
} from './manage-participants-types'

type ManageText = TFunction<'translation', 'SharedExpenses.manageParticipants'>

function errorCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined
  const data = (error as { data?: { code?: unknown } }).data
  if (typeof data?.code === 'string') return data.code
  const code = (error as { code?: unknown }).code
  return typeof code === 'string' ? code : undefined
}

function errorMessage(error: unknown): string | undefined {
  return error instanceof Error && error.message ? error.message : undefined
}

function useManageText(): ManageText {
  const { t } = useTranslation(undefined, {
    keyPrefix: 'SharedExpenses.manageParticipants',
  })
  return t
}

function PendingBadge({ children }: { children: ReactNode }) {
  return (
    <span className="inline-flex shrink-0 items-center rounded-full border border-amber-300 bg-amber-50 px-1.5 py-0.5 text-[10px] leading-none font-medium text-amber-800 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-100">
      {children}
    </span>
  )
}

function StatusBadge({
  children,
  tone = 'muted',
}: {
  children: ReactNode
  tone?: 'muted' | 'added' | 'removed'
}) {
  return (
    <span
      className={cn(
        'inline-flex shrink-0 items-center rounded-full border px-1.5 py-0.5 text-[10px] leading-none font-medium',
        tone === 'added' &&
          'border-emerald-300 bg-emerald-50 text-emerald-800 dark:border-emerald-800 dark:bg-emerald-950 dark:text-emerald-100',
        tone === 'removed' &&
          'border-destructive/40 bg-destructive/10 text-destructive',
        tone === 'muted' && 'bg-muted/50 text-muted-foreground',
      )}
    >
      {children}
    </span>
  )
}

function BalanceSummary({
  before,
  after,
  formatMoney,
  tm,
}: {
  before: { paidMinor: number; owedMinor: number } | null
  after: { paidMinor: number; owedMinor: number } | null
  formatMoney: (minor: number) => string
  tm: ManageText
}) {
  const showAfter =
    after !== null &&
    (before === null ||
      after.paidMinor !== before.paidMinor ||
      after.owedMinor !== before.owedMinor)
  return (
    <div className="mt-0.5 text-xs text-muted-foreground tabular-nums">
      {before ? (
        <span className="block">
          {tm('balanceSummary', {
            paid: formatMoney(before.paidMinor),
            share: formatMoney(before.owedMinor),
          })}
        </span>
      ) : null}
      {showAfter && after ? (
        <span className="mt-0.5 block text-xs font-medium text-foreground">
          {tm('afterBalanceSummary', {
            paid: formatMoney(after.paidMinor),
            share: formatMoney(after.owedMinor),
          })}
        </span>
      ) : null}
      {!before && !after ? (
        <span className="block">{tm('newParticipantHint')}</span>
      ) : null}
    </div>
  )
}

function TargetOptionRow({
  option,
  checked,
  side,
  onToggleTarget,
  tm,
}: {
  option: TargetOption
  checked: boolean
  side: 'paidBy' | 'paidFor'
  onToggleTarget: (
    side: 'paidBy' | 'paidFor',
    key: string,
    checked: boolean,
  ) => void
  tm: ManageText
}) {
  const inputId = useId()
  return (
    <div className="flex items-center gap-2 rounded-md px-1.5 py-1.5 hover:bg-background/70">
      <Checkbox
        id={inputId}
        checked={checked}
        onCheckedChange={(value) =>
          onToggleTarget(side, option.key, value === true)
        }
      />
      <label
        htmlFor={inputId}
        className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-xs"
      >
        <span aria-hidden="true" className="shrink-0">
          <AccountAvatar
            account={{
              id: option.accountId ?? option.id,
              name: option.name,
              image: option.image,
            }}
            size="xs"
          />
        </span>
        <span className="min-w-0 flex-1 truncate">{option.name}</span>
        {option.pending ? (
          <PendingBadge>{tm('pendingBadge')}</PendingBadge>
        ) : null}
      </label>
    </div>
  )
}

function ReallocationSide({
  side,
  label,
  help,
  options,
  selected,
  onToggleTarget,
  onSelectAll,
  tm,
}: {
  side: 'paidBy' | 'paidFor'
  label: string
  help: string
  options: TargetOption[]
  selected: string[]
  onToggleTarget: (
    side: 'paidBy' | 'paidFor',
    key: string,
    checked: boolean,
  ) => void
  onSelectAll: (side: 'paidBy' | 'paidFor') => void
  tm: ManageText
}) {
  const allSelected =
    options.length > 0 &&
    options.every((option) => selected.includes(option.key))
  return (
    <fieldset className="space-y-1.5">
      <legend className="text-xs font-semibold text-foreground">{label}</legend>
      <div className="flex items-start justify-between gap-2">
        <p className="mt-0.5 text-[11px] leading-snug text-muted-foreground">
          {help}
        </p>
        {options.length > 0 && !allSelected ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-8 shrink-0 px-2 text-xs"
            onClick={() => onSelectAll(side)}
          >
            {tm('selectEveryone')}
          </Button>
        ) : null}
      </div>
      <div className="grid gap-0.5 sm:grid-cols-2">
        {options.map((option) => (
          <TargetOptionRow
            key={option.key}
            option={option}
            checked={selected.includes(option.key)}
            side={side}
            onToggleTarget={onToggleTarget}
            tm={tm}
          />
        ))}
      </div>
      <span className="sr-only">{tm('reallocateTargetsLegend')}</span>
    </fieldset>
  )
}

function ReallocationPanel({
  participant,
  options,
  selection,
  onToggleTarget,
  onSelectAll,
  formatMoney,
  tm,
}: {
  participant: ManagerParticipant
  options: TargetOption[]
  selection: { paidBy: string[]; paidFor: string[] } | undefined
  onToggleTarget: (
    side: 'paidBy' | 'paidFor',
    key: string,
    checked: boolean,
  ) => void
  onSelectAll: (side: 'paidBy' | 'paidFor') => void
  formatMoney: (minor: number) => string
  tm: ManageText
}) {
  if (
    !participant.requiresPaidByReallocation &&
    !participant.requiresPaidForReallocation
  ) {
    return null
  }
  return (
    <div className="mt-3 space-y-3 rounded-md border border-amber-200/80 bg-amber-50/50 p-3 dark:border-amber-900/60 dark:bg-amber-950/20">
      <p className="text-xs font-medium text-amber-900 dark:text-amber-100">
        {tm('reallocateTitle', { name: participant.name })}
      </p>
      {participant.requiresPaidByReallocation ? (
        <ReallocationSide
          side="paidBy"
          label={tm('reallocatePaidByLabel', {
            amount: formatMoney(participant.balance.paidMinor),
          })}
          help={tm('reallocatePaidByHelp')}
          options={options}
          selected={selection?.paidBy ?? []}
          onToggleTarget={onToggleTarget}
          onSelectAll={onSelectAll}
          tm={tm}
        />
      ) : null}
      {participant.requiresPaidForReallocation ? (
        <ReallocationSide
          side="paidFor"
          label={tm('reallocatePaidForLabel', {
            amount: formatMoney(participant.balance.owedMinor),
          })}
          help={tm('reallocatePaidForHelp')}
          options={options}
          selected={selection?.paidFor ?? []}
          onToggleTarget={onToggleTarget}
          onSelectAll={onSelectAll}
          tm={tm}
        />
      ) : null}
    </div>
  )
}

function ParticipantRow({
  participant,
  isCreator,
  removing,
  previewEntry,
  targetOptions,
  selection,
  onToggleRemove,
  onToggleTarget,
  onSelectAll,
  formatMoney,
  tm,
}: {
  participant: ManagerParticipant
  isCreator: boolean
  removing: boolean
  previewEntry: PreviewParticipant | null
  targetOptions: TargetOption[]
  selection: { paidBy: string[]; paidFor: string[] } | undefined
  onToggleRemove: (checked: boolean) => void
  onToggleTarget: (
    side: 'paidBy' | 'paidFor',
    key: string,
    checked: boolean,
  ) => void
  onSelectAll: (side: 'paidBy' | 'paidFor') => void
  formatMoney: (minor: number) => string
  tm: ManageText
}) {
  const removeId = useId()
  return (
    <li
      className={cn(
        'px-3 py-3 sm:px-4',
        removing && 'bg-destructive/[0.04] dark:bg-destructive/10',
      )}
    >
      <div className="flex items-start gap-3">
        <span
          aria-hidden
          className={cn(
            'mt-1 h-9 w-0.5 shrink-0 rounded-full',
            removing
              ? 'bg-destructive'
              : isCreator
                ? 'bg-primary'
                : participant.pending
                  ? 'bg-amber-400'
                  : 'bg-border',
          )}
        />
        <AccountAvatar
          account={{
            id: participant.accountId ?? participant.id,
            name: participant.name,
            image: participant.image,
          }}
          size="md"
          className="mt-0.5 shrink-0"
        />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="font-medium break-words">{participant.name}</span>
            {isCreator ? (
              <StatusBadge tone="muted">{tm('creatorBadge')}</StatusBadge>
            ) : null}
            {participant.pending ? (
              <PendingBadge>{tm('pendingBadge')}</PendingBadge>
            ) : null}
            {removing ? (
              <StatusBadge tone="removed">{tm('removingBadge')}</StatusBadge>
            ) : null}
          </div>
          <BalanceSummary
            before={participant.balance}
            after={previewEntry?.after ?? null}
            formatMoney={formatMoney}
            tm={tm}
          />
        </div>
        {!isCreator ? (
          <div className="flex shrink-0 items-center gap-1">
            <Checkbox
              id={removeId}
              checked={removing}
              onCheckedChange={(value) => onToggleRemove(value === true)}
            />
            <label
              htmlFor={removeId}
              className="flex cursor-pointer items-center gap-1.5 rounded-md px-1 py-1 text-xs text-muted-foreground hover:bg-muted/60"
            >
              <span>{tm('removeShort')}</span>
              <span className="sr-only">{participant.name}</span>
            </label>
          </div>
        ) : null}
      </div>
      {removing ? (
        <ReallocationPanel
          participant={participant}
          options={targetOptions}
          selection={selection}
          onToggleTarget={onToggleTarget}
          onSelectAll={onSelectAll}
          formatMoney={formatMoney}
          tm={tm}
        />
      ) : null}
    </li>
  )
}

function AddedFriendRow({
  friend,
  previewEntry,
  formatMoney,
  tm,
}: {
  friend: ManagerFriend
  previewEntry: PreviewParticipant | null
  formatMoney: (minor: number) => string
  tm: ManageText
}) {
  const change = previewEntry?.change
  return (
    <li className="bg-emerald-50/40 px-3 py-3 sm:px-4 dark:bg-emerald-950/20">
      <div className="flex items-start gap-3">
        <span
          aria-hidden
          className="mt-1 h-9 w-0.5 shrink-0 rounded-full bg-emerald-500"
        />
        <AccountAvatar
          account={{
            id: friend.accountId ?? friend.friendGroupId,
            name: friend.name,
            image: friend.image,
          }}
          size="md"
          className="mt-0.5 shrink-0"
        />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="font-medium break-words">{friend.name}</span>
            <StatusBadge tone="added">
              {change === 'restore' ? tm('restoredBadge') : tm('addedBadge')}
            </StatusBadge>
            {friend.pending ? (
              <PendingBadge>{tm('pendingBadge')}</PendingBadge>
            ) : null}
          </div>
          <BalanceSummary
            before={null}
            after={previewEntry?.after ?? null}
            formatMoney={formatMoney}
            tm={tm}
          />
        </div>
      </div>
    </li>
  )
}

function FriendRow({
  friend,
  checked,
  currencyLabel,
  onToggle,
  tm,
}: {
  friend: ManagerFriend
  checked: boolean
  currencyLabel: string
  onToggle: (checked: boolean) => void
  tm: ManageText
}) {
  const inputId = useId()
  return (
    <div className="flex items-start gap-3 rounded-md px-2 py-2 hover:bg-muted/50">
      <Checkbox
        id={inputId}
        checked={checked}
        onCheckedChange={(value) => onToggle(value === true)}
        className="mt-0.5"
      />
      <label
        htmlFor={inputId}
        className="flex min-w-0 flex-1 cursor-pointer items-start gap-3"
      >
        <span aria-hidden="true" className="shrink-0">
          <AccountAvatar
            account={{
              id: friend.accountId ?? friend.friendGroupId,
              name: friend.name,
              image: friend.image,
            }}
            size="sm"
          />
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex flex-wrap items-center gap-1.5">
            <span className="sr-only">{tm('addPrefix')}</span>
            <span className="truncate text-sm font-medium">{friend.name}</span>
            {friend.pending ? (
              <PendingBadge>{tm('pendingBadge')}</PendingBadge>
            ) : null}
          </span>
          <span className="block text-xs text-muted-foreground">
            {friend.pending
              ? tm('friendPendingMeta', { currency: currencyLabel })
              : tm('friendMeta', { currency: currencyLabel })}
          </span>
        </span>
      </label>
    </div>
  )
}

function BlockerList({
  blockers,
  nameById,
  tm,
}: {
  blockers: PreviewBlocker[]
  nameById: Map<string, string>
  tm: ManageText
}) {
  return (
    <Alert variant="destructive" role="alert">
      <AlertTitle>{tm('previewBlocked')}</AlertTitle>
      <AlertDescription>
        <ul className="mt-1 list-disc space-y-1 ps-4 text-xs">
          {blockers.map((entry, index) => {
            const name = entry.participantId
              ? (nameById.get(entry.participantId) ?? '')
              : ''
            const key = `blockers.${entry.code}` as const
            return (
              <li key={`${entry.code}:${entry.participantId ?? index}`}>
                {tm(key, { name })}
              </li>
            )
          })}
        </ul>
      </AlertDescription>
    </Alert>
  )
}

function DialogSkeleton() {
  return (
    <div className="space-y-4" aria-busy="true">
      <Skeleton className="h-4 w-32" />
      <div className="space-y-2 rounded-lg border p-3">
        <Skeleton className="h-10 w-full" />
        <Skeleton className="h-10 w-full" />
        <Skeleton className="h-10 w-full" />
      </div>
      <Skeleton className="h-4 w-40" />
      <Skeleton className="h-10 w-full" />
    </div>
  )
}

function ManageParticipantsDialogInner({
  sharedExpenseId,
  onOpenChange,
  onSaved,
}: {
  sharedExpenseId: string
  onOpenChange: (open: boolean) => void
  onSaved?: () => void | Promise<void>
}) {
  const tm = useManageText()
  const { t: tOffline } = useTranslation()
  const locale = useLocale()
  const isOnline = useOnlineStatus()
  const { data: account } = useCurrentAccount()
  const { toast } = useToast()
  const utils = trpc.useUtils()
  const { notifyMutationSuccess } = useNotifyOfflineMutation()
  const stateQuery = trpc.sharedExpenses.participants.get.useQuery(
    { sharedExpenseId },
    { enabled: isOnline, retry: false },
  )
  const prepareMutation = trpc.sharedExpenses.participants.prepare.useMutation()
  const confirmMutation = trpc.sharedExpenses.participants.confirm.useMutation()
  const state = stateQuery.data

  const [removeIds, setRemoveIds] = useState<Set<string>>(() => new Set())
  const [addGroupIds, setAddGroupIds] = useState<Set<string>>(() => new Set())
  const [includeAdded, setIncludeAdded] = useState(true)
  const [targets, setTargets] = useState<TargetSelections>({})
  const [search, setSearch] = useState('')
  const [preview, setPreview] = useState<{
    key: string
    result: PrepareParticipantsResult
  } | null>(null)
  const [previewError, setPreviewError] = useState<string | null>(null)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [pendingAction, setPendingAction] = useState<'preview' | 'save' | null>(
    null,
  )
  const searchId = useId()
  const includeAddedId = useId()

  const currency: Currency | undefined = useMemo(
    () =>
      state
        ? getCurrencyFromGroup({
            currency: state.currency,
            currencyCode: state.currencyCode,
          })
        : undefined,
    [state],
  )
  const formatMoney = useCallback(
    (minor: number) =>
      currency ? formatCurrency(currency, minor, locale) : String(minor),
    [currency, locale],
  )

  const request = useMemo(
    () =>
      state
        ? buildParticipantChangeInput({
            state,
            removeIds,
            addGroupIds,
            targets,
            includeAddedInPaidFor: includeAdded,
          })
        : null,
    [state, removeIds, addGroupIds, targets, includeAdded],
  )
  const requestKey = useMemo(
    () => (request ? participantChangeKey(request) : null),
    [request],
  )
  const activeResult =
    preview && preview.key === requestKey ? preview.result : null
  const activePreview = activeResult?.preview ?? null
  const hasSelection =
    (request?.addFriendGroupIds.length ?? 0) > 0 ||
    (request?.removeParticipantIds.length ?? 0) > 0

  const targetOptions = useMemo(
    () => (state ? targetOptionsFor({ state, removeIds, addGroupIds }) : []),
    [state, removeIds, addGroupIds],
  )
  const targetOptionKeys = useMemo(
    () => targetOptions.map((option) => option.key),
    [targetOptions],
  )

  const selectedAddedFriends = useMemo(
    () =>
      state
        ? state.availableFriends.filter(
            (friend) =>
              !friend.alreadyParticipant &&
              addGroupIds.has(friend.friendGroupId),
          )
        : [],
    [state, addGroupIds],
  )
  const addableFriends = useMemo(
    () =>
      state
        ? state.availableFriends.filter(
            (friend) =>
              !friend.alreadyParticipant && friend.accountId !== account?.id,
          )
        : [],
    [state, account?.id],
  )
  const normalizedSearch = search.trim().toLocaleLowerCase()
  const visibleFriends = normalizedSearch
    ? addableFriends.filter((friend) =>
        `${friend.name} ${friend.currencyCode ?? ''} ${friend.currency}`
          .toLocaleLowerCase()
          .includes(normalizedSearch),
      )
    : addableFriends

  const previewEntryById = useMemo(() => {
    const map = new Map<string, PreviewParticipant>()
    for (const participant of activePreview?.participants ?? []) {
      map.set(participant.id, participant)
    }
    return map
  }, [activePreview])
  const previewEntryByFriendGroup = useMemo(() => {
    const map = new Map<string, PreviewParticipant>()
    if (!activePreview) return map
    for (const added of activePreview.added ?? []) {
      const entry = previewEntryById.get(added.participantId)
      if (entry) map.set(added.friendGroupId, entry)
    }
    return map
  }, [activePreview, previewEntryById])
  const nameById = useMemo(() => {
    const map = new Map<string, string>()
    for (const participant of state?.participants ?? []) {
      map.set(participant.id, participant.name)
    }
    for (const entry of activePreview?.participants ?? []) {
      map.set(entry.id, entry.name)
    }
    return map
  }, [state, activePreview])

  const previewPending =
    pendingAction === 'preview' || prepareMutation.isPending
  const savePending = pendingAction === 'save' || confirmMutation.isPending
  const busy = previewPending || savePending
  const previewEnabled = isOnline && !!request && hasSelection && !busy
  const saveEnabled =
    isOnline &&
    !!activePreview?.canSave &&
    !!activeResult?.confirmationToken &&
    !busy

  const toggleRemove = (participant: ManagerParticipant, checked: boolean) => {
    if (participant.accountId === account?.id) return
    setSaveError(null)
    setPreviewError(null)
    setRemoveIds((current) => {
      const next = new Set(current)
      if (checked) next.add(participant.id)
      else next.delete(participant.id)
      return next
    })
  }

  const toggleAdd = (friendGroupId: string, checked: boolean) => {
    setSaveError(null)
    setPreviewError(null)
    setAddGroupIds((current) => {
      const next = new Set(current)
      if (checked) next.add(friendGroupId)
      else next.delete(friendGroupId)
      return next
    })
  }

  const toggleTarget = (
    participantId: string,
    side: 'paidBy' | 'paidFor',
    key: string,
    checked: boolean,
  ) => {
    setSaveError(null)
    setPreviewError(null)
    setTargets((current) => {
      const existing = current[participantId] ?? { paidBy: [], paidFor: [] }
      const values = existing[side]
      const nextValues = checked
        ? values.includes(key)
          ? values
          : [...values, key]
        : values.filter((value) => value !== key)
      return {
        ...current,
        [participantId]: { ...existing, [side]: nextValues },
      }
    })
  }

  const selectAllTargets = (
    participantId: string,
    side: 'paidBy' | 'paidFor',
  ) => {
    setSaveError(null)
    setPreviewError(null)
    setTargets((current) => ({
      ...current,
      [participantId]: {
        paidBy: current[participantId]?.paidBy ?? [],
        paidFor: current[participantId]?.paidFor ?? [],
        [side]: [...targetOptionKeys],
      },
    }))
  }

  const handlePreview = async () => {
    if (!request || !requestKey || !previewEnabled) return
    setPendingAction('preview')
    setPreviewError(null)
    setSaveError(null)
    try {
      const result = await prepareMutation.mutateAsync(request)
      setPreview({ key: requestKey, result })
    } catch (error) {
      if (isOfflineWriteError(error)) {
        notifyOfflineWriteBlocked((message) =>
          toast({
            description: message ?? tOffline('OfflineReadOnly.reconnectToEdit'),
          }),
        )
      } else if (errorCode(error) === 'CONFLICT') {
        setPreviewError(tm('conflict'))
      } else {
        setPreviewError(errorMessage(error) || tm('previewError'))
      }
    } finally {
      setPendingAction(null)
    }
  }

  const handleSave = async () => {
    const token = activeResult?.confirmationToken
    if (!token || !saveEnabled) return
    setPendingAction('save')
    setSaveError(null)
    try {
      await confirmMutation.mutateAsync({ confirmationToken: token })
      await Promise.all([
        utils.sharedExpenses.get.invalidate({ sharedExpenseId }),
        utils.sharedExpenses.list.invalidate(),
        utils.sharedExpenses.listForFriend.invalidate(),
        utils.sharedExpenses.friends.invalidate(),
        utils.groups.invalidate(),
        invalidateAccountGroupLists(utils),
      ])
      await utils.invalidate()
      notifyMutationSuccess()
      await onSaved?.()
      setPendingAction(null)
      toast({ description: tm('saved'), variant: 'success' })
      onOpenChange(false)
    } catch (error) {
      setPendingAction(null)
      if (isOfflineWriteError(error)) {
        notifyOfflineWriteBlocked((message) =>
          toast({
            description: message ?? tOffline('OfflineReadOnly.reconnectToEdit'),
          }),
        )
      } else if (errorCode(error) === 'CONFLICT') {
        setSaveError(tm('conflict'))
      } else {
        setSaveError(errorMessage(error) || tm('saveError'))
      }
    }
  }

  const handleOpenChange = (next: boolean) => {
    if (!next && savePending) return
    onOpenChange(next)
  }

  const queryErrorCode = errorCode(stateQuery.error)
  const errorText = saveError ?? previewError

  let body: ReactNode
  if (!state && stateQuery.isLoading) {
    body = <DialogSkeleton />
  } else if (!state && !isOnline) {
    body = (
      <p className="text-sm text-muted-foreground">
        {tOffline('OfflineReadOnly.reconnectToEdit')}
      </p>
    )
  } else if (!state && stateQuery.error) {
    const noAccess =
      queryErrorCode === 'FORBIDDEN' || queryErrorCode === 'NOT_FOUND'
    body = (
      <div className="space-y-3" role="alert">
        <p className="text-sm text-destructive">
          {noAccess ? tm('noAccess') : tm('loadError')}
        </p>
        {isOnline && !noAccess ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void stateQuery.refetch()}
          >
            {tm('retry')}
          </Button>
        ) : null}
      </div>
    )
  } else if (!state || !currency) {
    body = (
      <div className="space-y-3" role="alert">
        <p className="text-sm text-destructive">{tm('loadError')}</p>
        {isOnline ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void stateQuery.refetch()}
          >
            {tm('retry')}
          </Button>
        ) : null}
      </div>
    )
  } else {
    body = (
      <>
        {!isOnline ? (
          <output className="block rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-100">
            {tOffline('OfflineReadOnly.reconnectToEdit')}
          </output>
        ) : null}
        {errorText ? (
          <p
            className="rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-sm text-destructive"
            role="alert"
          >
            {errorText}
          </p>
        ) : null}

        <section className="space-y-2">
          <div>
            <h2 className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">
              {tm('currentTitle')}
            </h2>
            <p className="mt-0.5 text-xs text-muted-foreground">
              {tm('currentDescription')}
            </p>
          </div>
          <ul className="divide-y overflow-hidden rounded-lg border bg-card">
            {state.participants.map((participant) => {
              const isCreator = participant.accountId === account?.id
              const removing = removeIds.has(participant.id)
              return (
                <ParticipantRow
                  key={participant.id}
                  participant={participant}
                  isCreator={isCreator}
                  removing={removing}
                  previewEntry={previewEntryById.get(participant.id) ?? null}
                  targetOptions={targetOptions}
                  selection={targets[participant.id]}
                  onToggleRemove={(checked) =>
                    toggleRemove(participant, checked)
                  }
                  onToggleTarget={(side, key, checked) =>
                    toggleTarget(participant.id, side, key, checked)
                  }
                  onSelectAll={(side) => selectAllTargets(participant.id, side)}
                  formatMoney={formatMoney}
                  tm={tm}
                />
              )
            })}
            {selectedAddedFriends.map((friend) => (
              <AddedFriendRow
                key={friend.friendGroupId}
                friend={friend}
                previewEntry={
                  previewEntryByFriendGroup.get(friend.friendGroupId) ?? null
                }
                formatMoney={formatMoney}
                tm={tm}
              />
            ))}
          </ul>
        </section>

        <section className="space-y-2">
          <div>
            <h2 className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">
              {tm('addTitle')}
            </h2>
            <p className="mt-0.5 text-xs text-muted-foreground">
              {tm('addDescription')}
            </p>
          </div>
          {addableFriends.length > 0 ? (
            <div className="relative">
              <Search
                className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground"
                aria-hidden="true"
              />
              <label htmlFor={searchId} className="sr-only">
                {tm('searchPlaceholder')}
              </label>
              <Input
                id={searchId}
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                placeholder={tm('searchPlaceholder')}
                className="h-10 ps-9 text-sm"
              />
            </div>
          ) : null}
          {addableFriends.length === 0 ? (
            <div className="rounded-lg border border-dashed px-3 py-4">
              <p className="text-sm font-medium">{tm('noFriendsTitle')}</p>
              <p className="mt-1 text-xs text-muted-foreground">
                {tm('noFriendsDescription')}
              </p>
            </div>
          ) : visibleFriends.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              {tm('noSearchResults')}
            </p>
          ) : (
            <ul className="max-h-48 overflow-y-auto rounded-lg border border-border/70 p-1">
              {visibleFriends.map((friend) => (
                <li key={friend.friendGroupId}>
                  <FriendRow
                    friend={friend}
                    checked={addGroupIds.has(friend.friendGroupId)}
                    currencyLabel={friend.currencyCode ?? friend.currency}
                    onToggle={(checked) =>
                      toggleAdd(friend.friendGroupId, checked)
                    }
                    tm={tm}
                  />
                </li>
              ))}
            </ul>
          )}
          {selectedAddedFriends.length > 0 && !state.isDraft ? (
            <div className="flex items-start gap-2.5 rounded-md border border-border/70 px-3 py-2.5 text-sm">
              <Checkbox
                id={includeAddedId}
                checked={includeAdded}
                onCheckedChange={(value) => {
                  setSaveError(null)
                  setPreviewError(null)
                  setIncludeAdded(value === true)
                }}
                className="mt-0.5"
              />
              <label
                htmlFor={includeAddedId}
                className="min-w-0 cursor-pointer"
              >
                <span className="block font-medium">
                  {tm('includeAddedLabel')}
                </span>
                <span className="mt-0.5 block text-xs text-muted-foreground">
                  {tm('includeAddedDescription')}
                </span>
              </label>
            </div>
          ) : null}
        </section>

        <section className="space-y-2" aria-live="polite">
          {activePreview ? (
            activePreview.blockers.length > 0 ? (
              <BlockerList
                blockers={activePreview.blockers}
                nameById={nameById}
                tm={tm}
              />
            ) : (
              <div className="flex items-center gap-2 rounded-md border border-emerald-300/70 bg-emerald-50 px-3 py-2 text-sm text-emerald-900 dark:border-emerald-800 dark:bg-emerald-950/40 dark:text-emerald-100">
                <CheckCircle2 className="size-4 shrink-0" aria-hidden="true" />
                <span>{tm('previewReady')}</span>
              </div>
            )
          ) : hasSelection && !previewError ? (
            <p className="text-xs text-muted-foreground">{tm('previewHint')}</p>
          ) : !hasSelection ? (
            <p className="text-xs text-muted-foreground">{tm('noChanges')}</p>
          ) : null}
        </section>
      </>
    )
  }

  return (
    <ResponsiveDialog open onOpenChange={handleOpenChange}>
      <ResponsiveDialogContent className="grid-rows-[auto_minmax(0,1fr)_auto] gap-0 overflow-hidden overflow-x-hidden sm:max-h-[calc(100dvh-2rem)] sm:w-[calc(100%-2rem)] sm:max-w-2xl">
        <ResponsiveDialogHeader className="pb-4">
          <ResponsiveDialogTitle className="flex items-center gap-2">
            <Users
              className="size-5 shrink-0 text-primary"
              aria-hidden="true"
            />
            <span>{tm('title')}</span>
          </ResponsiveDialogTitle>
          <ResponsiveDialogDescription>
            {tm('description')}
          </ResponsiveDialogDescription>
        </ResponsiveDialogHeader>
        <ResponsiveDialogBody className="min-h-0 space-y-5 overflow-y-auto">
          {body}
        </ResponsiveDialogBody>
        <ResponsiveDialogFooter className="gap-2 border-t pt-4 sm:gap-2">
          <Button
            type="button"
            variant="ghost"
            onClick={() => handleOpenChange(false)}
            disabled={savePending}
          >
            {tm('cancel')}
          </Button>
          <Button
            type="button"
            variant="outline"
            onClick={() => void handlePreview()}
            disabled={!previewEnabled}
          >
            {previewPending ? (
              <Loader2
                className="me-2 size-4 animate-spin"
                aria-hidden="true"
              />
            ) : null}
            {previewPending ? tm('previewing') : tm('preview')}
          </Button>
          <Button
            type="button"
            onClick={() => void handleSave()}
            disabled={!saveEnabled}
          >
            {savePending ? (
              <Loader2
                className="me-2 size-4 animate-spin"
                aria-hidden="true"
              />
            ) : null}
            {savePending ? tm('saving') : tm('save')}
          </Button>
        </ResponsiveDialogFooter>
      </ResponsiveDialogContent>
    </ResponsiveDialog>
  )
}

export function ManageParticipantsDialog({
  sharedExpenseId,
  open,
  onOpenChange,
  onSaved,
}: {
  sharedExpenseId: string
  open: boolean
  onOpenChange: (open: boolean) => void
  onSaved?: () => void | Promise<void>
}) {
  if (!open) return null
  return (
    <ManageParticipantsDialogInner
      sharedExpenseId={sharedExpenseId}
      onOpenChange={onOpenChange}
      onSaved={onSaved}
    />
  )
}
