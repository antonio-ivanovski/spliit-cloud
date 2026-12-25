import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'

import type { GroupShape } from '@/app/groups/[groupId]/expenses/expense-form/default-values'
import {
  generatedSplitPresetName,
  uniqueGeneratedSplitPresetName,
} from '@/app/groups/[groupId]/expenses/expense-form/split-preset-names'
import type {
  SplitPreset,
  SplitPresetTarget,
} from '@/app/groups/[groupId]/expenses/expense-form/split-presets'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import {
  ResponsiveDialog,
  ResponsiveDialogBody,
  ResponsiveDialogContent,
  ResponsiveDialogDescription,
  ResponsiveDialogHeader,
  ResponsiveDialogTitle,
} from '@/components/ui/responsive-dialog'
import { useToast } from '@/components/ui/use-toast'
import { useLocale } from '@/i18n/react'
import { usePwaUpdateBlocker } from '@/lib/pwa-update-blockers'
import type {
  Currency,
  ExpenseFormInputValues,
  ExpenseFormItemValues,
  SplitMode,
} from '@spliit/domain'
import { serializePaidFor } from '@spliit/domain'

import {
  readSharedSplitPresets,
  resolveSharedSplitPreset,
  saveSharedSplitPreset,
  type SharedPresetPersistence,
} from './shared-split-presets'

type SharedPresetSplitMode = Exclude<SplitMode, 'BY_AMOUNT' | 'ITEMIZED'>

/**
 * Personal shared-expense preset save dialog. Persists stable-identity rows
 * into the current account's local namespace instead of group-scoped presets.
 */
export function SharedSavePresetButton(props: {
  group: GroupShape
  groupCurrency: Currency
  target: SplitPresetTarget
  splitMode?: SharedPresetSplitMode
  paidFor?: ExpenseFormInputValues['paidFor'] | ExpenseFormItemValues['paidFor']
  paidBy?: ExpenseFormInputValues['paidByList']
  existingPreset?: SplitPreset | null
  modified?: boolean
  persistence: SharedPresetPersistence
  onSaved?: () => void
  onUpdated?: (preset: SplitPreset) => void
  onSaveChangesReady?: (save: () => void) => void
  onSaveAsReady?: (saveAs: () => void) => void
  hideTrigger?: boolean
  disabled?: boolean
}) {
  const {
    group,
    groupCurrency,
    target,
    splitMode,
    paidFor,
    paidBy,
    existingPreset,
    persistence,
    onSaved,
    onUpdated,
    onSaveChangesReady,
    onSaveAsReady,
    hideTrigger,
    disabled,
  } = props
  const { t } = useTranslation(undefined, { keyPrefix: 'ExpenseForm' })
  const { t: tMembers } = useTranslation(undefined, { keyPrefix: 'Members' })
  const locale = useLocale()
  const { toast } = useToast()
  const [open, setOpen] = useState(false)
  const [name, setName] = useState('')
  // An open save dialog holds a typed name/scope; a reload discards it.
  usePwaUpdateBlocker(open && name.trim().length > 0, 'split-preset-edits')

  const buildPreset = () => {
    const displayRows = (target === 'PAID_BY' ? paidBy : paidFor)?.filter(
      (row) => Number(row.shares) > 0,
    )
    if (!splitMode || !displayRows?.length) return null
    const serialized = serializePaidFor({
      splitMode,
      amount: 0,
      currency: groupCurrency,
      paidFor: displayRows,
    })
    return {
      target,
      splitMode,
      displayRows,
      participants: serialized.map((row) => ({
        participant: row.participant,
        shares: row.shares,
      })),
    }
  }

  const currentPreset = buildPreset()
  const generatedSuggestion = currentPreset
    ? generatedSplitPresetName({
        target: currentPreset.target,
        splitMode: currentPreset.splitMode,
        rows: currentPreset.participants,
        participants: group.participants,
        locale,
        sharesAreStored: true,
        t: tMembers as unknown as (
          key: string,
          options?: Record<string, unknown>,
        ) => string,
      })
    : ''

  const submit = async () => {
    const preset = buildPreset()
    if (!preset) return
    const records = readSharedSplitPresets(persistence.accountId)
    const existingNames = records.map((record) => record.name)
    const trimmed =
      name.trim() ||
      (generatedSuggestion
        ? uniqueGeneratedSplitPresetName(generatedSuggestion, existingNames)
        : '')
    if (!trimmed) return
    const result = saveSharedSplitPreset({
      accountId: persistence.accountId,
      group,
      name: trimmed,
      target,
      splitMode: preset.splitMode,
      rows: preset.displayRows,
    })
    if (!result.record) {
      toast({
        description: t('SplitPreset.saveError'),
        variant: 'destructive',
      })
      return
    }
    persistence.onRecordsChanged(result.records)
    setName('')
    setOpen(false)
    onSaved?.()
  }

  const saveChanges = async () => {
    if (!existingPreset || existingPreset.target !== target) return
    const preset = buildPreset()
    if (!preset) return
    const result = saveSharedSplitPreset({
      accountId: persistence.accountId,
      group,
      name: existingPreset.name,
      target,
      splitMode: preset.splitMode,
      rows: preset.displayRows,
      existingId: existingPreset.id,
    })
    if (!result.record) {
      toast({
        description: t('SplitPreset.saveError'),
        variant: 'destructive',
      })
      return
    }
    const resolved = resolveSharedSplitPreset(result.record, group)
    persistence.onRecordsChanged(result.records)
    if (resolved) onUpdated?.(resolved)
    if (!onUpdated) onSaved?.()
  }

  const openSaveAsDialog = () => {
    setOpen(true)
  }

  useEffect(() => {
    onSaveChangesReady?.(() => void saveChanges())
    onSaveAsReady?.(openSaveAsDialog)
  })

  return (
    <>
      {!hideTrigger && (
        <Button
          type="button"
          variant="link"
          size="sm"
          className="px-1"
          disabled={disabled}
          onClick={openSaveAsDialog}
        >
          {existingPreset ? t('SplitPreset.saveAsNew') : t('SplitPreset.save')}
        </Button>
      )}
      <ResponsiveDialog
        open={open}
        onOpenChange={(next) => {
          if (!next) setOpen(false)
        }}
      >
        <ResponsiveDialogContent className="sm:max-w-md">
          <ResponsiveDialogHeader>
            <ResponsiveDialogTitle>
              {t('SplitPreset.saveTitle')}
            </ResponsiveDialogTitle>
            <ResponsiveDialogDescription>
              {t('SplitPreset.saveDescription')}
            </ResponsiveDialogDescription>
          </ResponsiveDialogHeader>
          <ResponsiveDialogBody className="space-y-3">
            <Input
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder={tMembers('splitPresets.namePlaceholderAuto', {
                name: generatedSuggestion,
              })}
              maxLength={120}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                  event.preventDefault()
                  void submit()
                }
              }}
            />
          </ResponsiveDialogBody>
          <div className="flex justify-end gap-2 px-4 pb-4 sm:px-6 sm:pb-6">
            <Button
              type="button"
              variant="ghost"
              onClick={() => setOpen(false)}
            >
              {t('cancel')}
            </Button>
            <Button
              type="button"
              disabled={!name.trim() && !generatedSuggestion}
              onClick={() => void submit()}
            >
              {t('SplitPreset.save')}
            </Button>
          </div>
        </ResponsiveDialogContent>
      </ResponsiveDialog>
    </>
  )
}
