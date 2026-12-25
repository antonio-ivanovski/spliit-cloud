import { useNavigate } from '@tanstack/react-router'
import { Copy, Loader2 } from 'lucide-react'
import { type ComponentProps, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import { useToast } from '@/components/ui/use-toast'
import {
  isOfflineWriteError,
  notifyOfflineWriteBlocked,
} from '@/lib/offline/write-guard'
import { useCurrentAccount } from '@/lib/use-current-account'
import { useIdempotentCreate } from '@/lib/use-idempotent-create'
import { useOnlineStatus } from '@/lib/use-online-status'
import { trpc } from '@/trpc/client'

import {
  buildDuplicatedSharedExpense,
  draftNeedsFreshParticipants,
  resolveDuplicateDraftFriends,
  writeSharedExpenseDuplicateDraft,
} from './shared-expense-duplicate'
import type { SharedExpenseDetails } from './shared-expense-group'

type DuplicateSharedExpenseProps = {
  sharedExpense: SharedExpenseDetails
  className?: string
  variant?: ComponentProps<typeof Button>['variant']
  size?: ComponentProps<typeof Button>['size']
  disabled?: boolean
}

/**
 * Standalone duplicate action for a published shared expense.
 *
 * Starts a fresh server draft for the same active participants, remaps all
 * per-expense ledger participant ids onto the new draft, and stores the cloned
 * expense for the draft form. Comments stay with the source shared expense and
 * receipts/documents are intentionally not copied.
 */
export function DuplicateSharedExpense({
  sharedExpense,
  className,
  variant = 'outline',
  size = 'default',
  disabled = false,
}: DuplicateSharedExpenseProps) {
  const { t } = useTranslation(undefined, { keyPrefix: 'SharedExpenses' })
  const { t: tOffline } = useTranslation()
  const navigate = useNavigate()
  const { toast } = useToast()
  const isOnline = useOnlineStatus()
  const { data: account } = useCurrentAccount()
  const accountId = account?.id ?? null
  const utils = trpc.useUtils()
  const createAttempt = useIdempotentCreate()
  const [submitting, setSubmitting] = useState(false)
  const startDraft = trpc.sharedExpenses.startDraft.useMutation()
  const deleteDraft = trpc.sharedExpenses.deleteDraft.useMutation()

  const sourceExpense = sharedExpense.expense
  const canDuplicate = Boolean(sourceExpense) && !sharedExpense.isDraft

  const discardDraft = async (draftId: string) => {
    try {
      await deleteDraft.mutateAsync({ sharedExpenseId: draftId })
    } catch {
      // Best-effort cleanup; the source expense is unaffected.
    }
  }

  const handleDuplicate = async () => {
    if (!isOnline || submitting || !canDuplicate || !sourceExpense) return
    if (!accountId) return
    setSubmitting(true)
    try {
      const selection = resolveDuplicateDraftFriends({
        participants: sharedExpense.participants,
        currentAccountId: accountId,
      })
      if (!selection)
        throw new Error('Unable to resolve duplicate participants')

      const draft = await createAttempt.run((requestId) =>
        startDraft.mutateAsync({
          requestId,
          ...(selection.friendAccountIds.length
            ? { friendAccountIds: selection.friendAccountIds }
            : {}),
          ...(selection.friendGroupIds.length
            ? { friendGroupIds: selection.friendGroupIds }
            : {}),
          ...(sharedExpense.currencyCode
            ? { currencyCode: sharedExpense.currencyCode }
            : {}),
        }),
      )
      if (!draft) return

      let draftParticipants = draft.participants
      if (
        draftNeedsFreshParticipants({
          sourceParticipants: sharedExpense.participants,
          draftParticipants,
        })
      ) {
        try {
          const fresh = await utils.sharedExpenses.get.fetch({
            sharedExpenseId: draft.id,
          })
          draftParticipants = fresh.sharedExpense.participants
        } catch (error) {
          await discardDraft(draft.id)
          throw error
        }
      }

      const cloned = buildDuplicatedSharedExpense({
        sourceExpense,
        sourceParticipants: sharedExpense.participants,
        draftId: draft.id,
        draftParticipants,
      })
      if (
        !cloned ||
        !writeSharedExpenseDuplicateDraft(accountId, draft.id, cloned.expense)
      ) {
        await discardDraft(draft.id)
        throw new Error('Unable to prepare duplicate draft')
      }

      await navigate({
        to: '/shared-expenses/$sharedExpenseId/edit',
        params: { sharedExpenseId: draft.id },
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
        description: t('detail.duplicateError'),
        variant: 'destructive',
      })
    } finally {
      setSubmitting(false)
    }
  }

  const label = submitting ? t('detail.duplicating') : t('detail.duplicate')
  const unavailable = disabled || !canDuplicate || !accountId || submitting
  const offlineTitle = !isOnline
    ? tOffline('OfflineReadOnly.reconnectToEdit')
    : undefined

  return (
    <Button
      type="button"
      variant={variant}
      size={size}
      className={className}
      disabled={unavailable}
      aria-busy={submitting || undefined}
      title={offlineTitle}
      onClick={() => void handleDuplicate()}
    >
      {submitting ? (
        <Loader2 className="me-2 size-4 animate-spin" aria-hidden="true" />
      ) : (
        <Copy className="me-2 size-4" aria-hidden="true" />
      )}
      {label}
    </Button>
  )
}
