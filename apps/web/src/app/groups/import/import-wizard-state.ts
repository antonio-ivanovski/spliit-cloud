import {
  isGroupColorId,
  isSingleEmoji,
  normalizeHexColor,
} from '@spliit/domain'
import { resolveCurrencyCode } from '@spliit/domain/currency'
import type {
  NormalizedSource,
  NormalizedSourceParticipant,
} from '@spliit/domain/import'

export type ImportStep =
  | 'source'
  | 'destination'
  | 'mapping'
  | 'currencyConversion'
  | 'documents'
  | 'confirm'
  | 'done'

const STEP_ORDER: ImportStep[] = [
  'source',
  'destination',
  'mapping',
  'currencyConversion',
  'documents',
  'confirm',
  'done',
]

/**
 * I18n keys describing the wizard's nav buttons for a given step.
 *
 * `customBackLabel` / `customContinueLabel` are plain i18n keys (no
 * interpolation). The wizard looks them up directly. The "continue" labels
 * point to the next step in `STEP_ORDER`; the "back" labels point to the
 * previous step. `destination` and `done` have no entry — the wizard renders no
 * Continue or Back button respectively.
 */
export type StepNavigation = {
  previousStepKey?: ImportStep
  nextStepKey?: ImportStep
  /**
   * I18n key for the back-button label. Defaults to
   * `Groups.Import.StepHeader.<previousStep>` ("Back to <prev>" template).
   */
  customBackLabel?: string
  /**
   * I18n key for the continue-button label. Defaults to
   * `Groups.Import.StepHeader.<nextStep>` ("Continue to <next>" template).
   * Steps that want a fixed label (e.g. confirm → "Execute import") set this.
   */
  customContinueLabel?: string
}

export function getStepNavigation(
  step: ImportStep,
  { includeDocuments = true }: { includeDocuments?: boolean } = {},
): StepNavigation {
  const stepOrder = STEP_ORDER.filter(
    (candidate) => includeDocuments || candidate !== 'documents',
  )
  const idx = stepOrder.indexOf(step)
  if (idx <= 0) return {}
  const previousStepKey = stepOrder[idx - 1]
  const nextStepKey = stepOrder[idx + 1]
  return {
    previousStepKey,
    nextStepKey,
  }
}

/**
 * I18n keys a wizard step can register as its Continue button label. Narrow
 * union so `t(customContinueLabel)` is strictly typed. Extend here when a new
 * step needs to override the default "Continue to <next>" label.
 */
export type CustomContinueLabelKey =
  | 'Groups.Import.Confirm.importingButton'
  | 'Groups.Import.Confirm.executeImport'

export type ConversionMode = 'perDate' | 'fixed'

export type ImportMode = 'NEW_GROUP' | 'EXISTING_GROUP'

/**
 * Appearance-aware group values carried through the wizard. Lanes mirror
 * `groupFormSchema` (which has no null emoji lane): emoji omitted/undefined =
 * undecided (the destination form extracts a title emoji live, else blank), ''
 * = explicitly none; color additionally allows null for explicitly none.
 * Threaded untouched (never `??`-coerced) from destination to the import APIs,
 * which store the name verbatim.
 */
export type ImportGroupFormValues = {
  name: string
  information: string
  currency: string
  currencyCode: string
  emoji?: string
  color?: string | null
  // Group-wide default entry currency, mirroring `groupFormSchema`:
  // omitted/'' = same as settlement. Threaded untouched to the import APIs.
  defaultEntryCurrencyCode?: string
  // Default balances-page mode; omitted = SIMPLIFIED default.
  defaultSettlementView?: 'SIMPLIFIED' | 'DIRECT'
}

export function supportsDocumentRecovery(source: NormalizedSource | null) {
  return source?.provider === 'SPLIIT' && source.sourceGroupId !== 'csv-import'
}

export type ImportSourceKind = 'LEGACY' | 'CLOUD'

export function isDocumentImportFailure(message: string) {
  return /staged (?:cloud )?import document|included document must be staged|missing cloud documents|skipped cloud documents|cloud document metadata/i.test(
    message,
  )
}

