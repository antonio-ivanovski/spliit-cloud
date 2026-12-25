import { getRouteApi, useNavigate } from '@tanstack/react-router'
import { Loader2 } from 'lucide-react'
import {
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from 'react'
import { useTranslation } from 'react-i18next'

import { useMascotController } from '@/components/mascot/mascot-context'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Card, CardContent } from '@/components/ui/card'
import { useToast } from '@/components/ui/use-toast'
import { invalidateAccountGroupLists } from '@/lib/invalidate-account-groups'
import { usePwaUpdateBlocker } from '@/lib/pwa-update-blockers'
import { useCurrentAccount } from '@/lib/use-current-account'
import { useIdempotentCreate } from '@/lib/use-idempotent-create'
import { trpc } from '@/trpc/client'
import type {
  NormalizedSource,
  NormalizedSourceExpense,
  ParticipantMappingState,
} from '@spliit/domain/import'
import { runBuildBatch } from '@spliit/domain/import'
import { notificationCategoryValues } from '@spliit/domain/notifications'

import { AccountImportProgress } from './account-import-progress'
import { AccountImportSetup } from './account-import-setup'
import type {
  CloudAccountBundleInspection,
  CloudBundleInspection,
  CloudGroupBundleInspection,
} from './cloud-bundle'
import {
  cloudInspectionToSource,
  cloudIdentityKey,
  type CloudMappingHint,
  initialCloudMappings,
  toCloudApiMapping,
} from './cloud-import-flow'
import { ConfirmStep } from './confirm-step'
import {
  CurrencyConversionStep,
  type ConversionResult,
} from './currency-conversion-step'
import { DestinationStep } from './destination-step'
import { DocumentsStep } from './documents-step'
import { DoneStep } from './done-step'
import {
  importWizardReducer,
  initialWizardState,
} from './import-wizard-reducer'
import {
  buildImportExpenses,
  isDocumentImportFailure,
  prefillAppearanceFromManifest,
  prefillEntryCurrencyFromManifest,
  prefillSettlementViewFromManifest,
  shouldDiscardStagedDocumentTokens,
  type ImportGroupFormValues,
  type ImportStep,
} from './import-wizard-state'
import { LegacyExportWarning } from './legacy-export-warning'
import { MappingStep } from './mapping-step'
import { SourceStep } from './source-step'
import { usePreviewSource } from './use-import-source'
import { StepHeader } from './wizard-nav'

const importRoute = getRouteApi('/groups/import')

type AccountImportQueue = {
  bundle: CloudAccountBundleInspection
  selectedGroupIds: string[]
  currentIndex: number
  completed: Array<{ sourceId: string; groupId: string }>
  skipped: string[]
  finished: boolean
  mappingHints: Record<string, CloudMappingHint>
  includeGroupPreferences: boolean
}

/**
 * Multi-group source queue. Unlike the Cloud queue, sources are already parsed
 * `NormalizedSource`s (no bundle/inspection wrapper), so the queue holds them
 * directly. Mapping hints carry over by participant name between groups from
 * the same dump. Only tricount produces multi-group results today.
 */
type MultiSourceQueue = {
  sources: NormalizedSource[]
  selectedSourceIds: string[]
  currentIndex: number
  completed: Array<{ sourceId: string; groupId: string; name: string }>
  finished: boolean
  mappingHints: Record<string, ParticipantMappingHint>
}

type ParticipantMappingHint = Pick<
  ParticipantMappingState,
  'mode' | 'linkedAccountId' | 'inviteEmail' | 'contactAccountId'
>

