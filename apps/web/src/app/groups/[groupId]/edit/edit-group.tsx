import { Link } from '@tanstack/react-router'
import { Archive, ArchiveRestore, Trash } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { ForceArchiveDialog } from '@/components/force-archive-dialog'
import { GroupForm } from '@/components/group-form'
import { OfflineNeedsConnection } from '@/components/offline-empty-state'
import { Button } from '@/components/ui/button'
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card'
import {
  hasAnyOutstandingGroupBalance,
  isGroupDeletionScheduled,
} from '@/lib/group-deletion'
import { useCurrentAccount } from '@/lib/use-current-account'
import { useOfflineWithoutData, useOnlineStatus } from '@/lib/use-online-status'
import { trpc } from '@/trpc/client'

import {
  useCurrentGroup,
  useGroupWriteEligibility,
  useIsReadOnlyGroupViewer,
} from '../current-group-context'
import { ExportOptionsCard } from '../export-options-card'
import { FriendInviteLinkCard } from '../friend-invite-link'
import { SplitPresetsCard } from '../members/split-presets-card'
import { useGroupAccessSearch } from '../use-group-access-search'
import { DeleteGroupDialog } from './delete-group-dialog'
import {
  useArchiveGroupMutation,
  useDeleteGroupMutation,
  useUpdateGroupMutation,
} from './edit-group-mutations'
import { PublicViewOnlyLinkSection } from './group-view-link-card'

