import { Link2, RefreshCw } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { useSyncedAccountPreferences } from '@/components/account-preferences-sync'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card'
import { useLocale } from '@/i18n/react'
import { detectDeviceTimeZone } from '@/lib/account-preferences'
import { isGroupDeletionScheduled } from '@/lib/group-deletion'
import { useOnlineStatus } from '@/lib/use-online-status'
import { trpc } from '@/trpc/client'

import { useCurrentGroup, useCurrentGroupOrNull } from './current-group-context'
import { formatDateTime } from './members/members-hooks'
import { RegenerateLinkDialog } from './members/regenerate-link-dialog'

type FriendInviteLink = {
  id: string
  type: string
  status: string
  expiresAt: Date | string | null
}

function findPendingFriendLink<T extends FriendInviteLink>(
  invitations: readonly T[],
): T | null {
  return (
    invitations.find(
      (invitation) =>
        invitation.type === 'LINK' && invitation.status === 'PENDING',
    ) ?? null
  )
}

function canShowFriendInviteLink(args: {
  group: {
    archived: boolean
    groupType: string
    friendPairKey: string | null
    scheduledDeletionAt?: Date | string | null
  }
  currentMember: { role: string; status: string } | null
  isOnline: boolean
}) {
  return (
    args.isOnline &&
    args.group.groupType === 'FRIEND' &&
    args.group.friendPairKey == null &&
    !args.group.archived &&
    !isGroupDeletionScheduled(args.group) &&
    args.currentMember?.status === 'ACTIVE' &&
    args.currentMember.role === 'ADMIN'
  )
}

export function FriendInviteLinkCard() {
  const { group, currentMember, displayName, isLoading } = useCurrentGroup()
  const isOnline = useOnlineStatus()
  if (isLoading || !group) return null
  if (!canShowFriendInviteLink({ group, currentMember, isOnline })) return null
  const invitation = findPendingFriendLink(group.invitations ?? [])
  if (!invitation) return null
  return (
    <FriendInviteLinkPanel
      groupId={group.id}
      groupName={displayName || group.name}
      invitation={invitation}
      variant="card"
    />
  )
}

export function FriendInvitePendingCallout() {
  const context = useCurrentGroupOrNull()
  const isOnline = useOnlineStatus()
  if (!context || context.isLoading || !context.group) return null
  const { group, currentMember, displayName } = context
  if (!canShowFriendInviteLink({ group, currentMember, isOnline })) return null
  const invitation = findPendingFriendLink(group.invitations ?? [])
  if (!invitation) return null
  return (
    <FriendInviteLinkPanel
      groupId={group.id}
      groupName={displayName || group.name}
      invitation={invitation}
      variant="callout"
    />
  )
}

function FriendInviteLinkPanel({
  groupId,
  groupName,
  invitation,
  variant,
}: {
  groupId: string
  groupName: string
  invitation: FriendInviteLink
  variant: 'card' | 'callout'
}) {
  const { t: tFriends } = useTranslation(undefined, { keyPrefix: 'Friends' })
  const { t: tMembers } = useTranslation(undefined, { keyPrefix: 'Members' })
  const locale = useLocale()
  const accountPreferences = useSyncedAccountPreferences()
  const timeZone =
    accountPreferences?.timeZone ?? detectDeviceTimeZone() ?? 'UTC'
  const [dialogOpen, setDialogOpen] = useState(false)
  const [nowMs, setNowMs] = useState(() => Date.now())
  const utils = trpc.useUtils()

  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 30_000)
    return () => window.clearInterval(timer)
  }, [])

  const regenerateLink = trpc.invitations.regenerateLink.useMutation({
    onSuccess: async () => {
      await Promise.all([
        utils.groups.get.invalidate({ groupId }),
        utils.groups.getDetails.invalidate({ groupId }),
        utils.invitations.list.invalidate({ groupId }),
      ])
    },
  })

  const expiresAtMs = invitation.expiresAt
    ? new Date(invitation.expiresAt).getTime()
    : null
  const isExpired = expiresAtMs != null && expiresAtMs <= nowMs
  const expiresLabel =
    invitation.expiresAt && !isExpired
      ? tMembers('invite.link.expiresOn', {
          date: formatDateTime(invitation.expiresAt, locale, timeZone),
        })
      : null

  return (
    <Card
      data-testid={
        variant === 'card'
          ? 'friend-invite-link-card'
          : 'friend-invite-pending-callout'
      }
      className={variant === 'callout' ? 'mb-4 border-primary/30' : undefined}
    >
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <Link2 className="size-4" aria-hidden="true" />
          {tFriends('inviteLinkTitle')}
        </CardTitle>
        <CardDescription>{tFriends('linkHelp')}</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          {isExpired ? (
            <Badge
              variant="outline"
              className="border-destructive/40 text-destructive"
            >
              {tMembers('invitations.link.expired')}
            </Badge>
          ) : expiresLabel ? (
            <p className="text-sm text-muted-foreground">{expiresLabel}</p>
          ) : null}
        </div>
        <Button
          type="button"
          variant="outline"
          onClick={() => setDialogOpen(true)}
        >
          <RefreshCw className="me-2 h-4 w-4" aria-hidden="true" />
          {tMembers('invite.link.generateNew')}
        </Button>
      </CardContent>
      <RegenerateLinkDialog
        invitation={
          dialogOpen
            ? { id: invitation.id, isShared: false, isMultiUse: false }
            : null
        }
        groupName={groupName}
        regenerateLink={regenerateLink}
        onOpenChange={setDialogOpen}
      />
    </Card>
  )
}
