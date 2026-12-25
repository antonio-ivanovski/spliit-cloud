import { useTranslation } from 'react-i18next'

import { useMascotController } from '@/components/mascot/mascot-context'
import { useToast } from '@/components/ui/use-toast'
import { invalidateAccountGroupLists } from '@/lib/invalidate-account-groups'
import {
  isOfflineWriteError,
  notifyOfflineWriteBlocked,
} from '@/lib/offline/write-guard'
import { trpc } from '@/trpc/client'

function useArchiveTranslations() {
  const { t } = useTranslation(undefined, { keyPrefix: 'Groups' })
  return {
    archiveSuccess: t('archiveSuccess'),
    unarchiveSuccess: t('unarchiveSuccess'),
  }
}

function useDeleteTranslations() {
  const { t } = useTranslation(undefined, { keyPrefix: 'Groups' })
  return {
    scheduledToast: t('delete.toast.scheduled'),
    archiveScheduledToast: t('delete.friend.sectionDescriptionArchived'),
    cancelSuccess: t('deletion.cancelSuccess'),
    archiveCancelled: t('friend.archiveCancelled'),
  }
}

async function invalidateGroupDeletionQueries(
  utils: ReturnType<typeof trpc.useUtils>,
  groupId: string,
) {
  await Promise.all([
    invalidateAccountGroupLists(utils),
    utils.groups.get.invalidate({ groupId }),
    utils.groups.getDetails.invalidate({ groupId }),
  ])
}

export function useUpdateGroupMutation() {
  const utils = trpc.useUtils()
  return trpc.groups.update.useMutation({
    onSuccess: () => utils.groups.invalidate(),
  })
}

export function useArchiveGroupMutation({
  onUnsettledBalances,
}: {
  onUnsettledBalances: () => void
}) {
  const utils = trpc.useUtils()
  const { toast } = useToast()
  const labels = useArchiveTranslations()
  const mascot = useMascotController()

  return trpc.groups.archive.useMutation({
    onSuccess: async (_data, variables) => {
      if (variables.archived) mascot.react('acknowledge')
      await Promise.all([
        invalidateAccountGroupLists(utils),
        utils.groups.get.invalidate({ groupId: variables.groupId }),
      ])
      toast({
        description: variables.archived
          ? labels.archiveSuccess
          : labels.unarchiveSuccess,
      })
    },
    onError: (error) => {
      const code = (error as { data?: { code?: string } } | null)?.data?.code
      if (code === 'PRECONDITION_FAILED') {
        onUnsettledBalances()
        return
      }
      toast({ description: error.message, variant: 'destructive' })
    },
  })
}

export function useDeleteGroupMutation({
  archiveOnDelete = false,
}: {
  archiveOnDelete?: boolean
} = {}) {
  const utils = trpc.useUtils()
  const { toast } = useToast()
  const labels = useDeleteTranslations()
  const mascot = useMascotController()

  return trpc.groups.delete.useMutation({
    onSuccess: async (_data, variables) => {
      // Deletion is scheduled seven days out: the group, its offline snapshot,
      // and its member data stay available (read-only) until then. The global
      // offline mutation hook stamps the snapshot dirty for a targeted refresh.
      mascot.react('acknowledge')
      toast({
        description: archiveOnDelete
          ? labels.archiveScheduledToast
          : labels.scheduledToast,
      })
      await invalidateGroupDeletionQueries(utils, variables.groupId)
    },
    onError: (error) => {
      if (isOfflineWriteError(error)) {
        notifyOfflineWriteBlocked((message) =>
          toast({ description: message, variant: 'destructive' }),
        )
        return
      }
      toast({ description: error.message, variant: 'destructive' })
    },
  })
}

export function useCancelGroupDeletionMutation({
  onCancelled,
  pendingArchive = false,
}: {
  onCancelled?: () => void
  pendingArchive?: boolean
} = {}) {
  const utils = trpc.useUtils()
  const { toast } = useToast()
  const labels = useDeleteTranslations()

  return trpc.groups.cancelDeletion.useMutation({
    onSuccess: async (_data, variables) => {
      onCancelled?.()
      toast({
        description: pendingArchive
          ? labels.archiveCancelled
          : labels.cancelSuccess,
      })
      await invalidateGroupDeletionQueries(utils, variables.groupId)
    },
    onError: (error) => {
      if (isOfflineWriteError(error)) {
        notifyOfflineWriteBlocked((message) =>
          toast({ description: message, variant: 'destructive' }),
        )
        return
      }
      toast({ description: error.message, variant: 'destructive' })
    },
  })
}