export function shouldDiscardStagedDocumentTokens(message: string) {
  return /invalid|expired|is unavailable|failed validation|could not be promoted/i.test(
    message,
  )
}

export type ParticipantMappingMode =
  | 'LINK_ACCOUNT'
  | 'INVITE_BY_EMAIL'
  | 'INVITE_BY_LINK'
  | 'UNLINKED_PARTICIPANT'
  | 'LINK_EXISTING_PARTICIPANT'
  | 'INVITE_CONTACT'

export type ParticipantMappingState = {
  key: string
  source: NormalizedSourceParticipant
  mode: ParticipantMappingMode
  linkedAccountId?: string
  inviteEmail?: string
  existingLedgerParticipantId?: string
  contactAccountId?: string
}

export const initialGroupFormValues = (
  source: NormalizedSource | null,
): ImportGroupFormValues => {
  const sourceCurrency = source?.currency ?? '€'
  const currencyCode =
    source?.currencyCode || resolveCurrencyCode(sourceCurrency) || ''

  return {
    name: source?.name ?? '',
    information: source?.information ?? '',
    currency: sourceCurrency,
    currencyCode,
    defaultSettlementView: 'SIMPLIFIED',
    emoji: undefined,
    color: undefined,
  }
}

/**
 * Prefill for the import settlement-view picker from a cloud export bundle.
 * Absent bundles restore as SIMPLIFIED, matching the server.
 */
export function prefillSettlementViewFromManifest(manifestGroup: {
  defaultSettlementView?: 'SIMPLIFIED' | 'DIRECT'
}): Pick<ImportGroupFormValues, 'defaultSettlementView'> {
  return {
    defaultSettlementView: manifestGroup.defaultSettlementView ?? 'SIMPLIFIED',
  }
}

/**
 * Prefill for the import appearance picker from a cloud export bundle. Mirrors
 * the server-side restore (`import-cloud.ts`): undecided export values stay
 * undecided, invalid ones stay blank, explicit-none stays none — so the picker
 * shows exactly what the server would otherwise restore silently, and any user
 * edit overrides it on submit.
 */
export function prefillAppearanceFromManifest(manifestGroup: {
  emoji?: string | null
  color?: string | null
}): Pick<ImportGroupFormValues, 'emoji' | 'color'> {
  const emoji =
    typeof manifestGroup.emoji === 'string' &&
    (manifestGroup.emoji === '' || isSingleEmoji(manifestGroup.emoji))
      ? manifestGroup.emoji
      : undefined
  const color = ((): ImportGroupFormValues['color'] => {
    const value = manifestGroup.color
    if (value === null) return null
    if (typeof value !== 'string') return undefined
    if (isGroupColorId(value)) return value
    return normalizeHexColor(value) ?? undefined
  })()
  return { emoji, color }
}

/**
 * Prefill for the import entry-currency picker from a cloud export bundle.
 * Mirrors the server-side restore (`import-cloud.ts`): absent/empty restores as
 * same-as-settlement (no prefill), and values matching the bundle's own
 * settlement currency or a custom (empty) settlement stay collapsed — the
 * server normalizes those to null anyway.
 */
export function prefillEntryCurrencyFromManifest(manifestGroup: {
  defaultEntryCurrencyCode?: string | null
  ledger?: { currencyCode?: string | null } | null
}): Pick<ImportGroupFormValues, 'defaultEntryCurrencyCode'> {
  const entry = manifestGroup.defaultEntryCurrencyCode
  const settlement = manifestGroup.ledger?.currencyCode ?? null
  if (!settlement || typeof entry !== 'string' || entry.length === 0) {
    return { defaultEntryCurrencyCode: undefined }
  }
  if (entry === settlement) return { defaultEntryCurrencyCode: undefined }
  return { defaultEntryCurrencyCode: entry }
}

/** Map the batched expenses into the shape the import mutation expects. */
export function buildImportExpenses<
  T extends {
    paidByList: Array<{ participant: string; shares: number }>
    paidBySplitMode: 'BY_AMOUNT'
  },
>(expenses: T[]): T[] {
  return expenses
}