export const EditGroup = () => {
  const { groupId, group, displayName, currentMember } = useCurrentGroup()
  const isReadOnlyViewer = useIsReadOnlyGroupViewer()
  const { data: account } = useCurrentAccount()
  const { linkInviteToken, viewKey } = useGroupAccessSearch()
  const isOnline = useOnlineStatus()
  const { connectionReadOnly } = useGroupWriteEligibility()
  const { data, isLoading } = trpc.groups.getDetails.useQuery(
    {
      groupId,
      linkInviteToken,
      viewKey,
    },
    { enabled: isOnline },
  )
  const updateMutation = useUpdateGroupMutation()
  const { t: tGroups } = useTranslation(undefined, { keyPrefix: 'Groups' })
  const { t: tExpenses } = useTranslation(undefined, { keyPrefix: 'Expenses' })
  const [forceArchiveOpen, setForceArchiveOpen] = useState(false)
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false)
  const deletionBalancesQuery = trpc.groups.balances.list.useQuery(
    { groupId, linkInviteToken, viewKey },
    {
      // Fetch group-wide balances only for admins about to confirm deletion;
      // while loading/unknown the dialog shows the debt warning.
      enabled:
        isOnline &&
        deleteDialogOpen &&
        currentMember?.role === 'ADMIN' &&
        !!group &&
        !group.archived &&
        !isGroupDeletionScheduled(group),
      staleTime: 0,
    },
  )

  const archiveMutation = useArchiveGroupMutation({
    onUnsettledBalances: () => setForceArchiveOpen(true),
  })

  const friendLifecycle = data?.friendLedgerLifecycle ?? null
  // FRIEND ledgers are archivable only once they have canonical shared history
  // and their native + derived shared balances are settled.
  const friendArchiveEligible =
    group?.groupType === 'FRIEND' &&
    friendLifecycle?.hasSharedHistory === true &&
    friendLifecycle.isSettled
  const archiveOnDelete = friendArchiveEligible
  const deleteMutation = useDeleteGroupMutation({ archiveOnDelete })

  const showOfflineEmpty = useOfflineWithoutData(!!data)
  if (!isOnline || showOfflineEmpty) {
    // Offline read-only: group metadata already lives in the downloaded
    // snapshot, so render a read-only summary (never the editable form).
    // Edits, archive/delete, invites, split presets, and exports stay
    // connection-required (write guard rejects).
    return <OfflineGroupSettings groupId={groupId} />
  }

  if (isLoading) return <></>
  if (!group) return null

  const isFriendLedger = group?.groupType === 'FRIEND'
  const isAdmin = currentMember?.role === 'ADMIN'
  const isArchived = !!group?.archived
  const isPendingDeletion = isGroupDeletionScheduled(group)
  // Treat loading/failed balance reads as unknown (show warning); only hide
  // the warning once a fresh, fully loaded balance snapshot shows no debt.
  const outstandingBalanceState =
    deletionBalancesQuery.isError || deletionBalancesQuery.isFetching
      ? null
      : hasAnyOutstandingGroupBalance(deletionBalancesQuery.data)
  const canArchive =
    isAdmin && !isPendingDeletion && (!isFriendLedger || friendArchiveEligible)
  // Seven-day deletion applies to every group type (friend ledgers included).
  const canDelete = isAdmin && !isArchived && !isPendingDeletion
  // Pending deletion freezes the group, but active members keep access to
  // exports for the whole grace period.
  const canExport = !isReadOnlyViewer || (!!currentMember && isPendingDeletion)

  return (
    <div className="flex flex-col gap-3">
      <FriendInviteLinkCard />
      <GroupForm
        group={data?.group}
        currentMemberRole={currentMember?.role}
        readOnly={isReadOnlyViewer || currentMember?.role === 'MEMBER'}
        archived={!!group?.archived}
        isFriendLedger={isFriendLedger}
        hideNameField={isFriendLedger}
        hideAppearance={isFriendLedger}
        currencyLocked={!!data?.hasExpenses}
        onSubmit={(groupFormValues) =>
          updateMutation.mutateAsync({ groupId, groupFormValues })
        }
      />

      {account ? (
        <p className="rounded-md border bg-muted/40 px-3 py-2 text-sm text-muted-foreground">
          {tGroups('groupTabsHint')}{' '}
          <Link
            to="/account/settings"
            hash="account-preference-group-tabs"
            className="underline underline-offset-2"
          >
            {tGroups('groupTabsHintLink')}
          </Link>
        </p>
      ) : null}

      {currentMember ? (
        <SplitPresetsCard
          groupId={groupId}
          group={group}
          canManage={isAdmin && !isPendingDeletion}
          isArchived={isArchived || isPendingDeletion}
        />
      ) : null}

      {currentMember && !isFriendLedger ? (
        <PublicViewOnlyLinkSection
          groupId={groupId}
          readOnly={isPendingDeletion}
        />
      ) : null}

      {canExport ? (
        <Card className="mb-4">
          <CardHeader>
            <CardTitle>{tExpenses('export')}</CardTitle>
            <CardDescription>{tGroups('exportDescription')}</CardDescription>
          </CardHeader>
          <CardContent>
            <ExportOptionsCard groupId={groupId} />
          </CardContent>
        </Card>
      ) : null}

      {canArchive && (
        <Card className="mb-2">
          <CardHeader>
            <CardTitle>
              {isFriendLedger
                ? tGroups('archiveSection.friend.title')
                : tGroups('archiveSectionTitle')}
            </CardTitle>
            <CardDescription>
              {isFriendLedger
                ? tGroups('archiveSection.friend.description')
                : tGroups('archiveSectionDescription')}
            </CardDescription>
          </CardHeader>
          <CardContent>
            <Button
              type="button"
              variant="secondary"
              disabled={archiveMutation.isPending || connectionReadOnly}
              onClick={() =>
                archiveMutation.mutate({
                  groupId,
                  archived: !isArchived,
                })
              }
            >
              {isArchived ? (
                <>
                  <ArchiveRestore className="me-2 h-4 w-4" />
                  {isFriendLedger
                    ? tGroups('archiveSection.friend.unarchive')
                    : tGroups('unarchiveGroup')}
                </>
              ) : (
                <>
                  <Archive className="me-2 h-4 w-4" />
                  {isFriendLedger
                    ? tGroups('archiveSection.friend.archive')
                    : tGroups('archiveGroup')}
                </>
              )}
            </Button>
          </CardContent>
        </Card>
      )}

      {canDelete && (
        <Card className="mb-2 border-destructive/40 bg-destructive/5">
          <CardHeader>
            <CardTitle className="text-destructive">
              {tGroups(
                isFriendLedger
                  ? 'delete.friend.sectionTitle'
                  : 'delete.sectionTitle',
              )}
            </CardTitle>
            <CardDescription>
              {isFriendLedger
                ? archiveOnDelete
                  ? tGroups('delete.friend.sectionDescriptionArchived')
                  : tGroups('delete.friend.sectionDescription')
                : tGroups('delete.sectionDescription')}
            </CardDescription>
          </CardHeader>
          <CardContent>
            <Button
              type="button"
              variant="destructive"
              disabled={connectionReadOnly}
              onClick={() => setDeleteDialogOpen(true)}
            >
              <Trash className="me-2 h-4 w-4" />
              {tGroups(
                isFriendLedger ? 'delete.friend.button' : 'delete.button',
              )}
            </Button>
          </CardContent>
        </Card>
      )}

      <ForceArchiveDialog
        groupId={forceArchiveOpen ? groupId : null}
        onClose={() => setForceArchiveOpen(false)}
      />

      <DeleteGroupDialog
        open={deleteDialogOpen}
        groupName={displayName || group?.name || ''}
        isFriendLedger={isFriendLedger}
        archiveOnDelete={archiveOnDelete}
        scheduling={deleteMutation.isPending}
        showDebtWarning={outstandingBalanceState !== false}
        onOpenChange={setDeleteDialogOpen}
        onConfirm={() =>
          deleteMutation.mutate(
            { groupId },
            { onSuccess: () => setDeleteDialogOpen(false) },
          )
        }
      />
    </div>
  )
}

