import { AlertCircle, Check, FileUp, Loader2, Upload } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { duplicateReason } from '@/app/groups/[groupId]/expenses/csv-import-review-list'
import { formatMinorAmount } from '@/app/groups/[groupId]/expenses/csv-import-review-model'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  ResponsiveDialog,
  ResponsiveDialogBody,
  ResponsiveDialogContent,
  ResponsiveDialogDescription,
  ResponsiveDialogFooter,
  ResponsiveDialogHeader,
  ResponsiveDialogTitle,
} from '@/components/ui/responsive-dialog'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { useToast } from '@/components/ui/use-toast'
import { invalidateAccountGroupLists } from '@/lib/invalidate-account-groups'
import { useCurrentAccount } from '@/lib/use-current-account'
import { useIdempotentCreate } from '@/lib/use-idempotent-create'
import { useOnlineStatus } from '@/lib/use-online-status'
import { trpc } from '@/trpc/client'
import { getCategoryById } from '@spliit/domain'

import {
  buildSharedExpenseImportRows,
  defaultSelectedSharedExpenseImportRowIds,
  friendTargetLabel,
  getSharedExpenseImportRowIssues,
  mappingChoiceForValue,
  mappingValueForChoice,
  missingMappedSourceParticipantIds,
  parseSharedExpenseImportText,
  requiredSourceParticipantIds,
  selectedRowsPayload,
  sharedExpenseImportDuplicateSignature,
  suggestSharedExpenseImportMappings,
  toParticipantMappingPayload,
  UNMAPPED_PARTICIPANT_VALUE,
  type ParsedSharedExpenseImport,
  type SharedExpenseImportDuplicateMatch,
  type SharedExpenseImportFriend,
  type SharedExpenseImportMappingChoices,
  type SharedExpenseImportRowIssue,
  type SharedExpenseImportRowPayload,
} from './shared-expense-import-model'

const EMPTY_FRIENDS: SharedExpenseImportFriend[] = []

type Props = {
  open: boolean
  onOpenChange: (open: boolean) => void
  onImported?: (result: { importedCount: number }) => void
}

function duplicateReasonForMatch(match: SharedExpenseImportDuplicateMatch) {
  return duplicateReason({
    ...match,
    kind:
      match.kind === 'EXISTING_SHARED_EXPENSE'
        ? 'EXISTING_EXPENSE'
        : match.kind,
  })
}

