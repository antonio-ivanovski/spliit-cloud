import { Users } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'

import { ManageParticipantsDialog } from './manage-participants-dialog'

export function ManageParticipantsButton({
  sharedExpenseId,
  className,
  disabled,
  onSaved,
}: {
  sharedExpenseId: string
  className?: string
  disabled?: boolean
  onSaved?: () => void | Promise<void>
}) {
  const [open, setOpen] = useState(false)
  const { t } = useTranslation(undefined, {
    keyPrefix: 'SharedExpenses.manageParticipants',
  })
  return (
    <>
      <Button
        type="button"
        variant="outline"
        size="sm"
        className={cn('px-3 sm:px-4', className)}
        disabled={disabled}
        onClick={() => setOpen(true)}
      >
        <Users className="me-2 size-4" aria-hidden="true" />
        {t('trigger')}
      </Button>
      <ManageParticipantsDialog
        sharedExpenseId={sharedExpenseId}
        open={open}
        onOpenChange={setOpen}
        onSaved={onSaved}
      />
    </>
  )
}