/**
 * Offline read-only group summary. Group metadata already lives in the
 * downloaded snapshot; the editable form, archive/delete, invites, split
 * presets, and exports stay connection-required. Narrowing goes through the
 * `isLoading` discriminant so `displayName`/`group` stay correctly typed.
 */
function OfflineGroupSettings({ groupId }: { groupId: string }) {
  const context = useCurrentGroup()
  const { t: tGroups } = useTranslation(undefined, { keyPrefix: 'Groups' })
  const { t: tExpenses } = useTranslation(undefined, { keyPrefix: 'Expenses' })
  const { t: tOffline } = useTranslation()
  if (context.isLoading || !context.group) {
    return (
      <OfflineNeedsConnection
        backLabel={tGroups('backToGroups')}
        backHref={`/groups/${groupId}`}
      />
    )
  }
  const { group, displayName } = context
  const isPendingDeletion = isGroupDeletionScheduled(group)
  return (
    <div className="flex flex-col gap-3">
      <Card>
        <CardHeader>
          <CardTitle>
            {group.emoji ? `${group.emoji} ` : null}
            {displayName || group.name}
          </CardTitle>
          <CardDescription>
            {tOffline('OfflineReadOnly.reconnectToEdit')}
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-2 text-sm">
          {group.information ? <p>{group.information}</p> : null}
          <p className="text-muted-foreground">
            {tExpenses('filters.currency')}: {group.currency}
          </p>
          {group.archived ? (
            <p className="text-muted-foreground">{tGroups('archivedBadge')}</p>
          ) : null}
          {isPendingDeletion ? (
            <p className="text-destructive">
              {tGroups('deletion.readOnlyNotice')}
            </p>
          ) : null}
        </CardContent>
      </Card>
      {context.currentMember ? (
        <SplitPresetsCard
          groupId={groupId}
          group={group}
          canManage={false}
          isArchived={!!group.archived || isPendingDeletion}
        />
      ) : null}
    </div>
  )
}