export function SharedExpenseImportDialog({
  open,
  onOpenChange,
  onImported,
}: Props) {
  const { t: tShared } = useTranslation(undefined, {
    keyPrefix: 'SharedExpenses',
  })
  const { toast } = useToast()
  const isOnline = useOnlineStatus()
  const utils = trpc.useUtils()
  const { data: account } = useCurrentAccount()
  const friendsQuery = trpc.sharedExpenses.friends.useQuery(undefined, {
    enabled: open && isOnline,
    retry: false,
  })
  const previewMutation =
    trpc.sharedExpenseImport.previewDuplicates.useMutation()
  const importMutation = trpc.sharedExpenseImport.importCsv.useMutation()
  const importAttempt = useIdempotentCreate()

  const [fileName, setFileName] = useState('')
  const [parsedState, setParsedState] =
    useState<ParsedSharedExpenseImport | null>(null)
  const [sourceIndex, setSourceIndex] = useState(0)
  const [rows, setRows] = useState<SharedExpenseImportRowPayload[]>([])
  const [mappings, setMappings] = useState<SharedExpenseImportMappingChoices>(
    {},
  )
  const [selectedRowIds, setSelectedRowIds] = useState<Set<string>>(
    () => new Set(),
  )
  const [approvedByRowId, setApprovedByRowId] = useState<Map<string, string[]>>(
    () => new Map(),
  )
  const [duplicateMatchesByRowId, setDuplicateMatchesByRowId] = useState<
    Map<string, SharedExpenseImportDuplicateMatch[]>
  >(() => new Map())
  const [duplicateState, setDuplicateState] = useState<
    'idle' | 'checking' | 'ready' | 'error'
  >('idle')
  const [duplicateSignature, setDuplicateSignature] = useState<string | null>(
    null,
  )
  const [requestedSignature, setRequestedSignature] = useState<string | null>(
    null,
  )
  const [duplicateError, setDuplicateError] = useState<string | null>(null)
  const [isParsing, setIsParsing] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [resultCount, setResultCount] = useState<number | null>(null)
  const loadRequest = useRef(0)
  const duplicateRequest = useRef(0)
  const previewMutateAsyncRef = useRef(previewMutation.mutateAsync)
  useEffect(() => {
    previewMutateAsyncRef.current = previewMutation.mutateAsync
  }, [previewMutation.mutateAsync])

  const friends = friendsQuery.data?.friends ?? EMPTY_FRIENDS
  const invalidateImportCaches = () =>
    Promise.allSettled([
      utils.sharedExpenses.list.invalidate(),
      utils.sharedExpenses.listForFriend.invalidate(),
      utils.sharedExpenses.friends.invalidate(),
      utils.groups.invalidate(),
      invalidateAccountGroupLists(utils),
    ])

  const parsed = parsedState?.ok ? parsedState : null
  const activeSource = parsed ? (parsed.sources[sourceIndex] ?? null) : null

  const resetAll = () => {
    loadRequest.current += 1
    duplicateRequest.current += 1
    importAttempt.reset()
    setFileName('')
    setParsedState(null)
    setSourceIndex(0)
    setRows([])
    setMappings({})
    setSelectedRowIds(new Set())
    setApprovedByRowId(new Map())
    setDuplicateMatchesByRowId(new Map())
    setDuplicateState('idle')
    setDuplicateSignature(null)
    setRequestedSignature(null)
    setDuplicateError(null)
    setIsParsing(false)
    setError(null)
    setResultCount(null)
  }

  useEffect(() => {
    if (!open) resetAll()
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- resetAll intentionally runs only on close and uses current setters.
  }, [open])

  const loadSource = async (
    source: NonNullable<typeof activeSource>,
    nextFriends: SharedExpenseImportFriend[],
  ) => {
    const request = ++loadRequest.current
    setIsParsing(true)
    setError(null)
    try {
      const nextRows = await buildSharedExpenseImportRows(source)
      if (request !== loadRequest.current) return
      setRows(nextRows)
      const suggestions = suggestSharedExpenseImportMappings({
        participants: source.participants,
        friends: nextFriends,
        currentAccountName: account?.name,
      })
      setMappings(suggestions)
      const candidateSelected =
        defaultSelectedSharedExpenseImportRowIds(nextRows)
      const rowsById = new Map(nextRows.map((row) => [row.rowId, row]))
      setSelectedRowIds(
        new Set(
          [...candidateSelected].filter((rowId) => {
            const row = rowsById.get(rowId)
            return (
              row !== undefined &&
              getSharedExpenseImportRowIssues({
                row,
                mappings: suggestions,
                friends: nextFriends,
              }).length === 0
            )
          }),
        ),
      )
      setApprovedByRowId(new Map())
      setDuplicateMatchesByRowId(new Map())
      setDuplicateState('idle')
      setDuplicateSignature(null)
      setRequestedSignature(null)
      setDuplicateError(null)
    } catch (loadError) {
      if (request !== loadRequest.current) return
      setError(
        loadError instanceof Error
          ? loadError.message
          : tShared('import.parseError'),
      )
    } finally {
      if (request === loadRequest.current) setIsParsing(false)
    }
  }

  const chooseFile = async (file: File) => {
    setResultCount(null)
    setError(null)
    setDuplicateError(null)
    importAttempt.reset()
    setFileName(file.name)
    const request = ++loadRequest.current
    setIsParsing(true)
    try {
      const text = await file.text()
      if (request !== loadRequest.current) return
      const parsedResult = parseSharedExpenseImportText(text)
      setParsedState(parsedResult)
      setSourceIndex(0)
      if (!parsedResult.ok) {
        setRows([])
        setMappings({})
        setSelectedRowIds(new Set())
        return
      }
      const firstSource = parsedResult.sources[0]
      if (!firstSource) {
        setRows([])
        return
      }
      await loadSource(firstSource, friends)
    } catch (parseError) {
      if (request !== loadRequest.current) return
      setError(
        parseError instanceof Error
          ? parseError.message
          : tShared('import.parseError'),
      )
    } finally {
      if (request === loadRequest.current) setIsParsing(false)
    }
  }

  const requiredIds = useMemo(
    () => requiredSourceParticipantIds(rows, selectedRowIds),
    [rows, selectedRowIds],
  )
  const missingMappedIds = useMemo(
    () =>
      missingMappedSourceParticipantIds({
        rows,
        selectedRowIds,
        mappings,
      }),
    [rows, selectedRowIds, mappings],
  )
  const issuesByRowId = useMemo(() => {
    const map = new Map<string, SharedExpenseImportRowIssue[]>()
    for (const row of rows) {
      map.set(
        row.rowId,
        getSharedExpenseImportRowIssues({ row, mappings, friends }),
      )
    }
    return map
  }, [rows, mappings, friends])
  const selectionSignature = useMemo(
    () =>
      sharedExpenseImportDuplicateSignature({
        rows,
        selectedRowIds,
        mappings,
      }),
    [rows, selectedRowIds, mappings],
  )
  const canCheckDuplicates =
    open &&
    isOnline &&
    rows.length > 0 &&
    selectedRowIds.size > 0 &&
    missingMappedIds.length === 0 &&
    Boolean(activeSource)

  useEffect(() => {
    if (!open) return
    if (!canCheckDuplicates || !activeSource) {
      setDuplicateState('idle')
      setDuplicateSignature(null)
      setRequestedSignature(null)
      return
    }
    if (requestedSignature === selectionSignature) return
    const request = ++duplicateRequest.current
    const sentSignature = selectionSignature
    setRequestedSignature(sentSignature)
    setDuplicateState('checking')
    setDuplicateError(null)
    const participantsPayload = toParticipantMappingPayload({
      participants: activeSource.participants,
      mappings,
      requiredIds,
    })
    const rowsPayload = selectedRowsPayload({
      rows,
      selectedRowIds,
      approvedDuplicateKeysByRowId: approvedByRowId,
    })
    void previewMutateAsyncRef
      .current({ participants: participantsPayload, rows: rowsPayload })
      .then((result) => {
        if (request !== duplicateRequest.current) return
        const matchesByRow = new Map(
          result.rows.map((row) => [row.rowId, row.matches] as const),
        )
        setDuplicateMatchesByRowId(matchesByRow)
        setDuplicateSignature(sentSignature)
        setDuplicateState('ready')
        setSelectedRowIds((current) => {
          const next = new Set<string>()
          for (const rowId of current) {
            const matches = matchesByRow.get(rowId) ?? []
            const approved = new Set(approvedByRowId.get(rowId) ?? [])
            if (matches.every((match) => approved.has(match.key))) {
              next.add(rowId)
            }
          }
          return next
        })
      })
      .catch((previewError: unknown) => {
        if (request !== duplicateRequest.current) return
        setDuplicateState('error')
        setDuplicateSignature(null)
        setDuplicateError(
          previewError instanceof Error
            ? previewError.message
            : tShared('import.duplicate.error'),
        )
      })
  }, [
    activeSource,
    approvedByRowId,
    canCheckDuplicates,
    mappings,
    open,
    requiredIds,
    requestedSignature,
    rows,
    selectedRowIds,
    selectionSignature,
    tShared,
  ])

  const selectedRows = useMemo(
    () => rows.filter((row) => selectedRowIds.has(row.rowId)),
    [rows, selectedRowIds],
  )
  const selectedInvalid = selectedRows.some(
    (row) => (issuesByRowId.get(row.rowId)?.length ?? 0) > 0,
  )
  const duplicateReady =
    duplicateState === 'ready' &&
    duplicateSignature === selectionSignature &&
    selectedRows.length > 0
  const canImport =
    isOnline &&
    !importMutation.isPending &&
    !isParsing &&
    selectedRows.length > 0 &&
    !selectedInvalid &&
    missingMappedIds.length === 0 &&
    duplicateReady

  const approveDuplicates = (rowId: string) => {
    const matches = duplicateMatchesByRowId.get(rowId) ?? []
    const approved = matches.map((match) => match.key)
    setApprovedByRowId((current) => {
      const next = new Map(current)
      next.set(rowId, approved)
      return next
    })
    setSelectedRowIds((current) => new Set([...current, rowId]))
  }

  const retryDuplicateCheck = () => {
    setDuplicateError(null)
    setDuplicateState('idle')
    setRequestedSignature(null)
    setDuplicateSignature(null)
  }

  const commit = async () => {
    if (!activeSource || !canImport) return
    setError(null)
    try {
      const participantsPayload = toParticipantMappingPayload({
        participants: activeSource.participants,
        mappings,
        requiredIds,
      })
      const rowsPayload = selectedRowsPayload({
        rows,
        selectedRowIds,
        approvedDuplicateKeysByRowId: approvedByRowId,
      })
      const result = await importAttempt.run((requestId) =>
        importMutation.mutateAsync({
          requestId,
          participants: participantsPayload,
          rows: rowsPayload,
        }),
      )
      if (!result) return
      setResultCount(result.importedCount)
      toast({
        description: tShared('import.success', {
          imported: result.importedCount,
        }),
      })
      onImported?.({ importedCount: result.importedCount })
      await invalidateImportCaches()
    } catch (importError) {
      const importCode =
        typeof importError === 'object' &&
        importError !== null &&
        'data' in importError
          ? (importError as { data?: { importCode?: string } }).data?.importCode
          : undefined
      if (importCode === 'SHARED_EXPENSE_IMPORT_DUPLICATE_CONFLICT') {
        setApprovedByRowId(new Map())
        setDuplicateMatchesByRowId(new Map())
        setDuplicateState('idle')
        setDuplicateSignature(null)
        setRequestedSignature(null)
      }
      setError(
        importError instanceof Error && importError.message
          ? importError.message
          : tShared('import.importError'),
      )
      // A failed batch may still have committed earlier rows; refresh both
      // shared-expense lists and the affected friend-ledger projections.
      await invalidateImportCaches()
    }
  }

  return (
    <ResponsiveDialog open={open} onOpenChange={onOpenChange}>
      <ResponsiveDialogContent className="sm:max-w-3xl">
        <ResponsiveDialogHeader>
          <ResponsiveDialogTitle>
            {tShared('import.title')}
          </ResponsiveDialogTitle>
          <ResponsiveDialogDescription>
            {tShared('import.description')}
          </ResponsiveDialogDescription>
        </ResponsiveDialogHeader>
        <ResponsiveDialogBody className="max-h-[68dvh] space-y-5 overflow-y-auto">
          {resultCount !== null ? (
            <div className="flex flex-col items-center gap-4 py-8 text-center">
              <span className="flex size-12 items-center justify-center rounded-full bg-primary/10 text-primary">
                <Check className="size-6" aria-hidden="true" />
              </span>
              <div className="space-y-1">
                <h3 className="text-lg font-semibold">
                  {tShared('import.successTitle')}
                </h3>
                <p className="text-sm text-muted-foreground">
                  {tShared('import.success', { imported: resultCount })}
                </p>
              </div>
            </div>
          ) : (
            <>
              {!isOnline ? (
                <Alert>
                  <AlertCircle className="size-4" />
                  <AlertDescription>
                    {tShared('import.offline')}
                  </AlertDescription>
                </Alert>
              ) : null}
              {error ? (
                <Alert variant="destructive">
                  <AlertCircle className="size-4" />
                  <AlertTitle>{tShared('import.errorTitle')}</AlertTitle>
                  <AlertDescription>{error}</AlertDescription>
                </Alert>
              ) : null}
              {friendsQuery.error ? (
                <Alert variant="destructive">
                  <AlertCircle className="size-4" />
                  <AlertDescription>
                    {tShared('import.loadFriendsError')}
                  </AlertDescription>
                </Alert>
              ) : null}

              <section className="space-y-2">
                <Label htmlFor="shared-expense-import-file">
                  {tShared('import.fileLabel')}
                </Label>
                <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                  <Input
                    id="shared-expense-import-file"
                    type="file"
                    accept=".csv,.json,text/csv,application/json"
                    disabled={isParsing || !isOnline}
                    onChange={(event) => {
                      const file = event.target.files?.[0]
                      event.target.value = ''
                      if (file) void chooseFile(file)
                    }}
                  />
                  {isParsing ? (
                    <output className="flex items-center gap-2 text-sm text-muted-foreground">
                      <Loader2 className="size-4 animate-spin" />
                      {tShared('import.parsing')}
                    </output>
                  ) : null}
                </div>
                <p className="text-xs text-muted-foreground">
                  {tShared('import.fileHint')}
                  {fileName ? ` · ${fileName}` : ''}
                </p>
                {parsedState && !parsedState.ok ? (
                  <Alert variant="destructive">
                    <AlertCircle className="size-4" />
                    <AlertDescription>{parsedState.error}</AlertDescription>
                  </Alert>
                ) : null}
              </section>

              {parsed && activeSource ? (
                <>
                  {parsed.sources.length > 1 ? (
                    <section className="space-y-2">
                      <Label id="shared-expense-import-source-label">
                        {tShared('import.sourceLabel')}
                      </Label>
                      <Select
                        value={String(sourceIndex)}
                        items={parsed.sources.map((source, index) => ({
                          value: String(index),
                          label: source.name || source.sourceGroupId,
                        }))}
                        onValueChange={(value) => {
                          const nextIndex = Number(value)
                          if (
                            !Number.isInteger(nextIndex) ||
                            !parsed.sources[nextIndex] ||
                            nextIndex === sourceIndex
                          ) {
                            return
                          }
                          setSourceIndex(nextIndex)
                          void loadSource(parsed.sources[nextIndex]!, friends)
                        }}
                      >
                        <SelectTrigger aria-labelledby="shared-expense-import-source-label">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          {parsed.sources.map((source, index) => (
                            <SelectItem
                              key={source.sourceGroupId}
                              value={String(index)}
                            >
                              {source.name || source.sourceGroupId}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </section>
                  ) : null}

                  <section className="space-y-3">
                    <div>
                      <h3 className="font-medium">
                        {tShared('import.mappingTitle')}
                      </h3>
                      <p className="text-sm text-muted-foreground">
                        {tShared('import.mappingDescription')}
                      </p>
                    </div>
                    <div className="grid gap-3 sm:grid-cols-2">
                      {activeSource.participants.map((participant) => {
                        const required = requiredIds.has(participant.sourceId)
                        const value = mappingValueForChoice(
                          mappings[participant.sourceId],
                        )
                        return (
                          <div
                            key={participant.sourceId}
                            className="space-y-1.5"
                          >
                            <Label
                              htmlFor={`shared-import-participant-${participant.sourceId}`}
                            >
                              {participant.sourceName}
                              {required ? (
                                <span className="ms-1 text-destructive">*</span>
                              ) : null}
                            </Label>
                            <Select
                              value={value}
                              items={[
                                {
                                  value: UNMAPPED_PARTICIPANT_VALUE,
                                  label: tShared('import.choosePerson'),
                                },
                                {
                                  value: 'SELF',
                                  label: tShared('import.you'),
                                },
                                ...friends.map((friend) => ({
                                  value: `FRIEND:${friend.friendGroupId}`,
                                  label: friendTargetLabel(friend),
                                })),
                              ]}
                              onValueChange={(nextValue) => {
                                const choice = mappingChoiceForValue(nextValue)
                                setMappings((current) => ({
                                  ...current,
                                  [participant.sourceId]: choice,
                                }))
                              }}
                            >
                              <SelectTrigger
                                id={`shared-import-participant-${participant.sourceId}`}
                                aria-label={participant.sourceName}
                              >
                                <SelectValue />
                              </SelectTrigger>
                              <SelectContent>
                                <SelectItem value={UNMAPPED_PARTICIPANT_VALUE}>
                                  {tShared('import.choosePerson')}
                                </SelectItem>
                                <SelectItem value="SELF">
                                  {tShared('import.you')}
                                </SelectItem>
                                {friends.map((friend) => (
                                  <SelectItem
                                    key={friend.friendGroupId}
                                    value={`FRIEND:${friend.friendGroupId}`}
                                  >
                                    {friendTargetLabel(friend)}
                                    {friend.pending
                                      ? ` · ${tShared('import.invitedSuffix')}`
                                      : ''}
                                  </SelectItem>
                                ))}
                              </SelectContent>
                            </Select>
                          </div>
                        )
                      })}
                    </div>
                    {missingMappedIds.length > 0 ? (
                      <p className="text-sm text-destructive">
                        {tShared('import.missingMappings')}
                      </p>
                    ) : null}
                  </section>

                  <section className="space-y-3">
                    <div className="flex flex-wrap items-end justify-between gap-2">
                      <div>
                        <h3 className="font-medium">
                          {tShared('import.rowsTitle')}
                        </h3>
                        <p className="text-sm text-muted-foreground">
                          {tShared('import.rowsDescription')}
                        </p>
                      </div>
                      <p className="text-sm text-muted-foreground">
                        {tShared('import.selectedCount', {
                          selected: selectedRows.length,
                          total: rows.length,
                        })}
                      </p>
                    </div>
                    {rows.length === 0 ? (
                      <p className="rounded-md border border-dashed p-6 text-center text-sm text-muted-foreground">
                        {tShared('import.noRows')}
                      </p>
                    ) : (
                      <ul className="divide-y rounded-md border">
                        {rows.map((row) => {
                          const issues = issuesByRowId.get(row.rowId) ?? []
                          const matches =
                            duplicateMatchesByRowId.get(row.rowId) ?? []
                          const approved = new Set(
                            approvedByRowId.get(row.rowId) ?? [],
                          )
                          const unapproved = matches.filter(
                            (match) => !approved.has(match.key),
                          )
                          const selected = selectedRowIds.has(row.rowId)
                          const disabled = unapproved.length > 0
                          const categoryName =
                            getCategoryById(row.category)?.name ?? row.category
                          return (
                            <li
                              key={row.rowId}
                              className="flex items-start gap-3 p-3"
                            >
                              <Checkbox
                                checked={selected}
                                disabled={disabled}
                                aria-label={`${row.title} · ${row.expenseDate}`}
                                onCheckedChange={(checked) => {
                                  setSelectedRowIds((current) => {
                                    const next = new Set(current)
                                    if (checked) next.add(row.rowId)
                                    else next.delete(row.rowId)
                                    return next
                                  })
                                }}
                              />
                              <div className="min-w-0 flex-1 space-y-1">
                                <div className="flex flex-wrap items-baseline justify-between gap-2">
                                  <p className="font-medium">{row.title}</p>
                                  <p className="text-sm tabular-nums">
                                    {formatMinorAmount(
                                      row.amount,
                                      row.currency,
                                    )}
                                  </p>
                                </div>
                                <p className="text-xs text-muted-foreground">
                                  {row.expenseDate} · {categoryName}
                                </p>
                                {issues.map((issue, index) => (
                                  <p
                                    key={`${issue.code}-${index}`}
                                    className="text-xs text-destructive"
                                  >
                                    {tShared(
                                      `import.issues.${issue.code}`,
                                      issue.params,
                                    )}
                                  </p>
                                ))}
                                {unapproved.length > 0 ? (
                                  <div className="space-y-1 rounded-md border bg-muted/40 p-2">
                                    {unapproved.map((match) => (
                                      <p
                                        key={match.key}
                                        className="text-xs text-muted-foreground"
                                      >
                                        {duplicateReasonForMatch(match)}
                                      </p>
                                    ))}
                                    <Button
                                      type="button"
                                      size="sm"
                                      variant="outline"
                                      onClick={() =>
                                        approveDuplicates(row.rowId)
                                      }
                                    >
                                      {tShared('import.duplicate.importAnyway')}
                                    </Button>
                                  </div>
                                ) : null}
                              </div>
                            </li>
                          )
                        })}
                      </ul>
                    )}
                    {duplicateState === 'checking' ? (
                      <output className="flex items-center gap-2 text-sm text-muted-foreground">
                        <Loader2 className="size-4 animate-spin" />
                        {tShared('import.duplicate.checking')}
                      </output>
                    ) : null}
                    {duplicateError ? (
                      <Alert variant="destructive">
                        <AlertCircle className="size-4" />
                        <AlertDescription className="flex flex-wrap items-center gap-2">
                          <span>{duplicateError}</span>
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            onClick={retryDuplicateCheck}
                          >
                            {tShared('import.duplicate.retry')}
                          </Button>
                        </AlertDescription>
                      </Alert>
                    ) : null}
                    {selectedRows.length === 0 ? (
                      <p className="text-sm text-muted-foreground">
                        {tShared('import.noSelection')}
                      </p>
                    ) : selectedInvalid ? (
                      <p className="text-sm text-destructive">
                        {tShared('import.fixSelectedRows')}
                      </p>
                    ) : null}
                  </section>
                </>
              ) : null}
            </>
          )}
        </ResponsiveDialogBody>
        <ResponsiveDialogFooter>
          {resultCount !== null ? (
            <Button type="button" onClick={() => onOpenChange(false)}>
              {tShared('import.done')}
            </Button>
          ) : (
            <>
              <Button
                type="button"
                variant="ghost"
                onClick={() => onOpenChange(false)}
              >
                {tShared('import.cancel')}
              </Button>
              <Button
                type="button"
                disabled={!canImport}
                onClick={() => void commit()}
              >
                {importMutation.isPending ? (
                  <Loader2 className="me-2 size-4 animate-spin" />
                ) : (
                  <FileUp className="me-2 size-4" aria-hidden="true" />
                )}
                {importMutation.isPending
                  ? tShared('import.importing')
                  : tShared('import.importButton', {
                      selected: selectedRows.length,
                    })}
              </Button>
            </>
          )}
        </ResponsiveDialogFooter>
      </ResponsiveDialogContent>
    </ResponsiveDialog>
  )
}

export function SharedExpenseImportButton({
  className,
}: {
  className?: string
}) {
  const { t } = useTranslation(undefined, {
    keyPrefix: 'SharedExpenses',
  })
  const [open, setOpen] = useState(false)
  return (
    <>
      <Button
        type="button"
        variant="outline"
        className={className}
        onClick={() => setOpen(true)}
      >
        <Upload className="me-2 size-4" aria-hidden="true" />
        {t('import.trigger')}
      </Button>
      {open ? (
        <SharedExpenseImportDialog open={open} onOpenChange={setOpen} />
      ) : null}
    </>
  )
}
