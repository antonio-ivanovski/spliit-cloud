import { Minus, Plus } from 'lucide-react'
import { useRef, useState } from 'react'
import type { UseFormReturn } from 'react-hook-form'
import { useTranslation } from 'react-i18next'
import { match } from 'ts-pattern'

import { SharedSavePresetButton } from '@/app/shared-expenses/shared-save-preset-button'
import type { SharedPresetPersistence } from '@/app/shared-expenses/shared-split-presets'
import { ParticipantRowAmountPreview } from '@/components/participant-row-amount-preview'
import { Button } from '@/components/ui/button'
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
import { useLocale } from '@/i18n/react'
import { localizeCurrencyInput } from '@/lib/currency-input'
import { calculateShare, percentageToBasisPoints } from '@/lib/totals'
import { amountAsMinorUnits, cn } from '@/lib/utils'
import type {
  Currency,
  ExpenseFormInputValues,
  ExpenseFormItemValues,
  SplitMode,
} from '@spliit/domain'
import { MAX_DISPLAY_SHARES } from '@spliit/domain'

import {
  enforceCurrencyPattern,
  enforcePercentagePattern,
  enforceSharePattern,
  nextShareRowsFromInput,
  safeSharesToFixedUnits,
  stepDisplayShares,
} from './currency-utils'
import { getAssignableParticipants, type GroupShape } from './default-values'
import { ParticipantPendingLabel } from './participant-pending-label'
import { ParticipantShareRow } from './participant-share-row'
import { SplitDistributionEditor } from './split-distribution-editor'
import {
  buildEqualParticipantRows,
  convertParticipantShares,
} from './split-mode-conversions'
import { PaidForSplitOptionCards } from './split-option-cards'
import {
  SavePresetButton,
  SplitPresetPicker,
  presetToFormSplit,
  sameParticipantDistribution,
  type SplitPreset,
} from './split-presets'

type ItemSplitMode = Exclude<SplitMode, 'ITEMIZED'>

