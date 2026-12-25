import { AlertTriangle, Archive } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import {
  isTypedConfirmationMatch,
  TypedDestructiveConfirmation,
  useTypedConfirmationValue,
} from '@/components/typed-destructive-confirmation'
import { Button } from '@/components/ui/button'
import {
  ResponsiveDialog,
  ResponsiveDialogBody,
  ResponsiveDialogContent,
  ResponsiveDialogDescription,
  ResponsiveDialogFooter,
  ResponsiveDialogHeader,
  ResponsiveDialogTitle,
} from '@/components/ui/responsive-dialog'

export function DeleteGroupDialog({
  open,
  groupName,
  isFriendLedger = false,
  archiveOnDelete = false,
  scheduling,
  showDebtWarning,
  onOpenChange,
  onConfirm,
}: {
  open: boolean
  groupName: string
  isFriendLedger?: boolean
  /** FRIEND ledgers with settled shared history are archived, not deleted. */
  archiveOnDelete?: boolean
  scheduling: boolean
  /** Show the outstanding-debt warning when balances are non-zero or unknown. */
  showDebtWarning: boolean
  onOpenChange: (open: boolean) => void
  onConfirm: () => void
}) {
  const { t } = useTranslation(undefined, { keyPrefix: 'Groups' })
  const retainedArchival = isFriendLedger && archiveOnDelete
  const [confirmationValue, setConfirmationValue] = useTypedConfirmationValue(
    `${open}:${groupName}`,
  )

  const canConfirm = isTypedConfirmationMatch(confirmationValue, groupName)

  return (
    <ResponsiveDialog
      open={open}
      onOpenChange={(next) => {
        if (!next && scheduling) return
        onOpenChange(next)
      }}
    >
      <ResponsiveDialogContent className="max-w-lg">
        <ResponsiveDialogHeader>
          <ResponsiveDialogTitle>
            {retainedArchival
              ? t('delete.friend.dialog.archiveTitle')
              : t(
                  isFriendLedger
                    ? 'delete.friend.dialog.title'
                    : 'delete.dialog.title',
                )}
          </ResponsiveDialogTitle>
          <ResponsiveDialogDescription>
            {retainedArchival
              ? t('delete.friend.dialog.archiveDescription', {
                  name: groupName,
                })
              : t(
                  isFriendLedger
                    ? 'delete.friend.dialog.description'
                    : 'delete.dialog.description',
                  { name: groupName },
                )}
          </ResponsiveDialogDescription>
        </ResponsiveDialogHeader>

        <ResponsiveDialogBody className="space-y-4">
          {retainedArchival ? (
            <div className="flex flex-col gap-3 rounded-md border bg-muted/40 p-3">
              <div className="flex items-start gap-2 text-sm font-medium">
                <Archive className="mt-0.5 h-4 w-4 shrink-0" />
                <span>{t('delete.friend.dialog.archiveKeptTitle')}</span>
              </div>
              <p className="text-sm text-muted-foreground">
                {t('delete.friend.dialog.archiveKeptDescription')}
              </p>
              <ul className="list-disc ps-5 text-sm text-muted-foreground">
                <li>{t('delete.dialog.warningList.expenses')}</li>
                <li>{t('delete.dialog.warningList.activity')}</li>
                <li>{t('delete.dialog.warningList.invitations')}</li>
                <li>{t('delete.dialog.warningList.receipts')}</li>
              </ul>
              {showDebtWarning ? (
                <p className="rounded-md border border-destructive/30 bg-background/60 px-3 py-2 text-sm font-medium text-destructive">
                  {t('delete.dialog.outstandingDebts')}
                </p>
              ) : null}
            </div>
          ) : (
            <div className="flex flex-col gap-3 rounded-md bg-destructive/5 p-3">
              <div className="flex items-start gap-2 text-sm font-medium text-destructive">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                <span>{t('delete.dialog.warningTitle')}</span>
              </div>
              <p className="text-sm text-muted-foreground">
                {t('delete.dialog.warningDescription')}
              </p>
              <ul className="list-disc ps-5 text-sm text-muted-foreground">
                <li>{t('delete.dialog.warningList.expenses')}</li>
                <li>{t('delete.dialog.warningList.activity')}</li>
                <li>{t('delete.dialog.warningList.invitations')}</li>
                <li>{t('delete.dialog.warningList.receipts')}</li>
              </ul>
              {showDebtWarning ? (
                <p className="rounded-md border border-destructive/30 bg-background/60 px-3 py-2 text-sm font-medium text-destructive">
                  {t('delete.dialog.outstandingDebts')}
                </p>
              ) : null}
            </div>
          )}
          <div className="flex flex-col gap-2 rounded-md border bg-muted/40 p-3 text-sm text-muted-foreground">
            <p>{t('delete.dialog.notificationInfo')}</p>
            <p>{t('delete.dialog.exportInfo')}</p>
          </div>
          <TypedDestructiveConfirmation
            kind={isFriendLedger ? 'deleteFriendLedger' : 'deleteGroup'}
            targetName={groupName}
            value={confirmationValue}
            onValueChange={setConfirmationValue}
            disabled={scheduling}
            onConfirm={onConfirm}
            prompt={
              retainedArchival
                ? t('delete.friend.dialog.archivePrompt', { name: groupName })
                : undefined
            }
          />
        </ResponsiveDialogBody>

        <ResponsiveDialogFooter className="flex-col-reverse gap-2 sm:flex-row sm:gap-2">
          <Button
            variant="ghost"
            onClick={() => onOpenChange(false)}
            disabled={scheduling}
          >
            {t('delete.dialog.cancel')}
          </Button>
          <Button
            variant={retainedArchival ? 'default' : 'destructive'}
            onClick={onConfirm}
            disabled={!canConfirm || scheduling}
          >
            {scheduling
              ? t('delete.dialog.scheduling')
              : retainedArchival
                ? t('delete.friend.dialog.archiveConfirm')
                : t('delete.dialog.confirm')}
          </Button>
        </ResponsiveDialogFooter>
      </ResponsiveDialogContent>
    </ResponsiveDialog>
  )
}
