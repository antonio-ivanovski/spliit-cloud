import { Link, useLocation, useNavigate } from '@tanstack/react-router'
import { Archive as ArchiveIcon, ArchiveRestore } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { useSyncedAccountPreferences } from '@/components/account-preferences-sync'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { useToast } from '@/components/ui/use-toast'
import { isGroupDeletionScheduled } from '@/lib/group-deletion'
import { getVisibleGroupTabs } from '@/lib/group-tabs'
import { invalidateAccountGroupLists } from '@/lib/invalidate-account-groups'
import { shouldHideMobileGroupTabs } from '@/lib/mobile-nav'
import {
  isOfflineWriteError,
  notifyOfflineWriteBlocked,
} from '@/lib/offline/write-guard'
import { useOnlineStatus } from '@/lib/use-online-status'
import { trpc } from '@/trpc/client'

import { useCurrentGroup } from './current-group-context'
import { GroupDeletionBanner } from './group-deletion-banner'

const GROUP_TAB_TO = {
  expenses: '/groups/$groupId/expenses',
  balances: '/groups/$groupId/balances',
  activity: '/groups/$groupId/activity',
  members: '/groups/$groupId/members',
  stats: '/groups/$groupId/stats',
  budgets: '/groups/$groupId/budgets',
  tools: '/groups/$groupId/tools',
  edit: '/groups/$groupId/edit',
} as const

type GroupTab = keyof typeof GROUP_TAB_TO

function isGroupTab(value: string): value is GroupTab {
  return Object.hasOwn(GROUP_TAB_TO, value)
}

type Props = {
  groupId: string
}

export function GroupTabs({ groupId }: Props) {
  const { t } = useTranslation()
  const { t: tGroups } = useTranslation(undefined, { keyPrefix: 'Groups' })
  const pathname = useLocation({ select: (location) => location.pathname })
  const hideMobileTabs = shouldHideMobileGroupTabs(pathname)
  const value =
    pathname.replace(/\/groups\/[^/]+\/([^/]+).*/, '$1') || 'expenses'
  const navigate = useNavigate()
  const utils = trpc.useUtils()
  const { toast } = useToast()
  const { mutateAsync: archiveGroup } = trpc.groups.archive.useMutation()
  const isOnline = useOnlineStatus()
  const { group, currentMember, viewer } = useCurrentGroup()
  const { data } = trpc.account.members.useQuery(
    { groupId },
    { enabled: viewer?.source === 'MEMBER' || !!currentMember },
  )
  const memberCount = data?.members?.length ?? group?.members.length ?? 0
  // The "Settings" tab is also the member-accessible home for export.
  // Members see a read-only settings view; admins additionally see the
  // group editing and lifecycle controls.
  const canViewSettings = !!viewer
  const isPendingDeletion = isGroupDeletionScheduled(group)
  const canUnarchive =
    !!group?.archived && currentMember?.role === 'ADMIN' && !isPendingDeletion
  const isArchived = !!group?.archived
  // FRIEND-typed ledgers are strictly 2 people, so the Members tab is
  // redundant (the peer is shown on the card already) and is hidden.
  const isFriendLedger = group?.groupType === 'FRIEND'

  const syncedPreferences = useSyncedAccountPreferences()
  const visibleTabs = getVisibleGroupTabs(
    syncedPreferences?.groupTabOrder,
    {
      isFriendLedger,
      canViewSettings,
    },
    syncedPreferences?.hiddenGroupTabs,
  )

  async function handleUnarchive() {
    // UI entry check before success toast/invalidation: offline never claims
    // success. The transport guard would also reject.
    if (!isOnline) {
      notifyOfflineWriteBlocked((message) =>
        toast({ description: message, variant: 'destructive' }),
      )
      return
    }
    try {
      await archiveGroup({ groupId, archived: false })
      await Promise.all([
        invalidateAccountGroupLists(utils),
        utils.groups.get.invalidate({ groupId }),
      ])
      toast({ description: tGroups('bannerUnarchiveSuccess') })
    } catch (error) {
      if (isOfflineWriteError(error)) {
        notifyOfflineWriteBlocked((message) =>
          toast({ description: message, variant: 'destructive' }),
        )
        return
      }
      toast({
        description:
          error instanceof Error ? error.message : tGroups('unarchiveSuccess'),
        variant: 'destructive',
      })
    }
  }

  return (
    <>
      {isPendingDeletion && <GroupDeletionBanner />}
      {isArchived && (
        <Alert>
          <ArchiveIcon className="h-4 w-4" />
          <AlertTitle>{tGroups('bannerArchivedTitle')}</AlertTitle>
          <AlertDescription className="flex flex-col items-start gap-2 sm:flex-row sm:items-center sm:justify-between">
            <span>{tGroups('bannerArchivedDescription')}</span>
            {canUnarchive && (
              <Button
                size="sm"
                variant="secondary"
                disabled={!isOnline}
                onClick={() => void handleUnarchive()}
              >
                <ArchiveRestore className="me-2 h-4 w-4" />
                {tGroups('bannerUnarchive')}
              </Button>
            )}
          </AlertDescription>
        </Alert>
      )}
      <div className={hideMobileTabs ? 'hidden sm:block' : undefined}>
        <Tabs
          value={value}
          className="overflow-x-auto *:border"
          onValueChange={(next) => {
            if (!isGroupTab(next)) return
            void navigate({
              to: GROUP_TAB_TO[next],
              params: { groupId },
            })
          }}
        >
          <TabsList>
            {visibleTabs.map((tab) => {
              if (tab === 'members') {
                return (
                  <TabsTrigger
                    key={tab}
                    value="members"
                    className="flex items-center gap-2"
                    nativeButton={false}
                    render={
                      <Link to={GROUP_TAB_TO.members} params={{ groupId }} />
                    }
                  >
                    <span>{t('Members.title')}</span>
                    {memberCount > 0 && (
                      <Badge
                        variant="outline"
                        className="border-current px-1.5 py-0 text-current"
                      >
                        {memberCount}
                      </Badge>
                    )}
                  </TabsTrigger>
                )
              }
              if (tab === 'edit') {
                return (
                  <TabsTrigger
                    key={tab}
                    value="edit"
                    nativeButton={false}
                    render={
                      <Link to={GROUP_TAB_TO.edit} params={{ groupId }} />
                    }
                  >
                    {t('Settings.title')}
                  </TabsTrigger>
                )
              }
              const titles = {
                expenses: t('Expenses.title'),
                balances: t('Balances.title'),
                activity: t('Activity.title'),
                stats: t('Stats.title'),
                budgets: t('Budgets.title'),
                tools: t('Tools.title'),
              } as const
              return (
                <TabsTrigger
                  key={tab}
                  value={tab}
                  nativeButton={false}
                  render={<Link to={GROUP_TAB_TO[tab]} params={{ groupId }} />}
                >
                  {titles[tab]}
                </TabsTrigger>
              )
            })}
          </TabsList>
        </Tabs>
      </div>
    </>
  )
}