export function ItemParticipantsModal(props: {
  open: boolean
  onOpenChange: (open: boolean) => void
  form: UseFormReturn<ExpenseFormInputValues>
  itemIndex: number
  group: GroupShape
  /**
   * Expense input (payer) currency for item amounts — not the ledger currency.
   * Callers pass `payerCurrency` so BY_AMOUNT shares keep the input currency's
   * precision for converted expenses.
   */
  groupCurrency: Currency
  item: ExpenseFormItemValues
  onSaveItem?: (item: ExpenseFormItemValues) => void
  readOnly?: boolean
  /**
   * Optional override for the modal header title (used by the expense-level
   * "default items split" editor).
   */
  titleOverride?: string
  /** Hide the "qty × unitPrice" description under the title. */
  hideAmountDescription?: boolean
  /**
   * Hide the BY_AMOUNT split card. Used by the "default items split" editor,
   * where amounts are relative to each item's total.
   */
  hideAmountMode?: boolean
  presets?: SplitPreset[]
  presetsLoading?: boolean
  canManage?: boolean
  canManageShared?: boolean
  canManagePersonal?: boolean
  /** Local personal preset persistence for shared-expense mode. */
  sharedPresets?: SharedPresetPersistence | null
  /** Shared expenses have no group split presets. */
  hidePresets?: boolean
  /** @deprecated legacy prop accepted for old callers; presets replace it. */
  savedDefault?: unknown
  /**
   * Remainder-only allocation mode. When `onSaveRemainder` is provided the
   * modal edits the synthetic "Other (unaccounted)" filler and offers
   * "Proportional to items" as an extra split option below Equal.
   */
  remainderAllocationMode?: 'CUSTOM' | 'PROPORTIONAL'
  onSaveRemainder?: (remainder: {
    allocationMode: 'CUSTOM' | 'PROPORTIONAL'
    splitMode: ItemSplitMode
    paidFor: ExpenseFormItemValues['paidFor']
  }) => void
  /** Proportional preview in expense-currency minor units (read-only). */
  proportionalPreview?: Array<{ participant: string; shares: number }>
  /** Untranslated `SchemaErrors` key when proportional basis is invalid. */
  proportionalErrorKey?: string | null
}) {
  const {
    open,
    onOpenChange,
    form,
    itemIndex,
    group,
    groupCurrency,
    item,
    onSaveItem,
    readOnly,
    titleOverride,
    hideAmountDescription,
    hideAmountMode,
    presets = [],
    presetsLoading,
    canManage = false,
    canManageShared,
    canManagePersonal,
    sharedPresets,
    hidePresets,
    remainderAllocationMode,
    onSaveRemainder,
    proportionalPreview = [],
    proportionalErrorKey = null,
  } = props
  const { t } = useTranslation(undefined, { keyPrefix: 'ExpenseForm' })
  const { t: tSchemaErrors } = useTranslation(undefined, {
    keyPrefix: 'SchemaErrors',
  })
  const locale = useLocale()
  const canCreatePreset = !!canManageShared || !!canManagePersonal || canManage
  const showRemainderAllocationToggle = !!onSaveRemainder

  const [allocationMode, setAllocationMode] = useState<
    'CUSTOM' | 'PROPORTIONAL'
  >(remainderAllocationMode ?? 'CUSTOM')
  // Stash the custom configuration when entering proportional mode so
  // switching back restores it. A freshly loaded proportional expense has no
  // stash and falls back to the equal rows populated into the draft.
  const stashedCustomRef = useRef<{
    splitMode: ItemSplitMode
    paidFor: ExpenseFormItemValues['paidFor']
  } | null>(null)

  const [draft, setDraft] = useState<ExpenseFormItemValues>(() => {
    const shouldPopulate =
      item.paidFor.length === 0 && item.splitMode === 'EVENLY'
    return {
      ...item,
      paidFor: shouldPopulate
        ? getAssignableParticipants(group).map((p) => ({
            participant: p.id,
            shares: 1,
          }))
        : item.paidFor,
    }
  })
  const [loadedPreset, setLoadedPreset] = useState<SplitPreset | null>(null)
  const saveChangesRef = useRef<() => void>(() => {})
  const saveAsRef = useRef<() => void>(() => {})

  const itemTotal = Number(draft.unitPrice) * Number(draft.quantity)

  const isProportional =
    showRemainderAllocationToggle && allocationMode === 'PROPORTIONAL'

  const handleSplitModeChange = (nextMode: SplitMode) => {
    if (nextMode === 'ITEMIZED') return
    if (isProportional) {
      // Leaving proportional mode: restore the stashed custom config,
      // converting it to the newly picked mode when it differs.
      const restored = stashedCustomRef.current
      stashedCustomRef.current = null
      setAllocationMode('CUSTOM')
      const base = restored ?? {
        splitMode: draft.splitMode,
        paidFor: draft.paidFor,
      }
      if (nextMode === base.splitMode) {
        setDraft((prev) => ({
          ...prev,
          splitMode: nextMode as ItemSplitMode,
          paidFor: base.paidFor,
        }))
        return
      }
      if (hideAmountMode && nextMode === 'BY_AMOUNT') {
        setDraft((prev) => ({
          ...prev,
          splitMode: base.splitMode,
          paidFor: base.paidFor,
        }))
        return
      }
      const converted = convertParticipantShares({
        rows: base.paidFor,
        fromMode: base.splitMode,
        toMode: nextMode,
        targetAmount: itemTotal,
        currency: groupCurrency,
      })
      setDraft((prev) => ({
        ...prev,
        splitMode: nextMode as ItemSplitMode,
        paidFor: converted,
      }))
      return
    }
    if (draft.splitMode === nextMode) return
    if (hideAmountMode && nextMode === 'BY_AMOUNT') return
    const converted = convertParticipantShares({
      rows: draft.paidFor,
      fromMode: draft.splitMode,
      toMode: nextMode,
      targetAmount: itemTotal,
      currency: groupCurrency,
    })
    setDraft((prev) => ({
      ...prev,
      splitMode: nextMode as ItemSplitMode,
      paidFor: converted,
    }))
  }

  const handleProportionalSelect = () => {
    if (isProportional) return
    stashedCustomRef.current = {
      splitMode: draft.splitMode,
      paidFor: draft.paidFor.map((r) => ({ ...r })),
    }
    setAllocationMode('PROPORTIONAL')
  }

  const handleApplyPreset = (preset: SplitPreset) => {
    const restored = presetToFormSplit(preset)
    setDraft((prev) => ({
      ...prev,
      splitMode: restored.splitMode as ItemSplitMode,
      paidFor: restored.paidFor,
    }))
    setLoadedPreset(preset)
  }

  const loadedSplit = loadedPreset ? presetToFormSplit(loadedPreset) : null
  const modified =
    !!loadedSplit &&
    (draft.splitMode !== loadedSplit.splitMode ||
      !sameParticipantDistribution(draft.paidFor, loadedSplit.paidFor))

  const handleSave = () => {
    if (onSaveRemainder) {
      if (allocationMode === 'PROPORTIONAL') {
        // Canonical proportional payload: derived weights are never
        // persisted; the server recomputes them from item subtotals.
        onSaveRemainder({
          allocationMode: 'PROPORTIONAL',
          splitMode: 'EVENLY',
          paidFor: [],
        })
      } else {
        onSaveRemainder({
          allocationMode: 'CUSTOM',
          splitMode: draft.splitMode,
          paidFor: draft.paidFor,
        })
      }
    } else if (onSaveItem) {
      onSaveItem(draft)
    } else {
      form.setValue(`items.${itemIndex}`, draft, {
        shouldDirty: true,
        shouldTouch: true,
        shouldValidate: true,
      })
    }
    onOpenChange(false)
  }

  const handleCancel = () => {
    onOpenChange(false)
  }

  const handleSelectAll = () => {
    const assignableParticipants = getAssignableParticipants(group)
    setDraft((prev) => {
      if (prev.paidFor.length === assignableParticipants.length) {
        return { ...prev, paidFor: [] }
      }
      const equalRows = buildEqualParticipantRows({
        participantIds: assignableParticipants.map((p) => p.id),
        splitMode: prev.splitMode,
        targetAmount: itemTotal,
        currency: groupCurrency,
      })
      const existing = new Set(prev.paidFor.map((p) => p.participant))
      return {
        ...prev,
        paidFor: [
          ...prev.paidFor,
          ...equalRows.filter((row) => !existing.has(row.participant)),
        ],
      }
    })
  }

  const handleResetDistribution = () => {
    setDraft((prev) => ({
      ...prev,
      paidFor: buildEqualParticipantRows({
        participantIds: getAssignableParticipants(group).map((p) => p.id),
        splitMode: prev.splitMode,
        targetAmount: itemTotal,
        currency: groupCurrency,
      }),
    }))
  }

  const handleCheckedChange = (participantId: string, checked: boolean) => {
    const participant = group.participants.find(
      (candidate) => candidate.id === participantId,
    )
    if (participant?.canAssign === false) return
    setDraft((prev) => ({
      ...prev,
      paidFor: checked
        ? [...prev.paidFor, { participant: participantId, shares: 1 }]
        : prev.paidFor.filter((p) => p.participant !== participantId),
    }))
  }

  const handleShareChange = (participantId: string, rawValue: string) => {
    const participant = group.participants.find(
      (candidate) => candidate.id === participantId,
    )
    if (participant?.canAssign === false) return
    const mode = draft.splitMode
    const sanitizer = match(mode)
      .with(
        'BY_AMOUNT',
        () => (value: string) =>
          enforceCurrencyPattern(value, groupCurrency.decimal_digits, locale),
      )
      .with(
        'BY_PERCENTAGE',
        () => (value: string) => enforcePercentagePattern(value, locale),
      )
      .with(
        'BY_SHARES',
        () => (value: string) => enforceSharePattern(value, locale),
      )
      .otherwise(
        () => (value: string) =>
          enforceCurrencyPattern(value, groupCurrency.decimal_digits, locale),
      )
    const sanitized = sanitizer(rawValue)
    // BY_AMOUNT and BY_SHARES keep the raw sanitized string so
    // in-progress decimals like "10.", "0.", or "1." survive the
    // controlled-input round-trip. Other modes coerce to number as before.
    if (mode === 'BY_SHARES') {
      setDraft((prev) => ({
        ...prev,
        paidFor: nextShareRowsFromInput(prev.paidFor, participantId, sanitized),
      }))
      return
    }
    const shares =
      mode === 'BY_AMOUNT'
        ? (sanitized as unknown as number)
        : Number(sanitized)
    const keepInList =
      mode === 'BY_AMOUNT'
        ? sanitized !== '' && sanitized !== '0'
        : Number(sanitized) > 0
    setDraft((prev) => ({
      ...prev,
      paidFor: keepInList
        ? [
            ...prev.paidFor.filter((p) => p.participant !== participantId),
            { participant: participantId, shares },
          ]
        : prev.paidFor.filter((p) => p.participant !== participantId),
    }))
  }

  const renderItemParticipants = (mode: ItemSplitMode) => {
    const distributionShares = draft.paidFor.map((p) => p.shares || 0)

    return (
      <SplitDistributionEditor
        participants={group.participants}
        selectedCount={draft.paidFor.length}
        mode={mode}
        targetAmount={
          mode === 'BY_PERCENTAGE'
            ? 100
            : amountAsMinorUnits(itemTotal, groupCurrency)
        }
        shares={
          mode === 'BY_AMOUNT'
            ? distributionShares.map((shares) =>
                amountAsMinorUnits(shares, groupCurrency),
              )
            : distributionShares
        }
        currency={groupCurrency}
        readOnly={readOnly}
        onReset={handleResetDistribution}
        onToggleAll={handleSelectAll}
        renderRow={(participant) => {
          const checked = draft.paidFor.some(
            (p) => p.participant === participant.id,
          )
          const row = draft.paidFor.find(
            (p) => p.participant === participant.id,
          )
          const assignable = participant.canAssign !== false
          const rowReadOnly = !!readOnly || !assignable
          const statusLabel = participant.removed ? (
            <ParticipantPendingLabel text={t('participant.removed')} />
          ) : participant.pending ? (
            <ParticipantPendingLabel text={t('participant.pending')} />
          ) : undefined

          const previewAmount =
            checked && mode !== 'BY_AMOUNT'
              ? calculateShare(participant.id, {
                  amount: amountAsMinorUnits(itemTotal, groupCurrency),
                  paidFor: draft.paidFor.map((p) => ({
                    participant: {
                      id: p.participant,
                      name: '',
                      groupId: '',
                    },
                    shares:
                      mode === 'BY_PERCENTAGE'
                        ? percentageToBasisPoints(p.shares)
                        : mode === 'BY_SHARES'
                          ? safeSharesToFixedUnits(p.shares)
                          : p.shares,
                    expenseId: '',
                    participantId: '',
                  })),
                  splitMode: mode,
                })
              : null

          return (
            <ParticipantShareRow
              key={participant.id}
              dataId={`${participant.id}/${mode}/${groupCurrency.code}`}
              participant={participant}
              checked={checked}
              onCheckedChange={(next) =>
                handleCheckedChange(participant.id, next)
              }
              disabled={rowReadOnly}
              pendingLabel={statusLabel}
              preview={
                previewAmount != null ? (
                  <ParticipantRowAmountPreview
                    amount={previewAmount}
                    currency={groupCurrency}
                  />
                ) : undefined
              }
              shareInput={
                assignable && mode !== 'EVENLY' ? (
                  <div className="flex items-center justify-end gap-0.5">
                    {mode === 'BY_SHARES' && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        className="size-8 shrink-0"
                        disabled={readOnly || !checked}
                        aria-label={t('decreaseShares', {
                          name: participant.name,
                        })}
                        onClick={() => {
                          if (!assignable) return
                          const nextValue = stepDisplayShares(row?.shares, -1)
                          setDraft((prev) => ({
                            ...prev,
                            paidFor:
                              nextValue > 0
                                ? [
                                    ...prev.paidFor.filter(
                                      (p) => p.participant !== participant.id,
                                    ),
                                    {
                                      participant: participant.id,
                                      shares: nextValue,
                                    },
                                  ]
                                : prev.paidFor.filter(
                                    (p) => p.participant !== participant.id,
                                  ),
                          }))
                        }}
                      >
                        <Minus className="size-4" aria-hidden="true" />
                      </Button>
                    )}
                    <span className="text-sm">
                      {mode === 'BY_AMOUNT' && groupCurrency.symbol}
                    </span>
                    <div className="relative">
                      <Input
                        className={cn(
                          '-my-2 w-[72px] shrink-0 px-2 text-end text-base tabular-nums',
                          mode === 'BY_PERCENTAGE' && 'pe-5',
                        )}
                        type="text"
                        disabled={rowReadOnly}
                        value={localizeCurrencyInput(
                          String(row?.shares ?? ''),
                          locale,
                        )}
                        onFocus={(event) => event.currentTarget.select()}
                        aria-label={t('items.participantValueLabel', {
                          name: participant.name,
                        })}
                        onChange={(e) =>
                          handleShareChange(participant.id, e.target.value)
                        }
                        inputMode={match(mode)
                          .with('BY_PERCENTAGE', () => 'decimal' as const)
                          .with('BY_SHARES', () => 'decimal' as const)
                          .otherwise(() => 'decimal' as const)}
                        step={match(mode)
                          .with('BY_PERCENTAGE', () => 0.01)
                          .with('BY_SHARES', () => 0.01)
                          .otherwise(() => 10 ** -groupCurrency.decimal_digits)}
                      />
                      {mode === 'BY_PERCENTAGE' && (
                        <span className="pointer-events-none absolute inset-y-0 end-2 flex items-center text-xs text-muted-foreground">
                          %
                        </span>
                      )}
                    </div>
                    {mode === 'BY_SHARES' && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        className="size-8 shrink-0"
                        disabled={
                          rowReadOnly ||
                          Number(row?.shares ?? 0) >= MAX_DISPLAY_SHARES
                        }
                        aria-label={t('increaseShares', {
                          name: participant.name,
                        })}
                        onClick={() => {
                          if (!assignable) return
                          const nextValue = stepDisplayShares(row?.shares, 1)
                          setDraft((prev) => ({
                            ...prev,
                            paidFor: [
                              ...prev.paidFor.filter(
                                (p) => p.participant !== participant.id,
                              ),
                              {
                                participant: participant.id,
                                shares: nextValue,
                              },
                            ],
                          }))
                        }}
                      >
                        <Plus className="size-4" aria-hidden="true" />
                      </Button>
                    )}
                  </div>
                ) : undefined
              }
            />
          )
        }}
        dataTestId="item-participants-distribution-footer"
      />
    )
  }

  return (
    <ResponsiveDialog open={open} onOpenChange={onOpenChange}>
      <ResponsiveDialogContent className="sm:max-h-[calc(100dvh-2rem)] sm:max-w-lg sm:grid-rows-[auto_minmax(0,1fr)_auto] sm:overflow-hidden">
        <ResponsiveDialogHeader>
          <ResponsiveDialogTitle>
            {titleOverride ?? (item.title || '(unnamed item)')}
          </ResponsiveDialogTitle>
          {!hideAmountDescription && (
            <ResponsiveDialogDescription>
              {itemTotal.toFixed(groupCurrency.decimal_digits)}
              {' · '}
              {draft.quantity}
              {' × '}
              {Number(draft.unitPrice).toFixed(groupCurrency.decimal_digits)}
            </ResponsiveDialogDescription>
          )}
        </ResponsiveDialogHeader>

        <ResponsiveDialogBody className="sm:min-h-0 sm:overflow-y-auto sm:overscroll-contain">
          <div>
            {isProportional && readOnly ? (
              <ProportionalRemainderPreview
                group={group}
                groupCurrency={groupCurrency}
                preview={proportionalPreview}
                errorKey={proportionalErrorKey}
                tSchemaErrors={tSchemaErrors as (key: string) => string}
                pendingText={t('participant.pending')}
              />
            ) : (
              <>
                {!readOnly && !isProportional && !hidePresets && (
                  <div className="mb-3 w-full">
                    <SplitPresetPicker
                      presets={presets}
                      group={group}
                      showBothSides={false}
                      amount={itemTotal}
                      currency={groupCurrency}
                      loading={presetsLoading}
                      loadedPreset={loadedPreset}
                      modified={modified}
                      onSaveAsNew={
                        canCreatePreset && draft.splitMode !== 'BY_AMOUNT'
                          ? () => saveAsRef.current()
                          : undefined
                      }
                      canSaveChanges={
                        !!loadedPreset &&
                        draft.splitMode !== 'BY_AMOUNT' &&
                        'scope' in loadedPreset &&
                        ((loadedPreset.scope === 'SHARED' && canManageShared) ||
                          (loadedPreset.scope === 'PERSONAL' &&
                            canManagePersonal))
                      }
                      onSaveChanges={() => saveChangesRef.current()}
                      onSelect={handleApplyPreset}
                    />
                    {canCreatePreset &&
                      draft.splitMode !== 'BY_AMOUNT' &&
                      (sharedPresets ? (
                        <SharedSavePresetButton
                          group={group}
                          groupCurrency={groupCurrency}
                          target="PAID_FOR"
                          splitMode={draft.splitMode}
                          paidFor={draft.paidFor}
                          existingPreset={loadedPreset}
                          modified={modified}
                          persistence={sharedPresets}
                          onSaved={() => setLoadedPreset(null)}
                          onSaveChangesReady={(save) => {
                            saveChangesRef.current = save
                          }}
                          onSaveAsReady={(saveAs) => {
                            saveAsRef.current = saveAs
                          }}
                          onUpdated={(preset) => setLoadedPreset(preset)}
                          hideTrigger
                        />
                      ) : (
                        <SavePresetButton
                          group={group}
                          groupCurrency={groupCurrency}
                          target="PAID_FOR"
                          splitMode={draft.splitMode}
                          paidFor={draft.paidFor}
                          existingPreset={loadedPreset}
                          modified={modified}
                          onSaved={() => setLoadedPreset(null)}
                          onSaveChangesReady={(save) => {
                            saveChangesRef.current = save
                          }}
                          onSaveAsReady={(saveAs) => {
                            saveAsRef.current = saveAs
                          }}
                          onUpdated={(preset) => setLoadedPreset(preset)}
                          hideTrigger
                          canManage={canManage}
                          canManageShared={canManageShared}
                          canManagePersonal={canManagePersonal}
                        />
                      ))}
                  </div>
                )}
                <div className="mb-4">
                  <PaidForSplitOptionCards
                    value={draft.splitMode}
                    onChange={handleSplitModeChange}
                    renderContent={renderItemParticipants}
                    readOnly={readOnly}
                    hiddenModes={hideAmountMode ? ['BY_AMOUNT'] : undefined}
                    showProportionalOption={
                      showRemainderAllocationToggle && !readOnly
                    }
                    proportionalSelected={isProportional}
                    onProportionalSelect={handleProportionalSelect}
                    proportionalContent={
                      <ProportionalRemainderPreview
                        group={group}
                        groupCurrency={groupCurrency}
                        preview={proportionalPreview}
                        errorKey={proportionalErrorKey}
                        tSchemaErrors={tSchemaErrors as (key: string) => string}
                        pendingText={t('participant.pending')}
                      />
                    }
                  />
                </div>
              </>
            )}
          </div>
        </ResponsiveDialogBody>

        <ResponsiveDialogFooter>
          {!readOnly && (
            <>
              <Button variant="outline" type="button" onClick={handleCancel}>
                {t('cancel')}
              </Button>
              <Button type="button" onClick={handleSave}>
                {t('save')}
              </Button>
            </>
          )}
        </ResponsiveDialogFooter>
      </ResponsiveDialogContent>
    </ResponsiveDialog>
  )
}

