import { Archive, Loader2, Trash2 } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { useToast } from '@/components/ui/use-toast'
import {
  formatGroupDeletionDateTime,
  getGroupDeletionRequesterName,
  getGroupScheduledDeletionAt,
} from '@/lib/group-deletion'
import { notifyOfflineWriteBlocked } from '@/lib/offline/write-guard'
import { useOnlineStatus } from '@/lib/use-online-status'

import { useCurrentGroup } from './current-group-context'
import { useCancelGroupDeletionMutation } from './edit/edit-group-mutations'

/**
 * Group-wide pending-lifecycle banner. Rendered while `scheduledDeletionAt` is
 * set, above the group tabs so every tab shows the read-only state and the
 * admin-only cancel action. FRIEND ledgers entering archival are already
 * `archived`, so they use neutral archive copy instead of deletion wording.
 */
export function GroupDeletionBanner() {
  const { group, groupId, currentMember } = useCurrentGroup()
  const { t, i18n } = useTranslation(undefined, { keyPrefix: 'Groups' })
  const { t: tOffline } = useTranslation()
  const { toast } = useToast()
  const isOnline = useOnlineStatus()
  const scheduledDeletionAt = getGroupScheduledDeletionAt(group)
  const isFriendLedger = group?.groupType === 'FRIEND'
  const isPendingArchive = Boolean(
    isFriendLedger && group?.archived && scheduledDeletionAt,
  )
  const cancelMutation = useCancelGroupDeletionMutation({
    pendingArchive: isPendingArchive,
  })
  const [deadlinePassed, setDeadlinePassed] = useState(() => {
    const deadline = getGroupScheduledDeletionAt(group)?.getTime()
    return deadline != null && deadline <= Date.now()
  })
  useEffect(() => {
    const deadline = getGroupScheduledDeletionAt(group)?.getTime()
    if (deadline == null) return
    const initialRemaining = deadline - Date.now()
    if (initialRemaining <= 0) return
    let timer: number
    const checkDeadline = () => {
      const remaining = deadline - Date.now()
      if (remaining <= 0) {
        setDeadlinePassed(true)
        return
      }
      // setTimeout caps at a signed 32-bit delay; re-arm for distant dates.
      timer = window.setTimeout(
        checkDeadline,
        Math.min(remaining, 2_147_483_647),
      )
    }
    timer = window.setTimeout(
      checkDeadline,
      Math.min(initialRemaining, 2_147_483_647),
    )
    return () => window.clearTimeout(timer)
  }, [group])

  if (!group || !scheduledDeletionAt) return null

  const requester =
    getGroupDeletionRequesterName(group) ?? t('deletion.unknownRequester')
  const date = formatGroupDeletionDateTime(scheduledDeletionAt, i18n.language)
  const isAdmin = currentMember?.role === 'ADMIN'
  // Cancellation is only possible before the scheduled deadline. Once it has
  // passed, deletion execution is imminent and the server rejects cancel.
  const canCancel = isAdmin && !deadlinePassed
  const cancelling = cancelMutation.isPending

  function handleCancel() {
    if (!isOnline) {
      notifyOfflineWriteBlocked((message) =>
        toast({ description: message, variant: 'destructive' }),
      )
      return
    }
    cancelMutation.mutate({ groupId })
  }

  return (
    <Alert
      variant={isPendingArchive ? 'default' : 'destructive'}
      data-testid="group-deletion-banner"
    >
      {isPendingArchive ? (
        <Archive className="size-4" aria-hidden="true" />
      ) : (
        <Trash2 className="size-4" aria-hidden="true" />
      )}
      <AlertTitle>
        {isPendingArchive
          ? t('archiveSection.friend.title')
          : t(
              isFriendLedger
                ? 'deletion.friend.bannerTitle'
                : 'deletion.bannerTitle',
            )}
      </AlertTitle>
      <AlertDescription className="flex flex-col items-start gap-2">
        {isPendingArchive ? (
          <>
            <span>{t('delete.friend.sectionDescriptionArchived')}</span>
            <time
              dateTime={scheduledDeletionAt.toISOString()}
              className="text-xs text-muted-foreground"
            >
              {date}
            </time>
          </>
        ) : (
          <span>
            {t(
              isFriendLedger
                ? 'deletion.friend.bannerDescription'
                : 'deletion.bannerDescription',
              { date, requester },
            )}
          </span>
        )}
        {canCancel ? (
          <div className="flex flex-col items-start gap-1.5">
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={!isOnline || cancelling}
              onClick={handleCancel}
            >
              {cancelling ? (
                <Loader2 className="size-4 animate-spin" aria-hidden="true" />
              ) : null}
              {cancelling
                ? t('deletion.cancelling')
                : isPendingArchive
                  ? t('delete.dialog.cancel')
                  : t('deletion.cancel')}
            </Button>
            {!isOnline ? (
              <output className="text-xs text-muted-foreground">
                {tOffline('OfflineReadOnly.reconnectToEdit')}
              </output>
            ) : null}
          </div>
        ) : null}
      </AlertDescription>
    </Alert>
  )
}