// react-doctor-disable-next-line react-doctor/no-giant-component -- wizard orchestrator, delegates to step components
export function ImportGroupWizard() {
  const search = importRoute.useSearch()
  const navigate = useNavigate()
  const { data: account, isPending: isAccountPending } = useCurrentAccount()
  const { toast } = useToast()
  const mascot = useMascotController()
  const utils = trpc.useUtils()
  const prefillSourceUrl = search.prefill ?? null
  const { t } = useTranslation()
  const importAttempt = useIdempotentCreate()
  const {
    mutateAsync: updateAccountPreferences,
    isPending: isUpdatingAccountPreferences,
  } = trpc.account.updatePreferences.useMutation()
  const {
    mutateAsync: saveNotificationPreferences,
    isPending: isSavingNotificationPreferences,
  } = trpc.notifications.preferences.save.useMutation()
  const [pendingCloudInspection, setPendingCloudInspection] =
    useState<CloudGroupBundleInspection | null>(null)
  const [accountBundle, setAccountBundle] =
    useState<CloudAccountBundleInspection | null>(null)
  const [accountQueue, setAccountQueue] = useState<AccountImportQueue | null>(
    null,
  )
  const [accountSetupError, setAccountSetupError] = useState<string | null>(
    null,
  )
  const [accountPreferencesToApply, setAccountPreferencesToApply] =
    useState(true)
  const [groupPreferencesToApply, setGroupPreferencesToApply] = useState(true)
  const [accountSelectedGroupIds, setAccountSelectedGroupIds] = useState<
    string[]
  >([])
  const [accountImportError, setAccountImportError] = useState<string | null>(
    null,
  )
  const [multiSourceQueue, setMultiSourceQueue] =
    useState<MultiSourceQueue | null>(null)

  const [state, dispatch] = useReducer(
    importWizardReducer,
    prefillSourceUrl,
    (pp) => initialWizardState(pp),
  )

  const {
    data: sourcePreview,
    isLoading: isSourcePreviewLoading,
    error: sourcePreviewError,
    submit,
    reset: resetSourcePreview,
  } = usePreviewSource('spliit')

  const { data: destinationGroupData } = trpc.groups.get.useQuery(
    { groupId: state.targetGroupId! },
    { enabled: !!state.targetGroupId },
  )
  const destinationParticipants = destinationGroupData?.group?.participants

  const { data: friendsData } = trpc.account.friends.useQuery(
    { groupId: state.targetGroupId ?? undefined },
    { enabled: true },
  )
  const friends = friendsData?.friends ?? []

  const autoMatchKeyRef = useRef<string | null>(null)

  // Existing-group auto-match: applied once per (source group,
  // target group) pair. If destination data is still loading, the
  // effect re-runs and the key guard keeps it idempotent.
  useEffect(() => {
    if (state.mode !== 'EXISTING_GROUP' || !state.targetGroupId) return
    if (!destinationParticipants || destinationParticipants.length === 0) return
    const sourceGroupId = state.source?.sourceGroupId
    if (!sourceGroupId) return
    const key = `${sourceGroupId}::${state.targetGroupId}`
    if (autoMatchKeyRef.current === key) return
    dispatch({
      type: 'AUTO_MATCH',
      destinationParticipants,
    })
    autoMatchKeyRef.current = key
  }, [
    state.mode,
    state.targetGroupId,
    state.source?.sourceGroupId,
    destinationParticipants,
  ])

  const importMutation = trpc.groups.import.useMutation({
    onSuccess: async (data) => {
      mascot.react('success')
      await Promise.all([
        invalidateAccountGroupLists(utils),
        utils.invitations.listForAccount.invalidate(),
        utils.groups.get.invalidate({ groupId: data.groupId }),
        utils.groups.importLinks.listUnlinked.invalidate({
          groupId: data.groupId,
        }),
        utils.groups.balances.list.invalidate({ groupId: data.groupId }),
        utils.groups.getDetails.invalidate({ groupId: data.groupId }),
        utils.account.friends.invalidate(),
      ])
      dispatch({
        type: 'IMPORT_SUCCEEDED',
        groupId: data.groupId,
        invites: data.invites ?? [],
      })
    },
    onError: (err) => {
      mascot.react('failure')
      if (isDocumentImportFailure(err.message)) {
        dispatch({
          type: 'DOCUMENTS_FAILED',
          discardTokens: shouldDiscardStagedDocumentTokens(err.message),
        })
      }
    },
  })

  const cloudImportMutation = trpc.groups.importCloudBundle.useMutation({
    onSuccess: async (data) => {
      mascot.react('success')
      setAccountImportError(null)
      await Promise.all([
        invalidateAccountGroupLists(utils),
        utils.invitations.listForAccount.invalidate(),
        utils.groups.get.invalidate({ groupId: data.groupId }),
        utils.groups.importLinks.listUnlinked.invalidate({
          groupId: data.groupId,
        }),
        utils.groups.balances.list.invalidate({ groupId: data.groupId }),
        utils.groups.getDetails.invalidate({ groupId: data.groupId }),
        utils.account.friends.invalidate(),
      ])
      dispatch({
        type: 'IMPORT_SUCCEEDED',
        groupId: data.groupId,
        invites: data.invites ?? [],
      })
    },
    onError: (err) => {
      mascot.react('failure')
      if (isDocumentImportFailure(err.message)) {
        dispatch({
          type: 'DOCUMENTS_FAILED',
          discardTokens: shouldDiscardStagedDocumentTokens(err.message),
        })
      } else if (accountQueue) {
        setAccountImportError(err.message)
      }
    },
  })

  // Treat the mutation result as a render result: destructure into
  // primitives so callback deps stay stable. Depending on the full
  // mutation object would yield a fresh ref each render and re-fire
  // every effect that touches it.
  const {
    mutateAsync: importGroup,
    isPending: isImportPending,
    data: importResult,
    reset: resetImport,
  } = importMutation
  const {
    mutateAsync: importCloudBundle,
    isPending: isCloudImportPending,
    data: cloudImportResult,
    reset: resetCloudImport,
  } = cloudImportMutation
  const activeImportResult = cloudImportResult ?? importResult
  const activeImportPending = isCloudImportPending || isImportPending
  const activeImportGroupId = activeImportResult?.groupId ?? null
  const activeImportInvites = activeImportResult?.invites ?? []
  const activeImportedDocumentCount = activeImportResult?.importedDocuments ?? 0

  // A reload discards reducer + local wizard state. The pristine source step
  // (no source loaded, still on entry) is safe; everything before `done`
  // afterwards is not. Mutation pending is also covered by the global
  // backstop, but the staged pre-submit state must block on its own.
  usePwaUpdateBlocker(
    activeImportPending || isSourcePreviewLoading,
    'group-import-operation',
  )
  usePwaUpdateBlocker(
    state.step !== 'done' && (state.source !== null || state.step !== 'source'),
    'group-import-wizard',
  )

  // Prefill error message for the source step's inline error display.
  // Derived (not stored) because the wizard's `usePreviewSource`
  // instance and the source step's `usePreviewSource` instance don't
  // share their `submittedUrl` state — the wizard knows about the
  // prefill, the source step doesn't, so we hand the message down.
  const prefillErrorMessage = useMemo(() => {
    if (state.source) return null
    if (sourcePreview && sourcePreview.kind !== 'OK') {
      return sourcePreview.kind === 'NOT_FOUND'
        ? t('Groups.Import.Source.notFoundUrl')
        : sourcePreview.message
    }
    if (sourcePreviewError) return sourcePreviewError.message
    return null
  }, [sourcePreview, sourcePreviewError, state.source, t])

  // Source URL prefill: trigger the fetch when arriving with a URL.
  useEffect(() => {
    if (prefillSourceUrl && !state.source) {
      submit(prefillSourceUrl)
    }
  }, [prefillSourceUrl, state.source, submit])

  // Bridge server-state completion into the wizard reducer. Treats
  // both NOT_FOUND (a successful response with a non-OK kind) and
  // transport errors as SOURCE_FAILED. The reducer rejects duplicates
  // so a second tick after `state.source` is set is a no-op.
  // After a successful load we clear the shared preview state so a
  // subsequent manual paste re-fires the OK→SOURCE_LOADED transition
  // cleanly instead of re-dispatching from a stale cache. The
  // auto-match key is also reset so a different source re-evaluates
  // destination matching instead of being skipped as a repeat.
  useEffect(() => {
    if (state.source) return
    if (sourcePreview?.kind === 'OK') {
      autoMatchKeyRef.current = null
      dispatch({
        type: 'SOURCE_LOADED',
        source: sourcePreview.source,
        accountId: account?.id,
      })
      resetSourcePreview()
    } else if (sourcePreview || sourcePreviewError) {
      dispatch({ type: 'SOURCE_FAILED' })
    }
  }, [
    sourcePreview,
    sourcePreviewError,
    state.source,
    account?.id,
    resetSourcePreview,
  ])

  // Multi-source queue: apply remembered name-based mappings when advancing
  // to the next group. Runs once per queued source (guarded by ref key);
  // the user can still adjust in the mapping step.
  const multiSourceHintKeyRef = useRef<string | null>(null)
  useEffect(() => {
    if (!multiSourceQueue || !state.source || state.step !== 'destination')
      return
    if (multiSourceQueue.currentIndex === 0) return
    const key = state.source.sourceGroupId
    if (multiSourceHintKeyRef.current === key) return
    multiSourceHintKeyRef.current = key
    const hints = multiSourceQueue.mappingHints
    if (Object.keys(hints).length === 0) return
    dispatch({
      type: 'MAPPING_HINTS_APPLIED',
      participants: state.participants.map((participant) => {
        const hint = hints[participant.source.sourceName.trim().toLowerCase()]
        if (!hint) return participant
        return {
          ...participant,
          mode: hint.mode,
          linkedAccountId: hint.linkedAccountId,
          inviteEmail: hint.inviteEmail,
          contactAccountId: hint.contactAccountId,
        }
      }),
    })
  }, [multiSourceQueue, state.source, state.step, state.participants])

  const handleSourceError = useCallback(
    (message: string) => {
      toast({ description: message, variant: 'destructive' })
    },
    [toast],
  )

  const handleCloudLoaded = useCallback((inspection: CloudBundleInspection) => {
    setAccountSetupError(null)
    if (inspection.kind === 'ACCOUNT') {
      setPendingCloudInspection(null)
      setAccountQueue(null)
      setAccountBundle(inspection)
      setAccountSelectedGroupIds(
        inspection.groups.map(({ index }) => index.sourceId),
      )
      dispatch({ type: 'RESET' })
    } else {
      setAccountBundle(null)
      setAccountQueue(null)
      setPendingCloudInspection(inspection)
    }
  }, [])

  // Cloud participant identity matching must not run against the temporary
  // null account value returned while the authenticated session is loading.
  // Keep the inspected bundle pending until the signed-in identity is ready.
  useEffect(() => {
    if (state.source || !pendingCloudInspection || isAccountPending || !account)
      return
    const cloudSource = cloudInspectionToSource(
      pendingCloudInspection,
      account.id,
    )
    dispatch({
      type: 'SOURCE_LOADED',
      source: cloudSource,
      accountId: account.id,
      sourceKind: 'CLOUD',
      cloudInspection: pendingCloudInspection,
      participants: initialCloudMappings(
        cloudSource,
        pendingCloudInspection,
        account,
        accountQueue?.mappingHints,
      ),
      groupFormValues: {
        name: cloudSource.name,
        information: pendingCloudInspection.manifest.group.information ?? '',
        currency: pendingCloudInspection.manifest.group.ledger.currency,
        currencyCode:
          pendingCloudInspection.manifest.group.ledger.currencyCode ?? '',
        // Prefill the appearance picker from the export so the user sees
        // (and can override) what the server would otherwise restore
        // silently. Validation mirrors the server restore: undecided export
        // values stay undecided, invalid ones stay blank.
        ...prefillAppearanceFromManifest(pendingCloudInspection.manifest.group),
        // Same for the entry-currency picker: prefill only when the export
        // carries a foreign entry worth restoring.
        ...prefillEntryCurrencyFromManifest(
          pendingCloudInspection.manifest.group,
        ),
        // Restore the export's default balances view (absent = SIMPLIFIED).
        ...prefillSettlementViewFromManifest(
          pendingCloudInspection.manifest.group,
        ),
      },
      archived: pendingCloudInspection.manifest.group.archived,
    })
    // Consume the pending inspection after it has been loaded. Keeping it
    // pending would cause this effect to immediately reload the bundle after
    // returning to the source step, bypassing the retained-bundle resume UI.
    queueMicrotask(() => setPendingCloudInspection(null))
  }, [
    account,
    accountQueue?.mappingHints,
    isAccountPending,
    pendingCloudInspection,
    state.source,
  ])

  // File uploads are parsed client-side and hand the parsed source
  // directly up via this callback. URL pastes / prefill go through the
  // shared `usePreviewSource` instance and the wizard's effect above.
  const handleFileLoaded = useCallback(
    (source: NormalizedSource) => {
      setPendingCloudInspection(null)
      autoMatchKeyRef.current = null
      dispatch({
        type: 'SOURCE_LOADED',
        source,
        accountId: account?.id,
      })
    },
    [account?.id],
  )

  // Multi-group dumps: start the queue at the first selected
  // group. Subsequent groups advance via the done-step continue handler.
  const handleMultiLoaded = useCallback(
    (sources: NormalizedSource[]) => {
      if (sources.length === 0) return
      setPendingCloudInspection(null)
      autoMatchKeyRef.current = null
      const first = sources[0]!
      if (sources.length === 1) {
        dispatch({
          type: 'SOURCE_LOADED',
          source: first,
          accountId: account?.id,
        })
        return
      }
      setMultiSourceQueue({
        sources,
        selectedSourceIds: sources.map((s) => s.sourceGroupId),
        currentIndex: 0,
        completed: [],
        finished: false,
        mappingHints: {},
      })
      dispatch({ type: 'SOURCE_LOADED', source: first, accountId: account?.id })
    },
    [account?.id],
  )

  const rememberMultiSourceMappings = useCallback(() => {
    if (!multiSourceQueue || !state.source) return
    setMultiSourceQueue((current) => {
      if (!current) return current
      const mappingHints = { ...current.mappingHints }
      for (const participant of state.participants) {
        const key = participant.source.sourceName.trim().toLowerCase()
        mappingHints[key] = {
          mode: participant.mode,
          linkedAccountId: participant.linkedAccountId,
          inviteEmail: participant.inviteEmail,
          contactAccountId: participant.contactAccountId,
        }
      }
      return { ...current, mappingHints }
    })
  }, [multiSourceQueue, state.source, state.participants])

  const advanceMultiSourceQueue = useCallback(() => {
    if (!multiSourceQueue || !state.source) return
    rememberMultiSourceMappings()
    const sourceId = state.source.sourceGroupId
    const nextIndex = multiSourceQueue.currentIndex + 1
    const completed = activeImportGroupId
      ? [
          ...multiSourceQueue.completed.filter(
            (item) => item.sourceId !== sourceId,
          ),
          {
            sourceId,
            groupId: activeImportGroupId,
            name: state.source.name,
          },
        ]
      : multiSourceQueue.completed
    if (nextIndex >= multiSourceQueue.selectedSourceIds.length) {
      setMultiSourceQueue({ ...multiSourceQueue, completed, finished: true })
      return
    }
    const next = multiSourceQueue.sources.find(
      (s) => s.sourceGroupId === multiSourceQueue.selectedSourceIds[nextIndex],
    )
    if (!next) {
      setMultiSourceQueue({ ...multiSourceQueue, completed, finished: true })
      return
    }
    autoMatchKeyRef.current = null
    resetImport()
    setMultiSourceQueue({
      ...multiSourceQueue,
      completed,
      currentIndex: nextIndex,
    })
    dispatch({ type: 'RESET' })
    dispatch({ type: 'SOURCE_LOADED', source: next, accountId: account?.id })
  }, [
    multiSourceQueue,
    state.source,
    activeImportGroupId,
    rememberMultiSourceMappings,
    resetImport,
    account?.id,
  ])

  const handleDestinationChosen = useCallback(
    (choice: {
      mode: 'NEW_GROUP' | 'EXISTING_GROUP'
      targetGroupId: string | null
      groupFormValues: ImportGroupFormValues
    }) => {
      dispatch({
        type: 'DESTINATION_CHOSEN',
        mode: choice.mode,
        targetGroupId: choice.targetGroupId,
        groupFormValues: choice.groupFormValues,
      })
    },
    [],
  )

  const handleMappingChange = useCallback(
    (participants: ParticipantMappingState[]) => {
      dispatch({ type: 'MAPPING_CHANGED', participants })
    },
    [],
  )

  const handleMappingContinue = useCallback(
    (resolved: {
      sourceIdToDestId: Record<string, string>
      destIds: Record<string, string>
      resolvedExpenses: NormalizedSourceExpense[]
    }) => {
      dispatch({ type: 'MAPPING_CONFIRMED', ...resolved })
    },
    [],
  )

  const handleCurrencyConversionContinue = useCallback(
    (result: ConversionResult) => {
      dispatch({ type: 'CONVERSION_CONFIRMED', ...result })
    },
    [],
  )

  const handleDocumentsContinue = useCallback(
    (result: {
      stagedTokens: string[]
      recoveredCount: number
      skippedCount: number
      skippedEntirely: boolean
      cloudDocuments?: Array<{
        sourceDocumentId: string
        stagedToken: string
      }>
      cloudSkippedDocumentIds?: string[]
      cloudIssuesAcknowledged?: boolean
    }) => {
      dispatch({ type: 'DOCUMENTS_CONFIRMED', ...result })
    },
    [],
  )

  const startAccountImport = useCallback(async () => {
    if (!accountBundle || !account?.id) return
    setAccountSetupError(null)
    try {
      if (
        accountPreferencesToApply &&
        accountBundle.manifest.contents.accountPreferences
      ) {
        const preferences = accountBundle.manifest.account.preferences
        if (preferences) {
          await updateAccountPreferences({
            defaultCurrencyCode: preferences.defaultCurrencyCode,
            timeZone: preferences.timeZone,
            locale: preferences.locale,
            theme: preferences.theme,
            mascot: preferences.mascot ?? 'bill',
            notificationsEnabled: preferences.notificationsEnabled ?? true,
            aiFeaturesEnabled: preferences.aiFeaturesEnabled ?? true,
            aiCategoryExtractEnabled:
              preferences.aiCategoryExtractEnabled ?? true,
            aiReceiptScanEnabled: preferences.aiReceiptScanEnabled ?? true,
            aiVoiceExpenseEnabled: preferences.aiVoiceExpenseEnabled ?? true,
            groupTabOrder: preferences.groupTabOrder ?? null,
            hiddenGroupTabs: preferences.hiddenGroupTabs ?? null,
          })
        }
        const exported = accountBundle.manifest.account.notificationPreferences
        if (exported) {
          const byCategory = new Map(
            exported.map((preference) => [
              preference.category,
              preference.channels,
            ]),
          )
          await saveNotificationPreferences({
            preferences: notificationCategoryValues.map((category) => ({
              category,
              channels: byCategory.get(category) ?? null,
            })),
          })
        }
        await Promise.all([
          utils.account.getPreferences.invalidate(),
          utils.notifications.preferences.get.invalidate({
            accountId: account.id,
          }),
        ])
      }

      const selectedIds = new Set(accountSelectedGroupIds)
      const selectedGroups = accountBundle.groups.filter(({ index }) =>
        selectedIds.has(index.sourceId),
      )
      const queue: AccountImportQueue = {
        bundle: accountBundle,
        selectedGroupIds: selectedGroups.map(({ index }) => index.sourceId),
        currentIndex: 0,
        completed: [],
        skipped: [],
        finished: selectedGroups.length === 0,
        mappingHints: {},
        includeGroupPreferences:
          groupPreferencesToApply &&
          accountBundle.manifest.contents.groupPreferences,
      }
      setAccountQueue(queue)
      setAccountBundle(null)
      dispatch({ type: 'RESET' })
      const first = selectedGroups[0]
      if (first) setPendingCloudInspection(first.inspection)
    } catch (error) {
      setAccountSetupError(
        error instanceof Error
          ? error.message
          : t('Groups.Import.Confirm.importErrorFallback'),
      )
    }
  }, [
    account,
    accountBundle,
    accountPreferencesToApply,
    accountSelectedGroupIds,
    groupPreferencesToApply,
    saveNotificationPreferences,
    t,
    updateAccountPreferences,
    utils,
  ])

  const destinationCurrencyCode =
    state.mode === 'EXISTING_GROUP'
      ? (destinationGroupData?.group?.currencyCode ?? '')
      : state.groupFormValues.currencyCode
  const sourceCurrencyCode = state.source?.currencyCode ?? ''

  async function handleSubmit() {
    if (!state.source) return
    if (!state.mode) return
    if (!account?.id) return
    setAccountImportError(null)
    try {
      if (state.sourceKind === 'CLOUD' && state.cloudInspection) {
        await importAttempt.run((requestId) =>
          importCloudBundle({
            requestId,
            manifest: state.cloudInspection!.manifest,
            groupFormValues: state.groupFormValues,
            archived: state.archived,
            participants: state.participants.map(toCloudApiMapping),
            skippedDocumentIds: state.cloudSkippedDocumentIds,
            acknowledgedIssues: state.cloudDocumentIssuesAcknowledged,
            stagedDocuments: {
              sessionId: state.documentSessionId,
              documents: state.cloudStagedDocuments,
            },
            groupPreference:
              accountQueue?.includeGroupPreferences && state.cloudInspection
                ? (accountQueue.bundle.manifest.groupPreferences?.find(
                    (preference) =>
                      preference.groupSourceId ===
                      state.cloudInspection?.manifest.group.sourceId,
                  ) ?? undefined)
                : undefined,
          }),
        )
        return
      }
      const sourceMeta = {
        provider: state.source.provider,
        sourceGroupId: state.source.sourceGroupId,
        sourceUrl: state.prefillSourceUrl ?? undefined,
      }
      const built = runBuildBatch(
        state,
        destinationCurrencyCode,
        state.rates ?? undefined,
      )
      if (!('batch' in built)) {
        throw new Error(
          built.ok ? 'Invalid import' : (built.error ?? 'Invalid import'),
        )
      }
      const { batch } = built
      const expenses = buildImportExpenses(batch.expenses)
      const sourceExpenseIndex = new Map(
        state.source.expenses.flatMap((expense, index) =>
          expense.sourceId ? [[expense.sourceId, index] as const] : [],
        ),
      )
      const historicalActivities = state.source.activities?.map((activity) => ({
        time: new Date(activity.time),
        activityType: activity.activityType,
        actorParticipantId: activity.participantSourceId
          ? (state.sourceIdToDestId[activity.participantSourceId] ?? null)
          : null,
        expenseIndex: activity.expenseSourceId
          ? (sourceExpenseIndex.get(activity.expenseSourceId) ?? null)
          : null,
        data: activity.data,
      }))
      await importAttempt.run((requestId) =>
        importGroup({
          ...batch,
          groupFormValues:
            'groupFormValues' in batch ? batch.groupFormValues : undefined,
          expenses,
          sourceMeta,
          historicalActivities,
          documentImport:
            state.stagedDocumentTokens.length > 0
              ? {
                  sessionId: state.documentSessionId,
                  stagedTokens: state.stagedDocumentTokens,
                }
              : undefined,
          requestId,
        }),
      )
    } catch (err) {
      const description =
        err instanceof Error
          ? err.message
          : t('Groups.Import.Confirm.importErrorFallback')
      // Cloud document failures already route the wizard back to Documents
      // from the mutation onError handler. Avoid showing a duplicate toast
      // for that expected, actionable flow.
      if (!isDocumentImportFailure(description)) {
        if (accountQueue || multiSourceQueue) setAccountImportError(description)
        toast({
          title: t('Groups.Import.Confirm.importErrorTitle'),
          description,
          variant: 'destructive',
        })
      }
    }
  }

  const rememberCurrentMappings = useCallback(() => {
    if (!accountQueue || !state.cloudInspection) return
    setAccountQueue((current) => {
      if (!current) return current
      const mappingHints = { ...current.mappingHints }
      for (const participant of state.participants) {
        const key = cloudIdentityKey(
          state.cloudInspection!,
          participant.source.sourceId,
        )
        if (!key) continue
        mappingHints[key] = {
          mode: participant.mode,
          linkedAccountId: participant.linkedAccountId,
          inviteEmail: participant.inviteEmail,
          contactAccountId: participant.contactAccountId,
        }
      }
      return { ...current, mappingHints }
    })
  }, [accountQueue, state.cloudInspection, state.participants])

  const skipCurrentAccountGroup = useCallback(() => {
    if (!accountQueue || !state.cloudInspection) return
    const sourceId = state.cloudInspection.manifest.group.sourceId
    const nextIndex = accountQueue.currentIndex + 1
    setAccountQueue((current) =>
      current
        ? {
            ...current,
            skipped: [...new Set([...current.skipped, sourceId])],
            currentIndex: nextIndex,
            finished: nextIndex >= current.selectedGroupIds.length,
          }
        : current,
    )
    setAccountImportError(null)
    resetCloudImport()
    dispatch({ type: 'RESET' })
    if (nextIndex < accountQueue.selectedGroupIds.length) {
      const next = accountQueue.bundle.groups.find(
        ({ index }) =>
          index.sourceId === accountQueue.selectedGroupIds[nextIndex],
      )
      if (next) setPendingCloudInspection(next.inspection)
    }
  }, [accountQueue, resetCloudImport, state.cloudInspection])

  const handleDoneNavigate = useCallback(() => {
    if (multiSourceQueue) {
      if (multiSourceQueue.finished) {
        setMultiSourceQueue(null)
        void navigate({ to: '/' })
        return
      }
      advanceMultiSourceQueue()
      return
    }
    if (accountQueue?.finished) {
      void navigate({ to: '/' })
      return
    }
    if (accountQueue && state.cloudInspection) {
      rememberCurrentMappings()
      const sourceId = state.cloudInspection.manifest.group.sourceId
      const nextIndex = accountQueue.currentIndex + 1
      setAccountQueue((current) => {
        if (!current) return current
        const completed = activeImportGroupId
          ? [
              ...current.completed.filter((item) => item.sourceId !== sourceId),
              { sourceId, groupId: activeImportGroupId },
            ]
          : current.completed
        return {
          ...current,
          completed,
          currentIndex: nextIndex,
          finished: nextIndex >= current.selectedGroupIds.length,
        }
      })
      if (nextIndex < accountQueue.selectedGroupIds.length) {
        const next = accountQueue.bundle.groups.find(
          ({ index }) =>
            index.sourceId === accountQueue.selectedGroupIds[nextIndex],
        )
        if (next) {
          resetCloudImport()
          dispatch({ type: 'RESET' })
          setPendingCloudInspection(next.inspection)
        }
      } else {
        resetCloudImport()
        void navigate({ to: '/' })
      }
      return
    }
    if (activeImportGroupId) {
      void navigate({
        to: '/groups/$groupId',
        params: { groupId: activeImportGroupId },
      })
    } else {
      void navigate({ to: '/' })
    }
  }, [
    multiSourceQueue,
    advanceMultiSourceQueue,
    accountQueue,
    activeImportGroupId,
    navigate,
    rememberCurrentMappings,
    resetCloudImport,
    state.cloudInspection,
  ])

  const handleBack = useCallback(() => {
    if (state.step === 'destination' && state.sourceKind === 'CLOUD') {
      dispatch({ type: 'RETURN_TO_SOURCE' })
      return
    }
    dispatch({ type: 'BACK' })
  }, [state.sourceKind, state.step])

  const setupBundle =
    accountBundle ??
    (accountQueue && state.step === 'source' && !pendingCloudInspection
      ? accountQueue.bundle
      : null)
  const setupSelectedGroupIds = new Set(
    accountQueue?.selectedGroupIds ?? accountSelectedGroupIds,
  )
  const setupDisabledGroupIds = new Set([
    ...(accountQueue?.completed.map((item) => item.sourceId) ?? []),
    ...(accountQueue?.skipped ?? []),
  ])
  const accountGroupIndex = accountQueue
    ? accountQueue.finished
      ? Math.max(accountQueue.currentIndex - 1, 0)
      : accountQueue.currentIndex
    : 0
  const currentAccountGroup = accountQueue
    ? accountQueue.bundle.groups.find(
        ({ index }) =>
          index.sourceId === accountQueue.selectedGroupIds[accountGroupIndex],
      )
    : undefined
  const currentMultiSourceGroup = multiSourceQueue
    ? (multiSourceQueue.sources.find(
        (s) =>
          s.sourceGroupId ===
          multiSourceQueue.selectedSourceIds[
            multiSourceQueue.finished
              ? multiSourceQueue.selectedSourceIds.length - 1
              : multiSourceQueue.currentIndex
          ],
      ) ?? null)
    : null
  const multiSourceProgress =
    multiSourceQueue && currentMultiSourceGroup ? (
      <AccountImportProgress
        phase="active"
        current={
          multiSourceQueue.finished
            ? multiSourceQueue.selectedSourceIds.length
            : multiSourceQueue.currentIndex + 1
        }
        total={multiSourceQueue.selectedSourceIds.length}
        groupName={currentMultiSourceGroup.name}
      />
    ) : undefined
  const multiSourceBatchSummary =
    multiSourceQueue && (multiSourceQueue.finished || state.step === 'done')
      ? {
          completed: multiSourceQueue.completed.map((item) => ({
            sourceId: item.sourceId,
            name: item.name,
          })),
          skipped: [],
        }
      : undefined
  const accountProgress =
    accountQueue && currentAccountGroup ? (
      <AccountImportProgress
        phase="active"
        current={
          accountQueue.finished
            ? accountQueue.selectedGroupIds.length
            : accountGroupIndex + 1
        }
        total={accountQueue.selectedGroupIds.length}
        groupName={currentAccountGroup.index.displayName}
      />
    ) : accountBundle ? (
      <AccountImportProgress
        phase="setup"
        selected={accountSelectedGroupIds.length}
        total={accountBundle.groups.length}
      />
    ) : undefined
  const finalAccountGroup =
    accountQueue && state.cloudInspection
      ? accountQueue.currentIndex >= accountQueue.selectedGroupIds.length - 1
        ? state.cloudInspection.manifest.group.sourceId
        : null
      : null
  const accountBatchSummary =
    accountQueue && (accountQueue.finished || finalAccountGroup)
      ? (() => {
          const completed = accountQueue.completed.filter(
            (item) => item.sourceId !== finalAccountGroup,
          )
          if (finalAccountGroup && activeImportGroupId) {
            completed.push({
              sourceId: finalAccountGroup,
              groupId: activeImportGroupId,
            })
          }
          return {
            completed: completed.map((item) => ({
              sourceId: item.sourceId,
              name:
                accountQueue.bundle.groups.find(
                  ({ index }) => index.sourceId === item.sourceId,
                )?.index.displayName ?? item.sourceId,
            })),
            skipped: accountQueue.skipped.map((sourceId) => ({
              sourceId,
              name:
                accountQueue.bundle.groups.find(
                  ({ index }) => index.sourceId === sourceId,
                )?.index.displayName ?? sourceId,
            })),
          }
        })()
      : undefined
  const handleSetupGroupToggle = useCallback(
    (groupId: string, checked: boolean) => {
      if (accountQueue) {
        setAccountQueue((current) => {
          if (!current) return current
          if (
            current.completed.some((item) => item.sourceId === groupId) ||
            current.skipped.includes(groupId)
          ) {
            return current
          }
          const selectedGroupIds = checked
            ? [...new Set([...current.selectedGroupIds, groupId])]
            : current.selectedGroupIds.filter((id) => id !== groupId)
          return { ...current, selectedGroupIds }
        })
      } else {
        setAccountSelectedGroupIds((current) =>
          checked
            ? [...new Set([...current, groupId])]
            : current.filter((id) => id !== groupId),
        )
      }
    },
    [accountQueue],
  )
  const handleGroupPreferencesToggle = useCallback((checked: boolean) => {
    setGroupPreferencesToApply(checked)
    setAccountQueue((current) =>
      current ? { ...current, includeGroupPreferences: checked } : current,
    )
  }, [])
  const continueAccountQueue = useCallback(() => {
    if (!accountQueue) return
    const nextId = accountQueue.selectedGroupIds[accountQueue.currentIndex]
    const next = nextId
      ? accountQueue.bundle.groups.find(
          ({ index }) => index.sourceId === nextId,
        )
      : undefined
    if (!next) {
      setAccountQueue((current) =>
        current ? { ...current, finished: true } : current,
      )
      return
    }
    dispatch({ type: 'RESET' })
    setPendingCloudInspection(next.inspection)
  }, [accountQueue])
  const chooseAnotherAccountBundle = useCallback(() => {
    setAccountBundle(null)
    setAccountQueue(null)
    setPendingCloudInspection(null)
    setAccountSetupError(null)
    setAccountImportError(null)
    resetCloudImport()
    dispatch({ type: 'RESET' })
  }, [resetCloudImport])

  return (
    <div className="flex flex-col gap-6">
      <StepHeader
        step={state.step}
        accountProgress={accountProgress ?? multiSourceProgress}
      />

      {state.step === 'source' && setupBundle ? (
        <AccountImportSetup
          bundle={setupBundle}
          selectedGroupIds={setupSelectedGroupIds}
          disabledGroupIds={setupDisabledGroupIds}
          includeAccountPreferences={accountPreferencesToApply}
          allowAccountPreferencesToggle={!accountQueue}
          includeGroupPreferences={groupPreferencesToApply}
          isApplying={
            isAccountPending ||
            isUpdatingAccountPreferences ||
            isSavingNotificationPreferences
          }
          error={accountSetupError}
          onToggleGroup={handleSetupGroupToggle}
          onToggleAccountPreferences={setAccountPreferencesToApply}
          onToggleGroupPreferences={handleGroupPreferencesToggle}
          finished={accountQueue?.finished ?? false}
          completedGroupIds={accountQueue?.completed.map(
            (item) => item.sourceId,
          )}
          skippedGroupIds={accountQueue?.skipped}
          onContinue={
            accountQueue?.finished
              ? () => void navigate({ to: '/' })
              : accountBundle
                ? startAccountImport
                : continueAccountQueue
          }
          onChooseAnother={chooseAnotherAccountBundle}
        />
      ) : (
        state.step === 'source' &&
        (pendingCloudInspection && (isAccountPending || accountQueue) ? (
          <Card>
            <CardContent
              spacing="standalone"
              className="flex flex-col items-center gap-3 p-6 text-center text-sm text-muted-foreground sm:p-8"
            >
              <Loader2 className="h-5 w-5 animate-spin" />
              <p>{t('Groups.Import.fetchingGroup')}</p>
            </CardContent>
          </Card>
        ) : (
          <SourceStep
            onLoaded={handleFileLoaded}
            onCloudLoaded={handleCloudLoaded}
            onMultiLoaded={handleMultiLoaded}
            sourcePreview={sourcePreview}
            isSourcePreviewLoading={isSourcePreviewLoading}
            sourcePreviewError={sourcePreviewError}
            submitPreview={submit}
            resetPreview={resetSourcePreview}
            onError={handleSourceError}
            initialError={prefillErrorMessage}
            retainedCloudBundle={
              state.sourceKind === 'CLOUD' && state.cloudInspection
                ? {
                    onResume: () =>
                      setPendingCloudInspection(state.cloudInspection),
                  }
                : undefined
            }
          />
        ))
      )}

      {state.step === 'destination' && !state.source && prefillSourceUrl && (
        <Card>
          <CardContent
            spacing="standalone"
            className="flex flex-col items-center gap-3 p-6 text-center text-sm text-muted-foreground sm:p-8"
          >
            <Loader2 className="h-5 w-5 animate-spin" />
            <p>{t('Groups.Import.fetchingGroup')}</p>
          </CardContent>
        </Card>
      )}

      {state.step === 'destination' && state.source && (
        <>
          {state.sourceKind === 'LEGACY' && (
            <LegacyExportWarning source={state.source} />
          )}
          {state.sourceKind === 'CLOUD' &&
            state.cloudInspection?.manifest.complete === false && (
              <Alert>
                <AlertTitle>
                  {t('Groups.Import.Cloud.incompleteTitle')}
                </AlertTitle>
                <AlertDescription>
                  {t('Groups.Import.Cloud.incompleteDescription', {
                    count: state.cloudInspection.manifest.warnings.length,
                  })}
                </AlertDescription>
              </Alert>
            )}
          {state.sourceKind === 'CLOUD' &&
            state.cloudInspection?.manifest.group.groupType === 'FRIEND' && (
              <Alert>
                <AlertDescription>
                  {t('Groups.Import.Cloud.friendSourceWarning')}
                </AlertDescription>
              </Alert>
            )}
          <DestinationStep
            source={state.source}
            initialGroupFormValues={state.groupFormValues}
            mode={state.mode}
            allowExisting={state.sourceKind !== 'CLOUD'}
            currencyLocked={state.sourceKind === 'CLOUD'}
            initialArchived={state.archived}
            hideNameField={
              state.sourceKind === 'CLOUD' &&
              state.cloudInspection?.manifest.group.groupType === 'FRIEND'
            }
            // Friend-ledger restores carry no appearance; the picker stays
            // hidden exactly like the friend settings form.
            hideAppearance={
              state.sourceKind === 'CLOUD' &&
              state.cloudInspection?.manifest.group.groupType === 'FRIEND'
            }
            onArchivedChange={
              state.sourceKind === 'CLOUD' &&
              state.cloudInspection?.manifest.group.groupType !== 'FRIEND'
                ? (archived) => dispatch({ type: 'ARCHIVE_CHANGED', archived })
                : undefined
            }
            onBack={handleBack}
            onContinue={handleDestinationChosen}
          />
        </>
      )}

      {state.step === 'mapping' && state.source && (
        <MappingStep
          source={state.source}
          participants={state.participants}
          account={account}
          destinationParticipants={
            state.mode === 'EXISTING_GROUP'
              ? destinationParticipants
              : undefined
          }
          friends={friends}
          friendLedger={
            state.sourceKind === 'CLOUD' &&
            state.cloudInspection?.manifest.group.groupType === 'FRIEND'
          }
          onBack={handleBack}
          onChange={handleMappingChange}
          onContinue={handleMappingContinue}
        />
      )}

      {state.step === 'currencyConversion' && state.source && (
        <CurrencyConversionStep
          source={state.source}
          resolvedExpenses={state.resolvedExpenses}
          sourceCurrencyCode={sourceCurrencyCode}
          destinationCurrencyCode={destinationCurrencyCode}
          conversionModes={state.conversionModes}
          fixedRateDates={state.fixedRateDates}
          fixedRateOverrides={state.fixedRateOverrides}
          initialRates={state.rates ?? {}}
          currencyLocked={state.sourceKind === 'CLOUD'}
          onBack={handleBack}
          onContinue={handleCurrencyConversionContinue}
        />
      )}

      {state.step === 'documents' && state.source && (
        <DocumentsStep
          source={state.source}
          sessionId={state.documentSessionId}
          initialTokens={state.stagedDocumentTokens}
          initialRecoveredCount={state.recoveredDocumentCount}
          initialSkippedCount={state.skippedDocumentCount}
          initialSkippedEntirely={state.documentRecoverySkipped}
          initialCompleted={state.documentFlowVisited}
          cloud={
            state.sourceKind === 'CLOUD' && state.cloudInspection
              ? {
                  inspection: state.cloudInspection,
                  initialDocuments: state.cloudStagedDocuments,
                  initialIssues: state.cloudInspection.documentIssues,
                  initialSkippedDocumentIds: state.cloudSkippedDocumentIds,
                  onContinue: (result) =>
                    handleDocumentsContinue({
                      stagedTokens: result.stagedDocuments.map(
                        (document) => document.stagedToken,
                      ),
                      recoveredCount: result.stagedDocuments.length,
                      skippedCount: result.skippedDocumentIds.length,
                      skippedEntirely: false,
                      cloudDocuments: result.stagedDocuments,
                      cloudSkippedDocumentIds: result.skippedDocumentIds,
                      cloudIssuesAcknowledged: result.acknowledgedIssues,
                    }),
                }
              : undefined
          }
          onBack={handleBack}
          onContinue={handleDocumentsContinue}
        />
      )}

      {state.step === 'confirm' && state.source && state.mode && (
        <ConfirmStep
          source={state.source}
          mode={state.mode}
          targetGroupId={state.targetGroupId}
          groupFormValues={state.groupFormValues}
          participants={state.participants}
          rates={state.rates}
          resolvedExpenses={state.resolvedExpenses}
          invites={activeImportInvites}
          isSubmitting={activeImportPending}
          conversionModes={state.conversionModes}
          fallbackKeys={state.fallbackKeys}
          recoveredDocumentCount={state.recoveredDocumentCount}
          skippedDocumentCount={state.skippedDocumentCount}
          documentRecoverySkipped={state.documentRecoverySkipped}
          showDocumentSummary={state.documentFlowVisited}
          onBack={handleBack}
          onSubmit={handleSubmit}
          importError={
            accountQueue || multiSourceQueue ? accountImportError : null
          }
          onSkip={accountQueue ? skipCurrentAccountGroup : undefined}
          cloudSummary={
            state.sourceKind === 'CLOUD'
              ? {
                  archived: state.archived,
                  expenseCount:
                    state.cloudInspection?.manifest.expenses.length ?? 0,
                  activeRecurrenceCount:
                    state.cloudInspection?.manifest.recurrenceSeries.filter(
                      (series) => series.status === 'ACTIVE',
                    ).length ?? 0,
                }
              : undefined
          }
        />
      )}

      {state.step === 'done' && (
        <DoneStep
          groupId={activeImportGroupId}
          invites={activeImportInvites}
          importedDocumentCount={activeImportedDocumentCount}
          onContinue={handleDoneNavigate}
          continueLabel={
            multiSourceQueue
              ? multiSourceQueue.finished
                ? t('Groups.backToHome')
                : t('Groups.Import.Cloud.continueToNextGroup')
              : accountQueue
                ? accountQueue.finished || finalAccountGroup
                  ? t('Groups.backToHome')
                  : t('Groups.Import.Cloud.continueToNextGroup')
                : undefined
          }
          batchSummary={accountBatchSummary ?? multiSourceBatchSummary}
        />
      )}
    </div>
  )
}

export type { ImportStep }