function ProportionalRemainderPreview({
  group,
  groupCurrency,
  preview,
  errorKey,
  tSchemaErrors,
  pendingText,
}: {
  group: GroupShape
  groupCurrency: Currency
  preview: Array<{ participant: string; shares: number }>
  errorKey: string | null
  tSchemaErrors: (key: string) => string
  pendingText: string
}) {
  const { t } = useTranslation(undefined, { keyPrefix: 'ExpenseForm' })
  const participantMap = new Map(group.participants.map((p) => [p.id, p]))
  if (errorKey) {
    return (
      <p role="alert" className="text-sm font-medium text-destructive">
        {tSchemaErrors(errorKey)}
      </p>
    )
  }
  const rows = preview.filter((row) => participantMap.has(row.participant))
  if (rows.length === 0) {
    return (
      <p role="alert" className="text-sm font-medium text-destructive">
        {tSchemaErrors('proportionalZeroBasis')}
      </p>
    )
  }
  return (
    <div className="w-full min-w-0 space-y-0">
      {rows.map((row) => {
        const participant = participantMap.get(row.participant)!
        return (
          <ParticipantShareRow
            key={row.participant}
            dataId={`${row.participant}/PROPORTIONAL/${groupCurrency.code}`}
            participant={participant}
            checked
            selectable={false}
            onCheckedChange={() => {}}
            pendingLabel={
              participant.removed ? (
                <ParticipantPendingLabel text={t('participant.removed')} />
              ) : participant.pending ? (
                <ParticipantPendingLabel text={pendingText} />
              ) : undefined
            }
            preview={
              <ParticipantRowAmountPreview
                amount={row.shares}
                currency={groupCurrency}
              />
            }
          />
        )
      })}
    </div>
  )
}
